/* eslint-disable @typescript-eslint/no-explicit-any -- Guard fixtures are untyped JSON, as the Python node reads them. */
import assert from "node:assert/strict";
import test from "node:test";
import { fingerprint as hash } from "../../src/lib/server/foundation/canonical";
import {
  carriedDecision,
  guardMain,
  withGuardOptions,
} from "../../src/lib/server/booklets/guard-v2";
import { compareGuard, frozenGuard, runCode } from "./guard-compare";

// The exchange (#64, checkpoint 3) takes over revision 29's `guard` node. Each case runs
// the frozen Python and the app's port on the same context and decision; both must give
// the same step, refusal or pause with the same message, or fail where Python failed.
// `native-package.test.ts` also compares every guard call its own fixtures make.

function context(): any {
  return {
    checkpointVersion: 4,
    fence: 7,
    checkpoint: {},
    sources: [],
    work: [],
    assessments: [],
    corrections: [],
    usage: { canDispatch: true, canDispatchImage: true },
    policyBinding: "policy-1",
    reviewerBinding: "reviewer-1",
  };
}
function child(service = "manuscript", operation = "write"): any {
  return {
    contractVersion: 2,
    invocationId: "invocation-1",
    callId: "call-1",
    service,
    operation,
    intent: "create",
    items: [{ itemId: "item-1", input: {} }],
    sources: [],
    references: [],
    constraints: {},
  };
}
function registered(c: any, r: any, extra: object = {}) {
  c.work.push({ callId: r.callId, requestHash: hash(r), status: "registered", service: r.service, ...extra });
  return c;
}
const decision = (action: string, request: unknown, reason = "fixture") => ({
  action,
  request_json: typeof request === "string" ? request : JSON.stringify(request),
  reason,
});
const human = (parts: unknown[]) => ({
  turn: { version: 1, parts },
  presentation: { version: 1, cards: [] },
});

type Case = { name: string; args: any; expect: RegExp };
const cases: Case[] = [];
const add = (name: string, c: any, d: any, expect: RegExp, extra: object = {}) =>
  cases.push({ name, args: { context: JSON.stringify(c), decision: d, ...extra }, expect });

// Refusals (the model reads the note next turn).
add("unknown action", context(), decision("delete_everything", {}), /Unsupported action/);
add("request is not an object", context(), decision("index", "[1]"), /request_json must be one JSON object/);
{
  const c = { ...context(), indexComplete: true, index: [{ id: "s1", artifacts: [{ id: "a1" }] }] };
  add("already indexed", c, decision("index", { subjects: [{ id: "s1" }], artifacts: [{ subjectId: "s1", artifactId: "a1" }] }), /already indexed/);
}
add("new work without targets", context(), decision("manuscript", child()), /registration\.targets/);
{
  const r = child();
  const c = registered(context(), r);
  c.work[0].status = "succeeded";
  add("existing work already ran", c, decision("manuscript", r), /already exists with status succeeded/);
}
add("question without one part", context(), decision("request_human", human([])), /exactly one question, styles or approval/);
add("question with cards", context(), decision("request_human", { ...human([{ type: "question" }]), presentation: { version: 1, cards: ["x"] } }),
  /presentation must be exactly/);
add("registration of an unknown service", context(),
  decision("begin_work", { action: "register", childRequest: { ...child(), service: "painter" }, targets: ["a1"] }), /Complete child request required/);
{
  const r = child();
  add("service differs from the action", registered(context(), r), decision("manuscript", { ...r, service: "art-director" }),
    /service\/version mismatch/, { carry: JSON.stringify(r) });
}
{
  const r = child();
  const c = registered(context(), r);
  c.work[0].requestHash = "f".repeat(64);
  add("changed registered work is recalled, not sent", c, decision("manuscript", r), /^fixture$/);
}
{
  const r = child();
  add("retry backoff pending", registered(context(), r, { dispatchReady: false }), decision("manuscript", r), /Retry backoff pending/,
    { carry: JSON.stringify(r) });
}
{
  const r = child();
  add("cancelled booklet", { ...registered(context(), r), cancelled: true }, decision("manuscript", r), /Child dispatch currently blocked/,
    { carry: JSON.stringify(r) });
}
{
  const r = child("image-executor", "generate");
  const c = registered(context(), r);
  c.usage = { canDispatch: true, canDispatchImage: true };
  c.leaseHeld = true;
  add("lease held", c, decision("image-executor", r), /Child dispatch currently blocked/, { carry: JSON.stringify(r) });
}
{
  const r = child();
  const c = registered(context(), r, { correction: { rootId: "root-1", family: "text" } });
  c.corrections = [{ rootId: "root-1", family: "text", used: 3, limit: 3 }];
  add("correction allowance used up", c, decision("manuscript", r), /correction allowance exhausted/, { carry: JSON.stringify(r) });
}
{
  const prepared: any = { callId: "prepare-1", prompt: "a lantern" };
  prepared.requestHash = hash({ callId: "prepare-1", prompt: "a lantern" });
  const same = { ...child("image-executor", "generate"), items: [{ itemId: "item-1", input: { prepared: { ...prepared, callId: "call-1" } } }] };
  add("generate reuses its prepare call", registered(context(), same), decision("image-executor", same), /distinct callId/,
    { carry: JSON.stringify(same) });
  const r = { ...child("image-executor", "generate"), items: [{ itemId: "item-1", input: { prepared } }] };
  add("generate without a request review", registered(context(), r), decision("image-executor", r), /Exact independent preflight pass/,
    { carry: JSON.stringify(r) });
}
add("acceptance without a review", context(),
  decision("record_acceptance", { revisionId: "rev-1", contentHash: "a".repeat(64), targetIds: ["a1"], assetIds: [] }), /Review exact artifact/);
add("complete without whole-book coverage", context(), decision("complete", { manifestRevisionId: "manifest-1" }), /coverage incomplete/);
add("wait for unknown work", context(), decision("wait", { callId: "missing" }), /Wait requires \{callId\}/);
add("sources are not tuples", context(), decision("save_revision", { artifactId: "a1", sources: ["x"] }), /sources must be a list/);
add("items are not objects", context(), decision("save_revision", { artifactId: "a1", items: [1] }), /items must be a list of objects/);
add("checkpoint too large", context(), decision("save_revision", { artifactId: "a1", mutationKey: "k".repeat(70000) }),
  /does not fit the checkpoint/);
{
  const r = { ...child("image-executor", "generate"), items: [{ itemId: "item-1" }] };
  add("malformed request", registered(context(), r), decision("image-executor", r), /The request is malformed/, { carry: JSON.stringify(r) });
}
// Pauses (the Run ends with a readable reason).
add("pause with a reason", context(), decision("pause", {}, "Waiting for the creator."), /Waiting for the creator\./);
add("pause without a reason", context(), decision("pause", {}, ""), /paused without giving a reason/);
add("no progress", { ...context(), checkpoint: { idle: 8, journal: [{ action: "read_document", outcome: "ok" }] } },
  decision("index", { subjects: [], artifacts: [] }), /made no progress in 8 steps/);
add("unchanged re-read", { ...context(), checkpoint: { lastResult: { unchanged: true, kind: "work", id: "w1" } } },
  decision("read_document", { kind: "work", id: "w1" }), /kept re-reading an unchanged work document/);
add("usage gate", { ...context(), usage: { canDispatch: false, reason: "production_usage_bound_reached" } },
  decision("manuscript", child()), /cannot run manuscript work .*production_usage_bound_reached/);
add("refused three times", { ...context(), checkpoint: { refusals: [{ action: "index", requestHash: "x", count: 3, note: "Bad index." }] } },
  decision("index", { subjects: [], artifacts: [] }), /index requests were refused three times; the last reason: Bad index\./);
{
  const request = { subjects: [], artifacts: [] };
  add("same request refused twice", { ...context(), checkpoint: { refusals: [{ action: "index", requestHash: hash(request), count: 2, note: "No." }] } },
    decision("index", request), /refused the same index request 2 times/);
  add("repeat of a refused request", { ...context(), checkpoint: { lastResult: { refused: true, action: "index", requestHash: hash(request), note: "Bad." } } },
    decision("index", request), /repeated a index request that had just been refused: Bad\./);
}
{
  const rejectedHash = hash(["rejected", "index", "[1]"]);
  add("repeat of a rejected request", { ...context(), checkpoint: { lastResult: { refused: true, action: "index", requestHash: rejectedHash } } },
    decision("index", "[1]"), /repeated a index request that had just been refused/);
  add("third rejection", { ...context(), checkpoint: { refusals: [{ action: "index", count: 2 }] } }, decision("index", "[1]"),
    /index requests were refused three times/);
}
// Failures: revision 29 failed its node here; the exchange pauses instead (see below).
add("private binding", context(), decision("index", { subjects: [], artifacts: [], runContext: "x" }), /private bindings/);
{
  const r = { ...child(), sources: [{ artifactId: "a", revisionId: "r", contentHash: "0".repeat(64), content: { kind: "x" } }] };
  add("modified source content", registered(context(), r), decision("manuscript", r), /Modified source content/, { carry: JSON.stringify(r) });
}
{
  const r = child();
  add("carried call changed", registered(context(), { ...r, intent: "revise" }), decision("manuscript", r), /reconcile before replay/,
    { carry: JSON.stringify(r) });
}

for (const { name, args, expect } of cases)
  test("guard refusal matches revision 29: " + name, () => {
    let outcome: { result: any } | { error: string };
    try {
      outcome = { result: runCode(frozenGuard, args) };
    } catch (error) {
      outcome = { error: String((error as Error).message) };
    }
    assert.match("error" in outcome ? outcome.error : outcome.result.reason, expect);
    compareGuard(args, outcome);
  });

/**
 * Where the exchange intends to differ from revision 29, with the reason. The exchange
 * test in tests/accounts/booklet-exchange.test.ts covers each from the exchange side.
 */
export const intendedDifferences = [
  { what: "Generate no longer needs a passing image_request review of its prepared request", why: "D5" },
  { what: "Several actions in one decision; the first refusal stops the rest and the earlier ones stand", why: "D13" },
  { what: "A node failure (private bindings, modified source content, a changed carried call, an unexpected error) replies next: pause instead of failing the Run", why: "D13: the exchange never answers with an MCP error" },
  { what: "begin_work and a specialist action merge into `service`, which registers and dispatches in one exchange; recall happens inside it", why: "merged action" },
  { what: "read_document, record_evidence, lease, sources, transfer and recall have no exchange action; the context carries their facts", why: "merged action" },
  { what: "record_assessment runs inside the review chain, not as a Manager action", why: "merged action (commitment 2)" },
  { what: "The text of a malformed-request refusal names the JavaScript error, not the Python one", why: "port" },
  { what: "A turn may ask 1 to 4 questions instead of exactly one interaction; a style choice or approval still stands alone", why: "owner decision, 2026-12-13" },
] as const;

test("batched questions: with the exchange's options, a turn asks up to four questions", () => {
  const ask = (id: string) => ({ type: "question", id, kind: "text", prompt: "Who?", options: [], freeText: true });
  const approval = { type: "approval", target: { artifactId: "a", revisionId: "r", contentHash: "0".repeat(64) }, subject: "it" };
  const batched = (parts: unknown[]) => withGuardOptions({ batchedQuestions: true }, () => guardMain(context(), decision("request_human", human(parts))));
  // Revision 29 refuses two questions; the exchange asks them together.
  assert.equal(guardMain(context(), decision("request_human", human([ask("a"), ask("b")]))).action, "rejected");
  for (const count of [1, 2, 4])
    assert.equal(batched(Array.from({ length: count }, (_, i) => ask("q" + i))).action, "request_human", String(count));
  for (const parts of [Array.from({ length: 5 }, (_, i) => ask("q" + i)), [ask("a"), approval], [approval, approval]]) {
    const step = batched(parts);
    assert.equal(step.action, "rejected");
    assert.match(step.reason, /exactly one styles or approval part, or 1 to 4 question parts/);
  }
});

test("D5: with the exchange's options, Generate goes on without a request review", () => {
  const prepared: any = { callId: "prepare-1", prompt: "a lantern" };
  prepared.requestHash = hash({ callId: "prepare-1", prompt: "a lantern" });
  const r = { ...child("image-executor", "generate"), items: [{ itemId: "item-1", input: { prepared } }] };
  const c = registered(context(), r);
  const carry = JSON.stringify(r);
  const old = guardMain(c, decision("image-executor", r), carry, decision("image-executor", r));
  assert.equal(old.action, "rejected");
  assert.match(carriedDecision(carry, c).reason, /preflight pass/);
  const step = withGuardOptions({ generateNeedsPreflight: false }, () =>
    guardMain(c, decision("image-executor", r), carry, decision("image-executor", r)));
  assert.equal(step.action, "image-executor");
  assert.equal(step.paid, true);
  assert.equal(carriedDecision(carry, c, { generateNeedsPreflight: false }).action, "image-executor");
  assert.ok(intendedDifferences.length >= 6);
});

test("for the 0.4.0 Manager, a refusal of existing work names reconcile_work, never a document read", () => {
  // The other refusal that named a read ("is unregistered, changed ...") needs a request whose hash
  // matched registered work and then differs, which only a carried decision reaches; that path
  // fails as invalid without a note.
  const r = child();
  const c = registered(context(), r);
  c.work[0].status = "succeeded";
  const refusal = (noReads: boolean) => withGuardOptions({ noReads }, () => guardMain(structuredClone(c), decision("manuscript", r)));
  const quiet = refusal(true);
  assert.equal(quiet.action, "rejected");
  assert.match(String(quiet.reason), /already exists with status succeeded.*reconcile_work\.$/);
  assert.doesNotMatch(String(quiet.reason), /read_document|read its document/);
  // Revision 29's wording stays for the carried Manager.
  assert.match(String(refusal(false).reason), /reconcile_work\/read its document\.$/);
});
