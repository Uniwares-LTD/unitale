/* eslint-disable @typescript-eslint/no-explicit-any -- The guard reads and writes untyped JSON, as its Python original does. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  GuardInvalid,
  guardMain,
} from "../../src/lib/server/booklets/guard-v2";

export const python =
  process.env.BOOKLET_PYTHON ??
  (existsSync("output/tooling/python312/python.exe")
    ? resolve("output/tooling/python312/python.exe")
    : "python3");

/** Run one Code node's `main` from its source text. Isolated pure code, not a Dify engine. */
export function runCode(code: string, args: Record<string, unknown>, timeout = 5000) {
  const result = spawnSync(
    python,
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(compile(v['code'],'<actual-dsl-code>','exec'),s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({ code, args }),
      encoding: "utf8",
      timeout,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}

/** Revision 29's Manager, frozen whole: package 0.4.0 removes most of its nodes (#64). */
export const managerRev29Path = "tests/booklet-compat/fixtures/manager-rev29.yaml";
/** Revision 29's `guard` node, as frozen in that fixture. */
export const frozenGuard = (
  parseYaml(readFileSync(resolve(managerRev29Path), "utf8")).workflow.graph.nodes as { id: string; data: { code?: string } }[]
).find((node) => node.id === "guard")!.data.code!;

// A malformed request is refused by both, but the Python text names its own exception
// (KeyError, AttributeError); the port names the JavaScript one. Intended difference.
const malformed = /^The request is malformed \(/;

/** The port's view of one guard call, in the Python node's output shape. */
export function portedGuard(args: any) {
  const context = JSON.parse(args.context);
  const decision =
    typeof args.decision === "string"
      ? JSON.parse(args.decision)
      : (args.decision ?? null);
  const step = guardMain(context, decision, args.carry ?? "", args.carried ?? null);
  return {
    action: step.action,
    request: step.request,
    checkpoint: step.checkpoint,
    paid: step.paid ? "yes" : "no",
    dispatchChild: step.dispatchChild ? "dispatch" : "skip",
    dispatch: step.dispatch,
    sources: step.sources,
    reason: step.reason,
    waitForm: step.waitForm,
    code: step.code,
  };
}

/**
 * Compare one guard call's Python outcome with the port's: the same step, refusal or
 * pause and the same message, or the same failure where revision 29 failed its node.
 */
export function compareGuard(
  args: any,
  outcome: { result: any } | { error: string },
) {
  let ported: ReturnType<typeof portedGuard> | undefined;
  let failure: unknown;
  try {
    ported = portedGuard(args);
  } catch (error) {
    failure = error;
  }
  if ("error" in outcome) {
    assert.ok(
      failure instanceof GuardInvalid || failure instanceof SyntaxError,
      "Python failed (" + outcome.error.trim().split("\n").at(-1) + ") but the port gave " + JSON.stringify(ported ?? String(failure)),
    );
    if (failure instanceof GuardInvalid)
      assert.match(outcome.error, new RegExp("ValueError: " + failure.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    return;
  }
  if (failure) throw failure;
  const python = {
    ...outcome.result,
    request: JSON.parse(outcome.result.request),
    checkpoint: JSON.parse(outcome.result.checkpoint),
    dispatch: JSON.parse(outcome.result.dispatch),
    sources: JSON.parse(outcome.result.sources),
  };
  if (python.action === "rejected" && malformed.test(python.reason)) {
    assert.equal(ported!.action, "rejected");
    assert.match(ported!.reason, malformed);
    return;
  }
  assert.deepEqual(ported, python);
}
