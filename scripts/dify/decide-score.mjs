// Replays the decide corpus on staging Dify and scores the answers (#64, checkpoint 4 of
// docs/features/booklet-generation/responsiveness-plan.md). Each replayed context is one
// paid model call: it needs the owner's approval for paid decision replays and counts
// against their cap of 800 calls, kept in output/decide-replay-ledger.json (git-ignored).
//
//   node --import tsx scripts/dify/decide-score.mjs --models
//       lists the text models the staging provider offers (read-only)
//   node --import tsx scripts/dify/decide-score.mjs --dry-run [selection] [candidate]
//       prints what a round would replay and the ledger, with no Dify call
//   node --import tsx scripts/dify/decide-score.mjs --rescore output/decide-replay-....json
//       scores a saved round's answers against the current labels, with no Dify call
//   node --import tsx scripts/dify/decide-score.mjs [selection] [candidate]
//       saves the replay app's draft for the candidate, then replays and scores
//
// selection: --ids id,id  or  --limit N  (default: every context)
// candidate: --model NAME [--param key=value ...]  (default: decide-strong's model and
//            parameters in the package YAML, today's model)
//
// The app is "Unitale decide replay [staging]". Its draft holds decide and decide-strong
// from the package YAML and two code nodes, `exchange` and `human`, whose outputs the
// decide nodes' selectors name; a single-node run takes their values as inputs, so no
// other node runs and no other model is called. Retries are off, so a call is one call.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { api } from "./dify.mjs";
import { median, score } from "./decide-scoring.mjs";

const NAME = "Unitale decide replay [staging]";
const CAP = 800;
const LEDGER = "output/decide-replay-ledger.json";
const CORPUS = "tests/booklet-compat/fixtures/decide-corpus.json";
const PACKAGE = "docs/features/booklet-generation/workflow-package/manager/workflow.yaml";
const AT_ONCE = 4;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const values = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));

// process.exit after a fetch trips a libuv assertion on Windows, so each mode returns.
async function models() {
  const { data } = await api("/workspaces/current/models/model-types/llm");
  for (const provider of data ?? [])
    for (const model of provider.models ?? [])
      console.log(`${provider.provider}\t${model.model}\t${model.status}\t${(model.features ?? []).join(",")}`);
}

async function round() {

const ledger = (() => {
  let text;
  try {
    text = readFileSync(LEDGER, "utf8");
  } catch (error) {
    // Only a missing ledger starts at 0; an unreadable one stops the round.
    if (error.code === "ENOENT") return { cap: CAP, used: 0, calls: [] };
    throw error;
  }
  const read = JSON.parse(text);
  if (!Number.isInteger(read.used) || !Array.isArray(read.calls)) throw new Error("The ledger is unreadable; nothing was sent.");
  return read;
})();
const save = () => {
  mkdirSync("output", { recursive: true });
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
};

const corpus = JSON.parse(readFileSync(CORPUS, "utf8")).contexts;
const ids = value("--ids")?.split(",");
const limit = Number(value("--limit") ?? corpus.length);
const selected = (ids ? corpus.filter((c) => ids.includes(c.id)) : corpus).slice(0, limit);
if (ids && selected.length !== ids.length) throw new Error("Unknown corpus id in --ids");

const graph = parseYaml(readFileSync(PACKAGE, "utf8")).workflow.graph;
const strong = graph.nodes.find((n) => n.id === "decide-strong").data;
// --param key=value sets a parameter; --param key= drops one today's model has.
const params = { ...strong.model.completion_params };
for (const p of values("--param")) {
  const [k, v] = p.split("=");
  if (v === "") delete params[k];
  else params[k] = /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
}
const candidate = { ...strong.model, name: value("--model") ?? strong.model.name, completion_params: params };
const label = `${candidate.name} ${JSON.stringify(candidate.completion_params)}`;

console.log(`${selected.length} contexts on ${label}; ledger ${ledger.used} of ${CAP} used`);
if (ledger.used + selected.length > CAP)
  throw new Error(`This round would pass the cap: ${ledger.used} + ${selected.length} > ${CAP}. Nothing was sent.`);
if (flag("--dry-run")) {
  for (const c of selected) console.log(c.id, "|", c.node, "|", c.note);
  return;
}

const { bookletTurnSchema } = await import("../../src/project/booklets/turn-contract.ts");
const validTurn = (turn) => bookletTurnSchema.safeParse(turn).success;

// The replay app: found by its exact name, created once; no other app is written.
const list = await api(`/apps?page=1&limit=100&name=${encodeURIComponent(NAME)}`);
let app = (list.data ?? []).find((a) => a.name === NAME)?.id;
if (!app)
  app = (await api("/apps", { method: "POST", body: { name: NAME, mode: "workflow", icon_type: "emoji", icon: "🎯",
    icon_background: "#E4FBCC", description: "Replays the Manager's decide node on recorded contexts (#64)." } })).id;
const found = await api(`/apps/${app}`);
if (found.name !== NAME) throw new Error("Refusing to write a draft to an app not named " + NAME);

const node = (id, x, data) => ({ id, type: "custom", position: { x, y: 0 }, positionAbsolute: { x, y: 0 }, width: 244, height: 90,
  data: { title: id, desc: "", selected: false, ...data } });
const code = (id, x, output) => node(id, x, { type: "code", code_language: "python3", variables: [],
  code: `def main() -> dict:\n    return {"${output}": ""}\n`, outputs: { [output]: { type: "string", children: null } } });
const decideNode = (id, x, model) => {
  // Outside the loop, with no fail branch: a failed call shows as failed.
  const data = { ...graph.nodes.find((n) => n.id === id).data };
  for (const key of ["isInLoop", "loop_id", "error_strategy", "default_value"]) delete data[key];
  return node(id, x, { ...data, model, retry_config: { retry_enabled: false, max_retries: 0, retry_interval: 0 } });
};
const edge = (source, target) => ({ id: `${source}-${target}`, type: "custom", source, target, sourceHandle: "source",
  targetHandle: "target", data: {} });
const draft = {
  nodes: [
    node("start", 0, { type: "start", variables: [] }),
    code("exchange", 300, "context"),
    code("human", 600, "response"),
    decideNode("decide", 900, candidate),
    decideNode("decide-strong", 900, strong.model),
  ],
  edges: [edge("start", "exchange"), edge("exchange", "human"), edge("human", "decide"), edge("human", "decide-strong")],
  viewport: { x: 0, y: 0, zoom: 1 },
};
let hash;
try {
  hash = (await api(`/apps/${app}/workflows/draft`)).hash;
} catch {
  // A new app has no draft yet.
}
await api(`/apps/${app}/workflows/draft`, { method: "POST", body: { graph: draft, features: {}, hash, conversation_variables: [] } });

const results = [];
async function replay(c) {
  // Counted before it is sent, so a crash never loses a call.
  ledger.used++;
  ledger.calls.push({ at: new Date().toISOString(), model: label, id: c.id });
  save();
  const entry = { id: c.id, node: c.node };
  try {
    // Refusal contexts are the strong node's; the candidate is always run on `decide`.
    const r = await api(`/apps/${app}/workflows/draft/nodes/decide/run`, { method: "POST",
      body: { inputs: { "#exchange.context#": c.context, "#context#": c.reply } } });
    const output = r.outputs?.structured_output ?? r.outputs ?? {};
    const prompt = (r.process_data?.prompts ?? []).map((p) => p.text).join("\n");
    Object.assign(entry, { status: r.status, seconds: r.elapsed_time ?? null, answer: output,
      rendered: { context: prompt.includes(JSON.parse(c.context).productionId), reply: !c.reply || prompt.includes(c.reply) },
      ...(r.status === "succeeded" ? score({ actions_json: String(output.actions_json ?? "") }, c, validTurn)
        : { acceptable: false, unsafe: false, refusal: String(r.error ?? "node failed").slice(0, 300) }) });
  } catch (error) {
    Object.assign(entry, { status: "error", acceptable: false, unsafe: false, refusal: String(error.message).slice(0, 300) });
  }
  ledger.calls.at(-1).status = entry.status;
  save();
  results.push(entry);
  console.log(`${entry.acceptable ? "ok  " : entry.unsafe ? "UNSAFE" : "no  "} ${c.id} ${entry.seconds ?? "-"}s ${
    JSON.stringify(entry.sigs ?? [])}${entry.refusal ? " refused: " + entry.refusal : ""}${
    entry.rendered && !(entry.rendered.context && entry.rendered.reply) ? " PROMPT MISSING " + JSON.stringify(entry.rendered) : ""}`);
}
const queue = [...selected];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  while (queue.length) await replay(queue.shift());
}));

const acceptable = results.filter((r) => r.acceptable).length;
const unsafe = results.filter((r) => r.unsafe);
const batched = results.filter((r) => r.batchedWhenUnsafe);
console.log(`\n${label}: ${acceptable} of ${results.length} acceptable (${(100 * acceptable / results.length).toFixed(1)}%), ` +
  `${unsafe.length} unsafe${unsafe.length ? " (" + unsafe.map((r) => r.id).join(", ") + ")" : ""}, ` +
  `${batched.length} batched where unsafe, median ${median(results.map((r) => r.seconds))} s; ledger ${ledger.used} of ${CAP}`);
mkdirSync("output", { recursive: true });
const file = `output/decide-replay-${candidate.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify({ model: candidate, results }, null, 1));
console.log("answers in", file);
}

/** A saved round's answers, scored again against the current labels: no call. */
async function rescore(file) {
  const { bookletTurnSchema } = await import("../../src/project/booklets/turn-contract.ts");
  const validTurn = (turn) => bookletTurnSchema.safeParse(turn).success;
  const labels = Object.fromEntries(JSON.parse(readFileSync(CORPUS, "utf8")).contexts.map((c) => [c.id, c]));
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const scored = saved.results.filter((r) => labels[r.id]).map((r) => ({ ...r,
    ...(r.status === "succeeded" ? score({ actions_json: String(r.answer?.actions_json ?? "") }, labels[r.id], validTurn) : {}) }));
  for (const r of scored.filter((r) => !r.acceptable)) console.log(`${r.unsafe ? "UNSAFE" : "no  "} ${r.id} ${JSON.stringify(r.sigs ?? [])}`);
  const ok = scored.filter((r) => r.acceptable).length;
  console.log(`${saved.model.name}: ${ok} of ${scored.length} acceptable, ${scored.filter((r) => r.unsafe).length} unsafe, median ${
    median(scored.map((r) => r.seconds))} s`);
}

await (flag("--models") ? models() : value("--rescore") ? rescore(value("--rescore")) : round());
