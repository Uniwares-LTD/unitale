import "server-only";

import { setTimeout as delay } from "node:timers/promises";
import type { ChangeStream, Db } from "mongodb";
import { aiJobs } from "./jobs";

/** A due time further ahead than this is left to the poll. */
const DUE_WAKE_MAX_MS = 5 * 60_000;
const DUE_WAKE_SLACK_MS = 10;
/** A failing change stream is logged at most this often. */
const FAILURE_LOG_EVERY_MS = 60_000;

type JobChange = {
  fullDocument?: { nextAttemptAt?: unknown };
  updateDescription?: { updatedFields?: { nextAttemptAt?: unknown } };
};

/** The due time a job change set, if any. */
function dueOf(change: JobChange) {
  const value =
    change.updateDescription?.updatedFields?.nextAttemptAt ??
    change.fullDocument?.nextAttemptAt;
  return value instanceof Date ? value.getTime() : null;
}

/**
 * Wakes idle job slots when a job may have become claimable (#64): a new job, or a
 * change to a job's due time or lease. A due time set a little ahead (a retry in
 * 1-2 s) wakes the slots again when it comes. Polling every `pollMs` stays, for
 * other jobs that become due by time and while the change stream is down; the
 * stream reopens after an error.
 */
export function createJobWake(
  db: Db,
  stop: AbortSignal,
  pollMs = 2000,
  warn: (record: Record<string, unknown>) => void = (record) =>
    console.warn(JSON.stringify(record)),
) {
  const waiters = new Set<() => void>();
  // Counts wakes, so a wake that came while a slot looked for work is not missed.
  let generation = 0;
  let stream: ChangeStream | undefined;
  let closed = false;
  const notify = () => {
    generation++;
    for (const wake of [...waiters]) wake();
  };
  // One timer per due time ahead.
  const due = new Map<number, ReturnType<typeof setTimeout>>();
  const wakeAt = (at: number | null) => {
    if (at === null || due.has(at) || closed) return;
    const wait = at - Date.now();
    if (wait <= 0 || wait > DUE_WAKE_MAX_MS) return;
    // A timer can fire a millisecond early, before the claim sees the job due.
    const timer = setTimeout(() => {
      due.delete(at);
      notify();
    }, wait + DUE_WAKE_SLACK_MS);
    timer.unref?.();
    due.set(at, timer);
  };
  // A stream that keeps failing is logged when it first fails and then once a minute,
  // never with the error's message, which can carry connection details.
  let lastFailureLogAt = -Infinity;
  let failures = 0;
  function reportFailure(error: unknown) {
    failures++;
    const at = Date.now();
    if (at - lastFailureLogAt < FAILURE_LOG_EVERY_MS) return;
    lastFailureLogAt = at;
    const fields = error as { name?: unknown; codeName?: unknown };
    warn({
      event: "job-wake-stream-failed",
      severity: "warn",
      error: typeof fields?.name === "string" ? fields.name : "Error",
      ...(typeof fields?.codeName === "string"
        ? { codeName: fields.codeName }
        : {}),
      failures,
      fallback: `poll-${pollMs}ms`,
    });
    failures = 0;
  }
  async function follow() {
    while (!closed && !stop.aborted) {
      try {
        stream = aiJobs(db).watch([
          {
            $match: {
              $or: [
                { operationType: "insert" },
                {
                  operationType: "update",
                  $or: [
                    {
                      "updateDescription.updatedFields.nextAttemptAt": {
                        $exists: true,
                      },
                    },
                    {
                      "updateDescription.updatedFields.leaseUntil": {
                        $exists: true,
                      },
                    },
                  ],
                },
              ],
            },
          },
          {
            $project: {
              _id: 1,
              "fullDocument.nextAttemptAt": 1,
              "updateDescription.updatedFields.nextAttemptAt": 1,
            },
          },
        ]);
        for await (const change of stream) {
          notify();
          wakeAt(dueOf(change as JobChange));
        }
      } catch (error) {
        // The poll covers the gap until the stream is open again (#64, item 13).
        if (!closed && !stop.aborted) reportFailure(error);
      }
      await stream?.close().catch(() => undefined);
      if (!closed)
        await delay(pollMs, undefined, { signal: stop }).catch(() => undefined);
    }
  }
  const running = follow();
  return {
    generation: () => generation,
    /** Resolves on a wake after `since` (a `generation()`), after `pollMs`, or on stop. */
    wait(since?: number) {
      return new Promise<void>((resolve) => {
        if (since !== undefined && since !== generation) return resolve();
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          stop.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, pollMs);
        waiters.add(done);
        stop.addEventListener("abort", done, { once: true });
        if (stop.aborted) done();
      });
    },
    async close() {
      closed = true;
      for (const timer of due.values()) clearTimeout(timer);
      due.clear();
      await stream?.close().catch(() => undefined);
      notify();
      await running;
    },
  };
}

/**
 * Runs `slots` job loops (#64). Slot `i` works only while `active()` exceeds `i`, so
 * lowering the setting parks the extra slots after their current job. A slot that
 * did work looks for the next job at once; an idle slot waits for a wake.
 */
export async function runJobSlots(options: {
  slots: number;
  active: () => number;
  work: () => Promise<boolean>;
  wait: (since?: number) => Promise<void>;
  generation?: () => number;
  stopping: () => boolean;
}) {
  await Promise.all(
    Array.from({ length: options.slots }, async (_, slot) => {
      while (!options.stopping()) {
        const since = options.generation?.();
        const worked = slot < options.active() ? await options.work() : false;
        if (!worked && !options.stopping()) await options.wait(since);
      }
    }),
  );
}
