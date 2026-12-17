// Staging Manager refusal scan (#64, docs/features/booklet-generation/model-values.md).
// Read-only: lists the Manager's app-triggered runs through the console API and reads
// each run's `exchange` node replies. Prints refusals grouped by message, with run IDs
// replaced, so a package revision can be compared with the baseline.
//
//   node scripts/dify/refusal-scan.mjs [--since YYYY-MM-DD] [--out file.json]
//
// Exchanges are counted from nodes titled "exchange"; runs of older package layouts
// without that node are counted separately and otherwise ignored.
import { writeFileSync } from "node:fs";
import { api, MANAGER_APP } from "./dify.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const since = option("--since") ? Date.parse(option("--since")) / 1000 : 0;
const out = option("--out");

const runs = [];
for (let page = 1; page <= 10; page++) {
  const listed = await api(
    `/apps/${MANAGER_APP}/workflow-runs?page=${page}&limit=100&triggered_from=app-run`,
  );
  runs.push(...(listed.data ?? []).filter((run) => run.created_at >= since));
  if (!listed.has_more) break;
}

const rows = [];
for (const run of runs) {
  const nodes = (
    await api(`/apps/${MANAGER_APP}/workflow-runs/${run.id}/node-executions`)
  ).data;
  const exchanges = (nodes ?? []).filter((n) => n.title === "exchange");
  rows.push({
    runId: run.id,
    createdAt: run.created_at,
    status: run.status,
    exchanges: exchanges.length,
    refusals: exchanges
      .filter((n) => n.outputs?.refusal)
      .map((n) => ({
        index: n.index,
        action: n.outputs.refusal.action,
        reason: String(n.outputs.refusal.reason ?? "").slice(0, 500),
      })),
  });
}

// Group by message with identifiers and item positions replaced.
const shape = (reason) =>
  reason
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}/g, "<id>")
    .replace(/"[^"]{6,}"/g, '"…"')
    .replace(/\.\d+\./g, ".N.")
    .slice(0, 160);
const groups = new Map();
for (const row of rows)
  for (const refusal of row.refusals) {
    const key = shape(refusal.reason);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }

const scanned = rows.filter((row) => row.exchanges > 0);
const exchanges = scanned.reduce((sum, row) => sum + row.exchanges, 0);
const refusals = scanned.reduce((sum, row) => sum + row.refusals.length, 0);
console.log(
  `runs ${rows.length} (with exchanges ${scanned.length}), exchanges ${exchanges}, refusals ${refusals}` +
    (exchanges ? ` (${((100 * refusals) / exchanges).toFixed(1)} %)` : ""),
);
for (const [message, count] of [...groups].sort((a, b) => b[1] - a[1]))
  console.log(`${String(count).padStart(3)}  ${message}`);
if (out) writeFileSync(out, JSON.stringify(rows, null, 1));
