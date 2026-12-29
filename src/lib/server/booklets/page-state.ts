import "server-only";
import type { Db } from "mongodb";
import { aiJobs, type AiJob } from "../ai/jobs";
import { callLimits } from "./change-allowance";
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
 * How long the page keeps saying the book carries on by itself after its Run ended at the
 * step budget. The server continues at once, or on the worker's next maintenance cycle,
 * and retries a start that could not begin yet for this long (the same bound); past it,
 * or once the server declined, the page shows the pause and its button (#64, K8).
 */
export const autoContinueShowMs = 2 * 60_000;
/**
 * How long after the creator confirmed a change at a question the page shows the book as
 * working while the Run it ended stops: longer than the change request's own wait for
 * that Run (25 s by default) plus the revision's start.
 */
export const changeStartShowMs = 60_000;

/**
 * Whether the workflow itself crashed: the provider reports it failed and the Manager left
 * no outcome (#251, Dify runs 64ff4e90 and a19fc5e8: one app call timed out or failed, its
 * reply was empty and the next node stopped the workflow). Every pause the Manager or the
 * app chose carries an outcome with a code, so none of them counts.
 */
export function workflowCrashed(job: Pick<AiJob, "execution">) {
  return (
    job.execution?.status === "failed" &&
    Object.keys(outcomeOf(job)).length === 0
  );
}

/** Whether a Run ended in a way the server may carry on from by itself. */
export function endedEarly(job: Pick<AiJob, "execution">) {
  return outcomeOf(job).code === "step_budget" || workflowCrashed(job);
}

/**
 * The one rule behind automatic continuation, for the page and the server (#64, K8,
 * owner decision 2026-12-20): the newest Run ended at the step budget or crashed, and fewer
 * than `autoContinueRuns` Runs in a row did. A second crash in a row is not a blip: the
 * creator continues it. `recent` is the booklet's newest Runs, newest first.
 */
export function autoContinueStreakAllows(recent: Pick<AiJob, "execution">[]) {
  const [newest, before] = recent;
  return (
    newest !== undefined &&
    endedEarly(newest) &&
    !(workflowCrashed(newest) && before && workflowCrashed(before)) &&
    (recent.length < autoContinueRuns ||
      recent.slice(0, autoContinueRuns).some((job) => !endedEarly(job)))
  );
}

/** A booklet's newest Runs, newest first: what `autoContinueStreakAllows` reads. */
export function recentBookletRuns(db: Db, uid: string, productionId: string) {
  return aiJobs(db)
    .find(
      {
        uid,
        "run.target.adapter": "booklet",
        "run.target.version": "2",
        "run.target.id": productionId,
      },
      {
        sort: { createdAt: -1, _id: -1 },
        limit: autoContinueRuns,
        projection: {
          "execution.status": 1,
          "execution.outputs.booklet_result": 1,
        },
      },
    )
    .toArray();
}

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
    stopRequested?: { at?: Date; reason: "account" | "run" | "change" };
    usage?: { textCalls: number };
    creativeConfigSnapshot?: Limits["creativeConfigSnapshot"];
    changeAllowances?: Limits["changeAllowances"];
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
    textSpent: textAllowanceSpent(production),
    cause: outcome.cause,
  });
  // The Manager's own pause carries a readable reason its prompt writes for the
  // creator; the page shows it under the general pause message only, never under
  // a charge or stopped-step message that took precedence (owner decision 2026-12-15),
  // nor under the translated message of a cause it named (#271, 2026-12-23).
  const reason =
    pause === "general" &&
    outcome.code === "paused" &&
    typeof outcome.reason === "string"
      ? outcome.reason.trim().slice(0, pauseReasonMax) || null
      : null;
  // A Run that only ran out of steps, or whose workflow crashed, is carried on by the
  // server, with the page open or not, while fewer than `autoContinueRuns` Runs in a row ended that way (owner decisions
  // 2026-12-19 and 2026-12-20). The page only shows that the book carries on, while the
  // server has neither started nor refused it (the Run's `autoContinue` mark is `due`);
  // a refusal, or the fourth Run in a row, shows the pause with its button.
  let autoContinue = false;
  if (
    (pause === "run-length" ||
      ((pause === "provider-error" || pause === "service-busy") &&
        workflowCrashed(latest))) &&
    latest.autoContinue?.state === "due" &&
    Date.now() - latest.autoContinue.at.getTime() < autoContinueShowMs
  )
    autoContinue = autoContinueStreakAllows(
      await recentBookletRuns(db, uid, production._id),
    );
  // A confirmed change ends the Run waiting on its question, and the creator's own
  // request starts the revision as soon as that Run has ended: the page keeps showing
  // the work, not a pause, for that handover (owner, 2026-12-21). A change that has not
  // started by then shows the pause and its Continue button.
  const changeAt = production.stopRequested?.at;
  if (
    pause === "change-starting" &&
    changeAt !== undefined &&
    Date.now() - changeAt.getTime() < changeStartShowMs
  )
    autoContinue = true;
  return { step: null, service, pauseReason: reason, pause, autoContinue };
}

type Limits = Parameters<typeof callLimits>[0];

/** Whether the book has used all its text calls, its changes' included, by its usage totals (D21). */
export function textAllowanceSpent(production: {
  usage?: { textCalls: number };
  creativeConfigSnapshot?: Limits["creativeConfigSnapshot"];
  changeAllowances?: Limits["changeAllowances"];
}) {
  const { usage, creativeConfigSnapshot, changeAllowances } = production;
  return (
    !!usage &&
    !!creativeConfigSnapshot &&
    usage.textCalls >=
      callLimits({ creativeConfigSnapshot, changeAllowances }).maxTextCalls
  );
}

/**
 * Whether a booklet's newest Run ended at the book's own limit: the page's "book-limit"
 * pause, where the creator may finish the book as it is (owner decision 2026-12-22).
 * A stop flag or a stopped step takes precedence, as on the page.
 */
export function endedAtBookLimit(
  latest: AiJob | null,
  stopReason: "account" | "run" | "change" | null,
  textSpent = false,
) {
  if (!latest) return false;
  const outcome = outcomeOf(latest);
  return (
    pauseMessageFor({
      status: latest.status,
      failure: latest.failure,
      code: typeof outcome.code === "string" ? outcome.code : null,
      usageReason: usageReasonFromOutcome(outcome),
      stopReason,
      stopped: latest.stopReason === "step-limit" ? "final" : null,
      textSpent,
    }) === "book-limit"
  );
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
export function outcomeOf(job: Pick<AiJob, "execution">) {
  let outcome: {
    code?: unknown;
    reason?: unknown;
    message?: unknown;
    usageReason?: unknown;
    cause?: unknown;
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
