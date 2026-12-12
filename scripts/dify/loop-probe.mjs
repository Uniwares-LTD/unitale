// Staging Dify loop probe (#64, checkpoint 0 of
// docs/features/booklet-generation/responsiveness-plan.md). Builds a skeleton of the
// Manager 0.4.0 loop and measures it, with no model calls and no booklet data:
//
//   turn → exchange (MCP get_server_info_v1) → route (if-else on a top-level variable of
//   the tool result) → one branch (pass-through, child workflow tool, or Human Input) →
//   store (assigner)
//
// The child is a published workflow app, registered as a workflow tool, that waits in a
// code node for `wait` seconds and returns its `marker` input.
//
//   node scripts/dify/loop-probe.mjs --create          # create or update both probe apps
//   node scripts/dify/loop-probe.mjs --run <pass|child|ask> [N=20]
//   node scripts/dify/loop-probe.mjs --stop [N=3]      # stop the parent while the child waits
//   node scripts/dify/loop-probe.mjs --resync          # child gains an input; bring its tool in step
//
// Runs are draft runs through the console API, made by the management key's account.
// Times are measured as event receipt times on this machine, so they include Dify's
// streaming but not the network to the app.
import { api, canonical, events, resync } from "./dify.mjs";

const PARENT = "Unitale loop probe [staging]";
const CHILD = "Unitale loop probe child [staging]";
const TOOL = "unitale_loop_probe_child";
const MCP = "unitale_managed_staging";
const LOOPS = 2;

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (values) => {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return "n/a";
  const med =
    v.length % 2
      ? v[(v.length - 1) / 2]
      : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  return `median ${Math.round(med)} ms, max ${Math.round(v.at(-1))} ms (n=${v.length})`;
};

async function findApp(name) {
  const list = await api(
    `/apps?page=1&limit=100&name=${encodeURIComponent(name)}`,
  );
  return (list.data ?? []).find((a) => a.name === name) ?? null;
}
async function ensureApp(name, description) {
  const found = await findApp(name);
  if (found) return found.id;
  const created = await api("/apps", {
    method: "POST",
    body: {
      name,
      mode: "workflow",
      icon_type: "emoji",
      icon: "🔁",
      icon_background: "#E4FBCC",
      description,
    },
  });
  return created.id;
}
async function saveDraft(app, graph) {
  let hash;
  try {
    hash = (await api(`/apps/${app}/workflows/draft`)).hash;
  } catch {
    // A new app has no draft yet.
  }
  await api(`/apps/${app}/workflows/draft`, {
    method: "POST",
    body: { graph, features: {}, hash, conversation_variables: [] },
  });
}

const node = (id, x, y, data, extra = {}) => ({
  id,
  type: "custom",
  position: { x, y },
  positionAbsolute: { x, y },
  width: 244,
  height: 90,
  ...extra,
  data: { title: id, desc: "", selected: false, ...data },
});
const inLoop = (id, x, y, data, type = "custom") => ({
  ...node(id, x, y, { ...data, isInLoop: true, loop_id: "probe" }),
  type,
  parentId: "probe",
  extent: "parent",
});
const edge = (source, target, handle = "source", inside = false) => ({
  id: `${source}-${handle}-${target}`,
  type: "custom",
  source,
  target,
  sourceHandle: handle,
  targetHandle: "target",
  data: inside ? { isInLoop: true, loop_id: "probe" } : {},
});

function childGraph(extraInput) {
  const variables = [
    {
      variable: "marker",
      label: "marker",
      type: "text-input",
      required: true,
      max_length: 200,
    },
    { variable: "wait", label: "wait", type: "number", required: false },
  ];
  if (extraInput)
    variables.push({
      variable: "note",
      label: "note",
      type: "text-input",
      required: false,
      max_length: 50,
    });
  return {
    nodes: [
      node("start", 0, 0, { type: "start", variables }),
      node("hold", 300, 0, {
        type: "code",
        code_language: "python3",
        code: "import time\ndef main(marker: str, wait) -> dict:\n    time.sleep(min(float(wait or 0), 12))\n    return {'marker': marker}\n",
        variables: [
          { variable: "marker", value_selector: ["start", "marker"] },
          { variable: "wait", value_selector: ["start", "wait"] },
        ],
        outputs: { marker: { type: "string", children: null } },
      }),
      node("end", 600, 0, {
        type: "end",
        outputs: [{ variable: "marker", value_selector: ["hold", "marker"] }],
      }),
    ],
    edges: [edge("start", "hold"), edge("hold", "end")],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function parentGraph(toolId) {
  const assign = (id, x, y, items) =>
    inLoop(id, x, y, { type: "assigner", version: "2", items });
  const condition = (id, selector, operator, value, varType = "string") => ({
    id,
    variable_selector: selector,
    varType,
    comparison_operator: operator,
    value,
  });
  // Every case also requires the tool's top-level variable, so a route that cannot read
  // it fails the node or falls to `missed`.
  const toolVar = condition(
    "version",
    ["exchange", "catalogVersion"],
    "not empty",
    "",
  );
  const caseFor = (branch) => ({
    case_id: branch,
    logical_operator: "and",
    conditions: [
      toolVar,
      condition(`${branch}-branch`, ["start", "branch"], "is", branch),
    ],
  });
  return {
    nodes: [
      node("start", 0, 200, {
        type: "start",
        variables: [
          {
            variable: "branch",
            label: "branch",
            type: "text-input",
            required: true,
            max_length: 10,
          },
          {
            variable: "marker",
            label: "marker",
            type: "text-input",
            required: true,
            max_length: 200,
          },
          { variable: "wait", label: "wait", type: "number", required: false },
        ],
      }),
      {
        ...node("probe", 300, 200, {
          type: "loop",
          loop_count: LOOPS,
          start_node_id: "turn",
          logical_operator: "and",
          break_conditions: [],
          loop_variables: [
            {
              label: "last",
              var_type: "string",
              value_type: "constant",
              value: "",
            },
            {
              label: "missed",
              var_type: "boolean",
              value_type: "constant",
              value: false,
            },
          ],
        }),
        width: 1900,
        height: 700,
      },
      inLoop("turn", 60, 80, { type: "loop-start" }, "custom-loop-start"),
      inLoop("exchange", 300, 80, {
        type: "tool",
        provider_type: "mcp",
        provider_id: MCP,
        provider_name: MCP,
        tool_name: "get_server_info_v1",
        tool_label: "get_server_info_v1",
        tool_parameters: {},
        tool_configurations: {},
        tool_node_version: "2",
        retry_config: {
          retry_enabled: false,
          max_retries: 0,
          retry_interval: 0,
        },
      }),
      inLoop("route", 600, 80, {
        type: "if-else",
        cases: ["pass", "child", "ask"].map(caseFor),
      }),
      inLoop("child", 900, 200, {
        type: "tool",
        provider_type: "workflow",
        provider_id: toolId,
        provider_name: toolId,
        tool_name: TOOL,
        tool_label: TOOL,
        tool_parameters: {
          marker: { type: "variable", value: ["start", "marker"] },
          wait: { type: "variable", value: ["start", "wait"] },
        },
        tool_configurations: {},
        tool_node_version: "2",
        retry_config: {
          retry_enabled: false,
          max_retries: 0,
          retry_interval: 0,
        },
      }),
      inLoop("human", 900, 350, {
        type: "human-input",
        form_content: "Loop probe question.\n{{#$output.response#}}",
        inputs: [
          {
            type: "paragraph",
            output_variable_name: "response",
            default: { type: "constant", selector: [], value: "" },
          },
        ],
        user_actions: [
          { id: "continue", title: "Continue", button_style: "primary" },
        ],
        delivery_methods: [
          {
            id: "6f1d1c52-6c35-4a39-9d0e-6b7f6d2b9a11",
            type: "webapp",
            enabled: true,
            config: {},
          },
        ],
        timeout: 1,
        timeout_unit: "hour",
      }),
      assign("store", 1250, 80, [
        {
          variable_selector: ["probe", "last"],
          input_type: "variable",
          operation: "over-write",
          value: ["exchange", "catalogVersion"],
        },
      ]),
      assign("missed", 900, 500, [
        {
          variable_selector: ["probe", "missed"],
          input_type: "constant",
          operation: "over-write",
          value: true,
        },
      ]),
      node("end", 2400, 200, {
        type: "end",
        outputs: [
          { variable: "last", value_selector: ["probe", "last"] },
          { variable: "missed", value_selector: ["probe", "missed"] },
        ],
      }),
    ],
    edges: [
      edge("start", "probe"),
      edge("probe", "end"),
      edge("turn", "exchange", "source", true),
      edge("exchange", "route", "source", true),
      edge("route", "store", "pass", true),
      edge("route", "child", "child", true),
      edge("route", "human", "ask", true),
      edge("route", "missed", "false", true),
      edge("child", "store", "source", true),
      edge("human", "store", "continue", true),
      edge("human", "store", "__timeout", true),
    ],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

async function toolFor(childApp) {
  try {
    return await api(
      `/workspaces/current/tool-provider/workflow/get?workflow_app_id=${childApp}`,
    );
  } catch {
    return null;
  }
}

async function create() {
  const child = await ensureApp(
    CHILD,
    "Loop probe child (#64): waits, then returns its marker. No model calls.",
  );
  await saveDraft(child, childGraph(false));
  await api(`/apps/${child}/workflows/publish`, {
    method: "POST",
    body: { marked_name: "loop probe", marked_comment: "" },
  });
  const tool = {
    name: TOOL,
    label: "Unitale loop probe child [staging]",
    description: "Loop probe child (#64). No model calls.",
    icon: { background: "#E4FBCC", content: "🔁" },
    parameters: [
      { name: "marker", description: "marker", form: "llm" },
      { name: "wait", description: "wait", form: "llm" },
    ],
    privacy_policy: "",
    labels: [],
  };
  let existing = await toolFor(child);
  if (!existing)
    await api("/workspaces/current/tool-provider/workflow/create", {
      method: "POST",
      body: { ...tool, workflow_app_id: child },
    });
  else
    await api("/workspaces/current/tool-provider/workflow/update", {
      method: "POST",
      body: { ...tool, workflow_tool_id: existing.workflow_tool_id },
    });
  existing = await toolFor(child);
  const parent = await ensureApp(
    PARENT,
    "Skeleton of the Manager 0.4.0 loop (#64). No model calls, no booklet data.",
  );
  await saveDraft(parent, parentGraph(existing.workflow_tool_id));
  console.log(
    `child ${child} published, tool ${existing.workflow_tool_id} synced ${existing.synced}; parent ${parent} draft saved`,
  );
}

/** Consumes one event stream, stamping each event with its receipt time. */
async function collect(response, log, { until, answered } = {}) {
  if (!response.ok)
    throw new Error(
      `stream -> HTTP ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
  for await (const e of events(response)) {
    log.push({ t: now(), w: Date.now(), e });
    if (until?.(e)) return e;
    // A pause whose form was already answered is the snapshot of the old state.
    if (e.event === "workflow_paused" && answered?.has(formToken(e))) continue;
    if (["workflow_finished", "workflow_paused", "error"].includes(e.event))
      return e;
  }
  return null;
}

const formToken = (e) =>
  e.event === "workflow_paused"
    ? e.data?.reasons?.find((r) => r.form_token)?.form_token
    : e.data?.form_token;

/** Runs the parent draft once, answering each question at once. */
async function drive(parent, inputs, { onEvent } = {}) {
  const log = [];
  const response = await api(`/apps/${parent}/workflows/draft/run`, {
    method: "POST",
    raw: true,
    body: { inputs, files: [] },
  });
  let last = await collect(response, log, { until: onEvent });
  const runId = log.find((x) => x.e.workflow_run_id)?.e.workflow_run_id;
  const answers = [];
  const answered = new Set();
  while (
    last?.event === "workflow_paused" ||
    last?.event === "human_input_required"
  ) {
    // The pause names its own form; a reconnect's snapshot may repeat earlier forms.
    const token = formToken(last);
    if (!token) throw new Error("Paused without a form.");
    const paused = log.at(-1).t;
    const sent = now();
    await api(`/form/human_input/${token}`, {
      method: "POST",
      body: { inputs: { response: "probe answer" }, action: "continue" },
    });
    const posted = now();
    const mark = log.length;
    const follow = await api(
      `/workflow/${runId}/events?include_state_snapshot=true&continue_on_pause=true`,
      {
        raw: true,
      },
    );
    answered.add(token);
    last = await collect(follow, log, { until: onEvent, answered });
    // The start of the node after the question: the resume reached the graph. A
    // snapshot repeats older node events, so only a `store` execution not seen
    // before the answer counts.
    const seen = new Set(
      log
        .slice(0, mark)
        .filter((x) => x.e.event === "node_started")
        .map((x) => x.e.data?.id)
        .filter(Boolean),
    );
    const next = log
      .slice(mark)
      .find(
        (x) =>
          x.e.event === "node_started" &&
          x.e.data?.node_id === "store" &&
          !seen.has(x.e.data?.id),
      );
    if (!next) console.log(`answer without a timed resume: run ${runId}`);
    answers.push({
      paused,
      submitted: sent,
      posted,
      nextNode: next?.t,
      node: next?.e.data?.node_id,
    });
  }
  return { log, runId, last, answers };
}

// A reconnect's snapshot can repeat a node_finished; keep the first per execution ID.
const finished = (log, id) => {
  const seen = new Set();
  return log.filter((x) => {
    if (x.e.event !== "node_finished" || x.e.data?.node_id !== id) return false;
    const key = x.e.data?.id;
    if (key && seen.has(key)) return false;
    if (key) seen.add(key);
    return true;
  });
};

async function run(branch, n) {
  const parent = (await findApp(PARENT))?.id;
  if (!parent) throw new Error("Run --create first.");
  const child = (await findApp(CHILD))?.id;
  const rows = [];
  for (let i = 0; i < n; i++) {
    const marker = `probe-${branch}-${Date.now()}-${i}`;
    const { log, last, answers, runId } = await drive(parent, {
      branch,
      marker,
      wait: 0,
    });
    const stores = finished(log, "store");
    const row = {
      runId,
      status: last?.data?.status ?? last?.event,
      missed: last?.data?.outputs?.missed,
      stores: stores.length,
      // Steady-state iteration: from the first store's finish to the second's.
      iteration: stores.length >= 2 ? stores[1].t - stores[0].t : undefined,
      exchange: finished(log, "exchange")[1]?.e.data.elapsed_time * 1000,
      // The loop's own nodes, per run: the iteration without its exchange.
      loopNodes: undefined,
      route: finished(log, "route")[1]?.e.data.elapsed_time * 1000,
      storeNode: stores[1]?.e.data.elapsed_time * 1000,
      branchNode:
        branch === "child"
          ? finished(log, "child")[1]?.e.data.elapsed_time * 1000
          : undefined,
      resume: answers.map((a) =>
        a.nextNode ? a.nextNode - a.submitted : undefined,
      ),
      submit: answers.map((a) => a.posted - a.submitted),
    };
    // A question's iteration without the time the question stood open.
    const second = answers[1];
    if (branch === "ask" && row.iteration !== undefined && second?.nextNode)
      row.iteration -= second.nextNode - second.paused;
    if (row.iteration !== undefined && row.exchange !== undefined)
      row.loopNodes = row.iteration - row.exchange;
    if (branch === "child" && child) {
      const found = await findChildRun(child, marker);
      if (found) row.childRun = found.elapsed_time * 1000;
    }
    rows.push(row);
    if (row.status !== "succeeded" || row.missed)
      console.log("run not clean", JSON.stringify(row));
  }
  console.log(`branch ${branch}, ${n} runs, ${LOOPS} iterations each
  iteration (store to store): ${stats(rows.map((r) => r.iteration))}
  exchange node: ${stats(rows.map((r) => r.exchange))}
  iteration minus exchange: ${stats(rows.map((r) => r.loopNodes))}
  route node: ${stats(rows.map((r) => r.route))}
  store node: ${stats(rows.map((r) => r.storeNode))}`);
  if (branch === "child") {
    console.log(`  child node: ${stats(rows.map((r) => r.branchNode))}
  child run (its own elapsed time): ${stats(rows.map((r) => r.childRun))}
  child start-up (node minus its run): ${stats(rows.map((r) => (r.branchNode && r.childRun ? r.branchNode - r.childRun : undefined)))}`);
  }
  if (branch === "ask")
    console.log(
      `  form submitted to next node event: ${stats(rows.flatMap((r) => r.resume))}
  of which the submit call: ${stats(rows.flatMap((r) => r.submit))}
  (the iteration figure above excludes the time the question stood open)`,
    );
  console.log(
    `  all succeeded and routed: ${rows.every((r) => r.status === "succeeded" && !r.missed)}`,
  );
}

/** Lists the child app's debugging runs and matches the marker in their inputs. */
async function findChildRun(child, marker) {
  const list = await api(
    `/apps/${child}/workflow-runs?limit=20&triggered_from=debugging`,
  );
  for (const r of list.data ?? []) {
    const detail = await api(`/apps/${child}/workflow-runs/${r.id}`);
    const inputs =
      typeof detail.inputs === "string"
        ? JSON.parse(detail.inputs)
        : detail.inputs;
    if (inputs?.marker === marker)
      return { ...detail, triggered_from: r.triggered_from ?? "debugging" };
  }
  const other = await api(
    `/apps/${child}/workflow-runs?limit=20&triggered_from=app-run`,
  );
  for (const r of other.data ?? []) {
    const detail = await api(`/apps/${child}/workflow-runs/${r.id}`);
    const inputs =
      typeof detail.inputs === "string"
        ? JSON.parse(detail.inputs)
        : detail.inputs;
    if (inputs?.marker === marker)
      return { ...detail, triggered_from: "app-run" };
  }
  return null;
}

async function stop(n) {
  const parent = (await findApp(PARENT))?.id;
  const child = (await findApp(CHILD))?.id;
  if (!parent || !child) throw new Error("Run --create first.");
  for (let i = 0; i < n; i++) {
    const marker = `probe-stop-${Date.now()}-${i}`;
    const log = [];
    const response = await api(`/apps/${parent}/workflows/draft/run`, {
      method: "POST",
      raw: true,
      body: { inputs: { branch: "child", marker, wait: 10 }, files: [] },
    });
    const started = await collect(response, log, {
      until: (e) => e.event === "node_started" && e.data?.node_id === "child",
    });
    const runId = log.find((x) => x.e.workflow_run_id)?.e.workflow_run_id;
    const taskId = log.find((x) => x.e.task_id)?.e.task_id;
    if (started?.event !== "node_started") {
      console.log("child never started", JSON.stringify(started).slice(0, 400));
      continue;
    }
    const startEvent = started.data;
    // Reconnect while the child runs: does the snapshot repeat the child's start?
    const replay = [];
    const again = await api(
      `/workflow/${runId}/events?include_state_snapshot=true`,
      {
        raw: true,
      },
    );
    const reading = collect(again, replay);
    await sleep(2000);
    await api(`/apps/${parent}/workflow-runs/tasks/${taskId}/stop`, {
      method: "POST",
      body: {},
    });
    const stoppedAt = Date.now();
    await Promise.race([reading, sleep(5000)]);
    const nodesAt = await api(
      `/apps/${parent}/workflow-runs/${runId}/node-executions`,
    );
    const childAt = nodesAt.data.find((x) => x.node_id === "child");
    const parentRun = await api(`/apps/${parent}/workflow-runs/${runId}`);
    await sleep(12000);
    const nodesAfter = await api(
      `/apps/${parent}/workflow-runs/${runId}/node-executions`,
    );
    const childAfter = nodesAfter.data.find((x) => x.node_id === "child");
    const found = await findChildRun(child, marker);
    const replayed = replay.filter(
      (x) => x.e.event === "node_started" && x.e.data?.node_id === "child",
    );
    console.log(
      JSON.stringify(
        {
          run: runId,
          node_started_fields: Object.keys(startEvent).sort(),
          node_started_created_at: startEvent.created_at,
          node_started_execution: startEvent.id,
          receipt_minus_created_at_ms: startEvent.created_at
            ? log.at(-1).w - startEvent.created_at * 1000
            : null,
          reconnect_events: replay
            .map((x) => x.e.event + ":" + (x.e.data?.node_id ?? ""))
            .slice(0, 30),
          reconnect_repeats_child_start: replayed.length > 0,
          reconnect_child_start_same_time:
            replayed[0]?.e.data.created_at === startEvent.created_at,
          parent_run_after_stop: parentRun.status,
          child_node_at_stop: childAt && {
            status: childAt.status,
            error: String(childAt.error ?? "").slice(0, 200),
            id: childAt.id,
          },
          child_node_after_child_end: childAfter && {
            status: childAfter.status,
            error: String(childAfter.error ?? "").slice(0, 200),
            outputs: canonical(childAfter.outputs ?? null).slice(0, 200),
          },
          child_run: found
            ? {
                id: found.id,
                status: found.status,
                elapsed_time: found.elapsed_time,
                total_tokens: found.total_tokens,
                triggered_from: found.triggered_from,
                finished_after_stop_ms: found.finished_at
                  ? found.finished_at * 1000 - stoppedAt
                  : null,
              }
            : "not found",
        },
        null,
        1,
      ),
    );
  }
}

async function resyncProbe() {
  const child = (await findApp(CHILD))?.id;
  if (!child) throw new Error("Run --create first.");
  await saveDraft(child, childGraph(true));
  await api(`/apps/${child}/workflows/publish`, {
    method: "POST",
    body: { marked_name: "probe extra input", marked_comment: "" },
  });
  const before = (await toolFor(child)).synced;
  const after = await resync(child);
  console.log(
    `after a new input and publish: synced ${before}; after re-saving the tool: synced ${after}`,
  );
  // Back to the original shape, in step again.
  await saveDraft(child, childGraph(false));
  await api(`/apps/${child}/workflows/publish`, {
    method: "POST",
    body: { marked_name: "loop probe", marked_comment: "" },
  });
  console.log(`restored: synced ${await resync(child)}`);
}

const [mode, arg, n] = process.argv.slice(2);
if (mode === "--create") await create();
else if (mode === "--run" && ["pass", "child", "ask"].includes(arg))
  await run(arg, Number(n ?? 20));
else if (mode === "--stop") await stop(Number(arg ?? 3));
else if (mode === "--resync") await resyncProbe();
else
  console.log(
    "usage: --create | --run <pass|child|ask> [N] | --stop [N] | --resync",
  );
