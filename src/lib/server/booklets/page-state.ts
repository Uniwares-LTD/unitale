import "server-only";
import type { Db } from "mongodb";
import { aiJobs, type AiJob } from "../ai/jobs";
import {
  pauseMessageFor,
  stepOf,
  stopKeyOf,
  usageReasonOf,
  usageReasons,
  type BookletStep,
  type PauseMessage,
} from "../../../project/booklets/page-progress";

/** The longest Manager pause reason the page shows (the contract allows the same). */
export const pauseReasonMax = 500;
/** How many Runs in a row may end at the step limit before the page stops continuing itself. */
export const autoContinueRuns = 4;

/**
 * The book page's progress line and pause message (#64, checkpoint 7). The step
 * comes from the Run's newest dispatched work row; the message from the Run's
 * finish (its job status, failure and the Manager's outcome code) and, for a step
 * the worker stopped, whether that step can be tried again. `service` is that work
 * row's service, also read when `readStep` asks for it outside a wait: the page's
 * stage activity comes from it. `pauseReason` is the Manager's own reason when it
 * paused on purpose.
 */
export async function bookletPageState(
  db: Db,
  uid: string,
  production: {
    _id: string;
    stopRequested?: { reason: "account" | "run" | "change" };
    subjects: {
      id: string;
      kind: string;
      artifacts: { id: string; kind: string }[];
    }[];
  },
  latest: AiJob | null,
  working: boolean,
  readStep = working,
): Promise<{
  step: BookletStep | null;
  pause: PauseMessage | null;
  pauseReason: string | null;
  service: string | null;
  autoContinue: boolean;
}> {
  if (!latest)
    return {
      step: null,
      pause: null,
      pauseReason: null,
      service: null,
      autoContinue: false,
    };
  const work = db.collection<{
    service: string;
    operation: string;
    targetIds: string[];
    retryable: boolean;
  }>("bookletWork");
  const row =
    working || readStep
      ? await work.findOne(
          {
            ownerId: uid,
            productionId: production._id,
            runId: latest._id,
            status: "dispatching",
          },
          {
            sort: { updatedAt: -1 },
            projection: { service: 1, operation: 1, targetIds: 1 },
          },
        )
      : null;
  const service = row?.service ?? null;
  if (working)
    return {
      step: row ? stepOf(row, production.subjects) : null,
      pause: null,
      pauseReason: null,
      service,
      autoContinue: false,
    };
  let stopped: "retryable" | "final" | null = null;
  if (latest.stopReason === "step-limit") {
    const row = await work.findOne(
      {
        ownerId: uid,
        productionId: production._id,
        runId: latest._id,
        stop: { $exists: true },
      },
      { projection: { retryable: 1 } },
    );
    stopped = row?.retryable ? "retryable" : "final";
  }
  const outcome = outcomeOf(latest);
  // The same guard stop in two Runs in a row (same code, same refused action):
  // the step keeps stopping. Only a guard stop reads the Run before this one.
  const stopKey = stopKeyOf(outcome.code, outcome.reason ?? outcome.message);
  let repeated = false;
  if (stopKey) {
    const before = await aiJobs(db).findOne(
      {
        uid,
        "run.target.adapter": "booklet",
        "run.target.version": "2",
        "run.target.id": production._id,
        $or: [
          { createdAt: { $lt: latest.createdAt } },
          { createdAt: latest.createdAt, _id: { $lt: latest._id } },
        ],
      },
      {
        sort: { createdAt: -1, _id: -1 },
        projection: { "execution.outputs.booklet_result": 1 },
      },
    );
    if (before) {
      const earlier = outcomeOf(before);
      repeated =
        stopKeyOf(earlier.code, earlier.reason ?? earlier.message) === stopKey;
    }
  }
  const pause = pauseMessageFor({
    status: latest.status,
    failure: latest.failure,
    code: typeof outcome.code === "string" ? outcome.code : null,
    usageReason: usageReasonFromOutcome(outcome),
    stopReason: production.stopRequested?.reason ?? null,
    stopped,
    repeated,
  });
  // The Manager's own pause carries a readable reason its prompt writes for the
  // creator; the page shows it under the general pause message only, never under
  // a charge or stopped-step message that took precedence (owner decision 2026-12-15).
  const reason =
    pause === "general" &&
    outcome.code === "paused" &&
    typeof outcome.reason === "string"
      ? outcome.reason.trim().slice(0, pauseReasonMax) || null
      : null;
  // A Run that only ran out of steps is carried on without the creator: the page presses
  // Continue itself, while fewer than `autoContinueRuns` Runs in a row ended that way
  // (owner decision 2026-12-19). A book that keeps running out shows the pause instead.
  let autoContinue = false;
  if (pause === "general" && outcome.code === "step_budget") {
    const recent = await aiJobs(db)
      .find(
        {
          uid,
          "run.target.adapter": "booklet",
          "run.target.version": "2",
          "run.target.id": production._id,
        },
        {
          sort: { createdAt: -1, _id: -1 },
          limit: autoContinueRuns,
          projection: { "execution.outputs.booklet_result": 1 },
        },
      )
      .toArray();
    autoContinue =
      recent.length < autoContinueRuns ||
      recent.some((job) => outcomeOf(job).code !== "step_budget");
  }
  return { step: null, service, pauseReason: reason, pause, autoContinue };
}

/** The usage reason an outcome names: in its text, or as the data field `usageReason`. */
export function usageReasonFromOutcome(outcome: {
  reason?: unknown;
  message?: unknown;
  usageReason?: unknown;
}) {
  return (
    usageReasonOf(outcome.message) ??
    usageReasonOf(outcome.reason) ??
    usageReasons.find((reason) => reason === outcome.usageReason) ??
    null
  );
}

/** A Run's `booklet_result` as an object; an unreadable one is empty. */
function outcomeOf(job: Pick<AiJob, "execution">) {
  let outcome: {
    code?: unknown;
    reason?: unknown;
    message?: unknown;
    usageReason?: unknown;
  } = {};
  try {
    const raw = job.execution?.outputs?.booklet_result;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object") outcome = parsed;
  } catch {
    // An unreadable outcome gets the general message.
  }
  return outcome;
}
