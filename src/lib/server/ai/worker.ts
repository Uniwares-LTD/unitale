import "server-only";

import type { ClientSession, Db } from "mongodb";
import { AppError } from "@/lib/auth-policy";
import { errorDetail } from "./error-detail";
import { calculateAiCharge } from "@/lib/ai-pricing";
import { readWallet } from "../store/credits";
import type { Reservation } from "../store/credit-types";
import { runtimeRecord } from "@/lib/log-policy";
import { writeRuntimeRecord } from "../store/runtime";
import {
  aiJobs,
  aiUsage,
  claimAiJob,
  decisionId,
  patchAiJob,
  persistAiEvent,
  persistSettledStages,
  persistStageEvents,
  settleAiJob,
  stageEventId,
  usageRecordId,
  type AiJob,
} from "./jobs";
import { providerUser } from "./dify";
import type {
  ProviderEvent,
  ProviderExecution,
  ProviderNodeObservation,
  ProviderOutcome,
  StreamAttempt,
  UsageObservation,
  WorkflowProvider,
} from "./types";

export type AiWorkerDependencies = {
  provider: (job: AiJob) => WorkflowProvider | Promise<WorkflowProvider>;
  authorize: (uid: string, authTime: number) => Promise<boolean>;
  validateOutput: (
    job: AiJob,
    execution: ProviderExecution,
  ) => boolean | Promise<boolean>;
  prepareInput?: (
    job: AiJob,
  ) => Promise<Record<string, import("./types").Json>>;
  materialize?: (
    job: AiJob,
    result: ProviderExecution,
    session: ClientSession,
  ) => Promise<void>;
  observeNode?: (
    job: AiJob,
    node: ProviderNodeObservation,
    session: ClientSession,
  ) => Promise<boolean | void>;
  // False for a node observeNode cannot record anything for: the worker skips it
  // without a transaction (#64, checkpoint 9 item 1). Absent: every node is observed.
  observesNode?: (job: AiJob, node: ProviderNodeObservation) => boolean;
  // Stores a decision's form as soon as its question arrives (#64). A failure is
  // ignored: submitting a reply fetches the form instead.
  storeForm?: (job: AiJob, decisionId: string, form: unknown) => Promise<void>;
  // Runs after a question's decision row is written and its form stored, also
  // when storing failed: submits a reply the owner already sent (#64).
  formStored?: (job: AiJob, decisionId: string) => Promise<void>;
  // Called after a committed write the job's page shows: an event, a form, and
  // the job's own status at the end of each attempt. Never inside a transaction.
  changed?: (job: AiJob) => Promise<void>;
  // Once per attempt, after its writes committed: the Run's domain may act on its end.
  settled?: (job: AiJob) => Promise<void>;
  // Aborted when the worker shuts down: open provider calls end, and the job's
  // lease is released for the next worker at once.
  signal?: AbortSignal;
  resumePaused?: (job: AiJob) => Promise<Date | void>;
  // Checked once a second while a stream is followed (#64, checkpoint 7): true
  // when a step passed its limit and was recorded as stopped. The worker then
  // ends the stream and asks the provider to stop the run.
  checkSteps?: (job: AiJob) => Promise<boolean>;
  now?: () => Date;
  trace?: (job: AiJob) => Promise<import("./types").ProviderEvent[]>;
  terminalOutput?: (
    job: AiJob,
    execution: ProviderExecution,
    progress: () => Promise<void>,
  ) => Promise<"succeeded" | "failed">;
};

/** Stage events after the first wait this long to be written together (#64). */
const STAGE_BATCH_MS = 250;
const STAGE_BATCH_SIZE = 50;
/**
 * A stream that followed a running run and ended reconnects at once, at most once a
 * second. One that ended within `QUICK_END_MS` waits that long instead, so a run
 * Dify never resumes is polled every 2 s, not every second.
 */
const RECONNECT_FLOOR_MS = 1000;
const QUICK_END_MS = 2000;

/**
 * A stream has no total deadline (#64, checkpoint 9 item 1), so the job's lease is
 * renewed this often while one is held. A renewal that fails means another worker may
 * own the job: the stream ends at once.
 */
export const leaseTiming = { renewMs: 30_000, checkMs: 2000 };
const LEASE_MS = 180_000;

/** The usage fields a record keeps; a replayed observation that adds none is skipped. */
const usageFields = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cost",
  "elapsedMs",
] as const;
function usageCovered(
  stored: Partial<Record<(typeof usageFields)[number], unknown>>,
  usage: UsageObservation,
) {
  return usageFields.every(
    (field) =>
      usage[field] === null ||
      JSON.stringify(stored[field] ?? null) === JSON.stringify(usage[field]),
  );
}

/** How often a followed job's open steps are checked against their limits. */
export const STEP_CHECK_MS = 1000;

/** One poll in this many still streams, in case an earlier stream missed an event. */
const WAITING_REPLAY_POLLS = 60;
/** After an answer, a resumed branch may ask again before the next poll sees it run. */
const ANSWER_SETTLE_MS = 120_000;

/**
 * The recorded questions a paused Run waits for, or none when a stream may still
 * bring something new: the Run was last seen running, an attempt failed, an answer is on its way or
 * recent, a question expired, or a question's form was not stored yet.
 */
async function awaitedQuestions(
  db: Db,
  job: AiJob,
  now: Date,
  storesForms: boolean,
): Promise<string[]> {
  // A failed attempt keeps the paused status, though the Run may have moved on.
  if (job.status !== "paused" || job.failure || job.failureDetail) return [];
  const decisions = await db
    .collection<import("../runs/service").Decision>("runDecisions")
    .find({
      // The owner and logical Run select the collection's index.
      uid: job.uid,
      logicalId: job.run!.logicalId,
      jobId: job._id,
      $or: [
        { status: { $in: ["pending", "submitting", "unknown"] } },
        {
          status: "submitted",
          updatedAt: { $gt: new Date(now.getTime() - ANSWER_SETTLE_MS) },
        },
      ],
    })
    .project<{
      _id: string;
      status: string;
      applicationWait?: boolean;
      form?: { expiration_time?: number | null };
    }>({ status: 1, applicationWait: 1, "form.expiration_time": 1 })
    .toArray();
  return decisions.every(
    (d) =>
      d.status === "pending" &&
      !d.applicationWait &&
      (d.form || !storesForms) &&
      !(
        d.form?.expiration_time &&
        d.form.expiration_time * 1000 <= now.getTime()
      ),
  )
    ? decisions.map((d) => d._id)
    : [];
}

type AiUsageFields = Partial<Record<(typeof usageFields)[number], unknown>> & {
  _id: string;
};

const nodeKey = (node: ProviderNodeObservation) =>
  `${node.id}:${node.retryIndex ?? 0}`;

// The lease is renewed while a stream is held (`leaseTiming.renewMs`). An expired worker can
// neither publish a result nor charge credits. Recovery reads; it never replays POST.
export async function processOneAiJob(db: Db, deps: AiWorkerDependencies) {
  const now = deps.now ?? (() => new Date());
  let job = await claimAiJob(db, now());
  if (!job) return false;
  const claimedAt = Date.now();
  // Node executions whose outcome this attempt recorded; the trace pass skips them.
  const recorded = new Set<string>();
  // Stage events are written in batches; anything else first writes the batch, so
  // events keep their order.
  // Each keeps its arrival time, strictly increasing, so history keeps their order.
  let stages: { event: Extract<ProviderEvent, { type: "stage" }>; at: Date }[] =
    [];
  let lastStageAt = 0;
  let firstStageWritten = false;
  let stageTimer: ReturnType<typeof setTimeout> | undefined;
  let stageWrite: Promise<void> = Promise.resolve();
  let stageFailure: unknown;
  function writeStages() {
    clearTimeout(stageTimer);
    stageTimer = undefined;
    const batch = stages;
    stages = [];
    stageWrite = stageWrite.then(async () => {
      if (!batch.length || stageFailure) return;
      try {
        await persistStageEvents(db, job!, batch, now());
      } catch (error) {
        stageFailure = error;
      }
    });
    return stageWrite;
  }
  async function flushStages() {
    await writeStages();
    if (stageFailure) throw stageFailure;
  }
  let provider: WorkflowProvider | undefined;
  // A step stopped at its limit ends this job's stream, not the worker (#64).
  const stepAbort = new AbortController();
  // The job's lease changed hands: another worker owns the job now.
  const leaseAbort = new AbortController();
  // A cancellation or the review deadline seen while a stream was held.
  const heldAbort = new AbortController();
  const signal = AbortSignal.any([
    ...(deps.signal ? [deps.signal] : []),
    stepAbort.signal,
    leaseAbort.signal,
    heldAbort.signal,
  ]);
  // What earlier attempts already recorded, read once when a run is followed again:
  // its snapshot replays them, and they are skipped without a write (#64).
  let known: { stages: Set<string>; usage: Map<string, AiUsageFields> } | null =
    null;
  let skipped = 0;
  let observeMs = 0;
  let recordWrites: Promise<unknown> = Promise.resolve();
  // This attempt's last stream report (each stream reports once; the last wins):
  // decides whether the job settles before the closing trace pass (#64).
  let lastStream: StreamAttempt | null = null;
  /** One `ai-stream-attempt` record per provider stream; never blocks the stream. */
  function report(attempt: StreamAttempt) {
    lastStream = attempt;
    const record = runtimeRecord("ai-stream-attempt", {
      status: 200,
      requestId: crypto.randomUUID(),
      stream: {
        jobId: job!._id,
        ...(job!.runId ? { runId: job!.runId } : {}),
        attempt: job!.attempts,
        ...attempt,
        skipped,
        observeMs: Math.round(observeMs),
      },
    });
    skipped = 0;
    observeMs = 0;
    recordWrites = recordWrites
      .then(() => writeRuntimeRecord(db, record, 2000))
      .then(() => console.log(JSON.stringify(record)))
      .catch(() => undefined);
  }
  async function timedObserve(event: ProviderEvent) {
    const started = performance.now();
    try {
      await observe(event);
    } finally {
      observeMs += performance.now() - started;
    }
  }
  let stepStop: Promise<void> | undefined;
  /**
   * Runs `hold` with the step timer: once a second while the stream is held, and
   * once when it ends sooner than that with the run not finished, so a short
   * stream is checked too.
   */
  async function timed<T>(hold: () => Promise<T>): Promise<T> {
    // A held stream has no deadline, so the job is watched while it is held: a
    // cancellation (also a takeover's, set on its responders) or the review
    // deadline ends the stream, and the next attempt acts on it at once.
    let watching: Promise<void> | undefined;
    let renewedAt = Date.now();
    const watch = setInterval(() => {
      watching ??= (async () => {
        try {
          const current = now();
          if (Date.now() - renewedAt >= leaseTiming.renewMs) {
            try {
              job = await patchAiJob(
                db,
                job!,
                { leaseUntil: new Date(current.getTime() + LEASE_MS) },
                current,
              );
              renewedAt = Date.now();
            } catch {
              // Only a lease that changed hands ends the stream; a failed write
              // is tried again at the next check, well inside the lease.
              const saved = await aiJobs(db)
                .findOne({ _id: job!._id }, { projection: { lease: 1 } })
                .catch(() => null);
              if (saved && saved.lease !== job!.lease) leaseAbort.abort();
              return;
            }
          } else {
            const saved = await aiJobs(db).findOne(
              { _id: job!._id },
              {
                projection: {
                  cancelRequested: 1,
                  lease: 1,
                  runId: 1,
                  taskId: 1,
                },
              },
            );
            if (!saved || saved.lease !== job!.lease) {
              leaseAbort.abort();
              return;
            }
            job = {
              ...job!,
              cancelRequested: saved.cancelRequested,
              runId: saved.runId,
              taskId: saved.taskId,
            };
          }
          // Only a known run can be stopped: before its identity arrives, the new
          // run's stream keeps reading it, so the next attempt can stop it.
          if (
            job!.runId &&
            (job!.cancelRequested || current >= job!.reviewAfter)
          )
            heldAbort.abort();
        } catch {
          // A failed check is tried again at the next one.
        } finally {
          watching = undefined;
        }
      })();
    }, leaseTiming.checkMs);
    try {
      return await checked(hold);
    } finally {
      clearInterval(watch);
      await watching;
    }
  }
  async function checked<T>(hold: () => Promise<T>): Promise<T> {
    if (!deps.checkSteps) return hold();
    let checking: Promise<void> | undefined;
    const check = () => {
      if (checking || stepStop) return checking;
      checking = deps.checkSteps!(job!)
        .then((stopped) => {
          if (!stopped || stepStop) return;
          stepAbort.abort();
          stepStop = (async () => {
            // The work row is already failed; now stop the run itself.
            const current = await aiJobs(db).findOne({ _id: job!._id });
            if (current?.taskId)
              await provider
                ?.stop(current.taskId, providerUser(job!.uid))
                .catch(() => undefined);
          })();
        })
        .catch(() => undefined)
        .finally(() => {
          checking = undefined;
        });
      return checking;
    };
    const started = Date.now();
    const timer = setInterval(() => void check(), STEP_CHECK_MS);
    let outcome: T | undefined;
    let held = false;
    try {
      outcome = await hold();
      held = true;
      return outcome;
    } finally {
      clearInterval(timer);
      // A run that ended is settled as it ended: no stop after its finish. A
      // stream that threw leaves the error to the caller, unchecked.
      const ended = outcome as { kind?: string; value?: { status?: string } };
      const finished =
        ended?.kind === "ok" &&
        !["running", "paused"].includes(ended.value?.status ?? "");
      if (held && !finished && Date.now() - started < STEP_CHECK_MS)
        await check();
      else await checking;
      await stepStop;
    }
  }
  /** An event an earlier attempt already recorded in full. */
  function replayed(event: ProviderEvent) {
    if (!known) return false;
    if (event.type === "stage")
      return known.stages.has(stageEventId(job!._id, event));
    if (event.type !== "usage") return false;
    const stored = known.usage.get(usageRecordId(job!._id, event.usage));
    return !!stored && usageCovered(stored, event.usage);
  }
  async function observe(event: ProviderEvent) {
    if (stageFailure) throw stageFailure;
    if (replayed(event)) {
      skipped++;
      return;
    }
    if (event.type === "stage") {
      lastStageAt = Math.max(now().getTime(), lastStageAt + 1);
      stages.push({ event, at: new Date(lastStageAt) });
      if (stages.length >= STAGE_BATCH_SIZE) await flushStages();
      else if (!firstStageWritten) {
        // The run's first stage shows at once; later ones batch (#64, item 5).
        firstStageWritten = true;
        void writeStages();
      } else
        stageTimer ??= setTimeout(() => void writeStages(), STAGE_BATCH_MS);
      return;
    }
    if (
      event.type === "node-observation" &&
      deps.observesNode &&
      !deps.observesNode(job!, event.node)
    ) {
      // Nothing to record: no transaction, live or in the closing trace.
      recorded.add(nodeKey(event.node));
      return;
    }
    await flushStages();
    // Every event takes a later time than the one before it, also right after a
    // batch of stages, so history keeps the order the events arrived in.
    const at = new Date(
      (lastStageAt = Math.max(now().getTime(), lastStageAt + 1)),
    );
    if (
      (await persistAiEvent(db, job!, event, at, deps.observeNode)) &&
      event.type === "node-observation"
    )
      recorded.add(nodeKey(event.node));
    const id =
      event.type === "decision"
        ? decisionId(job!._id, event.nodeId, event.token)
        : undefined;
    if (id && event.type === "decision" && deps.storeForm && provider?.form)
      try {
        // Internal waits the app answers itself need no form.
        if (
          await db.collection<{ _id: string }>("runDecisions").findOne(
            {
              _id: id,
              applicationWait: { $ne: true },
              form: { $exists: false },
            },
            { projection: { _id: 1 } },
          )
        )
          await deps.storeForm(
            job!,
            id,
            await provider.form(event.token, deps.signal),
          );
      } catch {
        // A reply's submission fetches the form instead.
      }
    if (id) await deps.formStored?.(job!, id);
    await deps.changed?.(job!);
  }
  // Forms Dify accepted an answer for: a reconnect's snapshot repeats them. An
  // uncertain submission (`unknown`, `submitting`) is not one, so a pause still
  // waiting for it ends the stream as a pause instead of reconnecting every second.
  const answered = async (token: string) =>
    !!(await db.collection("runDecisions").findOne(
      {
        jobId: job!._id,
        token,
        status: "submitted",
      },
      { projection: { _id: 1 } },
    ));
  let streamed = false;
  /** One read of what earlier attempts recorded (indexed by job and by Run). */
  async function loadKnown() {
    const [usage, stages] = await Promise.all([
      aiUsage(db)
        .find(
          { jobId: job!._id },
          {
            projection: Object.fromEntries(
              usageFields.map((field) => [field, 1]),
            ),
          },
        )
        .toArray(),
      job!.run
        ? db
            .collection<{ _id: string }>("runEvents")
            .find(
              {
                uid: job!.uid,
                logicalId: job!.run.logicalId,
                jobId: job!._id,
                "event.type": "stage",
              },
              { projection: { _id: 1 } },
            )
            .toArray()
        : [],
    ]);
    known = {
      stages: new Set(stages.map((row) => row._id)),
      usage: new Map(usage.map((row) => [row._id, row])),
    };
  }
  async function follow(runId: string) {
    streamed = true;
    await loadKnown();
    try {
      return await timed(() =>
        provider!.stream!(runId, providerUser(job!.uid), timedObserve, signal, {
          answered,
          report,
        }),
      );
    } finally {
      await flushStages();
    }
  }
  /** Whether the paused Run only waits for an answer, so a poll needs no stream. */
  async function waitsForAnswer() {
    const questions = () =>
      awaitedQuestions(db, job!, now(), !!(deps.storeForm && provider?.form));
    const waiting = await questions();
    if (!waiting.length || !deps.formStored) return waiting.length > 0;
    // A replay also submits a reply the owner sent early (#64), so do that here.
    for (const id of waiting) await deps.formStored(job!, id);
    return (await questions()).length > 0;
  }
  async function defer(
    failure: string,
    review = false,
    delay?: number,
    // Why the attempt failed, when an error caused it (see errorDetail).
    detail?: string,
  ) {
    const current = now();
    const needsReview = review || current >= job!.reviewAfter;
    await patchAiJob(
      db,
      job!,
      {
        status: needsReview
          ? "needs-review"
          : job!.execution?.status === "paused"
            ? "paused"
            : "unknown",
        failure,
        ...(detail ? { failureDetail: { reason: detail, at: current } } : {}),
        lease: null,
        leaseUntil: new Date(0),
        nextAttemptAt: new Date(
          current.getTime() +
            (delay ??
              (job!.runId && failure === "timeout"
                ? (job!.run?.pollSeconds ?? 5) * 1000
                : Math.min(
                    (job!.run?.retryMaxSeconds ?? 300) * 1000,
                    (job!.run?.retryBaseSeconds ?? 2) *
                      1000 *
                      2 ** Math.min(job!.attempts, 8),
                  ))),
        ),
      },
      current,
    );
  }
  /**
   * The closing trace after an early settlement: only stage rows no attempt wrote.
   * Node outcomes and usage came with the stream and were settled; a failure here
   * loses at most a timeline row, never the Run's outcome.
   */
  async function settledTrace() {
    try {
      const stagesOnly = ((await deps.trace?.(job!)) ?? []).filter(
        (event): event is Extract<ProviderEvent, { type: "stage" }> =>
          event.type === "stage",
      );
      if (!stagesOnly.length) return;
      await loadKnown();
      const late = stagesOnly
        .filter((event) => !replayed(event))
        .map((event) => ({
          event,
          at: new Date(
            (lastStageAt = Math.max(now().getTime(), lastStageAt + 1)),
          ),
        }));
      if (await persistSettledStages(db, job!, late))
        await deps.changed?.(job!);
    } catch {
      // Advisory: the Run already ended as recorded.
    }
  }
  async function finish(execution: ProviderExecution) {
    if (["running", "paused"].includes(execution.status)) {
      const recovered =
        streamed &&
        execution.status === "paused" &&
        !!(job!.failure || job!.failureDetail);
      job = await patchAiJob(
        db,
        job!,
        {
          status: execution.status as "running" | "paused",
          execution,
          // A stream that reached the pause made up for the failed attempt.
          ...(recovered ? { failure: null } : {}),
        },
        now(),
        undefined,
        recovered ? ["failureDetail"] : [],
      );
      let eligibleAt: Date | void = undefined;
      if (
        execution.status === "paused" &&
        job.run &&
        job.applicationWait &&
        !job.cancelRequested &&
        now() < job.reviewAfter &&
        (await deps.authorize(job.uid, job.authTime))
      )
        eligibleAt = await deps.resumePaused?.(job);
      if (eligibleAt && !Number.isFinite(eligibleAt.getTime()))
        throw new Error("Invalid application wait eligibility");
      // A stream that ended while the run still runs reconnects at once (#64).
      const followed = Date.now() - claimedAt;
      const wait =
        execution.status === "running" && streamed
          ? followed < QUICK_END_MS
            ? QUICK_END_MS
            : Math.max(0, RECONNECT_FLOOR_MS - followed)
          : (job.run?.pollSeconds ?? 5) * 1000;
      await patchAiJob(
        db,
        job,
        {
          lease: null,
          leaseUntil: new Date(0),
          nextAttemptAt: new Date(
            Math.min(
              job.applicationWait ? job.reviewAfter.getTime() : Infinity,
              Math.max(now().getTime() + wait, eligibleAt?.getTime() ?? 0),
            ),
          ),
        },
        now(),
      );
      return;
    }
    if (job!.run && deps.terminalOutput) {
      // A stream that reached the run's end, and either started the run or joined
      // it while it still ran (its replay then holds every earlier node), carried
      // every node and decision. The job settles at once and the trace only adds the
      // stage rows streams never carry, such as a loop's (#64, checkpoint 9 item 1).
      // Any other end, including a reconnect that may have received only a terminal
      // snapshot, keeps the trace first: it may hold outcomes the stream missed.
      const complete =
        lastStream?.end === "finished" &&
        (!lastStream.reconnect || lastStream.sawRunning);
      // Trace transport failure cannot invalidate already verified termination.
      const trace = complete
        ? []
        : ((await deps.trace?.(job!).catch(() => [])) ?? []);
      // Stages any attempt already recorded are skipped without a write (#64).
      if (trace.some((event) => event.type === "stage")) await loadKnown();
      // Skips only node executions whose outcome this attempt recorded.
      for (const event of trace)
        if (
          event.type !== "node-observation" ||
          !recorded.has(nodeKey(event.node))
        )
          await observe(event);
      await flushStages();
      if (
        execution.status !== "stopped" &&
        (await db.collection("runDecisions").findOne({
          jobId: job!._id,
          status: { $in: ["unknown", "submitting"] },
        }))
      ) {
        await defer("decision-outcome-unconfirmed", true);
        return;
      }
      const status = await deps.terminalOutput(job!, execution, async () => {
        // Image retention can span several bounded downloads. Extend only a
        // still-owned lease; a superseded worker must stop before more I/O.
        const current = now();
        job = await patchAiJob(
          db,
          job!,
          {
            leaseUntil: new Date(current.getTime() + 180_000),
          },
          current,
        );
      });
      await settleAiJob(
        db,
        job!,
        execution.status === "stopped" ? "cancelled" : status,
        now(),
        deps.materialize
          ? (session) => deps.materialize!(job!, execution, session)
          : undefined,
        { clearFailure: true },
      );
      if (complete) {
        // The page learns of the end now, not after the trace pass.
        await deps.changed?.(job!).catch(() => undefined);
        await settledTrace();
      }
      return;
    }
    if (execution.status === "partial-succeeded") {
      await defer("partial-success", true);
      return;
    }
    if (execution.status === "succeeded") {
      if (!(await deps.validateOutput(job!, execution))) {
        if (job!.responder) {
          await settleAiJob(db, job!, "failed", now());
          return;
        }
        await defer("invalid-output", true);
        return;
      }
      if (job!.responder) {
        const parent = await aiJobs(db).findOne({
          _id: job!.responder.parentId,
        });
        if (
          !parent?.run?.answerer ||
          !calculateAiCharge(parent.run.answerer.pricing, execution.usage)
        ) {
          await defer("responder-usage-unavailable", true);
          return;
        }
      }
      await settleAiJob(
        db,
        job!,
        "succeeded",
        now(),
        deps.materialize
          ? (session) => deps.materialize!(job!, execution, session)
          : undefined,
        { clearFailure: true },
      );
    } else
      await settleAiJob(
        db,
        job!,
        execution.status === "stopped" ? "cancelled" : "failed",
        now(),
      );
  }
  try {
    // A confirmed rejection may have persisted just before settlement failed.
    // Recover that evidence locally; never send a second POST to discover it.
    if (job.terminationEvidence === "provider-rejected" && !job.runId) {
      await settleAiJob(db, job, "failed", now());
      return true;
    }
    // Recover saved terminal evidence before contacting the provider again.
    if (
      job.execution &&
      !["running", "paused"].includes(job.execution.status)
    ) {
      if (
        job.run &&
        job.runId &&
        job.execution.status !== "stopped" &&
        (await db.collection("runDecisions").findOne({
          jobId: job._id,
          status: { $in: ["unknown", "submitting"] },
        }))
      ) {
        provider = await deps.provider(job);
        if (provider.stream) await follow(job.runId);
      }
      await finish(job.execution);
      return true;
    }
    if (now() >= job.reviewAfter) {
      await defer("reconciliation-deadline", true);
      return true;
    }
    if (job.status === "queued" && job.cancelRequested) {
      await settleAiJob(db, job, "cancelled", now());
      return true;
    }
    provider = await deps.provider(job);
    let outcome: ProviderOutcome<ProviderExecution>;
    let waiting = false;
    const starting = job.status === "queued";
    if (job.responder && starting) {
      const parent = await aiJobs(db).findOne({ _id: job.responder.parentId });
      if (
        !parent ||
        parent.cancelRequested ||
        parent.run?.takenOver ||
        ["succeeded", "failed", "cancelled"].includes(parent.status)
      ) {
        await settleAiJob(db, job, "cancelled", now());
        return true;
      }
    }
    if (starting) {
      if (!(await deps.authorize(job.uid, job.authTime))) {
        await settleAiJob(db, job, "cancelled", now());
        return true;
      }
      const claimed = job;
      const inputs = deps.prepareInput
        ? await deps.prepareInput(job)
        : job.inputs;
      await readWallet(db, job.uid, {
        actor: { uid: job.uid, authTime: job.authTime },
        now: now(),
        persist: async (session) => {
          const current = await aiJobs(db).findOne(
            { _id: claimed._id },
            { session },
          );
          if (current?.cancelRequested)
            throw new AppError("AI_CANCELLED", "Execution cancelled.", 409);
          if (claimed.responder) {
            const parent = await aiJobs(db).findOneAndUpdate(
              {
                _id: claimed.responder.parentId,
                uid: claimed.uid,
                cancelRequested: false,
                "run.takenOver": { $ne: true },
                status: { $in: ["running", "paused"] },
                "execution.status": {
                  $nin: ["succeeded", "failed", "stopped", "partial-succeeded"],
                },
              },
              { $inc: { responderDispatchFence: 1 } },
              { session },
            );
            if (
              !parent ||
              !(await db
                .collection<import("../runs/service").Decision>("runDecisions")
                .findOneAndUpdate(
                  {
                    _id: claimed.responder.decisionId,
                    uid: claimed.uid,
                    jobId: parent._id,
                    status: "pending",
                    responderId: claimed._id,
                    intent: { $exists: false },
                  },
                  { $inc: { dispatchFence: 1 } },
                  { session },
                )) ||
              (parent.reservationId &&
                !(await db
                  .collection<Reservation>("creditReservations")
                  .findOne(
                    {
                      _id: parent.reservationId,
                      uid: claimed.uid,
                      managedJobId: parent._id,
                      status: "active",
                    },
                    { session },
                  )))
            )
              throw new AppError(
                "AI_CANCELLED",
                "Parent execution no longer authorizes responder spending.",
                409,
              );
          }
          if (claimed.reservationId) {
            const hold = await db
              .collection<Reservation>("creditReservations")
              .findOne(
                {
                  _id: claimed.reservationId,
                  uid: claimed.uid,
                  managedJobId: claimed._id,
                  status: "active",
                },
                { session },
              );
            if (!hold)
              throw new AppError(
                "AI_CANCELLED",
                "Execution credits are no longer reserved.",
                409,
              );
          }
          job = await patchAiJob(
            db,
            claimed,
            {
              status: "dispatching",
              leaseUntil: new Date(now().getTime() + 180000),
            },
            now(),
            session,
          );
        },
      });
      try {
        const user = providerUser(job.uid);
        outcome = await timed(() =>
          provider!.start({ user, inputs }, timedObserve, signal, report),
        );
      } finally {
        await flushStages();
      }
    } else if (job.runId) {
      if (job.cancelRequested && job.taskId)
        await provider.stop(job.taskId, providerUser(job.uid));
      const state = await provider.retrieve(job.runId, deps.signal);
      const terminal =
        state.kind === "ok" &&
        !["running", "paused"].includes(state.value.status);
      // Completed Runs need no live stream. Replay only when a decision still
      // needs confirmation; bounded terminal tracing is collected by finish().
      const needsReplay =
        !terminal ||
        (state.kind === "ok" &&
          state.value.status !== "stopped" &&
          !!(await db.collection("runDecisions").findOne({
            jobId: job._id,
            status: { $in: ["unknown", "submitting"] },
          })));
      const follows =
        job.run &&
        provider.stream &&
        state.kind === "ok" &&
        !job.cancelRequested &&
        needsReplay;
      // A stream would only repeat the Run's history and hold a worker slot.
      // Saving an answer makes the job due at once, so polling is enough.
      outcome = state;
      if (
        follows &&
        state.kind === "ok" &&
        state.value.status === "paused" &&
        job.attempts % WAITING_REPLAY_POLLS !== 0
      )
        // Like a stream, this renews the lease and checks the step limits.
        await timed(async () => {
          waiting = await waitsForAnswer();
          return state;
        });
      if (follows && !waiting && !stepStop) outcome = await follow(job.runId);
      // Historical replay snapshots cannot replace confirmed termination.
      if (terminal) outcome = state;
    } else {
      await defer("acceptance-unknown", true);
      return true;
    }
    // Event writes may have supplied identity, outputs and new cancellation state.
    job = (await aiJobs(db).findOne({ _id: job._id, lease: job.lease })) ?? job;
    // A step stopped at its limit: read the run's state at once instead of
    // waiting for the next attempt (#64, checkpoint 7).
    if (
      stepStop &&
      job.runId &&
      ((!starting && !streamed) || outcome.kind !== "ok")
    )
      outcome = await provider.retrieve(job.runId, deps.signal);
    if (outcome.kind === "ok") {
      await persistAiEvent(
        db,
        job,
        { type: "execution", execution: outcome.value },
        now(),
      );
      job =
        (await aiJobs(db).findOne({ _id: job._id, lease: job.lease })) ?? job;
      await finish(outcome.value);
    } else if (starting && outcome.kind === "rejected" && !job.runId) {
      await patchAiJob(
        db,
        job,
        { failure: outcome.failure, terminationEvidence: "provider-rejected" },
        now(),
      );
      await settleAiJob(db, job, "failed", now());
    } else {
      if (outcome.evidence)
        await persistAiEvent(
          db,
          job,
          { type: "execution", execution: outcome.evidence },
          now(),
        );
      // A shutdown releases the job for the next worker at once.
      await defer(
        outcome.failure,
        !job.runId,
        deps.signal?.aborted || stepStop || heldAbort.signal.aborted
          ? 0
          : outcome.retryAfterMs,
      );
    }
  } catch (error) {
    // Kept on the job for diagnostics: settlement failures otherwise say nothing.
    const detail = errorDetail(error);
    if (
      error instanceof AppError &&
      job.status === "queued" &&
      error.code === "AI_REFERENCE_UNCERTAIN"
    ) {
      job = await patchAiJob(
        db,
        job,
        { terminationEvidence: "not-dispatched" },
        now(),
      );
      await defer("reference-upload-uncertain", true);
    } else if (
      error instanceof AppError &&
      job.status === "queued" &&
      ([
        "AI_REFERENCE_REJECTED",
        "AI_REFERENCE_INVALID",
        "AI_FILE_QUOTA",
        "CAPABILITY_CONFIGURATION",
      ].includes(error.code) ||
        (!!job.responder &&
          ["AI_CONFIGURATION", "PERSONA_UNAVAILABLE"].includes(error.code)))
    ) {
      job = await patchAiJob(
        db,
        job,
        {
          failure: job.responder
            ? "persona-completion-unavailable"
            : error.code === "CAPABILITY_CONFIGURATION"
              ? "private-context-unavailable"
              : error.code === "AI_FILE_QUOTA"
                ? "reference-upload-quota"
                : error.code === "AI_REFERENCE_REJECTED"
                  ? "reference-upload-rejected"
                  : "reference-unavailable",
          ...(!job.responder &&
          error.code === "CAPABILITY_CONFIGURATION" &&
          error.reason
            ? { failureDetail: { reason: error.reason, at: now() } }
            : {}),
        },
        now(),
      );
      await settleAiJob(db, job, "failed", now());
    } else if (error instanceof AppError && error.code === "AI_USAGE_MISSING")
      await defer("usage-unavailable", true);
    else if (
      error instanceof AppError &&
      ["FORBIDDEN", "AI_CANCELLED"].includes(error.code) &&
      job.status === "queued"
    )
      await settleAiJob(db, job, "cancelled", now());
    else if (error instanceof AppError && error.code === "RESERVATION_CLOSED")
      await patchAiJob(
        db,
        job,
        {
          status: "settlement-blocked",
          failure: "reservation-closed",
          lease: null,
          leaseUntil: new Date(0),
        },
        now(),
      );
    else if (
      error instanceof AppError &&
      error.code === "RESULT_MEDIA_UNAVAILABLE"
    )
      await defer("settlement-failed", true, undefined, detail);
    else if (now() >= job.reviewAfter) {
      // Saved successful provider evidence can still fail product materialization.
      // Escalate that failure as well; otherwise the early recovery branch above
      // would retry a permanently stale source forever, keeping its credits held.
      await defer("settlement-failed", true, undefined, detail);
    } else if (
      job.execution &&
      !["running", "paused"].includes(job.execution.status)
    ) {
      // Preserve terminal evidence and the hold, but show reconciliation rather
      // than leaving a completed provider execution labelled Running for hours.
      await defer("settlement-failed", false, undefined, detail);
    } else {
      // Keep the original lease on DB failures. The next worker must recover from
      // persisted dispatch intent; a caught exception never authorizes re-dispatch.
      // The reason is still recorded when the job can be written (#64).
      await patchAiJob(
        db,
        job,
        { failureDetail: { reason: detail, at: now() } },
        now(),
      ).catch(() => undefined);
      throw error;
    }
  } finally {
    // The job's status writes of this attempt (finish, defer, settlement) are
    // committed; the page is told once.
    // Never masks the attempt's own error.
    await deps.changed?.(job).catch(() => undefined);
    await deps.settled?.(job).catch(() => undefined);
    await recordWrites;
  }
  return true;
}
