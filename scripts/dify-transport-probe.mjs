// Staging Dify transport probe (#64, decision D12 in
// docs/features/booklet-generation/response-times.md). Times an MCP tool node and an HTTP
// request node calling the same read-only Unitale tool, plus a code node for reference.
// No model calls and no data changes.
//   node scripts/dify-transport-probe.mjs --create   # create the probe app or update its draft
//   node scripts/dify-transport-probe.mjs --run [N]   # run the draft N times (default 10)
// Keys are read from protected files under ~/.config/unitale/unitale/staging and are only
// sent in request headers or stored as a Dify secret variable; nothing prints them.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const dir = join(homedir(), ".config", "unitale", "unitale", "staging");
const KEY = readFileSync(
  join(dir, "staging-dify-management.txt"),
  "utf8",
).trim();
const NAME = "Unitale transport probe [staging]";
const CONSOLE = "https://dify.uniwares.co.uk/console/api";
const ORIGIN = "https://unitale-staging.uniwares.co.uk";
const headers = {
  Authorization: `Bearer ${KEY}`,
  "Content-Type": "application/json",
  "X-WORKSPACE-ID": "ffac910f-2786-490e-90d8-07243d49741b",
};
// quiet: report only status and path, for a request whose body carries a secret.
async function api(path, { method = "GET", body, quiet = false } = {}) {
  const r = await fetch(CONSOLE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok)
    throw new Error(
      `${method} ${path} -> ${r.status}${quiet ? "" : " " + t.slice(0, 400)}`,
    );
  return t ? JSON.parse(t) : null;
}
async function findApp() {
  const list = await api(
    `/apps?page=1&limit=100&name=${encodeURIComponent(NAME)}`,
  );
  return (list.data ?? []).find((a) => a.name === NAME) ?? null;
}
const mode = process.argv[2];
if (mode === "--create") {
  let app = await findApp();
  if (!app) {
    const created = await api("/apps", {
      method: "POST",
      body: {
        name: NAME,
        mode: "workflow",
        icon_type: "emoji",
        icon: "⏱️",
        icon_background: "#E4FBCC",
        description:
          "Times an MCP tool node and an HTTP request node calling the same read-only Unitale tool (#64). No model calls.",
      },
    });
    app = { id: created.id };
  }
  const token = readFileSync(
    join(dir, "staging-mcp-token-dify.txt"),
    "utf8",
  ).trim();
  const call = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "get_server_info_v1", arguments: {} },
  });
  const pos = (x) => ({ x, y: 200 });
  const node = (id, x, data) => ({
    id,
    type: "custom",
    position: pos(x),
    positionAbsolute: pos(x),
    width: 244,
    height: 90,
    data: { title: id, desc: "", selected: false, ...data },
  });
  const graph = {
    nodes: [
      node("start", 0, { type: "start", variables: [] }),
      node("mcp", 300, {
        type: "tool",
        provider_type: "mcp",
        provider_id: "unitale_managed_staging",
        provider_name: "unitale_managed_staging",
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
      node("http", 600, {
        type: "http-request",
        method: "post",
        url: ORIGIN + "/api/mcp",
        authorization: { type: "no-auth", config: null },
        headers:
          "Authorization:Bearer {{#env.MCP_TOKEN#}}\nAccept:application/json, text/event-stream\nContent-Type:application/json",
        params: "",
        body: {
          type: "json",
          data: [{ id: "body", key: "", type: "text", value: call }],
        },
        timeout: {
          max_connect_timeout: 0,
          max_read_timeout: 0,
          max_write_timeout: 0,
        },
        ssl_verify: true,
        retry_config: {
          retry_enabled: false,
          max_retries: 0,
          retry_interval: 0,
        },
      }),
      node("code", 900, {
        type: "code",
        code_language: "python3",
        code: "def main(a: str, b: str) -> dict:\n    return {'ok': bool(a) and 'catalogVersion' in b}\n",
        variables: [
          { variable: "a", value_selector: ["mcp", "catalogVersion"] },
          { variable: "b", value_selector: ["http", "body"] },
        ],
        outputs: { ok: { type: "boolean", children: null } },
      }),
      node("end", 1200, {
        type: "end",
        outputs: [{ variable: "ok", value_selector: ["code", "ok"] }],
      }),
    ],
    edges: [
      ["start", "mcp"],
      ["mcp", "http"],
      ["http", "code"],
      ["code", "end"],
    ].map(([s, t]) => ({
      id: `${s}-${t}`,
      source: s,
      target: t,
      sourceHandle: "source",
      targetHandle: "target",
      type: "custom",
      data: {},
    })),
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  let hash;
  try {
    hash = (await api(`/apps/${app.id}/workflows/draft`)).hash;
  } catch {}
  await api(`/apps/${app.id}/workflows/draft`, {
    method: "POST",
    body: { graph, features: {}, hash, conversation_variables: [] },
  });
  // Always written, so a rotated token reaches the probe.
  await api(`/apps/${app.id}/workflows/draft/environment-variables`, {
    method: "POST",
    quiet: true,
    body: {
      environment_variables: [
        {
          id: crypto.randomUUID(),
          name: "MCP_TOKEN",
          value_type: "secret",
          value: token,
          description: "Unitale MCP client token",
        },
      ],
    },
  });
  console.log("probe app", app.id, "draft saved");
} else if (mode === "--run") {
  const app = await findApp();
  if (!app) throw new Error("No probe app yet: run with --create first.");
  const n = Number(process.argv[3] ?? 10),
    rows = [];
  if (!Number.isInteger(n) || n < 1)
    throw new Error("--run needs a positive whole number of runs.");
  for (let i = 0; i < n; i++) {
    const r = await fetch(`${CONSOLE}/apps/${app.id}/workflows/draft/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ inputs: {}, files: [] }),
    });
    const text = await r.text();
    const row = {};
    if (!r.ok) row.run = `FAIL HTTP ${r.status}`;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      let e;
      try {
        e = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      if (e.event === "node_finished")
        row[e.data.node_id] =
          e.data.status === "succeeded"
            ? e.data.elapsed_time
            : "FAIL " + String(e.data.error).slice(0, 200);
      if (e.event === "workflow_finished") {
        row.total = e.data.elapsed_time;
        row.ok = e.data.outputs?.ok;
      }
    }
    rows.push(row);
  }
  const med = (k) => {
    const v = rows
      .map((r) => r[k])
      .filter((x) => typeof x === "number")
      .sort((a, b) => a - b);
    return v.length
      ? `${(v[Math.floor(v.length / 2)] * 1000).toFixed(0)} ms (max ${(v.at(-1) * 1000).toFixed(0)})`
      : "n/a";
  };
  for (const r of rows.filter((r) =>
    Object.values(r).some((v) => typeof v === "string"),
  ))
    console.log("failure", JSON.stringify(r));
  console.log(
    `runs ${n}: mcp node ${med("mcp")}, http node ${med("http")}, code node ${med("code")}, whole run ${med("total")}, all ok ${rows.every((r) => r.ok === true)}`,
  );
} else console.log("usage: --create | --run [N]");
