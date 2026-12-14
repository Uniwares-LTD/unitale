import "server-only";
import { randomUUID } from "node:crypto";
import type { ClientSession, Db } from "mongodb";
import type { DiagnosticEvent } from "../../diagnostics";
import { runtimeRecord, type BookletStepRecord } from "../../log-policy";
import type { StepLimits } from "../../contracts/settings";
import { writeRuntimeRecord } from "../store/runtime";
import { fingerprint } from "../foundation/canonical";
import { aiJobs, type AiJob } from "../ai/jobs";
import { workflowFailure } from "../ai/provider-errors";
import type { ProviderNodeObservation } from "../ai/types";
import { workV2Schema, type WorkV2 } from "./documents-v2";

// Step limits (#64, checkpoint 7, D19). Dify has no time limit on a tool node, so
// the worker times each specialist call from Dify's own node start time, stored on
// the work row, and stops the Run when one passes its limit. A limit is a guard
// against stuck work, not a target.

const open: ("dispatching" | "unknown")[] = ["dispatching", "unknown"];
/** A start this long before its dispatch is an old event a reconnect replayed. */
export const START_BEFORE_DISPATCH_MS = 30_000;
export const STOPPED_REASON =
  "The step took too long, so it was stopped. Its result is never used.";

const work = (db: Db) => db.collection<WorkV2>("bookletWork");

/** Which limit applies: a picture's Generate, or any other specialist call. */
export function stepLimitSeconds(
  row: Pick<WorkV2, "service" | "operation">,
  limits: Pick<StepLimits, "imageStepSeconds" | "otherStepSeconds">,
) {
  return row.service === "image-executor" && row.operation === "generate"
    ? limits.imageStepSeconds
    : limits.otherStepSeconds;
}

/**
 * Writes one step record off the reply path. A fixed `id` makes it once-only, so
 * a trace that replays the same node writes it once. A failure is logged and ignored.
 */
export async function writeStepRecord(
  db: Db,
  event: DiagnosticEvent,
  step: BookletStepRecord,
  id?: string,
) {
  try {
    const record = runtimeRecord(event, {
      status: 200,
      requestId: randomUUID(),
      step,
    });
    await writeRuntimeRecord(db, record, 2000, id);
    console.log(JSON.stringify(record));
  } catch (error) {
    if ((error as { code?: number } | null)?.code === 11000) return;
    console.warn(
      JSON.stringify({ event: "booklet-step-record-failed", severity: "warn" }),
    );
  }
}

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));

/**
 * A specialist node started: store its execution ID and Dify's start time on the
 * step's work row, found by `recordChildFailure`'s rule. A stored start is never
 * overwritten, and a start older than the dispatch is a replayed event. With no
 * single match the step has no timer, and a `booklet-step-untimed` record says so.
 */
export async function recordChildStart(
  db: Db,
  job: AiJob,
  productionId: string,
  service: WorkV2["service"],
  node: ProviderNodeObservation,
  session: ClientSession,
  expectedCallId?: string,
) {
  const scope = { ownerId: job.uid, productionId, runId: job._id };
  // A node already recorded on a row is an earlier step a reconnect replays.
  if (
    await work(db).findOne(
      {
        ...scope,
        $or: [
          { nodeExecutionId: node.id },
          { "resultObservation.executionId": node.id },
        ],
      },
      { session, projection: { _id: 1 } },
    )
  )
    return;
  const rows = await work(db)
    .find(
      {
        ...scope,
        service,
        status: { $in: open },
        ...(expectedCallId ? { callId: expectedCallId } : {}),
      },
      { session },
    )
    .limit(2)
    .toArray();
  if (rows.length !== 1) {
    await writeStepRecord(
      db,
      "booklet-step-untimed",
      {
        runId: job._id,
        productionId,
        service,
        nodeExecutionId: node.id,
        matches: rows.length,
      },
      fingerprint([job._id, node.id, "untimed"]),
    );
    return;
  }
  const row = workV2Schema.parse(rows[0]);
  if (row.nodeStartedAt || row.stop) return;
  // Dify's whole-second time; the time the worker received the event otherwise.
  const startedAt = node.startedAt ?? new Date();
  if (
    row.dispatchedAt &&
    startedAt.getTime() < row.dispatchedAt.getTime() - START_BEFORE_DISPATCH_MS
  )
    return;
  await work(db).updateOne(
    {
      _id: row._id,
      ownerId: job.uid,
      productionId,
      status: row.status,
      nodeStartedAt: { $exists: false },
    },
    { $set: { nodeExecutionId: node.id, nodeStartedAt: startedAt } },
    { session },
  );
}

/**
 * A late record of a node whose step the worker stopped: refused, logged, and no
 * row changes. Returns whether the node belonged to a stopped step.
 */
export async function refuseLateResult(
  db: Db,
  job: AiJob,
  productionId: string,
  node: ProviderNodeObservation,
  session: ClientSession,
  row?: WorkV2 | null,
) {
  const stopped =
    row?.stop !== undefined
      ? row
      : await work(db).findOne(
          {
            ownerId: job.uid,
            productionId,
            nodeExecutionId: node.id,
            stop: { $exists: true },
          },
          { session },
        );
  if (!stopped?.stop) return false;
  await writeStepRecord(
    db,
    "booklet-late-result-refused",
    {
      callId: stopped.callId,
      runId: job._id,
      productionId,
      service: stopped.service,
      nodeExecutionId: node.id,
      outcome: node.status === "succeeded" ? "succeeded" : "failed",
      source: "stream",
    },
    fingerprint([stopped._id, node.id, node.status, "late-refused"]),
  );
  return true;
}

/** Dify's own time limit, as the provider's fixed message reports it. */
const difyTimeout = workflowFailure("timed out");

/**
 * Why a Run stopped while a child node ran, for the stop records: the creator's
 * cancellation, or Dify's own time limit. The worker's stop has its own path.
 */
export function otherStopReason(
  job: Pick<AiJob, "cancelRequested" | "stopReason" | "execution">,
): "creator-cancel" | "dify-limit" | null {
  if (job.cancelRequested && job.stopReason !== "step-limit")
    return "creator-cancel";
  if (job.execution?.status === "failed" && job.execution.failure === difyTimeout)
    return "dify-limit";
  return null;
}

/** The fields of a `booklet-step-stopped` record. */
export function stopRecord(
  row: WorkV2,
  reason: "step-limit" | "creator-cancel" | "dify-limit",
  at: Date,
  limitSeconds?: number,
): BookletStepRecord {
  return {
    reason,
    runId: row.runId,
    productionId: row.productionId,
    callId: row.callId,
    service: row.service,
    operation: row.operation,
    ...(row.nodeExecutionId ? { nodeExecutionId: row.nodeExecutionId } : {}),
    ...(row.nodeStartedAt
      ? {
          nodeStartedAt: row.nodeStartedAt.toISOString(),
          secondsRun: seconds(at.getTime() - row.nodeStartedAt.getTime()),
        }
      : {}),
    ...(limitSeconds === undefined ? {} : { limitSeconds }),
  };
}

/**
 * The worker's step check: the first open, timed step of this job past its limit
 * is stopped. In one transaction the job gets `cancelRequested` and
 * `stopReason: "step-limit"`, so a re-claimed job never streams again, and the row
 * turns `failed`, retryable only on its first stop while its retry allowance
 * lasts, with no backoff. A result that landed first wins: nothing is stopped.
 */
export async function checkBookletSteps(
  db: Db,
  job: AiJob,
  limits: StepLimits,
  now = new Date(),
): Promise<boolean> {
  const target = job.run?.target;
  if (
    target?.adapter !== "booklet" ||
    target.version !== "2" ||
    job.cancelRequested ||
    !job.lease
  )
    return false;
  const rows = await work(db)
    .find({
      ownerId: job.uid,
      productionId: target.id,
      runId: job._id,
      status: { $in: open },
      nodeStartedAt: { $exists: true },
      stop: { $exists: false },
    })
    .toArray();
  for (const raw of rows) {
    const row = workV2Schema.parse(raw);
    const limit = stepLimitSeconds(row, limits);
    if (!limit || now.getTime() - row.nodeStartedAt!.getTime() < limit * 1000)
      continue;
    const stopped = await stopStep(db, job, row, limit, limits, now);
    if (!stopped) return false;
    await writeStepRecord(
      db,
      "booklet-step-stopped",
      stopRecord(stopped, "step-limit", now, limit),
      fingerprint([stopped._id, "stopped"]),
    );
    // The stop has committed: a failed signal read must not hide it from the worker,
    // which aborts the stream only when this returns true. Maintenance reads the
    // signals again on its next cycle.
    await stopSignals(db, limits, now).catch(() => undefined);
    return true;
  }
  return false;
}

class NotStopped extends Error {}

async function stopStep(
  db: Db,
  job: AiJob,
  row: WorkV2,
  limitSeconds: number,
  limits: StepLimits,
  now: Date,
) {
  const session = db.client.startSession();
  try {
    let stopped: WorkV2 | null = null;
    await session.withTransaction(async () => {
      stopped = null;
      // 1. The job: a re-claimed job does not stream again; the Run settles as
      // cancelled once Dify reports it stopped.
      const marked = await aiJobs(db).updateOne(
        {
          _id: job._id,
          lease: job.lease,
          leaseUntil: { $gt: now },
          cancelRequested: false,
          status: { $nin: ["succeeded", "failed", "cancelled"] },
        },
        {
          $set: {
            cancelRequested: true,
            stopReason: "step-limit",
            nextAttemptAt: now,
            updatedAt: now,
          },
        },
        { session },
      );
      if (!marked.modifiedCount) throw new NotStopped();
      // 2. The row, at once, without waiting for Dify's record of the node.
      const [previousStops, production] = await Promise.all([
        work(db).countDocuments(
          {
            ownerId: row.ownerId,
            productionId: row.productionId,
            actionKey: row.actionKey,
            stop: { $exists: true },
          },
          { session },
        ),
        db
          .collection<{ _id: string; retryPolicy?: Record<string, number> }>(
            "bookletProductions",
          )
          .findOne({ _id: row.productionId, ownerId: row.ownerId } as never, {
            session,
            projection: { retryPolicy: 1 },
          }),
      ]);
      const allowance = production?.retryPolicy?.[row.category] ?? 0;
      const retryable =
        row.service !== "manager" &&
        row.retryOrdinal < allowance &&
        previousStops < limits.stoppedStepRetries;
      const changes = {
        status: "failed" as const,
        retryable,
        failureReason: STOPPED_REASON,
        stop: { reason: "step-limit" as const, stoppedAt: now, limitSeconds },
        ...(retryable ? { retryNotBefore: now } : {}),
        updatedAt: now,
      };
      const next = workV2Schema.parse({ ...row, ...changes });
      // Only the stop's fields: a write to another field since the read stays.
      const updated = await work(db).updateOne(
        {
          _id: row._id,
          ownerId: row.ownerId,
          productionId: row.productionId,
          status: row.status,
          stop: { $exists: false },
          resultPayload: { $exists: false },
        },
        { $set: changes },
        { session },
      );
      if (!updated.modifiedCount) throw new NotStopped();
      stopped = next;
    });
    return stopped as WorkV2 | null;
  } catch (error) {
    if (error instanceof NotStopped) return null;
    throw error;
  } finally {
    await session.endSession();
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Work rows the worker stopped since `from`; the status index narrows the read. */
export function stoppedSince(db: Db, from: Date) {
  return work(db).countDocuments({
    status: "failed",
    "stop.stoppedAt": { $gte: from },
  });
}

/** Whether the retry breaker holds retries of stopped steps now. */
export async function breakerOpen(
  db: Db,
  limits: Pick<StepLimits, "stopBreakerPerHour">,
  now = new Date(),
) {
  if (!limits.stopBreakerPerHour) return false;
  return (
    (await stoppedSince(db, new Date(now.getTime() - HOUR))) >=
    limits.stopBreakerPerHour
  );
}

/**
 * The two warnings: stopped steps of the last 24 hours at the warning setting
 * (at most one record an hour), and the breaker opening or closing (a record on
 * each change of state). Called after a stop and by maintenance.
 */
export async function stopSignals(db: Db, limits: StepLimits, now: Date) {
  // Every stop reason counts toward the warning, read from the stop records.
  const [day, hour] = await Promise.all([
    limits.stoppedStepsWarn
      ? db
          .collection("runtimeLogs")
          .aggregate<{
            _id: { service: string | null; reason: string | null };
            count: number;
          }>([
            {
              $match: {
                event: "booklet-step-stopped",
                timestamp: { $gte: new Date(now.getTime() - DAY) },
              },
            },
            {
              $group: {
                _id: { service: "$step.service", reason: "$step.reason" },
                count: { $sum: 1 },
              },
            },
          ])
          .toArray()
      : Promise.resolve([]),
    stoppedSince(db, new Date(now.getTime() - HOUR)),
  ]);
  const count = day.reduce((sum, row) => sum + row.count, 0);
  const total = (key: "service" | "reason") => {
    const counts: Record<string, number> = {};
    for (const row of day) {
      const name = row._id[key] ?? "unknown";
      counts[name] = (counts[name] ?? 0) + row.count;
    }
    return counts;
  };
  if (limits.stoppedStepsWarn && count >= limits.stoppedStepsWarn)
    await writeStepRecord(
      db,
      "booklet-stopped-steps-high",
      { count, byService: total("service"), byReason: total("reason") },
      `booklet-stopped-steps-high:${now.toISOString().slice(0, 13)}`,
    );
  const isOpen = !!limits.stopBreakerPerHour && hour >= limits.stopBreakerPerHour;
  const last = await db
    .collection<{ _id: string; step?: { open?: boolean } }>("runtimeLogs")
    .findOne(
      { event: "booklet-stop-breaker" } as never,
      { sort: { timestamp: -1, _id: -1 }, projection: { step: 1 } },
    );
  if ((last?.step?.open ?? false) !== isOpen)
    await writeStepRecord(db, "booklet-stop-breaker", {
      open: isOpen,
      count: hour,
    });
}

/**
 * The report's stopped steps for [from, to) (#64, checkpoint 7): stops by service
 * and reason, retries after a stop, abandoned calls by how they ended with their
 * tokens, and booklets with a step stopped twice.
 */
export async function stoppedStepReport(
  db: Db,
  from: Date,
  to: Date,
  timeoutMS?: number,
) {
  const logs = db.collection("runtimeLogs");
  const range = { $gte: from, $lt: to };
  const [stops, retried, calls, twice] = await Promise.all([
    logs
      .aggregate<{
        _id: { service: string | null; reason: string | null };
        count: number;
      }>(
        [
          { $match: { event: "booklet-step-stopped", timestamp: range } },
          {
            $group: {
              _id: { service: "$step.service", reason: "$step.reason" },
              count: { $sum: 1 },
            },
          },
        ],
        { timeoutMS },
      )
      .toArray(),
    logs.countDocuments(
      { event: "booklet-step-retried", timestamp: range },
      { timeoutMS },
    ),
    logs
      .aggregate<{ _id: string | null; count: number; tokens: number }>(
        [
          { $match: { event: "booklet-abandoned-call", timestamp: range } },
          {
            $group: {
              _id: "$step.outcome",
              count: { $sum: 1 },
              tokens: { $sum: { $ifNull: ["$step.tokens", 0] } },
            },
          },
        ],
        { timeoutMS },
      )
      .toArray(),
    work(db)
      .find(
        { status: "failed", "stop.stoppedAt": range },
        {
          timeoutMS,
          limit: 1000,
          projection: { ownerId: 1, productionId: 1, actionKey: 1 },
        },
      )
      .toArray(),
  ]);
  return {
    stopped: stops
      .map((row) => ({
        service: row._id.service ?? "unknown",
        reason: row._id.reason ?? "unknown",
        count: row.count,
      }))
      .sort(
        (a, b) =>
          a.service.localeCompare(b.service) || a.reason.localeCompare(b.reason),
      ),
    retried,
    abandoned: calls
      .map((row) => ({
        outcome: row._id ?? "unknown",
        count: row.count,
        tokens: row.tokens,
      }))
      .sort((a, b) => a.outcome.localeCompare(b.outcome)),
    stoppedTwice: await stoppedTwice(db, twice, timeoutMS),
  };
}

/** Booklets among `rows` where one step carries two or more stops (at most 100). */
async function stoppedTwice(
  db: Db,
  rows: Pick<WorkV2, "ownerId" | "productionId" | "actionKey">[],
  timeoutMS?: number,
) {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const row of rows) {
    const key = fingerprint([row.ownerId, row.productionId, row.actionKey]);
    if (seen.has(key) || twice.has(row.productionId) || twice.size >= 100)
      continue;
    seen.add(key);
    const stops = await work(db).countDocuments(
      {
        ownerId: row.ownerId,
        productionId: row.productionId,
        actionKey: row.actionKey,
        stop: { $exists: true },
      },
      { timeoutMS, limit: 2 },
    );
    if (stops >= 2) twice.add(row.productionId);
  }
  return [...twice].sort();
}
