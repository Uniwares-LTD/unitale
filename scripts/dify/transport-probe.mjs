// Staging Dify transport probe (#64 R4, decided defaults C2 and C3 in
// docs/features/booklet-generation/responsiveness-plan.md). No model calls, no booklet data.
//
// C3: an HTTP request node in place of the `exchange` MCP tool node. Times both nodes
// against the app's public origin, and checks whether `route` (if-else) can read the
// HTTP reply without a code node.
// C2: whether a Start input over 4,000 characters is accepted (a `paragraph` input).
//
//   node scripts/dify/transport-probe.mjs --create
//   node scripts/dify/transport-probe.mjs --run [N=10]
//   node scripts/dify/transport-probe.mjs --long <chars...>
//
// Runs are draft runs through the console API, made by the management key's account.
import { api, events } from "./dify.mjs";

const APP = "Unitale transport probe [staging]";
const MCP = "unitale_managed_staging";
const ORIGIN = "https://unitale-staging.uniwares.co.uk";
const LONG = 100_000;

const node = (id, x, data) => ({
  id,
  type: "custom",
  position: { x, y: 200 },
  positionAbsolute: { x, y: 200 },
  width: 244,
  height: 90,
  data: { title: id, desc: "", selected: false, ...data },
});
const edge = (source, target, handle = "source") => ({
  id: `${source}-${handle}-${target}`,
  type: "custom",
  source,
  target,
  sourceHandle: handle,
  targetHandle: "target",
  data: {},
});
const noRetry = { retry_enabled: false, max_retries: 0, retry_interval: 0 };
const mcp = (id, x) =>
  node(id, x, {
    type: "tool",
    provider_type: "mcp",
    provider_id: MCP,
    provider_name: MCP,
    tool_name: "get_server_info_v1",
    tool_label: "get_server_info_v1",
    tool_parameters: {},
    tool_configurations: {},
    tool_node_version: "2",
    retry_config: noRetry,
  });
const http = (id, x) =>
  node(id, x, {
    type: "http-request",
    method: "get",
    url: `${ORIGIN}/api/health/live`,
    authorization: { type: "no-auth", config: null },
    headers: "",
    params: "",
    body: { type: "none", data: [] },
    timeout: {
      max_connect_timeout: 0,
      max_read_timeout: 0,
      max_write_timeout: 0,
    },
    ssl_verify: true,
    retry_config: noRetry,
  });

function graph() {
  return {
    nodes: [
      node("start", 0, {
        type: "start",
        variables: [
          {
            variable: "context",
            label: "context",
            type: "paragraph",
            required: false,
            max_length: LONG,
          },
        ],
      }),
      // Two of each: the first pays any connection set-up, the second is the steady cost.
      mcp("mcp1", 300),
      mcp("mcp2", 600),
      http("http1", 900),
      http("http2", 1200),
      // The reply is a string. A code node turns it into fields the next nodes can take;
      // its cost is what an HTTP exchange would add back.
      node("parse", 1350, {
        type: "code",
        code_language: "python3",
        code: 'import json\n\ndef main(body: str) -> dict:\n    return {"status": str(json.loads(body).get("status", ""))}\n',
        variables: [{ variable: "body", value_selector: ["http2", "body"] }],
        outputs: { status: { type: "string", children: null } },
      }),
      // `contains` is the only test on the raw reply without a code node.
      node("route", 1500, {
        type: "if-else",
        cases: [
          {
            case_id: "read",
            logical_operator: "and",
            conditions: [
              {
                id: "body",
                variable_selector: ["http2", "body"],
                varType: "string",
                comparison_operator: "contains",
                value: "{",
              },
            ],
          },
        ],
      }),
      node("end", 1800, {
        type: "end",
        outputs: [
          { variable: "status", value_selector: ["http2", "status_code"] },
        ],
      }),
      node("missed", 1800, {
        type: "end",
        outputs: [
          { variable: "status", value_selector: ["http2", "status_code"] },
        ],
      }),
    ],
    edges: [
      edge("start", "mcp1"),
      edge("mcp1", "mcp2"),
      edge("mcp2", "http1"),
      edge("http1", "http2"),
      edge("http2", "parse"),
      edge("parse", "route"),
      edge("route", "end", "read"),
      edge("route", "missed", "false"),
    ],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

async function findApp() {
  const list = await api(
    `/apps?page=1&limit=100&name=${encodeURIComponent(APP)}`,
  );
  return list.data?.find((app) => app.name === APP)?.id ?? null;
}

async function create() {
  let app = await findApp();
  if (!app)
    app = (
      await api("/apps", {
        method: "POST",
        body: {
          name: APP,
          mode: "workflow",
          icon_type: "emoji",
          icon: "🛰️",
          icon_background: "#E4FBCC",
          description: "Transport probe (#64 R4, C2 and C3). No model calls.",
        },
      })
    ).id;
  let hash;
  try {
    hash = (await api(`/apps/${app}/workflows/draft`)).hash;
  } catch {
    // A new app has no draft yet.
  }
  await api(`/apps/${app}/workflows/draft`, {
    method: "POST",
    body: { graph: graph(), features: {}, hash, conversation_variables: [] },
  });
  console.log(`transport probe ${app}: draft saved`);
}

/** One draft run; returns its finish event and each node's elapsed time in ms. */
async function once(app, context) {
  const response = await api(`/apps/${app}/workflows/draft/run`, {
    method: "POST",
    raw: true,
    body: { inputs: { context }, files: [] },
  });
  if (!response.ok)
    return {
      error: `HTTP ${response.status} ${(await response.text()).slice(0, 300)}`,
    };
  const nodes = {};
  let last = null;
  for await (const e of events(response)) {
    if (e.event === "node_finished")
      nodes[e.data.node_id] = {
        ms: Math.round((e.data.elapsed_time ?? 0) * 1000),
        status: e.data.status,
        error: e.data.error ? String(e.data.error).slice(0, 200) : undefined,
      };
    if (["workflow_finished", "error"].includes(e.event)) last = e;
  }
  return { last, nodes };
}

const median = (values) => {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return "n/a";
  const m =
    v.length % 2
      ? v[(v.length - 1) / 2]
      : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  return `median ${Math.round(m)} ms, max ${v.at(-1)} ms (n=${v.length})`;
};

async function run(n) {
  const app = await findApp();
  if (!app) throw new Error("Run --create first.");
  const rows = [];
  for (let i = 0; i < n; i++) rows.push(await once(app, ""));
  const ms = (id) => rows.map((r) => r.nodes?.[id]?.ms);
  console.log(`transport probe, ${n} runs
  MCP tool node, first: ${median(ms("mcp1"))}
  MCP tool node, second: ${median(ms("mcp2"))}
  HTTP request node, first: ${median(ms("http1"))}
  HTTP request node, second: ${median(ms("http2"))}
  code node parsing its reply: ${median(ms("parse"))}
  route read the reply as text: ${rows.filter((r) => r.nodes?.end).length} of ${n}
  failures: ${JSON.stringify(
    rows
      .filter((r) => r.error || r.last?.data?.status !== "succeeded")
      .map((r) => r.error ?? r.last?.data?.error)
      .slice(0, 3),
  )}`);
}

async function long(sizes) {
  const app = await findApp();
  if (!app) throw new Error("Run --create first.");
  for (const size of sizes) {
    const result = await once(app, "x".repeat(size));
    console.log(
      `Start input of ${size} characters: ${result.error ?? result.last?.data?.status ?? result.last?.event}${result.last?.data?.error ? " " + String(result.last.data.error).slice(0, 200) : ""}`,
    );
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "--create") await create();
else if (mode === "--run") await run(Number(rest[0] ?? 10));
else if (mode === "--long") await long(rest.map(Number));
else console.log("usage: --create | --run [N] | --long <chars...>");
