import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FALLBACK_MS,
  POLL_MS,
  afterLongPoll,
  nextDelivery,
  spacingLeft,
} from "../src/project/booklets/conversation/delivery";

// #64, commitment 8: the book page long-polls, and falls back to the 2 s poll
// for a minute after a long poll fails.
test("the book page long-polls, and polls for a minute after a failure", () => {
  const start = { fallbackUntil: 0 };
  assert.deepEqual(nextDelivery(start, 10_000), { kind: "long-poll" });
  // A change reads the conversation; the next long poll starts 1 s after this one.
  assert.deepEqual(afterLongPoll(start, "changed", 10_000, 10_200), {
    state: start,
    refresh: true,
    delayMs: 800,
  });
  // After the read, only what is left: a 300 ms read leaves 500 ms, a slow one none.
  assert.equal(spacingLeft(10_000, 10_500), 500);
  assert.equal(spacingLeft(10_000, 11_400), 0);
  // Empty after 25 s: no read, and the next long poll starts at once.
  assert.deepEqual(afterLongPoll(start, "unchanged", 10_000, 35_000), {
    state: start,
    refresh: false,
    delayMs: 0,
  });
  // A 429 or any other failure: the 2 s poll for a minute, then the long poll.
  const failed = afterLongPoll(start, "failed", 10_000, 10_100);
  assert.deepEqual(failed, {
    state: { fallbackUntil: 10_100 + FALLBACK_MS },
    refresh: false,
    delayMs: 0,
  });
  assert.deepEqual(nextDelivery(failed.state, 10_100), {
    kind: "poll",
    delayMs: POLL_MS,
  });
  assert.deepEqual(nextDelivery(failed.state, 10_100 + FALLBACK_MS - 1), {
    kind: "poll",
    delayMs: POLL_MS,
  });
  assert.deepEqual(nextDelivery(failed.state, 10_100 + FALLBACK_MS), {
    kind: "long-poll",
  });
});
