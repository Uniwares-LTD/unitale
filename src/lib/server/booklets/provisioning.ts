import "server-only";
import { laneOf } from "./lanes-v2";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ClientSession, Db, Document } from "mongodb";
import { AppError } from "../../auth-policy";
import { fingerprint } from "../foundation/canonical";
import { accessTransaction } from "../store/access";
import { requireModule } from "../modules";
import type { OrchestratorRecord } from "../runs/orchestrators";
import { difyJson } from "../runs/dify-console-client";
import {
  assertRunEnvironment,
  bindEnvironmentGraph,
  environmentIdentity,
  verifyAppOwnership,
} from "../runs/environment-binding";
import { bookletPolicyDefaultsSchema } from "./application";
import { id } from "./documents";
import { validateBookletSuiteV2 } from "./suite-v2";

type Actor = { uid: string; auth_time: number };
type Env = Record<string, string | undefined>;
const roles = [
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "image-executor",
  "quality-reviewer",
] as const;
const requiredPlugins = ["langgenius/openai", "langgenius/openai_tool"];
const adapter = { id: "booklet", version: "2" } as const;

export const bookletProvisionSchema = z.strictObject({
  orchestratorId: z.string().min(1).max(128),
  // Preview reports both; apply must repeat them exactly.
  expectedRevision: z.number().int().positive().optional(),
  expectedSuite: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  capacity: bookletPolicyDefaultsSchema.shape.capacity,
  retryDefaults: bookletPolicyDefaultsSchema.shape.retryDefaults,
  // D5: optional; a policy without it runs one image check.
  imageChecks: bookletPolicyDefaultsSchema.shape.imageChecks,
  reviewer: z.strictObject({
    id,
    revision: z.number().int().positive(),
  }),
  apply: z.boolean().default(false),
});

type Policy = {
  profileId: string;
  profileRevision: number;
  orchestratorId: string;
  configurationRevision: number;
  capacity: unknown;
};

/** Refusals shared by preview and apply, so a passed preview predicts apply. */
async function refusals(db: Db, policy: Policy, session?: ClientSession) {
  const policies = db.collection<Document>("bookletWorkflowPolicies");
  const sameProfile = await policies
    .find(
      { profileId: policy.profileId, profileRevision: policy.profileRevision },
      { session, limit: 100 },
    )
    .toArray();
  if (
    sameProfile.some(
      (row) =>
        row.orchestratorId === policy.orchestratorId &&
        row.configurationRevision === policy.configurationRevision,
    )
  )
    throw conflict(
      "This orchestrator revision already has a policy for this profile.",
    );
  // Capacity is immutable per execution profile revision.
  if (
    sameProfile.some(
      (row) =>
        fingerprint(z.json().parse(row.capacity ?? null)) !==
        fingerprint(z.json().parse(policy.capacity)),
    )
  )
    throw conflict(
      "This profile revision already has a different capacity. Use a new profile revision.",
    );
  // Booklet configuration needs exactly one current Manager per profile.
  const others = sameProfile.filter(
    (row) => row.orchestratorId !== policy.orchestratorId,
  );
  if (others.length) {
    const live = await db
      .collection<OrchestratorRecord>("orchestrators")
      .find(
        {
          _id: { $in: others.map((row) => String(row.orchestratorId)) },
          validated: true,
          lifecycle: { $ne: "unregistered" },
          "definition.enabled": true,
          "definition.domainAdapter.id": adapter.id,
          "definition.domainAdapter.version": adapter.version,
        },
        { session, projection: { revision: 1 } },
      )
      .toArray();
    if (
      live.some((o) =>
        others.some(
          (row) =>
            row.orchestratorId === o._id &&
            row.configurationRevision === o.revision,
        ),
      )
    )
      throw conflict(
        "Another enabled Manager already serves this profile revision. Disable it first.",
      );
  }
}

/**
 * Why a registered orchestrator can't be a booklet Manager, from its stored record
 * alone (no Dify read). Null when it may be previewed. Provisioning and the admin
 * Manager picker share it, so the picker's reasons match the refusal.
 */
export function managerIneligibility(
  record: OrchestratorRecord,
): string | null {
  const d = record.definition;
  if (record.lifecycle === "unregistered") return "It is unregistered.";
  if (record.availability === "missing") return "Its Dify app is missing.";
  if (!record.validated) return "It is not validated.";
  if (!d.enabled) return "It is disabled.";
  if (!d.appId || !d.workflowId) return "It is not a registered Dify app.";
  if (d.responseMode !== "raw-v1") return "It does not use raw-v1 responses.";
  if ((d.legacyInputs?.length ?? 0) > 0 || d.inputs.some((f) => f.required))
    return "It has required inputs.";
  if (
    d.domainAdapter &&
    (d.domainAdapter.id !== adapter.id ||
      d.domainAdapter.version !== adapter.version)
  )
    return "It is bound to another domain adapter.";
  return null;
}

const conflict = (message: string) =>
  new AppError("BOOKLET_PROVISIONING", message, 409);
const published = z.object({
  id: z.uuid(),
  graph: z.object({
    nodes: z.array(
      z.object({ id: z.string(), data: z.record(z.string(), z.unknown()) }),
    ),
  }),
});

/**
 * Trusted provisioning of one booklet workflow policy (model.md,
 * `bookletWorkflowPolicies`). Everything except capacity, retry defaults and the
 * reviewer policy identity is read back from Dify and checked; nothing comes from
 * a workflow or the browser. Preview by default; apply binds the registered
 * environment-owned Manager to the booklet v2 adapter and inserts the policy once.
 */
export async function provisionBookletPolicy(
  db: Db,
  actor: Actor,
  raw: unknown,
  request: typeof difyJson = difyJson,
  env: Env = process.env,
) {
  requireModule("booklets");
  const input = bookletProvisionSchema.parse(raw);
  // Administrator check before any Dify read.
  await accessTransaction(db, actor.uid, async () => {}, actor.auth_time);
  const orchestrators = db.collection<OrchestratorRecord>("orchestrators");
  const record = await orchestrators.findOne({ _id: input.orchestratorId });
  const reason = record
    ? managerIneligibility(record)
    : "It is not registered.";
  if (!record || reason)
    throw conflict(`This orchestrator can’t be the Manager. ${reason}`);
  const d = record.definition;
  // Checked by managerIneligibility above.
  const appId = d.appId!;
  if (
    input.expectedRevision !== undefined &&
    record.revision !== input.expectedRevision
  )
    throw conflict("The orchestrator changed. Preview again.");
  if (input.apply && (!input.expectedRevision || !input.expectedSuite))
    throw conflict("Preview before provisioning.");
  assertRunEnvironment(d.environmentBinding, env);
  await verifyAppOwnership(appId, db, request, env);
  const { environment } = environmentIdentity(env);

  const manager = published.parse(
    await request(`/apps/${appId}/workflows/publish`, { management: true }),
  );
  if (manager.id !== d.workflowId)
    throw conflict(
      "Dify's current Manager publication is not the registered version. Register it again first.",
    );

  const children: Record<string, Record<string, string>> = {};
  for (const role of roles) {
    const node = manager.graph.nodes.find((n) => n.id === `child-${role}`);
    const providerId = String(node?.data.provider_id ?? "");
    const toolName = String(node?.data.tool_name ?? "");
    if (node?.data.provider_type !== "workflow" || !providerId || !toolName)
      throw conflict(`The Manager has no Workflow Tool node for ${role}.`);
    // K12: each picture lane runs the same specialist as the step alone.
    if (
      manager.graph.nodes.some(
        (n) =>
          laneOf(n.id).lane !== null &&
          laneOf(n.id).node === `child-${role}` &&
          (n.data.provider_type !== "workflow" ||
            n.data.provider_id !== providerId ||
            n.data.tool_name !== toolName),
      )
    )
      throw conflict(`A picture lane for ${role} uses another Workflow Tool.`);
    const readTool = async () =>
      z
        .object({
          name: z.string(),
          workflow_app_id: z.uuid(),
          synced: z.boolean().optional(),
        })
        .parse(
          await request(
            `/workspaces/current/tool-provider/workflow/get?workflow_tool_id=${encodeURIComponent(providerId)}`,
            { management: true },
          ),
        );
    const tool = await readTool();
    if (tool.name !== toolName)
      throw conflict(
        `The ${role} Workflow Tool name differs from the Manager.`,
      );
    const app = z
      .object({ name: z.string(), mode: z.string() })
      .parse(
        await request(`/apps/${tool.workflow_app_id}`, { management: true }),
      );
    if (app.mode !== "workflow" || !app.name.endsWith(`[${environment}]`))
      throw conflict(
        `The ${role} app must be a workflow named for this environment.`,
      );
    const child = published.parse(
      await request(`/apps/${tool.workflow_app_id}/workflows/publish`, {
        management: true,
      }),
    );
    // An unsynced tool may still run the child's previous publication (#21).
    // Read the tool again after the publication, so a republish in between is
    // caught. A missing flag counts as unsynced, so the check fails closed.
    const recheck = await readTool();
    if (
      recheck.synced !== true ||
      recheck.workflow_app_id !== tool.workflow_app_id
    )
      throw conflict(
        `The ${role} Workflow Tool is not synced with its latest publication. Save the tool in Dify, then preview again.`,
      );
    // Pinned built-in tool credentials (Application settings) also bind children.
    await bindEnvironmentGraph(
      child.graph,
      d.environmentBinding!,
      db,
      false,
      request,
    );
    children[role] = {
      appId: tool.workflow_app_id,
      workflowId: child.id,
      providerId,
      toolName,
    };
  }

  // The Manager must not have been republished while its children were read.
  const after = published.parse(
    await request(`/apps/${appId}/workflows/publish`, { management: true }),
  );
  if (after.id !== manager.id)
    throw conflict(
      "The Manager was republished during provisioning. Preview again.",
    );
  const plugins = z
    .object({
      plugins: z.array(
        z.object({
          plugin_id: z.string(),
          plugin_unique_identifier: z.string(),
        }),
      ),
    })
    .parse(
      await request("/workspaces/current/plugin/list?page=1&page_size=100", {
        management: true,
      }),
    );
  const providerPackages = requiredPlugins.map((pluginId) => {
    const found = plugins.plugins.filter((p) => p.plugin_id === pluginId);
    if (found.length !== 1)
      throw conflict(
        `Install exactly one ${pluginId} plugin in this workspace.`,
      );
    return found[0].plugin_unique_identifier;
  });
  const suite = validateBookletSuiteV2(
    { managerWorkflowId: manager.id, providerPackages, children },
    { workflowId: manager.id, graph: manager.graph },
  );
  const reviewer = {
    ...input.reviewer,
    publicationId: suite.children["quality-reviewer"].workflowId,
  };
  const nextRevision = d.domainAdapter ? record.revision : record.revision + 1;
  const policy = {
    profileId: input.capacity.id,
    profileRevision: input.capacity.revision,
    orchestratorId: record._id,
    configurationRevision: nextRevision,
    suite,
    managerGraph: manager.graph,
    reviewer,
    capacity: input.capacity,
    retryDefaults: input.retryDefaults,
    ...(input.imageChecks === undefined
      ? {}
      : { imageChecks: input.imageChecks }),
  };
  const suiteFingerprint = fingerprint(
    z.json().parse({ suite, reviewer, nextRevision }),
  );
  if (input.apply && input.expectedSuite !== suiteFingerprint)
    throw conflict(
      "Dify changed since the preview. Preview again before provisioning.",
    );
  await refusals(db, policy);
  const summary = {
    orchestratorId: record._id,
    revision: record.revision,
    suiteFingerprint,
    configurationRevision: nextRevision,
    bindsAdapter: !d.domainAdapter,
    profile: { id: policy.profileId, revision: policy.profileRevision },
    managerWorkflowId: manager.id,
    children: suite.children,
    providerPackages,
    reviewer,
    applied: false,
  };
  if (!input.apply) return summary;

  await accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const current = await orchestrators.findOne(
        { _id: record._id },
        { session },
      );
      if (
        !current ||
        current.revision !== record.revision ||
        fingerprint(z.json().parse(current.definition)) !==
          fingerprint(z.json().parse(d))
      )
        throw conflict("The orchestrator changed. Preview again.");
      await refusals(db, policy, session);
      const policies = db.collection<Document>("bookletWorkflowPolicies");
      if (!d.domainAdapter) {
        await db
          .collection<Document & { _id: string }>("orchestratorVersions")
          .insertOne({ ...current, _id: randomUUID() } as never, { session });
        await orchestrators.updateOne(
          { _id: record._id, revision: record.revision },
          {
            $set: {
              definition: { ...d, domainAdapter: adapter },
              revision: nextRevision,
              updatedAt: new Date(),
            },
          },
          { session },
        );
      }
      await policies.insertOne({ ...policy }, { session });
      await db.collection("auditEvents").insertOne(
        {
          event: "booklet-workflow-policy-provisioned",
          actorUid: actor.uid,
          target: record._id,
          next: {
            configurationRevision: nextRevision,
            profileId: policy.profileId,
            profileRevision: policy.profileRevision,
            managerWorkflowId: manager.id,
          },
          timestamp: new Date(),
        },
        { session },
      );
    },
    actor.auth_time,
  );
  return { ...summary, applied: true };
}
