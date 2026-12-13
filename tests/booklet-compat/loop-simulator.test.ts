/* eslint-disable @typescript-eslint/no-explicit-any -- Graph fixtures are untyped DSL JSON. */
import assert from "node:assert/strict";
import test from "node:test";
import { simulator, SelectorMissing, type Graph, type Handlers } from "./loop-simulator";

// The simulator's own rules, each after graphon 0.7.0 (see loop-simulator.ts).
const node = (id: string, data: any, parentId?: string) =>
  ({ id, ...(parentId ? { parentId } : {}), data: { ...data, ...(parentId ? { isInLoop: true, loop_id: parentId } : {}) } });
const edge = (source: string, target: string, sourceHandle = "source") => ({ source, target, sourceHandle });
const quiet: Handlers = {
  tool: async () => ({ structured: { value: "ok" } }),
  llm: async () => ({ answer: "x" }),
  human: async () => ({ action: "continue", inputs: { response: "r" } }),
};
const linear = (...middle: any[]): Graph => ({
  nodes: [node("start", { type: "start" }), ...middle, node("end", { type: "end", outputs: [] })],
  edges: [edge("start", middle[0].id), ...middle.slice(1).map((n, i) => edge(middle[i].id, n.id)), edge(middle.at(-1).id, "end")],
});

test("a selector follows object keys only and fails when it finds nothing; a template keeps its text", async () => {
  const seen: any[] = [];
  const handlers = { ...quiet, tool: async (n: any) => (seen.push(n.params), { structured: { next: "a" } }) };
  const tool = (id: string, params: any) => node(id, { type: "tool", tool_name: "t", tool_parameters: params });
  const ok = simulator(linear(tool("one", {}), tool("two", { a: { type: "mixed", value: "{{#one.next#}}/{{#ghost.value#}}" } })), {}, {});
  await ok.run(handlers);
  assert.deepEqual(seen.at(-1), { a: "a/ghost.value" });
  // `json` is a list: no key below it resolves.
  const list = simulator(linear(tool("one", {}), tool("two", { a: { type: "variable", value: ["one", "json", "next"] } })), {}, {});
  await assert.rejects(list.run(handlers), SelectorMissing);
  const missing = simulator(linear(tool("two", { a: { type: "variable", value: ["ghost", "value"] } })), {}, {});
  await assert.rejects(missing.run(handlers), SelectorMissing);
});

test("an LLM prompt's selectors are required, but its context slot is empty when nothing is there", async () => {
  const prompts: string[] = [];
  const handlers = { ...quiet, llm: async (n: any) => (prompts.push(n.messages[0].text), { a: 1 }) };
  const llm = (template: string, selector: string[]) => node("ask", { type: "llm", context: { enabled: true, variable_selector: selector },
    prompt_template: [{ role: "user", text: template }] });
  await simulator(linear(llm("[{{#context#}}]", ["human", "response"])), {}, {}).run(handlers);
  assert.deepEqual(prompts, ["[]"]);
  await assert.rejects(simulator(linear(llm("{{#human.response#}}", [])), {}, {}).run(handlers), SelectorMissing);
});

test("each iteration starts without the previous one's node outputs; only loop variables carry", async () => {
  const graph: Graph = {
    nodes: [
      node("start", { type: "start" }),
      node("loop", { type: "loop", start_node_id: "turn", loop_count: 3, logical_operator: "and", break_conditions: [],
        loop_variables: [{ label: "count", var_type: "string", value_type: "constant", value: "" }] }),
      node("turn", { type: "loop-start" }, "loop"),
      node("check", { type: "if-else", cases: [{ case_id: "first", logical_operator: "and",
        conditions: [{ variable_selector: ["loop", "count"], comparison_operator: "empty", value: "" }] }] }, "loop"),
      node("tool", { type: "tool", tool_name: "t", tool_parameters: {} }, "loop"),
      node("store", { type: "assigner", items: [{ variable_selector: ["loop", "count"], input_type: "constant", operation: "over-write", value: "x" }] }, "loop"),
      node("late", { type: "assigner", items: [{ variable_selector: ["loop", "count"], input_type: "variable", operation: "over-write", value: ["tool", "value"] }] }, "loop"),
      node("end", { type: "end", outputs: [] }),
    ],
    edges: [edge("start", "loop"), edge("loop", "end"), edge("turn", "check"), edge("check", "tool", "first"), edge("tool", "store"),
      edge("check", "late", "false")],
  };
  // The second iteration reads the first one's tool output, which is gone.
  await assert.rejects(simulator(graph, {}, {}).run(quiet), SelectorMissing);
});

test("a fail-branch edge takes a failed node's path; without one the Run fails; 500 executions stop it", async () => {
  const failing = { ...quiet, tool: async () => { throw new Error("tool failed"); } };
  const graph = (strategy?: string): Graph => ({
    nodes: [node("start", { type: "start" }), node("tool", { type: "tool", tool_name: "t", tool_parameters: {}, ...(strategy ? { error_strategy: strategy } : {}) }),
      node("end", { type: "end", outputs: [] }), node("other", { type: "end", outputs: [] })],
    edges: [edge("start", "tool"), edge("tool", "end"), edge("tool", "other", "fail-branch")],
  });
  const branched = simulator(graph("fail-branch"), {}, {});
  await branched.run(failing);
  assert.deepEqual(branched.trace.map((t) => t.node + ":" + t.handle), ["start:source", "tool:fail-branch", "other:source"]);
  await assert.rejects(simulator(graph(), {}, {}).run(failing), /tool failed/);
  const spin: Graph = {
    nodes: [node("start", { type: "start" }), node("loop", { type: "loop", start_node_id: "turn", loop_count: 300, loop_variables: [], break_conditions: [] }),
      node("turn", { type: "loop-start" }, "loop"), node("tool", { type: "tool", tool_name: "t", tool_parameters: {} }, "loop"), node("end", { type: "end", outputs: [] })],
    edges: [edge("start", "loop"), edge("loop", "end"), edge("turn", "tool")],
  };
  await assert.rejects(simulator(spin, {}, {}).run(quiet), /500 node executions/);
});

test("package 0.4.0: a stub exchange walks every edge of the loop, and each iteration's length stays inside loop_count", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const graph = parse(readFileSync("docs/features/booklet-generation/workflow-package/manager/workflow.yaml", "utf8")).workflow.graph;
  const services = ["story-planner", "manuscript", "art-director", "page-composer", "image-executor", "quality-reviewer"];
  // One scripted Run per path; each ends the loop through one terminal node.
  const reply = (next: string, extra: object = {}) => ({ next, model: "fast", version: 1, fence: 1, outcomes: [], refusal: null,
    context: "{}", request: '{"callId":"c"}', form: "Question?", waitForm: "Booklet retry wait x", reason: "", code: "",
    carry: '{"fence":1}', result: '{"status":"partial","reason":"r","code":"paused","message":"r"}', ...extra });
  const runs: { replies: any[]; human?: ("continue" | "timeout")[]; fail?: string[]; outcome?: string }[] = [
    // A finish and a pause share the route's stop edge; the Run's outcome tells them apart.
    { replies: [reply("decide"), reply("finish", { result: '{"status":"complete","lastAction":"complete","checkpointVersion":2}' })],
      outcome: "success" },
    { replies: [reply("decide-strong", { model: "strong" }), reply("pause")], outcome: "partial" },
    { replies: [...services.map((s) => reply("child:" + s)), reply("pause")] },
    { replies: [reply("ask"), reply("ask", { model: "strong" }), reply("pause")], human: ["continue", "continue"] },
    { replies: [reply("ask")], human: ["timeout"] },
    { replies: [reply("wait"), reply("pause")], human: ["continue"] },
    { replies: [reply("wait")], human: ["timeout"] },
    ...services.map((service) => ({ replies: [reply("child:" + service)], fail: ["child-" + service] })),
    { replies: [reply("decide")], fail: ["decide"] },
    { replies: [reply("decide-strong")], fail: ["decide-strong"] },
    { replies: [reply("something-new")] },
  ];
  const walked = new Set<string>();
  for (const script of runs) {
    const sim = simulator(graph, { execution_ready: "true" }, { context: "x".repeat(43) });
    const sent: any[] = [];
    const out = await sim.run({
      async tool(n) {
        if (script.fail?.includes(n.id)) throw new Error("failed");
        if (n.toolName !== "booklet_exchange_v2") return { structured: {} };
        sent.push(n.params);
        return { structured: script.replies.shift() };
      },
      async llm(n) {
        if (script.fail?.includes(n.id)) throw new Error("failed");
        return { actions_json: '[{"action":"pause"}]', reason: "Stop." };
      },
      async human() {
        const next = script.human!.shift()!;
        return next === "timeout" ? "timeout" : { action: "continue", inputs: { response: '{"version":1,"kind":"answer","choices":[],"text":"Yes"}' } };
      },
    });
    const outcome = JSON.parse(out.result as string).outcome;
    assert.ok(["success", "partial", "failed"].includes(outcome));
    if (script.outcome) assert.equal(outcome, script.outcome);
    // The first exchange sends the loop's initial carry and no decision (commitment 9).
    assert.deepEqual([sent[0].request, sent[0].decision, sent[0].executionReady], ["{}", "", "true"]);
    let last: string | undefined;
    for (const t of sim.trace) {
      if (last) walked.add(last + ">" + t.node);
      last = t.node + "@" + t.handle;
    }
  }
  // Every edge inside the loop was taken by some run.
  const inLoop = new Set(graph.nodes.filter((n: any) => n.data.isInLoop).map((n: any) => n.id));
  // Keyed by the edge's handle too: one target reached by two cases needs both.
  const missing = graph.edges.filter((e: any) => inLoop.has(e.source) && !walked.has(e.source + "@" + e.sourceHandle + ">" + e.target))
    .map((e: any) => e.source + ">" + e.target + "@" + e.sourceHandle);
  assert.deepEqual(missing, []);
});
