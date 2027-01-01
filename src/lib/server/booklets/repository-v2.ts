import "server-only";
import { BSON, type ClientSession, type Db } from "mongodb";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { uiPayloadSchema } from "../../contracts/runs";
import {
  bookletContentV2Schema,
  bookletRetryPolicySchema,
  bookletSourceV2Schema,
  bookletAssessmentV2Schema,
} from "../../../project/booklets/contracts-v2";
import { assetIdentitySchema } from "../../../project/booklets/contracts";
import {
  galleryOptions,
  turnFence,
  turnReferences,
  type BookletTurn,
} from "../../../project/booklets/turn-contract";
import type { CreditActor } from "../store/credit-types";
import { fingerprint } from "../foundation/canonical";
import { bookletRepository } from "./repository";
import { bookletContext, bookletConflict, bookletMissing } from "./context";
import {
  id,
  mutationSchema,
  type BookDocument,
  type Mutation,
  type ProductionDocument,
  subjectInputSchema,
  revisionDocumentSchema,
} from "./documents";
import {
  artifactKindV2Schema,
  productionV2Schema,
  revisionV2Schema,
  storedProductionSchema,
  type ProductionV2,
  type RevisionV2,
  workRegistrationV2Schema,
  workV2Schema,
  assessmentDocumentV2Schema,
  acceptanceDocumentV2Schema,
  reviewInputV2Schema,
  type WorkV2,
  type AssessmentV2,
  type AcceptanceV2,
  humanRequestInputV2Schema,
  humanRequestV2Schema,
  askedForInputAbout,
  failedBesideMade,
  keptContent,
  leftOutOfWhole,
  namedBeyondRevision,
  failedBeforeAnswers,
  onlyAskedForInput,
} from "./documents-v2";
import { bookletMedia, type BookletAsset } from "./media";
import type { AiJob } from "../ai/jobs";
import { isLiveManagerJob, liveManagerStatuses } from "./live-run";
import {
  bookletWorkUsageV2,
  bookletNativeCostsV2,
  bookletRunBoundsV2,
  bookletUsageFromCountersV2,
  countDispatchV2,
} from "./usage-v2";
import {
  requireCorrectionFindingV2,
  requireStoryAcceptedBeforeLock,
} from "./guards";
import { readAiModes } from "./ai-modes";
import {
  appPrepareEvidenceId,
  hasTrustedResult,
  recordCallOrigin,
  simulatedEvidenceId,
} from "./call-origins";
import { fakeResult } from "./fake-results";
import { prepareResult } from "./prepare-v2";
import {
  exchangeProduction,
  exchangeRead,
  exchangeSession,
  inExchangeCall,
  readImmutable,
  readImmutables,
  rememberImmutable,
} from "./session-db";
import {
  madeFromOlder,
  reviseAll,
  reviseFirst,
  revisionCategoryOf,
  stageLocked,
} from "./staleness-v2";

type CreateInput = Parameters<
  ReturnType<typeof bookletRepository>["createProduction"]
>[0];
type Receipt = {
  _id: string;
  ownerId: string;
  productionId: string;
  scope: string;
  key: string;
  inputHash: string;
  result: {
    id: string;
    version: number;
    checkpointVersion?: number;
    fence?: number;
    revisionId?: string;
    ordinal?: number;
    assessmentId?: string;
    acceptanceId?: string;
    // Finishing as is: the unreviewed artifacts it took.
    unreviewed?: string[];
    humanRequest?: z.infer<typeof humanRequestV2Schema>;
  };
  createdAt: Date;
};
type Details = Pick<
  Receipt["result"],
  "revisionId" | "ordinal" | "assessmentId" | "acceptanceId" | "humanRequest"
>;

export async function createBookletV2Indexes(db: Db) {
  await db
    .collection("bookletWork")
    .createIndex({ ownerId: 1, productionId: 1, callId: 1 }, { unique: true });
  await db
    .collection("bookletWork")
    .createIndex(
      { ownerId: 1, productionId: 1, actionKey: 1, retryOrdinal: 1 },
      { unique: true },
    );
  await db.collection("bookletWork").createIndex({
    ownerId: 1,
    productionId: 1,
    correctionRootId: 1,
    status: 1,
  });
  await db.collection("bookletWork").createIndex({
    status: 1,
    "reconciliation.nextAt": 1,
    "reconciliation.leaseUntil": 1,
  });
  await db.collection("bookletAssessments").createIndex({
    ownerId: 1,
    productionId: 1,
    "assessment.targetHash": 1,
    createdAt: 1,
  });
  await db
    .collection("bookletAssessments")
    .createIndex({ ownerId: 1, productionId: 1, "assessment.findings.id": 1 });
  await db
    .collection("bookletAcceptances")
    .createIndex({ ownerId: 1, productionId: 1, revisionId: 1, createdAt: 1 });
}

// Generic Run cards for a booklet turn, shown only outside the conversation
// (for example the generic Run page). The typed turn stays authoritative.
function turnFallbackCards(turn: BookletTurn) {
  const lines: string[] = [];
  const cards: {
    id: string;
    content: { type: string; version: number; data: unknown };
  }[] = [];
  for (const part of turn.parts) {
    if (part.type === "prose") lines.push(part.text);
    if (part.type === "milestone") lines.push(part.label);
    if (part.type === "overview")
      lines.push(
        part.title,
        ...part.facts.map((f) => `${f.label}: ${f.value}`),
      );
    if (part.type === "synopsis") lines.push(part.title, part.body);
    if (part.type === "character" || part.type === "location")
      lines.push(`${part.name}: ${part.description}`);
    if (part.type === "image") lines.push(part.alt);
    if (part.type === "approval")
      lines.push(`Approve ${part.subject}, or describe the changes you want.`);
    if (
      part.type === "question" ||
      part.type === "styles" ||
      part.type === "gallery"
    )
      // Questions asked together keep unique card IDs; a single question's stays "turn-question".
      cards.push({
        id: cards.length
          ? "turn-question-" + (cards.length + 1)
          : "turn-question",
        content: {
          type: "question",
          version: 1,
          data: {
            kind: part.type === "question" ? part.kind : "single",
            title: part.prompt,
            explanation: "",
            options: (part.type === "gallery"
              ? galleryOptions
              : part.options
            ).map((o) => ({ id: o.id, label: o.label })),
          },
        },
      });
  }
  const text = lines.join("\n\n");
  return [
    ...(text
      ? [
          {
            id: "turn-details",
            content: {
              type: "summary",
              version: 1,
              data: {
                title: "Details",
                body: text.length > 10000 ? text.slice(0, 9999) + "…" : text,
              },
            },
          },
        ]
      : []),
    ...cards,
  ];
}

// Explicit v2 entry point. Reuse v1 admission validation for newly created records
// inside the same transaction; no existing record is converted or exposed as v1.
/**
 * Drop sibling targets of the same multi-target revision from a saved revision's
 * sources so accepting one output never marks another madeFromOlder (#355).
 * An artifact keeps its own earlier revision as lineage.
 */
export function withoutSiblingSources<T extends { artifactId: string }>(
  sources: T[],
  artifactId: string,
  targetIds: readonly string[],
): T[] {
  if (targetIds.length <= 1) return sources;
  return sources.filter(
    (source) =>
      source.artifactId === artifactId ||
      !targetIds.includes(source.artifactId),
  );
}

/** The refusals below that say the work sent is already made and accepted: nothing is
 * left to do for its targets. The exchange reads it to keep them off the undrawn list. */
export const finishedWork =
  /already made this|^(Refused \w+: )?Continue to the next open step:/;

/** A correction task's identity: the production, the work's service, operation and targets, and the funding. */
export function correctionRootOf(
  productionId: string,
  row: Pick<WorkV2, "service" | "operation" | "targetIds">,
  funding: string,
) {
  return fingerprint([
    productionId,
    row.service,
    row.operation,
    [...row.targetIds].sort(),
    funding,
  ]);
}

/**
 * Whether the creator may be granted one more attempt for this failed step. One
 * predicate for the page's offer and for `authorizeRetry`, so the page never offers
 * a retry the command refuses. `newestCallId` is the latest attempt of the action;
 * the caller checks that the row kept its request. Observers mark an exhausted
 * failure not retryable, so the allowance, not that flag, decides; only the
 * Manager's own failures and step-limit stops are final.
 */
export function retryGrantable(
  p: Pick<ProductionV2, "_id" | "retryPolicy" | "revisionChargeId">,
  row: Pick<
    WorkV2,
    | "callId"
    | "status"
    | "service"
    | "operation"
    | "targetIds"
    | "category"
    | "retryOrdinal"
    | "correctionRootId"
    | "stop"
    | "retryAuthorization"
  >,
  newestCallId: string | null,
) {
  return (
    newestCallId === row.callId &&
    row.status === "failed" &&
    row.service !== "manager" &&
    row.stop === undefined &&
    row.retryOrdinal >= p.retryPolicy[row.category] &&
    !row.retryAuthorization &&
    row.correctionRootId ===
      correctionRootOf(p._id, row, p.revisionChargeId ?? "platform")
  );
}

/** Whether the checkpoint records a creator's change the app started (R06): data the
 * Manager also reads, never a decision about what to ask. */
function changeRecorded(p: Pick<ProductionV2, "checkpoint">) {
  const asked = (p.checkpoint as { humanInteraction?: unknown } | null)
    ?.humanInteraction;
  return (
    !!asked &&
    typeof asked === "object" &&
    (asked as { change?: unknown }).change !== undefined
  );
}

const correctionsUsedUp =
  "Ask the creator what to do with this item: its correction allowance is exhausted.";

export function bookletRepositoryV2(
  db: Db,
  actor: CreditActor,
  now = () => new Date(),
  options: { atomicMutations?: boolean } = {},
) {
  const base = bookletRepository(db, actor, { now });
  const context = bookletContext(db, actor, now);
  const productions = db.collection<ProductionV2>("bookletProductions");
  const mixedProductions = db.collection<ProductionV2 | ProductionDocument>(
    "bookletProductions",
  );
  const receipts = db.collection<Receipt>("bookletRepositoryWrites");
  const revisions = db.collection<RevisionV2>("bookletRevisions");
  const work = db.collection<WorkV2>("bookletWork");
  const assessments = db.collection<AssessmentV2>("bookletAssessments");
  const acceptances = db.collection<AcceptanceV2>("bookletAcceptances");
  const mutationInput = options.atomicMutations
    ? mutationSchema.extend({ fence: z.number().int().nonnegative().safe() })
    : mutationSchema;
  const ids = z.array(id).refine((v) => new Set(v).size === v.length);
  async function guardEvidence(
    p: ProductionV2,
    evidenceIds: string[],
    session: ClientSession,
  ) {
    for (const evidenceId of evidenceIds) {
      const observed = await work.findOne(
        { ownerId: actor.uid, productionId: p._id, evidenceIds: evidenceId },
        { session, projection: { _id: 1 } },
      );
      const assessment = observed
        ? null
        : await readImmutable<AssessmentV2>(
            db,
            "bookletAssessments",
            actor.uid,
            evidenceId,
            session,
          );
      if (!observed && assessment?.productionId !== p._id)
        throw bookletConflict(
          "Cite evidence from this production: the given evidence belongs elsewhere.",
        );
    }
  }
  function boundState(row: object) {
    if (BSON.calculateObjectSize(row) > 4 * 1024 * 1024)
      throw bookletConflict(
        "Retain large bodies in evidence storage: the Manager state exceeds its storage limit.",
      );
  }
  async function retryTime(
    row: Pick<WorkV2, "runId" | "productionId" | "retryOrdinal" | "updatedAt">,
    session: ClientSession,
    retryAfterMs = 0,
  ) {
    const job = await db.collection<AiJob>("aiJobs").findOne(
      {
        _id: row.runId,
        uid: actor.uid,
        "run.target.adapter": "booklet",
        "run.target.version": "2",
        "run.target.id": row.productionId,
      },
      {
        session,
        projection: { "run.retryBaseSeconds": 1, "run.retryMaxSeconds": 1 },
      },
    );
    const maximum = (job?.run?.retryMaxSeconds ?? 60) * 1000;
    const delay = Math.min(
      maximum,
      (job?.run?.retryBaseSeconds ?? 2) *
        1000 *
        2 ** Math.min(row.retryOrdinal, 30),
    );
    return new Date(
      row.updatedAt.getTime() +
        Math.max(delay, Math.min(retryAfterMs, maximum)),
    );
  }
  const correctionRoot = (
    p: ProductionV2,
    row: Pick<WorkV2, "service" | "operation" | "targetIds">,
    funding: string,
  ) => correctionRootOf(p._id, row, funding);
  const correctionLimit = (p: ProductionV2, family: "llm" | "image") =>
    family === "image"
      ? Math.min(1, p.creativeConfigSnapshot.repairLimitPerOutput)
      : 3;
  async function correctionFunding(
    p: ProductionV2,
    row: WorkV2,
    session: ClientSession,
  ) {
    for (const funding of new Set([
      p.revisionChargeId ?? "platform",
      "platform",
    ]))
      if (correctionRoot(p, row, funding) === row.correctionRootId)
        return funding;
    // Historical scopes remain readable after another customer-paid revision.
    // Resolve their existing immutable commerce receipt; no parallel budget ledger.
    for await (const charge of db
      .collection<{ _id: string }>("consumptionCharges")
      .find(
        { uid: actor.uid, orderId: p.orderId, kind: "revision" },
        { projection: { _id: 1 }, session },
      ))
      if (correctionRoot(p, row, charge._id) === row.correctionRootId)
        return charge._id;
    throw bookletConflict(
      "Pause: the correction funding identity is unavailable.",
    );
  }
  async function correctionHistory(
    p: ProductionV2,
    row: WorkV2,
    funding: string,
    session: ClientSession,
  ) {
    const history: WorkV2[] = [];
    for await (const previous of work.find(
      {
        ownerId: actor.uid,
        productionId: p._id,
        service: row.service,
        operation: row.operation,
        category: row.category,
        targetIds: { $in: row.targetIds },
        status: { $ne: "registered" },
      },
      { session },
    )) {
      if (previous.correctionRootId === correctionRoot(p, previous, funding))
        history.push(previous);
    }
    return history;
  }
  /** The Generate calls in `history` whose picture a request check discarded: a repair
   * image assessment that carries the prepared request's hash, from a review with
   * `constraints.checks: 2`, which only the exchange sends (revision 29's image reviews
   * carry the hash too, and their repair still asks for correction metadata). */
  async function discardedPictures(
    p: ProductionV2,
    history: WorkV2[],
    session: ClientSession,
  ) {
    const byHash = new Map<string, string>();
    for (const previous of history) {
      if (
        previous.service !== "image-executor" ||
        previous.operation !== "generate"
      )
        continue;
      const prepared = z
        .object({
          items: z
            .array(
              z.object({
                input: z.object({
                  prepared: z.object({ requestHash: z.string() }),
                }),
              }),
            )
            .length(1),
        })
        .safeParse(previous.requestPayload);
      if (prepared.success)
        byHash.set(
          prepared.data.items[0].input.prepared.requestHash,
          previous.callId,
        );
    }
    if (!byHash.size) return new Set<string>();
    const found = await assessments
      .find(
        {
          ownerId: actor.uid,
          productionId: p._id,
          "assessment.mode": "image",
          "assessment.requestHash": { $in: [...byHash.keys()] },
          "assessment.disposition": "repair",
        },
        { session, projection: { "assessment.requestHash": 1, callId: 1 } },
      )
      .toArray();
    if (!found.length) return new Set<string>();
    const checked = new Set(
      (
        await work
          .find(
            {
              ownerId: actor.uid,
              productionId: p._id,
              service: "quality-reviewer",
              callId: { $in: found.map((row) => row.callId) },
              "requestPayload.constraints.checks": 2,
            },
            { session, projection: { callId: 1 } },
          )
          .toArray()
      ).map((row) => row.callId),
    );
    return new Set(
      found
        .filter((row) => checked.has(row.callId))
        .map((row) => byHash.get(String(row.assessment.requestHash))!),
    );
  }
  function correctionActions(history: WorkV2[], targetId: string) {
    return new Set(
      history
        .filter((row) => row.correction && row.targetIds.includes(targetId))
        .map((row) => row.actionKey),
    );
  }
  async function activeManager(
    p: ProductionV2,
    runId: string,
    holderId: string,
    session: ClientSession,
  ) {
    if (p.lifecycleState === "in-progress") {
      const order = await context.entitled(p, session);
      const jobFilter = {
        _id: runId,
        uid: actor.uid,
        status: { $in: [...liveManagerStatuses] },
        cancelRequested: false,
        "run.target.adapter": "booklet",
        "run.target.version": "2",
        "run.target.id": p._id,
        "consumption.orderId": p.orderId,
        "consumption.workflowId": order.activeWorkflow,
      };
      const flowFilter = {
        _id: order.activeWorkflow as never,
        uid: actor.uid,
        orderId: p.orderId,
        state: "active",
        jobId: runId,
      };
      // Each read once per exchange transaction (#64): nothing inside an exchange
      // writes jobs or workflows (see exchangeRead). The checks below run every time.
      const job = await exchangeRead(
        db,
        "aiJobs",
        JSON.stringify(jobFilter),
        () => db.collection<AiJob>("aiJobs").findOne(jobFilter, { session }),
      );
      const flow = await exchangeRead(
        db,
        "consumptionWorkflows",
        JSON.stringify(flowFilter),
        () =>
          db
            .collection("consumptionWorkflows")
            .findOne(flowFilter, { session }),
      );
      if (
        !job ||
        !isLiveManagerJob(job) ||
        !flow ||
        holderId !== job._id ||
        job.run?.answerer
      )
        throw bookletConflict(
          "Pause: an active owned prepaid Manager Run is required.",
        );
    }
  }
  /** The revision charges whose scope bounds creative work now (R06): a list missing on
   * an older production reads as its `revisionChargeId` alone. */
  function scopeCharges(p: ProductionV2) {
    return (
      p.openRevisionChargeIds ??
      (p.revisionChargeId ? [p.revisionChargeId] : [])
    );
  }
  /** Each open charge's allocations, by charge, in the charges' order. */
  async function scopeAllocations(p: ProductionV2, session: ClientSession) {
    const charges = scopeCharges(p);
    if (!charges.length) return [];
    const rows = await db
      .collection("consumptionAllocations")
      .find(
        {
          orderId: p.orderId,
          ownerId: actor.uid,
          chargeId: { $in: charges },
          revoked: false,
        },
        { session },
      )
      .toArray();
    return charges.map((chargeId) => ({
      chargeId,
      allocations: rows.filter((row) => row.chargeId === chargeId),
    }));
  }
  /** The open charges whose work was accepted after they started: an acceptance of a
   * target in a charge's allocated category, made after its first allocation. */
  async function acceptedChanges(
    p: ProductionV2,
    scope: Awaited<ReturnType<typeof scopeAllocations>>,
    session: ClientSession,
  ) {
    const started = (charge: (typeof scope)[number]) =>
      charge.allocations
        .map((a) => new Date(String(a.createdAt)).getTime())
        .filter((t) => Number.isFinite(t))
        .sort((a, b) => a - b)[0];
    const times = scope.map(started).filter((t) => t !== undefined);
    if (!times.length) return new Set<string>();
    const rows = await acceptances
      .find(
        {
          ownerId: actor.uid,
          productionId: p._id,
          createdAt: { $gte: new Date(Math.min(...times)) },
        },
        { session, projection: { targetIds: 1, revisionId: 1, createdAt: 1 } },
      )
      .toArray();
    // The accepted artifact: named in targetIds, or (when they name only its subject,
    // which recordAcceptance also takes) the one whose accepted revision it is.
    const categoriesOf = (row: { targetIds: string[]; revisionId: string }) =>
      p.subjects.flatMap((subject) =>
        subject.artifacts
          .filter(
            (a) =>
              row.targetIds.includes(a.id) ||
              (row.targetIds.includes(subject.id) &&
                !!row.revisionId &&
                a.acceptedRevisionId === row.revisionId),
          )
          .map((a) => revisionCategoryOf(subject, a).category),
      );
    return new Set(
      scope
        .filter((charge) => {
          const from = started(charge);
          return (
            from !== undefined &&
            rows.some(
              (row) =>
                row.createdAt.getTime() >= from &&
                categoriesOf(row).some((category) =>
                  charge.allocations.some(
                    (a) => String(a.category) === category,
                  ),
                ),
            )
          );
        })
        .map((charge) => charge.chargeId),
    );
  }
  /** Before the book is assembled, ends the scope of each open charge whose allocated
   * categories include one of these (the change's work was shown or accepted). A change
   * names one category, so a charge holds one. The charge stays the funding identity. */
  async function endChangeScope(
    p: ProductionV2,
    categories: Set<string>,
    session: ClientSession,
  ) {
    if (p.currentManifestRevisionId !== null || !categories.size) return;
    const scope = await scopeAllocations(p, session);
    const open = scope
      .filter(
        (charge) =>
          !charge.allocations.some((a) => categories.has(String(a.category))),
      )
      .map((charge) => charge.chargeId);
    if (open.length < scope.length) p.openRevisionChargeIds = open;
  }
  /**
   * The artifacts among `artifactIds` whose current revision was made from an older
   * version of other work, with what it cites at an older revision. One command for the
   * revisions this exchange has not read yet (`readImmutables`).
   */
  async function olderWork(
    p: ProductionV2,
    artifactIds: string[],
    session: ClientSession,
    // The whole book: one command reading only the revisions' sources, not their content.
    { projected = false }: { projected?: boolean } = {},
  ) {
    const current = new Map(
      p.subjects
        .flatMap((subject) => subject.artifacts)
        .filter((a) => artifactIds.includes(a.id) && a.currentRevisionId)
        .map((a) => [String(a.currentRevisionId), a.id] as const),
    );
    const rows: Pick<RevisionV2, "_id" | "productionId" | "sources">[] =
      projected
        ? current.size
          ? await revisions
              .find(
                {
                  ownerId: actor.uid,
                  productionId: p._id,
                  _id: { $in: [...current.keys()] },
                },
                {
                  session,
                  projection: {
                    _id: 1,
                    productionId: 1,
                    "sources.artifactId": 1,
                    "sources.revisionId": 1,
                  },
                },
              )
              .toArray()
          : []
        : await readImmutables<RevisionV2>(
            db,
            "bookletRevisions",
            actor.uid,
            [...current.keys()],
            session,
          );
    const older = new Map<string, string[]>();
    for (const row of rows) {
      const artifactId = current.get(row._id);
      if (!artifactId || row.productionId !== p._id) continue;
      const from = madeFromOlder(p, { artifactId, sources: row.sources });
      if (from.length) older.set(artifactId, from);
    }
    // Book order, so a refusal names the same revision first every time.
    return new Map(
      [...current.values()].flatMap((id) =>
        older.has(id) ? [[id, older.get(id)!] as const] : [],
      ),
    );
  }
  /** The attempt that already made this work for the creator's current change: every
   * target was saved after that attempt began and is accepted. */
  async function changeAlreadyMade(
    p: ProductionV2,
    row: WorkV2,
    session: ClientSession,
  ) {
    if (
      row.correction ||
      !p.revisionChargeId ||
      p.currentManifestRevisionId !== null ||
      !changeRecorded(p)
    )
      return;
    const targets = p.subjects
      .flatMap((s) => s.artifacts)
      .filter((a) => row.targetIds.includes(a.id));
    const accepted = targets.flatMap((a) =>
      a.acceptedRevisionId && a.acceptedRevisionId === a.currentRevisionId
        ? [a.acceptedRevisionId]
        : [],
    );
    if (!accepted.length || accepted.length !== targets.length) return;
    const saved = await revisions
      .find(
        { _id: { $in: accepted }, ownerId: actor.uid, productionId: p._id },
        { session, projection: { createdAt: 1, revalidatedFrom: 1 } },
      )
      .toArray();
    // A revalidated revision keeps older content under a new date: nothing was made.
    if (
      saved.length !== accepted.length ||
      saved.some((revision) => revision.revalidatedFrom)
    )
      return;
    const history = await correctionHistory(
      p,
      row,
      p.revisionChargeId,
      session,
    );
    return history.find(
      (previous) =>
        previous.status === "succeeded" &&
        !onlyAskedForInput(previous.resultPayload) &&
        row.targetIds.every((id) => previous.targetIds.includes(id)) &&
        saved.every((revision) => revision.createdAt > previous.createdAt),
    );
  }
  /** Whether every character, place, sample or page a creator's change names was made
   * again since that change. A change's scope closes with the first one accepted, and the
   * others look accepted as they were. Its allocations name them: the checkpoint forgets a
   * change at the next question, and never holds one started in Book details. */
  async function changesMade(p: ProductionV2, session: ClientSession) {
    const asked = await db
      .collection("consumptionAllocations")
      .find(
        {
          ownerId: actor.uid,
          orderId: p.orderId,
          subjectId: { $ne: null },
          revoked: false,
        },
        { session, projection: { subjectId: 1, createdAt: 1 } },
      )
      .toArray();
    if (!asked.length) return true;
    const acceptedOf = (subjectId: unknown) =>
      p.subjects
        .filter((s) => s.id === subjectId)
        .flatMap((s) => s.artifacts.flatMap((a) => a.acceptedRevisionId ?? []));
    const saved = await revisions
      .find(
        {
          _id: { $in: asked.flatMap((a) => acceptedOf(a.subjectId)) },
          ownerId: actor.uid,
          productionId: p._id,
        },
        { session, projection: { createdAt: 1, revalidatedFrom: 1 } },
      )
      .toArray();
    return asked.every((a) => {
      const accepted = acceptedOf(a.subjectId);
      return saved.some(
        (r) =>
          accepted.includes(r._id) &&
          !r.revalidatedFrom &&
          r.createdAt > new Date(String(a.createdAt)),
      );
    });
  }
  /** Whether only the page list is left: every planned page has its accepted picture,
   * nothing waits for acceptance or was made from older work, and every creator's
   * change is finished. */
  const onlyPageListLeft = async (p: ProductionV2, session: ClientSession) => {
    const made = p.subjects
      .flatMap((s) => s.artifacts)
      .filter((a) => a.kind !== "book-manifest");
    const { storyPages, includeCover } = p.creativeConfigSnapshot;
    return (
      p.currentManifestRevisionId === null &&
      !scopeCharges(p).length &&
      made.every(
        (a) =>
          !!a.acceptedRevisionId &&
          a.acceptedRevisionId === a.currentRevisionId,
      ) &&
      made.filter((a) => a.kind === "page-image").length >=
        storyPages + (includeCover ? 1 : 0) &&
      !(
        await olderWork(
          p,
          made.map((a) => a.id),
          session,
          { projected: true },
        )
      ).size &&
      (await changesMade(p, session))
    );
  };
  // Told to revise later work when none was left, the Manager sent finished pages again
  // until the book paused (#251, staging 2026-12-27).
  const finishBook = (callId: string) =>
    `Finish the book: ${callId} already made this and every page is accepted. Revise nothing more; index and save the book-manifest next unless it is saved, then review it with whole_book.`;
  /** Whether a picture of a character, a place or the style has nothing after it yet:
   * no page is begun and, for the style, no character or place is drawn. Read from the
   * production alone. */
  const nothingLater = (p: ProductionV2, targetIds: string[]) => {
    const made = p.subjects.flatMap((s) =>
      s.artifacts
        .filter((a) => targetIds.includes(a.id))
        .map((a) => ({ id: s.id, of: s.kind, kind: a.kind })),
    );
    // Only what the creator named: other work remade on the way keeps the general answer.
    const change = (
      (p.checkpoint as Record<string, unknown> | null)?.humanInteraction as
        { change?: { category?: string; subjects?: string[] } } | undefined
    )?.change;
    const named = (m: { id: string; of: string }) =>
      m.of === "style-sample"
        ? change?.category === "style"
        : change?.category === "reference" && !!change.subjects?.includes(m.id);
    const later = made.some((m) => m.of === "style-sample")
      ? ["page", "character", "location"]
      : ["page"];
    return (
      made.length > 0 &&
      made.every((m) => m.kind === "reference" && named(m)) &&
      !p.subjects.some(
        (s) =>
          later.includes(s.kind) &&
          s.artifacts.some(
            (a) =>
              a.currentRevisionId !== null &&
              (s.kind === "page" || a.kind !== "description"),
          ),
      )
    );
  };
  // Told also to revise later work when none was begun, the Manager sent three finished
  // portraits again on every Continue (#251, staging 2026-12-28).
  const changeMade = async (
    p: ProductionV2,
    callId: string,
    targetIds: string[],
    session: ClientSession,
  ) =>
    nothingLater(p, targetIds)
      ? `Show the creator their change with request_human once all they named is made: ${callId} already made this and it is accepted. No later work is begun, so there is none to revise.`
      : (await onlyPageListLeft(p, session))
        ? finishBook(callId)
        : `Go on with the creator's change: ${callId} already made this and it is accepted. Revise the later work it touches, or show the change to the creator.`;
  async function guardCreativeTargets(
    p: ProductionV2,
    targetIds: string[],
    session: ClientSession,
    // Accepting a revision that already exists changes no content, so a locked stage
    // does not refuse it (#64, P7 journey 1: a roster saved and cited before the story
    // locked could never be accepted, and the book never completed).
    {
      lockedStagesOpen = false,
      textCorrection = false,
      dispatch,
    }: {
      lockedStagesOpen?: boolean;
      // A text dispatch or text revision (never a picture), for #251's rescue below.
      textCorrection?: boolean;
      // The work being dispatched, so a change already made is answered as done.
      dispatch?: WorkV2;
    } = {},
  ) {
    let scope = await scopeAllocations(p, session);
    let settled = false;
    for (const targetId of targetIds) {
      const subject = p.subjects.find((s) =>
        s.artifacts.some((a) => a.id === targetId),
      );
      const artifact = subject?.artifacts.find((a) => a.id === targetId);
      if (!subject || !artifact)
        throw bookletConflict(
          "Choose an available creative target: this one is unavailable.",
        );
      const { story, style, reference, category } = revisionCategoryOf(
        subject,
        artifact,
      );
      // Name the stage, so the Manager can tell which work stays open (#64, P7 journey 2).
      let locked = lockedStagesOpen
        ? null
        : story && p.stageLocks.story
          ? "story"
          : style && p.stageLocks.style
            ? "style"
            : reference && p.stageLocks.references
              ? "reference"
              : null;
      // Accepted work in a locked stage is kept, also when it was made from an older
      // version of other work (#309, owner decision 2026-12-23).
      // A revision made since the lock is still corrected until it is accepted: a review
      // of the revised cast found a defect, and its correction was refused as locked
      // (staging 2026-12-21, runs be7960dc and 2f79eaa2, paused twice).
      // #251 (Book A, moon-description): text work whose current revision is not the
      // accepted one (never accepted, or newer than the accepted one), even if saved
      // before the lock, may also be corrected: otherwise it can never be accepted and
      // the book never completes. Pictures keep the rule above; accepted work stays locked.
      if (
        locked &&
        artifact.currentRevisionId &&
        artifact.currentRevisionId !== artifact.acceptedRevisionId
      ) {
        if (textCorrection) locked = null;
        else {
          const lock =
            p.stageLocks[
              (locked === "reference"
                ? "references"
                : locked) as keyof ProductionV2["stageLocks"]
            ];
          const made = await revisions.findOne(
            {
              _id: artifact.currentRevisionId,
              ownerId: actor.uid,
              productionId: p._id,
            },
            { session, projection: { createdAt: 1 } },
          );
          if (lock && made && made.createdAt > lock.lockedAt) locked = null;
        }
      }
      if (locked) {
        // Said before the lock, which the Manager cannot fix: a creator's change sent
        // again after its stage locked paused the book until it could not go on
        // (#251, staging 2026-12-27).
        const made =
          dispatch && (await changeAlreadyMade(p, dispatch, session));
        throw bookletConflict(
          made
            ? await changeMade(p, made.callId, dispatch.targetIds, session)
            : `Choose a target in an open stage: the ${locked} stage is locked.`,
        );
      }
      if (!scope.length) continue;
      const inScope = () => {
        const allocated = scope.flatMap((charge) =>
          charge.allocations.filter((a) => a.category === category),
        );
        return allocated.some(
          (allocation) =>
            category === "story" ||
            allocation.subjectId === subject.id ||
            (artifact.kind === "style" &&
              p.subjects
                .filter((s) => s.kind === "style-sample")
                .every((s) => allocated.some((a) => a.subjectId === s.id))),
        );
      };
      // A change whose work was accepted before its scope could end that way (a book
      // changed before this release: staging 2026-12-21) ends now, read once per call.
      if (!inScope() && !settled && p.currentManifestRevisionId === null) {
        settled = true;
        const ended = await acceptedChanges(p, scope, session);
        if (ended.size) {
          scope = scope.filter((charge) => !ended.has(charge.chargeId));
          p.openRevisionChargeIds = scope.map((charge) => charge.chargeId);
          if (!scope.length) continue;
        }
      }
      if (!inScope()) {
        // Before the book is assembled, a creator's change ends when its work is shown
        // again (requestHuman); a finished book's change covers only what it names.
        // Neither is a pause: a Continue would meet the same refusal (staging 2026-12-21).
        const changed = [
          ...new Set(
            scope.flatMap((charge) =>
              charge.allocations.map((a) => String(a.category)),
            ),
          ),
        ].sort();
        throw bookletConflict(
          p.currentManifestRevisionId === null
            ? `Finish the creator's ${changed.join(" and ") || "requested"} change first: revise and accept its work; then other work can start.`
            : `Stay inside the creator's ${changed.join(" and ") || "requested"} change: this target is outside it. Finish the change, then complete the book.`,
        );
      }
    }
  }
  const indexArtifact = z.strictObject({
    subjectId: id,
    artifactId: id,
    kind: artifactKindV2Schema,
  });
  function insertSubject(
    p: ProductionV2,
    subject: z.infer<typeof subjectInputSchema>,
  ) {
    const limits = {
      book: 1,
      character: p.creativeConfigSnapshot.maxCharacters,
      location: p.creativeConfigSnapshot.maxLocations,
      "style-sample": p.creativeConfigSnapshot.styleSamples,
      page:
        p.creativeConfigSnapshot.storyPages +
        Number(p.creativeConfigSnapshot.includeCover),
    };
    const same = p.subjects.filter((s) => s.kind === subject.kind);
    // Name the subjects the book already has (staging 2026-12-21, run e9826d88: a cast
    // remade with new IDs was refused without them, and the Manager paused).
    if (same.length >= limits[subject.kind])
      throw bookletConflict(
        same.length && ["character", "location"].includes(subject.kind)
          ? `Use the ${subject.kind} subjects the book already has (${same
              .slice(0, 8)
              .map((s) => s.id)
              .join(
                ", ",
              )}${same.length > 8 ? ", …" : ""}): it holds at most ${limits[subject.kind]}, so "${subject.id}" cannot be added. If this remakes them, its result cannot be saved: send that work again as the only action of a decision; the app gives it these IDs to keep.`
          : "Reduce the subjects: their capacity is exceeded.",
      );
    if (
      subject.pageRole === "cover" &&
      (!p.creativeConfigSnapshot.includeCover ||
        p.subjects.some((s) => s.pageRole === "cover"))
    )
      throw bookletConflict("Reduce the covers: their capacity is exceeded.");
    if (
      subject.pageRole === "story" &&
      p.subjects.filter((s) => s.pageRole === "story").length >=
        p.creativeConfigSnapshot.storyPages
    )
      throw bookletConflict(
        "Reduce the story pages: their capacity is exceeded.",
      );
    p.subjects.push({ ...subject, artifacts: [] });
  }
  function insertArtifact(
    p: ProductionV2,
    entry: z.infer<typeof indexArtifact>,
  ) {
    const subject = p.subjects.find((s) => s.id === entry.subjectId);
    if (!subject) throw bookletMissing("subject", entry.subjectId);
    const kinds: Record<typeof subject.kind, readonly string[]> = {
      book: [
        "concept",
        "outline",
        "manuscript",
        "roster",
        "style",
        "book-layout",
        "book-manifest",
      ],
      character: ["description", "image-spec", "reference"],
      location: ["description", "image-spec", "reference"],
      "style-sample": ["image-spec", "reference"],
      page: ["page-spec", "page-image"],
    };
    if (!kinds[subject.kind].includes(entry.kind))
      throw bookletConflict(
        "Match the artifact to its subject's responsibility: they differ.",
      );
    if (subject.artifacts.some((artifact) => artifact.kind === entry.kind))
      throw bookletConflict(
        "Give the subject one artifact per responsibility: this one is duplicated.",
      );
    subject.artifacts.push({
      id: entry.artifactId,
      kind: entry.kind,
      currentRevisionId: null,
      acceptedRevisionId: null,
    });
  }
  async function owned(productionId: string, session: ClientSession) {
    return context.owned(id.parse(productionId), session, 2);
  }
  /** The versions these sources name, read in one command, by id. */
  async function citedRevisions(
    sources: { revisionId: string }[],
    session: ClientSession,
  ) {
    const rows = await readImmutables<RevisionV2>(
      db,
      "bookletRevisions",
      actor.uid,
      sources.map((source) => source.revisionId),
      session,
    );
    return new Map(rows.map((row) => [row._id, row]));
  }
  async function readRevision(
    p: ProductionV2,
    revisionId: string,
    session: ClientSession,
  ) {
    // Revisions never change once inserted, so a row is read by id once per exchange
    // transaction attempt, and one this exchange inserted is not read at all (#64).
    const found = await readImmutable<RevisionV2>(
      db,
      "bookletRevisions",
      actor.uid,
      id.parse(revisionId),
      session,
    );
    const row =
      found &&
      (found.productionId === p._id ||
        found.productionId === p.sourceProductionId)
        ? found
        : null;
    if (!row) throw bookletMissing("revision", revisionId);
    const source =
      row.productionId === p._id ? p : await owned(row.productionId, session);
    const artifact = source.subjects
      .find((s) => s.id === row.subjectId)
      ?.artifacts.find((a) => a.id === row.artifactId && a.kind === row.kind);
    if (source.bookletId !== p.bookletId || !artifact)
      throw bookletMissing("revision", revisionId);
    if (
      source._id !== p._id &&
      artifact.acceptedRevisionId !== row._id &&
      !(await revisions.findOne(
        { ownerId: actor.uid, productionId: p._id, revalidatedFrom: row._id },
        { session },
      ))
    )
      throw bookletConflict(
        "Select the predecessor revision before reusing it: it is not selected.",
      );
    return revisionV2Schema.parse(row);
  }
  function mutable(
    p: ProductionV2,
    expectedVersion: number,
    terminalMetadata = false,
  ) {
    if (
      p.version !== expectedVersion ||
      p.lifecycleState === "closed" ||
      (p.lifecycleState === "completed" && !terminalMetadata) ||
      (p.expiresAt && p.expiresAt <= now())
    )
      throw bookletConflict(
        "Read the context again and retry: the production changed or is not mutable.",
      );
  }
  function fenced(p: ProductionV2, value: Mutation, terminalMetadata = false) {
    mutable(p, value.expectedVersion, terminalMetadata);
    if (
      !p.mutationLease ||
      p.mutationLease.holderId !== value.holderId ||
      p.mutationLease.fence !== value.fence ||
      p.mutationLease.expiresAt <= now()
    )
      throw bookletConflict(
        "Retry with the current fence: the production mutation lease expired or changed.",
      );
  }
  /** The next version of `p`, checked as `save` writes it. */
  function advance(p: ProductionV2, previousVersion: number) {
    p.version = previousVersion + 1;
    p.updatedAt = now();
    productionV2Schema.parse(p);
    if (BSON.calculateObjectSize(p) > 1024 * 1024)
      throw bookletConflict(
        "Reduce the stored content: the production exceeds its storage limit.",
      );
  }
  async function write(
    p: ProductionV2,
    previousVersion: number,
    session: ClientSession,
  ) {
    const result = await productions.replaceOne(
      { _id: p._id, ownerId: actor.uid, version: previousVersion },
      p,
      { session },
    );
    if (result.modifiedCount !== 1)
      throw bookletConflict(
        "Read the context again and retry: the production changed.",
      );
  }
  async function save(
    p: ProductionV2,
    previousVersion: number,
    session: ClientSession,
  ) {
    advance(p, previousVersion);
    await write(p, previousVersion, session);
  }
  async function mutate(
    productionId: string,
    value: Mutation,
    method: string,
    input: unknown,
    effect: (
      p: ProductionV2,
      session: ClientSession,
    ) => void | Promise<void | Details>,
  ) {
    return context.transaction(async (session) => {
      const p = await owned(productionId, session);
      const terminalMetadata =
        method === "checkpoint" || method === "releaseLease";
      if (exchangeSession(db)) {
        // A booklet exchange (#64) holds one receipt and checks and advances the
        // fence once for all of its actions; each action still sees the record as
        // the previous one left it. Its saves stay in the exchange's copy, each one
        // checked and versioned; the record is written once, under the version check
        // of the version the database holds, at the transaction's end or before any
        // other operation on the production in its transaction.
        mutable(p, p.version, terminalMetadata);
        const before = p.version;
        const details = await effect(p, session);
        advance(p, before);
        exchangeProduction(db).stage(p, before, (staged, base) =>
          write(staged as ProductionV2, base, session),
        );
        if (method === "checkpoint") await exchangeProduction(db).close();
        const result = {
          ...details,
          id: p._id,
          version: p.version,
          checkpointVersion: p.checkpointVersion,
          ...(options.atomicMutations || method === "checkpoint"
            ? { fence: p.fenceCounter }
            : {}),
        };
        // A question is found through its receipt (the page, held replies and
        // human_response reads), so it keeps the receipt it has today.
        if (details && "humanRequest" in details)
          await receipts.insertOne(
            {
              _id: fingerprint([actor.uid, "production-v2", p._id, value.key]),
              ownerId: actor.uid,
              productionId: p._id,
              scope: "production-v2:" + p._id,
              key: value.key,
              inputHash: fingerprint({ method, input }),
              result,
              createdAt: now(),
            },
            { session },
          );
        return result;
      }
      const identity = fingerprint([
        actor.uid,
        "production-v2",
        p._id,
        value.key,
      ]);
      const inputHash = fingerprint({ method, input });
      const prior = await receipts.findOne({ _id: identity }, { session });
      if (prior) {
        if (prior.inputHash !== inputHash)
          throw bookletConflict(
            "Use a new mutationKey for changed content: this key was used with a different payload.",
          );
        return prior.result;
      }
      if (options.atomicMutations) {
        // Gateway mutations contain local database work only. Check and advance
        // the existing fence in this transaction, leaving no lease across calls.
        mutable(p, value.expectedVersion, terminalMetadata);
        if (
          p.fenceCounter !== value.fence ||
          (p.mutationLease && p.mutationLease.expiresAt > now())
        )
          throw bookletConflict(
            "Read the context again for a fresh fence: the fence changed or the production is leased.",
          );
        p.fenceCounter++;
        p.mutationLease = null;
      } else {
        fenced(p, value, terminalMetadata);
      }
      const details = await effect(p, session);
      await save(p, value.expectedVersion, session);
      const result = {
        ...details,
        id: p._id,
        version: p.version,
        checkpointVersion: p.checkpointVersion,
        ...(options.atomicMutations || method === "checkpoint"
          ? { fence: options.atomicMutations ? p.fenceCounter : value.fence }
          : {}),
      };
      await receipts.insertOne(
        {
          _id: identity,
          ownerId: actor.uid,
          productionId: p._id,
          scope: "production-v2:" + p._id,
          key: value.key,
          inputHash,
          result,
          createdAt: now(),
        },
        { session },
      );
      return result;
    });
  }
  /** The kinds a finished book shows; finishing as is never takes them unreviewed. */
  const shownKinds = new Set(["book-manifest", "book-layout", "page-image"]);
  /**
   * Completion's dependency walk: every source the manifest depends on is accepted, the
   * layout matches the purchased structure and each page has its original. `asIs` also
   * takes unreviewed current revisions of work the reader never shows; it returns them.
   * Accepted work in a locked stage is kept with the older versions it cites (#309).
   */
  async function completionWalk(
    p: ProductionV2,
    draft: RevisionV2,
    config: ProductionV2["creativeConfigSnapshot"],
    session: ClientSession,
    asIs = false,
  ) {
    const unaccepted = new Set<string>();
    const entries = new Map(
      p.subjects.flatMap((subject) =>
        subject.artifacts.map(
          (artifact) => [artifact.id, { subject, artifact }] as const,
        ),
      ),
    );
    if (
      entries.get(draft.artifactId)?.artifact.acceptedRevisionId !== draft._id
    )
      throw bookletConflict(
        "Read the context again and retry: the selected manifest changed before completion.",
      );
    const selected = new Map<string, RevisionV2>();
    // Each dependency with the artifact that cites it, so a refusal names both.
    const pending = draft.sources
      .filter((source) => source.artifactId !== draft.artifactId)
      .map((source) => ({
        ...source,
        citedBy: draft.artifactId,
        citedByRevision: draft._id,
      }));
    // The walk ends at the accepted versions: they are read together, not one each.
    const cited = await citedRevisions(
      [
        ...pending,
        ...[...entries.values()].flatMap(({ artifact }) =>
          artifact.acceptedRevisionId
            ? [{ revisionId: artifact.acceptedRevisionId }]
            : [],
        ),
      ],
      session,
    );
    while (pending.length) {
      const source = pending.pop()!;
      const entry = entries.get(source.artifactId);
      // Finishing as is (owner decision 2026-12-22) also takes a current revision
      // nobody reviewed, of work the reader never shows: not the manifest, the layout
      // or a page picture. Work replaced since stays refused.
      const unreviewed =
        asIs &&
        !!entry &&
        entry.artifact.currentRevisionId === source.revisionId &&
        !shownKinds.has(entry.artifact.kind);
      if (unreviewed && entry.artifact.acceptedRevisionId !== source.revisionId)
        unaccepted.add(source.artifactId);
      // Accepted work in a locked stage is kept, so an older version it cites is taken,
      // unless the cited work was never accepted.
      const citing = entries.get(source.citedBy);
      const citingKept =
        !!citing &&
        citing.artifact.acceptedRevisionId === source.citedByRevision &&
        stageLocked(p.stageLocks, citing.subject, citing.artifact);
      const kept =
        citingKept &&
        !!entry?.artifact.acceptedRevisionId &&
        entry.artifact.currentRevisionId !== source.revisionId &&
        entry.artifact.acceptedRevisionId !== source.revisionId;
      if (
        !unreviewed &&
        !kept &&
        entry?.artifact.acceptedRevisionId !== source.revisionId
      )
        // Name the artifact and why, so the Manager can act on it (#251:
        // an unnamed refusal led it to re-save the manifest and pause). The lock forbids
        // revising kept work, so its never-accepted source is accepted instead.
        throw bookletConflict(
          !entry
            ? `Revise ${source.citedBy} first: it cites ${source.artifactId}, which this book does not have.`
            : entry.artifact.currentRevisionId === source.revisionId ||
                (citingKept && !entry.artifact.acceptedRevisionId)
              ? `Review and accept ${source.artifactId} first: ${source.citedBy} was made from it and it is not accepted yet. Then complete again.`
              : reviseFirst(source.citedBy, [source.artifactId]),
        );
      // Another version (kept, or not accepted yet): read with the rest still to check.
      if (!cited.has(source.revisionId))
        for (const [key, row] of await citedRevisions(
          [source, ...pending].filter((next) => !cited.has(next.revisionId)),
          session,
        ))
          cited.set(key, row);
      const row = cited.get(source.revisionId);
      if (
        !entry ||
        !row ||
        row.productionId !== p._id ||
        row.contentHash !== source.contentHash ||
        row.artifactId !== source.artifactId ||
        row.kind !== entry.artifact.kind ||
        row.subjectId !== entry.subject.id
      )
        throw bookletConflict(
          "Match the manifest dependency identity to its owned revision: it differs.",
        );
      // A kept older version is history: never selected (an old layout or picture could be
      // chosen below), and its own sources are not followed.
      if (kept || selected.has(row._id)) continue;
      selected.set(row._id, row);
      // Same-artifact predecessor sources are historical lineage, not current dependencies.
      pending.push(
        ...row.sources
          .filter((dependency) => dependency.artifactId !== row.artifactId)
          .map((dependency) => ({
            ...dependency,
            citedBy: row.artifactId,
            citedByRevision: row._id,
          })),
      );
    }
    const layout = [...selected.values()].find(
      (row) => row.content.kind === "book-layout",
    );
    const manifest = draft.content;
    if (
      manifest.kind !== "book-manifest" ||
      layout?.content.kind !== "book-layout" ||
      layout.content.canvas.width !== config.canvas.width ||
      layout.content.canvas.height !== config.canvas.height ||
      layout.content.direction !== p.brief.language.direction ||
      fingerprint(layout.content.pages.map((page) => page.id)) !==
        fingerprint(manifest.pages.map((page) => page.pageId)) ||
      layout.content.pages.filter((page) => page.role === "story").length !==
        config.storyPages ||
      layout.content.pages.filter((page) => page.role === "cover").length !==
        Number(config.includeCover) ||
      layout.content.pages.some(
        (page) =>
          page.panels.length > config.maxPanelsPerPage ||
          !p.subjects.some(
            (subject) =>
              subject.id === page.id &&
              subject.kind === "page" &&
              subject.pageRole === page.role,
          ),
      )
    )
      throw bookletConflict(
        "Match the manifest to the purchased structure: its order, layout, roles, canvas or panel capacity differs.",
      );
    for (const page of manifest.pages) {
      const image = [...selected.values()].find(
        (row) =>
          row.subjectId === page.pageId && row.content.kind === "page-image",
      );
      if (image?.content.kind !== "page-image")
        throw bookletConflict(
          "Select an original revision for every manifest page: one has none.",
        );
      const original = image.content.asset;
      if (
        original.assetId !== page.assetId ||
        !draft.assets.some(
          (asset) =>
            asset.assetId === page.assetId && asset.sha256 === original.sha256,
        )
      )
        throw bookletConflict(
          "Match the manifest page to its selected original revision: it differs.",
        );
    }
    if (
      await work.findOne(
        {
          ownerId: actor.uid,
          productionId: p._id,
          category: { $in: ["paidLlm", "paidImage"] },
          status: { $in: ["dispatching", "unknown"] },
        },
        { session, projection: { _id: 1 } },
      )
    )
      throw bookletConflict(
        "Reconcile unresolved paid work before completion.",
      );
    return [...unaccepted];
  }
  /** Completion's original bytes: unchanged, with the purchased canvas and format. */
  async function verifyOriginals(
    productionId: string,
    draft: RevisionV2,
    config: ProductionV2["creativeConfigSnapshot"],
  ) {
    if (draft.content.kind !== "book-manifest")
      throw bookletConflict("Correct the manifest: it is invalid.");
    // Verify unchanged original bytes outside the short metadata transaction.
    for (const page of draft.content.pages) {
      const original = (
        await bookletMedia(db, actor, { documentVersion: 2 }).read(
          productionId,
          page.assetId,
        )
      ).asset;
      if (
        original.originalAssetId ||
        !draft.assets.some(
          (asset) =>
            asset.assetId === page.assetId && asset.sha256 === original.sha256,
        ) ||
        original.width !== config.canvas.width ||
        original.height !== config.canvas.height ||
        original.mime !== config.canvas.mime
      )
        throw bookletConflict(
          "Use exact original bytes with the purchased canvas and format: the manifest's differ.",
        );
    }
  }
  /** The selected manifest of an unfinished book, with every purchased page. */
  function completable(p: ProductionV2, draft: RevisionV2 | null) {
    const artifact = p.subjects
      .flatMap((subject) => subject.artifacts)
      .find((artifact) => artifact.id === draft?.artifactId);
    if (
      !draft ||
      p.lifecycleState !== "in-progress" ||
      draft.content.kind !== "book-manifest" ||
      artifact?.acceptedRevisionId !== draft._id
    )
      throw bookletConflict(
        "Select the immutable manifest before completing: completion requires it.",
      );
    if (
      draft.content.pages.length !==
      p.creativeConfigSnapshot.storyPages +
        Number(p.creativeConfigSnapshot.includeCover)
    )
      throw bookletConflict(
        "Include every purchased page in the manifest: some are missing.",
      );
    return draft;
  }
  return {
    async createProduction(
      input: CreateInput,
      rawRetryPolicy: z.input<typeof bookletRetryPolicySchema> = {},
      // Snapshotted like the retry policy but outside creationHash: a repeated creation
      // request must not conflict when the policy changed between the two.
      snapshot: { imageChecks?: 1 | 2 } = {},
    ) {
      const retryPolicy = bookletRetryPolicySchema.parse(rawRetryPolicy);
      const creationHash = fingerprint(
        JSON.parse(JSON.stringify({ input, retryPolicy })),
      );
      return context.transaction(async (session) => {
        const existing = await productions.findOne(
          { _id: id.parse(input.id) },
          { session },
        );
        if (existing) {
          const p = await owned(input.id, session);
          if (p.creationHash !== creationHash)
            throw bookletConflict(
              "Use a new key for changed creation content: this key was used with a different payload.",
            );
          return { id: p._id, version: p.version };
        }
        if (input.sourceProductionId) {
          const source = await mixedProductions.findOne(
            { _id: input.sourceProductionId, ownerId: actor.uid },
            { session },
          );
          if (
            !source ||
            source.bookletId !== input.bookletId ||
            source._id === input.id
          )
            throw bookletMissing();
          storedProductionSchema.parse(source);
          // Checked in this transaction: overlapping requests can all pass an
          // earlier check, but only one may replace the current version.
          const book = await db
            .collection<BookDocument>("bookletBooks")
            .findOne(
              {
                _id: source.bookletId,
                ownerId: actor.uid,
                "deletion.deletedAt": null,
              },
              { session },
            );
          if (!book) throw bookletMissing();
          if (book.currentProductionId !== source._id)
            throw bookletConflict(
              "Start the new version from the latest finished version: this is not it.",
            );
        }
        // Source ownership was checked with the mixed reader above. V1 validation
        // supplies order/package/brief checks without interpreting a v2 predecessor.
        const { sourceProductionId, ...creation } = input;
        await base.createProduction(creation, session);
        const created = await productions.findOne(
          { _id: input.id, ownerId: actor.uid },
          { session },
        );
        if (!created) throw bookletMissing();
        const p = productionV2Schema.parse({
          ...created,
          documentVersion: 2,
          sourceProductionId: sourceProductionId ?? null,
          creationHash,
          retryPolicy,
          imageChecks: snapshot.imageChecks ?? 1,
          discardedImages: 0,
          checkpointVersion: 0,
          checkpoint: null,
        });
        const result = await mixedProductions.replaceOne(
          { _id: p._id, ownerId: actor.uid, documentVersion: 1 },
          p,
          { session },
        );
        if (result.modifiedCount !== 1)
          throw bookletConflict("Retry: the production creation changed.");
        return { id: p._id, version: p.version };
      });
    },
    getProduction(productionId: string) {
      return context.transaction((session) => owned(productionId, session));
    },
    getWork(productionId: string, callId: string) {
      return context.transaction(async (session) => {
        const p = await owned(productionId, session);
        const row = await work.findOne(
          { ownerId: actor.uid, productionId: p._id, callId: id.parse(callId) },
          { session },
        );
        if (!row) throw bookletMissing("work callId", callId);
        return workV2Schema.parse(row);
      });
    },
    // Authenticated application control only; never exposed to Manager as an MCP
    // action. One user click permits one additional attempt after automatic limits.
    authorizeRetry(productionId: string, raw: { callId: string; key: string }) {
      const value = z.strictObject({ callId: id, key: id }).parse(raw);
      return context.transaction(async (session) => {
        const p = await owned(productionId, session);
        const identity = fingerprint([
          actor.uid,
          "retry-authorization-v2",
          p._id,
          value.key,
        ]);
        const inputHash = fingerprint(value);
        const prior = await receipts.findOne({ _id: identity }, { session });
        if (prior) {
          if (prior.inputHash !== inputHash)
            throw bookletConflict("Pause: the retry authorization changed.");
          return prior.result;
        }
        if (
          p.lifecycleState !== "in-progress" ||
          (p.expiresAt && p.expiresAt <= now())
        )
          throw bookletConflict(
            "Choose unfinished entitled work: only that can be retried.",
          );
        await context.entitled(p, session);
        const rawWork = await work.findOne(
          { ownerId: actor.uid, productionId: p._id, callId: value.callId },
          { session },
        );
        if (!rawWork) throw bookletMissing("work callId", value.callId);
        const row = workV2Schema.parse(rawWork);
        const latest = await work.findOne(
          { ownerId: actor.uid, productionId: p._id, actionKey: row.actionKey },
          { session, sort: { retryOrdinal: -1 } },
        );
        if (
          !retryGrantable(p, row, latest?.callId ?? null) ||
          row.requestPayload === undefined
        )
          throw bookletConflict(
            "Retry requires the latest confirmed retriable failure after automatic allowance exhaustion.",
          );
        const result = { id: row.callId, version: p.version };
        const timestamp = now();
        const updated = await work.updateOne(
          {
            _id: row._id,
            ownerId: actor.uid,
            productionId: p._id,
            status: "failed",
            retryAuthorization: { $exists: false },
          },
          {
            $set: {
              // The grant makes the failure retryable again for exactly one attempt.
              retryable: true,
              retryAuthorization: {
                key: value.key,
                authorizedAt: timestamp,
                consumedByCallId: null,
              },
            },
          },
          { session },
        );
        if (!updated.modifiedCount)
          throw bookletConflict("Retry authorization changed.");
        await receipts.insertOne(
          {
            _id: identity,
            ownerId: actor.uid,
            productionId: p._id,
            scope: "production-v2-retry:" + p._id,
            key: value.key,
            inputHash,
            result,
            createdAt: timestamp,
          },
          { session },
        );
        await db.collection("auditEvents").insertOne(
          {
            _id: identity as never,
            event: "booklet-action-retry-authorized",
            actorUid: actor.uid,
            productionId: p._id,
            callId: row.callId,
            runId: row.runId,
            category: row.category,
            retryOrdinal: row.retryOrdinal,
            timestamp,
          },
          { session },
        );
        return result;
      });
    },
    getCorrection(productionId: string, rootId: string) {
      return context.transaction(async (session) => {
        const p = await owned(productionId, session);
        const row = await work.findOne(
          {
            ownerId: actor.uid,
            productionId: p._id,
            correctionRootId: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .parse(rootId),
          },
          { session },
        );
        if (!row) throw bookletMissing("correction rootId", rootId);
        const family =
          row.category === "paidImage" || row.service === "image-executor"
            ? "image"
            : "llm";
        const funding = await correctionFunding(p, row, session);
        const history = await correctionHistory(p, row, funding, session);
        return {
          rootId,
          family,
          targetIds: row.targetIds,
          used: Math.max(
            0,
            ...row.targetIds.map(
              (targetId) => correctionActions(history, targetId).size,
            ),
          ),
          limit: correctionLimit(p, family),
        };
      });
    },
    /** Read-only batch of correction summaries for the already-loaded production (#271).
     * Avoids one transaction and one full-payload work scan per root on late turns. */
    async getCorrections(p: ProductionV2, rootIds: string[]) {
      if (!rootIds.length) return [];
      const parsed = rootIds.map((rootId) =>
        z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .parse(rootId),
      );
      const projection = {
        _id: 0,
        correction: 1,
        targetIds: 1,
        actionKey: 1,
        correctionRootId: 1,
        service: 1,
        operation: 1,
        category: 1,
      } as const;
      const rows = await work
        .find(
          {
            ownerId: actor.uid,
            productionId: p._id,
            correctionRootId: { $in: parsed },
          },
          { projection },
        )
        .toArray();
      const byRoot = new Map<string, WorkV2>();
      for (const row of rows)
        if (!byRoot.has(row.correctionRootId))
          byRoot.set(row.correctionRootId, row);
      const ordered = parsed.map((rootId) => {
        const row = byRoot.get(rootId);
        if (!row) throw bookletMissing("correction rootId", rootId);
        return { rootId, row };
      });
      const defaultFundings = [
        ...new Set([p.revisionChargeId ?? "platform", "platform"]),
      ];
      let charges: string[] | undefined;
      const resolved: { rootId: string; row: WorkV2; funding: string }[] = [];
      for (const { rootId, row } of ordered) {
        let funding = defaultFundings.find(
          (candidate) => correctionRoot(p, row, candidate) === rootId,
        );
        if (!funding) {
          if (!charges) {
            charges = (
              await db
                .collection<{ _id: string }>("consumptionCharges")
                .find(
                  { uid: actor.uid, orderId: p.orderId, kind: "revision" },
                  { projection: { _id: 1 } },
                )
                .toArray()
            ).map((charge) => charge._id);
          }
          funding = charges.find(
            (candidate) => correctionRoot(p, row, candidate) === rootId,
          );
        }
        if (!funding)
          throw bookletConflict(
            "Pause: the correction funding identity is unavailable.",
          );
        resolved.push({ rootId, row, funding });
      }
      const allTargetIds = [
        ...new Set(resolved.flatMap(({ row }) => row.targetIds)),
      ];
      const candidates = allTargetIds.length
        ? await work
            .find(
              {
                ownerId: actor.uid,
                productionId: p._id,
                targetIds: { $in: allTargetIds },
                status: { $ne: "registered" },
              },
              { projection },
            )
            .toArray()
        : [];
      return resolved.map(({ rootId, row, funding }) => {
        const family =
          row.category === "paidImage" || row.service === "image-executor"
            ? "image"
            : "llm";
        const targetSet = new Set(row.targetIds);
        const history = candidates.filter(
          (previous) =>
            previous.service === row.service &&
            previous.operation === row.operation &&
            previous.category === row.category &&
            previous.targetIds.some((targetId) => targetSet.has(targetId)) &&
            previous.correctionRootId === correctionRoot(p, previous, funding),
        );
        return {
          rootId,
          family,
          targetIds: row.targetIds,
          used: Math.max(
            0,
            ...row.targetIds.map(
              (targetId) => correctionActions(history, targetId).size,
            ),
          ),
          limit: correctionLimit(p, family),
        };
      });
    },
    registerWork(
      productionId: string,
      input: Mutation & z.input<typeof workRegistrationV2Schema>,
    ) {
      const value = mutationInput
        .extend(workRegistrationV2Schema.shape)
        .parse(input);
      return mutate(
        productionId,
        value,
        "registerWork",
        value,
        async (p, session) => {
          await activeManager(p, value.runId, value.holderId, session);
          if (
            value.requestPayload !== undefined &&
            fingerprint(value.requestPayload) !== value.requestHash
          )
            throw bookletConflict(
              "Pause: the stored request differs from its hash.",
            );
          const expectedCategory =
            value.service === "image-executor"
              ? value.operation === "prepare"
                ? "nonPaid"
                : "paidImage"
              : value.service === "manager" && value.operation !== "reason"
                ? "nonPaid"
                : "paidLlm";
          if (value.category !== expectedCategory)
            throw bookletConflict(
              "Match the work category to its bound service: they differ.",
            );
          if (
            value.service === "quality-reviewer" &&
            (!value.reviewScope || !value.targetIds.length)
          )
            throw bookletConflict(
              "Review work requires explicit target scope.",
            );
          const registration = {
            callId: value.callId,
            runId: value.runId,
            actionKey: value.actionKey,
            requestHash: value.requestHash,
            ...(value.requestPayload === undefined
              ? {}
              : { requestPayload: value.requestPayload }),
            service: value.service,
            operation: value.operation,
            targetIds: value.targetIds,
            sources: value.sources,
            category: value.category,
            retryOf: value.retryOf,
            reviewScope: value.reviewScope,
            correction: value.correction,
          };
          const correctionRootId = correctionRoot(
            p,
            value,
            p.revisionChargeId ?? "platform",
          );
          const targets = new Set(
            p.subjects.flatMap((s) => [s.id, ...s.artifacts.map((a) => a.id)]),
          );
          if (value.targetIds.some((target) => !targets.has(target)))
            throw bookletConflict(
              "Register the work target first: it is not registered.",
            );
          const cited = await citedRevisions(value.sources, session);
          for (const source of value.sources) {
            const row = cited.get(source.revisionId);
            if (
              !row ||
              row.productionId !== p._id ||
              row.artifactId !== source.artifactId ||
              row.contentHash !== source.contentHash
            )
              throw bookletConflict(
                "Cite the registered source identity: the work source differs.",
              );
          }
          // The same read finds work this callId already names: the Manager's context lists
          // only recent work, so a reused callId reaches here (real journey 2), and its
          // insert would otherwise fail inside the transaction as an unexplained app error.
          const workId = fingerprint([actor.uid, p._id, value.callId]);
          const related = await work
            .find(
              {
                ownerId: actor.uid,
                productionId: p._id,
                $or: [{ actionKey: value.actionKey }, { _id: workId }],
              },
              { session },
            )
            .toArray();
          const named = related.find(
            (row) =>
              row._id === workId &&
              (row.actionKey !== value.actionKey ||
                value.retryOf === value.callId),
          );
          if (named)
            throw bookletConflict(
              `Use a new callId for new work: ${value.callId} already names existing ${named.service} work (${named.status}).`,
            );
          const previousRaw =
            related
              .filter((row) => row.actionKey === value.actionKey)
              .sort((a, b) => b.retryOrdinal - a.retryOrdinal)[0] ?? null;
          const previous = previousRaw ? workV2Schema.parse(previousRaw) : null;
          if (previous) {
            // Name the existing work, so the Manager can reuse or reconcile it (real journey 2:
            // a repeat review of an unchanged picture paused on an unnamed "unresolved" work).
            // Work that only asked for input has no result to read: sent to look for one, the
            // Manager paused the book twice (staging 2026-12-22, run 24cc110d).
            const unresolved = async () => {
              if (
                previous.service !== "quality-reviewer" &&
                onlyAskedForInput(previous.resultPayload)
              )
                return bookletConflict(
                  `Ask the creator for what is missing: ${previous.callId} made nothing, it only asked for input, and this is the same request. Send it again only with something new in it, such as their answer in the item's instruction.`,
                );
              if (["succeeded", "partial"].includes(previous.status)) {
                if (previous.service === "quality-reviewer")
                  return bookletConflict(
                    `Read the existing result: this exact work already ran as ${previous.callId} (${previous.status}); use it instead of repeating it, or mark a deliberate repeat review with constraints.attempt.`,
                  );
                if (previous.status === "partial")
                  return bookletConflict(
                    `Send new work for unfinished targets only: ${previous.callId} (partial) already ran and has unfinished items; do not repeat the whole request.`,
                  );
                const opIds = new Set<string>([previous.callId]);
                if (
                  previous.service === "image-executor" &&
                  previous.operation === "prepare"
                ) {
                  // Pictures save under the generate call ID derived from prepare.callId,
                  // or under a later retry's call ID (exchange-generate-retry / retryOf).
                  // Read generate rows once and walk the retry graph in memory (no retryOf index).
                  const genId = fingerprint([
                    "exchange-generate",
                    previous.callId,
                  ]);
                  opIds.add(genId);
                  const genRows = await work
                    .find(
                      {
                        ownerId: actor.uid,
                        productionId: p._id,
                        service: "image-executor",
                        operation: "generate",
                      },
                      { session, projection: { callId: 1, retryOf: 1 } },
                    )
                    .toArray();
                  const byRetryOf = new Map<string, string[]>();
                  const allIds = new Set<string>();
                  for (const row of genRows) {
                    const id = String(row.callId);
                    allIds.add(id);
                    if (typeof row.retryOf === "string") {
                      const list = byRetryOf.get(row.retryOf) ?? [];
                      list.push(id);
                      byRetryOf.set(row.retryOf, list);
                    }
                  }
                  const frontier = [genId];
                  while (frontier.length && opIds.size < 25) {
                    const cur = frontier.shift()!;
                    const detRetry = fingerprint([
                      "exchange-generate-retry",
                      cur,
                    ]);
                    const candidates = [
                      ...(byRetryOf.get(cur) ?? []),
                      ...(allIds.has(detRetry) ? [detRetry] : []),
                    ];
                    for (const nextId of candidates) {
                      if (!opIds.has(nextId)) {
                        opIds.add(nextId);
                        frontier.push(nextId);
                      }
                    }
                  }
                }
                const savedRevs = await revisions
                  .find(
                    {
                      productionId: p._id,
                      ownerId: actor.uid,
                      "provenance.operationId": { $in: [...opIds] },
                    },
                    {
                      session,
                      projection: { _id: 1, artifactId: 1, ordinal: 1 },
                    },
                  )
                  .toArray();
                if (!savedRevs.length)
                  return bookletConflict(
                    `Save the existing result first: ${previous.callId} (succeeded) has no saved revision yet; do not repeat this request.`,
                  );
                const savedByArtifact = new Map<
                  string,
                  { ids: Set<string>; maxOrdinal: number }
                >();
                for (const r of savedRevs) {
                  const key = String(r.artifactId);
                  const entry = savedByArtifact.get(key) ?? {
                    ids: new Set<string>(),
                    maxOrdinal: -1,
                  };
                  entry.ids.add(String(r._id));
                  if (
                    typeof r.ordinal === "number" &&
                    r.ordinal > entry.maxOrdinal
                  )
                    entry.maxOrdinal = r.ordinal;
                  savedByArtifact.set(key, entry);
                }
                const artifacts = p.subjects.flatMap((s) => s.artifacts);
                // Fetch accepted revision ordinals only for targets that have a saved revision
                // from this call and a different acceptedRevisionId (avoids false "replaced"
                // when revising on top of an older accepted revision).
                const checkAcceptedIds = value.targetIds
                  .map((targetId) => {
                    const art = artifacts.find((a) => a.id === targetId);
                    const saved = savedByArtifact.get(targetId);
                    return art &&
                      saved &&
                      art.acceptedRevisionId &&
                      !saved.ids.has(art.acceptedRevisionId)
                      ? art.acceptedRevisionId
                      : null;
                  })
                  .filter((id): id is string => id !== null);
                const acceptedOrdinals = new Map<string, number>();
                if (checkAcceptedIds.length) {
                  const accDocs = await revisions
                    .find(
                      {
                        productionId: p._id,
                        ownerId: actor.uid,
                        _id: { $in: checkAcceptedIds as never },
                      },
                      { session, projection: { _id: 1, ordinal: 1 } },
                    )
                    .toArray();
                  for (const doc of accDocs) {
                    if (typeof doc.ordinal === "number")
                      acceptedOrdinals.set(String(doc._id), doc.ordinal);
                  }
                }
                const accepted: string[] = [];
                const replaced: string[] = [];
                const pending: string[] = [];
                for (const targetId of value.targetIds) {
                  const art = artifacts.find((a) => a.id === targetId);
                  const saved = savedByArtifact.get(targetId);
                  if (
                    art &&
                    art.acceptedRevisionId &&
                    saved?.ids.has(art.acceptedRevisionId) &&
                    art.currentRevisionId === art.acceptedRevisionId
                  )
                    accepted.push(targetId);
                  else if (
                    art &&
                    saved &&
                    art.acceptedRevisionId &&
                    !saved.ids.has(art.acceptedRevisionId) &&
                    (acceptedOrdinals.get(art.acceptedRevisionId) ?? -1) >
                      saved.maxOrdinal
                  )
                    replaced.push(targetId);
                  else pending.push(targetId);
                }
                const summary = [
                  ...(accepted.length
                    ? [`accepted current from it: ${accepted.join(", ")}`]
                    : []),
                  ...(replaced.length
                    ? [`replaced by newer accepted: ${replaced.join(", ")}`]
                    : []),
                ].join("; ");
                if (!pending.length && (accepted.length || replaced.length))
                  return bookletConflict(
                    `Continue to the next open step: ${previous.callId} (succeeded) already ran, and ${accepted.length && !replaced.length ? `${accepted.join(", ")} already ${accepted.length === 1 ? "has an accepted current version" : "have accepted current versions"} from it` : summary}.`,
                  );
                if (pending.length && (accepted.length || replaced.length))
                  return bookletConflict(
                    `Read the pending targets before continuing: ${previous.callId} (succeeded) already ran; ${summary}. Pending save, review, or acceptance: ${pending.join(", ")}.`,
                  );
                return bookletConflict(
                  `Review or accept the existing result: ${previous.callId} (succeeded) already ran for ${pending.length ? pending.join(", ") : "its targets"}, not yet accepted; do not repeat this request.`,
                );
              }
              return bookletConflict(
                `Reconcile existing work, or reuse it, before retrying: ${previous.callId} is ${previous.status}.`,
              );
            };
            // The app decides what is a retry: the same request as failed work retries it,
            // whatever retryOf says, and a changed request is new work (staging 2026-12-21,
            // run 87df544c: the prompt's "fix the request and retry" met refusals for a
            // changed request, and a fill released mid-book changed every pending retry's).
            if (previous.status !== "failed") throw await unresolved();
            // A retry is a new call: its callId cannot name the failed work again.
            if (related.some((row) => row._id === workId))
              throw bookletConflict(
                `Use a new callId for the retry: ${value.callId} already names the failed ${previous.service} work.`,
              );
            // An exhausted failure is stored not retryable, so the allowance is named
            // before the flag; the creator's grant makes it retryable again.
            if (
              previous.retryOrdinal >= p.retryPolicy[previous.category] &&
              (!previous.retryAuthorization ||
                previous.retryAuthorization.consumedByCallId !== null)
            )
              throw bookletConflict(
                `Pause: ${previous.callId} failed and its retry allowance is exhausted; the creator's Continue allows one more.`,
              );
            if (!previous.retryable) throw await unresolved();
            if (
              fingerprint([
                previous.service,
                previous.operation,
                previous.category,
                previous.targetIds,
                previous.sources,
                previous.reviewScope,
                previous.correction,
              ]) !==
              fingerprint([
                value.service,
                value.operation,
                value.category,
                value.targetIds,
                value.sources,
                value.reviewScope,
                value.correction,
              ])
            )
              throw bookletConflict(
                `Send it with ${previous.callId}'s correction and review scope, or change the request: it repeats that failed work's request with another scope.`,
              );
          }
          registration.retryOf = previous ? previous.callId : null;
          if (value.correction) {
            // A picture's correction is one image correction from its preparation through
            // its Generate, so both carry the image family.
            const family =
              value.category === "paidImage" ||
              value.service === "image-executor"
                ? "image"
                : "llm";
            if (
              value.service === "quality-reviewer" ||
              !value.targetIds.length ||
              value.correction.rootId !== correctionRootId ||
              value.correction.family !== family
            )
              throw bookletConflict(
                "Read the context again and retry: the correction task, target or funding identity changed.",
              );
            // Refused before it is registered: a correction registered past its allowance
            // could only pause the book at its dispatch (#251, decision 3). A picture's
            // preparation is counted by its Generate; a retry is the same attempt.
            if (!previous) {
              const paid = {
                ...value,
                ...(value.category === "nonPaid"
                  ? { operation: "generate", category: "paidImage" }
                  : {}),
              } as unknown as WorkV2;
              const history = await correctionHistory(
                p,
                paid,
                p.revisionChargeId ?? "platform",
                session,
              );
              if (
                value.targetIds.some(
                  (targetId) =>
                    correctionActions(history, targetId).size >=
                    correctionLimit(p, family),
                )
              )
                throw bookletConflict(correctionsUsedUp);
            }
            const coveredTargets = new Set<string>();
            for (const findingId of value.correction.findingIds) {
              if (value.requestPayload !== undefined) {
                const confirmed = await requireCorrectionFindingV2(
                  db,
                  p,
                  findingId,
                  value.targetIds,
                  value.sources,
                  session,
                );
                confirmed.targetIds.forEach((target) =>
                  coveredTargets.add(target),
                );
                continue;
              }
              const finding = await assessments.findOne(
                {
                  ownerId: actor.uid,
                  productionId: p._id,
                  "assessment.findings": {
                    $elemMatch: {
                      id: findingId,
                      classification: "confirmed",
                      targetId: { $in: value.targetIds },
                    },
                  },
                },
                { projection: { "assessment.findings": 1 }, session },
              );
              if (!finding)
                throw bookletConflict(
                  "Record confirmed findings for the scope first: the correction needs them.",
                );
              for (const item of finding.assessment.findings)
                if (
                  item.id === findingId &&
                  item.classification === "confirmed"
                )
                  coveredTargets.add(item.targetId);
            }
            if (value.targetIds.some((target) => !coveredTargets.has(target)))
              throw bookletConflict(
                "Record confirmed findings for every target first: the correction needs them.",
              );
          }
          if (previous?.retryAuthorization?.consumedByCallId === null) {
            const consumed = await work.updateOne(
              {
                _id: previous._id,
                ownerId: actor.uid,
                productionId: p._id,
                "retryAuthorization.consumedByCallId": null,
              },
              { $set: { "retryAuthorization.consumedByCallId": value.callId } },
              { session },
            );
            if (!consumed.modifiedCount)
              throw bookletConflict("Retry authorization already consumed.");
          }
          const row = workV2Schema.parse({
            ...registration,
            _id: workId,
            documentVersion: 2,
            ownerId: actor.uid,
            productionId: p._id,
            status: "registered",
            retryOrdinal: previous ? previous.retryOrdinal + 1 : 0,
            ...(previous
              ? {
                  retryNotBefore:
                    previous.retryNotBefore ??
                    (await retryTime(previous, session)),
                }
              : {}),
            correctionRootId,
            retryable: false,
            evidenceIds: [],
            createdAt: now(),
            updatedAt: now(),
          });
          boundState(row);
          await work.insertOne(row, { session });
        },
      );
    },
    dispatchWork(
      productionId: string,
      input: Mutation & {
        callId: string;
        requestHash: string;
        aiModeProtocol?: 1;
      },
    ) {
      const value = mutationInput
        .extend({
          callId: id,
          requestHash: z.string().regex(/^[a-f0-9]{64}$/),
          aiModeProtocol: z.literal(1).optional(),
        })
        .parse(input);
      return mutate(
        productionId,
        value,
        "dispatchWork",
        value,
        async (p, session) => {
          const row = await work.findOne(
            {
              ownerId: actor.uid,
              productionId: p._id,
              callId: value.callId,
              requestHash: value.requestHash,
              status: "registered",
            },
            { session },
          );
          if (!row)
            throw bookletConflict(
              "Read the context again: the work is already dispatched, changed or unresolved.",
            );
          await activeManager(p, value.holderId, value.holderId, session);
          // Only paid work is bounded, so non-paid work reads none of the totals (#64).
          // Inside an exchange the costs and bounds are read once per transaction (usage-v2).
          // D21 (#64 R3): an exchange checks the production's counters instead.
          if (row.category !== "nonPaid") {
            const counted = inExchangeCall(db)
              ? bookletUsageFromCountersV2(p)
              : null;
            const usage =
              counted?.workAttempts ??
              (await bookletWorkUsageV2(db, p, session));
            const costs =
              counted?.costs ?? (await bookletNativeCostsV2(db, p, session));
            const bounds =
              counted?.execution ?? (await bookletRunBoundsV2(db, p, session));
            const limits = p.creativeConfigSnapshot.execution;
            if (
              (row.category === "paidLlm" &&
                usage.paidLlm >= limits.maxTextCalls) ||
              (row.category === "paidImage" &&
                usage.paidImage >= limits.maxImageCalls) ||
              costs.overCeiling ||
              bounds.overLimit
            )
              throw bookletConflict(
                "Pause: the production call or spending ceiling is reached, or the native execution bound is exhausted.",
              );
          }
          // A picture's preparation is checked like its Generate, so a locked stage
          // refuses it before a child runs rather than leaving a prepared picture that
          // can never be drawn (#64, P7 journey 2).
          if (
            p.lifecycleState === "in-progress" &&
            ((row.category !== "nonPaid" &&
              row.service !== "manager" &&
              row.service !== "quality-reviewer") ||
              (row.service === "image-executor" && row.operation === "prepare"))
          )
            await guardCreativeTargets(p, row.targetIds, session, {
              textCorrection: row.service !== "image-executor",
              dispatch: row,
            });
          // While work made from an older version of other work remains, only its own
          // revision (and the reviews that judge it) is dispatched: everything else is
          // refused naming what to revise first (staging 2026-12-21: pages and pictures were
          // made from text written before a story change; on Continue the Manager reviewed
          // the old book again and paused instead of revising it).
          if (p.lifecycleState === "in-progress" && row.service !== "manager") {
            const cited = [
              ...new Set(
                row.sources
                  .map((source) => source.artifactId)
                  .filter((artifactId) => !row.targetIds.includes(artifactId)),
              ),
            ];
            // A review of one artifact judges the work it names, so only its cited sources
            // are checked (revisions this exchange already read); any other dispatch reads
            // the whole book's current sources in one projected command.
            const review =
              row.service === "quality-reviewer" &&
              row.operation !== "whole_book";
            const book = review
              ? await olderWork(p, cited, session)
              : await olderWork(
                  p,
                  p.subjects.flatMap((s) => s.artifacts.map((a) => a.id)),
                  session,
                  { projected: true },
                );
            const source = cited.find((id) => book.has(id));
            if (source)
              throw bookletConflict(reviseFirst(source, book.get(source)!));
            if (
              book.size &&
              !review &&
              !row.targetIds.some((id) => book.has(id))
            )
              throw bookletConflict(
                reviseAll(
                  book,
                  new Map(
                    p.subjects.flatMap((subject) =>
                      subject.artifacts.map(
                        (artifact) => [artifact.id, artifact.kind] as const,
                      ),
                    ),
                  ),
                ),
              );
          }
          // Its Generate locks the story, which story work saved but not accepted
          // refuses (#251): refuse the preparation too, before it is spent. Checked after
          // the older-work rule above, as at Generate: work to revise is not accepted first.
          if (
            p.lifecycleState === "in-progress" &&
            row.service === "image-executor" &&
            row.operation === "prepare" &&
            !p.stageLocks.story
          )
            requireStoryAcceptedBeforeLock(
              p.subjects.flatMap((s) =>
                s.artifacts.filter((a) => revisionCategoryOf(s, a).story),
              ),
            );
          const funding = p.revisionChargeId ?? "platform";
          if (row.correctionRootId !== correctionRoot(p, row, funding))
            throw bookletConflict(
              "Send this work again with a fresh callId: its funding changed when the creator's change started (the work funding identity changed).",
            );
          if (
            row.category !== "nonPaid" &&
            row.service !== "manager" &&
            row.service !== "quality-reviewer"
          ) {
            const history = await correctionHistory(p, row, funding, session);
            // D15: a picture its request check discarded leaves nothing to correct, so its
            // replacement is a first attempt. Read only once a booklet has discarded one.
            const discarded = p.discardedImages
              ? await discardedPictures(p, history, session)
              : new Set<string>();
            // A step that failed without any result left nothing to correct: a changed
            // request for the same target is a first attempt, not a correction. A
            // returned failed result was produced and paid for, so it still needs
            // correction metadata, unless the creator has answered something else since
            // (`failedBeforeAnswers`). Correction counters count only rows that carry
            // correction metadata, so they are unaffected.
            const subjectIds = p.subjects
              .filter((s) =>
                s.artifacts.some((a) => row.targetIds.includes(a.id)),
              )
              .map((s) => s.id);
            // A subject indexed but never described, asked for by itself for the first time.
            const asked = p.subjects.filter(
              (s) =>
                s.kind !== "book" &&
                s.artifacts.some((a) => row.targetIds.includes(a.id)),
            );
            const wholeBook = z
              .object({
                items: z.array(
                  z.object({
                    targetId: z.string().optional(),
                    targetIds: z.array(z.string()).optional(),
                  }),
                ),
              })
              .safeParse(row.requestPayload)
              .data?.items.some((item) =>
                [item.targetId, ...(item.targetIds ?? [])].some((id) =>
                  p.subjects.some((s) => s.id === id && s.kind === "book"),
                ),
              );
            const neverMade = asked
              .filter(
                (s) =>
                  asked.length === 1 &&
                  !wholeBook &&
                  s.artifacts.some(
                    (a) => row.targetIds.includes(a.id) && !a.currentRevisionId,
                  ),
              )
              .map((s) => s.id);
            // A failed item beside a made one is sent again as new work, as often as a
            // failed step is retried by itself. Its request may have failed whole before.
            const failedBeside = history.filter(
              (previous) =>
                previous.actionKey !== row.actionKey &&
                failedBesideMade(previous, subjectIds),
            );
            const sendAgain =
              failedBeside.length <= p.retryPolicy[row.category]
                ? new Set(failedBeside.map((previous) => previous.actionKey))
                : new Set<string>();
            const attempts = row.correction
              ? []
              : history.filter(
                  (previous) =>
                    previous.actionKey !== row.actionKey &&
                    !(
                      previous.status === "failed" &&
                      previous.resultPayload === undefined
                    ) &&
                    !failedBeforeAnswers(previous, row, subjectIds) &&
                    !onlyAskedForInput(previous.resultPayload) &&
                    !askedForInputAbout(previous, subjectIds) &&
                    !sendAgain.has(previous.actionKey) &&
                    // The same work made afresh, so that it may name the new subject.
                    !(
                      namedBeyondRevision(previous.resultPayload) &&
                      z
                        .object({ intent: z.literal("create") })
                        .safeParse(row.requestPayload).success
                    ) &&
                    !neverMade.some((id) => leftOutOfWhole(previous, id)) &&
                    !discarded.has(previous.callId),
                );
            // A failed attempt whose retry made all of this work is answered by the retry:
            // naming the failure asked for a finding that cannot exist, and the book paused
            // (#251, staging 2026-12-27).
            const attempted =
              attempts[0]?.status === "failed"
                ? (attempts.find(
                    (made) =>
                      made.status === "succeeded" &&
                      row.targetIds.every((id) =>
                        made.targetIds.includes(id),
                      ) &&
                      attempts.every(
                        (other) =>
                          other.status !== "failed" ||
                          other.createdAt < made.createdAt,
                      ),
                  ) ?? attempts[0])
                : attempts[0];
            // Work already made and accepted is done: say so first, so the Manager goes
            // on rather than pausing on a refusal it cannot fix (staging 2026-12-21: a
            // creator's change, revised and accepted, was sent again and the book paused).
            const made = p.subjects
              .flatMap((s) => s.artifacts)
              .filter((a) => row.targetIds.includes(a.id));
            const done =
              attempted?.status === "succeeded" &&
              made.length > 0 &&
              made.every(
                (a) =>
                  !!a.acceptedRevisionId &&
                  a.acceptedRevisionId === a.currentRevisionId,
              );
            // Work made from an older version is made again from the current one: an
            // earlier attempt does not refuse it.
            // Only a remake that cites the current work counts, so a remake that would be
            // made from older work again is refused like any repeat.
            const versions = new Map(
              p.subjects
                .flatMap((s) => s.artifacts)
                .map((a) => [a.id, a] as const),
            );
            const remake =
              !!attempted &&
              row.sources.every((source) => {
                const cited = versions.get(source.artifactId);
                return (
                  row.targetIds.includes(source.artifactId) ||
                  !cited ||
                  source.revisionId === cited.currentRevisionId ||
                  source.revisionId === cited.acceptedRevisionId
                );
              }) &&
              (await olderWork(p, row.targetIds, session)).size > 0;
            if (attempted && !remake && done)
              throw bookletConflict(
                p.currentManifestRevisionId === null && changeRecorded(p)
                  ? await changeMade(
                      p,
                      attempted.callId,
                      row.targetIds,
                      session,
                    )
                  : (await onlyPageListLeft(p, session))
                    ? finishBook(attempted.callId)
                    : `Go on with the next step: ${attempted.callId} already made this work and it is accepted. Send it again only with registration.correction {family, findingIds} naming a confirmed finding.`,
              );
            if (attempted && !remake)
              throw bookletConflict(
                `Add correction metadata: the creative target was already attempted by ${attempted.callId} (${attempted.status}). Review or accept that result, or replace it with registration.correction {family, findingIds} naming a confirmed finding.`,
              );
            const unresolved = await work.findOne(
              {
                _id: { $ne: row._id },
                ownerId: actor.uid,
                productionId: p._id,
                targetIds: { $in: row.targetIds },
                status: { $in: ["dispatching", "unknown"] },
                category: { $in: ["paidLlm", "paidImage"] },
                service: { $nin: ["manager", "quality-reviewer"] },
              },
              { session, projection: { _id: 1 } },
            );
            if (unresolved)
              throw bookletConflict(
                "Reconcile unresolved creative work before another attempt.",
              );
            if (row.correction) {
              for (const targetId of row.targetIds) {
                const used = correctionActions(history, targetId);
                if (
                  !used.has(row.actionKey) &&
                  used.size >= correctionLimit(p, row.correction.family)
                )
                  throw bookletConflict(correctionsUsedUp);
              }
            }
          }
          if (row.retryNotBefore && row.retryNotBefore > now())
            throw bookletConflict("Retry backoff is still pending.");
          if (
            row.service === "image-executor" &&
            row.operation === "generate" &&
            row.category === "paidImage"
          ) {
            for (const subject of p.subjects.filter((subject) =>
              subject.artifacts.some((artifact) =>
                row.targetIds.includes(artifact.id),
              ),
            )) {
              const stages: (keyof ProductionV2["stageLocks"])[] =
                subject.kind === "style-sample"
                  ? ["story"]
                  : subject.kind === "page"
                    ? ["story", "style", "references"]
                    : ["story", "style"];
              // A stage locks only with none of its work made from an older version of
              // other work: once locked, it is kept as it is.
              const locking = stages.filter((stage) => !p.stageLocks[stage]);
              if (locking.length) {
                const kinds = new Set(
                  locking.map((stage) =>
                    stage === "references" ? "reference" : stage,
                  ),
                );
                const inStage = p.subjects.flatMap((s) =>
                  s.artifacts
                    .filter((a) => {
                      const c = revisionCategoryOf(s, a);
                      return (
                        (c.story && kinds.has("story")) ||
                        (c.style && kinds.has("style")) ||
                        (c.reference && kinds.has("reference"))
                      );
                    })
                    .map((a) => a.id),
                );
                const [first] = await olderWork(p, inStage, session);
                if (first)
                  throw bookletConflict(reviseFirst(first[0], first[1]));
                // Work made from an older version is revised first (above), and the
                // revision is then accepted here before the story stage locks (#251).
                if (locking.includes("story"))
                  requireStoryAcceptedBeforeLock(
                    p.subjects.flatMap((s) =>
                      s.artifacts.filter((a) => revisionCategoryOf(s, a).story),
                    ),
                  );
              }
              for (const stage of stages)
                p.stageLocks[stage] ??= {
                  operationId: row.callId,
                  lockedAt: now(),
                  sourceRevisionIds: [
                    ...new Set(row.sources.map((source) => source.revisionId)),
                  ],
                };
            }
          }
          // Each dispatch reads the modes, so a switch applies to the next step
          // even mid-book. One that began before the switch may keep the old mode.
          // The source is saved with the dispatch and never changes afterwards.
          // #64: inside an exchange the app computes a picture's Prepare itself, so the
          // exchange can go straight on to the Generate. A failed check refuses the
          // dispatch and nothing is stored. Outside an exchange it stays native.
          const appPrepared =
            row.service === "image-executor" &&
            row.operation === "prepare" &&
            inExchangeCall(db)
              ? workV2Schema.shape.resultPayload.parse(
                  prepareResult(row.requestPayload),
                )
              : null;
          const origin = await recordCallOrigin(
            db,
            row,
            await readAiModes(db, session),
            value.aiModeProtocol,
            session,
            appPrepared !== null,
          );
          const simulated = origin.simulated
            ? {
                resultPayload: workV2Schema.shape.resultPayload.parse(
                  fakeResult(row, p),
                ),
                evidenceIds: [simulatedEvidenceId(row)],
              }
            : appPrepared
              ? {
                  resultPayload: appPrepared,
                  evidenceIds: [appPrepareEvidenceId(row)],
                }
              : null;
          // The filter requires "registered" and the update always changes the status,
          // so a returned row means exactly one modified. It is kept as stored, and
          // begin_work's read of it is answered without a command (#64).
          const dispatched = await work.findOneAndUpdate(
            {
              ownerId: actor.uid,
              productionId: p._id,
              callId: value.callId,
              requestHash: value.requestHash,
              status: "registered",
            },
            {
              $set: {
                status: simulated ? "succeeded" : "dispatching",
                ...simulated,
                ...(simulated ? {} : { dispatchedAt: now() }),
                ...(p.lifecycleState === "in-progress"
                  ? { runId: value.holderId }
                  : {}),
                updatedAt: now(),
              },
            },
            { session, returnDocument: "after" },
          );
          if (!dispatched)
            throw bookletConflict(
              "Read the context again: the work is already dispatched, changed or unresolved.",
            );
          // Counted in this dispatch's production write, so the call limits stay exact (D21).
          countDispatchV2(p, row);
        },
      );
    },
    // Server observer only. The 09 gateway must verify execution/evidence origin;
    // a model result alone never authorizes this transition or a retry.
    recordWorkOutcome(
      productionId: string,
      input: Mutation & {
        callId: string;
        status: "succeeded" | "partial" | "failed" | "unknown";
        retryable: boolean;
        retryAfterMs?: number;
        evidenceIds: string[];
      },
    ) {
      const value = mutationInput
        .extend({
          callId: id,
          status: z.enum(["succeeded", "partial", "failed", "unknown"]),
          retryable: z.boolean(),
          retryAfterMs: z.number().int().nonnegative().safe().optional(),
          evidenceIds: ids.min(1),
        })
        .refine(
          (v) => !v.retryable || v.status === "failed",
          "Only confirmed failures may be retryable.",
        )
        .parse(input);
      return mutate(
        productionId,
        value,
        "recordWorkOutcome",
        value,
        async (p, session) => {
          const timestamp = now();
          const previous = value.retryable
            ? await work.findOne(
                {
                  ownerId: actor.uid,
                  productionId: p._id,
                  callId: value.callId,
                  status: { $in: ["dispatching", "unknown"] },
                },
                { session },
              )
            : null;
          const retryNotBefore = previous
            ? await retryTime(
                { ...previous, updatedAt: timestamp },
                session,
                value.retryAfterMs,
              )
            : null;
          const result = await work.updateOne(
            {
              ownerId: actor.uid,
              productionId: p._id,
              callId: value.callId,
              status: { $in: ["dispatching", "unknown"] },
            },
            {
              $set: {
                status: value.status,
                retryable: value.retryable,
                ...(retryNotBefore ? { retryNotBefore } : {}),
                updatedAt: timestamp,
              },
              $addToSet: { evidenceIds: { $each: value.evidenceIds } },
            },
            { session },
          );
          if (result.modifiedCount !== 1)
            throw bookletConflict(
              "Check callId: its work outcome is terminal or it was never dispatched.",
            );
        },
      );
    },
    recordAssessment(
      productionId: string,
      input: Mutation & {
        callId: string;
        policyBinding: string;
        reviewerBinding: string;
        assessment: z.input<typeof bookletAssessmentV2Schema>;
        evidenceIds: string[];
      },
    ) {
      const value = mutationInput
        .extend({
          callId: id,
          policyBinding: id,
          reviewerBinding: id,
          assessment: bookletAssessmentV2Schema,
          evidenceIds: ids.min(1),
        })
        .parse(input);
      return mutate(
        productionId,
        value,
        "recordAssessment",
        value,
        async (p, session) => {
          const observedRaw = await work.findOne(
            {
              ownerId: actor.uid,
              productionId: p._id,
              callId: value.callId,
              service: "quality-reviewer",
              status: { $in: ["succeeded", "partial"] },
            },
            { session },
          );
          const observed = observedRaw ? workV2Schema.parse(observedRaw) : null;
          // Current registrations retain every item scope. The legacy metadata-only
          // representation remains readable, without treating a batch as one target.
          const request =
            observed?.requestPayload === undefined
              ? null
              : z
                  .object({
                    items: z.array(
                      z.object({ itemId: id, input: reviewInputV2Schema }),
                    ),
                    references: z.array(z.object({ assetId: id })),
                  })
                  .parse(observed.requestPayload);
          const retained = request
            ? z
                .object({
                  items: z.array(
                    z.object({
                      itemId: id,
                      status: z.string(),
                      proposals: z
                        .array(z.object({ content: bookletAssessmentV2Schema }))
                        .default([]),
                    }),
                  ),
                })
                .parse(observed!.resultPayload)
            : null;
          const item = request?.items.find(
            (item) =>
              item.input.targetHash === value.assessment.targetHash &&
              fingerprint(item.input.targetIds) ===
                fingerprint(value.assessment.coverage.targetIds) &&
              fingerprint(item.input.referencePositions) ===
                fingerprint(value.assessment.coverage.referencePositions) &&
              retained?.items.some(
                (result) =>
                  result.itemId === item.itemId &&
                  result.status === "succeeded" &&
                  result.proposals.some(
                    (proposal) =>
                      fingerprint(proposal.content) ===
                      fingerprint(value.assessment),
                  ),
              ),
          );
          const scope = request
            ? item
              ? {
                  ...item.input,
                  assetIds: item.input.referencePositions.map(
                    (position) => request.references[position].assetId,
                  ),
                }
              : null
            : observed?.reviewScope
              ? { ...observed.reviewScope, targetIds: observed.targetIds }
              : null;
          if (
            !observed ||
            !scope ||
            observed.operation !== value.assessment.mode ||
            scope.targetHash !== value.assessment.targetHash ||
            fingerprint(observed.sources) !==
              fingerprint(value.assessment.sources)
          )
            throw bookletConflict(
              "Record an assessment bound to observed review work: this one is not.",
            );
          if (request) {
            const matches = retained!.items
              .filter(
                (result) =>
                  result.itemId === item?.itemId &&
                  result.status === "succeeded",
              )
              .flatMap((result) => result.proposals);
            if (
              !(await hasTrustedResult(db, observed, session)) ||
              matches.length !== 1 ||
              fingerprint(matches[0].content) !== fingerprint(value.assessment)
            )
              throw bookletConflict(
                "Match the assessment to its retained native proposal: they differ.",
              );
            // D5, D15: a review with two image checks passes only when both pass, so a
            // picture one check failed can never show a passing assessment.
            const constraints = (
              observed.requestPayload as { constraints?: { checks?: unknown } }
            ).constraints;
            if (
              observed.operation === "image" &&
              constraints?.checks === 2 &&
              value.assessment.disposition === "pass" &&
              !retained!.items.every(
                (result) =>
                  result.status === "succeeded" &&
                  result.proposals.length === 1 &&
                  result.proposals[0].content.disposition === "pass",
              )
            )
              throw bookletConflict(
                "Record the check that failed first: both image checks must pass before either passing check is recorded.",
              );
          }
          if (
            value.evidenceIds.some(
              (evidence) => !observed.evidenceIds.includes(evidence),
            )
          )
            throw bookletConflict(
              "Match the assessment evidence to the observed review work: it differs.",
            );
          if (
            value.assessment.coverage.targetIds.some(
              (target) => !scope.targetIds.includes(target),
            ) ||
            value.assessment.coverage.referencePositions.some(
              (position) => !scope.referencePositions.includes(position),
            ) ||
            (value.assessment.coverage.assetIds ?? []).some(
              (asset) => !scope.assetIds.includes(asset),
            ) ||
            (value.assessment.coverage.continuityPairs ?? []).some(
              (pair) =>
                !scope.continuityPairs.some(
                  (expected) => fingerprint(expected) === fingerprint(pair),
                ),
            )
          )
            throw bookletConflict(
              "Remove coverage the review did not observe: the assessment invented it.",
            );
          const complete =
            fingerprint(scope.targetIds) ===
              fingerprint(value.assessment.coverage.targetIds) &&
            fingerprint(scope.referencePositions) ===
              fingerprint(value.assessment.coverage.referencePositions) &&
            fingerprint(scope.assetIds) ===
              fingerprint(value.assessment.coverage.assetIds ?? []) &&
            fingerprint(scope.continuityPairs) ===
              fingerprint(value.assessment.coverage.continuityPairs ?? []);
          if (value.assessment.disposition === "pass" && !complete)
            throw bookletConflict(
              "Include the inspected scope: a passing assessment omitted it.",
            );
          const row = assessmentDocumentV2Schema.parse({
            _id: fingerprint([actor.uid, p._id, "assessment", value.key]),
            documentVersion: 2,
            ownerId: actor.uid,
            productionId: p._id,
            callId: value.callId,
            policyBinding: value.policyBinding,
            reviewerBinding: value.reviewerBinding,
            assessment: value.assessment,
            complete,
            evidenceIds: value.evidenceIds,
            createdAt: now(),
          });
          boundState(row);
          await assessments.insertOne(row, { session });
          rememberImmutable(db, "bookletAssessments", row);
          return { assessmentId: row._id };
        },
      );
    },
    requestHuman(
      productionId: string,
      input: Mutation &
        z.input<typeof humanRequestInputV2Schema> & { runId: string },
    ) {
      const value = humanRequestInputV2Schema
        .extend({ ...mutationInput.shape, runId: id })
        .parse(input);
      return mutate(
        productionId,
        value,
        "requestHuman",
        value,
        async (p, session) => {
          if (p.lifecycleState !== "in-progress")
            throw bookletConflict(
              "Pause: human requests require an admitted production.",
            );
          await activeManager(p, value.runId, value.holderId, session);
          if (
            new Set(value.targets.map((target) => fingerprint(target))).size !==
            value.targets.length
          )
            throw bookletConflict(
              "Remove the duplicate human request target: it is listed twice.",
            );
          const retained = new Map<string, string[]>();
          for (const target of value.targets) {
            const artifact = p.subjects
              .flatMap((subject) => subject.artifacts)
              .find((artifact) => artifact.id === target.artifactId);
            const revision =
              artifact?.currentRevisionId === target.revisionId
                ? await revisions.findOne(
                    {
                      ownerId: actor.uid,
                      productionId: p._id,
                      _id: target.revisionId,
                      artifactId: target.artifactId,
                      contentHash: target.contentHash,
                    },
                    { session, projection: { _id: 1, assets: 1 } },
                  )
                : null;
            if (!revision)
              throw bookletConflict(
                "Match human request targets to the current owned revisions: they differ.",
              );
            retained.set(
              target.revisionId,
              z
                .array(z.object({ assetId: z.string() }))
                .parse(revision.assets ?? [])
                .map((asset) => asset.assetId),
            );
          }
          if (value.turn) {
            if (value.presentation.cards.length)
              throw bookletConflict(
                "Leave the cards empty: a conversational turn derives its own fallback cards.",
              );
            // Every shown revision is a request target and every shown image is
            // retained by that exact revision; Manager text never names other media.
            for (const { target, assetId } of turnReferences(value.turn))
              if (
                !value.targets.some(
                  (t) => fingerprint(t) === fingerprint(target),
                ) ||
                (assetId !== null &&
                  !retained.get(target.revisionId)?.includes(assetId))
              )
                throw bookletConflict(
                  "Include every request target and its retained images in the turn parts: some are missing.",
                );
          }
          // A creator's change made before the book is assembled ends when its work is
          // shown again or accepted: the rest of the book then carries on (staging
          // 2026-12-21: the scope never ended, so the style sample, references and pages
          // were refused for good). A question that shows none of it (a clarification)
          // keeps it open.
          await endChangeScope(
            p,
            new Set(
              value.targets.flatMap((target) => {
                const subject = p.subjects.find((s) =>
                  s.artifacts.some((a) => a.id === target.artifactId),
                );
                const artifact = subject?.artifacts.find(
                  (a) => a.id === target.artifactId,
                );
                return subject && artifact
                  ? [revisionCategoryOf(subject, artifact).category]
                  : [];
              }),
            ),
            session,
          );
          const requestId = randomUUID();
          const presentation = uiPayloadSchema.parse({
            version: 1,
            cards: [
              {
                id: "request-" + requestId,
                content: {
                  type: "summary",
                  version: 1,
                  data: {
                    title: value.question.slice(0, 500),
                    body: value.question.length > 500 ? value.question : "",
                  },
                },
              },
              ...(value.turn
                ? turnFallbackCards(value.turn)
                : value.presentation.cards),
            ],
          });
          // The native Human Input node appends the response placeholder once. A
          // turn travels in its own fenced block, so the exact native form matched
          // by human_response also binds the typed conversation turn.
          const formContent =
            "```unibase-ui\n" +
            JSON.stringify(presentation) +
            "\n```" +
            (value.turn
              ? "\n```" +
                turnFence +
                "\n" +
                JSON.stringify(value.turn) +
                "\n```"
              : "");
          const humanRequest = humanRequestV2Schema.parse({
            requestId,
            runId: value.runId,
            targets: value.targets,
            responseContract: value.responseContract,
            turn: value.turn ?? null,
            formContent,
            presentationHash: fingerprint(
              formContent + "\n{{#$output.response#}}",
            ),
          });
          boundState(humanRequest);
          return { humanRequest };
        },
      );
    },
    recordAcceptance(
      productionId: string,
      input: Mutation & {
        runId: string;
        revisionId: string;
        contentHash: string;
        targetIds: string[];
        assetIds: string[];
        evidenceIds: string[];
      },
    ) {
      const value = mutationInput
        .extend({
          runId: id,
          revisionId: id,
          contentHash: z.string().regex(/^[a-f0-9]{64}$/),
          targetIds: ids.min(1),
          assetIds: ids,
          evidenceIds: ids,
        })
        .parse(input);
      return mutate(
        productionId,
        value,
        "recordAcceptance",
        value,
        async (p, session) => {
          const found = await readImmutable<RevisionV2>(
            db,
            "bookletRevisions",
            actor.uid,
            value.revisionId,
            session,
          );
          const revision =
            found?.productionId === p._id &&
            found.contentHash === value.contentHash
              ? found
              : null;
          const subject = p.subjects.find((s) => s.id === revision?.subjectId);
          const artifact = subject?.artifacts.find(
            (a) => a.id === revision?.artifactId,
          );
          if (
            !revision ||
            !subject ||
            !artifact ||
            artifact.kind !== revision.kind ||
            value.targetIds.some(
              (target) => target !== subject.id && target !== artifact.id,
            ) ||
            fingerprint([...value.assetIds].sort()) !==
              fingerprint(revision.assets.map((a) => a.assetId).sort())
          )
            throw bookletConflict(
              "Accept the revision context.acceptanceReview names: the revision, hash or targets differ.",
            );
          if (p.lifecycleState === "in-progress") {
            await activeManager(p, value.runId, value.holderId, session);
            if (revision.kind !== "book-manifest")
              await guardCreativeTargets(p, [revision.artifactId], session, {
                // A locked stage's current revision predates the lock, or was made
                // since under guardCreativeTargets' exception for unaccepted revisions; a
                // repeat acceptance stays refused.
                lockedStagesOpen:
                  artifact.currentRevisionId === revision._id &&
                  artifact.acceptedRevisionId !== revision._id,
              });
            await guardEvidence(p, value.evidenceIds, session);
          }
          const row = acceptanceDocumentV2Schema.parse({
            runId: value.runId,
            revisionId: value.revisionId,
            contentHash: value.contentHash,
            targetIds: value.targetIds,
            assetIds: value.assetIds,
            evidenceIds: value.evidenceIds,
            _id: fingerprint([actor.uid, p._id, "acceptance", value.key]),
            documentVersion: 2,
            ownerId: actor.uid,
            productionId: p._id,
            createdAt: now(),
          });
          boundState(row);
          await acceptances.insertOne(row, { session });
          artifact.acceptedRevisionId = revision._id;
          // Accepting the change's work ends its scope, so a book whose creator asked for
          // no more questions is never held for a checkpoint the package skips.
          if (revision.kind !== "book-manifest")
            await endChangeScope(
              p,
              new Set([revisionCategoryOf(subject, artifact).category]),
              session,
            );
          return { acceptanceId: row._id };
        },
      );
    },
    async complete(
      productionId: string,
      input: Mutation & { runId: string; manifestRevisionId: string },
    ) {
      const value = mutationInput
        .extend({ runId: id, manifestRevisionId: id })
        .parse(input);
      // Replay precedes byte I/O; an already committed result needs no storage retry.
      const snapshot = await context.transaction(async (session) => {
        const p = await owned(productionId, session);
        const prior = await receipts.findOne(
          { _id: fingerprint([actor.uid, "production-v2", p._id, value.key]) },
          { session },
        );
        if (prior) {
          if (
            prior.inputHash !==
            fingerprint({ method: "complete", input: value })
          )
            throw bookletConflict(
              "Use a new mutationKey for changed content: this key was used with a different payload.",
            );
          return { replay: prior.result };
        }
        const draft = await revisions.findOne(
          {
            ownerId: actor.uid,
            productionId: p._id,
            _id: value.manifestRevisionId,
          },
          { session },
        );
        return {
          draft: completable(p, draft),
          config: p.creativeConfigSnapshot,
        };
      });
      if ("replay" in snapshot) return snapshot.replay!;
      const { draft, config } = snapshot;
      await verifyOriginals(productionId, draft, config);
      return mutate(
        productionId,
        value,
        "complete",
        value,
        async (p, session) => {
          await activeManager(p, value.runId, value.holderId, session);
          await completionWalk(p, draft, config, session);
          p.lifecycleState = "completed";
          p.currentManifestRevisionId = draft._id;
          delete p.completedAsIs;
          return { revisionId: draft._id };
        },
      );
    },
    /**
     * Finishing as is (owner decision 2026-12-22): the creator ends a book that reached
     * its limit with its accepted manifest, when only work the reader never shows is
     * unreviewed. No Run, Manager, acceptance, usage or charge is involved; the caller
     * checks that no Run is live. `check` only answers whether it would succeed.
     * Returns the unreviewed artifacts it took.
     */
    async finishAsIs(
      productionId: string,
      input: { key: string; check?: boolean; expectedVersion?: number },
    ): Promise<{ revisionId: string; unreviewed: string[] }> {
      const value = z
        .strictObject({
          key: id,
          check: z.boolean().optional(),
          expectedVersion: z.number().int().positive().safe().optional(),
        })
        .parse(input);
      const identity = fingerprint([
        actor.uid,
        "production-v2",
        productionId,
        value.key,
      ]);
      const inputHash = fingerprint({ method: "finishAsIs", input: {} });
      const snapshot = await context.transaction(async (session) => {
        const p = await owned(productionId, session);
        const prior = value.check
          ? null
          : await receipts.findOne({ _id: identity }, { session });
        if (prior) {
          if (prior.inputHash !== inputHash)
            throw bookletConflict(
              "Use a new key for changed content: this key was used with a different payload.",
            );
          return {
            replay: {
              revisionId: prior.result.revisionId ?? "",
              unreviewed: prior.result.unreviewed ?? [],
            },
          };
        }
        const manifest = p.subjects
          .flatMap((subject) => subject.artifacts)
          .find((artifact) => artifact.kind === "book-manifest");
        // A finished book reopened by a change keeps its manifest until the change
        // shows its work again: finishing on it would drop the paid change.
        if (
          !manifest?.acceptedRevisionId ||
          manifest.acceptedRevisionId === p.currentManifestRevisionId
        )
          throw bookletConflict(
            "Accept a newer manifest first: finishing as is ends the book on its accepted pages.",
          );
        const draft = await revisions.findOne(
          {
            ownerId: actor.uid,
            productionId: p._id,
            _id: manifest.acceptedRevisionId,
          },
          { session },
        );
        const checked = completable(p, draft);
        if (value.check)
          return {
            replay: {
              revisionId: checked._id,
              unreviewed: await completionWalk(
                p,
                checked,
                p.creativeConfigSnapshot,
                session,
                true,
              ),
            },
          };
        return { draft: checked, config: p.creativeConfigSnapshot };
      });
      if ("replay" in snapshot) return snapshot.replay!;
      const { draft, config } = snapshot;
      await verifyOriginals(productionId, draft, config);
      return context.transaction(async (session) => {
        const p = await owned(productionId, session);
        // A concurrent finish with the same key (a double press) replays.
        const done = await receipts.findOne({ _id: identity }, { session });
        if (done?.inputHash === inputHash)
          return {
            revisionId: done.result.revisionId ?? "",
            unreviewed: done.result.unreviewed ?? [],
          };
        // The version the caller checked that no Run was live at: a Continue since then
        // moved it.
        mutable(p, value.expectedVersion ?? p.version);
        // A Manager still holding the book is work in progress.
        if (p.mutationLease && p.mutationLease.expiresAt > now())
          throw bookletConflict(
            "Wait until the work in progress on this book finishes.",
          );
        const unreviewed = await completionWalk(
          p,
          draft,
          config,
          session,
          true,
        );
        p.lifecycleState = "completed";
        p.currentManifestRevisionId = draft._id;
        p.completedAsIs = { at: now(), unreviewed };
        await save(p, p.version, session);
        const result = {
          id: p._id,
          version: p.version,
          revisionId: draft._id,
          unreviewed,
        };
        await receipts.insertOne(
          {
            _id: identity,
            ownerId: actor.uid,
            productionId: p._id,
            scope: "production-v2:" + p._id,
            key: value.key,
            inputHash,
            result,
            createdAt: now(),
          },
          { session },
        );
        return { revisionId: draft._id, unreviewed };
      });
    },
    getRevision(productionId: string, revisionId: string) {
      return context.transaction(async (session) => {
        const p = await owned(productionId, session);
        return readRevision(p, revisionId, session);
      });
    },
    indexEntries(
      productionId: string,
      input: Mutation & {
        subjects: z.input<typeof subjectInputSchema>[];
        artifacts: z.input<typeof indexArtifact>[];
      },
    ) {
      const value = mutationInput
        .extend({
          subjects: z.array(subjectInputSchema),
          artifacts: z.array(indexArtifact),
        })
        .refine(
          (v) => v.subjects.length + v.artifacts.length > 0,
          "Index entries are required.",
        )
        .refine(
          (v) =>
            new Set(v.subjects.map((s) => s.id)).size === v.subjects.length &&
            new Set(v.artifacts.map((a) => a.artifactId)).size ===
              v.artifacts.length,
          "Duplicate index identity.",
        )
        .parse(input);
      return mutate(productionId, value, "indexEntries", value, (p) => {
        for (const subject of value.subjects) {
          const existing = p.subjects.find((row) => row.id === subject.id);
          if (existing) {
            if (
              existing.kind !== subject.kind ||
              existing.label !== subject.label ||
              existing.pageRole !== subject.pageRole
            )
              throw bookletConflict(
                `Leave it out or repeat it exactly: subject ${JSON.stringify(existing.id)} is already indexed as kind ${existing.kind}, label ${JSON.stringify(existing.label)}, pageRole ${JSON.stringify(existing.pageRole)}.`,
              );
          } else insertSubject(p, subject);
        }
        for (const entry of value.artifacts) {
          const parent = p.subjects.find((row) =>
            row.artifacts.some((artifact) => artifact.id === entry.artifactId),
          );
          const existing = parent?.artifacts.find(
            (artifact) => artifact.id === entry.artifactId,
          );
          if (existing) {
            if (parent?.id !== entry.subjectId || existing.kind !== entry.kind)
              throw bookletConflict(
                `Leave it out or repeat it exactly: artifact ${JSON.stringify(entry.artifactId)} is already indexed under subject ${JSON.stringify(parent?.id)} as kind ${existing.kind}.`,
              );
          } else insertArtifact(p, entry);
        }
      });
    },
    addSubject(
      productionId: string,
      input: Mutation & { subject: z.input<typeof subjectInputSchema> },
    ) {
      const value = mutationInput
        .extend({ subject: subjectInputSchema })
        .parse(input);
      return mutate(productionId, value, "addSubject", value, (p) => {
        insertSubject(p, value.subject);
      });
    },
    addArtifact(
      productionId: string,
      input: Mutation & {
        subjectId: string;
        artifactId: string;
        kind: z.infer<typeof artifactKindV2Schema>;
      },
    ) {
      const value = mutationInput
        .extend({ subjectId: id, artifactId: id, kind: artifactKindV2Schema })
        .parse(input);
      return mutate(productionId, value, "addArtifact", value, (p) => {
        insertArtifact(p, value);
      });
    },
    appendRevision(
      productionId: string,
      input: Mutation & {
        artifactId: string;
        content: z.input<typeof bookletContentV2Schema>;
        sources: z.input<typeof bookletSourceV2Schema>[];
        assets: z.input<typeof assetIdentitySchema>[];
        provenance: z.input<typeof revisionDocumentSchema.shape.provenance>;
        revalidatedFrom?: string;
      },
    ) {
      const value = mutationInput
        .extend({
          artifactId: id,
          content: bookletContentV2Schema,
          sources: z.array(bookletSourceV2Schema),
          assets: z.array(assetIdentitySchema),
          provenance: revisionDocumentSchema.shape.provenance,
          revalidatedFrom: id.optional(),
        })
        .parse(input);
      return mutate(
        productionId,
        value,
        "appendRevision",
        value,
        async (p, session) => {
          const subject = p.subjects.find((s) =>
            s.artifacts.some((a) => a.id === value.artifactId),
          );
          const artifact = subject?.artifacts.find(
            (a) => a.id === value.artifactId,
          );
          if (!subject || !artifact)
            throw bookletMissing("artifact", value.artifactId);
          if (artifact.kind !== value.content.kind)
            throw bookletConflict(
              "Match the revision kind to its artifact: they differ.",
            );
          let content = value.content;
          let sources = value.sources;
          // The artifact's versions, newest first and without their content: one read
          // answers whether this call saved one already and what the next number is.
          const versions = () =>
            revisions
              .find(
                {
                  ownerId: actor.uid,
                  productionId: p._id,
                  artifactId: value.artifactId,
                },
                {
                  session,
                  projection: {
                    ordinal: 1,
                    "provenance.operationId": 1,
                    "assets.assetId": 1,
                  },
                },
              )
              .sort({ ordinal: -1 })
              .toArray();
          let saved: Awaited<ReturnType<typeof versions>> | undefined;
          let reused: RevisionV2 | null = null;
          let preservedRevision: RevisionV2 | null = null;
          const image =
            content.kind === "reference" || content.kind === "page-image";
          const manifest = content.kind === "book-manifest";
          if (
            content.kind === "book-manifest" &&
            p.lifecycleState === "in-progress"
          ) {
            await activeManager(
              p,
              value.provenance.runId,
              value.holderId,
              session,
            );
            await guardEvidence(p, value.provenance.evidenceIds, session);
            const pageAssets = new Map<string, string>();
            const cited = await citedRevisions(sources, session);
            for (const page of content.pages) {
              const parent = p.subjects.find(
                (subject) =>
                  subject.kind === "page" && subject.id === page.pageId,
              );
              const artifact = parent?.artifacts.find(
                (artifact) => artifact.kind === "page-image",
              );
              const source = sources.find(
                (source) => source.artifactId === artifact?.id,
              );
              const selected = source && cited.get(source.revisionId);
              if (
                !selected ||
                selected.productionId !== p._id ||
                selected.artifactId !== source.artifactId ||
                selected.contentHash !== source.contentHash ||
                selected.content.kind !== "page-image" ||
                selected.content.asset.assetId !== page.assetId
              )
                throw bookletConflict(
                  "Cite the owned immutable page-image sources for manifest pages: they are not identified.",
                );
              pageAssets.set(page.assetId, selected.content.asset.sha256);
            }
            if (
              pageAssets.size !== value.assets.length ||
              value.assets.some(
                (asset) => pageAssets.get(asset.assetId) !== asset.sha256,
              )
            )
              throw bookletConflict(
                "Match the manifest attachments to its selected page originals: they differ.",
              );
            if (!value.revalidatedFrom) {
              const prior = await revisions.findOne(
                {
                  ownerId: actor.uid,
                  productionId: p._id,
                  artifactId: artifact.id,
                  contentHash: fingerprint(content),
                  sources,
                  assets: value.assets,
                },
                { session },
              );
              // The accepted manifest saved again while a newer one is current: it is
              // current again, with its review and acceptance (staging 2026-12-21, run
              // 0883fcbd: the Manager re-saved the pages' manifest, got the accepted
              // revision back, the newer one stayed current, and it paused).
              if (
                prior &&
                prior._id === artifact.acceptedRevisionId &&
                artifact.currentRevisionId !== prior._id
              )
                artifact.currentRevisionId = prior._id;
              if (prior)
                return { revisionId: prior._id, ordinal: prior.ordinal };
            }
          }
          if (value.revalidatedFrom) {
            await activeManager(
              p,
              value.provenance.runId,
              value.holderId,
              session,
            );
            if (!manifest)
              await guardCreativeTargets(p, [artifact.id], session);
            const previous = await readRevision(
              p,
              value.revalidatedFrom,
              session,
            );
            preservedRevision = previous;
            if (
              previous.artifactId !== artifact.id ||
              previous.subjectId !== subject.id ||
              previous.kind !== artifact.kind ||
              fingerprint(previous.content) !== fingerprint(content) ||
              fingerprint(previous.assets) !== fingerprint(value.assets) ||
              value.sources.some((source) => source.artifactId === artifact.id)
            )
              throw bookletConflict(
                "Keep the exact content and assets, and select replacement dependency sources: revalidation requires both.",
              );
            if (previous.productionId !== p._id) {
              const prior = await revisions.findOne(
                {
                  ownerId: actor.uid,
                  productionId: p._id,
                  artifactId: artifact.id,
                  revalidatedFrom: previous._id,
                  sources: value.sources,
                },
                { session },
              );
              if (prior)
                return { revisionId: prior._id, ordinal: prior.ordinal };
              if (artifact.currentRevisionId)
                throw bookletConflict(
                  "Leave the responsibility empty: predecessor reuse requires it.",
                );
              reused = previous;
            }
            const expectedSources = [
              {
                artifactId: previous.artifactId,
                revisionId: previous._id,
                contentHash: previous.contentHash,
              },
              ...value.sources,
            ];
            const retainedProducer =
              value.provenance.operationId ===
                previous.provenance.operationId &&
              value.provenance.evidenceIds.every((evidence) =>
                previous.provenance.evidenceIds.includes(evidence),
              );
            const origin =
              retainedProducer &&
              previous.provenance.operationId.startsWith("reuse:")
                ? await readRevision(
                    p,
                    previous.provenance.operationId.slice(6),
                    session,
                  )
                : null;
            const retainedReuse =
              origin &&
              origin.productionId !== p._id &&
              origin.contentHash === previous.contentHash &&
              fingerprint(origin.assets) === fingerprint(previous.assets);
            const assessed = manifest
              ? null
              : await assessments.findOne(
                  {
                    ownerId: actor.uid,
                    productionId: p._id,
                    callId: value.provenance.operationId,
                    complete: true,
                    "assessment.targetHash": previous.contentHash,
                    evidenceIds: { $all: value.provenance.evidenceIds },
                  },
                  { session },
                );
            if (
              !reused &&
              !manifest &&
              ((!value.provenance.evidenceIds.length && !retainedReuse) ||
                (!retainedProducer &&
                  (!assessed ||
                    fingerprint(assessed.assessment.sources) !==
                      fingerprint(expectedSources) ||
                    !assessed.assessment.coverage.targetIds.some(
                      (target) =>
                        target === artifact.id || target === subject.id,
                    ))))
            )
              throw bookletConflict(
                "Add retained producer evidence or a review of the exact replacement context: revalidation requires one.",
              );
            if (
              !reused &&
              !retainedProducer &&
              image &&
              (!["image", "correction"].includes(assessed!.assessment.mode) ||
                previous.assets.some(
                  (asset) =>
                    !(assessed!.assessment.coverage.assetIds ?? []).includes(
                      asset.assetId,
                    ),
                ))
            )
              throw bookletConflict(
                "Review the retained original pixels: image revalidation requires an inspection.",
              );
            const prior = await revisions.findOne(
              {
                ownerId: actor.uid,
                productionId: p._id,
                artifactId: artifact.id,
                revalidatedFrom: previous._id,
                sources: value.sources,
              },
              { session },
            );
            if (prior) return { revisionId: prior._id, ordinal: prior.ordinal };
          } else if (p.lifecycleState !== "draft" && !manifest) {
            await activeManager(
              p,
              value.provenance.runId,
              value.holderId,
              session,
            );
            const raw = await work.findOne(
              {
                ownerId: actor.uid,
                productionId: p._id,
                callId: value.provenance.operationId,
                status: { $in: ["succeeded", "partial"] },
              },
              { session },
            );
            const observed = raw ? workV2Schema.parse(raw) : null;
            if (
              !observed ||
              !(await hasTrustedResult(db, observed, session)) ||
              (image
                ? observed.category !== "paidImage" ||
                  observed.service !== "image-executor" ||
                  observed.operation !== "generate"
                : observed.category !== "paidLlm" ||
                  ![
                    "story-planner",
                    "manuscript",
                    "art-director",
                    "page-composer",
                  ].includes(observed.service)) ||
              observed.correctionRootId !==
                correctionRoot(p, observed, p.revisionChargeId ?? "platform") ||
              !value.provenance.evidenceIds.length ||
              value.provenance.evidenceIds.some(
                (id) => !observed.evidenceIds.includes(id),
              ) ||
              fingerprint(value.sources) !== fingerprint(observed.sources) ||
              (!image && value.assets.length)
            )
              throw bookletConflict(
                "Use matching retained creative work and funding: the revision requires them.",
              );
            // A multi-target revision (cast/locations revising the roster and sibling
            // descriptions together) keeps value.sources matching observed.sources, but
            // omits sibling targets from saved sources so accepting one output never
            // marks another madeFromOlder (#355).
            if (observed.targetIds.length > 1)
              sources = withoutSiblingSources(
                sources,
                artifact.id,
                observed.targetIds,
              );
            let proposals: {
              subjectId: string;
              kind: string;
              content: unknown;
            }[];
            if (content.kind === "reference" || content.kind === "page-image") {
              if (
                value.assets.length !== 1 ||
                fingerprint(content) !==
                  fingerprint({ kind: content.kind, asset: value.assets[0] })
              )
                throw bookletConflict(
                  "Cite exactly the selected original identity: the image revision requires it.",
                );
              const original = await db
                .collection<BookletAsset>("bookletAssets")
                .findOne(
                  {
                    _id: content.asset.assetId,
                    ownerId: actor.uid,
                    productionId: p._id,
                    operationId: observed.callId,
                    sha256: content.asset.sha256,
                    originalAssetId: null,
                    state: "ready",
                  },
                  { session },
                );
              const result = z
                .object({
                  items: z
                    .array(
                      z.object({
                        outputs: z.array(z.object({ outputKey: id })),
                      }),
                    )
                    .length(1),
                })
                .safeParse(observed.resultPayload);
              if (
                !original ||
                !result.success ||
                result.data.items[0].outputs.filter(
                  (output) => output.outputKey === original.outputKey,
                ).length !== 1
              )
                throw bookletConflict(
                  "Retain an original from the observed Generate output first: the image revision requires one.",
                );
              // The image identity comes from the verified output receipt; the
              // Image Executor returns files, not a model-authored text proposal.
              proposals = [
                { subjectId: subject.id, kind: content.kind, content },
              ];
            } else {
              const envelope = z
                .object({
                  items: z.array(
                    z.object({
                      status: z.string(),
                      proposals: z
                        .array(
                          // Only the matching proposal must be valid content, so
                          // one unsaveable sibling cannot block the others (#64).
                          z.object({
                            subjectId: z.string(),
                            kind: z.string(),
                            content: z.json(),
                          }),
                        )
                        .default([]),
                    }),
                  ),
                })
                .parse(observed.resultPayload);
              proposals = envelope.items
                .filter((item) => item.status === "succeeded")
                .flatMap((item) => item.proposals);
              if (
                artifact.currentRevisionId &&
                ["cast", "locations"].includes(observed.operation)
              ) {
                const kept = keptContent(
                  observed,
                  envelope.items.flatMap((item) => item.proposals),
                  { subjectId: subject.id, kind: artifact.kind },
                  (
                    await revisions.findOne(
                      {
                        _id: artifact.currentRevisionId,
                        ownerId: actor.uid,
                        productionId: p._id,
                      },
                      { session },
                    )
                  )?.content,
                  p.subjects,
                );
                if (
                  kept &&
                  !proposals.some(
                    (proposal) =>
                      proposal.subjectId === subject.id &&
                      proposal.kind === artifact.kind,
                  )
                )
                  proposals.push({
                    subjectId: subject.id,
                    kind: artifact.kind,
                    content: kept,
                  });
              }
            }
            const matching = proposals.filter(
              (proposal) =>
                proposal.subjectId === subject.id &&
                proposal.kind === artifact.kind,
            );
            const observedContent =
              matching.length === 1
                ? bookletContentV2Schema.safeParse(matching[0].content)
                : null;
            if (
              !observedContent?.success ||
              fingerprint(observedContent.data) !== fingerprint(content)
            )
              throw bookletConflict(
                "Use the observed proposal's content: the revision content differs.",
              );
            const rosterKind =
              // Planner outputs are roster deltas; book storage keeps both kinds.
              observed.operation === "cast"
                ? "character"
                : observed.operation === "locations"
                  ? "location"
                  : null;
            const initialRoster =
              observed.service === "story-planner" &&
              rosterKind &&
              z.object({ intent: z.string() }).parse(observed.requestPayload)
                .intent === "create";
            const rosterTarget =
              initialRoster &&
              observed.targetIds.some((target) =>
                p.subjects.some(
                  (parent) =>
                    parent.kind === "book" &&
                    parent.artifacts.some(
                      (a) => a.id === target && a.kind === "roster",
                    ),
                ),
              );
            if (
              !observed.targetIds.includes(artifact.id) &&
              !(
                rosterTarget &&
                subject.kind === rosterKind &&
                artifact.kind === "description" &&
                proposals.some((proposal) => {
                  const roster = bookletContentV2Schema.safeParse(
                    proposal.content,
                  );
                  return (
                    roster.success &&
                    roster.data.kind === "roster" &&
                    roster.data.subjectIds.includes(subject.id)
                  );
                })
              )
            )
              throw bookletConflict(
                "Keep the revision inside the registered artifact scope: it escaped.",
              );
            await guardCreativeTargets(p, [artifact.id], session, {
              textCorrection: !["reference", "page-image"].includes(
                artifact.kind,
              ),
            });
            const pictureId =
              content.kind === "reference" || content.kind === "page-image"
                ? content.asset.assetId
                : null;
            saved = await versions();
            // The first one: a version saved again later keeps the same call.
            const priorWrite = saved.findLast(
              (version) =>
                version.provenance.operationId === observed.callId &&
                (!pictureId ||
                  version.assets.some((asset) => asset.assetId === pictureId)),
            );
            if (priorWrite)
              return {
                revisionId: priorWrite._id,
                ordinal: priorWrite.ordinal,
              };
            if (content.kind === "roster") {
              // It may list the whole book's: only its own kind is taken, and the other
              // kind is kept as it is below.
              content = {
                ...content,
                subjectIds: content.subjectIds.filter(
                  (subjectId) =>
                    !p.subjects.some(
                      (s) =>
                        s.id === subjectId &&
                        ["character", "location"].includes(s.kind) &&
                        s.kind !== rosterKind,
                    ) &&
                    // Made again, a name it lists but nobody has or described is left out.
                    (!artifact.currentRevisionId ||
                      p.subjects.some((s) => s.id === subjectId) ||
                      proposals.some((x) => x.subjectId === subjectId)),
                ),
              };
              if (
                !rosterKind ||
                observed.service !== "story-planner" ||
                content.subjectIds.some(
                  (subjectId) =>
                    !p.subjects.some(
                      (s) => s.id === subjectId && s.kind === rosterKind,
                    ),
                )
              )
                throw bookletConflict(
                  "Register the roster delta subjects with the right kind: some are unregistered or wrong-kind.",
                );
              const previous = artifact.currentRevisionId
                ? await revisions.findOne(
                    {
                      _id: artifact.currentRevisionId,
                      ownerId: actor.uid,
                      productionId: p._id,
                      artifactId: artifact.id,
                    },
                    { session },
                  )
                : null;
              const retained =
                previous?.content.kind === "roster"
                  ? previous.content.subjectIds.filter((subjectId) =>
                      p.subjects.some(
                        (s) => s.id === subjectId && s.kind !== rosterKind,
                      ),
                    )
                  : [];
              if (previous) {
                const selected = sources.find(
                  (source) => source.artifactId === artifact.id,
                );
                if (
                  selected &&
                  (selected.revisionId !== previous._id ||
                    selected.contentHash !== previous.contentHash)
                )
                  throw bookletConflict(
                    "Read the context again and retry: the roster source changed before its delta applied.",
                  );
                if (!selected)
                  sources = [
                    ...sources,
                    {
                      artifactId: artifact.id,
                      revisionId: previous._id,
                      contentHash: previous.contentHash,
                    },
                  ];
              }
              content = {
                ...content,
                subjectIds: [...retained, ...content.subjectIds],
              };
            }
          }
          if (
            p.lifecycleState !== "draft" &&
            content.kind === "page-spec" &&
            content.panels.length > p.creativeConfigSnapshot.maxPanelsPerPage
          )
            throw bookletConflict(
              "Reduce the panels on the page: it exceeds its purchased panel capacity.",
            );
          if (
            p.lifecycleState !== "draft" &&
            content.kind === "roster" &&
            content.subjectIds.some(
              (id) =>
                !p.subjects.some(
                  (s) =>
                    s.id === id && ["character", "location"].includes(s.kind),
                ),
            )
          )
            throw bookletConflict(
              "Register the roster subjects with the right kind: some are unregistered or wrong-kind.",
            );
          if (content.kind === "book-layout" && p.lifecycleState !== "draft") {
            const config = p.creativeConfigSnapshot;
            if (
              content.pages.length !==
                config.storyPages + Number(config.includeCover) ||
              content.canvas.width !== config.canvas.width ||
              content.canvas.height !== config.canvas.height ||
              content.direction !== p.brief.language.direction ||
              content.pages.some(
                (page) =>
                  page.panels.length > config.maxPanelsPerPage ||
                  !p.subjects.some(
                    (s) =>
                      s.id === page.id &&
                      s.kind === "page" &&
                      s.pageRole === page.role,
                  ),
              )
            )
              throw bookletConflict(
                "Match the layout to the purchased pages, canvas, direction and panel capacity: it differs.",
              );
          }
          if (
            new Set(value.sources.map((s) => s.artifactId)).size !==
              value.sources.length ||
            new Set(value.assets.map((a) => a.assetId)).size !==
              value.assets.length
          )
            throw bookletConflict(
              "Remove the duplicate source or asset identity: one is listed twice.",
            );
          const cited = await citedRevisions(sources, session);
          for (const source of sources) {
            const row = cited.get(source.revisionId);
            if (
              !row ||
              row.productionId !== p._id ||
              row.artifactId !== source.artifactId ||
              row.contentHash !== source.contentHash
            )
              throw bookletConflict(
                "Cite the source's exact identity and hash: they differ.",
              );
          }
          for (const asset of value.assets) {
            const row = await db
              .collection<BookletAsset>("bookletAssets")
              .findOne(
                {
                  _id: asset.assetId,
                  ownerId: actor.uid,
                  sha256: asset.sha256,
                  state: "ready",
                  originalAssetId: null,
                  ...(preservedRevision
                    ? { attachments: preservedRevision._id }
                    : { productionId: p._id }),
                },
                { session },
              );
            if (!row)
              throw bookletConflict(
                "Cite the original asset's exact identity: it differs.",
              );
            if (
              reused &&
              content.kind === "page-image" &&
              (row.width !== p.creativeConfigSnapshot.canvas.width ||
                row.height !== p.creativeConfigSnapshot.canvas.height ||
                row.mime !== p.creativeConfigSnapshot.canvas.mime)
            )
              throw bookletConflict(
                "Use a page original with the purchased canvas and format: the reused one differs.",
              );
          }
          if (
            value.content.kind === "reference" ||
            value.content.kind === "page-image"
          ) {
            const original = value.content.asset;
            if (
              !value.assets.some(
                (a) =>
                  a.assetId === original.assetId &&
                  a.sha256 === original.sha256,
              )
            )
              throw bookletConflict(
                "Add the original to the content: it is not attached.",
              );
          }
          if (
            (value.content.kind === "description" &&
              value.content.subjectKind !== subject.kind) ||
            (value.content.kind === "page-spec" &&
              value.content.pageId !== subject.id)
          )
            throw bookletConflict(
              "Match the content's subject identity to its artifact: it differs.",
            );
          const [prior] = saved ?? (await versions());
          const row = revisionV2Schema.parse({
            _id: randomUUID(),
            documentVersion: 2,
            ownerId: actor.uid,
            productionId: p._id,
            artifactId: artifact.id,
            subjectId: subject.id,
            kind: artifact.kind,
            ordinal: (prior?.ordinal ?? 0) + 1,
            content,
            sources,
            assets: value.assets,
            provenance: value.provenance,
            ...(value.revalidatedFrom
              ? { revalidatedFrom: value.revalidatedFrom }
              : {}),
            contentHash: fingerprint(content),
            createdAt: now(),
          });
          if (BSON.calculateObjectSize(row) > 4 * 1024 * 1024)
            throw bookletConflict(
              "Reduce the revision content: it exceeds its storage limit.",
            );
          await revisions.insertOne(row, { session });
          rememberImmutable(db, "bookletRevisions", row);
          for (const asset of value.assets)
            await db.collection<BookletAsset>("bookletAssets").updateOne(
              {
                _id: asset.assetId,
                ownerId: actor.uid,
                sha256: asset.sha256,
              },
              { $addToSet: { attachments: row._id } },
              { session },
            );
          // Every path here checked guardCreativeTargets first: a locked stage's current
          // revision predates its lock or was made under its exceptions (#64, P7).
          artifact.currentRevisionId = row._id;
          return { revisionId: row._id, ordinal: row.ordinal };
        },
      );
    },
    refreshFence(productionId: string, input: Mutation) {
      if (!options.atomicMutations)
        throw bookletConflict(
          "Pause: a fence refresh requires atomic gateway writes.",
        );
      const value = mutationInput.parse(input);
      return mutate(
        productionId,
        value,
        "refreshFence",
        value,
        async (p, session) => {
          await activeManager(p, value.holderId, value.holderId, session);
        },
      );
    },
    async acquireLease(
      productionId: string,
      input: {
        key: string;
        holderId: string;
        expectedVersion: number;
        durationMs: number;
      },
    ) {
      const value = z
        .strictObject({
          key: id,
          holderId: id,
          expectedVersion: z.number().int().positive().safe(),
          durationMs: z.number().int().min(1000).max(300000),
        })
        .parse(input);
      return context.transaction(async (session) => {
        const p = await owned(productionId, session);
        const identity = fingerprint([
          actor.uid,
          "production-v2",
          p._id,
          value.key,
        ]);
        const inputHash = fingerprint({ method: "acquireLease", input: value });
        const prior = await receipts.findOne({ _id: identity }, { session });
        if (prior) {
          if (prior.inputHash !== inputHash)
            throw bookletConflict(
              "Use a new mutationKey for changed content: this key was used with a different payload.",
            );
          return prior.result;
        }
        // A completed Manager still checkpoints and releases its short lease.
        // Every creative mutation keeps the normal closed-state guard.
        mutable(p, value.expectedVersion, true);
        if (p.mutationLease && p.mutationLease.expiresAt > now())
          throw bookletConflict(
            "Wait for the current holder: the production is already leased.",
          );
        p.fenceCounter++;
        p.mutationLease = {
          holderId: value.holderId,
          fence: p.fenceCounter,
          expiresAt: new Date(now().getTime() + value.durationMs),
        };
        await save(p, value.expectedVersion, session);
        const result = { id: p._id, version: p.version, fence: p.fenceCounter };
        await receipts.insertOne(
          {
            _id: identity,
            ownerId: actor.uid,
            productionId: p._id,
            scope: "production-v2:" + p._id,
            key: value.key,
            inputHash,
            result,
            createdAt: now(),
          },
          { session },
        );
        return result;
      });
    },
    checkpoint(
      productionId: string,
      input: Mutation & { expectedCheckpointVersion: number; state: unknown },
    ) {
      const value = mutationInput
        .extend({
          expectedCheckpointVersion: z.number().int().nonnegative().safe(),
          state: z.json(),
        })
        .parse(input);
      return mutate(productionId, value, "checkpoint", value, (p) => {
        if (p.checkpointVersion !== value.expectedCheckpointVersion)
          throw bookletConflict(
            "Read the context again and retry: the checkpoint changed.",
          );
        p.checkpoint = value.state;
        p.checkpointVersion++;
      });
    },
    /** Inside an exchange only: save its checkpoint and advance the fence once (#64). */
    closeExchange(
      productionId: string,
      input: {
        fence: number;
        expectedCheckpointVersion: number;
        state: unknown;
        discarded?: number;
      },
    ) {
      if (!exchangeSession(db))
        throw new Error("closeExchange runs inside a booklet exchange.");
      const value = z
        .strictObject({
          fence: z.number().int().nonnegative().safe(),
          expectedCheckpointVersion: z.number().int().nonnegative().safe(),
          state: z.json(),
          // D15: pictures this exchange discarded, counted in the same write as its checkpoint.
          discarded: z.number().int().min(1).max(2).optional(),
        })
        .parse(input);
      return mutate(
        productionId,
        {
          key: "exchange",
          holderId: "exchange",
          fence: value.fence,
          expectedVersion: 0,
        },
        "checkpoint",
        value,
        (p) => {
          if (
            p.fenceCounter !== value.fence ||
            (p.mutationLease && p.mutationLease.expiresAt > now())
          )
            throw bookletConflict(
              "Read the context again for a fresh fence: the fence changed or the production is leased.",
            );
          if (p.checkpointVersion !== value.expectedCheckpointVersion)
            throw bookletConflict(
              "Read the context again and retry: the checkpoint changed.",
            );
          p.checkpoint = value.state;
          if (value.discarded) p.discardedImages += value.discarded;
          p.checkpointVersion++;
          p.fenceCounter++;
          p.mutationLease = null;
        },
      );
    },
    releaseLease(productionId: string, input: Mutation) {
      const value = mutationInput.parse(input);
      return mutate(productionId, value, "releaseLease", value, (p) => {
        p.mutationLease = null;
      });
    },
  };
}
