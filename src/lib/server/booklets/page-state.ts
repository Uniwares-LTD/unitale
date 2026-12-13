import "server-only";
import type { Db } from "mongodb";
import type { AiJob } from "../ai/jobs";
import {
  pauseMessageFor,
  stepOf,
  usageReasonOf,
  type BookletStep,
  type PauseMessage,
} from "../../../project/booklets/page-progress";

/**
 * The book page's progress line and pause message (#64, checkpoint 7). The step
 * comes from the Run's newest dispatched work row; the message from the Run's
 * finish (its job status, failure and the Manager's outcome code) and, for a step
 * the worker stopped, whether that step can be tried again.
 */
export async function bookletPageState(
  db: Db,
  uid: string,
  production: {
    _id: string;
    subjects: {
      id: string;
      kind: string;
      artifacts: { id: string; kind: string }[];
    }[];
  },
  latest: AiJob | null,
  working: boolean,
): Promise<{ step: BookletStep | null; pause: PauseMessage | null }> {
  if (!latest) return { step: null, pause: null };
  const work = db.collection<{
    service: string;
    operation: string;
    targetIds: string[];
    retryable: boolean;
  }>("bookletWork");
  if (working) {
    const row = await work.findOne(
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
    );
    return { step: row ? stepOf(row, production.subjects) : null, pause: null };
  }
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
  let outcome: { code?: unknown; reason?: unknown; message?: unknown } = {};
  try {
    const raw = latest.execution?.outputs?.booklet_result;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object") outcome = parsed;
  } catch {
    // An unreadable outcome gets the general message.
  }
  return {
    step: null,
    pause: pauseMessageFor({
      status: latest.status,
      failure: latest.failure,
      code: typeof outcome.code === "string" ? outcome.code : null,
      usageReason:
        usageReasonOf(outcome.message) ?? usageReasonOf(outcome.reason),
      stopped,
    }),
  };
}
