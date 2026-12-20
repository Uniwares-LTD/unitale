import "server-only";
import type { ClientSession, Db } from "mongodb";
import type { OrchestratorDefinition } from "../contracts/runs";
import type { AiJob } from "./ai/jobs";
import { AppError } from "../auth-policy";
import { moduleEnabled, moduleIds } from "../project";
import { validateServerExtensions } from "./extensions";
import { serverExtensions } from "../../project/server";

export type OwnedTarget = {
  adapter: string;
  version: string;
  kind: string;
  id: string;
};
export interface DomainAdapter {
  id: string;
  version: string;
  kind: string;
  picker: { label: string; path: string };
  own(db: Db, uid: string, id: string, session?: ClientSession): Promise<void>;
  admit(db: Db, uid: string, id: string, session: ClientSession): Promise<void>;
  // Idempotent private staging only. Authorization and publication remain in apply().
  prepare?(
    db: Db,
    intent: { uid: string; jobId: string; target: OwnedTarget },
  ): Promise<void>;
  apply(
    db: Db,
    intent: { uid: string; jobId: string; target: OwnedTarget },
    session: ClientSession,
  ): Promise<void>;
  approval?(db: Db, job: AiJob, value: unknown): Promise<void>;
  // Fixed native Human Input node IDs, owned by this adapter version.
  applicationWaitNodes?: readonly string[];
  // Non-paid, journaled resume of an authorized internal wait, or its next due time.
  resumePaused?(db: Db, job: AiJob): Promise<Date | void>;
  // Private, idempotent retention/reconciliation only, under the worker fence.
  // No dispatch, ownership bypass, public events or external I/O in this transaction.
  observeNode?(
    db: Db,
    job: AiJob,
    node: import("./ai/types").ProviderNodeObservation,
    session: ClientSession,
    // True when the node's outcome is recorded, so a later trace may skip it.
  ): Promise<boolean | void>;
  // Whether observeNode can record anything for this node. A node it cannot is
  // skipped without a transaction, live and in the closing trace (#64). Absent: all.
  observesNode?(node: import("./ai/types").ProviderNodeObservation): boolean;
  // After the worker recorded a question's decision row and stored its form:
  // submits a reply the owner sent before the row existed (#64). Never throws.
  formStored?(db: Db, job: AiJob, decisionId: string): Promise<void>;
  // While the worker follows a job (#64, checkpoint 7): stops a step that passed
  // its limit, recording it before the worker stops the run. True when it did.
  checkSteps?(
    db: Db,
    job: AiJob,
    limits: import("../contracts/settings").StepLimits,
  ): Promise<boolean>;
  // After a committed write that changes what the target's page shows (#64).
  // Never throws and never runs inside a transaction.
  changed?(db: Db, job: AiJob): Promise<void>;
  // Inside the settlement transaction of a Run's end, with its provider result (#64, K8).
  settling?(
    db: Db,
    job: AiJob,
    result: import("./ai/types").ProviderExecution,
    session: ClientSession,
  ): Promise<void>;
  // After an attempt's writes committed, once per attempt (#64, K8). Never throws.
  settled?(db: Db, job: AiJob): Promise<void>;
}
// Only trusted server code constructs registries. No persisted or browser-supplied executable names.
export function domainRegistry(adapters: readonly DomainAdapter[]) {
  const entries = new Map<string, DomainAdapter>();
  for (const adapter of adapters) {
    const waits = adapter.applicationWaitNodes ?? [];
    if (
      waits.length &&
      (!adapter.resumePaused ||
        new Set(waits).size !== waits.length ||
        waits.some((id) => !/^[A-Za-z0-9_-]{1,128}$/.test(id)))
    )
      throw new Error(
        "Application wait nodes require a resume hook and unique native IDs",
      );
    const key = `${adapter.id}@${adapter.version}`;
    if (entries.has(key)) throw new Error("Duplicate domain adapter version");
    entries.set(key, adapter);
  }
  return {
    get(id: string, version: string) {
      const adapter = entries.get(`${id}@${version}`);
      if (!adapter)
        throw new AppError(
          "DOMAIN_UNAVAILABLE",
          "This target integration is unavailable.",
          409,
        );
      return adapter;
    },
  };
}
const artifact: DomainAdapter = {
  id: "artifact",
  version: "1",
  kind: "artifact",
  picker: { label: "Saved artifact", path: "/api/artifacts" },
  async own(db, uid, id, session) {
    await (
      await import("./runs/artifacts")
    ).ownedArtifact(db, uid, id, session);
  },
  async admit(db, uid, id, session) {
    await this.own(db, uid, id, session);
    const result = await db
      .collection("artifacts")
      .updateOne(
        { id, uid, deleted: { $ne: true } },
        { $inc: { admissionFence: 1 } },
        { session },
      );
    if (!result.matchedCount)
      throw new AppError(
        "ARTIFACT_UNAVAILABLE",
        "Artifact is unavailable.",
        409,
      );
  },
  async apply(db, intent, session) {
    await (
      await import("./runs/artifacts")
    ).applyArtifactResult(
      db,
      { ...intent, artifactId: intent.target.id },
      session,
    );
  },
  async prepare(db, intent) {
    const { ownedArtifact } = await import("./runs/artifacts");
    await ownedArtifact(db, intent.uid, intent.target.id);
    const { stageProductAssets } = await import("./runs/assets");
    await stageProductAssets(db, intent.uid, intent.jobId);
  },
  async approval(db, job, value) {
    const { validateApprovalIntent } = await import("./runs/artifacts");
    await validateApprovalIntent(
      db,
      job,
      value as Parameters<typeof validateApprovalIntent>[2],
    );
  },
};
// Adapters of disabled extension modules stay registered so accepted attempts
// still resolve; resolveTarget rejects new selections for them. Composition is
// deferred to first use so extension code may import this module without a
// load-time cycle through src/project/server.ts.
let composed:
  | {
      registry: ReturnType<typeof domainRegistry>;
      modules: Map<string, string>;
    }
  | undefined;
function composition() {
  if (!composed) validateServerExtensions([], serverExtensions, moduleIds);
  composed ??= {
    registry: domainRegistry([
      artifact,
      ...serverExtensions.flatMap(
        (extension) => extension.domainAdapters ?? [],
      ),
    ]),
    modules: new Map(
      serverExtensions.flatMap((extension) =>
        (extension.domainAdapters ?? []).map((adapter) => [
          `${adapter.id}@${adapter.version}`,
          extension.module,
        ]),
      ),
    ),
  };
  return composed;
}
export const domains = {
  get: (id: string, version: string) => composition().registry.get(id, version),
};
/**
 * Tells the job's target that what its page shows changed (#64). Call after the
 * write commits. Never throws: the page's fallback poll still finds the change.
 */
export async function targetChanged(db: Db, job: AiJob) {
  try {
    const target = jobTarget(job);
    if (target)
      await domains.get(target.adapter, target.version).changed?.(db, job);
  } catch {
    // A missing adapter or a failed signal leaves the page on its fallback poll.
  }
}
export function jobTarget(job: AiJob): OwnedTarget | undefined {
  return (
    job.run?.target ??
    (job.run?.artifactId
      ? {
          adapter: "artifact",
          version: "1",
          kind: "artifact",
          id: job.run.artifactId,
        }
      : undefined)
  );
}
export function resolveTarget(
  definition: OrchestratorDefinition,
  target?: { kind: string; id: string },
  artifactId?: string,
): OwnedTarget | undefined {
  if (
    artifactId &&
    target &&
    (target.kind !== "artifact" || target.id !== artifactId)
  )
    throw new AppError("INVALID_INPUT", "Conflicting target selections.");
  const selected =
    target ?? (artifactId ? { kind: "artifact", id: artifactId } : undefined);
  if (!selected) {
    if (
      definition.domainAdapter ||
      definition.privateTools?.some((t) => t.includes("artifact"))
    )
      throw new AppError(
        "ARTIFACT_REQUIRED",
        "Select an owned target for this workflow.",
      );
    return undefined;
  }
  const choice = definition.domainAdapter ?? { id: "artifact", version: "1" };
  const adapter = domains.get(choice.id, choice.version);
  const owner = composition().modules.get(`${adapter.id}@${adapter.version}`);
  if (owner && !moduleEnabled(owner as Parameters<typeof moduleEnabled>[0]))
    throw new AppError(
      "DOMAIN_UNAVAILABLE",
      "This target integration is unavailable.",
      409,
    );
  if (adapter.kind !== selected.kind)
    throw new AppError(
      "INVALID_INPUT",
      "This workflow does not accept that target.",
    );
  return { ...selected, adapter: adapter.id, version: adapter.version };
}
