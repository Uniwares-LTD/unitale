import "server-only";
import { adminAuth } from "./firebase";

type AccountState = {
  disabled: boolean;
  emailVerified: boolean;
  validAfter: number;
};
type Cached = { state: AccountState; fetchedAt: number };

/** How long MCP tool calls may reuse one Firebase account lookup for the same account (#64). */
export const accountCheckTtlMs = 5 * 60_000;
/** A slower Firebase lookup fails closed instead of using up the caller's time. */
export const accountCheckTimeoutMs = 3_000;
const maxEntries = 1_000;

const cacheHolder = globalThis as typeof globalThis & {
  unibaseWorkerAccountCache?: Map<string, Cached>;
};
const cache = () => (cacheHolder.unibaseWorkerAccountCache ??= new Map());

/** Drops cached account states (tests). */
export function clearWorkerAccountCache() {
  cache().clear();
}

async function lookup(
  uid: string,
  timeoutMs: number,
): Promise<AccountState | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const user = await Promise.race([
      adminAuth().getUser(uid),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Firebase account check timed out.")),
          timeoutMs,
        );
      }),
    ]);
    return {
      disabled: user.disabled,
      emailVerified: user.emailVerified,
      validAfter: Math.floor(
        Date.parse(user.tokensValidAfterTime ?? "1970-01-01") / 1000,
      ),
    };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "auth/user-not-found"
    )
      return null;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a Run may still act for this account: enabled, verified, and not
 * signed out everywhere after the Run's authorization time.
 *
 * Callers look Firebase up fresh by default. Run MCP tool calls pass
 * `maxAgeMs: accountCheckTtlMs`: they call this on every tool call, and a slow
 * Google round trip used up the tool limit (#64). A change made only in
 * Firebase therefore reaches running Run tools within five minutes, while job
 * admission, resume and automatic answers still see it at once. Suspension in
 * the application is checked separately, from the database, on every call.
 */
export async function authorizeWorkerAccount(
  uid: string,
  authTime: number,
  options: {
    now?: number;
    timeoutMs?: number;
    maxAgeMs?: number;
    /** Called with the milliseconds of each Firebase lookup actually made (#64). */
    onLookup?: (ms: number) => void;
  } = {},
) {
  const now = options.now ?? Date.now();
  const entries = cache();
  let cached = entries.get(uid);
  const maxAgeMs = options.maxAgeMs ?? 0;
  // Fresh unless the caller accepts an answer this old; a clock step backwards refreshes.
  if (
    !cached ||
    maxAgeMs <= 0 ||
    now < cached.fetchedAt ||
    now - cached.fetchedAt >= maxAgeMs
  ) {
    const looked = performance.now();
    const state = await lookup(
      uid,
      options.timeoutMs ?? accountCheckTimeoutMs,
    ).finally(() => options.onLookup?.(performance.now() - looked));
    // A missing account is not cached: it stays refused until it exists.
    if (!state) {
      entries.delete(uid);
      return false;
    }
    cached = { state, fetchedAt: now };
    entries.delete(uid);
    entries.set(uid, cached);
    if (entries.size > maxEntries)
      entries.delete(entries.keys().next().value as string);
  }
  const { state } = cached;
  return !state.disabled && state.emailVerified && authTime >= state.validAfter;
}
