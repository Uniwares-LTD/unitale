/* eslint-disable @typescript-eslint/no-explicit-any -- Parsed Dify DSL and node outputs are untyped JSON, as Dify reads them. */
// A small interpreter for the node types the Manager's 0.4.0 loop uses, after Dify 1.17.1
// and graphon 0.7.0 (#64, checkpoint 4). It stays a model of Dify, not Dify itself: the
// first run of the real loop is stage 2's first Fake journey. The rules it holds, each
// cited from the source in the responsiveness plan and tested in loop-simulator.test.ts:
// - a selector follows object keys only, and one that finds nothing fails the node
//   (`variable_pool.py`);
// - a template renders a selector that finds nothing as its literal text
//   (`template_resolution.py`); an LLM prompt's selectors are required (`llm/node.py`),
//   except the context slot, which is empty when its selector finds nothing;
// - each loop iteration starts with every in-loop node's outputs removed
//   (`loop_container_handler.py`), so only loop variables cross iterations;
// - an MCP tool's structured content is a top-level variable per key, beside `text`,
//   `files` and `json` (`mcp_tool/tool.py`);
// - a node with error_strategy fail-branch takes its `fail-branch` edge when it fails;
//   otherwise a failure fails the Run;
// - Dify stops a Run past 500 node executions; the count restarts when a pause resumes;
// - (checkpoint 6) edges leaving a node's chosen handle are taken, its other edges are
//   skipped; a node runs once every incoming edge is resolved and at least one was taken,
//   and a node whose incoming edges were all skipped is skipped in turn, so its own edges
//   are skipped (`graph_engine` edge processing and skip propagation); several taken edges
//   from one node start parallel branches, run here side by side;
// - a variable-aggregator outputs the first of its variables that exists
//   (`variable_aggregator_node.py`), so it picks one branch and does not merge two.
import { runCode } from "./guard-compare";

export type Graph = { nodes: any[]; edges: any[] };
export type Handlers = {
  /** A tool node: structured content and optional files, or throw to fail it. */
  tool(node: {
    id: string;
    toolName: string;
    params: Record<string, unknown>;
  }): Promise<{
    structured?: Record<string, unknown>;
    text?: string;
    files?: unknown[];
  }>;
  /** An LLM node: its structured output, from the rendered prompt messages. */
  llm(node: {
    id: string;
    messages: { role: string; text: string }[];
  }): Promise<Record<string, unknown>>;
  /** A Human Input pause: the user action and the form's inputs, or a timeout. */
  human(node: {
    id: string;
    form: string;
  }): Promise<{ action: string; inputs: Record<string, string> } | "timeout">;
};
export type Trace = {
  node: string;
  type: string;
  handle?: string;
  iteration?: number;
}[];

export class SelectorMissing extends Error {}
const pattern =
  /\{\{#([a-zA-Z0-9_]{1,50}(?:\.[a-zA-Z_$][a-zA-Z0-9_]{0,29}){1,10})#\}\}/g;

export function simulator(
  graph: Graph,
  environment: Record<string, string>,
  inputs: Record<string, unknown>,
) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const pool = new Map<string, Record<string, unknown>>([
    ["env", environment],
    ["start", inputs],
    ["sys", {}],
  ]);
  const trace: Trace = [];
  let executions = 0;

  function select(selector: string[]): unknown {
    let value: any = pool.get(selector[0]);
    for (const key of selector.slice(1)) {
      // Object keys only: a list such as `json` has none.
      if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !(key in value)
      )
        throw new SelectorMissing(selector.join("."));
      value = value[key];
    }
    if (value === undefined) throw new SelectorMissing(selector.join("."));
    return value;
  }
  const text = (value: unknown) =>
    typeof value === "string" ? value : JSON.stringify(value);
  /** A tool parameter or form template: a missing selector stays as its text. */
  function template(source: string) {
    return source.replace(pattern, (whole, path: string) => {
      try {
        return text(select(path.split(".")));
      } catch (error) {
        if (error instanceof SelectorMissing) return path;
        throw error;
      }
    });
  }
  /** An LLM prompt: every selector must resolve; the context slot may be empty. */
  function prompt(source: string, context: string) {
    return source
      .replace("{{#context#}}", context)
      .replace(pattern, (_, path: string) => text(select(path.split("."))));
  }
  const outgoing = (id: string, handle: string) =>
    graph.edges
      .filter((e) => e.source === id && e.sourceHandle === handle)
      .map((e) => e.target as string);

  function condition(c: any) {
    const value = select(c.variable_selector);
    switch (c.comparison_operator) {
      case "is":
        return value === c.value;
      case "is not":
        return value !== c.value;
      case "start with":
        return String(value).startsWith(c.value);
      case "<":
        return (value as number) < Number(c.value);
      case "not empty":
        return (
          value !== "" &&
          value !== null &&
          !(Array.isArray(value) && !value.length)
        );
      case "empty":
        return (
          value === "" ||
          value === null ||
          (Array.isArray(value) && !value.length)
        );
      default:
        throw new Error("Unsupported comparison " + c.comparison_operator);
    }
  }
  function assignValue(loopVariable: any, item: any) {
    const value =
      item.input_type === "constant" ? item.value : select(item.value);
    const kind = loopVariable.var_type;
    // Over-write keeps the variable's type (assigner v2 helpers).
    if (
      (kind === "string" && typeof value !== "string") ||
      (kind === "boolean" && typeof value !== "boolean") ||
      (kind === "number" && typeof value !== "number") ||
      (kind === "object" && (typeof value !== "object" || Array.isArray(value)))
    )
      throw new Error(
        `Assigner ${item.variable_selector.join(".")}: a ${kind} cannot take ${JSON.stringify(value)}`,
      );
    return value;
  }

  /** Runs one node; returns the handle of the edge to follow. */
  async function step(id: string, iteration?: number): Promise<string> {
    const node = nodes.get(id);
    if (!node) throw new Error("Missing node " + id);
    const data = node.data;
    executions++;
    if (executions > 500)
      throw new Error("Dify's 500 node executions exceeded");
    const record = (handle: string) => {
      trace.push({
        node: id,
        type: data.type,
        handle,
        ...(iteration === undefined ? {} : { iteration }),
      });
      return handle;
    };
    const fail = (error: unknown) => {
      if (
        data.error_strategy === "fail-branch" &&
        outgoing(id, "fail-branch").length
      ) {
        // Dify gives the failed node these two outputs on its fail branch.
        pool.set(id, {
          error_type: error instanceof Error ? error.name : "Error",
          error_message: error instanceof Error ? error.message : String(error),
        });
        return record("fail-branch");
      }
      throw error;
    };
    switch (data.type) {
      case "start":
      case "loop-start":
        return record("source");
      case "end":
        pool.set(
          id,
          Object.fromEntries(
            data.outputs.map((o: any) => [
              o.variable,
              select(o.value_selector),
            ]),
          ),
        );
        return record("source");
      case "if-else": {
        const hit = data.cases.find((c: any) =>
          c.logical_operator === "or"
            ? c.conditions.some(condition)
            : c.conditions.every(condition),
        );
        return record(hit ? hit.case_id : "false");
      }
      case "assigner": {
        for (const item of data.items) {
          const [loopId, name] = item.variable_selector;
          const loop = nodes.get(loopId)!.data;
          const variable = loop.loop_variables.find(
            (v: any) => v.label === name,
          );
          if (variable?.var_type === "number" && item.operation === "+=") {
            (pool.get(loopId)![name] as number) += item.value;
            continue;
          }
          if (!variable || item.operation !== "over-write")
            throw new Error(
              "Unsupported assignment " + item.variable_selector.join("."),
            );
          pool.get(loopId)![name] = assignValue(variable, item);
        }
        return record("source");
      }
      case "tool": {
        let params: Record<string, unknown>;
        try {
          params = Object.fromEntries(
            Object.entries(data.tool_parameters).map(
              ([name, input]: [string, any]) => [
                name,
                input.type === "variable"
                  ? select(input.value)
                  : template(String(input.value)),
              ],
            ),
          );
          const result = await handlers.tool({
            id,
            toolName: data.tool_name,
            params,
          });
          pool.set(id, {
            ...(result.structured ?? {}),
            // Dify leaves the text empty beside structured content (staging, 1,632 answers).
            text: result.text ?? "",
            files: result.files ?? [],
            json: [result.structured ?? {}],
          });
        } catch (error) {
          return fail(error);
        }
        return record("source");
      }
      case "llm": {
        try {
          let context = "";
          if (data.context?.enabled && data.context.variable_selector?.length) {
            try {
              context = text(select(data.context.variable_selector));
            } catch (error) {
              if (!(error instanceof SelectorMissing)) throw error;
            }
          }
          const messages = data.prompt_template.map((m: any) => ({
            role: m.role,
            text: prompt(m.text, context),
          }));
          const structured = await handlers.llm({ id, messages });
          pool.set(id, {
            text: JSON.stringify(structured),
            structured_output: structured,
          });
        } catch (error) {
          return fail(error);
        }
        return record("source");
      }
      case "human-input": {
        const form = template(
          data.form_content.replace("{{#$output.response#}}", ""),
        ).replace(/\n$/, "");
        const answer = await handlers.human({ id, form });
        // A pause ends this run of Dify's limits; the resume starts them again.
        executions = 0;
        if (answer === "timeout") return record("__timeout");
        pool.set(id, { ...answer.inputs, __action_id: answer.action });
        return record(answer.action);
      }
      case "variable-aggregator": {
        let output: unknown;
        for (const selector of data.variables) {
          try {
            output = select(selector);
            break;
          } catch (error) {
            if (!(error instanceof SelectorMissing)) throw error;
          }
        }
        if (output === undefined)
          throw new Error("Aggregator " + id + " found none of its variables");
        pool.set(id, { output });
        return record("source");
      }
      case "code": {
        const args = Object.fromEntries(
          data.variables.map((v: any) => [
            v.variable,
            select(v.value_selector),
          ]),
        );
        let result: Record<string, unknown>;
        try {
          result = runCode(data.code, args, 30000);
        } catch (error) {
          return fail(error);
        }
        for (const output of Object.keys(data.outputs))
          if (!(output in result))
            throw new Error(`Code ${id} did not return ${output}`);
        pool.set(id, result);
        return record("source");
      }
      case "loop": {
        const variables: Record<string, unknown> = {};
        for (const v of data.loop_variables)
          variables[v.label] =
            v.value_type === "constant" ? v.value : select(v.value);
        pool.set(id, variables);
        const inLoop = graph.nodes
          .filter((n) => n.parentId === id)
          .map((n) => n.id as string);
        for (let index = 0; index < data.loop_count; index++) {
          // Only loop variables cross an iteration.
          for (const inner of inLoop) pool.delete(inner);
          await walk(data.start_node_id, index);
          const stop =
            (data.break_conditions ?? []).length &&
            (data.logical_operator === "or"
              ? data.break_conditions.some(condition)
              : data.break_conditions.every(condition));
          if (stop) break;
        }
        return record("source");
      }
      default:
        throw new Error(
          "The simulator does not run " + data.type + " nodes (" + id + ")",
        );
    }
  }

  /** Runs a scope (the top graph or one loop iteration) from its start node, edge by edge. */
  async function walk(id: string, iteration?: number) {
    const scope = nodes.get(id)?.parentId;
    const inScope = (nodeId: string) => nodes.get(nodeId)?.parentId === scope;
    const edges = graph.edges.filter(
      (e) => inScope(e.source) && inScope(e.target),
    );
    const state = new Map<object, "taken" | "skipped">();
    const done = new Set<string>([id]);
    let ready: string[] = [id];
    const resolve = (source: string, handle: string | null) => {
      for (const e of edges.filter((x) => x.source === source))
        state.set(
          e,
          handle !== null && e.sourceHandle === handle ? "taken" : "skipped",
        );
      for (const target of new Set(
        edges.filter((x) => x.source === source).map((x) => x.target as string),
      )) {
        if (done.has(target)) continue;
        const incoming = edges.filter((x) => x.target === target);
        if (!incoming.every((x) => state.has(x))) continue;
        done.add(target);
        if (incoming.some((x) => state.get(x) === "taken")) ready.push(target);
        else resolve(target, null);
      }
    };
    while (ready.length) {
      const batch = ready;
      ready = [];
      // Parallel branches run side by side; each node's edges resolve when it ends.
      await Promise.all(
        batch.map(async (current) =>
          resolve(current, await step(current, iteration)),
        ),
      );
    }
  }

  let handlers: Handlers;
  return {
    pool,
    trace,
    async run(with_: Handlers) {
      handlers = with_;
      const start = graph.nodes.find((n) => n.data.type === "start")!;
      await walk(start.id);
      const end = graph.nodes.find((n) => n.data.type === "end")!;
      return pool.get(end.id) as Record<string, unknown>;
    },
  };
}
