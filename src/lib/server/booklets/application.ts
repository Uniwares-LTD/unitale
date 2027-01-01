import "server-only";
import { z } from "zod";
import type { ClientSession, Db } from "mongodb";
import type { CreditActor } from "../store/credit-types";
import { fingerprint } from "../foundation/canonical";
import { requireModule } from "../modules";
import { aiJobs, canStartNewAttempt, type AiJob } from "../ai/jobs";
import { requestBookletStop } from "./stop-requests";
import type { OrchestratorRecord } from "../runs/orchestrators";
import { publishedCatalog, type ProductType } from "../commerce/catalogs";
import { queueConsumption } from "../commerce/orders";
import type { ConsumptionTerms } from "../../contracts/commerce";
import {
  bookletPackageSchema,
  executionCapacitySchema,
  validatePackageCapacity,
  type BookletPackage,
} from "../../../project/booklets/contracts";
import {
  bookletLockStages,
  bookletProductionCommandSchema,
  bookletQuoteCommandSchema,
  bookletStartCommandSchema,
  bookletIdeaStartCommandSchema,
  type BookletPackagePage,
  type BookletPackageSummary,
  type BookletStartCommand,
  type BookletRetryResult,
  type BookletRevisionQuote,
  type BookletRunReference,
  type BookletView,
  type BookletChangeLocks,
  type BookletHistory,
  type BookletConversation,
  type BookletBalance,
  type BookletEntry,
  type BookletReplyResult,
  type BookletFinishResult,
  type BookletDeletionResult,
  type BookletLibraryStatus,
  bookletHistoryKinds,
  bookletBusyMessage,
  libraryStatus,
  bookStartLanguage,
} from "../../../project/booklets/application-contract";
import {
  checkReply,
  turnReferences,
} from "../../../project/booklets/turn-contract";
import { humanRequestV2Schema, productionV2Schema } from "./documents-v2";
import {
  decisionView,
  submitAuthorizedDecision,
  type Decision,
} from "../runs/service";
import { AppError } from "../../auth-policy";
import { bookletConflict, bookletMissing } from "./context";
import { bookletDeletion } from "./deletion";
import { creativeFieldsSchema, id } from "./documents";
import { bookletRepository } from "./repository";
import { bookletRepositoryV2, retryGrantable } from "./repository-v2";
import type { WorkV2 } from "./documents-v2";
import { bookletLifecycleV2 } from "./lifecycle-v2";
import { bookletStageLocked } from "./lifecycle";
import { enqueueBookletRun } from "./runs";
import { bookletMedia, lostPicture } from "./media";
import { bookletSizes, type BookletSize } from "../runs/asset-variants";
import {
  confirmedHumanResponse,
  lateReplies,
  lateRepliesOf,
  readBookletDocumentV2,
} from "./read-v2";
import {
  activeStatuses,
  chargeFailures,
  conversationState,
  isStale,
  type AskedQuestion,
} from "./conversation-state";
import {
  formPlaceholder,
  heldReplySchema,
  matchesRequest,
  type HeldReply,
} from "./held-replies";
import { bookletStamp, signalBooklet } from "./signals";
import { waitForBookletChange } from "./signal-watch";
import { assetSource, fakeParts, fakeProductions } from "./call-origins";
import { readSettings } from "../settings";
import { accessPermitsSession, accountAccess } from "../store/access";
import { readWallet } from "../store/credits";
import { audienceNotStated } from "./reader-v2";
import { readDefaultBookletPackage } from "./settings";
import {
  autoContinueShowMs,
  autoContinueStreakAllows,
  bookletPageState,
  endedAtBookLimit,
  endedEarly,
  workflowCrashed,
  textAllowanceSpent,
  recentBookletRuns,
} from "./page-state";
import {
  finishedOf,
  picturesOf,
} from "../../../project/booklets/page-progress";

// Trusted application settings on the existing `bookletWorkflowPolicies` row.
// Capacity is immutable per execution profile revision; retry defaults affect
// only productions created after an edit (each production snapshots its own).
const retryAllowance = z.number().int().min(0).max(10);
/** D5: one check reviews the picture; two also review its exact request, in parallel. */
// A revision never changes, so its first picture and owning production are read once per
// process (the storyboard strip polls while pictures are made). The key holds the owner.
const revisionPictures = new Map<
  string,
  { assetId: string; productionId: string }
>();

export const imageChecksSchema = z.union([z.literal(1), z.literal(2)]);
export const bookletPolicyDefaultsSchema = z.strictObject({
  capacity: executionCapacitySchema,
  retryDefaults: z.strictObject({
    paidLlm: retryAllowance,
    paidImage: retryAllowance,
    nonPaid: retryAllowance,
  }),
  // Optional in a stored row: policies provisioned before it existed run one check.
  imageChecks: imageChecksSchema.optional(),
});
export type BookletPolicyDefaults = z.infer<typeof bookletPolicyDefaultsSchema>;

type OrderRow = Awaited<ReturnType<typeof queueConsumption>>;
const unavailable = () =>
  new AppError(
    "BOOKLET_UNAVAILABLE",
    "This booklet package is unavailable.",
    409,
  );
const pageLimit = 20;
// Path and query values: malformed input is a 404/400, never a service error.
function pathId(value: string) {
  if (!id.safeParse(value).success) throw bookletMissing();
}
function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new AppError(
      "BOOKLET_INVALID",
      "Check the request and try again.",
      400,
    );
  return parsed.data;
}

/** Rebuilds the frozen package exactly as production creation validates it. */
export function bookletPackageFrom(
  rawFields: unknown,
  terms: ConsumptionTerms,
): BookletPackage {
  const fields = creativeFieldsSchema.parse(rawFields);
  return bookletPackageSchema.parse({
    ...fields,
    schemaVersion: 1 as const,
    id: terms.identity.id,
    revision: terms.identity.revision,
    credits: terms.credits,
    allowances: Object.fromEntries(
      terms.allowances.map((a) => [
        a.category,
        { included: a.included, extraCredits: a.extraCredits },
      ]),
    ),
    entitlementDays: terms.entitlementDays,
  });
}

/** Exactly one enabled, validated booklet v2 orchestrator at its current
 * revision must carry a policy row for the profile. Never inferred. */
async function configuration(
  db: Db,
  profileId: string,
  profileRevision: number,
  session?: ClientSession,
) {
  const records = await db
    .collection<OrchestratorRecord>("orchestrators")
    .find(
      {
        validated: true,
        lifecycle: { $ne: "unregistered" },
        "definition.enabled": true,
        "definition.domainAdapter.id": "booklet",
        "definition.domainAdapter.version": "2",
        "definition.responseMode": "raw-v1",
      },
      { session, limit: 10 },
    )
    .toArray();
  const matches = [];
  for (const record of records) {
    // Mirror Run admission so a paid start never meets a predictable refusal:
    // booklet Runs carry no browser inputs and no legacy mapping.
    if (
      (record.definition.legacyInputs?.length ?? 0) ||
      record.definition.inputs.some((field) => field.required)
    )
      continue;
    const row = await db.collection("bookletWorkflowPolicies").findOne(
      {
        profileId,
        profileRevision,
        orchestratorId: record._id,
        configurationRevision: record.revision,
      },
      { session },
    );
    if (row) matches.push({ record, row });
  }
  if (matches.length !== 1) throw unavailable();
  const [{ record, row }] = matches;
  const parsed = bookletPolicyDefaultsSchema.safeParse({
    capacity: row.capacity,
    retryDefaults: row.retryDefaults,
    imageChecks: row.imageChecks,
  });
  if (
    !parsed.success ||
    parsed.data.capacity.id !== profileId ||
    parsed.data.capacity.revision !== profileRevision
  )
    throw unavailable();
  return {
    orchestratorId: record._id,
    configurationRevision: record.revision,
    ...parsed.data,
  };
}

function bookletTerms(terms: ConsumptionTerms) {
  return terms.productType === "booklet" && terms.productSchemaVersion === 1;
}

export async function bookletPackageSummary(
  db: Db,
  catalogId: string,
  session?: ClientSession,
): Promise<BookletPackageSummary | null> {
  // A published version is immutable. Read the live head in the same snapshot
  // as the policy when validating an administrator's selection.
  const revision = session
    ? (
        await db
          .collection<{ _id: string; publishedRevision: number | null }>(
            "commerceCatalogs",
          )
          .findOne(
            { _id: catalogId },
            { session, projection: { publishedRevision: 1 } },
          )
      )?.publishedRevision
    : undefined;
  if (session && !revision) return null;
  const publication = await publishedCatalog(
    db,
    catalogId,
    revision ?? undefined,
  );
  if (
    !publication ||
    publication.definition.kind !== "consumption" ||
    !bookletTerms(publication.definition.terms)
  )
    return null;
  const terms = publication.definition.terms;
  let pack: BookletPackage;
  try {
    pack = bookletPackageFrom(publication.definition.fields, terms);
  } catch {
    return null;
  }
  let available = true;
  try {
    const config = await configuration(
      db,
      pack.executionProfileId,
      pack.executionProfileRevision,
      session,
    );
    validatePackageCapacity(pack, config.capacity);
  } catch {
    available = false;
  }
  return {
    catalogId,
    revision: publication.revision,
    quoteHash: publication.hash,
    credits: terms.credits,
    entitlementDays: terms.entitlementDays,
    storyPages: pack.storyPages,
    includeCover: pack.includeCover,
    maxCharacters: pack.maxCharacters,
    maxLocations: pack.maxLocations,
    maxPanelsPerPage: pack.maxPanelsPerPage,
    styleSamples: pack.styleSamples,
    languages: pack.languages.map((l) => ({ ...l })),
    allowances: terms.allowances.map((a) => ({
      category: a.category,
      unit: a.unit,
      included: a.included,
      extraCredits: a.extraCredits,
    })),
    available,
  };
}

/**
 * Private booklet application facade for routes and Server Components. The actor
 * comes only from a verified session. Each command rechecks module, account and
 * ownership through the delivered services; stable keys make every committed
 * effect resumable, and changed payloads under the same key conflict.
 */
/** One book on the library page (#64, row 7). */
export type BookletLibraryEntry = {
  title: string;
  completed: boolean;
  status: BookletLibraryStatus;
  locks: BookletChangeLocks;
  simulated: boolean;
  coverAssetId: string | null;
};

export function bookletApplication(
  db: Db,
  actor: CreditActor,
  options: {
    types: readonly ProductType[];
    /** Fetches and stores a pending decision's native form (tests stub the provider). */
    loadDecisionForm?: (decision: Decision, job: AiJob) => Promise<unknown>;
    /** The long poll's waits; tests shorten them. */
    longPoll?: { timeoutMs?: number; checkMs?: number };
    /** How long a change at a question waits for the waiting Run to end; tests shorten it. */
    changeWaitMs?: number;
  },
) {
  const changeWaitMs = options.changeWaitMs ?? 25_000;
  const base = bookletRepository(db, actor);
  const repo = bookletRepositoryV2(db, actor);
  const lifecycle = bookletLifecycleV2(db, actor);
  const deletion = bookletDeletion(db, actor);
  const types = options.types;
  const loadDecisionForm =
    options.loadDecisionForm ??
    ((decision: Decision, job: AiJob) => decisionView(decision, job, db));

  function validateBrief(
    pack: BookletPackage,
    brief: z.infer<typeof bookletStartCommandSchema>["brief"],
  ) {
    if (
      !pack.languages.some(
        (l) =>
          l.tag === brief.language.tag &&
          l.direction === brief.language.direction,
      ) ||
      brief.characters.length > pack.maxCharacters ||
      brief.locations.length > pack.maxLocations
    )
      throw new AppError(
        "BOOKLET_INVALID",
        "The brief exceeds the selected package.",
        400,
      );
  }

  // One Run per committed consumption flow. Keys derive from the flow (not the
  // browser key), so a saved-but-unstarted step can be resumed after a reload.
  const flowKey = (flowId: string) => "booklet-flow:" + flowId;
  const startFlow = (orderId: string) =>
    fingerprint([orderId, "booklet-initial"]);
  const pending = (message: string) =>
    new AppError("BOOKLET_START_PENDING", message, 409);

  async function existingRun(
    runKey: string,
    productionId: string,
  ): Promise<BookletRunReference | null> {
    const job = await aiJobs(db).findOne({
      _id: fingerprint([actor.uid, runKey]),
      uid: actor.uid,
    });
    if (!job) return null;
    if (
      job.run?.target?.adapter !== "booklet" ||
      job.run.target.id !== productionId
    )
      throw bookletConflict("Run request key was reused with changed inputs.");
    return { productionId, runId: job.run.logicalId };
  }

  /**
   * The gate for finishing as is (owner decision 2026-12-22), before the repository's own
   * checks: an unfinished, unexpired book whose newest Run ended at its limit, with no Run
   * or saved step still to run.
   */
  async function finishable(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
    latest: AiJob | null,
  ) {
    return (
      p.lifecycleState === "in-progress" &&
      !(p.expiresAt && p.expiresAt.getTime() <= Date.now()) &&
      !!latest &&
      endedAtBookLimit(
        latest,
        p.stopRequested?.reason ?? null,
        textAllowanceSpent(p),
      ) &&
      (latest.status === "succeeded" || canStartNewAttempt(latest)) &&
      (await unboundFlow(p.orderId)) === null
    );
  }

  async function latestRun(productionId: string) {
    return aiJobs(db).findOne(
      {
        uid: actor.uid,
        "run.target.adapter": "booklet",
        "run.target.version": "2",
        "run.target.id": productionId,
      },
      { sort: { createdAt: -1, _id: -1 } },
    );
  }

  /** `latestRun` for several productions in one read (#64). */
  async function latestRuns(productionIds: string[]) {
    if (!productionIds.length) return new Map<string, AiJob>();
    // Sort only the keys, then read the chosen jobs: whole job documents never
    // pass through the in-memory sort.
    const latest = await aiJobs(db)
      .aggregate<{ _id: string; jobId: string }>([
        {
          $match: {
            uid: actor.uid,
            "run.target.adapter": "booklet",
            "run.target.version": "2",
            "run.target.id": { $in: productionIds },
          },
        },
        { $project: { _id: 1, createdAt: 1, "run.target.id": 1 } },
        { $sort: { createdAt: -1, _id: -1 } },
        { $group: { _id: "$run.target.id", jobId: { $first: "$_id" } } },
      ])
      .toArray();
    const jobs = new Map(
      (
        await aiJobs(db)
          .find({
            _id: { $in: latest.map((row) => row.jobId) },
            uid: actor.uid,
          })
          .toArray()
      ).map((job) => [job._id, job]),
    );
    return new Map(
      latest.flatMap((row) => {
        const job = jobs.get(row.jobId);
        return job ? [[row._id, job] as const] : [];
      }),
    );
  }

  async function enqueue(
    productionId: string,
    runKey: string,
    workflowId: string,
    predecessorId: string | null,
    inputs: Record<string, string> = {},
  ): Promise<BookletRunReference> {
    try {
      const p = await repo.getProduction(productionId);
      const config = await configuration(
        db,
        p.creativeConfigSnapshot.executionProfileId,
        p.creativeConfigSnapshot.executionProfileRevision,
      );
      const run = await enqueueBookletRun(db, actor, productionId, {
        key: runKey,
        workflowId,
        orchestratorId: config.orchestratorId,
        configurationRevision: config.configurationRevision,
        inputs,
        predecessorId,
      });
      return { productionId, runId: run.id };
    } catch (error) {
      // The flow (and any charge) is committed: only a same-key retry may
      // resume it. A new key would be refused while this flow stays active.
      if (error instanceof AppError && error.status < 500)
        throw pending(
          // The per-account cap counts books paused for the owner's review,
          // so this refusal lasts until one of them finishes.
          error.code === "AI_CONCURRENCY_LIMIT"
            ? bookletBusyMessage
            : "This step is saved, but it couldn’t start yet. Try again.",
        );
      throw error;
    }
  }

  /** The order's committed flow with no Run yet, if any. */
  async function unboundFlow(orderId: string) {
    return (await unboundFlows([orderId])).get(orderId) ?? null;
  }

  /** `unboundFlow` for several orders, one read per kind of document (#64). */
  async function unboundFlows(orderIds: string[]) {
    const result = new Map<string, string>();
    if (!orderIds.length) return result;
    const orders = await db
      .collection<{ _id: string; activeWorkflow: string | null }>(
        "consumptionOrders",
      )
      .find(
        { _id: { $in: orderIds }, "value.ownerId": actor.uid },
        { projection: { activeWorkflow: 1 } },
      )
      .toArray();
    const flowIds = orders.flatMap((order) => order.activeWorkflow ?? []);
    if (!flowIds.length) return result;
    const [flows, runs] = await Promise.all([
      db
        .collection<{ _id: string; jobId: string | null }>(
          "consumptionWorkflows",
        )
        .find(
          { _id: { $in: flowIds }, uid: actor.uid },
          { projection: { jobId: 1 } },
        )
        .toArray(),
      aiJobs(db)
        .find(
          { uid: actor.uid, "consumption.workflowId": { $in: flowIds } },
          { projection: { "consumption.workflowId": 1 } },
        )
        .toArray(),
    ]);
    const bound = new Set(runs.map((run) => run.consumption?.workflowId));
    for (const order of orders) {
      const flow = flows.find((f) => f._id === order.activeWorkflow);
      if (flow && !flow.jobId && !bound.has(flow._id))
        result.set(order._id, flow._id);
    }
    return result;
  }

  /** Any Run already admitted for this flow, whatever key created it. */
  function runForFlow(flowId: string) {
    return aiJobs(db).findOne(
      { uid: actor.uid, "consumption.workflowId": flowId },
      { projection: { run: 1 } },
    );
  }

  /** Predecessor chaining for an eligible failed/cancelled attempt; a fresh
   * logical Run after verified success. Active or uncertain work keeps control. */
  function successorOf(latest: AiJob | null) {
    if (!latest) throw bookletConflict("Start this booklet before continuing.");
    if (latest.status === "succeeded") return null;
    if (canStartNewAttempt(latest)) return latest._id;
    throw bookletConflict(
      "The current step is still running or its outcome is being confirmed.",
    );
  }

  /** The owned live book of a production, with its current version. */
  async function bookOf(p: Awaited<ReturnType<typeof repo.getProduction>>) {
    const book = await db
      .collection<{
        _id: string;
        title: string;
        currentProductionId: string | null;
      }>("bookletBooks")
      .findOne(
        { _id: p.bookletId, ownerId: actor.uid, "deletion.deletedAt": null },
        { projection: { title: 1, currentProductionId: 1 } },
      );
    if (!book) throw bookletMissing();
    return book;
  }

  // #41: only the latest version can change, and a page edit and a new
  // version never run at once. A newer version still unpaid (a draft) does
  // not count; the picker keeps listing this version until it starts.
  async function changeLocks(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
    currentProductionId: string | null,
  ): Promise<BookletChangeLocks> {
    return (await changeLocksOf([{ p, currentProductionId }]))[0];
  }

  /** `changeLocks` for several productions, one read per kind (#64). */
  async function changeLocksOf(
    entries: {
      p: Awaited<ReturnType<typeof repo.getProduction>>;
      currentProductionId: string | null;
    }[],
    latest?: Map<string, AiJob>,
  ): Promise<BookletChangeLocks[]> {
    const currentIds = entries.flatMap(({ p, currentProductionId }) =>
      currentProductionId && currentProductionId !== p._id
        ? [currentProductionId]
        : [],
    );
    const currents = currentIds.length
      ? await db
          .collection<{
            _id: string;
            lifecycleState: string;
            sourceProductionId?: string | null;
          }>("bookletProductions")
          .find(
            { _id: { $in: currentIds }, ownerId: actor.uid },
            { projection: { lifecycleState: 1, sourceProductionId: 1 } },
          )
          .toArray()
      : [];
    const newer = entries.map(({ p, currentProductionId }) => {
      if (currentProductionId === p._id) return false;
      const current = currents.find((c) => c._id === currentProductionId);
      return !(
        current?.lifecycleState === "draft" &&
        current.sourceProductionId === p._id
      );
    });
    // A finished book back in progress is running a page edit, and any Run
    // still working (or a saved step not yet started) is work on it too.
    const checked = entries.filter(
      ({ p }, index) =>
        !newer[index] &&
        p.currentManifestRevisionId &&
        p.lifecycleState !== "in-progress",
    );
    const [runs, flows] = await Promise.all([
      latest ?? latestRuns(checked.map(({ p }) => p._id)),
      unboundFlows(checked.map(({ p }) => p.orderId)),
    ]);
    return entries.map(({ p }, index) => {
      if (newer[index])
        return { pages: "newer-version", version: "newer-version" };
      const run = runs.get(p._id) ?? null;
      const working =
        !!p.currentManifestRevisionId &&
        (p.lifecycleState === "in-progress" ||
          (run !== null &&
            run.status !== "succeeded" &&
            !canStartNewAttempt(run)) ||
          flows.has(p.orderId));
      return working
        ? { pages: "busy", version: "busy" }
        : { pages: null, version: null };
    });
  }
  const newerVersionMessage = "Only the latest finished version can be edited.";
  const busyBookMessage =
    "Wait until the work in progress on this book finishes.";
  const lockMessage = (lock: BookletChangeLocks["pages"]) =>
    lock === "busy" ? busyBookMessage : newerVersionMessage;

  // T1: match books whose approved story title fits the picker search query.
  async function matchingTitleBookletIds(pattern: string): Promise<string[]> {
    const revs = await db
      .collection<{ _id: string; productionId: string }>("bookletRevisions")
      .find(
        {
          ownerId: actor.uid,
          kind: "concept",
          "content.title": { $regex: pattern, $options: "i" },
        },
        { projection: { _id: 1, productionId: 1 } },
      )
      .toArray();
    if (!revs.length) return [];
    const matchedRevIds = new Set(revs.map((r) => r._id));
    const prods = await db
      .collection<{
        _id: string;
        bookletId: string;
        stageLocks?: { story?: unknown };
        subjects?: {
          kind: string;
          artifacts: { kind: string; acceptedRevisionId?: string | null }[];
        }[];
      }>("bookletProductions")
      .find(
        {
          _id: { $in: [...new Set(revs.map((r) => r.productionId))] },
          ownerId: actor.uid,
          lifecycleState: { $ne: "draft" },
        },
        { projection: { bookletId: 1, stageLocks: 1, subjects: 1 } },
      )
      .toArray();
    return [
      ...new Set(
        prods
          .filter((p) => {
            const artifacts = (p.subjects ?? [])
              .filter((s) => s.kind === "book")
              .flatMap((s) => s.artifacts);
            const concept = artifacts.find((a) => a.kind === "concept");
            const approved =
              Boolean(p.stageLocks?.story) ||
              artifacts.some(
                (a) => a.kind === "outline" && a.acceptedRevisionId,
              );
            return (
              approved &&
              Boolean(
                concept?.acceptedRevisionId &&
                matchedRevIds.has(concept.acceptedRevisionId),
              )
            );
          })
          .map((p) => p.bookletId),
      ),
    ];
  }

  // T1: the book is called by its approved story title once the outline is
  // accepted (or the story stage is locked); until then, by its idea text.
  async function displayTitle(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
    stored: string,
  ) {
    return (await displayTitles([{ p, stored }]))[0];
  }

  /** The display title of several productions, one read of their concepts. */
  async function displayTitles(
    entries: {
      p: Awaited<ReturnType<typeof repo.getProduction>>;
      stored: string;
    }[],
  ) {
    const conceptOf = (p: Awaited<ReturnType<typeof repo.getProduction>>) => {
      const artifacts = p.subjects
        .filter((s) => s.kind === "book")
        .flatMap((s) => s.artifacts);
      const concept = artifacts.find((a) => a.kind === "concept");
      const approved =
        Boolean(p.stageLocks.story) ||
        artifacts.some((a) => a.kind === "outline" && a.acceptedRevisionId);
      return approved ? (concept?.acceptedRevisionId ?? null) : null;
    };
    const revisionIds = entries.flatMap(({ p }) => conceptOf(p) ?? []);
    const concepts = revisionIds.length
      ? await db
          .collection<{
            _id: string;
            content: { kind?: string; title?: string };
          }>("bookletRevisions")
          .find(
            { _id: { $in: revisionIds }, ownerId: actor.uid },
            { projection: { "content.kind": 1, "content.title": 1 } },
          )
          .toArray()
      : [];
    return entries.map(({ p, stored }) => {
      const content = concepts.find((c) => c._id === conceptOf(p))?.content;
      return content?.kind === "concept" && content.title?.trim()
        ? content.title.trim()
        : stored;
    });
  }

  /**
   * The current names of the characters and places, by subject: a rename changes the
   * description, never the subject's label (#251).
   */
  async function currentNames(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
  ) {
    const subjectOf = new Map(
      p.subjects.flatMap((s) =>
        s.artifacts.flatMap((a) =>
          a.kind === "description" && a.acceptedRevisionId
            ? [[a.acceptedRevisionId, s.id] as const]
            : [],
        ),
      ),
    );
    const names = new Map<string, string>();
    if (!subjectOf.size) return names;
    const rows = await db
      .collection<{ _id: string; content?: { name?: unknown } }>(
        "bookletRevisions",
      )
      .find(
        { _id: { $in: [...subjectOf.keys()] }, ownerId: actor.uid },
        { projection: { "content.name": 1 } },
      )
      .toArray();
    for (const row of rows) {
      const name = row.content?.name;
      // The page's contract allows 160 characters, as a label does.
      if (typeof name === "string" && name.trim() && name.trim().length <= 160)
        names.set(subjectOf.get(row._id)!, name.trim());
    }
    return names;
  }

  /** The first page's picture of each finished version, as the reader shows it. */
  async function manifestCovers(
    ps: Awaited<ReturnType<typeof repo.getProduction>>[],
  ) {
    const covers = new Map<string, string>();
    const manifestIds = ps.flatMap((p) => p.currentManifestRevisionId ?? []);
    if (!manifestIds.length) return covers;
    const manifests = await db
      .collection<{
        _id: string;
        productionId: string;
        content: { kind?: string; pages?: { assetId: string }[] };
      }>("bookletRevisions")
      .find(
        { _id: { $in: manifestIds }, ownerId: actor.uid },
        {
          projection: {
            productionId: 1,
            "content.kind": 1,
            "content.pages": 1,
          },
        },
      )
      .toArray();
    for (const p of ps) {
      const manifest = manifests.find(
        (m) => m._id === p.currentManifestRevisionId,
      );
      const first = manifest?.content.pages?.[0]?.assetId;
      if (manifest?.content.kind === "book-manifest" && first)
        covers.set(p._id, first);
    }
    return covers;
  }

  /**
   * The failed step the creator may be granted one more attempt for: the same
   * eligibility `authorizeRetry` enforces (one shared predicate), found without
   * reading the large request. The page's Retry button and Continue both use it.
   */
  async function retryCandidate(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
  ): Promise<{ callId: string } | null> {
    const failed = await db
      .collection<
        Pick<
          WorkV2,
          | "callId"
          | "actionKey"
          | "category"
          | "retryOrdinal"
          | "service"
          | "operation"
          | "targetIds"
          | "correctionRootId"
          | "status"
          | "stop"
          | "retryAuthorization"
        >
      >("bookletWork")
      .find(
        {
          ownerId: actor.uid,
          productionId: p._id,
          status: "failed",
          // Observers store retryable false once the allowance is used, so the
          // creator's retry is found by the allowance below, not by that flag.
          // The Manager's own failures and step-limit stops keep their rules.
          service: { $ne: "manager" },
          stop: { $exists: false },
          requestPayload: { $exists: true },
          retryAuthorization: { $exists: false },
        },
        {
          projection: {
            callId: 1,
            actionKey: 1,
            category: 1,
            retryOrdinal: 1,
            service: 1,
            operation: 1,
            targetIds: 1,
            correctionRootId: 1,
            status: 1,
            stop: 1,
            retryAuthorization: 1,
          },
          sort: { updatedAt: -1 },
          // Superseded attempts of retried actions also match; leave room past them.
          limit: 25,
        },
      )
      .toArray();
    for (const row of failed) {
      const newest = await db
        .collection<{ callId: string }>("bookletWork")
        .findOne(
          {
            ownerId: actor.uid,
            productionId: p._id,
            actionKey: row.actionKey,
          },
          { sort: { retryOrdinal: -1 }, projection: { callId: 1 } },
        );
      if (retryGrantable(p, row, newest?.callId ?? null))
        return { callId: row.callId };
    }
    return null;
  }

  /**
   * Whether the booklet is paused because of this failed step, so a Continue may
   * grant its retry: the Manager paused, the step is the newest work of a specialist,
   * and the checkpoint names it (its last result, or a recent journal entry). A pause
   * for a usage gate, a question or a step limit grants nothing.
   */
  async function pausedOnFailure(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
    callId: string,
  ): Promise<boolean> {
    const state = p.checkpoint as {
      pending?: { action?: unknown } | null;
      lastResult?: { document?: { id?: unknown }; callId?: unknown };
      journal?: { ref?: unknown }[];
    } | null;
    const works = db.collection<{
      callId: string;
      failureReason?: string;
      lane?: number;
      runId?: string;
    }>("bookletWork");
    const newestOf = (filter: object) =>
      works.findOne(
        {
          ownerId: actor.uid,
          productionId: p._id,
          service: { $ne: "manager" },
          ...filter,
        },
        {
          sort: { updatedAt: -1 },
          projection: { callId: 1, failureReason: 1, lane: 1 },
        },
      );
    let newest = await newestOf({});
    // K12: pictures drawn or checked beside the failed one in the same Run may have
    // finished after it; they do not make its failure an old one.
    if (newest?.lane && newest.callId !== callId) {
      const failed = await works.findOne(
        { ownerId: actor.uid, productionId: p._id, callId },
        { projection: { lane: 1, runId: 1 } },
      );
      if (failed?.lane)
        newest = await newestOf({
          $or: [
            { callId },
            { lane: { $exists: false } },
            { runId: { $ne: failed.runId } },
          ],
        });
    }
    if (newest?.callId !== callId) return false;
    // A drawn picture lost before it was stored: the app paused for it, whatever the
    // Manager's checkpoint says.
    if (newest.failureReason === lostPicture.reason) return true;
    if (state?.pending?.action !== "pause") return false;
    const named =
      state.lastResult?.document?.id === callId ||
      state.lastResult?.callId === callId ||
      (state.journal ?? []).some((entry) => entry?.ref === callId);
    return named;
  }

  /** Advisory eligibility for the UI. Commands remain authoritative. */
  async function availableActions(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
    locks: BookletChangeLocks,
    names: Map<string, string>,
  ): Promise<BookletView["actions"]> {
    const latest = await latestRun(p._id);
    const terminal =
      latest !== null &&
      (latest.status === "succeeded" || canStartNewAttempt(latest));
    const running = latest !== null && !terminal;
    // A committed step without a Run is resumed, never replaced.
    const resume = (await unboundFlow(p.orderId)) !== null;
    const live =
      p.lifecycleState === "in-progress" &&
      !(p.expiresAt && p.expiresAt <= new Date());
    const retry = live ? await retryCandidate(p) : null;
    const revisions: BookletView["actions"]["revisions"] = [];
    if (
      !running &&
      !resume &&
      locks.pages === null &&
      (p.lifecycleState === "in-progress" ||
        p.lifecycleState === "completed") &&
      !(p.expiresAt && p.expiresAt <= new Date())
    ) {
      const order = await db
        .collection<{
          _id: string;
          value: { state: string; terms: ConsumptionTerms };
          locks: string[];
        }>("consumptionOrders")
        .findOne({ _id: p.orderId, "value.ownerId": actor.uid });
      const kinds = {
        story: [],
        style: ["style-sample"],
        reference: ["character", "location"],
        page: ["page"],
      } as const;
      for (const allowance of order?.value.state === "started"
        ? order.value.terms.allowances
        : []) {
        const category = allowance.category as keyof typeof kinds;
        if (!(category in kinds) || order!.locks.includes(category)) continue;
        const lock = category === "reference" ? "references" : category;
        if (bookletStageLocked(p, lock)) continue;
        const subjects = p.subjects
          .filter((s) =>
            (kinds[category] as readonly string[]).includes(s.kind),
          )
          .map((s) => ({
            id: s.id,
            label: names.get(s.id) ?? s.label,
            pageRole: s.pageRole,
          }));
        if (allowance.unit === "subject" && !subjects.length) continue;
        revisions.push({
          category,
          unit: allowance.unit,
          allSubjectsRequired: category === "style",
          subjects: allowance.unit === "subject" ? subjects : [],
        });
      }
    }
    return {
      running,
      resume,
      continue: live && terminal && !resume,
      retry,
      revisions,
    };
  }

  /**
   * R06 at a question: what a change typed at the open turn would revise, read from the
   * artifacts the turn shows. One category, open and in the order's terms, or nothing:
   * the text is then an ordinary answer.
   */
  async function changeScope(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
    last: BookletConversation["turns"][number] | undefined,
    names: Map<string, string>,
  ): Promise<BookletConversation["change"]> {
    // Before the book is assembled: afterwards a page changes through the page edit.
    if (
      !last ||
      last.status !== "open" ||
      p.lifecycleState !== "in-progress" ||
      p.currentManifestRevisionId !== null
    )
      return null;
    const shown = new Set(
      turnReferences(last.turn).map(({ target }) => target.artifactId),
    );
    if (!shown.size) return null;
    const found = p.subjects.flatMap((subject) => {
      const artifact = subject.artifacts.find((a) => shown.has(a.id));
      if (!artifact) return [];
      const category =
        subject.kind === "book"
          ? artifact.kind === "style"
            ? "style"
            : "story"
          : subject.kind === "style-sample"
            ? "style"
            : subject.kind === "page"
              ? "page"
              : "reference";
      return [{ category, id: subject.id, label: subject.label } as const];
    });
    const category = found[0]?.category;
    if (!category || found.some((f) => f.category !== category)) return null;
    const gate = (await revisionGates(p)).find((g) => g.category === category);
    if (!gate || gate.locked) return null;
    const subjects =
      category === "story"
        ? []
        : category === "style"
          ? p.subjects
              .filter((s) => s.kind === "style-sample")
              .map((s) => ({ id: s.id, label: s.label }))
          : found.map((f) => ({
              id: f.id,
              label: names.get(f.id) ?? f.label,
            }));
    if (category !== "story" && !subjects.length) return null;
    // A change nobody can make or buy is said at once, not offered and then refused (#251).
    // One left-out character or place still leaves the others; the rest go together.
    const out = new Set(gate.soldOut);
    const named = subjects.map((s) => ({ ...s, soldOut: out.has(s.id) }));
    return {
      category,
      subjects: named,
      soldOut:
        out.has(null) ||
        (named.length > 0 &&
          (category === "reference"
            ? named.every((s) => s.soldOut)
            : named.some((s) => s.soldOut))),
    };
  }

  /** R06 gates for Book details: open/locked per category and what the
   * order's frozen package still includes. Display only; every quote and
   * start rechecks the same locks and allowances. */
  async function revisionGates(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
  ): Promise<
    (BookletView["gates"][number] & { soldOut: (string | null)[] })[]
  > {
    const order = await db
      .collection<{
        _id: string;
        value: { terms: ConsumptionTerms };
        locks: string[];
      }>("consumptionOrders")
      .findOne({ _id: p.orderId, "value.ownerId": actor.uid });
    if (!order) return [];
    const used = await db
      .collection<{ category: string; subjectId: string | null }>(
        "consumptionAllocations",
      )
      .find(
        {
          orderId: order._id,
          "funding.kind": "included",
          revoked: false,
        },
        { projection: { category: 1, subjectId: 1 } },
      )
      .toArray();
    const kinds: Record<string, readonly string[]> = {
      style: ["style-sample"],
      reference: ["character", "location"],
      page: ["page"],
    };
    const closed =
      p.lifecycleState === "closed" ||
      (p.expiresAt !== null && p.expiresAt <= new Date());
    const gates: Awaited<ReturnType<typeof revisionGates>> = [];
    for (const allowance of order.value.terms.allowances) {
      const category = allowance.category;
      if (!["story", "style", "reference", "page"].includes(category)) continue;
      const stage = (
        category === "reference" ? "references" : category
      ) as Parameters<typeof bookletStageLocked>[1];
      // Per-subject allowances before any subject exists: one item's worth.
      const found = p.subjects.filter((s) => kinds[category]?.includes(s.kind));
      const subjects =
        allowance.unit === "subject" && found.length ? found : [null];
      const included = subjects.reduce((sum, subject) => {
        const count = used.filter(
          (u) =>
            u.category === category &&
            (subject === null || u.subjectId === subject.id),
        ).length;
        return sum + Math.max(0, allowance.included - count);
      }, 0);
      gates.push({
        // Subjects with no included change left, when none can be bought (#251).
        soldOut:
          allowance.extraCredits === null
            ? subjects
                .filter(
                  (subject) =>
                    used.filter(
                      (u) =>
                        u.category === category &&
                        (allowance.unit === "request" ||
                          u.subjectId === subject?.id),
                    ).length >= allowance.included,
                )
                .map((subject) => subject?.id ?? null)
            : [],
        category: category as BookletView["gates"][number]["category"],
        locked:
          closed ||
          order.locks.includes(category) ||
          bookletStageLocked(p, stage),
        included,
        extraCredits: allowance.extraCredits,
      });
    }
    return gates;
  }

  /** Resumable: book → queued order → v2 production → paid start → Run.
   * A successor (R06 new version) joins the existing book and records its
   * predecessor; the predecessor production is never changed. */
  async function sourcePackage(
    p: Awaited<ReturnType<typeof repo.getProduction>>,
  ) {
    const order = await db
      .collection<{ _id: string; value: { terms: ConsumptionTerms } }>(
        "consumptionOrders",
      )
      .findOne(
        { _id: p.orderId, "value.ownerId": actor.uid },
        { projection: { "value.terms.identity": 1, "value.terms.credits": 1 } },
      );
    if (!order) throw bookletMissing();
    return {
      catalogId: "consumption:" + order.value.terms.identity.id,
      credits: order.value.terms.credits,
      storyPages: p.creativeConfigSnapshot.storyPages,
      includeCover: p.creativeConfigSnapshot.includeCover,
    };
  }

  type SourcePackage = Awaited<ReturnType<typeof sourcePackage>>;
  function matchesSource(item: BookletPackageSummary, source: SourcePackage) {
    return (
      item.catalogId === source.catalogId &&
      item.credits === source.credits &&
      item.storyPages === source.storyPages &&
      item.includeCover === source.includeCover
    );
  }

  async function beginProduction(
    input: BookletStartCommand,
    successor?: {
      bookletId: string;
      sourceProductionId: string;
      source: SourcePackage;
    },
  ): Promise<BookletRunReference> {
    const bookletId =
      successor?.bookletId ??
      fingerprint([actor.uid, "booklet-start-book", input.key]);
    const productionId = fingerprint([
      actor.uid,
      "booklet-start-production",
      input.key,
    ]);
    // First attempt only: reject a stale/changed quote or an oversized brief
    // before creating the owned book, so refusals leave no empty booklet.
    // Resumes skip this; the queued order already froze the accepted terms.
    if (
      !(await db
        .collection("consumptionOrders")
        .findOne(
          { "value.ownerId": actor.uid, "value.idempotencyKey": input.key },
          { projection: { _id: 1 } },
        ))
    ) {
      const item = await bookletPackageSummary(db, input.catalogId);
      if (!item?.available) throw unavailable();
      if (successor && !matchesSource(item, successor.source))
        throw bookletConflict(
          "A new version keeps the book's package. Review the quote again.",
        );
      if (
        item.revision !== input.revision ||
        item.quoteHash !== input.quoteHash
      )
        throw bookletConflict("The package changed. Review the quote again.");
      if (item.credits !== input.acceptedCredits)
        throw bookletConflict("The price changed. Review the quote again.");
      const publication = await publishedCatalog(db, input.catalogId);
      if (publication?.definition.kind !== "consumption") throw unavailable();
      validateBrief(
        bookletPackageFrom(
          publication.definition.fields,
          publication.definition.terms,
        ),
        input.brief,
      );
      // Refuse before anything is created: a refusal after the draft exists
      // keeps the request (pending), but a closed page would orphan it.
      if (!(await readSettings(db)).settings.runs.enabled)
        // "Unavailable", not a price conflict: the quote itself is still valid.
        throw new AppError(
          "BOOKLET_UNAVAILABLE",
          "Runs are disabled. Try again later.",
          409,
        );
      // The paid start rechecks atomically; this only avoids an unpaid draft.
      if (
        (await readWallet(db, actor.uid, { actor })).available <
        input.acceptedCredits
      )
        throw new AppError(
          "INSUFFICIENT_CREDITS",
          "There are not enough available credits.",
          409,
        );
    }
    if (!successor)
      await base.createBook({
        id: bookletId,
        title: input.title,
        key: input.key,
      });
    const order: OrderRow = await queueConsumption(
      db,
      actor,
      {
        key: input.key,
        targetId: productionId,
        catalogId: input.catalogId,
        revision: input.revision,
        quoteHash: input.quoteHash,
        inputHash: fingerprint({
          title: input.title,
          brief: input.brief,
          acceptedCredits: input.acceptedCredits,
        }),
      },
      types,
      async (session, row) => {
        if (!bookletTerms(row.value.terms)) throw unavailable();
        if (row.value.terms.credits !== input.acceptedCredits)
          throw bookletConflict("The price changed. Review the quote again.");
        const book = await db.collection("bookletBooks").findOne(
          {
            _id: bookletId as never,
            ownerId: actor.uid,
            "deletion.deletedAt": null,
          },
          { session },
        );
        if (!book) throw bookletMissing();
        const pack = bookletPackageFrom(row.fields, row.value.terms);
        const config = await configuration(
          db,
          pack.executionProfileId,
          pack.executionProfileRevision,
          session,
        );
        validatePackageCapacity(pack, config.capacity);
        validateBrief(pack, input.brief);
      },
    );
    const runKey = flowKey(startFlow(order.value.id));
    const prior = await existingRun(runKey, productionId);
    if (prior) return prior;
    const existing = await db.collection("bookletProductions").findOne(
      { _id: productionId as never, ownerId: actor.uid },
      {
        projection: {
          documentVersion: 1,
          bookletId: 1,
          orderId: 1,
          lifecycleState: 1,
        },
      },
    );
    if (!existing) {
      const pack = bookletPackageFrom(order.fields, order.value.terms);
      const config = await configuration(
        db,
        pack.executionProfileId,
        pack.executionProfileRevision,
      );
      await repo.createProduction(
        {
          id: productionId,
          bookletId,
          orderId: order.value.id,
          brief: input.brief,
          capacity: config.capacity,
          key: input.key,
          ...(successor
            ? { sourceProductionId: successor.sourceProductionId }
            : {}),
        },
        config.retryDefaults,
        config.imageChecks === undefined
          ? {}
          : { imageChecks: config.imageChecks },
      );
    } else if (
      existing.documentVersion !== 2 ||
      existing.bookletId !== bookletId ||
      existing.orderId !== order.value.id
    )
      throw bookletConflict("Production creation changed.");
    // The book, order and draft now exist. Any refusal from here on keeps
    // this exact request (BOOKLET_START_PENDING): editing would create a new
    // key and leave this draft unpaid and orphaned. Nothing is charged
    // before the paid start succeeds.
    if (
      (existing?.lifecycleState ?? "draft") === "draft" &&
      !(await readSettings(db)).settings.runs.enabled
    )
      throw pending("Runs are disabled. Your book is saved; try again later.");
    let workflowId: string;
    try {
      ({ workflowId } = await lifecycle.start(productionId));
    } catch (error) {
      if (error instanceof AppError && error.status < 500)
        throw pending(error.message);
      throw error;
    }
    // Paid and saved: enqueue reports a refusal as BOOKLET_START_PENDING.
    return enqueue(productionId, runKey, workflowId, null);
  }

  async function continueWith(
    productionId: string,
    key: string,
    lateReply?: { requestId: string; text: string },
    refuseStopped = false,
  ): Promise<BookletRunReference> {
    const p = await repo.getProduction(productionId);
    const runKey = flowKey(fingerprint([p.orderId, "continue", key]));
    const prior = await existingRun(runKey, productionId);
    if (prior) return prior;
    const inputs = lateReply ? await lateInputs(productionId, lateReply) : {};
    const predecessorId = successorOf(await latestRun(productionId));
    const workflowId = await lifecycle.continue(productionId, key, lateReply, {
      refuseStopped,
    });
    return enqueue(productionId, runKey, workflowId, predecessorId, inputs);
  }

  /**
   * Continue, for the creator's press and for the server's own continuation of a Run that
   * ended at its step budget (#64, K8): one operation with one set of checks, never two.
   * The retry grant is the creator's own (the pause says "Press Continue" and that press
   * is the grant for the failed step's one more attempt, owner decision 2026-12-19), so the
   * server's continuation does not give it.
   */
  async function continueBooklet(
    productionId: string,
    key: string,
    options: {
      lateReply?: { requestId: string; text: string };
      grantRetry: boolean;
    },
  ): Promise<BookletRunReference> {
    if (!options.lateReply) {
      const p = await repo.getProduction(productionId);
      if (p.lifecycleState === "completed")
        return await retryCharge(productionId);
      const latest = await latestRun(productionId);
      if (
        options.grantRetry &&
        p.lifecycleState === "in-progress" &&
        latest &&
        canStartNewAttempt(latest) &&
        (await unboundFlow(p.orderId)) === null
      ) {
        const grant = await retryCandidate(p);
        if (grant && (await pausedOnFailure(p, grant.callId)))
          try {
            await repo.authorizeRetry(productionId, {
              callId: grant.callId,
              key,
            });
          } catch (error) {
            // A concurrent Continue granted it first: the grant is done.
            const row = await repo
              .getWork(productionId, grant.callId)
              .catch(() => null);
            if (!row?.retryAuthorization) throw error;
          }
      }
    }
    // The server's own continuation never starts past a stop flagged since it looked:
    // the flag is read again inside the Continue transaction. The creator's press clears it.
    return continueWith(
      productionId,
      key,
      options.lateReply,
      !options.grantRetry,
    );
  }

  /**
   * Continue on a finished book whose last charge could not be confirmed (#64,
   * question a): it only retries that confirmation. The parked job goes back to
   * the worker once, which settles it from its saved execution or parks it
   * again; the credits stay held throughout. A repeat press changes nothing.
   */
  async function retryCharge(
    productionId: string,
  ): Promise<BookletRunReference> {
    const job = await latestRun(productionId);
    const ended =
      !!job?.execution && !["running", "paused"].includes(job.execution.status);
    if (!job?.run || !ended)
      throw bookletConflict("Only unfinished production can continue.");
    const reference = { productionId, runId: job.run.logicalId };
    // Already with the worker: requeued by an earlier press, or still retried on
    // its own backoff after a failed settlement. Nothing to change.
    if (job.status === "unknown") return reference;
    const now = new Date();
    const retried =
      ["needs-review", "settlement-blocked"].includes(job.status) &&
      chargeFailures.includes(job.failure ?? "") &&
      (
        await aiJobs(db).updateOne(
          {
            _id: job._id,
            uid: actor.uid,
            status: job.status,
            failure: job.failure,
            leaseUntil: { $lte: now },
          },
          {
            $set: { status: "unknown", nextAttemptAt: now, updatedAt: now },
            $unset: { failure: "" },
          },
        )
      ).modifiedCount === 1;
    if (!retried)
      throw bookletConflict("Only unfinished production can continue.");
    return reference;
  }

  /** Removes a "change" stop flag; any other reason (an account stop) stays. */
  async function clearChangeStop(productionId: string) {
    // Called while another error is being reported: its own failure must not replace
    // that error. The stop then stays, and Continue clears it.
    await db
      .collection("bookletProductions")
      .updateOne(
        {
          _id: productionId as never,
          ownerId: actor.uid,
          "stopRequested.reason": "change",
        },
        { $unset: { stopRequested: "" }, $inc: { version: 1 } },
      )
      .catch(() => undefined);
  }

  /**
   * R06 at a question: the creator's change request is their reply to the open question.
   * The Run waiting on it is flagged to stop, receives the reply and ends at its next
   * exchange; the reply stays the question's authentic answer, which the revision's
   * first exchange reads. A repeat finds each step done and only waits.
   */
  async function endForChange(
    productionId: string,
    question: Extract<
      z.infer<typeof bookletProductionCommandSchema>,
      { action: "start-revision" }
    >["question"] &
      object,
  ) {
    const ended = async () => {
      const latest = await latestRun(productionId);
      return (
        !latest || latest.status === "succeeded" || canStartNewAttempt(latest)
      );
    };
    if (await ended()) {
      // Nothing waits on the question any more: the change starts only if this reply
      // is the one the question holds, so the revision never runs without its request.
      const [asked] = await humanRequestsOf([productionId], question.requestId);
      const held = asked
        ? heldReplySchema.safeParse(
            (await receipts().findOne({ _id: asked.receiptId }))?.reply,
          )
        : null;
      if (!held?.success || held.data.key !== question.key)
        throw bookletConflict(
          "This question has closed. Continue the booklet, then ask for the change.",
        );
      return;
    }
    const p = await repo.getProduction(productionId);
    if (p.lifecycleState !== "in-progress")
      throw bookletConflict("Only unfinished production can take this change.");
    const human = (await humanRequests(productionId)).at(-1)?.human;
    if (human?.requestId !== question.requestId)
      throw bookletConflict("Only the latest question can take a change.");
    // A repeat confirm refreshes the flag's time: the page shows the handover as work
    // for a while after it (`changeStartShowMs`). An account or cancellation stop stays.
    if (!p.stopRequested || p.stopRequested.reason === "change") {
      const session = db.client.startSession();
      try {
        await session.withTransaction(() =>
          requestBookletStop(
            db,
            { ownerId: actor.uid, productionId },
            "change",
            session,
          ),
        );
      } finally {
        await session.endSession();
      }
    }
    try {
      await reply(productionId, { action: "reply", ...question });
    } catch (error) {
      // The reply did not go: the Run still waits, and must not stop on its next answer.
      await clearChangeStop(productionId);
      throw error;
    }
    for (const started = Date.now(); Date.now() - started < changeWaitMs;) {
      if (await ended()) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw pending(
      "Your change is saved. It starts when the current step ends. Try again.",
    );
  }

  /** A late reply answers only the last question, and only once it expired. */
  async function lateInputs(
    productionId: string,
    late: { requestId: string; text: string },
  ) {
    const human = (await humanRequests(productionId)).at(-1)?.human;
    if (human?.requestId !== late.requestId)
      throw bookletConflict("Only the latest question can take a late reply.");
    const matches = (await nativeDecisions([human])).filter((d) =>
      matchesRequest(d, human),
    );
    const decision = matches.length === 1 ? matches[0] : undefined;
    if (
      !decision ||
      confirmedHumanResponse(decision).status === "submitted" ||
      !(
        decision.status === "expired" ||
        (decision.form?.expiration_time ?? Infinity) * 1000 < Date.now()
      )
    )
      throw bookletConflict("This question can still be answered directly.");
    // Refuse before any flow is saved when the Manager can't receive it.
    const p = await repo.getProduction(productionId);
    const config = await configuration(
      db,
      p.creativeConfigSnapshot.executionProfileId,
      p.creativeConfigSnapshot.executionProfileRevision,
    );
    const manager = await db
      .collection<OrchestratorRecord>("orchestrators")
      .findOne(
        { _id: config.orchestratorId, revision: config.configurationRevision },
        { projection: { "definition.inputs": 1 } },
      );
    const names = manager?.definition.inputs.map((field) => field.name) ?? [];
    if (!lateInputNames.every((name) => names.includes(name)))
      throw bookletConflict("This Manager can't read a late reply yet.");
    return { late_reply_for: late.requestId, late_reply: late.text };
  }

  /** Enqueues the order's committed flow that has no Run (start, continuation
   * or revision). Idempotent by flow; needs no browser key. */
  async function resumeFlow(
    productionId: string,
  ): Promise<BookletRunReference> {
    const p = await repo.getProduction(productionId);
    const order = await db
      .collection<{ activeWorkflow: string | null }>("consumptionOrders")
      .findOne(
        { _id: p.orderId as never, "value.ownerId": actor.uid },
        { projection: { activeWorkflow: 1 } },
      );
    const flowId = order?.activeWorkflow;
    if (!flowId) throw bookletConflict("There is no saved step to resume.");
    const prior = await runForFlow(flowId);
    if (prior?.run) {
      if (prior.run.target?.id !== productionId) throw bookletMissing();
      return { productionId, runId: prior.run.logicalId };
    }
    if (!(await unboundFlow(p.orderId)))
      throw bookletConflict(
        "The current step is still running or its outcome is being confirmed.",
      );
    const revision = await db
      .collection("consumptionCharges")
      .findOne({ _id: flowId as never, uid: actor.uid, kind: "revision" });
    const predecessorId =
      flowId === startFlow(p.orderId) || revision
        ? null
        : successorOf(await latestRun(productionId));
    // A late reply committed with this flow still answers its question.
    const late =
      p.pendingLateReply?.flowId === flowId ? p.pendingLateReply : null;
    return enqueue(
      productionId,
      flowKey(flowId),
      flowId,
      predecessorId,
      late ? { late_reply_for: late.requestId, late_reply: late.text } : {},
    );
  }

  function revisionRequest(
    command: Extract<
      z.infer<typeof bookletProductionCommandSchema>,
      { action: "quote-revision" | "start-revision" }
    >,
  ) {
    // Scope only. Creative instructions are collected by Manager through
    // authentic Run decisions, so only the scope is bound by the quote.
    return {
      requestId: command.requestId,
      expectedVersion: command.expectedVersion,
      category: command.category,
      subjects: command.subjects,
      inputHash: fingerprint({
        category: command.category,
        subjects: [...command.subjects].sort(),
      }),
    };
  }

  function encodeCursor(scope: string, after: string) {
    return Buffer.from(JSON.stringify({ scope, after })).toString("base64url");
  }
  function decodeCursor(raw: string | null | undefined, scope: string) {
    if (!raw) return undefined;
    try {
      return z
        .strictObject({ scope: z.literal(scope), after: z.string().max(160) })
        .parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")))
        .after;
    } catch {
      throw new AppError("BOOKLET_INVALID", "Invalid pagination cursor.", 400);
    }
  }

  return {
    /** Domain picker rows: owned live books with a current production. */
    async picker(
      raw: { search?: string | null; cursor?: string | null } = {},
    ): Promise<{ rows: { id: string; title: string }[]; next: string | null }> {
      requireModule("booklets");
      if (
        !accessPermitsSession(
          await accountAccess(db, actor.uid),
          actor.authTime,
        )
      )
        throw new AppError("FORBIDDEN", "Account access is unavailable.", 403);
      const search = input(z.string().trim().max(80), raw.search ?? "");
      const scope = fingerprint([actor.uid, "booklet-picker", search]);
      const after = decodeCursor(raw.cursor, scope);
      const pattern = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matchedBookletIds = search
        ? await matchingTitleBookletIds(pattern)
        : [];
      const books = await db
        .collection<{
          _id: string;
          title: string;
          currentProductionId: string | null;
        }>("bookletBooks")
        .find(
          {
            ownerId: actor.uid,
            "deletion.deletedAt": null,
            currentProductionId: { $ne: null },
            ...(search
              ? matchedBookletIds.length
                ? {
                    $or: [
                      { title: { $regex: pattern, $options: "i" } },
                      { _id: { $in: matchedBookletIds } },
                    ],
                  }
                : { title: { $regex: pattern, $options: "i" } }
              : {}),
            ...(after ? { _id: { $gt: after } } : {}),
          },
          {
            projection: { title: 1, currentProductionId: 1 },
            sort: { _id: 1 },
            limit: pageLimit + 1,
          },
        )
        .toArray();
      const page = books.slice(0, pageLimit);
      // Never-started (unpaid) drafts are not booklets the user can open yet.
      const started = new Set(
        (
          await db
            .collection<{ _id: string }>("bookletProductions")
            .find(
              {
                _id: { $in: page.map((b) => b.currentProductionId!) },
                ownerId: actor.uid,
                lifecycleState: { $ne: "draft" },
              },
              { projection: { _id: 1 } },
            )
            .toArray()
        ).map((p) => p._id),
      );
      // R06: a new version becomes the book's current production before its
      // paid start. Until then the finished version it came from stays listed.
      const unpaid = page
        .map((b) => b.currentProductionId!)
        .filter((id) => !started.has(id));
      const kept = new Map(
        unpaid.length
          ? (
              await db
                .collection<{ _id: string; sourceProductionId: string }>(
                  "bookletProductions",
                )
                .find(
                  {
                    _id: { $in: unpaid },
                    ownerId: actor.uid,
                    sourceProductionId: { $type: "string" },
                  },
                  { projection: { sourceProductionId: 1 } },
                )
                .toArray()
            ).map((p) => [p._id, p.sourceProductionId])
          : [],
      );
      return {
        rows: page.flatMap((b) => {
          const current = b.currentProductionId!;
          const id = started.has(current) ? current : kept.get(current);
          return id ? [{ id, title: b.title }] : [];
        }),
        next:
          books.length > pageLimit
            ? encodeCursor(scope, page.at(-1)!._id)
            : null,
      };
    },

    async packages(
      raw: { cursor?: string | null } = {},
    ): Promise<BookletPackagePage> {
      requireModule("booklets");
      const scope = fingerprint([actor.uid, "booklet-packages"]);
      const after = decodeCursor(raw.cursor, scope);
      const heads = await db
        .collection<{ _id: string; publishedRevision: number | null }>(
          "commerceCatalogs",
        )
        .find(
          {
            _id: after
              ? { $regex: /^consumption:/, $gt: after }
              : { $regex: /^consumption:/ },
            publishedRevision: { $ne: null },
          },
          { projection: { _id: 1 }, sort: { _id: 1 }, limit: pageLimit + 1 },
        )
        .toArray();
      const page = heads.slice(0, pageLimit);
      const rows = [];
      for (const head of page) {
        const item = await bookletPackageSummary(db, head._id);
        if (item) rows.push(item);
      }
      return {
        rows,
        next:
          heads.length > pageLimit
            ? encodeCursor(scope, page.at(-1)!._id)
            : null,
      };
    },

    async quote(raw: unknown): Promise<BookletPackageSummary> {
      requireModule("booklets");
      const command = bookletQuoteCommandSchema.parse(raw);
      const item = await bookletPackageSummary(db, command.catalogId);
      if (!item?.available) throw unavailable();
      return item;
    },

    /** Conversation entry: the admin-selected default package (null when
     * unset or unavailable), every available package on sale (#126), and the
     * owner's currently available credits. Reads every page of packages,
     * up to a safety cap of 10 pages (200 catalogs). */
    async entry(): Promise<BookletEntry> {
      requireModule("booklets");
      const catalogId = await readDefaultBookletPackage(db);
      const item = catalogId
        ? await bookletPackageSummary(db, catalogId)
        : null;
      const all: BookletPackageSummary[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const page: BookletPackagePage = await this.packages({ cursor });
        all.push(...page.rows);
        cursor = page.next;
        if (!cursor) break;
      }
      const packages = all
        .filter((row) => row.available)
        .sort((a, b) => a.storyPages - b.storyPages || a.credits - b.credits);
      return {
        package: item?.available ? item : null,
        packages,
        availableCredits: (await readWallet(db, actor.uid, { actor }))
          .available,
      };
    },

    /** The owner's available credits alone (#251). The page asks once per visit and
     * per new Run, never from the conversation's polling: credits are spent only
     * when a book, a change or a new version starts, and each starts a Run. */
    async balance(): Promise<BookletBalance> {
      requireModule("booklets");
      return {
        availableCredits: (await readWallet(db, actor.uid, { actor }))
          .available,
      };
    },

    /** New-version entry (#126): the finished book's own package at its
     * current published revision (null when unavailable) and the balance.
     * A new version never changes the book's size. */
    async versionEntry(productionId: string): Promise<BookletEntry> {
      requireModule("booklets");
      pathId(productionId);
      const p = await repo.getProduction(productionId);
      const source = await sourcePackage(p);
      const item = await bookletPackageSummary(db, source.catalogId);
      const pack = item?.available && matchesSource(item, source) ? item : null;
      return {
        package: pack,
        packages: pack ? [pack] : [],
        availableCredits: (await readWallet(db, actor.uid, { actor }))
          .available,
      };
    },

    /** Conversational start: the idea alone, with the same explicit consent.
     * Title and brief are derived here; the Manager asks for the rest. */
    async startIdea(raw: unknown): Promise<BookletRunReference> {
      requireModule("booklets");
      const input = bookletIdeaStartCommandSchema.parse(raw);
      const prior = await db.collection<OrderRow>("consumptionOrders").findOne({
        "value.ownerId": actor.uid,
        "value.idempotencyKey": input.key,
      });
      // A saved order resumes with its frozen package even if the package
      // or its published version changes after consent. A first attempt may
      // use any available package on sale (#126); beginProduction rechecks
      // its revision, quote and price.
      if (prior && !bookletTerms(prior.value.terms))
        throw bookletConflict("Changed order retry.");
      const published = prior
        ? null
        : await bookletPackageSummary(db, input.catalogId);
      const languages = prior
        ? bookletPackageFrom(prior.fields, prior.value.terms).languages
        : published?.available
          ? published.languages
          : null;
      if (!languages) throw unavailable();
      const language = bookStartLanguage(languages, input.language);
      const first = input.idea.split(/\r?\n/)[0].trim();
      return this.start({
        action: "start",
        key: input.key,
        catalogId: input.catalogId,
        revision: input.revision,
        quoteHash: input.quoteHash,
        acceptedCredits: input.acceptedCredits,
        title: first.length > 80 ? first.slice(0, 79).trimEnd() + "…" : first,
        brief: {
          idea: input.idea,
          // The conversational entry collects only the idea; the brief still requires an
          // audience, and what to ask the owner is the Manager package's decision (D22).
          audience: audienceNotStated,
          language,
          characters: [],
          locations: [],
          visualPreferences: "",
        },
      });
    },

    /** Resumable: book → queued order → v2 production → paid start → Run. */
    async start(raw: unknown): Promise<BookletRunReference> {
      requireModule("booklets");
      const started = await beginProduction(
        bookletStartCommandSchema.parse(raw),
      );
      await signalBooklet(db, started.productionId);
      return started;
    },

    /** Allowlisted owned view: saved progress and selected (accepted) results. */
    async view(productionId: string): Promise<BookletView> {
      requireModule("booklets");
      pathId(productionId);
      const p = await repo.getProduction(productionId);
      const book = await bookOf(p);
      const locks = await changeLocks(p, book.currentProductionId);
      const accepted = p.subjects.flatMap((s) =>
        s.artifacts.flatMap((a) =>
          a.acceptedRevisionId ? [a.acceptedRevisionId] : [],
        ),
      );
      const revisions = accepted.length
        ? await db
            .collection<{
              _id: string;
              artifactId: string;
              assets: { assetId: string; sha256: string }[];
            }>("bookletRevisions")
            .find(
              { ownerId: actor.uid, productionId, _id: { $in: accepted } },
              { projection: { artifactId: 1, assets: 1 } },
            )
            .toArray()
        : [];
      const assetsOf = new Map(
        revisions.map((r) => [
          r._id,
          z
            .array(z.object({ assetId: id }))
            .parse(r.assets ?? [])
            .map((a) => a.assetId),
        ]),
      );
      const url = (assetId: string) =>
        `/api/booklets/${encodeURIComponent(productionId)}/assets/${encodeURIComponent(assetId)}`;
      const config = p.creativeConfigSnapshot;
      const pages = p.subjects.filter((s) => s.kind === "page");
      const names = await currentNames(p);
      const actions = await availableActions(p, locks, names);
      return {
        simulated: (await fakeProductions(db, actor.uid, [productionId])).has(
          productionId,
        ),
        productionId,
        bookletId: p.bookletId,
        title: await displayTitle(p, book.title),
        state: p.lifecycleState,
        version: p.version,
        expiresAt: p.expiresAt?.toISOString() ?? null,
        completed: p.currentManifestRevisionId !== null,
        predecessorId: p.sourceProductionId,
        stages: {
          story: Boolean(p.stageLocks.story),
          style: Boolean(p.stageLocks.style),
          references: Boolean(p.stageLocks.references),
        },
        pages: {
          accepted: pages.filter((s) =>
            s.artifacts.some(
              (a) => a.kind === "page-image" && a.acceptedRevisionId,
            ),
          ).length,
          total: config.storyPages + Number(config.includeCover),
        },
        gates: (await revisionGates(p)).map(
          ({ category, locked, included, extraCredits }) => ({
            category,
            locked,
            included,
            extraCredits,
          }),
        ),
        newVersion: p.lifecycleState === "completed" && locks.version === null,
        locks,
        actions,
        subjects: p.subjects.map((s) => ({
          id: s.id,
          kind: s.kind,
          label: names.get(s.id) ?? s.label,
          pageRole: s.pageRole,
          artifacts: s.artifacts.map((a) => ({
            id: a.id,
            kind: a.kind,
            status: a.acceptedRevisionId
              ? ("selected" as const)
              : a.currentRevisionId
                ? ("in-progress" as const)
                : ("not-started" as const),
            images: a.acceptedRevisionId
              ? (assetsOf.get(a.acceptedRevisionId) ?? []).map((assetId) => ({
                  assetId,
                  url: url(assetId),
                }))
              : [],
          })),
        })),
      };
    },

    /** Owned, bounded history pages over the delivered readers' scoped cursors. */
    async history(
      productionId: string,
      raw: {
        kind?: string | null;
        artifactId?: string | null;
        cursor?: string | null;
      },
    ): Promise<BookletHistory> {
      requireModule("booklets");
      pathId(productionId);
      const kind = input(z.enum(bookletHistoryKinds), raw.kind);
      const cursor = raw.cursor
        ? input(z.string().max(16384), raw.cursor)
        : undefined;
      const p = await repo.getProduction(productionId);
      async function read(request: { kind: string; id: string }) {
        try {
          return await readBookletDocumentV2(db, actor, productionId, {
            ...request,
            ...(cursor ? { cursor } : {}),
          });
        } catch (error) {
          // Malformed cursor text is an input error, never a service failure.
          if (cursor && !(error instanceof AppError))
            throw new AppError(
              "BOOKLET_INVALID",
              "Invalid pagination cursor.",
              400,
            );
          throw error;
        }
      }
      if (kind === "runs") {
        const page = (await read({
          kind: "execution_history",
          id: productionId,
        })) as {
          items: {
            logicalId: string | null;
            status: string;
            createdAt: string | null;
          }[];
          cursor: string | null;
        };
        const status = (value: string) =>
          value === "succeeded" || value === "failed" || value === "cancelled"
            ? value
            : ["unknown", "needs-review", "settlement-blocked"].includes(value)
              ? ("confirming" as const)
              : ("active" as const);
        return {
          kind,
          items: page.items.flatMap((item) =>
            item.logicalId
              ? [
                  {
                    runId: item.logicalId,
                    status: status(item.status),
                    createdAt: item.createdAt,
                  },
                ]
              : [],
          ),
          next: page.cursor,
        };
      }
      if (kind === "versions") {
        const page = (await read({
          kind: "production_history",
          id: p.bookletId,
        })) as {
          items: {
            productionId: string;
            state: string;
            createdAt: string | null;
          }[];
          cursor: string | null;
        };
        const fake = await fakeProductions(
          db,
          actor.uid,
          page.items.map((item) => item.productionId),
        );
        return {
          kind,
          items: page.items.map((item) => ({
            productionId: item.productionId,
            simulated: fake.has(item.productionId),
            state: item.state,
            current: item.productionId === productionId,
            predecessor: item.productionId === p.sourceProductionId,
            createdAt: item.createdAt,
          })),
          next: page.cursor,
        };
      }
      const artifactId = input(id, raw.artifactId);
      const artifact = p.subjects
        .flatMap((s) => s.artifacts)
        .find((a) => a.id === artifactId);
      if (!artifact) throw bookletMissing();
      const page = (await read({ kind: "history", id: artifactId })) as {
        items: { revisionId: string; ordinal: number; createdAt: string }[];
        cursor: string | null;
      };
      const fake = await fakeParts(db, actor.uid, {
        revisionIds: page.items.map((item) => item.revisionId),
      });
      return {
        kind,
        items: page.items.map((item) => ({
          revisionId: item.revisionId,
          simulated: fake.has(item.revisionId),
          ordinal: item.ordinal,
          selected: item.revisionId === artifact.acceptedRevisionId,
          current: item.revisionId === artifact.currentRevisionId,
          createdAt: item.createdAt,
        })),
        next: page.cursor,
      };
    },

    /** Owned original bytes; fresh ownership and attachment checks per read. */
    async original(productionId: string, assetId: string) {
      requireModule("booklets");
      pathId(productionId);
      pathId(assetId);
      const { asset, bytes } = await bookletMedia(db, actor, {
        documentVersion: 2,
      }).read(productionId, assetId);
      if (!["image/png", "image/jpeg", "image/webp"].includes(asset.mime))
        throw bookletMissing();
      return {
        mime: asset.mime,
        sha256: asset.sha256,
        bytes,
        simulated: (await assetSource(db, actor.uid, assetId)) === "fake",
      };
    },

    /** A width variant of an owned picture (WebP); `variant` is null when the original is to be served, `transient` when that is because a build failed (not to be cached as final). */
    async picture(productionId: string, assetId: string, width: number) {
      requireModule("booklets");
      pathId(productionId);
      pathId(assetId);
      const size = `w${width}` as BookletSize;
      if (!(size in bookletSizes)) throw bookletMissing();
      const made = await bookletMedia(db, actor, {
        documentVersion: 2,
      }).readVariant(productionId, assetId, size);
      return made.variant && made.variant.mime === "image/webp"
        ? made
        : { variant: null, transient: made.transient };
    },

    async command(
      productionId: string,
      raw: unknown,
    ): Promise<
      | BookletRevisionQuote
      | BookletRunReference
      | BookletRetryResult
      | BookletReplyResult
      | BookletFinishResult
      | BookletDeletionResult
    > {
      requireModule("booklets");
      pathId(productionId);
      const command = bookletProductionCommandSchema.parse(raw);
      // #325: these two also answer for a book that is already deleted.
      if (command.action === "delete" || command.action === "restore") {
        const result = await (command.action === "delete"
          ? deletion.remove(productionId)
          : deletion.restore(productionId));
        // Another open page of this book learns of it from its long poll.
        await signalBooklet(db, productionId);
        return result;
      }
      // Fresh ownership and v2 shape before any Run, order or quote lookup.
      await repo.getProduction(productionId);
      // Return with `await` in every case: a bare `return promise` runs `finally`, which
      // wakes the page, before the write settles, and leaves a refusal unhandled.
      try {
        switch (command.action) {
          case "quote-revision": {
            const p = await repo.getProduction(productionId);
            const lock = (
              await changeLocks(p, (await bookOf(p)).currentProductionId)
            ).pages;
            if (lock) throw bookletConflict(lockMessage(lock));
            const quote = await lifecycle.quoteRevision(
              productionId,
              revisionRequest(command),
            );
            return {
              quoteHash: quote.hash,
              credits: quote.credits,
              units: quote.units.length,
              // The balance beside the price, so a short wallet shows before Confirm.
              availableCredits: (await readWallet(db, actor.uid, { actor }))
                .available,
            };
          }
          case "start-revision": {
            const { orderId } = await repo.getProduction(productionId);
            const runKey = flowKey(
              fingerprint([orderId, "revision", command.requestId]),
            );
            const prior = await existingRun(runKey, productionId);
            if (prior) return prior;
            // After the replay checks, so a same-key retry still resumes (also
            // one whose step is saved but whose Run has not started). The
            // lifecycle transaction rechecks the latest version.
            const saved = await db
              .collection<{ _id: string }>("consumptionWorkflows")
              .findOne(
                {
                  _id: fingerprint([orderId, "revision", command.requestId]),
                  uid: actor.uid,
                },
                { projection: { _id: 1 } },
              );
            if (!saved) {
              const p = await repo.getProduction(productionId);
              const lock = (
                await changeLocks(p, (await bookOf(p)).currentProductionId)
              ).pages;
              if (lock) throw bookletConflict(lockMessage(lock));
            }
            // The step is saved (and paid) with the price quoted then: only its Run starts.
            if (saved && command.question)
              return await resumeFlow(productionId);
            let request = revisionRequest(command);
            let quoteHash = command.quoteHash;
            if (command.question && !saved) {
              // The waiting Run ends on the creator's reply; the price they accepted is
              // then quoted again on the book as that Run left it.
              await endForChange(productionId, command.question);
              try {
                const p = await repo.getProduction(productionId);
                request = { ...request, expectedVersion: p.version };
                const quote = await lifecycle.quoteRevision(
                  productionId,
                  request,
                );
                if (quote.credits !== command.acceptedCredits)
                  throw bookletConflict(
                    "The price of this change is different now. Review it again.",
                  );
                quoteHash = quote.hash;
              } catch (error) {
                // The Run has ended and the revision will not start: the book pauses
                // as an ordinary pause the creator can continue (K1).
                await clearChangeStop(productionId);
                throw error;
              }
            }
            let workflowId: string;
            try {
              workflowId = await lifecycle.startRevision(
                productionId,
                request,
                quoteHash,
                command.acceptedCredits,
                command.question?.requestId,
              );
            } catch (error) {
              // A start still pending keeps the stop; any other refusal ends it (K1).
              if (
                !(error instanceof AppError) ||
                error.code !== "BOOKLET_START_PENDING"
              )
                await clearChangeStop(productionId);
              throw error;
            }
            return await enqueue(productionId, runKey, workflowId, null);
          }
          case "start-version": {
            // R06: locked story/style/references change only in a new paid
            // version. The finished book stays as it is, as the predecessor.
            const p = await repo.getProduction(productionId);
            const book = await db
              .collection<{
                title: string;
                currentProductionId: string | null;
              }>("bookletBooks")
              .findOne(
                {
                  _id: p.bookletId as never,
                  ownerId: actor.uid,
                  "deletion.deletedAt": null,
                },
                { projection: { title: 1, currentProductionId: 1 } },
              );
            if (!book) throw bookletMissing();
            // #126: a new version keeps the book's own package (its size).
            const source = await sourcePackage(p);
            if (source.catalogId !== command.catalogId)
              throw bookletConflict(
                "A new version keeps the book's package. Review the quote again.",
              );
            const successorId = fingerprint([
              actor.uid,
              "booklet-start-production",
              command.key,
            ]);
            // A page edit or other work on this finished book is running (#41).
            if (
              book.currentProductionId === productionId &&
              (await changeLocks(p, book.currentProductionId)).version ===
                "busy"
            )
              throw bookletConflict(busyBookMessage);
            // Only the latest finished version; a same-key retry resumes.
            if (
              p.lifecycleState !== "completed" ||
              ![productionId, successorId].includes(book.currentProductionId!)
            )
              throw bookletConflict(
                "Only the latest finished version can start a new version.",
              );
            // Settle the start before the asynchronous notification in finally.
            return await beginProduction(
              {
                action: "start",
                key: command.key,
                catalogId: command.catalogId,
                revision: command.revision,
                quoteHash: command.quoteHash,
                acceptedCredits: command.acceptedCredits,
                title: book.title,
                brief: {
                  ...p.brief,
                  idea: `${p.brief.idea}\n\n${command.change}`,
                },
              },
              {
                bookletId: p.bookletId,
                sourceProductionId: productionId,
                source,
              },
            );
          }
          case "retry": {
            await repo.authorizeRetry(productionId, {
              callId: command.callId,
              key: command.key,
            });
            const { orderId } = await repo.getProduction(productionId);
            const prior = await existingRun(
              flowKey(fingerprint([orderId, "continue", command.key])),
              productionId,
            );
            if (prior) return { authorized: true, continued: prior };
            const latest = await latestRun(productionId);
            return {
              authorized: true,
              continued:
                latest && canStartNewAttempt(latest)
                  ? await continueWith(productionId, command.key)
                  : null,
            };
          }
          case "continue":
            return await continueBooklet(productionId, command.key, {
              lateReply: command.lateReply,
              grantRetry: true,
            });
          case "resume":
            return await resumeFlow(productionId);
          case "reply":
            return await reply(productionId, command);
          case "finish": {
            const p = await repo.getProduction(productionId);
            // On a finished book only a repeat of the same key succeeds (its receipt
            // replays); the repository refuses any other.
            if (
              p.lifecycleState !== "completed" &&
              !(await finishable(p, await latestRun(productionId)))
            )
              throw bookletConflict(
                "Only a book that reached its limit, with nothing running, can be finished as it is.",
              );
            // The version read with the gate: a Continue since then changed it, and the
            // repository refuses.
            await repo.finishAsIs(productionId, {
              key: command.key,
              expectedVersion: p.version,
            });
            return { finished: true };
          }
        }
      } finally {
        // The book page's long poll wakes on every command but a quote (#64).
        if (command.action !== "quote-revision")
          await signalBooklet(db, productionId);
      }
    },

    /**
     * The server's own Continue of a Run that ended at its step budget or crashed (#251),
     * with the page closed or open (#64, K8, owner decision 2026-12-20). It is the creator's Continue
     * (`continueBooklet`, one operation) under the Run's own actor, started only where
     * that Continue starts plain work: it never charges and never needs fresh consent.
     * It declines, with a reason, when the book is not unfinished and live, an account,
     * Run or change stop is flagged, the Run is not the newest or ended another way, 4 Runs
     * in a row did (or 2 crashed), the Run produced no progress (a crash needs none), a
     * start is unfinished, or a question is open or expired.
     * A repeat or a concurrent call uses the same key, so one Run starts.
     */
    async carryOn(
      productionId: string,
      stoppedJobId: string,
    ): Promise<
      | { started: true }
      | { started: false; reason: string; transient?: boolean }
    > {
      requireModule("booklets");
      pathId(productionId);
      const declined = (reason: string, transient = false) => ({
        started: false as const,
        reason,
        ...(transient ? { transient } : {}),
      });
      const key = fingerprint(["auto-continue", stoppedJobId]);
      if (
        !accessPermitsSession(
          await accountAccess(db, actor.uid),
          actor.authTime,
        )
      )
        return declined("account");
      const p = await repo.getProduction(productionId);
      // This continue already started its Run (a repeat, or the mark could not be closed).
      const flowId = fingerprint([p.orderId, "continue", key]);
      if (await existingRun(flowKey(flowId), productionId))
        return { started: true };
      if (p.lifecycleState !== "in-progress")
        return declined("not-in-progress");
      if (p.expiresAt && p.expiresAt <= new Date()) return declined("expired");
      if (p.stopRequested) return declined(`stop-${p.stopRequested.reason}`);
      const latest = await latestRun(productionId);
      if (!latest || latest._id !== stoppedJobId) return declined("superseded");
      if (!canStartNewAttempt(latest) || !endedEarly(latest))
        return declined("not-ended-early");
      if (
        !autoContinueStreakAllows(
          await recentBookletRuns(db, actor.uid, productionId),
        )
      )
        return declined("limit");
      // The flow this same key committed before a Run could start resumes; another
      // unfinished start is the creator's.
      const unbound = await unboundFlow(p.orderId);
      if (unbound !== null && unbound !== flowId)
        return declined("unfinished-start");
      // Progress: a specialist step that finished, or an acceptance, in the stopped Run.
      // A Manager that only read and refused would burn paid Runs for nothing. A crash can
      // come before the first step, so it needs none: a second one in a row stops above.
      const mine = { ownerId: actor.uid, productionId, runId: latest._id };
      if (
        !workflowCrashed(latest) &&
        !(await db.collection("bookletWork").findOne(
          {
            ...mine,
            service: { $ne: "manager" },
            status: { $in: ["succeeded", "partial"] },
          },
          { projection: { _id: 1 } },
        )) &&
        !(await db
          .collection("bookletAcceptances")
          .findOne(mine, { projection: { _id: 1 } }))
      )
        return declined("no-progress");
      // A crash can leave a step sent but never started. The worker releases it as failed
      // within a few readbacks; a Manager that starts sooner sees it unresolved and pauses.
      if (
        workflowCrashed(latest) &&
        (await db
          .collection("bookletWork")
          .findOne(
            { ...mine, status: "dispatching" },
            { projection: { _id: 1 } },
          ))
      )
        return declined("working", true);
      // The Runs setting is operations' off switch; checked before a flow is committed.
      if (!(await readSettings(db)).settings.runs.enabled)
        return declined("runs-disabled", true);
      // The page's own rule: an open question waits for its answer; an expired one
      // is answered by the creator.
      const asked = await humanRequests(productionId);
      const [jobs, decisions, late] = await Promise.all([
        aiJobs(db)
          .find(
            {
              _id: { $in: [...new Set(asked.map((a) => a.human.runId))] },
              uid: actor.uid,
            },
            { projection: { status: 1 } },
          )
          .toArray(),
        nativeDecisions(asked.map((a) => a.human)),
        lateReplies(
          db,
          actor.uid,
          productionId,
          asked.map((a) => a.human.requestId),
        ),
      ]);
      const state = conversationState({
        production: p,
        asked,
        decisions,
        statusOf: new Map(jobs.map((j) => [j._id, j.status])),
        latest,
        late,
        now: Date.now(),
      });
      const last = state.turns.at(-1);
      if (last?.status === "open" || last?.status === "expired")
        return declined("question");
      // Work seen in progress may be this Run's own last moment: look again, and
      // the newest-Run check declines for good when another Run has taken over.
      if (state.working) return declined("working", true);
      try {
        await continueBooklet(productionId, key, { grantRetry: false });
      } catch (error) {
        // "Couldn't start yet" (the account's concurrency cap, a blip after the flow
        // committed) is tried again with the same key; the flow resumes.
        if (error instanceof AppError && error.code === "BOOKLET_START_PENDING")
          return declined("start-pending", true);
        if (error instanceof AppError && error.status < 500)
          return declined(error.code.toLowerCase());
        throw error;
      }
      return { started: true };
    },

    /**
     * The book page's long poll (#64, commitment 8): waits until the booklet's
     * stamp differs from `after`, up to 25 s. Ownership is checked before the
     * wait and again after it; the stamp itself carries no content.
     */
    async changes(productionId: string, after: unknown, signal?: AbortSignal) {
      requireModule("booklets");
      pathId(productionId);
      const since = input(z.string().max(64), after ?? "");
      await repo.getProduction(productionId);
      const stamp = await waitForBookletChange(db, productionId, since, {
        signal,
        ...options.longPoll,
      });
      await repo.getProduction(productionId);
      // A woken poll returns the conversation itself, read after the wake so
      // its own stamp is at least the one that woke it (#64 R2 item 6).
      if (stamp === null) return { stamp };
      return { stamp, conversation: await this.conversation(productionId) };
    },

    /**
     * What the library shows for several owned books, with one read per kind of
     * document (#64, row 7). It equals what `conversation()` gives for each.
     */
    async library(
      productionIds: string[],
    ): Promise<Map<string, BookletLibraryEntry>> {
      requireModule("booklets");
      productionIds.forEach(pathId);
      const ids = [...new Set(productionIds)];
      const result = new Map<string, BookletLibraryEntry>();
      if (!ids.length) return result;
      const ps = (
        await db
          .collection("bookletProductions")
          .find({ _id: { $in: ids as never[] }, ownerId: actor.uid })
          .toArray()
      ).map((row) => productionV2Schema.parse(row));
      const books = await db
        .collection<{
          _id: string;
          title: string;
          currentProductionId: string | null;
        }>("bookletBooks")
        .find(
          {
            _id: { $in: ps.map((p) => p.bookletId) },
            ownerId: actor.uid,
            "deletion.deletedAt": null,
          },
          { projection: { title: 1, currentProductionId: 1 } },
        )
        .toArray();
      const owned = ps.filter((p) => books.some((b) => b._id === p.bookletId));
      const bookOfP = (p: (typeof owned)[number]) =>
        books.find((b) => b._id === p.bookletId)!;
      const ownedIds = owned.map((p) => p._id);
      const [asked, latest, simulated, titles, covers] = await Promise.all([
        humanRequestsOf(ownedIds),
        latestRuns(ownedIds),
        fakeProductions(db, actor.uid, ownedIds),
        displayTitles(owned.map((p) => ({ p, stored: bookOfP(p).title }))),
        manifestCovers(owned),
      ]);
      const humans = asked.map((a) => a.asked.human);
      const runIds = [...new Set(humans.map((h) => h.runId))];
      const [jobs, decisions, late, locks] = await Promise.all([
        aiJobs(db)
          .find(
            { _id: { $in: runIds }, uid: actor.uid },
            { projection: { status: 1 } },
          )
          .toArray(),
        nativeDecisions(humans, ownedIds.length),
        lateRepliesOf(
          db,
          actor.uid,
          ownedIds,
          humans.map((h) => h.requestId),
        ),
        changeLocksOf(
          owned.map((p) => ({
            p,
            currentProductionId: bookOfP(p).currentProductionId,
          })),
          latest,
        ),
      ]);
      const statusOf = new Map(jobs.map((j) => [j._id, j.status]));
      const states = owned.map((p) =>
        conversationState({
          production: p,
          asked: asked
            .filter((a) => a.productionId === p._id)
            .map((a) => a.asked),
          decisions,
          statusOf,
          latest: latest.get(p._id) ?? null,
          late: late.get(p._id) ?? new Map(),
          now: Date.now(),
        }),
      );
      // G22: the same auto-continue the book page honours. Read only for a book whose
      // newest Run carries a due mark, so the library adds no read for any other book.
      const autoContinue = await Promise.all(
        owned.map(async (p, index) => {
          const job = latest.get(p._id);
          return !states[index].working &&
            job?.autoContinue?.state === "due" &&
            Date.now() - job.autoContinue.at.getTime() < autoContinueShowMs
            ? (await bookletPageState(db, actor.uid, p, job, false))
                .autoContinue
            : false;
        }),
      );
      owned.forEach((p, index) => {
        const state = states[index];
        const completed = p.currentManifestRevisionId !== null;
        result.set(p._id, {
          title: titles[index],
          completed,
          status: libraryStatus({
            completed,
            state: p.lifecycleState,
            autoContinue: autoContinue[index],
            turns: state.turns,
            working: state.working,
            charge: state.charge,
            activity: state.activity === "work" ? "working" : state.activity,
          }),
          locks: locks[index],
          simulated: simulated.has(p._id),
          coverAssetId: covers.get(p._id) ?? null,
        });
      });
      return result;
    },

    /** #325: the deleted books the owner can still bring back, by their shown titles. */
    async deletedBooks() {
      requireModule("booklets");
      const books = await deletion.list();
      const read = async (ids: (string | null)[]) =>
        (
          await db
            .collection("bookletProductions")
            .find({ _id: { $in: ids as never[] }, ownerId: actor.uid })
            .toArray()
        ).map((row) => productionV2Schema.parse(row));
      const current = await read(books.map((b) => b.currentProductionId));
      // As in `picker`: an unpaid new version stands for the version it came from, which
      // has the story's title; a draft without one was never in the library.
      const sourceIds = current.flatMap((p) =>
        p.lifecycleState === "draft" ? (p.sourceProductionId ?? []) : [],
      );
      const sources = sourceIds.length ? await read(sourceIds) : [];
      const rows = books.flatMap((book) => {
        const latest = current.find((p) => p._id === book.currentProductionId);
        const p =
          latest?.lifecycleState === "draft"
            ? sources.find((row) => row._id === latest.sourceProductionId)
            : latest;
        return p ? [{ p, stored: book.title, book }] : [];
      });
      const titles = await displayTitles(rows);
      return rows.map(({ p, book }, index) => ({
        id: p._id,
        title: titles[index],
        recoverUntil: book.deletion.recoverUntil!,
      }));
    },

    /** The owned conversation: Manager turns with their authentic replies. */
    async conversation(productionId: string): Promise<BookletConversation> {
      requireModule("booklets");
      pathId(productionId);
      // Read first: a change after this read always gives a new stamp.
      const stamp = await bookletStamp(db, productionId);
      const p = await repo.getProduction(productionId);
      const book = await bookOf(p);
      // Database reads only: a question shows from its record (S2), and a
      // form the worker could not store is fetched when the reply is sent.
      const asked = await humanRequests(productionId);
      const runIds = [...new Set(asked.map((a) => a.human.runId))];
      const [jobs, decisions, latest, late] = await Promise.all([
        aiJobs(db)
          .find(
            { _id: { $in: runIds }, uid: actor.uid },
            { projection: { status: 1 } },
          )
          .toArray(),
        nativeDecisions(asked.map((a) => a.human)),
        latestRun(productionId),
        lateReplies(
          db,
          actor.uid,
          productionId,
          asked.map((a) => a.human.requestId),
        ),
      ]);
      const state = conversationState({
        production: p,
        asked,
        decisions,
        statusOf: new Map(jobs.map((j) => [j._id, j.status])),
        latest,
        late,
        now: Date.now(),
      });
      const { turns, working, charge } = state;
      // The progress line and pause message (#64, checkpoint 7), and the work
      // row's service for the stage activity, from one read.
      const { service, ...progress } = await bookletPageState(
        db,
        actor.uid,
        p,
        latest,
        working,
        state.activity === "work",
      );
      let activity: BookletConversation["activity"] =
        state.activity === "work" ? null : state.activity;
      if (state.activity === "work" && latest) {
        const activities = new Map<string, BookletConversation["activity"]>([
          ["story-planner", "story"],
          ["manuscript", "story"],
          ["art-director", "art"],
          ["page-composer", "layout"],
          ["image-executor", "images"],
          ["quality-reviewer", "review"],
        ]);
        activity = activities.get(service ?? "") ?? "working";
      }
      let reader: BookletConversation["reader"] = null;
      if (p.currentManifestRevisionId) {
        const manifest = await repo.getRevision(
          productionId,
          p.currentManifestRevisionId,
        );
        if (manifest.content.kind === "book-manifest") {
          const cover = p.subjects.find(
            (subject) => subject.pageRole === "cover",
          )?.id;
          const layoutIds = new Set(
            p.subjects.flatMap((subject) =>
              subject.artifacts
                .filter((artifact) => artifact.kind === "book-layout")
                .map((artifact) => artifact.id),
            ),
          );
          const layoutSource = manifest.sources.find((source) =>
            layoutIds.has(source.artifactId),
          );
          const layout = layoutSource
            ? (await repo.getRevision(productionId, layoutSource.revisionId))
                .content
            : null;
          const lettering = new Map(
            layout?.kind === "book-layout"
              ? layout.pages.map((page) => [
                  page.id,
                  page.panels.flatMap((panel) =>
                    panel.lettering.map((span) => span.text),
                  ),
                ])
              : [],
          );
          const fake = await fakeParts(db, actor.uid, {
            revisionIds: layoutSource ? [layoutSource.revisionId] : [],
            assetIds: manifest.content.pages.map((page) => page.assetId),
          });
          reader = {
            direction: p.brief.language.direction,
            width: p.creativeConfigSnapshot.canvas.width,
            height: p.creativeConfigSnapshot.canvas.height,
            pages: manifest.content.pages.map((page) => ({
              assetId: page.assetId,
              cover: page.pageId === cover,
              simulated:
                fake.has(page.assetId) ||
                (!!lettering.get(page.pageId)?.length &&
                  fake.has(layoutSource?.revisionId ?? "")),
              text: lettering.get(page.pageId) ?? [],
            })),
          };
        }
      }
      // The waiting panel's storyboard strip (#64, K6): the pictures' own state, read only
      // while pictures are being made, from the same stored revisions the book view reads.
      let pictures: BookletConversation["pictures"] = [];
      if (
        activity === "images" ||
        progress.step?.line === "picture" ||
        progress.step?.line === "check-picture"
      ) {
        const accepted = p.subjects.flatMap((s) =>
          s.artifacts.flatMap((a) =>
            (a.kind === "reference" || a.kind === "page-image") &&
            a.acceptedRevisionId
              ? [a.acceptedRevisionId]
              : [],
          ),
        );
        const keyOf = (revisionId: string) => `${actor.uid}:${revisionId}`;
        const missing = accepted.filter((r) => !revisionPictures.has(keyOf(r)));
        // An accepted revision may belong to the version this one was made from.
        const stored = missing.length
          ? await db
              .collection<{
                _id: string;
                productionId: string;
                assets?: { assetId?: unknown }[];
              }>("bookletRevisions")
              .find(
                {
                  ownerId: actor.uid,
                  productionId: {
                    $in: [productionId, p.sourceProductionId ?? productionId],
                  },
                  _id: { $in: missing },
                },
                { projection: { productionId: 1, assets: 1 } },
              )
              .toArray()
          : [];
        for (const r of stored) {
          const assetId = r.assets?.[0]?.assetId;
          if (typeof assetId !== "string") continue;
          if (revisionPictures.size >= 5000) revisionPictures.clear();
          revisionPictures.set(keyOf(r._id), {
            assetId,
            productionId: r.productionId,
          });
        }
        pictures = picturesOf(p.subjects, (revisionId) => {
          const found = revisionPictures.get(keyOf(revisionId));
          return found
            ? {
                assetId: found.assetId,
                source:
                  found.productionId === productionId
                    ? null
                    : found.productionId,
              }
            : null;
        });
      }
      // Finishing as is is offered only at the book-limit pause, so its checks (one
      // transaction walking the manifest's dependencies) run there and nowhere else.
      const canFinish =
        !working &&
        progress.pause === "book-limit" &&
        (await finishable(p, latest)) &&
        (await repo
          .finishAsIs(productionId, {
            key: fingerprint([productionId, "finish-check"]),
            check: true,
          })
          .then(
            () => true,
            () => false,
          ));
      const names = await currentNames(p);
      const references = turns.flatMap(({ turn }) => turnReferences(turn));
      const simulatedParts = await fakeParts(db, actor.uid, {
        revisionIds: references.map(({ target }) => target.revisionId),
        assetIds: references.flatMap(({ assetId }) => assetId ?? []),
      });
      return {
        simulated: (await fakeProductions(db, actor.uid, [productionId])).has(
          productionId,
        ),
        simulatedParts: [...simulatedParts],
        productionId,
        title: await displayTitle(p, book.title),
        idea: p.brief.idea,
        language: p.brief.language.tag,
        state: p.lifecycleState,
        working,
        activity,
        ...progress,
        canFinish,
        finished: finishedOf(p.subjects, {
          styleLocked: Boolean(p.stageLocks.style),
          names,
        }),
        pictures,
        change: await changeScope(p, turns.at(-1), names),
        locked: bookletLockStages.filter((stage) =>
          bookletStageLocked(p, stage),
        ),
        canvas: {
          width: p.creativeConfigSnapshot.canvas.width,
          height: p.creativeConfigSnapshot.canvas.height,
        },
        runId: latest?.run?.logicalId ?? null,
        completed: p.currentManifestRevisionId !== null,
        charge,
        stamp,
        locks: await changeLocks(p, book.currentProductionId),
        reader,
        turns,
      };
    },
  };

  /** Validated conversational requests (with a turn) for one owned production. */
  async function humanRequests(productionId: string, requestId?: string) {
    return (await humanRequestsOf([productionId], requestId)).map(
      ({ asked }) => asked,
    );
  }

  /** Validated conversational requests of several productions, in one read. */
  async function humanRequestsOf(productionIds: string[], requestId?: string) {
    if (!productionIds.length) return [];
    // The first 200 questions of each book, in one read for many books (#64).
    const groups = await receipts()
      .aggregate<{
        rows: {
          _id: string;
          productionId: string;
          result: { humanRequest?: unknown };
          reply?: unknown;
          createdAt: Date;
        }[];
      }>(
        [
          {
            $match: {
              ownerId: actor.uid,
              productionId: { $in: productionIds },
              ...(requestId
                ? { "result.humanRequest.requestId": requestId }
                : { "result.humanRequest.turn": { $type: "object" } }),
            },
          },
          { $sort: { createdAt: 1, _id: 1 } },
          {
            $group: {
              _id: "$productionId",
              rows: {
                $push: {
                  _id: "$_id",
                  productionId: "$productionId",
                  result: { humanRequest: "$result.humanRequest" },
                  reply: "$reply",
                  createdAt: "$createdAt",
                },
              },
            },
          },
          { $project: { rows: { $slice: ["$rows", 200] } } },
        ],
        { allowDiskUse: true },
      )
      .toArray();
    const rows = groups.flatMap((group) => group.rows);
    return rows.flatMap((row) => {
      const human = humanRequestV2Schema.safeParse(row.result.humanRequest);
      const reply = heldReplySchema.safeParse(row.reply);
      return human.success && human.data.turn
        ? [
            {
              receiptId: row._id,
              productionId: row.productionId,
              asked: {
                human: human.data,
                createdAt: row.createdAt,
                reply: reply.success ? reply.data : null,
              } satisfies AskedQuestion,
            },
          ]
        : [];
    });
  }

  // A question's receipt (`requestHuman` through `mutate`); the owner's held
  // reply sits beside its strict `result`, never inside it (#64).
  function receipts() {
    return db.collection<{
      _id: string;
      ownerId: string;
      productionId: string;
      result: { humanRequest?: unknown };
      reply?: HeldReply;
      createdAt: Date;
    }>("bookletRepositoryWrites");
  }

  /**
   * The worker stores a question's form as soon as the question arrives (#64).
   * When that failed, a reply loads the forms of the Run's pending questions here,
   * so it can still find its native question; the book page never does.
   */
  async function loadPendingForms(runIds: string[]) {
    if (!runIds.length) return;
    // Only live Runs: ended Runs keep formless pending rows that must not crowd them out.
    const live = await aiJobs(db)
      .find({
        _id: { $in: runIds },
        uid: actor.uid,
        status: { $in: activeStatuses as AiJob["status"][] },
      })
      .toArray();
    if (!live.length) return;
    const pending = await db
      .collection<Decision>("runDecisions")
      .find({
        uid: actor.uid,
        nodeId: "human",
        jobId: { $in: live.map((job) => job._id) },
        status: "pending",
        form: { $exists: false },
      })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    await Promise.all(
      pending.map((decision) =>
        // A failed fetch leaves the reply held; the worker submits it later.
        loadDecisionForm(
          decision,
          live.find((job) => job._id === decision.jobId)!,
        ).catch(() => undefined),
      ),
    );
  }

  // Candidates for the shared matcher (`matchesRequest`): the original Manager
  // Run, the native `human` node and the exact form.
  function nativeDecisions(
    humans: { runId: string; formContent: string }[],
    // The library reads many books at once; each keeps a single book's bound.
    books = 1,
  ) {
    if (!humans.length) return Promise.resolve([] as Decision[]);
    return db
      .collection<Decision>("runDecisions")
      .find({
        uid: actor.uid,
        nodeId: "human",
        jobId: { $in: [...new Set(humans.map((h) => h.runId))] },
        "form.form_content": {
          $in: humans.map((h) => h.formContent + formPlaceholder),
        },
      })
      .limit(400 * books)
      .toArray();
  }

  async function reply(
    productionId: string,
    command: Extract<
      z.infer<typeof bookletProductionCommandSchema>,
      { action: "reply" }
    >,
  ): Promise<BookletReplyResult> {
    const p = await repo.getProduction(productionId);
    const [asked] = await humanRequestsOf([productionId], command.requestId);
    if (!asked) throw bookletMissing();
    const { human } = asked.asked;
    if (isStale(p, human.targets))
      throw bookletConflict("This question changed. Reload the conversation.");
    const checked = checkReply(human.turn!, command.reply);
    if (!checked.ok)
      throw new AppError("BOOKLET_REPLY_INVALID", checked.reason, 400);
    const job = await aiJobs(db).findOne({ _id: human.runId, uid: actor.uid });
    const unavailable = () =>
      new AppError("DECISION_UNAVAILABLE", "This question is not open.", 409);
    if (!job) throw unavailable();
    // The reply is held on the question's receipt first (#64), so a question
    // whose native form does not exist yet keeps it. One reply per question:
    // the same key and reply again is a retry; anything else is refused.
    const hash = fingerprint(checked.reply);
    if (activeStatuses.includes(job.status))
      await receipts().updateOne(
        { _id: asked.receiptId, ownerId: actor.uid, reply: { $exists: false } },
        {
          $set: {
            reply: {
              key: command.key,
              hash,
              response: checked.reply,
              authTime: actor.authTime,
              at: new Date(),
            },
          },
        },
      );
    const saved = heldReplySchema.safeParse(
      (await receipts().findOne({ _id: asked.receiptId }))?.reply,
    );
    if (!saved.success) throw unavailable();
    if (saved.data.key !== command.key || saved.data.hash !== hash)
      throw new AppError(
        "DECISION_CONFLICT",
        "An answer is already pending or submitted.",
        409,
      );
    const stored = saved.data;
    const find = async () =>
      (await nativeDecisions([human])).filter((d) => matchesRequest(d, human));
    let matches = await find();
    if (!matches.length) {
      await loadPendingForms([human.runId]);
      matches = await find();
    }
    if (matches.length > 1) throw unavailable();
    let status: BookletReplyResult["status"] = "held";
    if (matches.length === 1) {
      // The existing authentic decision path: ownership, live attempt, first
      // answer wins, and the same key/payload is an idempotent retry. The
      // worker submits the same held reply, so the second one is a retry too.
      try {
        const result = await submitAuthorizedDecision(
          db,
          { uid: actor.uid, auth_time: actor.authTime },
          job,
          matches[0],
          { key: stored.key, action: "continue", response: stored.response },
          { type: "user" },
        );
        status = result.status === "submitted" ? "submitted" : "submitting";
      } catch (error) {
        const decision = await db
          .collection<Decision>("runDecisions")
          .findOne({ _id: matches[0]._id });
        // The worker submitted this same reply at the same moment.
        if (
          !(error instanceof AppError) ||
          error.code !== "DECISION_CONFLICT" ||
          decision?.intent?.key !== stored.key
        )
          throw error;
        status = decision.status === "submitted" ? "submitted" : "submitting";
      }
    }
    return { status };
  }
}

// Optional Manager inputs (paragraph text) that carry a reply typed after its
// question expired; see continueWith.
const lateInputNames = ["late_reply_for", "late_reply"];
