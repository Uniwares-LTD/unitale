/* eslint-disable @typescript-eslint/no-explicit-any -- Graph fixtures are untyped DSL JSON. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  simulator,
  SelectorMissing,
  type Graph,
  type Handlers,
} from "./loop-simulator";

// The simulator's own rules, each after graphon 0.7.0 (see loop-simulator.ts).
const node = (id: string, data: any, parentId?: string) => ({
  id,
  ...(parentId ? { parentId } : {}),
  data: { ...data, ...(parentId ? { isInLoop: true, loop_id: parentId } : {}) },
});
const edge = (source: string, target: string, sourceHandle = "source") => ({
  source,
  target,
  sourceHandle,
});
const quiet: Handlers = {
  tool: async () => ({ structured: { value: "ok" } }),
  llm: async () => ({ answer: "x" }),
  human: async () => ({ action: "continue", inputs: { response: "r" } }),
};
const linear = (...middle: any[]): Graph => ({
  nodes: [
    node("start", { type: "start" }),
    ...middle,
    node("end", { type: "end", outputs: [] }),
  ],
  edges: [
    edge("start", middle[0].id),
    ...middle.slice(1).map((n, i) => edge(middle[i].id, n.id)),
    edge(middle.at(-1).id, "end"),
  ],
});

test("a selector follows object keys only and fails when it finds nothing; a template keeps its text", async () => {
  const seen: any[] = [];
  const handlers = {
    ...quiet,
    tool: async (n: any) => (
      seen.push(n.params),
      { structured: { next: "a" } }
    ),
  };
  const tool = (id: string, params: any) =>
    node(id, { type: "tool", tool_name: "t", tool_parameters: params });
  const ok = simulator(
    linear(
      tool("one", {}),
      tool("two", {
        a: { type: "mixed", value: "{{#one.next#}}/{{#ghost.value#}}" },
      }),
    ),
    {},
    {},
  );
  await ok.run(handlers);
  assert.deepEqual(seen.at(-1), { a: "a/ghost.value" });
  // `json` is a list: no key below it resolves.
  const list = simulator(
    linear(
      tool("one", {}),
      tool("two", { a: { type: "variable", value: ["one", "json", "next"] } }),
    ),
    {},
    {},
  );
  await assert.rejects(list.run(handlers), SelectorMissing);
  const missing = simulator(
    linear(tool("two", { a: { type: "variable", value: ["ghost", "value"] } })),
    {},
    {},
  );
  await assert.rejects(missing.run(handlers), SelectorMissing);
});

test("an LLM prompt's selectors are required, but its context slot is empty when nothing is there", async () => {
  const prompts: string[] = [];
  const handlers = {
    ...quiet,
    llm: async (n: any) => (prompts.push(n.messages[0].text), { a: 1 }),
  };
  const llm = (template: string, selector: string[]) =>
    node("ask", {
      type: "llm",
      context: { enabled: true, variable_selector: selector },
      prompt_template: [{ role: "user", text: template }],
    });
  await simulator(
    linear(llm("[{{#context#}}]", ["human", "response"])),
    {},
    {},
  ).run(handlers);
  assert.deepEqual(prompts, ["[]"]);
  await assert.rejects(
    simulator(linear(llm("{{#human.response#}}", [])), {}, {}).run(handlers),
    SelectorMissing,
  );
});

test("each iteration starts without the previous one's node outputs; only loop variables carry", async () => {
  const graph: Graph = {
    nodes: [
      node("start", { type: "start" }),
      node("loop", {
        type: "loop",
        start_node_id: "turn",
        loop_count: 3,
        logical_operator: "and",
        break_conditions: [],
        loop_variables: [
          {
            label: "count",
            var_type: "string",
            value_type: "constant",
            value: "",
          },
        ],
      }),
      node("turn", { type: "loop-start" }, "loop"),
      node(
        "check",
        {
          type: "if-else",
          cases: [
            {
              case_id: "first",
              logical_operator: "and",
              conditions: [
                {
                  variable_selector: ["loop", "count"],
                  comparison_operator: "empty",
                  value: "",
                },
              ],
            },
          ],
        },
        "loop",
      ),
      node(
        "tool",
        { type: "tool", tool_name: "t", tool_parameters: {} },
        "loop",
      ),
      node(
        "store",
        {
          type: "assigner",
          items: [
            {
              variable_selector: ["loop", "count"],
              input_type: "constant",
              operation: "over-write",
              value: "x",
            },
          ],
        },
        "loop",
      ),
      node(
        "late",
        {
          type: "assigner",
          items: [
            {
              variable_selector: ["loop", "count"],
              input_type: "variable",
              operation: "over-write",
              value: ["tool", "value"],
            },
          ],
        },
        "loop",
      ),
      node("end", { type: "end", outputs: [] }),
    ],
    edges: [
      edge("start", "loop"),
      edge("loop", "end"),
      edge("turn", "check"),
      edge("check", "tool", "first"),
      edge("tool", "store"),
      edge("check", "late", "false"),
    ],
  };
  // The second iteration reads the first one's tool output, which is gone.
  await assert.rejects(simulator(graph, {}, {}).run(quiet), SelectorMissing);
});

test("a fail-branch edge takes a failed node's path; without one the Run fails; 500 executions stop it", async () => {
  const failing = {
    ...quiet,
    tool: async () => {
      throw new Error("tool failed");
    },
  };
  const graph = (strategy?: string): Graph => ({
    nodes: [
      node("start", { type: "start" }),
      node("tool", {
        type: "tool",
        tool_name: "t",
        tool_parameters: {},
        ...(strategy ? { error_strategy: strategy } : {}),
      }),
      node("end", { type: "end", outputs: [] }),
      node("other", { type: "end", outputs: [] }),
    ],
    edges: [
      edge("start", "tool"),
      edge("tool", "end"),
      edge("tool", "other", "fail-branch"),
    ],
  });
  const branched = simulator(graph("fail-branch"), {}, {});
  await branched.run(failing);
  assert.deepEqual(
    branched.trace.map((t) => t.node + ":" + t.handle),
    ["start:source", "tool:fail-branch", "other:source"],
  );
  await assert.rejects(simulator(graph(), {}, {}).run(failing), /tool failed/);
  const spin: Graph = {
    nodes: [
      node("start", { type: "start" }),
      node("loop", {
        type: "loop",
        start_node_id: "turn",
        loop_count: 300,
        loop_variables: [],
        break_conditions: [],
      }),
      node("turn", { type: "loop-start" }, "loop"),
      node(
        "tool",
        { type: "tool", tool_name: "t", tool_parameters: {} },
        "loop",
      ),
      node("end", { type: "end", outputs: [] }),
    ],
    edges: [edge("start", "loop"), edge("loop", "end"), edge("turn", "tool")],
  };
  await assert.rejects(
    simulator(spin, {}, {}).run(quiet),
    /500 node executions/,
  );
});

test("package 0.6.0 (the loop of 0.5.0): a stub exchange walks every edge of the loop, and each iteration's length stays inside loop_count", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const graph = parse(
    readFileSync(
      "docs/features/booklet-generation/workflow-package/manager/workflow.yaml",
      "utf8",
    ),
  ).workflow.graph;
  const services = [
    "story-planner",
    "manuscript",
    "art-director",
    "page-composer",
    "image-executor",
    "quality-reviewer",
  ];
  // One scripted Run per path; each ends the loop through one terminal node.
  // A terminal reply carries the creator's outcome (view) and the booklet result (result); a non-terminal one an empty view (P1b).
  const view = (outcome: string, text: string) =>
    JSON.stringify({
      version: 1,
      outcome,
      text,
      cards: [],
      images: [],
      checkpoint: null,
      failure: null,
    });
  const budget = {
    view: "",
    result:
      '{"status":"partial","reason":"action_bound_reached","code":"step_budget"}',
  };
  const reply = (next: string, extra: object = {}) => ({
    next,
    model: "fast",
    version: 1,
    fence: 1,
    outcomes: [],
    refusal: null,
    context: "{}",
    request: '{"callId":"c"}',
    form: "Question?",
    waitForm: "Booklet retry wait x",
    reason: "",
    code: "",
    carry: '{"fence":1}',
    ...budget,
    ...(next === "pause"
      ? {
          view: view("partial", "Booklet paused."),
          result: '{"status":"partial","code":"paused"}',
        }
      : {}),
    ...extra,
  });
  const lost = "Tool execution timeout. Request ID: r";
  const runs: {
    replies: any[];
    resends?: number;
    human?: ("continue" | "timeout")[];
    fail?: string[];
    outcome?: string;
    booklet?: string;
    code?: string;
  }[] = [
    // A finish and a pause share the route's stop edge; the Run's outcome tells them apart.
    {
      replies: [
        reply("decide"),
        reply("finish", {
          view: view("success", "Booklet completed."),
          result: '{"status":"complete"}',
        }),
      ],
      outcome: "success",
      booklet: "complete",
    },
    {
      replies: [
        reply("decide-strong", { model: "strong" }),
        reply("pause", {
          view: view("partial", "Booklet paused: why."),
          result: '{"status":"partial","code":"paused"}',
        }),
      ],
      outcome: "partial",
      booklet: "partial",
    },
    { replies: [...services.map((s) => reply("child:" + s)), reply("pause")] },
    {
      replies: [
        reply("ask"),
        reply("ask", { model: "strong" }),
        reply("pause"),
      ],
      human: ["continue", "continue"],
    },
    // A step that stops without a terminal reply ends with its own wording, never step_budget's.
    {
      replies: [reply("ask")],
      human: ["timeout"],
      outcome: "partial",
      booklet: "unknown",
      code: "uncertain",
    },
    { replies: [reply("wait"), reply("pause")], human: ["continue"] },
    {
      replies: [reply("wait")],
      human: ["timeout"],
      outcome: "partial",
      booklet: "unknown",
      code: "uncertain",
    },
    ...services.map((service) => ({
      replies: [reply("child:" + service)],
      fail: ["child-" + service],
      outcome: "partial",
      booklet: "unknown",
      code: "child_failed",
    })),
    {
      replies: [reply("decide")],
      fail: ["decide"],
      outcome: "partial",
      booklet: "unknown",
      code: "uncertain",
    },
    {
      replies: [reply("decide-strong")],
      fail: ["decide-strong"],
      outcome: "partial",
      booklet: "unknown",
      code: "uncertain",
    },
    // An answer lost to the tool time limit: the same step is sent again, ten times at most.
    {
      replies: [reply("decide"), lost, lost, reply("pause")],
      resends: 2,
    },
    {
      replies: Array(11).fill(lost),
      resends: 10,
      outcome: "partial",
      booklet: "unknown",
      code: "uncertain",
    },
    {
      replies: [reply("something-new")],
      outcome: "partial",
      booklet: "unknown",
      code: "uncertain",
    },
  ];
  const walked = new Set<string>();
  for (const script of runs) {
    const sim = simulator(
      graph,
      { execution_ready: "true" },
      { context: "x".repeat(43) },
    );
    const sent: any[] = [];
    const out = await sim.run({
      async tool(n) {
        if (script.fail?.includes(n.id)) throw new Error("failed");
        if (n.toolName !== "booklet_exchange_v2") return { structured: {} };
        sent.push(n.params);
        const next = script.replies.shift();
        return typeof next === "string" ? { text: next } : { structured: next };
      },
      async llm(n) {
        if (script.fail?.includes(n.id)) throw new Error("failed");
        return { actions_json: '[{"action":"pause"}]', reason: "Stop." };
      },
      async human() {
        const next = script.human!.shift()!;
        return next === "timeout"
          ? "timeout"
          : {
              action: "continue",
              inputs: {
                response:
                  '{"version":1,"kind":"answer","choices":[],"text":"Yes"}',
              },
            };
      },
    });
    const outcome = JSON.parse(out.result as string).outcome;
    assert.ok(["success", "partial", "failed"].includes(outcome));
    if (script.outcome) assert.equal(outcome, script.outcome);
    // The Run's booklet result is the last reply's, or the stop's own.
    const booklet = JSON.parse(out.booklet_result as string);
    if (script.booklet) assert.equal(booklet.status, script.booklet);
    if (script.code) assert.equal(booklet.code, script.code);
    // The first exchange sends the loop's initial carry and no decision (commitment 9).
    assert.deepEqual(
      [sent[0].request, sent[0].decision, sent[0].executionReady],
      ["{}", "", "true"],
    );
    if (script.resends) {
      const steps = sent.slice(-script.resends - 1);
      for (const step of steps) assert.deepEqual(step, steps[0]);
      assert.equal(
        sim.trace.filter((t) => t.node === "resend").length,
        script.resends,
      );
    }
    let last: string | undefined;
    for (const t of sim.trace) {
      if (last) walked.add(last + ">" + t.node);
      last = t.node + "@" + t.handle;
    }
  }
  // Every edge inside the loop was taken by some run.
  const inLoop = new Set(
    graph.nodes.filter((n: any) => n.data.isInLoop).map((n: any) => n.id),
  );
  // Keyed by the edge's handle too: one target reached by two cases needs both.
  const missing = graph.edges
    .filter(
      (e: any) =>
        inLoop.has(e.source) &&
        !walked.has(e.source + "@" + e.sourceHandle + ">" + e.target),
    )
    .map((e: any) => e.source + ">" + e.target + "@" + e.sourceHandle);
  assert.deepEqual(missing, []);
});

test("parallel branches: taken edges fan out, a join waits for both, and skipped branches skip what only they reach", async () => {
  const tool = (id: string) =>
    node(id, { type: "tool", tool_name: id, tool_parameters: {} });
  const graph: Graph = {
    nodes: [
      node("start", { type: "start" }),
      node("route", {
        type: "if-else",
        cases: [
          {
            case_id: "two",
            logical_operator: "and",
            conditions: [
              {
                variable_selector: ["start", "checks"],
                comparison_operator: "is",
                value: "2",
              },
            ],
          },
        ],
      }),
      tool("left"),
      tool("right"),
      tool("join"),
      tool("single"),
      node("result", {
        type: "variable-aggregator",
        output_type: "string",
        variables: [
          ["single", "value"],
          ["join", "value"],
        ],
      }),
      node("end", {
        type: "end",
        outputs: [{ variable: "result", value_selector: ["result", "output"] }],
      }),
    ],
    edges: [
      edge("start", "route"),
      edge("route", "left", "two"),
      edge("route", "right", "two"),
      edge("route", "single", "false"),
      edge("left", "join"),
      edge("right", "join"),
      edge("join", "result"),
      edge("single", "result"),
      edge("result", "end"),
    ],
  };
  const order: string[] = [];
  const handlers = {
    ...quiet,
    tool: async (n: any) => {
      order.push(n.id);
      // The left branch is slower: the join still waits for it.
      if (n.id === "left")
        await new Promise((resolve) => setTimeout(resolve, 20));
      return { structured: { value: n.id } };
    },
  };
  const two = simulator(graph, {}, { checks: "2" });
  assert.deepEqual(await two.run(handlers), { result: "join" });
  assert.deepEqual(order, ["left", "right", "join"]);
  // Both branches started before either ended.
  assert.deepEqual(
    two.trace.map((t) => t.node),
    ["start", "route", "right", "left", "join", "result", "end"],
  );
  order.length = 0;
  const one = simulator(graph, {}, { checks: "1" });
  assert.deepEqual(await one.run(handlers), { result: "single" });
  assert.deepEqual(order, ["single"]);
  assert.deepEqual(
    one.trace.map((t) => t.node),
    ["start", "route", "single", "result", "end"],
  );
});

test("a variable-aggregator outputs the first of its variables that exists, not a merge of two live branches", async () => {
  const tool = (id: string) =>
    node(id, { type: "tool", tool_name: id, tool_parameters: {} });
  const graph: Graph = {
    nodes: [
      node("start", { type: "start" }),
      tool("a"),
      tool("b"),
      node("pick", {
        type: "variable-aggregator",
        output_type: "string",
        variables: [
          ["ghost", "value"],
          ["b", "value"],
          ["a", "value"],
        ],
      }),
      node("end", {
        type: "end",
        outputs: [{ variable: "picked", value_selector: ["pick", "output"] }],
      }),
    ],
    edges: [
      edge("start", "a"),
      edge("start", "b"),
      edge("a", "pick"),
      edge("b", "pick"),
      edge("pick", "end"),
    ],
  };
  const sim = simulator(graph, {}, {});
  assert.deepEqual(
    await sim.run({
      ...quiet,
      tool: async (n: any) => ({ structured: { value: n.id } }),
    }),
    { picked: "b" },
  );
  assert.equal(sim.trace.filter((t) => t.node === "pick").length, 1);
});

test("the Quality Reviewer's graph: one check runs today's path; two run the picture and request checks in parallel and join them", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const graph = parse(
    readFileSync(
      "docs/features/booklet-generation/workflow-package/quality-reviewer/workflow.yaml",
      "utf8",
    ),
  ).workflow.graph;
  const hash = (c: string) => c.repeat(64);
  const scope = {
    targetIds: ["picture"],
    targetHash: hash("a"),
    referencePositions: [0],
    continuityPairs: [],
  };
  const prepared = {
    callId: "prepare",
    imageKind: "style-sample",
    prompt: "Draw it.",
    settings: {},
    sources: [],
    references: [],
    requestHash: hash("b"),
  };
  const request = (checks: 1 | 2 | undefined) =>
    JSON.stringify({
      contractVersion: 2,
      invocationId: "review-invocation",
      callId: "review",
      service: "quality-reviewer",
      operation: "image",
      intent: "create",
      items: [
        { itemId: "review", input: scope },
        ...(checks === 2
          ? [{ itemId: "request", input: { ...scope, prepared } }]
          : []),
      ],
      sources: [
        {
          artifactId: "picture",
          revisionId: "revision",
          contentHash: hash("a"),
          content: {
            kind: "reference",
            asset: { assetId: "asset", sha256: hash("c") },
          },
        },
      ],
      references: [
        {
          assetId: "asset",
          sha256: hash("c"),
          bytes: 10,
          nativeFileId: "file-1",
        },
      ],
      constraints: checks === undefined ? {} : { checks },
    });
  const verdict = (item: any, disposition: string) => ({
    itemId: item.itemId,
    status: "succeeded",
    limitations: [],
    proposals: [
      {
        kind: "assessment",
        subjectId: "picture",
        content: JSON.stringify({
          coverage: {
            targetIds: item.input.targetIds,
            referencePositions: item.input.referencePositions,
          },
          disposition,
          limitations: [],
          findings:
            disposition === "repair"
              ? [
                  {
                    id: "finding-1",
                    criterion: "text",
                    classification: "confirmed",
                    targetId: "picture",
                    expected: "No lettering",
                    observed: "The request asks for a signature",
                    correction: "Remove the signature.",
                  },
                ]
              : [],
        }),
      },
    ],
  });
  async function review(
    sent: string,
    dispositions: Record<string, string>,
    fail: string[] = [],
    reason = "model failed",
  ) {
    const asked: { node: string; items: string[]; system: string }[] = [];
    const sim = simulator(
      graph,
      { execution_ready: "true" },
      { request: sent, references: [{ id: "file-1" }] },
    );
    const out = await sim.run({
      ...quiet,
      async llm(n) {
        const r = JSON.parse(n.messages[1].text);
        asked.push({
          node: n.id,
          items: r.items.map((i: any) => i.itemId),
          system: n.messages[0].text,
        });
        if (fail.includes(n.id)) throw new Error(reason);
        return {
          items: r.items.map((i: any) => verdict(i, dispositions[i.itemId])),
        };
      },
    });
    return {
      result: JSON.parse(out.result as string),
      trace: sim.trace.map((t) => t.node),
      asked,
    };
  }
  // One check, with or without constraints.checks 1: the path and result of today's graph.
  for (const sent of [request(undefined), request(1)]) {
    const one = await review(sent, { review: "pass" });
    assert.deepEqual(one.trace, [
      "start",
      "validate",
      "route",
      "assess",
      "pack",
      "result",
      "end",
    ]);
    assert.deepEqual(
      one.asked.map((a) => a.items),
      [["review"]],
    );
    assert.equal(one.result.status, "succeeded");
  }
  const two = await review(request(2), { review: "pass", request: "repair" });
  assert.deepEqual(two.asked.map((a) => [a.node, a.items]).sort(), [
    ["assess-asked", ["request"]],
    ["assess-picture", ["review"]],
  ]);
  assert.ok(
    !two.trace.includes("assess") &&
      two.trace.filter((n) => n === "join").length === 1,
  );
  assert.deepEqual(two.trace.slice(-3), ["join", "result", "end"]);
  // One result, in the request's order; each assessment is an image assessment of the same
  // version, and only the request check's carries the prepared request's hash.
  assert.equal(two.result.callId, "review");
  assert.equal(two.result.status, "succeeded");
  assert.deepEqual(
    two.result.items.map((i: any) => [
      i.itemId,
      i.proposals[0].content.mode,
      i.proposals[0].content.disposition,
      i.proposals[0].content.targetHash,
      i.proposals[0].content.requestHash,
    ]),
    [
      ["review", "image", "pass", hash("a"), null],
      ["request", "image", "repair", hash("a"), hash("b")],
    ],
  );
  // Every check reads the same policy, with the blocking problems (D15).
  assert.equal(new Set(two.asked.map((a) => a.system)).size, 1);
  // A failed model in one branch makes the joined result unknown, as a failed single check does.
  const lost = await review(request(2), { review: "pass", request: "pass" }, [
    "assess-asked",
  ]);
  assert.ok(
    lost.trace.includes("unknown-asked") && lost.trace.includes("pack-picture"),
  );
  assert.equal(lost.result.status, "unknown");
  // A check the provider refused made nothing: it is failed, so the book is not held (#251).
  const noCredit =
    "[models] Bad Request Error, You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.";
  const refused = await review(request(1), {}, ["assess"], noCredit);
  assert.equal(refused.result.status, "failed");
  assert.deepEqual(refused.result.items[0].limitations, [
    "The AI provider refused this request and made nothing (no credit).",
  ]);
  const both = ["assess-asked", "assess-picture"];
  assert.equal(
    (await review(request(2), {}, both, noCredit)).result.status,
    "failed",
  );
  assert.equal(
    (await review(request(2), {}, both, "Request timed out.")).result.status,
    "unknown",
  );
  // A two-check request must be an image review of the picture, then of its exact request.
  const broken = JSON.parse(request(2));
  broken.items.reverse();
  await assert.rejects(review(JSON.stringify(broken), {}), /Two checks need/);
  await assert.rejects(
    review(
      JSON.stringify({ ...JSON.parse(request(1)), constraints: { checks: 3 } }),
      {},
    ),
    /checks must be 1 or 2/,
  );
});
