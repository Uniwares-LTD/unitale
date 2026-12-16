// How the book page learns about changes (#64, commitment 8): a long poll,
// or the 2 s poll for a minute after the long poll failed. Pure, so it is
// tested without a browser.

/** The 2 s poll that replaces the long poll after a failure. */
export const POLL_MS = 2_000;
/** How long the page stays on the 2 s poll after a long poll failed. */
export const FALLBACK_MS = 60_000;
/** A long poll starts no sooner than this after the previous one started. */
export const LONG_POLL_SPACING_MS = 1_000;

export type Delivery = { fallbackUntil: number };

/** What is left of the spacing after a long poll that started at `startedAt`. */
export function spacingLeft(startedAt: number, now: number) {
  return Math.max(0, startedAt + LONG_POLL_SPACING_MS - now);
}

/** What the page does next: a long poll, or one 2 s poll step. */
export function nextDelivery(state: Delivery, now: number) {
  return now < state.fallbackUntil
    ? ({ kind: "poll", delayMs: POLL_MS } as const)
    : ({ kind: "long-poll" } as const);
}

/**
 * After a long poll: whether to read the conversation, how long to wait before
 * the next step, and the new state. A 429 or any other failure moves the page
 * to the 2 s poll for a minute, then it tries the long poll again.
 */
export function afterLongPoll(
  state: Delivery,
  outcome: "changed" | "unchanged" | "failed",
  startedAt: number,
  now: number,
) {
  if (outcome === "failed")
    return {
      state: { fallbackUntil: now + FALLBACK_MS },
      refresh: false,
      delayMs: 0,
    };
  return {
    state,
    refresh: outcome === "changed",
    delayMs: spacingLeft(startedAt, now),
  };
}

/**
 * After the read a changed long poll asked for: a failed read moves the page to
 * the 2 s poll for a minute, like a failed long poll, instead of a new long poll
 * that reports the same change again each second (#64, from checkpoint 2b).
 */
export function afterRead(state: Delivery, ok: boolean, now: number): Delivery {
  return ok ? state : { fallbackUntil: now + FALLBACK_MS };
}

/**
 * One conversation read at a time (#64 R2 item 6). A newer stamp that arrives
 * while a read is in flight marks it stale: the read is repeated when it ends,
 * so a change is never missed, and only one repeat is queued however many arrive.
 */
export type Reading = { inFlight: boolean; repeat: boolean };

/** A read is wanted: start one, or mark the one in flight to repeat. */
export function wantRead(state: Reading): { start: boolean; state: Reading } {
  return state.inFlight
    ? { start: false, state: { inFlight: true, repeat: true } }
    : { start: true, state: { inFlight: true, repeat: false } };
}

/** A read ended: read again if a newer stamp arrived during it. */
export function readEnded(state: Reading): { again: boolean; state: Reading } {
  return state.repeat
    ? { again: true, state: { inFlight: true, repeat: false } }
    : { again: false, state: { inFlight: false, repeat: false } };
}
