import assert from "node:assert/strict";
import { test } from "node:test";
import { guardMain } from "../../src/lib/server/booklets/guard-v2";
import { fingerprint } from "../../src/lib/server/foundation/canonical";

// #251 audit item 12: retrying a failed final correction (retryOrdinal > 0) is allowed
// once registered; a fresh correction past the limit is still refused.
function run(retryOrdinal: number) {
  const request = {
    service: "art-director",
    contractVersion: 2,
    operation: "character_spec",
    callId: "corr-call-1",
    sources: [],
    references: [],
    items: [{ itemId: "friend-1.character_spec", targetId: "friend-1" }],
  };
  return guardMain(
    {
      checkpoint: {},
      checkpointVersion: 1,
      fence: 1,
      usage: { canDispatch: true },
      corrections: [
        { rootId: "friend-1-image-spec", family: "text", used: 3, limit: 3 },
      ],
      work: [
        {
          callId: "corr-call-1",
          status: "registered",
          requestHash: fingerprint(request),
          dispatchReady: true,
          retryOrdinal,
          correction: { rootId: "friend-1-image-spec", family: "text" },
        },
      ],
    },
    {
      action: "art-director",
      request_json: JSON.stringify(request),
      reason: "retry failed final correction",
    },
  );
}

test("guard allows retrying a failed last correction and refuses a fresh one past the limit", () => {
  const fresh = run(0);
  assert.equal(fresh.action, "rejected");
  assert.match(fresh.reason, /correction allowance is used up/);

  const retry = run(1);
  assert.equal(retry.action, "art-director");
  assert.equal(retry.paid, true);
});
