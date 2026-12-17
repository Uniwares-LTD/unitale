import assert from "node:assert/strict";
import { test } from "node:test";
import { guardMain } from "../../src/lib/server/booklets/guard-v2";
import { stopKeyOf } from "../../src/project/booklets/page-progress";

// #64 P3: the book page keys a guard stop by its code and refused action. The guard is
// server-only, so this check runs with the booklet modules (react-server conditions).

// The keys must come from the guard's own reasons: a reworded template that no longer
// names its action would otherwise key every refusal by code alone.
test("stopKeyOf reads the action from the guard's real refusal reasons", () => {
  const stop = (checkpoint: Record<string, unknown>) => {
    const step = guardMain(
      { checkpoint, checkpointVersion: 1, fence: 1 },
      { action: "bogus_action", request_json: "{}", reason: "r" },
    );
    return { code: step.code, key: stopKeyOf(step.code, step.reason) };
  };
  // Refused three times, with different arguments.
  assert.deepEqual(
    stop({ refusals: [{ action: "bogus_action", count: 2, note: "n" }] }),
    { code: "app_refused", key: "app_refused:bogus_action" },
  );
  // The same request again straight after its refusal.
  const first = guardMain(
    { checkpoint: {}, checkpointVersion: 1, fence: 1 },
    { action: "bogus_action", request_json: "{}", reason: "r" },
  );
  const requestHash = (
    first.checkpoint.state.pending as { requestHash: string }
  ).requestHash;
  assert.deepEqual(
    stop({
      lastResult: { refused: true, action: "bogus_action", requestHash },
    }),
    { code: "app_refused", key: "app_refused:bogus_action" },
  );
});
