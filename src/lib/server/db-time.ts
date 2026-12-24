import "server-only";

/**
 * Time limits for one database operation. `maxTimeMS` stops the work on the server; the
 * client-side half also covers waiting for a connection and a silent network. The driver's
 * own `timeoutMS` has no effect since 7.8, so do not pass it.
 */
export function readLimit(ms?: number) {
  if (ms === undefined) return {};
  return { maxTimeMS: ms, signal: AbortSignal.timeout(ms) };
}

/**
 * A write takes no abort signal: on a client-side timeout the caller stops waiting, and
 * whether the write was applied is unknown.
 */
export async function writeWithin<T>(
  ms: number,
  write: (limit: { maxTimeMS: number }) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      write({ maxTimeMS: ms }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new DOMException("The write took too long.", "TimeoutError"),
            ),
          ms,
        );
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
