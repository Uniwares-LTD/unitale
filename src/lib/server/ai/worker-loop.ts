import "server-only";

import type { ChangeStream, Db } from "mongodb";
import { aiJobs } from "./jobs";

/**
 * Wakes idle job slots when a job may have become claimable (#64): a new job, or a
 * change to a job's due time or lease. Polling every `pollMs` stays, for jobs that
 * become due by time and while the change stream is down; the stream reopens after
 * an error.
 */
export function createJobWake(db: Db, stop: AbortSignal, pollMs = 2000) {
  const waiters = new Set<() => void>();
  // Counts wakes, so a wake that came while a slot looked for work is not missed.
  let generation = 0;
  let stream: ChangeStream | undefined;
  let closed = false;
  const notify = () => {
    generation++;
    for (const wake of [...waiters]) wake();
  };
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
          { $project: { _id: 1 } },
        ]);
        for await (const change of stream) {
          void change;
          notify();
        }
      } catch {
        // The poll covers the gap until the stream is open again.
      }
      await stream?.close().catch(() => undefined);
      if (!closed) await sleep(pollMs, stop);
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
      await stream?.close().catch(() => undefined);
      notify();
      await running;
    },
  };
}

function sleep(ms: number, stop: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.addEventListener("abort", done, { once: true });
  });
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
