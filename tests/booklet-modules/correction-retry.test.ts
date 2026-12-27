import assert from "node:assert/strict";
import { test } from "node:test";
import {
  carriedDecision,
  guardMain,
} from "../../src/lib/server/booklets/guard-v2";
import { fingerprint } from "../../src/lib/server/foundation/canonical";

// #251 audit item 12: retrying a failed final correction (retryOrdinal > 0) is allowed
// once registered; a fresh correction past the limit is still refused.
function run(retryOrdinal: number, carried = false) {
  const request = {
    service: "art-director",
    contractVersion: 2,
    operation: "character_spec",
    callId: "corr-call-1",
    sources: [],
    references: [],
    items: [{ itemId: "friend-1.character_spec", targetId: "friend-1" }],
  };
  const context = {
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
  };
  // The exchange recalls registered work this way, after Continue too.
  if (carried) {
    const carry = JSON.stringify(request);
    const decision = carriedDecision(carry, context);
    return guardMain(context, decision, carry, decision);
  }
  return guardMain(context, {
    action: "art-director",
    request_json: JSON.stringify(request),
    reason: "retry failed final correction",
  });
}

test("guard allows retrying a failed last correction and refuses a fresh one past the limit", () => {
  const fresh = run(0);
  assert.equal(fresh.action, "rejected");
  assert.match(fresh.reason, /correction allowance is used up/);

  const retry = run(1);
  assert.equal(retry.action, "art-director");
  assert.equal(retry.paid, true);
});

test("registered work past its allowance asks the creator when recalled, and never pauses (#251)", () => {
  const recalled = run(0, true);
  assert.equal(recalled.action, "rejected");
  assert.match(recalled.reason, /^Ask the creator what to do with this item/);
  assert.equal(run(1, true).action, "art-director");
});

test("used-up corrections of several items never add up to a pause (#251)", () => {
  const next = (note: string, count = 1) =>
    guardMain(
      {
        checkpoint: {
          refusals: [1, 2, 3].map((n) => ({
            action: "reconcile_work",
            requestHash: `hash-${n}`,
            count,
            note,
          })),
        },
        checkpointVersion: 1,
        fence: 1,
        usage: { canDispatch: true },
        corrections: [],
        work: [],
      },
      {
        action: "reconcile_work",
        request_json: JSON.stringify({ callId: "call-9" }),
        reason: "Go on with open work.",
      },
    );
  const usedUp =
    "Refused begin_work: Ask the creator what to do with this item: its correction allowance is ";
  assert.notEqual(next(usedUp + "exhausted.").action, "pause");
  assert.notEqual(next(usedUp + "used up.").action, "pause");
  // Sent again and again without asking, they stop too.
  assert.equal(next(usedUp + "used up.", 3).action, "pause");
  // Other refusals still stop a Manager that only guesses.
  assert.equal(next("Refused begin_work: Send a callId.").action, "pause");
});
