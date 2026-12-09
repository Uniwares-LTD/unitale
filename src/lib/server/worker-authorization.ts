import "server-only";
import { adminAuth } from "./firebase";

type AccountState = {
  disabled: boolean;
  emailVerified: boolean;
  validAfter: number;
};
type Cached = { state: AccountState; expiresAt: number };

/** How long one Firebase account lookup answers for the same account (#64). */
export const accountCheckTtlMs = 5 * 60_000;
/** A slower Firebase lookup fails closed instead of using up the caller's time. */
export const accountCheckTimeoutMs = 3_000;
const maxEntries = 1_000;

const cacheHolder = globalThis as typeof globalThis & {
  unibaseWorkerAccountCache?: Map<string, Cached>;
};
const cache = () => (cacheHolder.unibaseWorkerAccountCache ??= new Map());

/** Drops cached account states, for tests and an operator-triggered refresh. */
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
 * The Firebase lookup is cached per account for five minutes: Run tools call
 * this on every MCP call, and a slow Google round trip used up the tool limit
 * (#64). A change made only in Firebase therefore reaches running Runs within
 * five minutes. Suspension in the application is checked separately, from the
 * database, on every call.
 */
export async function authorizeWorkerAccount(
  uid: string,
  authTime: number,
  options: { now?: number; timeoutMs?: number } = {},
) {
  const now = options.now ?? Date.now();
  const entries = cache();
  let cached = entries.get(uid);
  if (!cached || cached.expiresAt <= now) {
    const state = await lookup(uid, options.timeoutMs ?? accountCheckTimeoutMs);
    // A missing account is not cached: it stays refused until it exists.
    if (!state) {
      entries.delete(uid);
      return false;
    }
    cached = { state, expiresAt: now + accountCheckTtlMs };
    entries.delete(uid);
    entries.set(uid, cached);
    if (entries.size > maxEntries)
      entries.delete(entries.keys().next().value as string);
  }
  const { state } = cached;
  return !state.disabled && state.emailVerified && authTime >= state.validAfter;
}
