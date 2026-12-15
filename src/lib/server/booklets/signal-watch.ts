import "server-only";

import type { ChangeStream, Db } from "mongodb";
import { bookletSignals, bookletStamp } from "./signals";

/** A long poll returns empty after this long; the page then asks again. */
export const LONG_POLL_MS = 25_000;
/** While the change stream is down, a waiting request checks the stamp this often. */
export const FALLBACK_CHECK_MS = 1_000;
/** A closed or failed change stream opens again after this long. */
const REOPEN_MS = 1_000;

type Watch = {
  open: boolean;
  stopped: boolean;
  waiters: Map<string, Set<() => void>>;
  stream?: ChangeStream;
};

// One change stream per database for the whole web process, kept on globalThis
// so a development reload does not open a second one (#64, commitment 8).
const shared = globalThis as typeof globalThis & {
  __bookletSignalWatch?: Map<string, Watch>;
};

function watchFor(db: Db) {
  const watches = (shared.__bookletSignalWatch ??= new Map());
  const watch = watches.get(db.databaseName);
  if (watch) return watch;
  const created: Watch = { open: false, stopped: false, waiters: new Map() };
  watches.set(db.databaseName, created);
  void follow(db, created);
  return created;
}

async function follow(db: Db, watch: Watch) {
  while (!watch.stopped) {
    try {
      watch.stream = bookletSignals(db).watch(
        [{ $project: { documentKey: 1 } }],
        { maxAwaitTimeMS: 10_000 },
      );
      watch.stream.on("resumeTokenChanged", () => (watch.open = true));
      for await (const change of watch.stream) {
        watch.open = true;
        const id = String(
          (change as { documentKey?: { _id?: unknown } }).documentKey?._id,
        );
        for (const wake of [...(watch.waiters.get(id) ?? [])]) wake();
      }
    } catch {
      if (!watch.stopped)
        console.warn(
          '{"event":"booklet-signal-stream-failed","severity":"warn"}',
        );
    }
    watch.open = false;
    await watch.stream?.close().catch(() => undefined);
    watch.stream = undefined;
    // Everyone waiting checks the stamp again, so a change during the gap is seen.
    for (const set of watch.waiters.values())
      for (const wake of [...set]) wake();
    if (!watch.stopped)
      await new Promise((resolve) => setTimeout(resolve, REOPEN_MS).unref());
  }
}

/**
 * Closes the shared stream of a database for good. Waits that follow check the
 * stamp once a second, as when the stream is down; tests use it for that path.
 */
export async function stopBookletSignalWatch(db: Db) {
  const watch = shared.__bookletSignalWatch?.get(db.databaseName);
  if (!watch) return;
  watch.stopped = true;
  watch.open = false;
  await watch.stream?.close().catch(() => undefined);
}

/**
 * Waits until the booklet's stamp differs from `after`, and returns the new
 * stamp; returns null after `timeoutMs` without a change or when `signal`
 * aborts. Subscribes before it reads the stamp, so no change is missed.
 */
export async function waitForBookletChange(
  db: Db,
  productionId: string,
  after: string,
  options: { signal?: AbortSignal; timeoutMs?: number; checkMs?: number } = {},
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? LONG_POLL_MS;
  const checkMs = options.checkMs ?? FALLBACK_CHECK_MS;
  const watch = watchFor(db);
  const deadline = Date.now() + timeoutMs;
  let wake: () => void = () => undefined;
  let woken = false;
  const listener = () => {
    woken = true;
    wake();
  };
  let set = watch.waiters.get(productionId);
  if (!set) watch.waiters.set(productionId, (set = new Set()));
  set.add(listener);
  try {
    for (;;) {
      woken = false;
      const stamp = await bookletStamp(db, productionId);
      if (stamp !== after) return stamp;
      const left = deadline - Date.now();
      if (left <= 0 || options.signal?.aborted) return null;
      await new Promise<void>((resolve) => {
        if (woken) return resolve();
        const done = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", done);
          wake = () => undefined;
          resolve();
        };
        // Without an open stream, the stamp is checked once a second instead.
        const timer = setTimeout(
          done,
          watch.open ? left : Math.min(left, checkMs),
        );
        wake = done;
        options.signal?.addEventListener("abort", done, { once: true });
      });
    }
  } finally {
    set.delete(listener);
    if (!set.size) watch.waiters.delete(productionId);
  }
}
