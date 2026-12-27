import "server-only";
import type { ClientSession, Db } from "mongodb";
import { aiJobs, type AiJob } from "../ai/jobs";
import type { ProviderExecution } from "../ai/types";
import { autoContinueShowMs, endedEarly } from "./page-state";
import { signalBooklet } from "./signals";
import { writeStepRecord } from "./step-limits";

/**
 * A booklet Run that ended at its own step budget, or whose workflow crashed with no
 * outcome (#251), carries on without the creator, with the page closed or open (#64, K8,
 * owner decision 2026-12-20: paid work is not wasted),
 * within the same limit of 4 Runs in a row as the page's pause. The continue itself is the
 * creator's Continue (`carryOn` in the application facade runs the same function under the
 * Run's own actor), so it never charges and never needs fresh consent.
 *
 * Two triggers, one operation. The Run's settlement writes `autoContinue: due` in its own
 * transaction (`markAutoContinue`); the worker then continues once the attempt's writes
 * have committed (`continueSettled`), and its maintenance cycle continues any `due` Run
 * that was not (a restart in between, a failed attempt): `autoContinueMaintenance`.
 * Every path uses the key derived from the stopped Run, so concurrent workers, the cycle
 * and the creator's page start at most one Run.
 */

/** The cycle leaves a Run this young to the worker that settled it. */
export const AUTO_CONTINUE_GRACE_MS = 15_000;
const SWEEP_EVERY_MS = 20_000;
const SWEEP_LIMIT = 10;
/** Failed attempts (errors, not refusals) before the Run is left to the creator. */
export const AUTO_CONTINUE_MAX_TRIES = 5;
/**
 * How long a start that cannot begin yet (the account's concurrency cap, Runs disabled, a
 * blip after the flow committed) or an error is tried again, from the Run's end; it is the
 * time the page keeps saying the book carries on. Then the Run is declined and the page
 * shows Continue. With the cycle's 20 s that is about 5 tries.
 */
export const AUTO_CONTINUE_RETRY_MS = autoContinueShowMs;
/** The worker's attempt-end continue waits this long; the cycle takes over after. */
export const AUTO_CONTINUE_SETTLED_MS = 20_000;

/** The cycle's lookup of `due` Runs. */
export async function createAutoContinueIndexes(db: Db) {
  await aiJobs(db).createIndex(
    { "autoContinue.at": 1 },
    { partialFilterExpression: { "autoContinue.state": "due" } },
  );
}

function bookletTarget(job: Pick<AiJob, "run">) {
  const target = job.run?.target;
  return target?.adapter === "booklet" && target.version === "2"
    ? target
    : null;
}

/**
 * Inside the Run's settlement transaction: marks a booklet Run that ended at the step
 * budget, or whose workflow crashed, as due, unless the creator asked to cancel it. One
 * write, only for such a Run.
 */
export async function markAutoContinue(
  db: Db,
  job: AiJob,
  result: ProviderExecution,
  session: ClientSession,
) {
  if (!bookletTarget(job)) return;
  // Reading the outcome is not database work: a failure here never fails the settlement.
  try {
    if (!endedEarly({ execution: result })) return;
  } catch {
    return;
  }
  // The guard is in the write, so a cancel or a step-limit stop that landed after the
  // job was claimed leaves no mark. The status is checked when the continue starts
  // (`canStartNewAttempt`): it is only set after this transaction.
  await aiJobs(db).updateOne(
    {
      _id: job._id,
      uid: job.uid,
      cancelRequested: { $ne: true },
      stopReason: { $exists: false },
    },
    { $set: { autoContinue: { state: "due", at: new Date() } } },
    { session },
  );
}

/** A reason as a record's count name. */
const reasonName = (reason: string) =>
  /^[a-z]/.test(reason)
    ? reason.replace(/[^a-z0-9_-]/g, "-").slice(0, 64)
    : "other";

/**
 * Continues one `due` Run's booklet. Returns whether this call settled the Run's mark
 * (started or declined it); a concurrent call that lost, or a Run with no mark, returns
 * false. An error that is not a refusal leaves the mark for the next cycle, up to
 * `AUTO_CONTINUE_MAX_TRIES`.
 */
export async function carryOnBooklet(db: Db, jobId: string) {
  const job = await aiJobs(db).findOne({
    _id: jobId,
    "autoContinue.state": "due",
  });
  const target = job && bookletTarget(job);
  if (!job || !target || !job.autoContinue) return false;
  const close = async (state: "started" | "declined", reason?: string) => {
    // A concurrent call that found the Run already continued closed it as superseded
    // first: the call that started it still records the start.
    const closed = await aiJobs(db).updateOne(
      {
        _id: job._id,
        $or: [
          { "autoContinue.state": "due" },
          ...(state === "started"
            ? [
                {
                  "autoContinue.state": "declined" as const,
                  "autoContinue.reason": "superseded",
                },
              ]
            : []),
        ],
      },
      {
        $set: {
          "autoContinue.state": state,
          "autoContinue.at": new Date(),
          ...(reason ? { "autoContinue.reason": reason } : {}),
        },
      },
    );
    return closed.modifiedCount === 1;
  };
  let outcome:
    { started: true } | { started: false; reason: string; transient?: boolean };
  try {
    const { workerBookletApplication } = await import("./application-request");
    outcome = await workerBookletApplication(db, {
      uid: job.uid,
      authTime: job.authTime,
    }).carryOn(target.id, job._id);
  } catch {
    outcome = { started: false, reason: "error", transient: true };
  }
  // A start that cannot begin yet, or an error, is tried again by the cycle for a bounded
  // time; the same key resumes a flow that already committed. Then the creator presses.
  if (!outcome.started && outcome.transient) {
    const tries = (job.autoContinue.tries ?? 0) + 1;
    const waited = Date.now() - job.autoContinue.at.getTime();
    if (tries < AUTO_CONTINUE_MAX_TRIES && waited < AUTO_CONTINUE_RETRY_MS) {
      await aiJobs(db).updateOne(
        { _id: job._id, "autoContinue.state": "due" },
        { $set: { "autoContinue.tries": tries } },
      );
      return false;
    }
  }
  const mine = await close(
    outcome.started ? "started" : "declined",
    outcome.started ? undefined : outcome.reason,
  );
  if (mine) {
    // Identifiers and counts only, never content. A Run the creator continued first is
    // not a refusal.
    if (outcome.started)
      await writeStepRecord(db, "booklet-auto-continued", {
        productionId: target.id,
        runId: job.run!.logicalId,
      });
    else if (outcome.reason !== "superseded")
      await writeStepRecord(db, "booklet-auto-continue-refused", {
        productionId: target.id,
        runId: job.run!.logicalId,
        count: 1,
        byReason: { [reasonName(outcome.reason)]: 1 },
      });
  }
  // The page shows the pause once the mark is declined, or the new Run once started.
  await signalBooklet(db, target.id);
  return mine;
}

/** The worker's call at the end of each attempt: continues this Run if it is due. */
export async function continueSettled(db: Db, job: AiJob) {
  if (!bookletTarget(job)) return;
  // A slow database never holds the worker's job slot: the cycle picks the Run up. The
  // call itself is safe to leave running (one key, a conditional mark).
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    carryOnBooklet(db, job._id),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, AUTO_CONTINUE_SETTLED_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

// When this process last swept, per database.
const lastSweep = new Map<string, number>();

/**
 * Worker maintenance, at most every 20 seconds and 10 Runs a cycle: continues Runs left
 * `due` for longer than the grace (the worker that settled them restarted, or failed).
 */
export async function autoContinueMaintenance(db: Db, now: Date) {
  const key = db.databaseName;
  if (now.getTime() - (lastSweep.get(key) ?? 0) < SWEEP_EVERY_MS) return false;
  lastSweep.set(key, now.getTime());
  const due = await aiJobs(db)
    .find(
      {
        "autoContinue.state": "due",
        "autoContinue.at": {
          $lte: new Date(now.getTime() - AUTO_CONTINUE_GRACE_MS),
        },
      },
      {
        sort: { "autoContinue.at": 1 },
        limit: SWEEP_LIMIT,
        projection: { _id: 1 },
      },
    )
    .toArray();
  let worked = false;
  for (const { _id } of due)
    worked = (await carryOnBooklet(db, _id).catch(() => false)) || worked;
  return worked;
}

/** Tests: forget when the cycle last ran. */
export function resetAutoContinueMaintenance() {
  lastSweep.clear();
}
