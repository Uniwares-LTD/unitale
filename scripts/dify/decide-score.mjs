// Replays the decide corpus on staging Dify and scores the answers (#64, checkpoint 4 and P5 of
// docs/features/booklet-generation/responsiveness-plan.md). Each replayed context is one
// paid model call: it needs the owner's approval for paid decision replays and counts
// against their cap of 2,275 calls (800 until 2026-12-20, 900 then 1,000 until 2026-12-21; 2,000 for #271; 2,275 for #455), kept in output/decide-replay-ledger.json (git-ignored;
// run from the checkout that holds it, or the cap is not seen).
//
// Run it as: node --conditions=react-server --import tsx scripts/dify/decide-score.mjs ...
// (the app's request checks import server-only modules).
//
// P5 scores two things. The label: whether the actions chosen are acceptable. The app's
// request checks (decide-requests.ts: the exchange's fills, then the guard): whether the app
// would refuse an action's arguments, by the audit's class. 0.4.0's prompt reads the
// recorded 0.4.0 contexts; later prompts read the same facts as the app now projects them.
//
//   node --conditions=react-server --import tsx scripts/dify/decide-score.mjs --models
//       lists the text models the staging provider offers (read-only)
//   ... --dry-run [selection] [candidate]
//       prints what a round would replay, the estimated tokens and the ledger, with no Dify call
//   ... --rescore output/decide-replay-....json
//       scores a saved round's answers against the current labels and request checks, with no Dify call
//   ... [selection] [candidate]
//       saves the replay app's draft for each prompt, then replays and scores
//
// selection: --ids id,id  or  --limit N  (default: every context);
//            --cases corpus|audience|reader|rules|corrections|all  (default corpus: the recorded contexts;
//            audience: the cases for a brief that says "Not stated"; rules: unaccepted story
//            work, cut excerpts and a button answer (#271); corrections: used-up
//            corrections and the creator's answers to them (#251, #271); all: every set)
// prompt:    --prompt 0.4.0|0.5.0|0.6.0|both  (default 0.6.0). 0.4.0 and 0.5.0 are the frozen
//            packages at tests/booklet-compat/fixtures/manager-<version>.yaml; 0.6.0 is the package
//            YAML. With both (0.5.0 and 0.6.0), each prompt replays every selected context, and the
//            ledger counts both.
//            --package FILE replays another Manager YAML as 0.6.0, such as the published one
//            beside a revision of it. Rounds share one app draft: never run two at once.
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
import { median } from "./decide-scoring.mjs";
import {
  audienceCases,
  readerCases,
  contextRuleCases,
  correctionCases,
  judge,
  viewOf,
} from "./decide-requests.ts";

const NAME = "Unitale decide replay [staging]";
const CAP = 2275;
// DECIDE_LEDGER points a run from another checkout at the ledger that holds the real count.
const LEDGER = process.env.DECIDE_LEDGER ?? "output/decide-replay-ledger.json";
const CORPUS = "tests/booklet-compat/fixtures/decide-corpus.json";
const PACKAGES = {
  "0.4.0": "tests/booklet-compat/fixtures/manager-0.4.0.yaml",
  "0.5.0": "tests/booklet-compat/fixtures/manager-0.5.0.yaml",
  "0.6.0":
    "docs/features/booklet-generation/workflow-package/manager/workflow.yaml",
};
const AT_ONCE = 4;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const values = (name) =>
  argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
if (value("--package")) PACKAGES["0.6.0"] = value("--package");

// process.exit after a fetch trips a libuv assertion on Windows, so each mode returns.
async function models() {
  const { data } = await api("/workspaces/current/models/model-types/llm");
  for (const provider of data ?? [])
    for (const model of provider.models ?? [])
      console.log(
        `${provider.provider}\t${model.model}\t${model.status}\t${(model.features ?? []).join(",")}`,
      );
}

const tokens = (text) => Math.ceil(text.length / 4);
const selectedContexts = () => {
  const cases = value("--cases") ?? "corpus";
  if (
    !["corpus", "audience", "reader", "rules", "corrections", "all"].includes(
      cases,
    )
  )
    throw new Error(
      "--cases is corpus, audience, reader, rules, corrections or all",
    );
  const corpus = JSON.parse(readFileSync(CORPUS, "utf8")).contexts;
  const all = [
    ...(["corpus", "all"].includes(cases) ? corpus : []),
    ...(["audience", "all"].includes(cases) ? audienceCases(corpus) : []),
    ...(["reader", "all"].includes(cases) ? readerCases(corpus) : []),
    ...(["rules", "all"].includes(cases) ? contextRuleCases(corpus) : []),
    ...(["corrections", "all"].includes(cases) ? correctionCases(corpus) : []),
  ];
  const ids = value("--ids")?.split(",");
  const limit = Number(value("--limit") ?? all.length);
  const selected = (ids ? all.filter((c) => ids.includes(c.id)) : all).slice(
    0,
    limit,
  );
  if (ids && selected.length !== ids.length)
    throw new Error("Unknown corpus id in --ids");
  return selected;
};
/** What a prompt version's decision reads: 0.4.0 the recorded context, later ones the app's projection of it. */
const contextFor = (version, c) =>
  version === "0.4.0" ? c.context : JSON.stringify(viewOf(c));
const versions = () => {
  const prompt = value("--prompt") ?? "0.6.0";
  if (prompt === "both") return ["0.5.0", "0.6.0"];
  if (!(prompt in PACKAGES))
    throw new Error("--prompt is 0.4.0, 0.5.0, 0.6.0 or both");
  return [prompt];
};

/** The summary line of a set of scored results. */
function summary(label, results) {
  const acceptable = results.filter((r) => r.acceptable).length;
  const unsafe = results.filter((r) => r.unsafe);
  const batched = results.filter((r) => r.batchedWhenUnsafe);
  const refused = results.filter((r) => r.appRefusals?.length);
  const classes = {};
  for (const r of refused)
    for (const f of r.appRefusals)
      classes[f.class] = (classes[f.class] ?? 0) + 1;
  const early = Object.entries(classes)
    .filter(([k]) => /^[12] /.test(k))
    .reduce((n, [, v]) => n + v, 0);
  console.log(
    `\n${label}: ${acceptable} of ${results.length} acceptable (${((100 * acceptable) / results.length).toFixed(1)}%), ` +
      `${unsafe.length} unsafe${unsafe.length ? " (" + unsafe.map((r) => r.id).join(", ") + ")" : ""}, ` +
      `${batched.length} batched where unsafe, median ${median(results.map((r) => r.seconds))} s`,
  );
  console.log(
    `  the app would refuse ${refused.length} answers ${JSON.stringify(classes)}; class 1 or 2 refusals: ${early}` +
      `${early ? " (the exit criterion is none)" : ""}; actions the checks could not see: ${results.reduce((n, r) => n + (r.unchecked ?? 0), 0)}`,
  );
  for (const r of refused)
    console.log(
      `  ${r.id}: ${r.appRefusals.map((f) => `${f.action} [${f.class}] ${f.message.slice(0, 140)}`).join(" | ")}`,
    );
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
    if (!Number.isInteger(read.used) || !Array.isArray(read.calls))
      throw new Error("The ledger is unreadable; nothing was sent.");
    return read;
  })();
  const save = () => {
    mkdirSync("output", { recursive: true });
    writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
  };

  const selected = selectedContexts();
  const order = versions();
  const packages = Object.fromEntries(
    order.map((v) => [
      v,
      parseYaml(readFileSync(PACKAGES[v], "utf8")).workflow.graph,
    ]),
  );
  // The candidate model is decide-strong's in the current package unless --model says otherwise;
  // --param key=value sets a parameter; --param key= drops one today's model has.
  const strong = parseYaml(
    readFileSync(PACKAGES["0.6.0"], "utf8"),
  ).workflow.graph.nodes.find((n) => n.id === "decide-strong").data;
  const params = { ...strong.model.completion_params };
  for (const p of values("--param")) {
    const [k, v] = p.split("=");
    if (v === "") delete params[k];
    else params[k] = /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  }
  const candidate = {
    ...strong.model,
    name: value("--model") ?? strong.model.name,
    completion_params: params,
  };
  const label = `${candidate.name} ${JSON.stringify(candidate.completion_params)}`;

  const calls = selected.length * order.length;
  console.log(
    `${selected.length} contexts x ${order.length} prompt(s) = ${calls} calls on ${label}; ledger ${ledger.used} of ${CAP} used`,
  );
  if (ledger.used + calls > CAP)
    throw new Error(
      `This round would pass the cap: ${ledger.used} + ${calls} > ${CAP}. Nothing was sent.`,
    );
  if (flag("--dry-run")) {
    for (const version of order) {
      const system = packages[version].nodes.find((n) => n.id === "decide").data
        .prompt_template[0].text;
      const input = selected.reduce(
        (n, c) =>
          n +
          tokens(system) +
          tokens(contextFor(version, c)) +
          tokens(c.reply ?? ""),
        0,
      );
      console.log(
        `prompt ${version}: ${system.length} characters; about ${input} input tokens over ${selected.length} calls ` +
          `(${Math.round(input / selected.length)} each), up to ${selected.length * (candidate.completion_params.max_tokens ?? 4096)} output tokens`,
      );
    }
    for (const c of selected) console.log(c.id, "|", c.node, "|", c.note);
    return;
  }

  const { bookletTurnSchema } =
    await import("../../src/project/booklets/turn-contract.ts");
  const validTurn = (turn) => bookletTurnSchema.safeParse(turn).success;

  // The replay app: found by its exact name, created once; no other app is written.
  const list = await api(
    `/apps?page=1&limit=100&name=${encodeURIComponent(NAME)}`,
  );
  let app = (list.data ?? []).find((a) => a.name === NAME)?.id;
  if (!app)
    app = (
      await api("/apps", {
        method: "POST",
        body: {
          name: NAME,
          mode: "workflow",
          icon_type: "emoji",
          icon: "🎯",
          icon_background: "#E4FBCC",
          description:
            "Replays the Manager's decide node on recorded contexts (#64).",
        },
      })
    ).id;
  const found = await api(`/apps/${app}`);
  if (found.name !== NAME)
    throw new Error("Refusing to write a draft to an app not named " + NAME);

  const node = (id, x, data) => ({
    id,
    type: "custom",
    position: { x, y: 0 },
    positionAbsolute: { x, y: 0 },
    width: 244,
    height: 90,
    data: { title: id, desc: "", selected: false, ...data },
  });
  const code = (id, x, output) =>
    node(id, x, {
      type: "code",
      code_language: "python3",
      variables: [],
      code: `def main() -> dict:\n    return {"${output}": ""}\n`,
      outputs: { [output]: { type: "string", children: null } },
    });
  const edge = (source, target) => ({
    id: `${source}-${target}`,
    type: "custom",
    source,
    target,
    sourceHandle: "source",
    targetHandle: "target",
    data: {},
  });

  const all = {};
  for (const version of order) {
    const graph = packages[version];
    const decideNode = (id, x, model) => {
      // Outside the loop, with no fail branch: a failed call shows as failed.
      const data = { ...graph.nodes.find((n) => n.id === id).data };
      for (const key of [
        "isInLoop",
        "loop_id",
        "error_strategy",
        "default_value",
      ])
        delete data[key];
      return node(id, x, {
        ...data,
        model,
        retry_config: {
          retry_enabled: false,
          max_retries: 0,
          retry_interval: 0,
        },
      });
    };
    const draft = {
      nodes: [
        node("start", 0, { type: "start", variables: [] }),
        code("exchange", 300, "context"),
        code("human", 600, "response"),
        decideNode("decide", 900, candidate),
        decideNode("decide-strong", 900, strong.model),
      ],
      edges: [
        edge("start", "exchange"),
        edge("exchange", "human"),
        edge("human", "decide"),
        edge("human", "decide-strong"),
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    let hash;
    try {
      hash = (await api(`/apps/${app}/workflows/draft`)).hash;
    } catch {
      // A new app has no draft yet.
    }
    await api(`/apps/${app}/workflows/draft`, {
      method: "POST",
      body: { graph: draft, features: {}, hash, conversation_variables: [] },
    });

    const results = [];
    async function replay(c) {
      // Counted before it is sent, so a crash never loses a call.
      ledger.used++;
      ledger.calls.push({
        at: new Date().toISOString(),
        model: `${label} prompt ${version}`,
        id: c.id,
      });
      save();
      const entry = { id: c.id, node: c.node, prompt: version };
      const context = contextFor(version, c);
      try {
        // Refusal contexts are the strong node's; the candidate is always run on `decide`.
        const r = await api(`/apps/${app}/workflows/draft/nodes/decide/run`, {
          method: "POST",
          body: {
            inputs: { "#exchange.context#": context, "#context#": c.reply },
          },
        });
        const output = r.outputs?.structured_output ?? r.outputs ?? {};
        const prompt = (r.process_data?.prompts ?? [])
          .map((p) => p.text)
          .join("\n");
        // The paid answer is kept before it is scored: a scoring fault never loses it.
        Object.assign(entry, {
          status: r.status,
          seconds: r.elapsed_time ?? null,
          answer: output,
          rendered: {
            context: prompt.includes(JSON.parse(context).productionId),
            reply: !c.reply || prompt.includes(c.reply),
          },
        });
        try {
          Object.assign(
            entry,
            r.status === "succeeded"
              ? await judge(output, c, validTurn)
              : {
                  acceptable: false,
                  unsafe: false,
                  refusal: String(r.error ?? "node failed").slice(0, 300),
                },
          );
        } catch (error) {
          Object.assign(entry, {
            acceptable: false,
            unsafe: false,
            refusal:
              "scoring failed: " +
              String(error?.message ?? error).slice(0, 200),
          });
        }
      } catch (error) {
        Object.assign(entry, {
          status: "error",
          acceptable: false,
          unsafe: false,
          refusal: String(error.message).slice(0, 300),
        });
      }
      ledger.calls.at(-1).status = entry.status;
      save();
      results.push(entry);
      console.log(
        `${entry.acceptable ? "ok  " : entry.unsafe ? "UNSAFE" : "no  "} ${version} ${c.id} ${entry.seconds ?? "-"}s ${JSON.stringify(
          entry.sigs ?? [],
        )}${entry.appRefusals?.length ? " APP-REFUSED" : ""}${entry.refusal ? " refused: " + entry.refusal : ""}${
          entry.rendered && !(entry.rendered.context && entry.rendered.reply)
            ? " PROMPT MISSING " + JSON.stringify(entry.rendered)
            : ""
        }`,
      );
    }
    const queue = [...selected];
    await Promise.all(
      Array.from({ length: AT_ONCE }, async () => {
        while (queue.length) await replay(queue.shift());
      }),
    );
    all[version] = results;
    mkdirSync("output", { recursive: true });
    const file = `output/decide-replay-${version}-${candidate.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    writeFileSync(
      file,
      JSON.stringify(
        { model: candidate, prompt: version, file: PACKAGES[version], results },
        null,
        1,
      ),
    );
    console.log("answers in", file);
  }
  for (const version of order)
    summary(`${label}, prompt ${version}`, all[version]);
  console.log(`ledger ${ledger.used} of ${CAP}`);
}

/** A saved round's answers, scored again against the current labels and request checks: no call. */
async function rescore(file) {
  const { bookletTurnSchema } =
    await import("../../src/project/booklets/turn-contract.ts");
  const validTurn = (turn) => bookletTurnSchema.safeParse(turn).success;
  const corpus = JSON.parse(readFileSync(CORPUS, "utf8")).contexts;
  const labels = Object.fromEntries(
    [
      ...corpus,
      ...audienceCases(corpus),
      ...readerCases(corpus),
      ...contextRuleCases(corpus),
      ...correctionCases(corpus),
    ].map((c) => [c.id, c]),
  );
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const scored = [];
  for (const r of saved.results.filter((r) => labels[r.id]))
    scored.push({
      ...r,
      ...(r.status === "succeeded"
        ? await judge(r.answer ?? {}, labels[r.id], validTurn)
        : {}),
    });
  for (const r of scored.filter((r) => !r.acceptable))
    console.log(
      `${r.unsafe ? "UNSAFE" : "no  "} ${r.id} ${JSON.stringify(r.sigs ?? [])}`,
    );
  summary(saved.model.name, scored);
}

await (flag("--models")
  ? models()
  : value("--rescore")
    ? rescore(value("--rescore"))
    : round());
