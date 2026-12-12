// Runs the Manager draft's decide node alone on a past turn's context, N times at once.
// Each run is a paid model call: it needs the owner's approval for paid decision replays
// (#64 standing approval 4) and counts against its cap of 800 decision calls.
//
//   node scripts/dify/decide-replay.mjs <workflow run ID> [turn index, default -1] [N, default 4]
import { api, MANAGER_APP } from "./dify.mjs";

const [run, which = "-1", n = "4"] = process.argv.slice(2);
if (!run) throw new Error("Usage: decide-replay.mjs <run> [turn] [N]");
const decisions = (
  await api(`/apps/${MANAGER_APP}/workflow-runs/${run}/node-executions`)
).data
  .filter((x) => x.node_id === "decide")
  .sort((a, b) => a.index - b.index);
const decision = decisions.at(Number(which));
const context = decision.process_data.prompts.at(-1).text;
console.log(
  "turn index",
  decision.index,
  "original action",
  decision.outputs.structured_output.action,
);
const once = async () => {
  try {
    const r = await api(
      `/apps/${MANAGER_APP}/workflows/draft/nodes/decide/run`,
      {
        method: "POST",
        body: { inputs: { "#facts.context#": context } },
      },
    );
    const o = r.outputs?.structured_output ?? r.outputs;
    return `${r.status} ${o?.action} | ${String(o?.request_json).slice(0, 1600)} | ${String(o?.reason).slice(0, 300)}`;
  } catch (e) {
    return "ERR " + String(e.message).slice(0, 300);
  }
};
for (const r of await Promise.all(Array.from({ length: Number(n) }, once)))
  console.log(r);
