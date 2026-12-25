import "server-only";

/**
 * Time limits for one database operation. `maxTimeMS` stops the work on the server; the
 * signal also covers waiting for a connection and a silent network. The driver applies the
 * signal to a cursor's first batch only, and passes no `maxTimeMS` on for `db.command`.
 * Its own `timeoutMS` no longer has any effect, so do not pass it.
 */
export function readLimit(ms?: number) {
  if (ms === undefined) return {};
  return { maxTimeMS: ms, signal: AbortSignal.timeout(ms) };
}

// Writes whose caller stopped waiting but that still wait for, or hold, a connection.
let abandoned = 0;
const MAX_ABANDONED = 4;

/**
 * A write takes no abort signal: on a client-side timeout the caller stops waiting, and
 * whether the write was applied is unknown. While the database is stalled, only a few
 * abandoned writes may remain, so they cannot use up the shared connections.
 */
export async function writeWithin<T>(
  ms: number,
  write: (limit: { maxTimeMS: number }) => Promise<T>,
): Promise<T> {
  if (abandoned >= MAX_ABANDONED)
    throw new DOMException("Earlier writes are still waiting.", "TimeoutError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const written = write({ maxTimeMS: ms });
  try {
    return await Promise.race([
      written,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abandoned++;
          const settled = () => void abandoned--;
          written.then(settled, settled);
          reject(new DOMException("The write took too long.", "TimeoutError"));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const MAX_TIME_EXPIRED = 50;
// The driver reports an expired signal under its own names, by where the wait ended.
const LIMIT_ERRORS = new Set([
  "TimeoutError",
  "MongoOperationTimeoutError",
  "MongoWaitQueueTimeoutError",
]);
/** Whether a failure is one of the limits above running out. */
export function timeLimitReached(failure: unknown) {
  return (
    failure instanceof Error &&
    (LIMIT_ERRORS.has(failure.name) ||
      ("code" in failure && failure.code === MAX_TIME_EXPIRED))
  );
}
