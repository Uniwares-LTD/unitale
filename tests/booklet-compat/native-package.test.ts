/* eslint-disable @typescript-eslint/no-explicit-any -- Mutable JSON fixtures and parsed Dify DSL deliberately do not duplicate schemas as TypeScript contracts. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fingerprint as hash } from "../../src/lib/server/foundation/canonical";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { managerRev29Path } from "./guard-compare";
import { parseResult } from "../../src/lib/contracts/runs";
import { providerRefusal } from "../../src/lib/server/ai/provider-errors";
import { inspectDifyWorkflow } from "../../src/lib/server/runs/dify-capabilities";
import { humanRequestInputV2Schema } from "../../src/lib/server/booklets/documents-v2";
import {
  checkReply,
  encodeReply,
  readTurn,
} from "../../src/project/booklets/turn-contract";

// Inspect actual DSL and execute isolated pure Code functions. This is not a Dify engine.
const root = resolve("docs/features/booklet-generation/workflow-package");
const roles = [
  "manager",
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "image-executor",
  "quality-reviewer",
];
const apps = Object.fromEntries(
  roles.map((role) => [
    role,
    parse(readFileSync(resolve(root, role, "workflow.yaml"), "utf8")),
  ]),
);
const python =
  process.env.BOOKLET_PYTHON ??
  (existsSync("output/tooling/python312/python.exe")
    ? resolve("output/tooling/python312/python.exe")
    : "python3");
// Revision 29's code nodes run from the frozen fixture; 0.4.0 removes them (#64).
const managerRev29 = parse(readFileSync(managerRev29Path, "utf8"));
function code(role: string, id: string) {
  // Revision 29's Manager code nodes run from the frozen fixture; the current
  // Manager's own code nodes (bind) from the package.
  const find = (app: any) =>
    app.workflow.graph.nodes.find((n: any) => n.id === id);
  return (
    role === "manager"
      ? (find(managerRev29) ?? find(apps.manager))
      : find(apps[role])
  ).data.code as string;
}
function run(role: string, id: string, args: Record<string, unknown>) {
  return runPython(role, id, args);
}
function runPython(role: string, id: string, args: Record<string, unknown>) {
  const result = spawnSync(
    python,
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(compile(v['code'],'<actual-dsl-code>','exec'),s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({ code: code(role, id), args }),
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}
/** A model-caused defect comes back as a failed item naming the broken rule,
 * instead of an exception that ends the Manager's run (#64). */
function broken(role: string, args: Record<string, unknown>) {
  const result = JSON.parse(run(role, "pack", args).result);
  const item = result.items.find((i: any) => i.status === "failed");
  assert.ok(item, "expected a failed item");
  assert.deepEqual(item.proposals, []);
  assert.match(item.limitations[0], /^contract: /);
  return item.limitations[0] as string;
}
const fixture = JSON.parse(
  readFileSync(resolve(root, "fixtures/behavior-cases.json"), "utf8"),
);
function request(service = "story-planner", operation = "concept"): any {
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
function context(): any {
  return {
    checkpointVersion: 4,
    fence: 7,
    sources: [],
    work: [],
    assessments: [],
    corrections: [],
    usage: { canDispatch: true },
    policyBinding: "policy-1",
    reviewerBinding: "reviewer-1",
  };
}
function guard(action: string, args: any, c = context()) {
  return run("manager", "guard", {
    context: JSON.stringify(c),
    decision: { action, request_json: JSON.stringify(args), reason: "fixture" },
  });
}
// A model mistake is not sent and not raised: the note reaches the model next turn (#64).
function rejected(attempt: () => any, note: RegExp) {
  const out = attempt();
  assert.equal(out.action, "rejected");
  assert.equal(out.paid, "no");
  assert.equal(out.dispatchChild, "skip");
  assert.match(out.reason, note);
  return out;
}
function register(r: any, c = context(), correction?: any) {
  c.sources = r.sources;
  const meaningful = {
    ...r,
    references: r.references.map((ref: any) =>
      Object.fromEntries(
        Object.entries(ref).filter(
          ([key]) => !["nativeFileId", "url"].includes(key),
        ),
      ),
    ),
  };
  c.work.push({
    callId: r.callId,
    requestHash: hash(meaningful),
    status: "registered",
    ...(correction ? { correction } : {}),
  });
  return c;
}
function retained(r: any, c = context()) {
  register(r, c);
  c.checkpoint = JSON.parse(guard(r.service, r, c).checkpoint).state;
  Object.assign(c.work.at(-1), {
    service: r.service,
    operation: r.operation,
    status: "partial",
    resultAvailable: true,
  });
  return c;
}
test("Manager context preserves a complete large checkpoint within its separate context budget", () => {
  const c = context();
  c.checkpoint = { keep: "x".repeat(64000) };
  c.work = [{ note: "w".repeat(6000) }];
  assert.ok(Buffer.byteLength(JSON.stringify(c)) > 65536);
  const facts = run("manager", "facts", {
    raw: JSON.stringify({ result: c }),
    execution_ready: "false",
  });
  assert.deepEqual(JSON.parse(facts.context).checkpoint, c.checkpoint);
  const checkpoint = JSON.parse(
    guard("read_document", { kind: "work", id: "known-call" }, c).checkpoint,
  );
  assert.deepEqual(checkpoint.state.keep, c.checkpoint.keep);
  c.work = [{ note: "w".repeat(131072) }];
  assert.throws(
    () =>
      run("manager", "facts", {
        raw: JSON.stringify({ result: c }),
        execution_ready: "false",
      }),
    /Context capacity/,
  );
});
test("Manager terminal view uses the Run contract without exposing domain evidence", () => {
  for (const [status, outcome] of [
    ["complete", "success"],
    ["invalid_input", "failed"],
    ["failed", "failed"],
    ["partial", "partial"],
    ["unknown", "partial"],
    ["unexpected", "partial"],
  ]) {
    const domain = {
      status,
      reason: "private provider detail",
      evidence: "private receipt",
    };
    const output = run("manager", "finish", {
      result: JSON.stringify(domain),
      done: true,
    });
    assert.deepEqual(JSON.parse(output.booklet_result), domain);
    const view = parseResult(output);
    assert.equal(view.outcome, outcome);
    assert.deepEqual(view.cards, []);
    assert.deepEqual(view.images, []);
    assert.equal(view.checkpoint, null);
    assert(!JSON.stringify(view).includes("private"));
  }
  const unfinished = run("manager", "finish", {
    result: JSON.stringify({ status: "complete" }),
    done: false,
  });
  assert.equal(parseResult(unfinished).outcome, "partial");
  assert.deepEqual(JSON.parse(unfinished.booklet_result), {
    status: "partial",
    reason: "action_bound_reached",
    code: "step_budget",
  });
  assert.match(
    parseResult(unfinished).text,
    /step limit.*Continue the booklet/,
  );
  const confirmed = run("manager", "consume", {
    raw: [{ result: { status: "complete" } }],
    action: "complete",
    request: "{}",
    context: JSON.stringify(context()),
    version: 4,
  });
  assert.equal(
    parseResult(
      run("manager", "finish", {
        result: confirmed.result,
        done: confirmed.done,
      }),
    ).outcome,
    "success",
  );
  assert.throws(
    () => run("manager", "finish", { result: "[]", done: true }),
    /outcome object/,
  );
  const end = managerRev29.workflow.graph.nodes.find(
    (node: any) => node.id === "end",
  );
  assert.deepEqual(
    end.data.outputs.map((output: any) => [
      output.variable,
      output.value_selector,
    ]),
    [
      ["result", ["finish", "result"]],
      ["booklet_result", ["finish", "booklet_result"]],
    ],
  );
});
test("Manager resumes committed completion without reasoning or trusting stale checkpoint intent", () => {
  const c = context();
  c.checkpoint = {
    pending: { action: "complete" },
    lastResult: { status: "complete" },
  };
  c.usage.canDispatch = false;
  const gate = (state: string, enabled: string) => {
    const facts = run("manager", "facts", {
      raw: { result: { ...c, state } },
      execution_ready: enabled,
    });
    assert.equal(facts.route, "pause");
    const gated = run("manager", "gated", { reason: facts.result });
    return parseResult(
      run("manager", "finish", { result: gated.result, done: gated.done }),
    );
  };
  assert.equal(gate("in-progress", "true").outcome, "partial");
  assert.equal(gate("completed", "true").outcome, "success");
  assert.equal(gate("completed", "false").outcome, "success");
  assert.throws(
    () => run("manager", "gated", { reason: '{"status":"invented"}' }),
    /gate outcome/,
  );
});

test("Manager registers the complete hash-bound child payload rather than a claimed identity", () => {
  const childRequest = request();
  const registration = {
    action: "register",
    childRequest,
    targets: ["target-1"],
    fence: 7,
  };
  const planned = guard("begin_work", registration);
  assert.deepEqual(JSON.parse(planned.request), registration);
  // The app derives the hash; a model-supplied one, right or wrong, is dropped.
  for (const requestHash of [hash(childRequest), "0".repeat(64)])
    assert.deepEqual(
      JSON.parse(guard("begin_work", { ...registration, requestHash }).request),
      registration,
    );
  const pending = JSON.parse(planned.checkpoint).state.pending;
  assert.equal(pending.callId, childRequest.callId);
  assert.equal(pending.invocationId, childRequest.invocationId);
  assert.deepEqual(pending.itemIds, ["item-1"]);
  rejected(
    () => guard("begin_work", { ...registration, childRequest: undefined }),
    /Complete child request/,
  );
  assert.throws(
    () =>
      guard("begin_work", {
        ...registration,
        childRequest: {
          ...childRequest,
          constraints: { credentials: "private" },
        },
      }),
    /private bindings/,
  );
});
test("Manager action branches use the fence confirmed by the pre-action checkpoint", () => {
  const c = context();
  const planned = guard(
    "index",
    { subjects: [], artifacts: [], fence: c.fence },
    c,
  );
  const args = {
    raw: [{ result: { checkpointVersion: 5, fence: 8 } }],
    context: JSON.stringify(c),
    request: planned.request,
    dispatch: planned.dispatch,
    action: "index",
  };
  const saved = run("manager", "saved", args);
  const bound = JSON.parse(saved.request);
  assert.equal(bound.fence, 8);
  assert.equal(JSON.parse(saved.dispatch).fence, 8);
  assert.equal(
    JSON.parse(planned.checkpoint).state.pending.requestHash,
    hash({ subjects: [], artifacts: [] }),
  );
  assert.equal(saved.version, 5);
  for (const fence of [undefined, true, 6, 8.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () =>
        run("manager", "saved", {
          ...args,
          raw: [{ result: { checkpointVersion: 5, fence } }],
        }),
      /fence was not confirmed/,
    );
  const read = run("manager", "saved", {
    ...args,
    request: JSON.stringify({ kind: "history" }),
  });
  assert.deepEqual(JSON.parse(read.request), { kind: "history" });
  const lease = run("manager", "saved", {
    ...args,
    action: "lease",
    request: JSON.stringify({ action: "acquire" }),
  });
  assert.deepEqual(JSON.parse(lease.request), { action: "acquire", fence: 8 });
  assert.throws(
    () =>
      run("manager", "saved", {
        ...args,
        context: JSON.stringify({ ...c, checkpointVersion: 0 }),
        raw: [{ result: { checkpointVersion: true, fence: 8 } }],
      }),
    /not durably/,
  );
  const nodes = managerRev29.workflow.graph.nodes;
  const branches = nodes.filter((node: any) => node.id.startsWith("app-"));
  assert.equal(branches.length, 14);
  for (const node of branches)
    assert.deepEqual(node.data.tool_parameters.request.value, [
      "saved",
      "request",
    ]);
  assert.deepEqual(
    nodes.find((node: any) => node.id === "dispatch").data.tool_parameters
      .request.value,
    ["saved", "dispatch"],
  );
  assert.deepEqual(
    nodes.find((node: any) => node.id === "before").data.tool_parameters.request
      .value,
    ["guard", "checkpoint"],
  );
});
test("Manager private Start is recognized by existing Run capability inspection", () => {
  const nodes = managerRev29.workflow.graph.nodes;
  // Isolate actual exported nodes: other planned tools are not registered yet.
  // This proves private-input compatibility, not full candidate registration.
  const graph = {
    nodes: ["start", "app-save_revision", "end"].map((id) =>
      nodes.find((node: any) => node.id === id),
    ),
  };
  const inspected = inspectDifyWorkflow(graph, "raw-v1");
  assert.equal(inspected.contextInputName, "context");
  assert.equal(inspected.contextInput, true);
  assert.deepEqual(
    inspected.inputs.map((field) => field.name),
    [],
  );
  assert.deepEqual(inspected.privateTools, ["booklet_save_revision_v2"]);
});

test("seven readable native candidates preserve private bindings and disable node retries", () => {
  assert.equal(
    readdirSync(root).filter((x) =>
      existsSync(resolve(root, x, "workflow.yaml")),
    ).length,
    7,
  );
  assert.ok(
    !existsSync(resolve(root, "authoring")) &&
      !existsSync(resolve(root, "contracts")),
  );
  assert.ok(!existsSync("dify/plugins/provider-execution"));
  for (const role of roles) {
    const source = readFileSync(resolve(root, role, "workflow.yaml"), "utf8");
    // PyYAML resolves these words as booleans, while our local YAML 1.2 parser does not.
    assert.doesNotMatch(
      source,
      /:\s*(?:yes|no|on|off)\s*$/gim,
      `${role}: quote ambiguous Dify YAML scalars`,
    );
    const { graph, environment_variables } = apps[role].workflow;
    assert.equal(
      environment_variables.find((v: any) => v.name === "execution_ready")
        .value,
      "false",
    );
    const ids = new Set(graph.nodes.map((n: any) => n.id));
    assert.equal(ids.size, graph.nodes.length);
    for (const edge of graph.edges)
      assert.ok(
        ids.has(edge.source) && ids.has(edge.target),
        `${role}: dangling edge`,
      );
    for (const node of graph.nodes) {
      if (node.parentId) assert.ok(ids.has(node.parentId));
      if (["tool", "llm"].includes(node.data.type))
        assert.equal(node.data.retry_config.retry_enabled, false);
      if (role === "image-executor" && node.data.type === "tool") {
        // Shared installed tools do not expose SDK transport controls. Node retries
        // stay disabled above; SDK retries/default timeouts are accepted separately.
        assert.equal(node.data.tool_configurations.max_retries, undefined);
        assert.equal(node.data.tool_configurations.request_timeout, undefined);
      }
      if (node.data.type === "llm") {
        assert.equal(node.data.model.completion_params.service_tier, "default");
        assert.equal(node.data.structured_output_switch_on, true);
        // Older target DTOs require this wire alias even when switch_on is present.
        assert.equal(node.data.structured_output_enabled, true);
        const checkStrictSchema = (schema: any): void => {
          if (!schema || typeof schema !== "object") return;
          if (schema.type === "object") {
            assert.equal(schema.additionalProperties, false);
            assert.deepEqual(
              [...schema.required].sort(),
              Object.keys(schema.properties).sort(),
            );
          }
          for (const value of Object.values(schema)) checkStrictSchema(value);
        };
        checkStrictSchema(node.data.structured_output.schema);
      }
      if (node.data.type === "code") {
        assert.doesNotMatch(
          node.data.code,
          /BookletNode|Zod|__webpack_require__/,
          `${role}/${node.id}: bundled runtime`,
        );
        assert.doesNotMatch(
          node.data.code,
          /\b(import (?:os|sys|socket|requests)|require\(|fetch\(|open\()/,
        );
        for (const v of node.data.variables)
          assert.notDeepEqual(v.value_selector, ["start", "context"]);
      }
      if (node.data.provider_type === "mcp") {
        assert.equal(role, "manager");
        assert.deepEqual(node.data.tool_parameters.runContext, {
          type: "variable",
          value: ["start", "context"],
        });
      }
      if (role !== "manager")
        assert.ok(!["human-input", "http-request"].includes(node.data.type));
      function selectors(value: any) {
        if (!value || typeof value !== "object") return;
        for (const [key, child] of Object.entries(value)) {
          if (
            [
              "value_selector",
              "variable_selector",
              "iterator_selector",
              "output_selector",
            ].includes(key) &&
            Array.isArray(child) &&
            child.length
          ) {
            assert.ok(
              ids.has(child[0]) || ["env", "sys"].includes(child[0]),
              `${role}/${node.id}: missing selector ${child.join(".")}`,
            );
            const selected = graph.nodes.find((n: any) => n.id === child[0]);
            if (selected?.data.type === "code")
              assert.ok(
                child[1] in selected.data.outputs,
                `${role}/${node.id}: missing Code output`,
              );
          }
          selectors(child);
        }
      }
      selectors(node.data);
      if (node.data.type === "if-else")
        for (const handle of [
          ...node.data.cases.map((c: any) => c.case_id),
          "false",
        ]) {
          // YAML 1.1 readers such as Dify's turn a bare yes/no into a boolean.
          assert.ok(
            !/^(y|yes|n|no|on|off)$/i.test(String(handle)),
            `${role}/${node.id}: ambiguous branch ${handle}`,
          );
          assert.ok(
            graph.edges.some(
              (e: any) => e.source === node.id && e.sourceHandle === handle,
            ),
            `${role}/${node.id}: unmapped branch ${handle}`,
          );
        }
    }
  }
  // Dify aborts a Run at 500 node executions, mid-write. The loop bound ends it cleanly first (#64).
  // Package 0.5.0: an iteration ends at any `store*` assigner; the loop start runs every iteration.
  const graph = apps.manager.workflow.graph;
  const inLoop = new Set(
    graph.nodes.filter((n: any) => n.data.isInLoop).map((n: any) => n.id),
  );
  const longest = (id: string, seen: string[] = []): number =>
    id.startsWith("store")
      ? 1
      : seen.includes(id)
        ? -Infinity
        : 1 +
          Math.max(
            -Infinity,
            ...graph.edges
              .filter((e: any) => e.source === id && inLoop.has(e.target))
              .map((e: any) => longest(e.target, [...seen, id])),
          );
  const perIteration = longest("turn");
  const turns = graph.nodes.find((n: any) => n.data.type === "loop").data
    .loop_count;
  // The Ask branch: turn, exchange, route, human, model, decide, store.
  assert.equal(perIteration, 7);
  // The plan: the smaller of staging's LOOP_NODE_MAX_COUNT (100) and 499 over the longest iteration.
  assert.equal(turns, Math.min(100, Math.floor(499 / perIteration)));
  assert.ok(perIteration * turns <= 499);
});

test("native retry wait binds only a registered call and leaves retry authority in the application", () => {
  const r = request(),
    c = register(r);
  c.work[0].retryNotBefore = "2030-01-01T00:00:00.000Z";
  c.work[0].dispatchReady = false;
  const planned = guard("wait", { callId: r.callId }, c);
  assert.equal(planned.paid, "no");
  assert.equal(planned.dispatchChild, "skip");
  assert.equal(JSON.parse(planned.checkpoint).state.pending.callId, r.callId);
  assert.equal(
    planned.waitForm,
    "Booklet retry wait " + hash(["booklet-retry-wait", r.callId]),
  );
  rejected(
    () => guard("wait", { callId: "foreign" }, c),
    /owned registered retry/,
  );
  c.work[0].status = "unknown";
  rejected(
    () => guard("wait", { callId: r.callId }, c),
    /owned registered retry/,
  );
  const graph = managerRev29.workflow.graph;
  const node = graph.nodes.find((node: any) => node.id === "retry-wait");
  assert.equal(node.data.type, "human-input");
  assert.match(node.data.form_content, /guard.waitForm/);
  assert.equal(
    graph.edges.find(
      (edge: any) =>
        edge.source === node.id && edge.sourceHandle === "continue",
    ).target,
    "retry-resumed",
  );
  assert.equal(
    graph.edges.find(
      (edge: any) =>
        edge.source === node.id && edge.sourceHandle === "__timeout",
    ).target,
    "uncertain",
  );
});

test("native failure branches stop deterministically without another reasoning call or implicit retry", () => {
  const graph = managerRev29.workflow.graph;
  for (const node of graph.nodes.filter((node: any) =>
    ["tool", "llm"].includes(node.data.type),
  )) {
    assert.equal(node.data.retry_config.retry_enabled, false);
    // A specialist that ends without a result gets its own readable outcome.
    assert.equal(
      graph.edges.find(
        (edge: any) =>
          edge.source === node.id && edge.sourceHandle === "fail-branch",
      )?.target,
      node.id.startsWith("child-") ? "specialist-failed" : "uncertain",
    );
  }
  const failed = run("manager", "specialist-failed", {});
  assert.equal(JSON.parse(failed.result).status, "unknown");
  assert.match(
    parseResult(
      run("manager", "finish", { result: failed.result, done: failed.done }),
    ).text,
    /specialist step failed.*Continue the booklet/,
  );
  assert.deepEqual(
    graph.nodes
      .find((node: any) => node.id === "specialist-failed-store")
      .data.items.map((item: any) => item.value[0]),
    ["specialist-failed", "specialist-failed"],
  );
  assert.equal(
    graph.edges.some((edge: any) => edge.source === "specialist-failed-store"),
    false,
  );
  const stopped = run("manager", "uncertain", {});
  assert.equal(stopped.done, true);
  assert.equal(JSON.parse(stopped.result).status, "unknown");
  assert.equal(
    parseResult(
      run("manager", "finish", { result: stopped.result, done: stopped.done }),
    ).outcome,
    "partial",
  );
  const store = graph.nodes.find((node: any) => node.id === "uncertain-store");
  assert.deepEqual(
    store.data.items.find((item: any) => item.variable_selector[1] === "done")
      .value,
    ["uncertain", "done"],
  );
  assert.equal(
    graph.edges.find((edge: any) => edge.source === "uncertain")?.target,
    "uncertain-store",
  );
  assert.equal(
    graph.edges.some((edge: any) => edge.source === "uncertain-store"),
    false,
  );
  assert.equal(
    graph.nodes.find((node: any) => node.id === "actions").data
      .break_conditions[0].value,
    true,
  );
});

test("every inline Python node compiles without running a workflow", () => {
  const source = roles.flatMap((role) =>
    apps[role].workflow.graph.nodes
      .filter((n: any) => n.data.type === "code")
      .map((n: any) => n.data.code),
  );
  const result = spawnSync(
    python,
    [
      "-c",
      "import json,sys; [compile(s,'<dsl>','exec') for s in json.load(sys.stdin)]",
    ],
    { input: JSON.stringify(source), encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("child validation rejects private fields, changed reference order and unscoped revision", () => {
  const r = request();
  assert.equal(
    run("story-planner", "validate", {
      request: JSON.stringify(r),
      execution_ready: "true",
    }).request,
    JSON.stringify(r),
  );
  assert.throws(
    () =>
      run("story-planner", "validate", {
        request: JSON.stringify({ ...r, runContext: "canary" }),
        execution_ready: "true",
      }),
    /private/,
  );
  r.intent = "revise";
  assert.throws(
    () =>
      run("story-planner", "validate", {
        request: JSON.stringify(r),
        execution_ready: "true",
      }),
    /baseline/,
  );
  r.intent = "create";
  r.references = [
    { assetId: "a", sha256: "hash-a", nativeFileId: "file-a", bytes: 100 },
  ];
  assert.throws(
    () =>
      run("story-planner", "validate", {
        request: JSON.stringify(r),
        references: [{ id: "file-b" }],
        execution_ready: "true",
      }),
    /identity\/order/,
  );
  assert.throws(
    () =>
      run("story-planner", "validate", { request: JSON.stringify(request()) }),
    /Activation pending/,
  );
});

test("missing/duplicate creative items cannot become success; partial siblings survive", () => {
  const r = request();
  r.items.push({ itemId: "item-2", input: {} });
  const proposal = {
    kind: "concept",
    subjectId: "book",
    content: {
      title: "Moon",
      premise: "A trip",
      audience: "family",
      tone: "warm",
      constraints: [],
    },
  };
  const first = {
    itemId: "item-1",
    status: "succeeded",
    proposals: [proposal],
    limitations: [],
  };
  // A missing result fails its own item and a repeated one is matched by position with a
  // limitation; neither ends the run (#64).
  const missing = JSON.parse(
    run("story-planner", "pack", {
      request: JSON.stringify(r),
      response: { items: [first] },
    }).result,
  );
  assert.equal(missing.status, "partial");
  assert.match(missing.items[1].limitations[0], /no result was returned/);
  const repeated = JSON.parse(
    run("story-planner", "pack", {
      request: JSON.stringify(r),
      response: { items: [first, first] },
    }).result,
  );
  assert.match(repeated.items[1].limitations[0], /matched by position/);
  const result = JSON.parse(
    run("story-planner", "pack", {
      request: JSON.stringify(r),
      response: {
        items: [
          first,
          {
            itemId: "item-2",
            status: "needs_input",
            proposals: [],
            limitations: ["Missing fact"],
          },
        ],
      },
    }).result,
  );
  assert.equal(result.status, "partial");
  assert.deepEqual(result.items[0].proposals[0].content, {
    ...proposal.content,
    kind: "concept",
  });
});

test("strict model content carrier decodes before existing content validation", () => {
  const r = request();
  const content = {
    title: fixture.exactText,
    premise: "A quiet story",
    audience: "age 6",
    tone: "gentle",
    constraints: [],
  };
  const proposal = {
    kind: "concept",
    subjectId: "concept-1",
    content: JSON.stringify(content),
  };
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [proposal],
        limitations: [],
      },
    ],
  };
  const result = JSON.parse(
    run("story-planner", "pack", { request: JSON.stringify(r), response })
      .result,
  );
  assert.deepEqual(result.items[0].proposals[0].content, {
    ...content,
    kind: "concept",
  });
  proposal.content = "not JSON";
  assert.match(
    broken("story-planner", { request: JSON.stringify(r), response }),
    /one JSON object/,
  );
  proposal.content = "[]";
  assert.match(
    broken("story-planner", { request: JSON.stringify(r), response }),
    /one JSON object/,
  );
});

test("composition uses its selected layout without duplicating manuscript text and rejects lettering changes", () => {
  const r = request("page-composer", "compose");
  r.items[0].input = { pageIds: ["page-1"] };
  const panel = {
    id: "panel-1",
    noText: false,
    lettering: [
      {
        textId: "text-1",
        kind: "narration",
        start: 0,
        end: [...fixture.exactText].length,
        text: fixture.exactText,
      },
    ],
  };
  const layout = {
    kind: "book-layout",
    canvas: { width: 1024, height: 1536 },
    direction: "rtl",
    pages: [{ id: "page-1", role: "story", panels: [panel] }],
  };
  r.sources = [
    {
      artifactId: "layout",
      revisionId: "layout-1",
      contentHash: hash(layout),
      content: layout,
    },
  ];
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [
          {
            kind: "page-spec",
            subjectId: "page-1",
            content: {
              kind: "page-spec",
              pageId: "page-1",
              panels: [structuredClone(panel)],
            },
          },
        ],
      },
    ],
  };
  const result = JSON.parse(
    run("page-composer", "pack", { request: JSON.stringify(r), response })
      .result,
  );
  assert.deepEqual(
    result.items[0].proposals[0].content.panels[0].lettering,
    panel.lettering,
  );
  // The panels are copied from the layout, so the model's own lettering cannot change them.
  response.items[0].proposals[0].content.panels[0].lettering[0].text =
    "changed";
  response.items[0].proposals[0].content.panels[0].noText = true;
  const copied = JSON.parse(
    run("page-composer", "pack", { request: JSON.stringify(r), response })
      .result,
  );
  assert.deepEqual(copied.items[0].proposals[0].content.panels, [panel]);
  r.sources = [];
  assert.throws(
    () =>
      run("page-composer", "pack", { request: JSON.stringify(r), response }),
    /selected layout/,
  );
});

test("pagination preserves exact Unicode/code-point spans and rejects omissions and duplication", () => {
  const r = request("page-composer", "paginate");
  r.sources = [
    {
      artifactId: "manuscript",
      revisionId: "m1",
      contentHash: "bound-by-manager",
      content: {
        kind: "manuscript",
        units: [
          {
            id: "unit-1",
            texts: [
              {
                id: "text-1",
                kind: "dialogue",
                speaker: "character-1",
                text: fixture.exactText,
              },
            ],
          },
        ],
      },
    },
  ];
  r.constraints = {
    storyPages: 1,
    includeCover: false,
    maxPanelsPerPage: 2,
    canvas: { width: 1024, height: 1536 },
    direction: "rtl",
  };
  const span = {
    textId: "text-1",
    kind: "dialogue",
    speaker: "character-1",
    start: 0,
    end: [...fixture.exactText].length,
    text: fixture.exactText,
  };
  const content = {
    pages: [
      {
        id: "page-1",
        role: "story",
        panels: [{ id: "panel-1", noText: false, lettering: [span] }],
      },
    ],
    canvas: r.constraints.canvas,
    direction: "rtl",
  };
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [{ kind: "book-layout", subjectId: "book", content }],
        limitations: [],
      },
    ],
  };
  assert.equal(
    JSON.parse(
      run("page-composer", "pack", { request: JSON.stringify(r), response })
        .result,
    ).status,
    "succeeded",
  );
  // Text, kind and speaker come from the manuscript, whatever the model wrote.
  span.text = fixture.exactText.trim();
  span.kind = "narration";
  const filled = JSON.parse(
    run("page-composer", "pack", { request: JSON.stringify(r), response })
      .result,
  );
  assert.deepEqual(
    filled.items[0].proposals[0].content.pages[0].panels[0].lettering[0],
    { ...span, text: fixture.exactText, kind: "dialogue" },
  );
  // An offset beyond the manuscript text still fails the item.
  span.end += 5;
  assert.match(
    broken("page-composer", { request: JSON.stringify(r), response }),
    /span textId\/start\/end invalid/,
  );
  span.end -= 5;
  span.text = fixture.exactText;
  span.kind = "dialogue";
  const extraLayout = structuredClone(response);
  const invalidLayout = structuredClone(extraLayout.items[0].proposals[0]);
  invalidLayout.content.pages[0].panels[0].lettering[0].text = "changed";
  extraLayout.items[0].proposals.push(invalidLayout);
  assert.match(
    broken("page-composer", {
      request: JSON.stringify(r),
      response: extraLayout,
    }),
    /exactly one book-layout/,
  );
  const invalidRole = structuredClone(response);
  invalidRole.items[0].proposals[0].content.pages.push({
    ...structuredClone(content.pages[0]),
    id: "extra",
    role: "unrecognized",
  });
  assert.match(
    broken("page-composer", {
      request: JSON.stringify(r),
      response: invalidRole,
    }),
    /page\.role/,
  );
  const duplicatePanel = structuredClone(response);
  duplicatePanel.items[0].proposals[0].content.pages[0].panels.push(
    structuredClone(content.pages[0].panels[0]),
  );
  assert.match(
    broken("page-composer", {
      request: JSON.stringify(r),
      response: duplicatePanel,
    }),
    /duplicate panel/,
  );
  content.pages[0].panels[0].lettering.push(span);
  assert.match(
    broken("page-composer", { request: JSON.stringify(r), response }),
    /duplicated/,
  );
});

test("Reviewer rejects unseen coverage, uncertain pass and advisory-only repair", () => {
  const r = request("quality-reviewer", "image");
  r.items[0].input = {
    targetIds: ["page-1"],
    targetHash: "page-content-hash",
    referencePositions: [0],
  };
  r.references = [{ assetId: "original-page-1" }];
  const content: any = {
    coverage: { targetIds: ["page-1"], referencePositions: [] },
    disposition: "pass",
    findings: [],
    limitations: [],
  };
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [{ kind: "assessment", subjectId: "page-1", content }],
        limitations: [],
      },
    ],
  };
  // Coverage is the request's, whatever the model wrote.
  const covered = JSON.parse(
    run("quality-reviewer", "pack", { request: JSON.stringify(r), response })
      .result,
  );
  assert.deepEqual(covered.items[0].proposals[0].content.coverage, {
    targetIds: ["page-1"],
    referencePositions: [0],
    continuityPairs: [],
    assetIds: ["original-page-1"],
  });
  content.coverage.referencePositions = [0];
  content.findings = [
    {
      id: "finding-1",
      criterion: "lettering",
      classification: "uncertain",
      targetId: "page-1",
      expected: "Readable",
      observed: "Ambiguous",
    },
  ];
  const packed = () =>
    JSON.parse(
      run("quality-reviewer", "pack", { request: JSON.stringify(r), response })
        .result,
    ).items[0];
  // B: the pack normalises its own malformed output instead of failing the item.
  let item = packed();
  assert.equal(item.status, "succeeded");
  assert.equal(item.proposals[0].content.disposition, "inconclusive");
  assert.match(item.limitations.join(" "), /became inconclusive/);
  content.findings[0].classification = "advisory";
  content.disposition = "repair";
  item = packed();
  assert.equal(item.proposals[0].content.disposition, "inconclusive");
  assert.match(item.limitations.join(" "), /without a confirmed finding/);
  // A pass with limitations is inconclusive.
  content.disposition = "pass";
  content.limitations = ["could not see the corner"];
  assert.equal(packed().proposals[0].content.disposition, "inconclusive");
  // A finding on a target that is not under review becomes a limitation.
  content.limitations = [];
  content.findings = [
    {
      ...content.findings[0],
      id: "f-1",
      targetId: "page-9",
      classification: "confirmed",
    },
    { ...content.findings[0], id: "f-2", targetId: "page-1" },
  ];
  item = packed();
  const moved = item.proposals[0].content;
  assert.deepEqual(
    moved.findings.map((f: any) => f.id),
    ["f-2"],
  );
  assert.match(moved.limitations[0], /page-9/);
  assert.equal(moved.disposition, "inconclusive");
  // Duplicate finding ids are made unique.
  const base = { ...content.findings[1], id: "f-1" };
  content.limitations = [];
  content.disposition = "pass";
  content.findings = [{ ...base }, { ...base }];
  item = packed();
  assert.deepEqual(
    item.proposals[0].content.findings.map((f: any) => f.id),
    ["f-1", "f-1-2"],
  );
  assert.equal(item.proposals[0].content.disposition, "pass");
});

function imageRequest(): any {
  const r = request("image-executor", "prepare");
  const lettering = [
    {
      textId: "text-1",
      kind: "dialogue",
      speaker: "character-1",
      start: 0,
      end: [...fixture.exactText].length,
      text: fixture.exactText,
    },
  ];
  const panels = [{ id: "panel-1", lettering, noText: false }];
  const specification = { kind: "page-spec", pageId: "page-1", panels };
  const style = { kind: "style", direction: "warm watercolor" };
  const layout = {
    kind: "book-layout",
    pages: [{ id: "page-1", panels }],
    canvas: { width: 1024, height: 1536 },
  };
  r.sources = [specification, style, layout].map((content, i) => ({
    artifactId: "source-" + i,
    revisionId: "revision-" + i,
    contentHash: hash(content),
    content,
  }));
  r.items[0].input = {
    imageKind: "page",
    specification,
    style,
    lettering,
    settings: {
      mode: "generate",
      model: "gpt-image-2.5-sunburst",
      count: 2,
      canvas: layout.canvas,
      quality: "high",
      background: "opaque",
      format: "png",
    },
  };
  return r;
}
test("deterministic Prepare preserves text and meaningful hash while Generate refuses changed/unverified requests", () => {
  const r = imageRequest();
  const prepared = JSON.parse(
    run("image-executor", "validate", { request: JSON.stringify(r) }).result,
  ).items[0].prepared;
  assert.ok(prepared.prompt.includes(fixture.exactText));
  const { requestHash, ...body } = prepared;
  assert.equal(requestHash, hash(body));
  r.operation = "generate";
  r.items[0].input = { prepared };
  assert.throws(
    () =>
      run("image-executor", "validate", {
        request: JSON.stringify(r),
        execution_ready: "true",
      }),
    /distinct callId/,
  );
  r.callId = "generate-1";
  assert.throws(
    () => run("image-executor", "validate", { request: JSON.stringify(r) }),
    /Activation blocked/,
  );
  assert.equal(
    run("image-executor", "validate", {
      request: JSON.stringify(r),
      execution_ready: "true",
    }).model,
    "gpt-image-2.5-sunburst",
  );
  assert.equal(prepared.callId, "call-1");
  const changedSources = structuredClone(r);
  changedSources.sources[0].revisionId = "different-revision";
  assert.throws(
    () =>
      run("image-executor", "validate", {
        request: JSON.stringify(changedSources),
        execution_ready: "true",
      }),
    /source\/original identity changed/,
  );
  prepared.prompt += "changed";
  assert.throws(
    () => run("image-executor", "validate", { request: JSON.stringify(r) }),
    /request changed/,
  );
});

test("the workflow registers new specialist work and dispatches the app-completed request next turn", () => {
  // Staging run 8c494dd2 failed because the model had to register with a SHA-256 it cannot compute.
  const content = { kind: "outline", text: "Once upon a time" };
  const cited = {
    artifactId: "outline",
    revisionId: "outline-r1",
    contentHash: hash(content),
  };
  const child = { ...request("manuscript", "write"), sources: [cited] };
  // The model names the specialist with cited sources only: no content, no hash.
  const registering = guard("manuscript", {
    ...child,
    registration: { targets: ["manuscript-1"] },
  });
  assert.equal(registering.action, "begin_work");
  assert.equal(registering.dispatchChild, "skip");
  assert.deepEqual(JSON.parse(registering.request), {
    action: "register",
    childRequest: child,
    targets: ["manuscript-1"],
    fence: 7,
  });
  // The app completes the source and returns the request it registered.
  const completed = { ...child, sources: [{ ...cited, content }] };
  const c = context();
  const consumed = run("manager", "consume", {
    raw: {
      result: {
        callId: "call-1",
        requestHash: hash(completed),
        status: "registered",
        fence: 8,
        childRequest: completed,
      },
    },
    action: "begin_work",
    request: registering.request,
    context: { result: c },
    version: c.checkpointVersion,
  });
  assert.deepEqual(JSON.parse(consumed.carry), completed);
  assert.equal(
    JSON.parse(consumed.checkpoint).state.lastResult.childRequest,
    undefined,
  );
  // Next turn: no reasoning call; the carried request dispatches under the app's hash.
  register(completed, c);
  const next = run("manager", "carried", {
    carry: consumed.carry,
    context: JSON.stringify(c),
  }).decision;
  assert.equal(next.action, "manuscript");
  const dispatched = run("manager", "guard", {
    context: JSON.stringify(c),
    decision: next,
  });
  assert.equal(dispatched.dispatchChild, "dispatch");
  assert.equal(JSON.parse(dispatched.dispatch).requestHash, hash(completed));
  // A decision left over from an earlier turn never wins over the carried dispatch, nor the reverse.
  const stale = { action: "pause", request_json: "{}", reason: "stale" };
  assert.equal(
    run("manager", "guard", {
      context: JSON.stringify(c),
      decision: stale,
      carried: next,
      carry: consumed.carry,
    }).action,
    dispatched.action,
  );
  assert.equal(
    run("manager", "guard", {
      context: JSON.stringify(c),
      decision: stale,
      carried: next,
      carry: "",
    }).action,
    "pause",
  );
  assert.equal(
    run("manager", "guard", {
      context: JSON.stringify(c),
      decision: null,
      carried: next,
      carry: consumed.carry,
    }).action,
    dispatched.action,
  );
  // A registered retry still in backoff waits instead of failing the run.
  Object.assign(c.work[0], {
    dispatchReady: false,
    retryNotBefore: "2026-12-07T12:00:00Z",
  });
  const waiting = run("manager", "carried", {
    carry: consumed.carry,
    context: JSON.stringify(c),
  }).decision;
  assert.deepEqual(
    [waiting.action, JSON.parse(waiting.request_json)],
    ["wait", { callId: "call-1" }],
  );
  // A closed dispatch gate on the carried turn pauses instead of failing the run.
  Object.assign(c.work[0], {
    service: "manuscript",
    dispatchReady: true,
    retryNotBefore: null,
  });
  c.usage.canDispatch = false;
  const paused = run("manager", "carried", {
    carry: consumed.carry,
    context: JSON.stringify(c),
  }).decision;
  assert.equal(paused.action, "pause");
  assert.match(paused.reason, /paid dispatch is currently blocked/);
  c.usage.canDispatch = true;
  // After a Continue the carry is gone: choosing the registered call with cited sources
  // recalls the app-completed request rather than requiring copied content.
  const recalling = guard("manuscript", child, c);
  assert.equal(recalling.action, "begin_work");
  assert.deepEqual(JSON.parse(recalling.request), {
    action: "recall",
    callId: "call-1",
    fence: 7,
  });
  assert.deepEqual(
    JSON.parse(
      run("manager", "consume", {
        raw: {
          result: {
            callId: "call-1",
            requestHash: hash(completed),
            status: "registered",
            fence: 7,
            childRequest: completed,
          },
        },
        action: "begin_work",
        request: recalling.request,
        context: { result: c },
        version: c.checkpointVersion,
      }).carry,
    ),
    completed,
  );
  c.work[0].status = "dispatching";
  rejected(
    () => guard("manuscript", child, c),
    /Only registered, undispatched work/,
  );
  // Any other result carries nothing, so the following turn reasons again.
  assert.equal(
    run("manager", "consume", {
      raw: {
        result: {
          kind: "production",
          id: "p",
          path: [],
          type: "value",
          value: {},
          complete: true,
        },
      },
      action: "read_document",
      request: JSON.stringify({ kind: "production", id: "p" }),
      context: { result: c },
      version: c.checkpointVersion,
    }).carry,
    "",
  );

  // Wiring: can-reason sends a carried call to `carried`; both it and `decide` feed `guard`.
  const graph = managerRev29.workflow.graph;
  const to = (source: string, handle = "source") =>
    graph.edges
      .filter((e: any) => e.source === source && e.sourceHandle === handle)
      .map((e: any) => e.target);
  const node = (id: string) => graph.nodes.find((n: any) => n.id === id).data;
  assert.equal(node("can-reason").cases[0].case_id, "carried");
  assert.deepEqual(to("can-reason", "carried"), ["carried"]);
  // guard reads whichever branch ran; no aggregator node sits between (#64).
  assert.deepEqual([to("decide"), to("carried")], [["guard"], ["guard"]]);
  const guardInput = (name: string) =>
    node("guard").variables.find((v: any) => v.variable === name)
      .value_selector;
  assert.deepEqual(
    [guardInput("decision"), guardInput("carried")],
    [
      ["decide", "structured_output"],
      ["carried", "decision"],
    ],
  );
  assert.ok(
    node("store").items.some(
      (i: any) =>
        i.variable_selector.join() === "actions,carry" &&
        i.value.join() === "consume,carry",
    ),
  );
  assert.ok(
    graph.nodes
      .find((n: any) => n.id === "actions")
      .data.loop_variables.some(
        (v: any) => v.label === "carry" && v.value === "",
      ),
  );
});

test("unpaid Prepare requires durable registration and checkpoints a retained work reference", () => {
  const r = imageRequest();
  // Unregistered work becomes a workflow registration, never a direct dispatch.
  rejected(() => guard(r.service, r), /registration\.targets/);
  const registering = guard(r.service, {
    ...r,
    registration: { targets: ["target-1"] },
  });
  assert.equal(registering.action, "begin_work");
  assert.deepEqual(JSON.parse(registering.request).childRequest, r);
  const c = register(r);
  c.usage.canDispatch = false;
  const planned = guard(r.service, r, c);
  assert.equal(planned.paid, "no");
  assert.equal(planned.dispatchChild, "dispatch");
  assert.equal(JSON.parse(planned.dispatch).callId, r.callId);
  c.checkpoint = JSON.parse(planned.checkpoint).state;
  const result = JSON.parse(
    run("image-executor", "validate", { request: JSON.stringify(r) }).result,
  );
  const consume = () =>
    run("manager", "consume", {
      raw: { result },
      action: r.service,
      request: JSON.stringify(r),
      context: { result: c },
      version: c.checkpointVersion,
    });
  assert.throws(consume, /not confirmed in retained work/);
  Object.assign(c.work[0], {
    service: r.service,
    operation: r.operation,
    status: "succeeded",
    resultAvailable: true,
  });
  assert.deepEqual(JSON.parse(consume().checkpoint).state.lastResult, {
    document: { kind: "work", id: r.callId },
    requestHash: hash(r),
    status: "succeeded",
  });
  rejected(
    () => guard(r.service, r, c),
    /already exists with status succeeded/,
  );
});

test("partial image outputs retain individual identities; lost results remain unknown", () => {
  const r = imageRequest();
  const prepared = JSON.parse(
    run("image-executor", "validate", { request: JSON.stringify(r) }).result,
  ).items[0].prepared;
  r.operation = "generate";
  r.callId = "generate-1";
  r.items[0].input = { prepared };
  const result = JSON.parse(
    run("image-executor", "generate-result", {
      request: JSON.stringify(r),
      files: [{ id: "original-1" }],
    }).result,
  );
  assert.equal(result.status, "partial");
  assert.equal(result.items[0].outputs[0].outputKey, "generate-1:0");
  assert.equal(
    JSON.parse(
      run("image-executor", "generate-result", { request: JSON.stringify(r) })
        .result,
    ).status,
    "unknown",
  );
  assert.equal(
    JSON.parse(
      run("image-executor", "generate-unknown", { request: JSON.stringify(r) })
        .result,
    ).status,
    "unknown",
  );
});

test("a specialist reports a call the provider refused as failed, and any other lost call as unknown (#251)", () => {
  const cases = [
    // The real text of the staging run of 2026-12-30.
    "[models] Bad Request Error, You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
    "[models] Rate Limit Error, Rate limit reached for requests",
    "[openai] Rate Limit Error, Error code: 429 - {'error': {'message': 'You exceeded your current quota', 'type': 'insufficient_quota', 'param': None, 'code': 'insufficient_quota'}}",
    "Failed to generate image: Error code: 400 - {'error': {'code': 'moderation_blocked'}}",
    "[openai] Incorrect model credentials provided, please check and try again. ",
    // The real text of the staging run of 2026-12-31.
    "[models] Bad Request Error, Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://platform.openai.com/docs/guides/reasoning#advice-on-prompting",
    // Other safety-filter wordings without an HTTP status (matched case-insensitively).
    "[models] Bad Request Error, CONTENT_POLICY_VIOLATION in input",
    "[models] Bad Request Error, Request blocked: Moderation_Blocked",
    "[models] Bad Request Error, Your request was rejected by the safety system as a result of our safety system.",
    "[models] Bad Request Error, This request violates our Content Policy.",
    "[models] Bad Request Error, safety system unavailable",
    "[models] Bad Request Error, Request timed out while checking content policy",
    "Error code: 500 - {'error': {'message': 'Internal error while checking content policy'}}",
    "Error code: 500 - {'error': {'code': 'content_policy_violation'}}",
    "Error code: 408 - {'error': {'message': 'your prompt was flagged as potentially violating our usage policy'}}",
    "Error code: 503 - Content policy service unavailable",
    "Error code: 409 - conflict",
    "[models] Bad Request Error, The server had an error while processing your request.",
    "Error code: 500 - {'error': {'code': 'server_error'}}",
    "Error code: 408 - timeout",
    "Error code: 4290",
    "Request timed out.",
    "",
    null,
  ];
  const nodes = Object.keys(apps).flatMap((role) =>
    apps[role].workflow.graph.nodes
      .filter(
        (n: any) =>
          role !== "manager" && /^def refusal/m.test(n.data.code ?? ""),
      )
      .map((n: any) => [role, n] as const),
  );
  // Every node behind a failed model or picture call, and both picture results.
  assert.deepEqual(nodes.map(([role, n]) => role + "/" + n.id).sort(), [
    "art-director/unknown",
    "image-executor/edit-result",
    "image-executor/edit-unknown",
    "image-executor/generate-result",
    "image-executor/generate-unknown",
    "manuscript/unknown",
    "page-composer/unknown",
    "quality-reviewer/unknown",
    "quality-reviewer/unknown-asked",
    "quality-reviewer/unknown-picture",
    "story-planner/unknown",
  ]);
  // One rule: every node holds the same function, and the app's own copy agrees with it.
  const rule = (n: any) =>
    /def refusal[\s\S]*?(?=\ndef main)/.exec(n.data.code)![0];
  assert.equal(new Set(nodes.map(([, n]) => rule(n))).size, 1);
  const request = {
    ...imageRequest(),
    operation: "generate",
    items: [
      { itemId: "item-1", input: { prepared: { settings: { count: 1 } } } },
    ],
  };
  for (const text of cases) {
    const reason = providerRefusal(text);
    for (const [id, name] of [
      ["generate-unknown", "error"],
      ["generate-result", "text"],
    ]) {
      const result = JSON.parse(
        run("image-executor", id, {
          request: JSON.stringify(request),
          [name]: text,
        }).result,
      );
      assert.equal(result.status, reason ? "failed" : "unknown", String(text));
      assert.equal(result.items[0].status, result.status);
      if (reason) assert.deepEqual(result.items[0].limitations, [reason]);
    }
  }
  assert.deepEqual(cases.map(providerRefusal).map(Boolean), [
    ...[true, true, true, true, true, true, true, true, true, true],
    ...[
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ],
  ]);
  // A picture that arrived is never a refusal, whatever the text says.
  assert.equal(
    JSON.parse(
      run("image-executor", "generate-result", {
        request: JSON.stringify(request),
        files: [{ id: "original-1" }],
        text: cases[0],
      }).result,
    ).status,
    "succeeded",
  );
  // Each node reads the failed node's own error.
  for (const [role, n] of nodes) {
    const picture = n.id.endsWith("-result");
    const source = n.data.variables.find(
      (v: any) => v.variable === (picture ? "text" : "error"),
    ).value_selector;
    const failing = apps[role].workflow.graph.edges.find(
      (e: any) =>
        e.target === n.id &&
        (picture ? e.source === source[0] : e.sourceHandle === "fail-branch"),
    );
    assert.deepEqual(source, [
      failing.source,
      picture ? "text" : "error_message",
    ]);
  }
});

test("Prepare rejects unselected specification, altered lettering and wrong original canvas", () => {
  const r = imageRequest();
  r.items[0].input.specification = {
    ...r.items[0].input.specification,
    pageId: "invented",
  };
  assert.throws(
    () => run("image-executor", "validate", { request: JSON.stringify(r) }),
    /exact selected/,
  );
  const lettering = imageRequest();
  lettering.items[0].input.lettering = [{ text: "rewritten" }];
  assert.throws(
    () =>
      run("image-executor", "validate", { request: JSON.stringify(lettering) }),
    /lettering\/canvas/,
  );
  const canvas = imageRequest();
  canvas.items[0].input.settings.canvas = { width: 1024, height: 1024 };
  assert.throws(
    () =>
      run("image-executor", "validate", { request: JSON.stringify(canvas) }),
    /lettering\/canvas/,
  );
});

test("Manager preserves native original order; transport-handle renewal does not alter dispatch hash", () => {
  const r = request();
  r.references = [
    {
      assetId: "asset-a",
      sha256: "hash-a",
      bytes: 100,
      nativeFileId: "expired",
    },
  ];
  const c = register(r);
  const before = guard(r.service, r, c);
  const bound = JSON.parse(
    run("manager", "bind-originals", {
      request: JSON.stringify(r),
      raw: [{ result: { references: r.references } }],
      files: [{ related_id: "renewed" }],
    }).request,
  );
  assert.equal(bound.references[0].nativeFileId, "renewed");
  assert.equal(guard(r.service, bound, c).dispatch, before.dispatch);
  assert.throws(
    () =>
      run("manager", "bind-originals", {
        request: JSON.stringify(r),
        raw: [
          { result: { references: [{ ...r.references[0], sha256: "wrong" }] } },
        ],
        files: [{ id: "renewed" }],
      }),
    /changed\/order/,
  );
});

test("Manager never replays unknown/completed work or dispatches modified source content", () => {
  const many = request();
  many.sources = Array.from({ length: 20 }, (_, i) => ({
    artifactId: "source-" + i,
    revisionId: "revision-" + i,
    contentHash: hash({ title: "owned source" }),
    content: { title: "owned source" },
  }));
  const registered = register(many);
  registered.sources = [];
  registered.sourcesComplete = false;
  assert.equal(guard(many.service, many, registered).paid, "yes");
  many.sources[0].revisionId = "changed-after-registration";
  // A changed copy of registered work is never dispatched: the stored request is recalled instead.
  assert.deepEqual(JSON.parse(guard(many.service, many, registered).request), {
    action: "recall",
    callId: many.callId,
    fence: 7,
  });
  // The workflow's own carried request must match exactly; a mismatch there is not a model mistake.
  assert.throws(
    () =>
      run("manager", "guard", {
        context: JSON.stringify(registered),
        carry: JSON.stringify(many),
        decision: {
          action: many.service,
          request_json: JSON.stringify(many),
          reason: "carried",
        },
      }),
    /Unregistered\/changed/,
  );
  const r = request();
  const c = register(r);
  assert.equal(guard(r.service, r, c).paid, "yes");
  c.work[0].dispatchReady = false;
  rejected(() => guard(r.service, r, c), /backoff pending/);
  c.work[0].dispatchReady = true;
  c.work[0].status = "unknown";
  rejected(() => guard(r.service, r, c), /reconcile/);
  c.work[0].status = "succeeded";
  rejected(() => guard(r.service, r, c), /reconcile/);
  r.sources = [
    {
      artifactId: "a",
      revisionId: "r1",
      contentHash: hash({ title: "original" }),
      content: { title: "changed" },
    },
  ];
  c.sources = r.sources;
  // Only the workflow's own carried request holds source content; changed content there stops the Run.
  assert.throws(
    () =>
      run("manager", "guard", {
        context: JSON.stringify(c),
        carry: JSON.stringify(r),
        decision: {
          action: r.service,
          request_json: JSON.stringify(r),
          reason: "carried",
        },
      }),
    /[Mm]odified source/,
  );
  rejected(
    () => guard(r.service, r, c),
    /already exists with status succeeded/,
  );
});

test("Manager enforces durable correction limits without treating assessment previews as finding authority", () => {
  const r = request();
  const correction = {
    rootId: "task-root",
    family: "text",
    findingIds: ["defect-1"],
  };
  const c = register(r, context(), correction);
  c.corrections = [
    {
      rootId: "task-root",
      family: "text",
      used: 3,
      limit: 3,
      targetIds: ["target-1"],
    },
  ];
  rejected(() => guard(r.service, r, c), /exhausted/);
  c.corrections[0].used = 2;
  // The app verified finding lineage when it registered this exact request.
  // Older findings need not appear in the bounded recent preview.
  assert.equal(guard(r.service, r, c).paid, "yes");
  c.assessments = [
    {
      findings: [
        { id: "defect-1", targetId: "target-1", classification: "confirmed" },
      ],
    },
  ];
  assert.equal(guard(r.service, r, c).paid, "yes");
});

test("Manager requires exact preflight and whole-book actual-pixel coverage", () => {
  const r = imageRequest();
  const prepared = JSON.parse(
    run("image-executor", "validate", { request: JSON.stringify(r) }).result,
  ).items[0].prepared;
  r.operation = "generate";
  r.callId = "generate-1";
  r.items[0].input = { prepared };
  const c = register(r);
  rejected(() => guard(r.service, r, c), /preflight/);
  c.assessments = [
    {
      mode: "image_request",
      targetHash: prepared.requestHash,
      disposition: "pass",
      complete: true,
      policyBinding: c.policyBinding,
      reviewerBinding: c.reviewerBinding,
    },
  ];
  c.work[0].preflight = c.assessments[0];
  c.assessments = [];
  assert.equal(guard(r.service, r, c).paid, "yes");
  c.work[0].preflight = {
    ...c.work[0].preflight,
    policyBinding: "wrong-policy",
  };
  rejected(() => guard(r.service, r, c), /preflight/);
  c.work[0].preflight.policyBinding = c.policyBinding;
  c.usage.canDispatchImage = false;
  // Without image budget the Manager pauses rather than failing the Run (#64).
  const blockedImage = guard(r.service, r, c);
  assert.equal(blockedImage.action, "pause");
  assert.match(
    blockedImage.reason,
    /cannot run image-executor work for this booklet now: its image calls/,
  );
  c.usage.canDispatchImage = true;
  c.usage.canDispatch = false;
  assert.equal(guard(r.service, r, c).paid, "yes");
  rejected(
    () => guard("complete", { manifestRevisionId: "selected-manifest" }, c),
    /coverage incomplete/,
  );
  c.manifestReview = {
    manifestRevisionId: "selected-manifest",
    manifestHash: "exact-hash",
    policyBinding: c.policyBinding,
    reviewerBinding: c.reviewerBinding,
    required: { pages: 2, originals: 2, comparisons: 1 },
    covered: { pages: 2, originals: 2, comparisons: 0 },
  };
  rejected(
    () => guard("complete", { manifestRevisionId: "selected-manifest" }, c),
    /coverage incomplete/,
  );
  c.manifestReview.covered.comparisons = 1;
  c.assessments = [];
  assert.equal(
    guard("complete", { manifestRevisionId: "selected-manifest" }, c).action,
    "complete",
  );
  rejected(
    () =>
      guard(
        "complete",
        { manifestRevisionId: "another-same-hash-revision" },
        c,
      ),
    /coverage incomplete/,
  );
});

test("durable checkpoint confirmation is required; version races and fabricated completion fail", () => {
  const c = context();
  assert.throws(
    () =>
      run("manager", "saved", {
        raw: [{ result: { checkpointVersion: 4 } }],
        context: JSON.stringify(c),
        request: "{}",
        dispatch: "{}",
        action: "index",
      }),
    /not durably/,
  );
  assert.equal(
    run("manager", "saved", {
      raw: [{ result: { checkpointVersion: 5, fence: 8 } }],
      context: JSON.stringify(c),
      request: "{}",
      dispatch: "{}",
      action: "index",
    }).version,
    5,
  );
  assert.throws(
    () =>
      run("manager", "consume", {
        raw: [{ result: { status: "partial" } }],
        action: "complete",
        request: "{}",
        context: JSON.stringify(c),
        version: 5,
      }),
    /did not confirm/,
  );
  assert.throws(
    () =>
      run("manager", "facts", {
        raw: [{ result: { ...c, usage: undefined } }],
        execution_ready: "true",
      }),
    /incomplete/,
  );
  assert.equal(
    run("manager", "facts", { raw: [{ result: c }] }).route,
    "pause",
  );
});

test("fresh post-call context supplies the new fence; checkpoint races stop result application", () => {
  const r = request();
  const c = retained(r, { ...context(), checkpointVersion: 5, fence: 11 });
  const result = {
    contractVersion: 2,
    invocationId: r.invocationId,
    callId: r.callId,
    service: r.service,
    operation: r.operation,
    status: "partial",
    items: [],
  };
  const args = {
    raw: [{ result }],
    action: r.service,
    request: JSON.stringify(r),
    context: [{ result: c }],
    version: 5,
  };
  const consumed = run("manager", "consume", args);
  assert.equal(JSON.parse(consumed.checkpoint).fence, 11);
  assert.deepEqual(JSON.parse(consumed.checkpoint).state.lastResult.document, {
    kind: "work",
    id: r.callId,
  });
  assert.equal(consumed.done, false);
  c.checkpointVersion = 6;
  assert.throws(
    () => run("manager", "consume", args),
    /changed during external work/,
  );
});

test("Human Input uses the actual correlated presentation and cannot fabricate one", () => {
  const c = { ...context(), checkpointVersion: 5 };
  const args = {
    raw: [
      {
        result: {
          requestId: "human-1",
          presentationHash: "presentation-1",
          formContent: "Which direction?",
        },
      },
    ],
    action: "request_human",
    request: "{}",
    context: JSON.stringify(c),
    version: 5,
  };
  assert.equal(run("manager", "consume", args).form, "Which direction?");
  args.raw[0].result.formContent = "Exact large presentation. ".repeat(3900);
  const retained = run("manager", "consume", args);
  assert.equal(retained.form, args.raw[0].result.formContent);
  assert.ok(Buffer.byteLength(retained.checkpoint) < 1024);
  assert.deepEqual(JSON.parse(retained.checkpoint).state.lastResult.document, {
    kind: "human_response",
    id: "human-1",
  });
  const human = managerRev29.workflow.graph.nodes.find(
    (n: any) => n.id === "human",
  );
  assert.ok(human.data.form_content.includes("{{#consume.form#}}"));
  for (const method of human.data.delivery_methods)
    assert.match(
      method.id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  delete (args.raw[0].result as any).presentationHash;
  assert.throws(() => run("manager", "consume", args), /presentation missing/);
});

test("Manager sends a typed turn through the checkpoint fence and renders the retained native form", () => {
  const target = {
    artifactId: "outline",
    revisionId: "revision-1",
    contentHash: hash("outline"),
  };
  const question = {
    type: "question",
    kind: "text",
    prompt: "Who will read the story?",
    options: [],
    freeText: true,
  };
  const approval = { type: "approval", target, subject: "the story outline" };
  const configuration = {
    question: "Review your story",
    responseContract: { mode: "raw-v1" },
    presentation: { version: 1, cards: [] },
    fence: 7,
  };
  const tool = managerRev29.workflow.graph.nodes.find(
    (node: any) => node.id === "app-request_human",
  );
  assert.deepEqual(tool.data.tool_parameters.request.value, [
    "saved",
    "request",
  ]);
  assert.equal(tool.data.tool_name, "booklet_request_human_v2");
  for (const [parts, targets] of [
    [
      [
        question,
        { type: "prose", text: "I will use your answer to shape the story." },
      ],
      [],
    ],
    [
      [
        {
          type: "synopsis",
          target,
          title: "The lantern",
          body: "A lantern befriends the sea.",
        },
        approval,
      ],
      [target],
    ],
  ] as const) {
    const turn = { version: 1, parts };
    const c = context();
    const planned = guard(
      "request_human",
      { ...configuration, targets, turn },
      c,
    );
    const saved = run("manager", "saved", {
      raw: [{ result: { checkpointVersion: 5, fence: 8 } }],
      context: JSON.stringify(c),
      request: planned.request,
      dispatch: planned.dispatch,
      action: planned.action,
    });
    const outgoing = JSON.parse(saved.request);
    assert.equal(outgoing.fence, 8);
    assert.deepEqual(
      humanRequestInputV2Schema.parse({
        question: outgoing.question,
        targets: outgoing.targets,
        responseContract: outgoing.responseContract,
        presentation: outgoing.presentation,
        turn: outgoing.turn,
      }).turn,
      turn,
    );
    const form =
      "\x60\x60\x60booklet-turn\n" + JSON.stringify(turn) + "\n\x60\x60\x60";
    const retained = run("manager", "consume", {
      raw: [
        {
          result: {
            requestId: "request-1",
            presentationHash: hash(form),
            formContent: form,
            fence: 8,
          },
        },
      ],
      action: planned.action,
      request: saved.request,
      context: JSON.stringify({ ...c, checkpointVersion: 5, fence: 8 }),
      version: 5,
    });
    assert.deepEqual(readTurn(retained.form), turn);
    const state = JSON.parse(retained.checkpoint).state;
    assert.deepEqual(state.lastResult.document, {
      kind: "human_response",
      id: "request-1",
    });
    const interaction = targets.length ? approval : question;
    assert.deepEqual(state.humanInteraction, {
      requestId: "request-1",
      part: interaction,
    });
    const read = { kind: "human_response", id: "request-1" };
    const sectioned = run("manager", "consume", {
      raw: [
        {
          result: {
            ...read,
            type: "object",
            sections: [{ key: "status", complete: true, value: "submitted" }],
            cursor: "more",
          },
        },
      ],
      action: "read_document",
      request: JSON.stringify(read),
      context: JSON.stringify({ ...c, checkpoint: state }),
      version: 4,
    });
    assert.deepEqual(
      JSON.parse(sectioned.checkpoint).state.humanInteraction,
      state.humanInteraction,
    );
  }
  const base = { ...configuration, targets: [] };
  rejected(() => guard("request_human", base), /turn \{version:1/);
  rejected(
    () =>
      guard("request_human", {
        ...base,
        turn: { version: 1, parts: [question, approval] },
      }),
    /exactly one question/,
  );
  rejected(
    () =>
      guard("request_human", {
        ...base,
        presentation: { version: 1, cards: ["legacy"] },
        turn: { version: 1, parts: [question] },
      }),
    /derives conversational fallback cards/,
  );
});

test("Manager keeps the owner's answer in view while it reads another document", () => {
  // Staging run 57cecf51 re-read the answer and the production ten times, because
  // each read replaced the only saved result.
  const part = {
    type: "question",
    kind: "text",
    prompt: "Who is this booklet for?",
    options: [],
    freeText: true,
  };
  const asked = { requestId: "request-1", part };
  const reply = {
    version: 1,
    kind: "answer",
    choices: [],
    text: "Mahan, my son",
  };
  // The app returns a typed reply as an encoded string; a late answer is an object.
  const response = encodeReply(reply as any);
  const read = (document: any, checkpoint: any) =>
    JSON.parse(
      run("manager", "consume", {
        raw: [
          { result: { path: [], type: "value", complete: true, ...document } },
        ],
        action: "read_document",
        request: JSON.stringify({ kind: document.kind, id: document.id }),
        context: JSON.stringify({ ...context(), checkpoint }),
        version: 4,
      }).checkpoint,
    ).state;
  const answer = (value: any, id = "request-1") => ({
    kind: "human_response",
    id,
    value: { requestId: id, ...value },
  });
  const production = {
    kind: "production",
    id: "production-1",
    value: { brief: { audience: "Not stated yet; ask the owner." } },
  };

  const answered = read(answer({ status: "submitted", response }), {
    humanInteraction: asked,
  });
  assert.deepEqual(answered.humanInteraction, { ...asked, response });
  const next = read(production, answered);
  assert.equal(next.lastResult.kind, "production");
  assert.deepEqual(next.humanInteraction, { ...asked, response });

  for (const other of [reply, "Legacy response"])
    assert.deepEqual(
      read(answer({ status: "submitted", response: other }), {
        humanInteraction: asked,
      }).humanInteraction,
      { ...asked, response: other },
    );

  // A document over the app's 8 KiB body bound arrives in sections; the
  // response may be on a page without status, or read through its own cursor.
  const sectioned = (sections: any[], id = "request-1") => ({
    kind: "human_response",
    id,
    type: "object",
    sections,
    complete: false,
  });
  for (const document of [
    sectioned([
      { key: "response", complete: true, value: response },
      { key: "status", complete: true, value: "submitted" },
    ]),
    sectioned([{ key: "response", complete: true, value: response }]),
    {
      kind: "human_response",
      id: "request-1",
      path: ["response"],
      value: response,
    },
  ])
    assert.deepEqual(
      read(document, { humanInteraction: asked }).humanInteraction,
      {
        ...asked,
        response,
      },
    );

  // Only the submitted answer to the retained question is kept.
  for (const state of [
    read(answer({ status: "pending" }), { humanInteraction: asked }),
    read(answer({ status: "stale", response: null }), {
      humanInteraction: asked,
    }),
    read(answer({ status: "submitted", response }, "request-2"), {
      humanInteraction: asked,
    }),
    read(sectioned([{ key: "response", complete: false, cursor: "next" }]), {
      humanInteraction: asked,
    }),
    read(
      sectioned([
        { key: "response", complete: true, value: null },
        { key: "status", complete: true, value: "pending" },
      ]),
      { humanInteraction: asked },
    ),
    read(
      sectioned(
        [{ key: "response", complete: true, value: response }],
        "request-2",
      ),
      {
        humanInteraction: asked,
      },
    ),
    read(
      {
        kind: "human_response",
        id: "request-1",
        path: ["turn"],
        value: { parts: [] },
      },
      { humanInteraction: asked },
    ),
  ])
    assert.deepEqual(state.humanInteraction, asked);
  assert.match(
    managerRev29.workflow.graph.nodes.find((n: any) => n.id === "decide").data
      .prompt_template[0].text,
    /humanInteraction\.response is present, that interaction is answered/,
  );
});

test("Manager checkpoints only the authenticated human read, preserving typed and legacy replies", () => {
  const target = {
    artifactId: "outline",
    revisionId: "revision-1",
    contentHash: hash("outline"),
  };
  const turn = humanRequestInputV2Schema.shape.turn.unwrap().parse({
    version: 1,
    parts: [{ type: "approval", target, subject: "the story outline" }],
  });
  const replies = [
    {
      status: "submitted",
      turn,
      response: encodeReply({ version: 1, kind: "approve", target }),
    },
    {
      status: "submitted",
      turn,
      response: encodeReply({
        version: 1,
        kind: "changes",
        target,
        text: "Set it by the sea.",
      }),
    },
    { status: "submitted", turn: null, response: "Legacy response" },
    { status: "stale", turn, response: null },
  ];
  for (const value of replies) {
    const read = { kind: "human_response", id: "request-1" };
    const result = {
      ...read,
      type: "value",
      path: [],
      complete: true,
      cursor: null,
      value,
    };
    const consumed = run("manager", "consume", {
      raw: [{ result }],
      action: "read_document",
      request: JSON.stringify(read),
      context: JSON.stringify(context()),
      version: 4,
    });
    const reply = JSON.parse(consumed.checkpoint).state.lastResult.value;
    assert.deepEqual(reply, value);
    if (reply.turn && reply.status === "submitted") {
      assert.ok(typeof reply.response === "string");
      assert.equal(checkReply(turn, JSON.parse(reply.response)).ok, true);
    }
  }
});

test("Planner supports zero optional subjects and rejects invented roster capacity", () => {
  const r = request("story-planner", "cast");
  r.constraints = { maxCharacters: 0 };
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [
          {
            kind: "roster",
            subjectId: "book",
            content: { subjectIds: [] as string[] },
          },
        ],
        limitations: [],
      },
    ],
  };
  assert.equal(
    JSON.parse(
      run("story-planner", "pack", { request: JSON.stringify(r), response })
        .result,
    ).status,
    "succeeded",
  );
  response.items[0].proposals[0].content.subjectIds.push("invented");
  assert.match(
    broken("story-planner", { request: JSON.stringify(r), response }),
    /package limit/,
  );
});

test("Planner targeted description revisions do not require unrelated roster changes", () => {
  for (const [operation, subjectKind, target, limit] of [
    ["cast", "character", "character-1", "maxCharacters"],
    ["locations", "location", "location-1", "maxLocations"],
  ]) {
    const r = request("story-planner", operation);
    r.intent = "revise";
    r.constraints = { [limit]: 1 };
    r.items[0] = {
      ...r.items[0],
      targetId: target,
      baseline: { name: "Existing subject" },
      feedback: { instruction: "Fix the confirmed detail." },
    };
    const proposal = {
      kind: "description",
      subjectId: target,
      content: {
        name: "Existing subject",
        subjectKind,
        description: "Corrected detail",
        establishedFacts: [],
        continuityConstraints: [],
      },
    };
    const response = {
      items: [
        {
          itemId: "item-1",
          status: "succeeded",
          proposals: [proposal],
          limitations: [],
        },
      ],
    };
    const packed = JSON.parse(
      run("story-planner", "pack", { request: JSON.stringify(r), response })
        .result,
    );
    assert.equal(packed.status, "succeeded");
    assert.equal(packed.items[0].proposals.length, 1);
    const withUnrequestedRoster = structuredClone(response);
    withUnrequestedRoster.items[0].proposals.push({
      kind: "roster",
      subjectId: "book",
      content: { subjectIds: [target] },
    } as any);
    assert.match(
      broken("story-planner", {
        request: JSON.stringify(r),
        response: withUnrequestedRoster,
      }),
      /Revision escaped target/,
    );
    const duplicate = structuredClone(response);
    duplicate.items[0].proposals.push(structuredClone(proposal));
    assert.match(
      broken("story-planner", {
        request: JSON.stringify(r),
        response: duplicate,
      }),
      /one description per subject/,
    );
    r.constraints[limit] = 0;
    assert.match(
      broken("story-planner", { request: JSON.stringify(r), response }),
      /package limit/,
    );
    r.constraints[limit] = 1;
    r.intent = "create";
    assert.match(
      broken("story-planner", { request: JSON.stringify(r), response }),
      /exactly one roster/,
    );
  }
});

test("Art Director preserves immutable facts while allowing open design choices", () => {
  const r = request("art-director", "character_spec");
  r.items[0].input = { descriptionRevisionId: "character-revision" };
  r.sources = [
    {
      artifactId: "character",
      revisionId: "character-revision",
      contentHash: "selected",
      content: {
        kind: "description",
        establishedFacts: ["Wears a yellow coat."],
        continuityConstraints: ["Left sleeve has a red patch."],
      },
    },
  ];
  const content = {
    purpose: "Character reference",
    requiredFeatures: [
      "Wears a yellow coat.",
      "Left sleeve has a red patch.",
      "Proposed blue shoes.",
    ],
    style: "selected-style",
  };
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [{ kind: "image-spec", subjectId: "character", content }],
        limitations: [],
      },
    ],
  };
  assert.equal(
    JSON.parse(
      run("art-director", "pack", { request: JSON.stringify(r), response })
        .result,
    ).status,
    "succeeded",
  );
  // The source's facts are put in by code: a fact the model left out is restored.
  content.requiredFeatures.shift();
  const restored = JSON.parse(
    run("art-director", "pack", { request: JSON.stringify(r), response })
      .result,
  );
  assert.deepEqual(restored.items[0].proposals[0].content.requiredFeatures, [
    "Wears a yellow coat.",
    "Left sleeve has a red patch.",
    "Proposed blue shoes.",
  ]);
});

test("request identities match existing JavaScript canonical JSON for fractional regions and Unicode", () => {
  const r = request();
  const content = {
    kind: "outline",
    summary: fixture.exactText,
    regions: [1e-7, 1e-6, 0.1, -0, 333333333.3333333, 1e20],
    numericKeys: { "10": "ten", "2": "two" },
    labels: { "😀": "one", "\ue000": "two" },
  };
  r.sources = [
    { artifactId: "a", revisionId: "r1", contentHash: hash(content), content },
  ];
  assert.equal(guard(r.service, r, register(r)).paid, "yes");
  const image = imageRequest();
  image.items[0].input.style.optionalRegions = content.regions;
  image.sources[1].contentHash = hash(image.items[0].input.style);
  const prepared = JSON.parse(
    run("image-executor", "validate", { request: JSON.stringify(image) })
      .result,
  ).items[0].prepared;
  const { requestHash, ...meaningful } = prepared;
  assert.equal(requestHash, hash(meaningful));
});

test("Manager capacity measures UTF-8 bytes without overcounting escaped RTL text", () => {
  const r = request();
  const c = retained(r, {
    ...context(),
    checkpointVersion: 5,
    note: "ا".repeat(20000),
  });
  const facts = run("manager", "facts", {
    raw: [{ result: c }],
    execution_ready: "true",
  });
  assert.equal(facts.route, "reason");
  const result = {
    invocationId: r.invocationId,
    callId: r.callId,
    service: r.service,
    operation: r.operation,
    status: "partial",
    note: c.note,
  };
  const output = run("manager", "consume", {
    raw: [{ result }],
    action: r.service,
    request: JSON.stringify(r),
    context: JSON.stringify(c),
    version: 5,
  });
  assert.ok(Buffer.byteLength(output.checkpoint, "utf8") < 65536);
});

test("paid child results checkpoint retained references, including oversized partial text", () => {
  const r = request("manuscript", "write");
  const c = retained(r, { ...context(), checkpointVersion: 5 });
  const result = {
    ...r,
    status: "partial",
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [
          { kind: "manuscript", content: { exactText: "ا🙂".repeat(30000) } },
        ],
      },
    ],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(result)) > 65536);
  const args = {
    raw: [{ result }],
    action: r.service,
    request: JSON.stringify(r),
    context: c,
    version: 5,
  };
  const consumed = run("manager", "consume", args);
  assert.ok(Buffer.byteLength(consumed.checkpoint) < 1024);
  const state = JSON.parse(consumed.checkpoint).state;
  assert.equal(state.pending, null);
  assert.deepEqual(state.lastResult, {
    document: { kind: "work", id: r.callId },
    requestHash: hash(r),
    status: "partial",
  });
  for (const change of [
    { resultAvailable: false },
    { requestHash: "changed" },
    { service: "story-planner" },
    { operation: "other" },
    { status: "dispatching" },
    { status: "unknown" },
  ]) {
    const changed = structuredClone(c);
    Object.assign(changed.work[0], change);
    assert.throws(
      () => run("manager", "consume", { ...args, context: changed }),
      /reconcile before advancing/,
    );
    assert.equal(changed.checkpoint.pending.callId, r.callId);
  }
  assert.throws(
    () => run("manager", "consume", { ...args, context: { ...c, work: [] } }),
    /reconcile before advancing/,
  );
});

test("post-action checkpoint preserves intent and uses only the authoritative fence", () => {
  const c = {
    ...context(),
    checkpointVersion: 5,
    checkpoint: {
      intent: { selectedCandidate: "candidate-2", remainingPages: ["page-3"] },
      pending: { action: "read_document" },
    },
  };
  const result = run("manager", "consume", {
    raw: [{ result: { content: "artifact data", fence: 999 } }],
    action: "read_document",
    request: "{}",
    context: JSON.stringify(c),
    version: 5,
  });
  const saved = JSON.parse(result.checkpoint);
  assert.deepEqual(saved.state.intent, c.checkpoint.intent);
  assert.equal(saved.state.pending, null);
  assert.equal(saved.fence, c.fence);
});

test("image originals require a real handle and preflight binds the prepared target", () => {
  const image = imageRequest();
  image.references = [{ assetId: "a", sha256: "hash", bytes: 100 }];
  image.items[0].input.settings.mode = "edit";
  assert.throws(
    () =>
      run("image-executor", "validate", {
        request: JSON.stringify(image),
        references: [{}],
      }),
    /wrong ordered original/,
  );
  const review = request("quality-reviewer", "image_request");
  review.items[0].input = {
    targetIds: ["request"],
    targetHash: "other-request",
    prepared: { requestHash: "actual-request" },
  };
  assert.throws(
    () =>
      run("quality-reviewer", "validate", {
        request: JSON.stringify(review),
        execution_ready: "true",
      }),
    /Exact prepared request/,
  );
  review.items[0].input.targetHash = "actual-request";
  assert.equal(
    run("quality-reviewer", "validate", {
      request: JSON.stringify(review),
      execution_ready: "true",
    }).request,
    JSON.stringify(review),
  );
});

test("an app refusal that Dify hides reaches the model, and an unchanged repeat stops", () => {
  // Staging run a4cabac7 looped: index was refused, Dify returned {"data": []}, and the
  // Manager stored it as a result, so the model kept re-reading the production.
  const c = context();
  const args = {
    subjects: [{ id: "book", kind: "book", label: "Book", pageRole: null }],
    artifacts: [],
    fence: 7,
  };
  const sent = guard("index", args, c);
  c.checkpoint = JSON.parse(sent.checkpoint).state;
  const consumed = run("manager", "consume", {
    raw: [{ data: [] }],
    action: "index",
    request: sent.request,
    context: { result: c },
    version: c.checkpointVersion,
  });
  const last = JSON.parse(consumed.checkpoint).state.lastResult;
  assert.equal(last.refused, true);
  assert.equal(last.action, "index");
  assert.match(last.note, /refused this index request/);
  assert.equal(consumed.carry, "");
  c.checkpoint = JSON.parse(consumed.checkpoint).state;
  // The same request straight after its refusal pauses with the reason; it no longer fails the Run.
  const repeated = guard("index", args, c);
  assert.equal(repeated.action, "pause");
  assert.equal(repeated.code, "app_refused");
  assert.match(
    repeated.reason,
    /repeated a index request that had just been refused/,
  );
  assert.deepEqual(JSON.parse(repeated.checkpoint).state.refusals, []);
  assert.equal(
    guard(
      "index",
      { ...args, subjects: [{ ...args.subjects[0], label: "Ryan's book" }] },
      c,
    ).action,
    "index",
  );
  // Adding a missing fence changes the request even though the hash ignores the fence value.
  const unfenced: Record<string, unknown> = { ...args };
  delete unfenced.fence;
  const sentUnfenced = guard("index", unfenced, context());
  const refusedUnfenced = context();
  refusedUnfenced.checkpoint = JSON.parse(sentUnfenced.checkpoint).state;
  refusedUnfenced.checkpoint = JSON.parse(
    run("manager", "consume", {
      raw: [{ data: [] }],
      action: "index",
      request: sentUnfenced.request,
      context: { result: refusedUnfenced },
      version: refusedUnfenced.checkpointVersion,
    }).checkpoint,
  ).state;
  assert.equal(guard("index", args, refusedUnfenced).action, "index");
  // A refused request_human returns its note and no form, so the Human Input node is skipped.
  const unasked = run("manager", "consume", {
    raw: [{ data: [] }],
    action: "request_human",
    request: JSON.stringify({ question: "q" }),
    context: { result: c },
    version: c.checkpointVersion,
  });
  assert.equal(unasked.form, "");
  assert.equal(JSON.parse(unasked.checkpoint).state.lastResult.refused, true);
  assert.deepEqual(
    managerRev29.workflow.graph.nodes
      .find((n: any) => n.id === "wait-or-repeat")
      .data.cases[0].conditions.map((x: any) => [
        x.variable_selector.join("."),
        x.comparison_operator,
      ]),
    [
      ["guard.action", "is"],
      ["consume.form", "not empty"],
    ],
  );
  // When the app names its reason, the note passes it on (#64, run ff8c0300).
  const reasoned = run("manager", "consume", {
    raw: [{ data: [] }],
    text: "Tool execution failed. Request ID: r1. Reason: Child subject escapes the registered artifact scope.",
    action: "index",
    request: sent.request,
    context: { result: c },
    version: c.checkpointVersion,
  });
  assert.match(
    JSON.parse(reasoned.checkpoint).state.lastResult.note,
    /refused this index request: Child subject escapes the registered artifact scope\./,
  );
  const graph = managerRev29.workflow.graph;
  // consume reads the text of the app tool that ran, by action name; other turns' texts are ignored (#64).
  assert.deepEqual(
    graph.edges
      .filter((e: any) => e.source === "action-result")
      .map((e: any) => e.target),
    ["after-context"],
  );
  const consumeNode = graph.nodes.find((n: any) => n.id === "consume").data;
  for (const tool of graph.nodes.filter((n: any) => n.id.startsWith("app-")))
    assert.deepEqual(
      consumeNode.variables.find(
        (v: any) => v.variable === "text_" + tool.id.slice(4),
      )?.value_selector,
      [tool.id, "text"],
      tool.id,
    );
  const bound = run("manager", "consume", {
    raw: [{ data: [] }],
    text: null,
    text_index:
      "Tool execution failed. Reason: Child subject escapes the registered artifact scope.",
    text_read_document:
      "Tool execution failed. Reason: An earlier turn's refusal.",
    reason: "",
    action: "index",
    request: sent.request,
    context: { result: c },
    version: c.checkpointVersion,
  });
  assert.equal(
    JSON.parse(bound.checkpoint).state.lastResult.note,
    JSON.parse(reasoned.checkpoint).state.lastResult.note,
  );
  // A reply with an error key is not a hidden refusal and still fails.
  assert.throws(() =>
    run("manager", "consume", {
      raw: [{ data: [], error: "x" }],
      action: "index",
      request: sent.request,
      context: { result: c },
      version: c.checkpointVersion,
    }),
  );
  // The prompt states the index argument shape the app validates.
  const prompt = JSON.stringify(
    managerRev29.workflow.graph.nodes.find((n: any) => n.id === "decide").data
      .prompt_template,
  );
  assert.match(
    prompt,
    /index \{subjects:\[\{id,kind,label,pageRole\}\],artifacts:\[\{subjectId,artifactId,kind\}\],fence\}/,
  );
  assert.match(
    prompt,
    /Item targetId\/targetIds name subject IDs, never artifact IDs/,
  );
});

test("refusals survive reads, and a request refused twice pauses instead of looping", () => {
  // Staging run b05be7a0 alternated index (refused) with two reads until the text budget ran out.
  const c = context();
  const args = {
    subjects: [
      {
        id: "book",
        kind: "book",
        label: "A Brave Little Hello",
        pageRole: null,
      },
    ],
    artifacts: [],
    fence: 7,
  };
  const reason =
    'Tool execution failed. Request ID: r1. Reason: Subject "book" is already indexed as kind book, label "Ryan\'s first day", pageRole null; repeat it exactly or leave it out.';
  const refuse = () => {
    const sent = guard("index", args, c);
    c.checkpoint = JSON.parse(sent.checkpoint).state;
    c.checkpoint = JSON.parse(
      run("manager", "consume", {
        raw: [{ data: [] }],
        text: reason,
        action: "index",
        request: sent.request,
        context: { result: c },
        version: c.checkpointVersion,
      }).checkpoint,
    ).state;
  };
  const read = () => {
    const request = { kind: "production", id: "p1" };
    const sent = guard("read_document", request, c);
    c.checkpoint = JSON.parse(sent.checkpoint).state;
    c.checkpoint = JSON.parse(
      run("manager", "consume", {
        raw: {
          result: {
            kind: "production",
            id: "p1",
            documentHash: "h" + Math.random(),
            path: [],
            type: "value",
            value: {},
          },
        },
        action: "read_document",
        request: sent.request,
        context: { result: c },
        version: c.checkpointVersion,
      }).checkpoint,
    ).state;
  };
  refuse();
  read();
  assert.equal(c.checkpoint.refusals.length, 1);
  assert.equal(c.checkpoint.refusals[0].count, 1);
  assert.match(
    c.checkpoint.refusals[0].note,
    /already indexed as kind book, label "Ryan's first day"/,
  );
  // One retry after reads is allowed: a refusal can be transient.
  assert.equal(guard("index", { ...args, fence: 9 }, c).action, "index");
  refuse();
  read();
  assert.equal(c.checkpoint.refusals[0].count, 2);
  const paused = guard("index", { ...args, fence: 11 }, c);
  assert.equal(paused.action, "pause");
  assert.match(
    paused.reason,
    /refused the same index request 2 times: .*Ryan's first day/,
  );
  assert.deepEqual(JSON.parse(paused.checkpoint).state.refusals, []);
  // A different request still goes through, and a successful change clears the history.
  assert.equal(
    guard(
      "index",
      {
        ...args,
        subjects: [{ ...args.subjects[0], label: "Ryan's first day" }],
      },
      c,
    ).action,
    "index",
  );
  const fixed = guard(
    "index",
    {
      ...args,
      subjects: [],
      artifacts: [
        { subjectId: "book", artifactId: "book-concept", kind: "concept" },
      ],
    },
    c,
  );
  const cleared = JSON.parse(
    run("manager", "consume", {
      raw: { result: { status: "indexed" } },
      action: "index",
      request: fixed.request,
      context: {
        result: { ...c, checkpoint: JSON.parse(fixed.checkpoint).state },
      },
      version: c.checkpointVersion,
    }).checkpoint,
  ).state;
  assert.equal(cleared.refusals, undefined);
  // Pausing clears it, so a continued Run may try again.
  assert.deepEqual(
    JSON.parse(guard("pause", {}, c).checkpoint).state.refusals,
    [],
  );
  const converted = JSON.parse(paused.request);
  assert.deepEqual(converted, {});
  assert.equal(paused.paid, "no");
  assert.equal(paused.dispatchChild, "skip");
  // A pause converted from a read loop clears refusals too (review F1).
  const looping = {
    ...c,
    checkpoint: {
      ...c.checkpoint,
      lastAction: "read_document",
      lastResult: { kind: "production", id: "p1", path: [], unchanged: true },
    },
  };
  const loopPause = guard(
    "read_document",
    { kind: "production", id: "p1" },
    looping,
  );
  assert.equal(loopPause.action, "pause");
  assert.deepEqual(JSON.parse(loopPause.checkpoint).state.refusals, []);
  const prompt = JSON.stringify(
    managerRev29.workflow.graph.nodes.find((n: any) => n.id === "decide").data
      .prompt_template,
  );
  assert.match(prompt, /Index only what is missing/);
  assert.match(prompt, /checkpoint\.refusals lists requests the app refused/);
});

test("the Manager reasons on its own turn bound, not the specialist text-call bound", () => {
  const facts = (usage: Record<string, unknown>) => {
    const c = context();
    c.usage = { ...c.usage, ...usage };
    return run("manager", "facts", {
      raw: { result: c },
      execution_ready: "true",
    }).route;
  };
  assert.equal(facts({ canDispatch: false, canReason: true }), "reason");
  assert.equal(facts({ canDispatch: true, canReason: false }), "pause");
  // Before the app reported canReason, canDispatch decided.
  assert.equal(facts({ canDispatch: true }), "reason");
  // Specialist work chosen without budget pauses instead of failing the Run.
  const spent = context();
  spent.usage = {
    canDispatch: false,
    canDispatchImage: true,
    canReason: true,
    reason: "production_usage_bound_reached",
  };
  const held = guard(
    "story-planner",
    { ...request(), registration: { targets: ["book-concept"] } },
    spent,
  );
  assert.equal(held.action, "pause");
  assert.match(
    held.reason,
    /cannot run story-planner work for this booklet now \(production_usage_bound_reached\): its text calls/,
  );
  // An unpaid Prepare is not held back by the text budget (it may fail later for other reasons).
  let prepared: any = null;
  try {
    prepared = guard(
      "image-executor",
      request("image-executor", "prepare"),
      spent,
    );
  } catch (error) {
    assert.doesNotMatch(String(error), /cannot run/);
  }
  if (prepared) assert.notEqual(prepared.action, "pause");
});

test("an unchanged re-read is marked, and a third identical read pauses instead of looping", () => {
  // Staging run 68a9db9e re-read the production every turn, waiting for the brief to change.
  const c = context();
  const read = { kind: "production", id: "p" };
  const doc = {
    kind: "production",
    id: "p",
    documentHash: "h1",
    path: [],
    type: "value",
    value: { brief: {} },
    complete: true,
  };
  const consume = (ctx: any) => {
    const sent = guard("read_document", read, ctx);
    ctx.checkpoint = JSON.parse(sent.checkpoint).state;
    return JSON.parse(
      run("manager", "consume", {
        raw: { result: doc },
        action: "read_document",
        request: sent.request,
        context: { result: ctx },
        version: ctx.checkpointVersion,
      }).checkpoint,
    ).state;
  };
  c.checkpoint = consume(c);
  assert.equal(c.checkpoint.lastResult.unchanged, undefined);
  c.checkpoint = consume(c);
  assert.equal(c.checkpoint.lastResult.unchanged, true);
  assert.deepEqual(c.checkpoint.lastResult.value, doc.value);
  const paused = guard("read_document", read, c);
  assert.equal(paused.action, "pause");
  assert.match(paused.reason, /kept re-reading an unchanged production/);
  // The saved checkpoint clears the mark, so a Continued Run may read once more.
  assert.equal(JSON.parse(paused.checkpoint).state.lastResult.unchanged, false);
  // A different document still reads normally.
  assert.equal(
    guard("read_document", { kind: "checkpoint", id: "p" }, c).action,
    "read_document",
  );
  // A model-chosen pause clears the mark too, so the next Run may read again.
  assert.equal(
    JSON.parse(guard("pause", {}, c).checkpoint).state.lastResult.unchanged,
    false,
  );
  // Pages of one document share its hash and path but are never "unchanged", and
  // returning to page 1 afterwards still reads.
  const paged = context();
  const page = (offset: number, sections: string[]) => ({
    kind: "work",
    id: "w",
    documentHash: "h2",
    path: [],
    type: "object",
    offset,
    sections: sections.map((key) => ({ key, complete: true })),
    complete: false,
  });
  const readPage = (ctx: any, args: any, reply: any) => {
    const sent = guard("read_document", args, ctx);
    ctx.checkpoint = JSON.parse(sent.checkpoint).state;
    ctx.checkpoint = JSON.parse(
      run("manager", "consume", {
        raw: { result: reply },
        action: "read_document",
        request: sent.request,
        context: { result: ctx },
        version: ctx.checkpointVersion,
      }).checkpoint,
    ).state;
  };
  readPage(paged, { kind: "work", id: "w" }, page(0, ["a"]));
  readPage(paged, { kind: "work", id: "w", cursor: "c1" }, page(1, ["b"]));
  assert.equal(paged.checkpoint.lastResult.unchanged, undefined);
  readPage(paged, { kind: "work", id: "w", cursor: "c1" }, page(1, ["b"]));
  assert.equal(paged.checkpoint.lastResult.unchanged, true);
  assert.equal(
    guard("read_document", { kind: "work", id: "w" }, paged).action,
    "read_document",
  );
  // The prompt says answers never rewrite the brief.
  const prompt = JSON.stringify(
    managerRev29.workflow.graph.nodes.find((n: any) => n.id === "decide").data
      .prompt_template,
  );
  assert.match(prompt, /Answers never rewrite the stored brief/);
});

test("a model mistake becomes a note for the model, and repeated refusals pause instead of failing the Run", () => {
  const decide = (decision: any, c = context()) =>
    run("manager", "guard", { context: JSON.stringify(c), decision });
  // Unparseable or non-object arguments (#64: a pause with "" used to fail the Run).
  for (const request_json of ["", "not json", "[]", "null"]) {
    assert.equal(
      decide({ action: "pause", request_json, reason: "Nothing safe to do." })
        .action,
      "pause",
    );
    rejected(
      () => decide({ action: "index", request_json, reason: "x" }),
      /one JSON object/,
    );
  }
  assert.equal(
    decide({
      action: "pause",
      request_json: "{}",
      reason: "Waiting for the creator.",
    }).code,
    "paused",
  );
  rejected(
    () => decide({ action: "invented", request_json: "{}", reason: "x" }),
    /Unsupported action/,
  );
  // Malformed lists used to raise KeyError/TypeError inside guard.
  const child = { ...request(), registration: { targets: ["book-concept"] } };
  rejected(
    () => guard(child.service, { ...child, sources: ["concept"] }),
    /sources must be a list/,
  );
  rejected(
    () => guard(child.service, { ...child, sources: null }),
    /sources must be a list/,
  );
  rejected(
    () => guard(child.service, { ...child, items: [{}] }),
    /string itemId/,
  );
  rejected(
    () => guard(child.service, { ...child, items: "none" }),
    /itemId|malformed/,
  );
  rejected(
    () =>
      guard("record_acceptance", {
        revisionId: "r1",
        contentHash: "h",
        targetIds: ["a"],
        assetIds: [],
      }),
    /context\.acceptanceReview must show a complete pass/,
  );
  // Private bindings stay an integrity failure.
  assert.throws(
    () => guard("index", { subjects: [], artifacts: [], credentials: "x" }),
    /private bindings/,
  );

  // The rejected turn writes nothing to the app and reaches the model through consume.
  const c = context();
  const bad = {
    action: "record_acceptance",
    request_json: JSON.stringify({ revisionId: "r1" }),
    reason: "Accept the concept.",
  };
  const first = decide(bad, c);
  assert.deepEqual(JSON.parse(first.request), { action: "record_acceptance" });
  const pending = JSON.parse(first.checkpoint).state.pending;
  assert.equal(pending.action, "rejected");
  const node = run("manager", "rejected", { reason: first.reason });
  assert.deepEqual(node.json, [{ data: [] }]);
  const graph = managerRev29.workflow.graph;
  const targets = (source: string, handle: string) =>
    graph.edges
      .filter((e: any) => e.source === source && e.sourceHandle === handle)
      .map((e: any) => e.target);
  assert.deepEqual(targets("route", "rejected"), ["rejected"]);
  assert.deepEqual(targets("rejected", "source"), ["action-result"]);
  assert.ok(
    graph.nodes
      .find((n: any) => n.id === "action-result")
      .data.variables.some((v: any) => v.join() === "rejected,json"),
  );
  assert.deepEqual(
    graph.nodes
      .find((n: any) => n.id === "consume")
      .data.variables.find((v: any) => v.variable === "reason").value_selector,
    ["guard", "reason"],
  );
  c.checkpoint = { pending };
  const consumed = run("manager", "consume", {
    raw: node.json,
    reason: first.reason,
    action: first.action,
    request: first.request,
    context: { result: c },
    version: c.checkpointVersion,
  });
  const state = JSON.parse(consumed.checkpoint).state;
  assert.equal(state.lastResult.refused, true);
  assert.equal(state.lastResult.action, "record_acceptance");
  assert.match(
    state.lastResult.note,
    /workflow did not send this record_acceptance request: Review exact artifact before acceptance/,
  );
  assert.deepEqual(
    state.refusals.map((x: any) => [x.action, x.count]),
    [["record_acceptance", 1]],
  );
  assert.deepEqual(
    state.journal.map((x: any) => [x.action, x.outcome]),
    [["record_acceptance", "refused"]],
  );
  assert.equal(state.idle, 1);
  assert.equal(consumed.done, false);
  // The same mistake straight away pauses with the reason.
  c.checkpoint = state;
  const again = decide(bad, c);
  assert.equal(again.action, "pause");
  assert.equal(again.code, "app_refused");
  assert.match(
    again.reason,
    /repeated a record_acceptance request that had just been refused/,
  );
  // Different wrong arguments: the third refusal of one action pauses (staging run d8649a28 guessed transfer four times).
  const guessing = context();
  guessing.checkpoint = {
    refusals: [1, 2].map((n) => ({
      action: "record_acceptance",
      requestHash: "h" + n,
      count: 1,
      note: "wrong " + n,
    })),
  };
  assert.equal(
    decide(
      { ...bad, request_json: JSON.stringify({ revisionId: "r3" }) },
      guessing,
    ).code,
    "app_refused",
  );
  guessing.checkpoint.refusals.push({
    action: "index",
    requestHash: "h3",
    count: 1,
    note: "label differs",
  });
  guessing.checkpoint.refusals[0].action = "index";
  guessing.checkpoint.refusals[1].action = "index";
  const third = guard(
    "index",
    {
      subjects: [{ id: "book", kind: "book", label: "B", pageRole: null }],
      artifacts: [],
      fence: 7,
    },
    guessing,
  );
  assert.equal(third.action, "pause");
  assert.match(
    third.reason,
    /index requests were refused three times; the last reason: label differs/,
  );
  const view = parseResult(
    run(
      "manager",
      "finish",
      run("manager", "pause", { reason: third.reason, code: third.code }),
    ),
  );
  assert.equal(view.outcome, "partial");
  assert.match(view.text, /^Booklet paused: .*refused three times/);

  // Indexing what context.index already lists is answered without an app call.
  const indexed = context();
  Object.assign(indexed, {
    indexComplete: true,
    index: [
      {
        id: "book",
        kind: "book",
        label: "Book",
        pageRole: null,
        artifacts: [{ id: "book-concept", kind: "concept" }],
      },
    ],
  });
  rejected(
    () =>
      guard(
        "index",
        {
          subjects: [
            { id: "book", kind: "book", label: "Other", pageRole: null },
          ],
          artifacts: [
            { subjectId: "book", artifactId: "book-concept", kind: "concept" },
          ],
          fence: 7,
        },
        indexed,
      ),
    /already indexed/,
  );
  assert.equal(
    guard(
      "index",
      {
        subjects: [],
        artifacts: [
          { subjectId: "book", artifactId: "book-outline", kind: "outline" },
        ],
        fence: 7,
      },
      indexed,
    ).action,
    "index",
  );
  // A review is registered for exactly the artifacts it inspects, when the model names no targets.
  const review = request("quality-reviewer", "text");
  review.items[0].input = {
    targetIds: ["book-concept"],
    targetHash: "h",
    referencePositions: [],
    continuityPairs: [],
  };
  assert.deepEqual(
    JSON.parse(guard("quality-reviewer", review).request).targets,
    ["book-concept"],
  );
  // Registered work without sources is recalled by callId, whatever copy the model sends (it could never be dispatched before).
  const stored = request();
  const known = register(stored);
  assert.deepEqual(
    JSON.parse(
      guard(
        stored.service,
        { ...stored, constraints: { tone: "changed" } },
        known,
      ).request,
    ),
    { action: "recall", callId: stored.callId, fence: 7 },
  );
});

test("the checkpoint keeps the last document, a journal and an idle count; an in-flight checkpoint without them works", () => {
  const c = context();
  // A checkpoint written by the previous workflow version has none of the new keys.
  c.checkpoint = {
    lastAction: "index",
    lastResult: {
      subjects: {},
      artifacts: { "book-concept": "book-concept" },
      fence: 6,
    },
    pending: null,
    humanInteraction: {
      requestId: "q1",
      response: { version: 1, kind: "answer", choices: [], text: "Ryan. 5yo" },
    },
  };
  const step = (action: string, args: any, raw: any, text = "") => {
    const sent = guard(action, args, c);
    assert.equal(sent.action, action);
    c.checkpoint = JSON.parse(sent.checkpoint).state;
    const out = run("manager", "consume", {
      raw,
      text,
      action,
      request: sent.request,
      context: { result: c },
      version: c.checkpointVersion,
    });
    c.checkpoint = JSON.parse(out.checkpoint).state;
    return c.checkpoint;
  };
  const read = (kind: string, id: string, value: any = {}) =>
    step("read_document", { kind, id }, [
      {
        result: {
          kind,
          id,
          path: [],
          type: "value",
          value,
          complete: true,
          documentHash: hash([kind, id, value]),
        },
      },
    ]);
  let state = read("work", "concept-call", {
    proposal: "A Brave Little Hello",
  });
  assert.equal(state.lastRead, undefined);
  assert.equal(state.humanInteraction.requestId, "q1");
  assert.deepEqual(state.journal, [
    { action: "read_document", outcome: "ok", ref: "work:concept-call" },
  ]);
  assert.equal(state.idle, 0); // a first read is neither progress nor a loop
  // A refusal replaces lastResult; the document the model read stays available.
  state = step(
    "save_revision",
    { artifactId: "book-concept", content: { callId: "other" }, fence: 7 },
    [{ data: [] }],
    "Tool execution failed. Reason: An unambiguous retained producer is required.",
  );
  assert.equal(state.lastResult.refused, true);
  assert.equal(state.lastRead.value.proposal, "A Brave Little Hello");
  assert.equal(state.idle, 1);
  // Reading another document keeps the first one beside it.
  state = read("revision", "rev-1", { title: "x" });
  assert.equal(state.lastRead.id, "concept-call");
  state = read("production", "p1");
  assert.equal(state.lastRead.id, "rev-1");
  assert.equal(state.lastResult.kind, "production");
  // A successful write resets the idle count and removes only that action's refusals.
  c.checkpoint.refusals.push({
    action: "index",
    requestHash: "h",
    count: 1,
    note: "n",
  });
  state = step(
    "save_revision",
    {
      artifactId: "book-concept",
      content: { callId: "concept-call" },
      fence: 7,
    },
    [{ result: { revisionId: "rev-2", contentHash: "c", fence: 8 } }],
  );
  assert.equal(state.idle, 0);
  assert.equal(state.lastRead, undefined);
  assert.deepEqual(
    state.refusals.map((x: any) => x.action),
    ["index"],
  );
  assert.equal(state.journal.at(-1).ref, "rev-2");
  // A document too large to keep twice leaves a stub.
  read("work", "big", { text: "x".repeat(30000) });
  state = read("revision", "rev-2");
  assert.deepEqual(state.lastRead, {
    kind: "work",
    id: "big",
    documentHash: hash(["work", "big", { text: "x".repeat(30000) }]),
    tooLarge: true,
  });
  assert.equal(state.idle, 0);
  // Eight turns that only re-read documents or get refused pause with a readable reason
  // (staging run 1afb2236 alternated two reads for 28 turns), and Continue starts counting again.
  for (let i = 0; i < 8; i++)
    read(
      i % 2 ? "revision" : "work",
      i % 2 ? "rev-2" : "big",
      i % 2 ? {} : { text: "x".repeat(30000) },
    );
  assert.equal(c.checkpoint.idle, 8);
  assert.equal(c.checkpoint.journal.length, 12);
  const stuck = guard("read_document", { kind: "work", id: "next" }, c);
  assert.equal(stuck.action, "pause");
  assert.equal(stuck.code, "loop_guard");
  assert.match(
    stuck.reason,
    /made no progress in 8 steps \(last: read_document ok/,
  );
  assert.equal(JSON.parse(stuck.checkpoint).state.idle, 0);
  assert.ok(Buffer.byteLength(stuck.checkpoint) < 65536);
  // Each page of a document is a first read once; alternating pages already read is a loop too.
  c.checkpoint = JSON.parse(stuck.checkpoint).state;
  const page = (cursor: string) =>
    step("read_document", { kind: "production", id: "long", cursor }, [
      {
        result: {
          kind: "production",
          id: "long",
          path: [],
          type: "value",
          value: { cursor },
          complete: false,
          documentHash: hash(["long", cursor]),
        },
      },
    ]);
  page("a");
  assert.equal(page("b").idle, 0);
  assert.equal(
    c.checkpoint.journal.at(-1).ref,
    "production:long@" +
      createHash("sha256").update("b").digest("hex").slice(0, 16),
  );
  for (let i = 0; i < 8; i++) page(i % 2 ? "b" : "a");
  assert.equal(c.checkpoint.idle, 8);
  // Real cursors are long and share their first 100+ characters (scope hash, path),
  // so pages must be told apart by the whole cursor (#112 review).
  c.checkpoint = { ...c.checkpoint, idle: 0, journal: [] };
  const real = (offset: number) =>
    Buffer.from(
      JSON.stringify({
        scope: "a".repeat(64),
        path: ["resultPayload", "items"],
        offset,
      }),
    ).toString("base64url");
  assert.equal(real(1).slice(0, 110), real(2).slice(0, 110));
  for (let i = 1; i <= 12; i++)
    assert.equal(page(real(i)).idle, 0, "page " + i);
});

test("the Manager offers only actions it can perform, by reference, and refreshes with a brief context", () => {
  const node = (id: string) =>
    managerRev29.workflow.graph.nodes.find((n: any) => n.id === id).data;
  const offered =
    node("decide").structured_output.schema.properties.action.enum;
  for (const hidden of ["transfer", "sources", "record_evidence", "lease"])
    assert.ok(!offered.includes(hidden), hidden);
  assert.deepEqual(
    JSON.parse(node("guard").code.match(/^ACTIONS = (\[.*\])$/m)![1]),
    offered,
  );
  const prompt = node("decide").prompt_template[0].text as string;
  assert.deepEqual(
    prompt.match(/^Allowed actions: (.*)$/m)![1].split(", "),
    offered,
  );
  // No action needs a value a model cannot produce or a file it cannot read.
  assert.doesNotMatch(
    prompt,
    /integration-handoff|executionLocator|nativeFile|transfer \{/,
  );
  for (const shape of [
    "save_revision {artifactId,content:{callId},fence}",
    "record_assessment {callId,fence}",
    "reconcile_work {callId}",
    "record_acceptance {revisionId,contentHash,targetIds,assetIds,fence}",
    "retain_original {callId,outputKey,fence}",
    'pause uses request_json "{}"',
    "failureReason",
    "checkpoint.lastRead",
    "checkpoint.journal",
  ])
    assert.ok(prompt.includes(shape), shape);
  // A review carries what its target was made from, and an inconclusive answer has a bounded next step (#64).
  for (const rule of [
    "then adds the context.sources tuples of what it was made from",
    "After an inconclusive or blocked review, review that revision once more",
    'constraints {"attempt":2} (the app refuses an identical repeat)',
    "uses exactly prepared.sources",
  ])
    assert.ok(prompt.includes(rule), rule);
  assert.match(
    apps["quality-reviewer"].workflow.graph.nodes.find(
      (n: any) => n.id === "assess",
    ).data.prompt_template[0].text,
    /In a text or specification review, a brief, criteria or earlier source that was never supplied is not missing evidence/,
  );
  // Raised by 411 characters for those rules; every reasoning turn pays for this text.
  assert.ok(prompt.length <= 17385, "the prompt did not grow");
  // After an action only the checkpoint, fence and pending work are needed (#64: the second full context cost about 4 s a turn).
  assert.equal(
    node("context").tool_parameters.request.value,
    '{"aiModeProtocol":1}',
  );
  assert.equal(
    node("after-context").tool_parameters.request.value,
    '{"aiModeProtocol":1,"brief":true}',
  );
  const r = request(),
    full = retained(r);
  const brief = {
    productionId: "p",
    version: 9,
    state: "in-progress",
    checkpointVersion: full.checkpointVersion,
    fence: full.fence,
    checkpoint: full.checkpoint,
    work: full.work,
  };
  const consumed = run("manager", "consume", {
    raw: [
      {
        result: {
          contractVersion: 2,
          invocationId: r.invocationId,
          callId: r.callId,
          service: r.service,
          operation: r.operation,
          status: "partial",
          items: [],
        },
      },
    ],
    action: r.service,
    request: JSON.stringify(r),
    context: [{ result: brief }],
    version: brief.checkpointVersion,
  });
  assert.equal(
    JSON.parse(consumed.checkpoint).state.lastResult.document.id,
    r.callId,
  );
  // The turn-start context still must be complete.
  assert.throws(
    () =>
      run("manager", "facts", {
        raw: [{ result: brief }],
        execution_ready: "true",
      }),
    /Authoritative context incomplete/,
  );
});

test("package 0.6.0's loop (0.5.0's, plus the resend of a lost answer): one exchange per iteration, a branch per next, and a store that carries only app-authored values", () => {
  const graph = apps.manager.workflow.graph;
  const node = (id: string) => graph.nodes.find((n: any) => n.id === id)?.data;
  const to = (source: string, handle = "source") =>
    graph.edges
      .filter((e: any) => e.source === source && e.sourceHandle === handle)
      .map((e: any) => e.target)
      .sort();
  const loop = node("actions");
  // Revision 29's `finish` worded the outcomes the constants below carry.
  const stepBudget = run("manager", "finish", {
    result: JSON.stringify({
      status: "partial",
      reason: "action_bound_reached",
      code: "step_budget",
    }),
    done: false,
  });
  assert.deepEqual(
    loop.loop_variables.map((v: any) => [v.label, v.var_type, v.value]),
    [
      ["resent", "number", 0],
      ["done", "boolean", false],
      // What a Run that ran out of steps returns: the step_budget outcome, as the app words it.
      ["view", "string", stepBudget.result],
      ["result", "string", stepBudget.booklet_result],
      ["carry", "string", "{}"],
      ["decision", "string", ""],
      ["reason", "string", ""],
    ],
  );
  // The only code node binds a child's originals to Dify's files, which the app cannot
  // name; the app words the outcome (item 7), the loop keeps the last reply's.
  assert.deepEqual(
    graph.nodes
      .filter((n: any) => n.data.type === "code")
      .map((n: any) => n.id),
    ["bind"],
  );
  assert.deepEqual(to("actions"), ["end"]);
  assert.deepEqual(
    node("end").outputs.map((o: any) => [o.variable, o.value_selector]),
    [
      ["result", ["actions", "view"]],
      ["booklet_result", ["actions", "result"]],
    ],
  );
  // The exchange: the carry the previous reply authored, the decision beside it, the gate and the Run context.
  const exchange = node("exchange");
  assert.equal(exchange.tool_name, "booklet_exchange_v2");
  assert.equal(exchange.error_strategy, undefined);
  assert.deepEqual(exchange.tool_parameters, {
    request: { type: "variable", value: ["actions", "carry"] },
    decision: { type: "variable", value: ["actions", "decision"] },
    reason: { type: "variable", value: ["actions", "reason"] },
    executionReady: { type: "variable", value: ["env", "execution_ready"] },
    runContext: { type: "variable", value: ["start", "context"] },
  });
  assert.deepEqual(to("turn"), ["exchange"]);
  assert.deepEqual(to("exchange"), ["route"]);
  // The context contract is gone (P2): the excerpted context is the only one.
  assert.ok(!("contextContract" in exchange.tool_parameters));
  // Every next the exchange can reply has an edge; anything else stops as uncertain.
  const nexts = [
    "decide",
    "decide-strong",
    "child:story-planner",
    "child:manuscript",
    "child:art-director",
    "child:page-composer",
    "child:image-executor",
    "child:quality-reviewer",
    "ask",
    "wait",
    "pause",
    "finish",
  ];
  assert.deepEqual(
    node("route").cases.map((c: any) =>
      c.conditions.map((x: any) => [x.variable_selector.join("."), x.value]),
    ),
    [
      // The app's error answer has this text and no `next`, which `route` cannot read (#251).
      [
        ["exchange.text", "Tool execution"],
        ["actions.resent", "10"],
      ],
      [["exchange.text", "Tool execution"]],
      ...nexts.map((next) => [["exchange.next", next]]),
    ],
  );
  assert.deepEqual(to("route", "resend"), ["resend"]);
  assert.deepEqual(to("route", "lost"), ["uncertain"]);
  // The next turn sends the same step: only the count changes.
  assert.deepEqual(
    node("resend").items.map((x: any) => x.variable_selector),
    [["actions", "resent"]],
  );
  const branch = (next: string) =>
    to(
      "route",
      node("route").cases.find((c: any) => c.conditions[0].value === next)
        .case_id,
    );
  assert.deepEqual(nexts.map(branch), [
    ["decide"],
    ["decide-strong"],
    ...nexts.slice(2, 8).map(() => ["bind"]),
    ["human"],
    ["retry-wait"],
    ["stop"],
    ["stop"],
  ]);
  assert.deepEqual(to("route", "false"), ["uncertain"]);
  // A child's originals are named by their Dify files, in order, before it runs: the
  // children check each reference's nativeFileId (#64, P7 real journey 2).
  assert.deepEqual(
    node("bind").variables.map((v: any) => [v.variable, v.value_selector]),
    [
      ["request", ["exchange", "request"]],
      ["files", ["exchange", "files"]],
    ],
  );
  // A missing file is an integrity fault the model cannot cause: it ends the Run.
  assert.equal(node("bind").error_strategy, undefined);
  assert.deepEqual(to("bind"), ["route-child"]);
  // Only child nexts reach route-child: the last child is its else branch.
  assert.deepEqual(
    node("route-child").cases.map((c: any) =>
      c.conditions.map((x: any) => [x.variable_selector.join("."), x.value]),
    ),
    nexts.slice(2, 7).map((next) => [["exchange.next", next]]),
  );
  assert.deepEqual(to("route-child", "false"), ["child-quality-reviewer"]);
  for (const next of nexts.slice(2, 7))
    assert.deepEqual(
      to(
        "route-child",
        node("route-child").cases.find(
          (c: any) => c.conditions[0].value === next,
        ).case_id,
      ),
      ["child-" + next.slice(6)],
    );
  const bound = (request: object, files: object[]) =>
    JSON.parse(
      run("manager", "bind", { request: JSON.stringify(request), files })
        .request,
    );
  assert.deepEqual(
    bound({ references: [{ assetId: "a" }, { assetId: "b" }] }, [
      { related_id: "file-a" },
      { id: "file-b" },
    ]).references.map((ref: any) => ref.nativeFileId),
    ["file-a", "file-b"],
  );
  assert.deepEqual(bound({ items: [] }, []), { items: [] });
  assert.throws(() => bound({ references: [{ assetId: "a" }] }, []));
  // Ask: the answer resumes into the model choice the exchange named, then a decision.
  assert.equal(
    node("human").form_content,
    "{{#exchange.form#}}\n{{#$output.response#}}",
  );
  assert.deepEqual(to("human", "continue"), ["model"]);
  assert.deepEqual(
    node("model").cases[0].conditions.map((x: any) => [
      x.variable_selector.join("."),
      x.value,
    ]),
    [["exchange.model", "fast"]],
  );
  assert.deepEqual(
    [to("model", "fast"), to("model", "false")],
    [["decide"], ["decide-strong"]],
  );
  // The two decide nodes are identical except for the model and the title.
  const strip = (data: any) => ({
    ...data,
    model: undefined,
    title: undefined,
  });
  assert.deepEqual(strip(node("decide")), strip(node("decide-strong")));
  assert.deepEqual(
    node("decide-strong").model,
    managerRev29.workflow.graph.nodes.find((n: any) => n.id === "decide").data
      .model,
  );
  // The creator's reply reaches decide through its context slot, which is empty when no question ran.
  assert.deepEqual(node("decide").context, {
    enabled: true,
    variable_selector: ["human", "response"],
  });
  assert.match(
    node("decide").prompt_template[1].text,
    /\{\{#exchange\.context#\}\}[\s\S]*\{\{#context#\}\}/,
  );
  assert.deepEqual(
    Object.keys(node("decide").structured_output.schema.properties),
    ["actions_json", "reason"],
  );
  // Each branch has its own store, reading only nodes that ran in it; model text never enters a template.
  const items = (id: string) =>
    node(id).items.map((i: any) => [
      i.variable_selector[1],
      i.input_type,
      i.value,
    ]);
  for (const id of ["decide", "decide-strong"]) {
    const store = id === "decide" ? "store" : "store-strong";
    assert.deepEqual(to(id), [store]);
    assert.deepEqual(to(id, "fail-branch"), ["uncertain"]);
    assert.deepEqual(items(store), [
      ["decision", "variable", [id, "structured_output", "actions_json"]],
      ["reason", "variable", [id, "structured_output", "reason"]],
      ["carry", "variable", ["exchange", "carry"]],
    ]);
  }
  for (const service of nexts.slice(2, 8).map((n) => n.slice(6))) {
    const child = node("child-" + service);
    assert.deepEqual(child.tool_parameters, {
      request: { type: "variable", value: ["bind", "request"] },
      references: { type: "variable", value: ["exchange", "files"] },
    });
    assert.deepEqual(
      [to("child-" + service), to("child-" + service, "fail-branch")],
      [["store-child"], ["specialist-failed"]],
    );
  }
  for (const store of ["store-child", "store-wait"])
    assert.deepEqual(items(store), [
      ["decision", "constant", ""],
      ["reason", "constant", ""],
      ["carry", "variable", ["exchange", "carry"]],
    ]);
  // Wait: the form text stays the guard's "Booklet retry wait" line, from the exchange.
  assert.equal(
    node("retry-wait").form_content,
    "{{#exchange.waitForm#}}\n{{#$output.response#}}",
  );
  assert.deepEqual(
    [
      to("retry-wait", "continue"),
      to("retry-wait", "__timeout"),
      to("human", "__timeout"),
    ],
    [["store-wait"], ["uncertain"], ["uncertain"]],
  );
  // Pause and finish end the loop with the exchange's outcome; failures with revision 29's.
  assert.deepEqual(items("stop"), [
    ["done", "constant", true],
    ["view", "variable", ["exchange", "view"]],
    ["result", "variable", ["exchange", "result"]],
  ]);
  for (const [id, old] of [
    ["uncertain", "uncertain"],
    ["specialist-failed", "specialist-failed"],
  ]) {
    const expected = run("manager", old, {});
    const finished = run("manager", "finish", {
      result: expected.result,
      done: true,
    });
    assert.deepEqual(
      items(id).map(([key, type]: any) => [key, type]),
      [
        ["done", "constant"],
        ["view", "constant"],
        ["result", "constant"],
      ],
    );
    // The constants are what revision 29's finish returned for these stops.
    assert.deepEqual(
      [
        node(id).items[0].value,
        JSON.parse(node(id).items[1].value),
        JSON.parse(node(id).items[2].value),
      ],
      [true, JSON.parse(finished.result), JSON.parse(finished.booklet_result)],
    );
    assert.equal(parseResult(finished).outcome, "partial");
  }
  for (const end of [
    "stop",
    "uncertain",
    "specialist-failed",
    "store",
    "store-strong",
    "store-child",
    "store-wait",
  ])
    assert.deepEqual(to(end), []);
  // The private Run context enters only the exchange's runContext.
  const inspected = inspectDifyWorkflow(
    {
      nodes: ["start", "exchange", "end"].map((id) =>
        graph.nodes.find((n: any) => n.id === id),
      ),
    },
    "raw-v1",
  );
  assert.equal(inspected.contextInput, true);
  assert.deepEqual(inspected.privateTools, ["booklet_exchange_v2"]);
});

test("package 0.6.0's prompt: one template per action, the fixed tables, the context's shape, and the app's action list", () => {
  const nodes = apps.manager.workflow.graph.nodes;
  const prompt = nodes.find((n: any) => n.id === "decide").data
    .prompt_template[0].text as string;
  // The two decide nodes read one prompt.
  assert.equal(
    nodes.find((n: any) => n.id === "decide-strong").data.prompt_template[0]
      .text,
    prompt,
  );
  const exchange = readFileSync(
    "src/lib/server/booklets/exchange-v2.ts",
    "utf8",
  );
  const actions = JSON.parse(
    "[" +
      exchange
        .match(/export const exchangeActions = \[([^\]]*)\]/)![1]
        .replace(/,\s*$/, "") +
      "]",
  );
  // The prompt, its action list and the app's accepted actions stay identical (commitment 1).
  assert.deepEqual(
    prompt.match(/^Allowed actions: (.*)$/m)![1].split(", "),
    actions,
  );
  // The app also reads names an older Manager may send and refuses each alone (K11); the
  // prompt never offers one.
  assert.ok(
    /export const legacyActions = \{\n {2}retain_original:/.test(exchange),
  );
  assert.ok(!actions.includes("retain_original"));
  assert.doesNotMatch(prompt, /retain_original/);
  // One template per action shape, each starting its own line.
  for (const action of actions)
    assert.match(prompt, new RegExp("^- " + action + ": ", "m"), action);
  for (const rule of [
    "Return actions_json, a JSON list of 1 to 8 action objects",
    "A service, request_human, wait or pause action ends the decision: put at most one of them, and only last.",
    'A service action carries "final": true or false.',
    "Pictures: choose image-executor prepare with final true, one item per picture (up to four) in drawing order",
    "never across a stage lock or creator checkpoint (references and pages never share one)",
    "then the next once it is accepted. checkpoint.undrawn lists only pictures whose Generate never ran or was refused: send them again.",
    "A turn holds either exactly one styles or approval part, or 1 to 4 question parts.",
    "Ask at most 4 together, and never together with an approval or a style choice",
    '{version:1,kind:"answers",items:[{partId,reply}]}',
    "A late reply (late:true) is text the creator sent on Continue",
    "humanInteraction.response is present, that interaction is answered",
    "Answers never rewrite the stored brief",
    // Citing by artifact ID, and the context's shape (P1a, P1b).
    "Cite an artifact by its ID",
    "The app uses the artifact's current revision.",
    "contents[artifactId] = {kind,bytes,excerpt}",
    "indexOmitted",
    "the index shows, in index order, each revision once",
    "contentsOmitted",
    "workOmitted, assessmentsOmitted and correctionsOmitted count",
    "standIn:true",
    "saved says a revision exists; accepted is",
    "Index only what index does not list",
    "checkpoint.refusals lists requests the app refused",
    "targetId names a subject (never an artifact)",
    "registration.targets are artifacts index lists, so index a missing one first",
    "sources are what it was made from",
    '"constraints":{"attempt":2}, then 3 (the app refuses an identical repeat); if attempt 3 is not a pass either, pause',
    // The fixed tables.
    "Operations (service: operation",
    "Artifact kinds by subject kind: book holds concept, outline, manuscript, roster, style, book-layout, book-manifest",
    'Page roles: "cover" or "story"',
    "Review operations by what is reviewed",
    '"kind":"book-manifest"}',
    // What to ask belongs to the package (D22), one general rule: no audience-specific one.
    "ask only what is still unsettled and would change the work",
    // The three default checkpoints, the finish option and typed text (package review K2, K3).
    "Creator checkpoints, in this order: (1) story",
    // Journey 5 (2026-12-20): fixed question ids, a "finish" never worded as stopping, and a
    // single style sample shown with a checkpoint question (the staging package gives one).
    'A checkpoint question has id "story", "style" or "characters"',
    'options {id:"continue",label:"Looks good, continue"} and {id:"finish",label:"Make the rest without asking me"}, in the book\'s language, never worded as finishing or stopping here',
    'or a single sample as {type:"image",target,alt} with a checkpoint question',
    "The reply answers the question in checkpoint.humanInteraction (part or questions): a checkpoint asked there is now answered.",
    "answered: the last 6 answers [{id,prompt,choices,labels,text}]",
    // What the app shows since #310, #261 and #305 (#271).
    "A cut or dropped excerpt is not missing content: cite the artifact and go on, never pause for it.",
    "Review and accept its story work before the first picture and all the book uses before complete; stage locks allow this for text.",
    "a row with needs_input made nothing",
    "the creator's earlier answers (the latest wins for what it was asked; alone it reopens no saved work)",
    'After "finish", or when the creator asked for no questions, skip the remaining checkpoints',
    'a "finish" in it stands for the rest of the book, and a checkpoint whose id is answered there is done while the work it shows is unchanged',
    "While humanInteraction.change is present, the app started the creator's change from their answer",
    "earliest first, instead of the smallest affected artifact",
    "Without it, typed text is an ordinary answer: use it for open work and revise nothing accepted",
    "Revise each artifact listing madeFromOlder (intent revise) before other work: context.reviseNext names the one to send now.",
    "A lock never stops revising madeFromOlder work.",
    "with no artifact listing madeFromOlder, every revision later work cited accepted",
    "a longer book takes several windows until manifestReview covers every page, original and comparison",
    "A failed Generate is retried by the creator's Continue, never by you",
    "A checkpoint is asked again only when the work it shows changed and nothing later was built on it",
    // Stage locks, one target per picture, no invented values, a lost picture (package review K2).
    "Stage locks (context.stageLocks): a style-sample picture locks the story",
    "Locked work is refused: continue with open work, and pause when none remains",
    "prepare one to four items, one picture each",
    "for a page, the layout and its subjects' references for its preparation",
    "Never write a value the context or a refusal did not show, except new IDs and text you compose",
    "Cite only the other sources",
    "it is history, though its finish choice and change, while present, stand",
    "A picture drawn but lost before it was stored (its work row carries recovery) is drawn again when you send the same prepare for its target again",
    "send no retryOf, and reconcile or retain nothing",
    "The app adds the attempt to the reviews it sends itself",
  ])
    assert.ok(prompt.includes(rule), rule);
  // The checkpoints keep their order: story, then style, then characters.
  assert.match(prompt, /\(1\) story:[^]*\(2\) style:[^]*\(3\) characters:/);
  // The story checkpoint shows the concept, whose title and premise the app fills.
  assert.match(prompt, /\(1\) story:[^]*synopsis part targeting the concept/);
  // Every context field a rule uses is named in the reading list, which comes first, and
  // the Manager's view carries it.
  const reading = prompt.slice(
    prompt.indexOf("READING THE CONTEXT"),
    prompt.indexOf("CITING"),
  );
  const view = readFileSync(
    "src/lib/server/booklets/manager-view-v2.ts",
    "utf8",
  );
  const workFacts = readFileSync(
    "src/lib/server/booklets/mcp-tools-v2.ts",
    "utf8",
  );
  // Each is a key the Manager is given: the view projects it, or the checkpoint, which reaches
  // the Manager whole (its journal cut to action and outcome), holds it where the app writes it.
  const guard = readFileSync("src/lib/server/booklets/guard-v2.ts", "utf8");
  const lifecycle = readFileSync(
    "src/lib/server/booklets/lifecycle-v2.ts",
    "utf8",
  );
  for (const [field, source, projected] of [
    ["stageLocks", view, /^\s+stageLocks: context\.stageLocks,/m],
    ["retryPolicy", view, /^\s+retryPolicy: context\.retryPolicy,/m],
    ["usage", view, /^\s+usage: context\.usage,/m],
    ["aiModes", view, /\{ aiModes: context\.aiModes \}/],
    ["unaccepted", view, /unaccepted: context\.unaccepted,/],
    ["unacceptedOmitted", view, /unacceptedOmitted: count\(/],
    ["excerptsCut", exchange, /excerptsCut: ids,/],
    ["contextHint", exchange, /contextHint:/],
    ["labels", exchange, /\{ labels: chosenLabels\(/],
    ["checkpoint", view, /^\s+checkpoint: checkpointView\(/m],
    ["humanInteraction", guard, /state\.humanInteraction = /],
    ["acted", exchange, /acted: true/],
    ["change", lifecycle, /^\s+change: \{$/m],
    ["answered", exchange, /state\.answered = recordAnswers\(/],
    ["retryAuthorized", workFacts, /^\s+retryAuthorized:/m],
    ["retryNotBefore", workFacts, /^\s+retryNotBefore:/m],
    ["dispatchReady", workFacts, /^\s+dispatchReady:/m],
    ["recovery", workFacts, /^\s+recovery:/m],
    [
      "failureReason",
      workFacts,
      /\.\.\.\(row\.failureReason \? \{ failureReason/,
    ],
  ] as const) {
    assert.match(
      reading,
      new RegExp("\\b" + field + "\\b"),
      field + " is named",
    );
    assert.match(source, projected, field + " is in what the Manager reads");
  }
  // Removed with the app's own recovery and fills: no output key to invent, no replay of a
  // lost picture by hand, no page list to copy, no field the Manager is never shown.
  assert.doesNotMatch(
    prompt,
    /outputKey|stopped after retain_original|input\.pages|leaseHeld|carries the attempt the app adds|Never replay unknown paid work: reconcile_work/,
  );
  // Every operation the app accepts is in the table.
  const work = readFileSync("src/lib/server/booklets/work-v2.ts", "utf8");
  for (const operation of [
    ...work
      .match(/export const bookletOperationsV2 = \{([\s\S]*?)\n\} as const/)![1]
      .matchAll(/^    (\w+):/gm),
  ].map((m) => m[1]))
    assert.ok(prompt.includes(operation), operation);
  // Gone with the separate turns and the fills: reads, hashes, fences, request_json and the old marker.
  assert.doesNotMatch(
    prompt,
    /read_document|begin_work|record_assessment \{|request_json|,fence\}|integration-handoff|executionLocator|contentHash|Not stated yet|context\.sources tuples|correctionRootId|save, then cite/,
  );
  // The app retains every picture itself (K11): retain_original is no Manager action.
  assert.doesNotMatch(prompt, /retain_original/);
  // Every decision pays for this text; 0.4.0's was 17368 characters. The tables and one template
  // per action shape make 0.5.0's larger, and this is its deliberate cap. The stage-lock rule (#64,
  // P7 journey 2: a style sample drawn after a reference picture was refused) added about 370;
  // the rules for P7 journeys 3-5's recurring refusals (index before save, one prepare item,
  // the callId's place in index, revising attempted work, accepting the manifest) about 210;
  // resending work that came back needs_input (P7 real journey 1) about 180; the three
  // default creator checkpoints and their "finish without questions" option (owner decision
  // 2026-12-19) about 830. The package review (K2, K3, 2026-12-20) then replaced the by-hand
  // picture recovery, the per-operation source clauses, the audience rule and the repeated
  // revalidation and windowing text with general rules, and held the cap. K11 (several pictures
  // in one prepare, page references added by the app) rewrote the picture rule in place and
  // dropped the unused retain_original template: 21,043 characters. Journey 5 (2026-12-20)
  // gave the checkpoint questions fixed ids and a single-sample style checkpoint, about 50 more:
  // 21,396 characters, and the cap moved to 21,400. The typed-change pauses (staging
  // 2026-12-21) added the plain pause reason, a needs_input resend without "revise" and the
  // change shown again before other work: 21,589 characters, and the cap moved to 21,600.
  // Run 23194c5f (staging 2026-12-21: the Manager paused, taking a stage lock to stop a
  // madeFromOlder revision) added the lock exception and context.reviseNext, about 90:
  // the cap moved to 21,700. #271 (2026-12-22) added the unaccepted list, cut excerpts and the
  // latest answer, and removed sentences other rules repeat: 21,700 characters, same cap.
  // Used-up corrections (#251, decision 3, 2026-12-27) ask the creator to keep or change the
  // item instead of pausing the book, about 1,350: the cap moved to 23,100.
  assert.match(
    prompt,
    /Used-up corrections are the creator's choice, not a pause/,
  );
  assert.match(prompt, /unsafe for a child never offer "keep"/);
  assert.match(
    prompt,
    /Never tell the creator that a refused or unconfirmed change was applied\./,
  );
  // A checkpoint is over once approved or passed (#271, 2026-12-30): beside the pause rule,
  // the claim sentence made the Manager ask the style question over pictures half drawn: 23,103
  // characters, and the cap moved to 23,150.
  assert.match(
    prompt,
    /also done, never to be asked, once the creator approved that work or any work it comes before is saved/,
  );
  assert.doesNotMatch(prompt, /exhausted corrections/);
  assert.ok(prompt.length <= 23150, prompt.length + " characters");
});

test("manifest.json's sha256 and bytes are those of each workflow file", () => {
  const manifest = JSON.parse(
    readFileSync(resolve(root, "manifest.json"), "utf8"),
  );
  // K11 changed the Manager's actions: the package is 0.6.0 (0.5.0 is frozen as a fixture).
  assert.equal(manifest.packageVersion, "0.6.0");
  for (const workflow of manifest.workflows) {
    const bytes = readFileSync(resolve(root, workflow.path));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      workflow.sha256,
      workflow.path,
    );
    assert.equal(bytes.length, workflow.bytes, workflow.path);
  }
});

function layoutPack(text: string, spans: any[], storyPages = 1, pages?: any[]) {
  const r = request("page-composer", "paginate");
  r.sources = [
    {
      artifactId: "manuscript",
      revisionId: "m1",
      contentHash: "h",
      content: {
        kind: "manuscript",
        units: [
          {
            id: "unit-1",
            texts: [{ id: "text-1", kind: "narration", text }],
          },
        ],
      },
    },
  ];
  r.constraints = {
    storyPages,
    includeCover: false,
    maxPanelsPerPage: 8,
    canvas: { width: 1024, height: 1536 },
    direction: "ltr",
  };
  const content = {
    pages: (pages ?? [{ id: "page-1", role: "story" }]).map((p, n) => ({
      ...p,
      panels:
        n === 0
          ? spans.map((s, k) => ({ id: "panel-" + k, lettering: [s] }))
          : [{ id: "panel-0", lettering: [] }],
    })),
    canvas: r.constraints.canvas,
    direction: "ltr",
  };
  const response = {
    items: [
      {
        itemId: "item-1",
        status: "succeeded",
        proposals: [{ kind: "book-layout", subjectId: "book", content }],
        limitations: [],
      },
    ],
  };
  return JSON.parse(
    run("page-composer", "pack", { request: JSON.stringify(r), response })
      .result,
  ).items[0];
}

test("C: a span names a paragraph by index, shown to the model by the validate node, and code derives its offsets", () => {
  const text =
    "\n\nA Heading\nDr. Smith left. He did not say why.\n\nLast one.";
  const item = layoutPack(text, [
    { textId: "text-1", paragraph: 0 },
    { textId: "text-1", paragraph: 1 },
    { textId: "text-1", paragraph: 2 },
  ]);
  assert.equal(item.status, "succeeded", JSON.stringify(item.limitations));
  const spans = item.proposals[0].content.pages[0].panels.map(
    (p: any) => p.lettering[0],
  );
  // Contiguous, covering the text, with the leading breaks in the first piece.
  assert.equal(spans.map((s: any) => s.text).join(""), text);
  assert.equal(spans[0].start, 0);
  assert.ok(spans[0].text.startsWith("\n\nA Heading"));
  const out = layoutPack(text, [{ textId: "text-1", paragraph: 9 }]);
  assert.equal(out.status, "failed");
  assert.match(
    out.limitations[0],
    /span\.paragraph must be a whole index from 0 to 2/,
  );
  const sentence = layoutPack(text, [{ textId: "text-1", sentence: 0 }]);
  assert.equal(sentence.status, "failed");
  assert.match(sentence.limitations[0], /sentence is not supported/);
  // The model sees each multi-paragraph text's numbered openings.
  const r = request("page-composer", "paginate");
  r.sources = [
    {
      artifactId: "manuscript",
      revisionId: "m1",
      contentHash: "h",
      content: {
        kind: "manuscript",
        units: [
          {
            id: "unit-1",
            texts: [
              { id: "text-1", kind: "narration", text },
              { id: "text-2", kind: "title", text: "Whole" },
            ],
          },
        ],
      },
    },
  ];
  r.constraints = {
    storyPages: 1,
    includeCover: false,
    maxPanelsPerPage: 8,
    canvas: { width: 1024, height: 1536 },
    direction: "ltr",
  };
  const seen = JSON.parse(
    run("page-composer", "validate", {
      request: JSON.stringify(r),
      references: [],
      execution_ready: "true",
    }).request,
  );
  assert.deepEqual(seen.items[0].input.paragraphs, {
    "text-1": ["A Heading", "Dr. Smith left. He did not say why.", "Last one."],
  });
});

test("C: CRLF, whitespace-only lines and Persian text make no phantom paragraphs; ids are guarded; each item lists its own texts", () => {
  const cases: [string, number][] = [
    ["a\r\n\r\nb", 2],
    ["a\n  \n\t\nb\n   ", 2],
    [
      "\u0633\u0644\u0627\u0645\n\n\u062c\u0647\u0627\u0646\u060c \u062e\u0648\u0628\u06cc\u061f",
      2,
    ],
  ];
  for (const [text, count] of cases) {
    const spans = Array.from({ length: count }, (_, k) => ({
      textId: "text-1",
      paragraph: k,
    }));
    const item = layoutPack(text, spans);
    assert.equal(item.status, "succeeded", JSON.stringify(item.limitations));
    const out = item.proposals[0].content.pages[0].panels.map(
      (p: any) => p.lettering[0],
    );
    assert.equal(out.map((x: any) => x.text).join(""), text);
    assert.equal(
      layoutPack(text, [...spans, { textId: "text-1", paragraph: count }])
        .status,
      "failed",
    );
  }
  const source = (texts: any[]) => [
    {
      artifactId: "manuscript",
      revisionId: "m1",
      contentHash: "h",
      content: { kind: "manuscript", units: [{ id: "u", texts }] },
    },
  ];
  const r = request("page-composer", "paginate");
  r.constraints = {
    storyPages: 1,
    includeCover: false,
    maxPanelsPerPage: 8,
    canvas: { width: 1024, height: 1536 },
    direction: "ltr",
  };
  const validate = (req: any) =>
    run("page-composer", "validate", {
      request: JSON.stringify(req),
      references: [],
      execution_ready: "true",
    });
  r.sources = source([
    { id: "t1", kind: "narration", text: "a\r\n\r\nb" },
    { id: "t2", kind: "narration", text: "c\n\nd" },
  ]);
  r.items[0].input = { textIds: ["t2"] };
  const seen = JSON.parse(validate(r).request);
  assert.deepEqual(seen.items[0].input.paragraphs, { t2: ["c", "d"] });
  r.sources = source([{ kind: "narration", text: "a" }]);
  assert.throws(() => validate(r), /needs a string id and text/);
});

test("D: a wrong page count fails the item naming both counts", () => {
  const two = [
    { id: "page-1", role: "story" },
    { id: "page-2", role: "story" },
  ];
  const item = layoutPack("A.", [{ textId: "text-1" }], 1, two);
  assert.equal(item.status, "failed");
  assert.match(
    item.limitations[0],
    /page count mismatch: the layout has 2 story pages but storyPages is 1/,
  );
});

test("E: the art director's style comes from exactly one style source", () => {
  const r = request("art-director", "sample_spec");
  const style = (n: number) => ({
    artifactId: "style-" + n,
    revisionId: "style-rev-" + n,
    contentHash: "h",
    content: { kind: "style", direction: "d" + n },
  });
  const pack = (sources: any[], spec: any) =>
    JSON.parse(
      run("art-director", "pack", {
        request: JSON.stringify({ ...r, sources }),
        response: {
          items: [
            {
              itemId: "item-1",
              status: "succeeded",
              proposals: [
                { kind: "image-spec", subjectId: "s", content: spec },
              ],
              limitations: [],
            },
          ],
        },
      }).result,
    ).items[0];
  const spec = { purpose: "p", requiredFeatures: [], style: "mine" };
  assert.deepEqual(
    pack([style(1)], spec).proposals[0].content.style,
    style(1).content,
  );
  const none = pack([], { ...spec, style: undefined });
  assert.equal(none.status, "failed");
  assert.match(none.limitations[0], /no style source/);
  assert.equal(pack([], spec).proposals[0].content.style, "mine");
  const many = pack([style(1), style(2)], spec);
  assert.equal(many.status, "failed");
  assert.match(many.limitations[0], /ambiguous style: sources hold 2/);
});
