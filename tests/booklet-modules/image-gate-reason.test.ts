import assert from "node:assert/strict";
import { test } from "node:test";
import { guardMain } from "../../src/lib/server/booklets/guard-v2";

// #64 K11 review: a picture's own usage gate names why it is closed when the book's
// text work is still allowed. (The compat suite's guard runs the frozen revision 29 code,
// so the TypeScript guard is checked here.)
const pause = (usage: Record<string, unknown>) =>
  guardMain(
    { checkpoint: {}, checkpointVersion: 1, fence: 1, usage },
    {
      action: "image-executor",
      request_json: JSON.stringify({ operation: "generate", callId: "c" }),
      reason: "draw",
    },
  );

test("an image usage_gate pause names the image reason; a book reason wins", () => {
  const closed = { canDispatch: true, canDispatchImage: false };
  const named = pause({
    ...closed,
    imageReason: "production_usage_bound_reached",
  });
  assert.equal(named.code, "usage_gate");
  assert.match(
    named.reason,
    /image-executor work for this booklet now \(production_usage_bound_reached\): its image calls/,
  );
  const bookReason = pause({
    ...closed,
    reason: "ai_modes_unavailable",
    imageReason: "production_usage_bound_reached",
  });
  assert.match(bookReason.reason, /now \(ai_modes_unavailable\): /);
  assert.doesNotMatch(bookReason.reason, /production_usage_bound_reached/);
  const bare = pause(closed);
  assert.equal(bare.code, "usage_gate");
  assert.doesNotMatch(bare.reason, /\(/);
  assert.match(bare.reason, /now: its image calls/);
});
