// Replaces a staging Dify app's draft with a reviewed package workflow, keeping the
// staging copy's Workflow Tool and MCP bindings and its environment variables. Used by
// sync-draft.mjs (the Manager) and sync-specialist.mjs. See
// docs/staging-first-deployment.md, Troubleshooting → "Activating execution_ready".
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseDocument, visit } from "yaml";
import { api, canonical } from "./dify.mjs";

const PACKAGE_DIR = "docs/features/booklet-generation/workflow-package";

export const stop = (message) => {
  console.error(`STOP: ${message}`);
  process.exit(1);
};
const hash = (v) => createHash("sha256").update(canonical(v)).digest("hex");
const call = (path, options) =>
  api(path, options).catch((error) => stop(error.message));

/**
 * Reads `<service>/workflow.yaml` from the package, refusing a file whose hash differs
 * from the package manifest (run from the repository root, on the reviewed commit).
 */
export function readPackage(service) {
  const path = `${service}/workflow.yaml`;
  const manifest = JSON.parse(
    readFileSync(`${PACKAGE_DIR}/manifest.json`, "utf8"),
  );
  const find = (o) =>
    Array.isArray(o)
      ? o.map(find).find(Boolean)
      : o && typeof o === "object"
        ? o.path === path && o.sha256
          ? o
          : Object.values(o).map(find).find(Boolean)
        : undefined;
  const entry = find(manifest);
  if (!entry) stop(`The package manifest has no ${path}.`);
  const source = readFileSync(`${PACKAGE_DIR}/${path}`, "utf8");
  if (createHash("sha256").update(source).digest("hex") !== entry.sha256)
    stop(`${path} does not match the package manifest. Check out main.`);
  // Read as YAML 1.2. Dify's PyYAML (1.1) also turns plain yes/no/on/off into
  // booleans (but not y/n), so refuse any such unquoted scalar.
  const doc = parseDocument(source);
  visit(doc, {
    Scalar(_, node) {
      if (
        node.type === "PLAIN" &&
        /^(yes|no|on|off)$/i.test(String(node.source ?? node.value))
      )
        stop(
          `Unquoted "${node.source ?? node.value}" would become a boolean in Dify.`,
        );
    },
  });
  return doc.toJS();
}

const variables = (list) =>
  canonical((list ?? []).map((v) => [v.name, v.value]));

/**
 * Previews, and with `apply` replaces, an app's draft with the package graph.
 * `requireReady` refuses unless the draft's `execution_ready` variable is "true".
 * Returns the graph sent.
 */
export async function syncDraft({
  app,
  service,
  label,
  apply,
  overOwnDraft,
  requireReady,
}) {
  const pkg = readPackage(service);
  const draft = await call(`/apps/${app}/workflows/draft`);
  const published = await call(`/apps/${app}/workflows/publish`);
  const live = new Map(draft.graph.nodes.map((n) => [n.id, n.data]));

  // Copy each placeholder's value from the draft node with the same ID.
  const graph = structuredClone(pkg.workflow.graph);
  const bindings = new Map();
  for (const node of graph.nodes)
    for (const key of ["provider_id", "provider_name"]) {
      const placeholder = node.data[key];
      if (
        typeof placeholder !== "string" ||
        !placeholder.endsWith("_BINDING_REQUIRED")
      )
        continue;
      let current = live.get(node.id);
      if (!current && node.data.provider_type === "mcp") {
        // A node the draft does not have yet (0.4.0's exchange): an MCP tool takes the
        // provider every MCP node of the draft is bound to, when they all agree.
        const values = new Set(
          [...live.values()]
            .filter((d) => d.provider_type === "mcp")
            .map((d) => d[key]),
        );
        if (values.size === 1)
          current = { provider_type: "mcp", [key]: [...values][0] };
      }
      if (!current) stop(`The staging draft has no node "${node.id}".`);
      if (current.provider_type !== node.data.provider_type)
        stop(`Node "${node.id}" changed provider type.`);
      const value = current[key];
      if (
        typeof value !== "string" ||
        !value ||
        value.endsWith("_BINDING_REQUIRED")
      )
        stop(`Node "${node.id}" ${key} is not bound in the staging draft.`);
      const slot = `${key}:${placeholder}`;
      if (bindings.has(slot) && bindings.get(slot) !== value)
        stop(`${placeholder} has two ${key} values in staging.`);
      bindings.set(slot, value);
      node.data[key] = value;
    }
  // A built-in tool's account is chosen in Dify and is not in the package (the Image
  // Executor's two picture nodes). Take it from the published version, which works, and
  // refuse to send a node that would lose it.
  const running = new Map(
    (published?.graph.nodes ?? []).map((n) => [n.id, n.data]),
  );
  for (const node of graph.nodes) {
    if (node.data.type !== "tool" || node.data.provider_type !== "builtin")
      continue;
    const account =
      running.get(node.id)?.credential_id ?? live.get(node.id)?.credential_id;
    if (typeof account !== "string" || !account)
      stop(`Node "${node.id}" has no credential in staging.`);
    node.data.credential_id = account;
  }
  if (canonical(graph).includes("_BINDING_REQUIRED"))
    stop("A placeholder is left.");
  for (const n of graph.nodes)
    for (const c of n.data.cases ?? [])
      for (const v of [c.case_id, ...(c.conditions ?? []).map((x) => x.id)])
        if (typeof v !== "string")
          stop(`Node "${n.id}": branch ID ${v} is not text.`);
  for (const e of graph.edges)
    if (typeof e.sourceHandle !== "string")
      stop(`Edge "${e.id}" handle is not text.`);

  const env = draft.environment_variables ?? [];
  const ready = env.find((v) => v.name === "execution_ready");
  const draftIsPublished =
    published && hash(draft.graph) === hash(published.graph);
  const liveBooleans = draft.graph.nodes
    .filter((n) =>
      (n.data.cases ?? []).some((c) => typeof c.case_id !== "string"),
    )
    .map((n) => n.id);

  console.log(`Staging ${label} ${app}
  published workflow: ${published?.id ?? "none"}
  current draft equals published graph: ${Boolean(draftIsPublished)}
  current draft nodes with non-text branch IDs: ${liveBooleans.join(", ") || "none"}
  execution_ready in draft: ${JSON.stringify(ready?.value)}
  package nodes ${graph.nodes.length}, edges ${graph.edges.length}; draft nodes ${draft.graph.nodes.length}, edges ${draft.graph.edges.length}
  bindings copied: ${bindings.size} (${[
    ...new Set(
      [...bindings.keys()].map((k) =>
        k.split(":")[1].replace("_BINDING_REQUIRED", ""),
      ),
    ),
  ].join(", ")})
  new graph hash: ${hash(graph)}`);

  // Every difference between the live draft and the new graph, by node and data key.
  const fresh = new Map(graph.nodes.map((n) => [n.id, n]));
  const differences = [];
  for (const n of draft.graph.nodes) {
    const next = fresh.get(n.id);
    if (!next) differences.push(`${n.id}: removed`);
    else
      for (const k of new Set([
        ...Object.keys(n.data),
        ...Object.keys(next.data),
      ]))
        if (canonical(n.data[k]) !== canonical(next.data[k]))
          differences.push(`${n.id}.${k}`);
  }
  for (const id of fresh.keys())
    if (!live.has(id)) differences.push(`${id}: added`);
  const edgeKey = (e) => `${e.source}>${e.sourceHandle}>${e.target}`;
  const draftEdges = new Set(draft.graph.edges.map(edgeKey));
  const newEdges = new Set(graph.edges.map(edgeKey));
  const edgeDiff = [...newEdges]
    .filter((e) => !draftEdges.has(e))
    .concat(
      [...draftEdges].filter((e) => !newEdges.has(e)).map((e) => `-${e}`),
    );
  console.log(`  node data differences: ${differences.join(", ") || "none"}
  edge differences: ${edgeDiff.join(", ") || "none"}`);

  if (!apply) return graph;
  if (!draftIsPublished && !overOwnDraft)
    stop(
      "The draft has unpublished changes. Review them in Dify before replacing it, or pass --over-own-draft.",
    );
  if (requireReady && ready?.value !== "true")
    stop('execution_ready is not "true" in the current draft.');
  await call(`/apps/${app}/workflows/draft`, {
    method: "POST",
    body: {
      graph,
      features: pkg.workflow.features ?? {},
      hash: draft.hash,
      conversation_variables: pkg.workflow.conversation_variables ?? [],
    },
  });
  // Replacing the draft can drop environment variables; restore them if it did.
  const after = await call(`/apps/${app}/workflows/draft`);
  if (env.length && variables(after.environment_variables) !== variables(env))
    await call(`/apps/${app}/workflows/draft/environment-variables`, {
      method: "POST",
      quiet: true,
      body: { environment_variables: env },
    });
  const check = await call(`/apps/${app}/workflows/draft`);
  const same = hash(check.graph) === hash(graph);
  const envSame = variables(check.environment_variables) === variables(env);
  console.log(
    `Applied. Draft graph matches what was sent: ${same}; environment variables unchanged: ${envSame} (${env.map((v) => v.name).join(", ") || "none"})`,
  );
  if (!same || !envSame)
    stop("Readback differs. Do not re-register; inspect the draft.");
  return graph;
}
