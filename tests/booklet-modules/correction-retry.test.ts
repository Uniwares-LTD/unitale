import assert from "node:assert/strict";
import { test } from "node:test";
import {
  carriedDecision,
  consumeRefusal,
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

test("other refusals never hide the eighth used-up one (#251)", () => {
  type Checkpoint = ReturnType<typeof consumeRefusal>["state"];
  // Other work is saved in between, so the eight-idle-steps pause never comes first.
  const refuse = (
    checkpoint: Checkpoint,
    n: number,
    rejected: string,
    action = "art-director",
  ) => ({
    ...consumeRefusal(
      checkpoint,
      action,
      { callId: `call-${n}` },
      { requestHash: `hash-${n}` },
      { rejected },
    ).state,
    idle: 0,
  });
  const next = (checkpoint: Checkpoint) =>
    guardMain(
      {
        checkpoint,
        checkpointVersion: 1,
        fence: 1,
        usage: { canDispatch: true },
        corrections: [],
        work: [],
      },
      { action: "art-director", request_json: "{}", reason: "Correct it." },
    ).action;
  const usedUp =
    "Ask the creator what to do with this item: its correction allowance is used up; do not correct it again.";
  let checkpoint: Checkpoint = {};
  // Between them, another specialist's used-up corrections and a plain mistake.
  for (let n = 1; n <= 7; n++) {
    checkpoint = refuse(checkpoint, n, usedUp);
    checkpoint = refuse(checkpoint, 100 + n, usedUp, "page-composer");
  }
  checkpoint = refuse(checkpoint, 200, "Send a callId.");
  assert.notEqual(next(checkpoint), "pause");
  checkpoint = refuse(checkpoint, 8, usedUp);
  assert.equal(next(checkpoint), "pause");
  // One right after the eighth does not hide it either.
  checkpoint = refuse(checkpoint, 201, "Send a callId.", "begin_work");
  assert.equal(next(checkpoint), "pause");
  // Plain mistakes still keep only the last ones.
  for (let n = 300; n < 340; n++)
    checkpoint = refuse(checkpoint, n, "Send a callId.", "begin_work");
  assert.equal(checkpoint.refusals.length, 15 + 8);
});
