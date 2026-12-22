import "server-only";
import type { Db, ClientSession } from "mongodb";
import { fingerprint } from "../foundation/canonical";
import { bookletConflict } from "./context";
import {
  revisionDocumentSchema,
  type ProductionDocument,
  type AppendInput,
  type RevisionDocument,
} from "./documents";
import type { AiJob } from "../ai/jobs";
import type { Generation } from "./lifecycle";
import type { BookletAsset } from "./media";
import type { ProductionV2, AssessmentV2, RevisionV2 } from "./documents-v2";

/** A finding ID alone is not lineage: bind it to an explicitly selected immutable
 * target source. Subject-scoped findings may cover their selected artifacts. */
export async function requireCorrectionFindingV2(
  db: Db,
  p: ProductionV2,
  findingId: string,
  targetIds: string[],
  sources: AssessmentV2["assessment"]["sources"],
  session?: ClientSession,
) {
  const baselines = sources.flatMap((source) => {
    const parent = p.subjects.find((subject) =>
      subject.artifacts.some((artifact) => artifact.id === source.artifactId),
    );
    const targets = targetIds.filter(
      (target) => target === source.artifactId || target === parent?.id,
    );
    return targets.length
      ? [
          {
            source,
            targets,
            aliases: [source.artifactId, ...(parent ? [parent.id] : [])],
          },
        ]
      : [];
  });
  if (baselines.length)
    for await (const assessment of db
      .collection<AssessmentV2>("bookletAssessments")
      .find(
        {
          ownerId: p.ownerId,
          productionId: p._id,
          $or: baselines.map(({ source, aliases }) => ({
            "assessment.sources": { $elemMatch: source },
            "assessment.findings": {
              $elemMatch: {
                id: findingId,
                classification: "confirmed",
                targetId: { $in: aliases },
              },
            },
          })),
        },
        { session },
      )
      .batchSize(1)) {
      const finding = assessment.assessment.findings.find(
        (finding) =>
          finding.id === findingId && finding.classification === "confirmed",
      )!;
      const reviewedTargets = assessment.assessment.sources.filter(
        (source) =>
          assessment.assessment.coverage.targetIds.includes(
            source.artifactId,
          ) ||
          p.subjects.some(
            (subject) =>
              assessment.assessment.coverage.targetIds.includes(subject.id) &&
              subject.artifacts.some(
                (artifact) => artifact.id === source.artifactId,
              ),
          ),
      );
      const groupMatches =
        fingerprint(reviewedTargets) === assessment.assessment.targetHash;
      const targets: string[] = [];
      for (const baseline of baselines) {
        if (
          !baseline.aliases.includes(finding.targetId) ||
          !assessment.assessment.sources.some(
            (observed) =>
              fingerprint(observed) === fingerprint(baseline.source),
          )
        )
          continue;
        let reviewed =
          baseline.source.contentHash === assessment.assessment.targetHash ||
          groupMatches;
        if (assessment.assessment.mode === "whole_book") {
          const row = await db
            .collection<RevisionV2>("bookletRevisions")
            .findOne(
              {
                _id: baseline.source.revisionId,
                ownerId: p.ownerId,
                productionId: p._id,
                artifactId: baseline.source.artifactId,
                contentHash: baseline.source.contentHash,
              },
              { session },
            );
          reviewed =
            row?.content.kind === "page-image" &&
            (assessment.assessment.coverage.assetIds ?? []).includes(
              row.content.asset.assetId,
            );
        }
        if (reviewed) targets.push(...baseline.targets);
      }
      if (targets.length) return { finding, targetIds: [...new Set(targets)] };
    }
  throw bookletConflict(
    "Record a confirmed finding on the exact selected baseline source first: the correction requires it.",
  );
}

export async function resolveReusedSource(
  db: Db,
  p: ProductionDocument,
  revisionId: string,
  session: ClientSession,
) {
  if (!p.sourceProductionId)
    throw bookletConflict(
      "Ask the creator to accept the reuse: cross-production reuse requires explicit human acceptance.",
    );
  const acceptance = await db.collection("bookletReuseAcceptances").findOne(
    {
      ownerId: p.ownerId,
      productionId: p._id,
      sourceProductionId: p.sourceProductionId,
      revisionId,
    },
    { session },
  );
  const source = await db
    .collection<ProductionDocument>("bookletProductions")
    .findOne(
      { _id: p.sourceProductionId, ownerId: p.ownerId, bookletId: p.bookletId },
      { session },
    );
  const row = await db.collection<RevisionDocument>("bookletRevisions").findOne(
    {
      _id: revisionId,
      ownerId: p.ownerId,
      productionId: p.sourceProductionId,
    },
    { session },
  );
  if (!acceptance || !source || !row)
    throw bookletConflict(
      "Ask the creator to accept the reuse: cross-production reuse requires explicit human acceptance.",
    );
  return revisionDocumentSchema.parse(row);
}

async function reusedRevision(
  db: Db,
  p: ProductionDocument,
  value: AppendInput,
  session: ClientSession,
) {
  const acceptance = await db.collection("bookletReuseAcceptances").findOne(
    {
      ownerId: p.ownerId,
      productionId: p._id,
      requestId: value.provenance.operationId,
      revisionId: { $in: value.sources.map((s) => s.revisionId) },
    },
    { session },
  );
  if (!acceptance) return null;
  // Find the selected content within a grouped acceptance, not an arbitrary
  // first item whose content might belong to another artifact responsibility.
  for (const source of value.sources) {
    const accepted = await db.collection("bookletReuseAcceptances").findOne(
      {
        ownerId: p.ownerId,
        productionId: p._id,
        requestId: value.provenance.operationId,
        revisionId: source.revisionId,
      },
      { session },
    );
    if (!accepted) continue;
    const row = await resolveReusedSource(db, p, source.revisionId, session);
    if (
      fingerprint(row.content) === fingerprint(value.content) &&
      fingerprint(row.assets) === fingerprint(value.assets)
    )
      return row;
  }
  throw bookletConflict(
    "Copy the accepted source revision's content exactly: the reused content differs.",
  );
}

/** #251: the first picture locks the story stage, and a locked stage takes no
 * new work, so story work saved but not accepted would stay unaccepted for good
 * and the book could never complete. Refuse that lock until it is accepted.
 * Named by artifact only: the Manager never sees revision IDs (#276 style). */
export function requireStoryAcceptedBeforeLock(
  story: readonly Pick<
    ProductionV2["subjects"][number]["artifacts"][number],
    "id" | "currentRevisionId" | "acceptedRevisionId"
  >[],
) {
  const pending = story.filter(
    (a) => a.currentRevisionId && a.acceptedRevisionId !== a.currentRevisionId,
  );
  if (pending.length)
    throw bookletConflict(
      `Review and accept ${pending.map((a) => a.id).join(", ")} first: the story stage locks when the first picture starts.`,
    );
}

export async function guardBookletAppend(
  db: Db,
  p: ProductionDocument,
  value: AppendInput,
  session: ClientSession,
) {
  // T14 drafts remain usable for repository construction. Once admitted, every
  // content write passes lifecycle gates, even through a direct repository call.
  if (p.lifecycleState === "draft") return;
  const order = await db.collection("consumptionOrders").findOne(
    {
      "value.id": p.orderId,
      "value.ownerId": p.ownerId,
      "value.state": "started",
    },
    { session },
  );
  if (
    !order ||
    !order.activeWorkflow ||
    (order.value.expiresAt && new Date(order.value.expiresAt) <= new Date())
  )
    throw bookletConflict("Pause: an active paid workflow is required.");
  const job = await db.collection<AiJob>("aiJobs").findOne(
    {
      _id: value.provenance.runId,
      uid: p.ownerId,
      "consumption.orderId": p.orderId,
      "consumption.workflowId": order.activeWorkflow,
      status: { $in: ["running", "paused"] },
    },
    { session },
  );
  if (
    !job ||
    job.run?.target?.adapter !== "booklet" ||
    job.run.target.id !== p._id ||
    job.run.answerer
  )
    throw bookletConflict(
      "Pause: the revision Run is not the active booklet workflow.",
    );
  const subject = p.subjects.find((s) =>
    s.artifacts.some((a) => a.id === value.artifactId),
  )!;
  const artifact = subject.artifacts.find((a) => a.id === value.artifactId)!;
  const story = [
    "concept",
    "outline",
    "manuscript",
    "roster",
    "description",
  ].includes(value.content.kind);
  if (
    (story && p.stageLocks.story) ||
    (value.content.kind === "style" && p.stageLocks.style)
  )
    throw bookletConflict("Pause: the creative stage is locked.");
  const reused = await reusedRevision(db, p, value, session);
  if (reused) {
    if (
      artifact.currentRevisionId ||
      reused.kind !== artifact.kind ||
      reused.subjectId !== subject.id
    )
      throw bookletConflict(
        "Use an empty matching responsibility and a stable subject identity: reuse requires both.",
      );
    if (
      value.content.kind === "reference" &&
      (subject.kind === "style-sample"
        ? p.stageLocks.style
        : p.stageLocks.references)
    )
      throw bookletConflict("Pause: the reference stage is locked.");
    for (const asset of value.assets) {
      if (
        !(await db.collection<BookletAsset>("bookletAssets").findOne(
          {
            _id: asset.assetId,
            ownerId: p.ownerId,
            state: "ready",
            originalAssetId: null,
            sha256: asset.sha256,
            attachments: reused._id,
            width: p.creativeConfigSnapshot.canvas.width,
            height: p.creativeConfigSnapshot.canvas.height,
            mime: p.creativeConfigSnapshot.canvas.mime,
          },
          { session },
        ))
      )
        throw bookletConflict(
          "Pause: the accepted source original is unavailable.",
        );
    }
    return;
  }
  if (!["reference", "page-image"].includes(value.content.kind)) {
    if (
      artifact.currentRevisionId &&
      (story || value.content.kind === "style")
    ) {
      const category = story ? "story" : "style";
      if (
        !(await db.collection("consumptionAllocations").findOne(
          {
            orderId: p.orderId,
            chargeId: p.revisionChargeId,
            category,
            revoked: false,
          },
          { session },
        ))
      )
        throw bookletConflict(
          "Add a revision allocation: changed creative content requires one.",
        );
    }
    return;
  }
  const op = await db.collection<Generation>("bookletGenerations").findOne(
    {
      _id: value.provenance.operationId,
      productionId: p._id,
      ownerId: p.ownerId,
      artifactId: value.artifactId,
      state: { $in: ["authorized", "unknown"] },
    },
    { session },
  );
  if (!op || fingerprint(op.sources) !== fingerprint(value.sources))
    throw bookletConflict(
      "Match the image result to the authorized generation and exact sources: it differs.",
    );
  if (op.runId !== value.provenance.runId) {
    // Keep the generation's original Run immutable. A later active Run may
    // attach its retained bytes only after the old paid workflow was released
    // through verified termination, never while that writer could still run.
    const origin = await db.collection<AiJob>("aiJobs").findOne(
      {
        _id: op.runId,
        uid: p.ownerId,
        "consumption.orderId": p.orderId,
        "run.target.adapter": "booklet",
        "run.target.id": p._id,
      },
      { session },
    );
    if (
      !origin?.consumption ||
      !(await db.collection("consumptionWorkflows").findOne(
        {
          _id: origin.consumption.workflowId as never,
          uid: p.ownerId,
          orderId: p.orderId,
          jobId: origin._id,
          state: "finished",
        },
        { session },
      ))
    )
      throw bookletConflict(
        "Wait for verified termination of the original generation Run: recovery requires it.",
      );
  }
  if (value.assets.length !== 1)
    throw bookletConflict(
      "Use exactly one retained original: image revisions require it.",
    );
  for (const asset of value.assets) {
    const retained = await db.collection<BookletAsset>("bookletAssets").findOne(
      {
        _id: asset.assetId,
        productionId: p._id,
        ownerId: p.ownerId,
        operationId: op._id,
        state: "ready",
        originalAssetId: null,
        sha256: asset.sha256,
      },
      { session },
    );
    if (!retained)
      throw bookletConflict(
        "Retain the complete original before attaching the revision.",
      );
    if (
      retained.width !== p.creativeConfigSnapshot.canvas.width ||
      retained.height !== p.creativeConfigSnapshot.canvas.height ||
      retained.mime !== p.creativeConfigSnapshot.canvas.mime
    )
      throw bookletConflict(
        "Match the original to the purchased canvas: it differs.",
      );
  }
}

export async function attachBookletAssets(
  db: Db,
  p: ProductionDocument,
  value: AppendInput,
  revisionId: string,
  session: ClientSession,
) {
  if (
    p.lifecycleState === "draft" ||
    !["reference", "page-image"].includes(value.content.kind)
  )
    return;
  const reused = await reusedRevision(db, p, value, session);
  for (const asset of value.assets)
    await db
      .collection<BookletAsset>("bookletAssets")
      .updateOne(
        { _id: asset.assetId, ownerId: p.ownerId, state: "ready" },
        { $addToSet: { attachments: revisionId }, $inc: { fence: 1 } },
        { session },
      );
  if (!reused)
    await db.collection<Generation>("bookletGenerations").updateOne(
      {
        _id: value.provenance.operationId,
        ownerId: p.ownerId,
        productionId: p._id,
      },
      { $set: { state: "succeeded", revisionId } },
      { session },
    );
}
