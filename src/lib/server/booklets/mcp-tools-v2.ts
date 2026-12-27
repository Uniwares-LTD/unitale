import "server-only";
import { AppError } from "../../auth-policy";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "mongodb";
import type { AiJob } from "../ai/jobs";
import type { RegisteredTool, ToolContext } from "../mcp/tools";
import { database } from "../mongo";
import { authorizedRun } from "../runs/capabilities";
import { fingerprint } from "../foundation/canonical";
import { bookletContext, bookletConflict, bookletMissing } from "./context";
import { isLiveManagerJob, liveManagerStatuses } from "./live-run";
import { bookletRepositoryV2, correctionRootOf } from "./repository-v2";
import { registerBookletWorkV2, bookletReferencesV2Schema } from "./work-v2";
import {
  askedForInput,
  askedForInputAbout,
  failedBesideMade,
  keptContent,
  workRegistrationV2Schema,
  artifactKindV2Schema,
  type ProductionV2,
  type WorkV2,
  type RevisionV2,
  type AssessmentV2,
  humanRequestInputV2Schema,
} from "./documents-v2";
import { id, subjectInputSchema } from "./documents";
import { readBookletDocumentV2 } from "./read-v2";
import { bookletTransfers, transferSchema } from "./mcp-transfers";
import { bookletMedia, lostPicture } from "./media";
import { downloadProviderImage } from "../runs/provider-images";
import { parseDifyConfig } from "../../config/dify";
import { boundedFailureReason } from "./observations-v2";
import { reconcileBookletWorkV2 } from "./reconcile-v2";
import { readBookletSuiteV2 } from "./suite-v2";
import { retainEvidence } from "../execution/measurements";
import {
  bookletNativeCostsV2,
  bookletWorkUsageV2,
  bookletRunBoundsV2,
  bookletRunJobsV2,
  bookletUsageFromCountersV2,
} from "./usage-v2";
import {
  bookletContentV2Schema,
  bookletSourceV2Schema,
  bookletAssessmentV2Schema,
} from "../../../project/booklets/contracts-v2";
import {
  assetIdentitySchema,
  defaultMaxManagerTurns,
} from "../../../project/booklets/contracts";
import { readAiModes } from "./ai-modes";
import { hasTrustedResult, readCallOrigin } from "./call-origins";
import { renderPlaceholder } from "./placeholder";
import { lockedManuscript, madeFromLocked } from "./fills-v2";
import { indexView } from "./manager-view-v2";
import { madeFromOlder, reviewLockedPage, reviseAll } from "./staleness-v2";
import {
  exchangeInserted,
  exchangeRead,
  exchangeSession,
  inExchangeCall,
  readImmutable,
} from "./session-db";
import {
  asksTwoChecks,
  bookletExchangeToolV2,
  twoChecksRefusal,
  type BookletEffectsV2,
} from "./exchange-v2";

type SavedRevision = {
  revisionId: string;
  ordinal: number;
  contentHash: string;
  fence: number | undefined;
  version: number | undefined;
};

const count = z.number().int().nonnegative().safe();
const input = z.strictObject({
  runContext: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  request: z.string().max(1024 * 1024),
});
const output = z.strictObject({ result: z.json() });
export type Scope = {
  db: Db;
  job: AiJob;
  production: ProductionV2;
  actor: { uid: string; authTime: number };
  signal: AbortSignal;
  secret: string;
  phase: NonNullable<ToolContext["phase"]>;
  note: NonNullable<ToolContext["note"]>;
  /** The exchange reads the facts' independent sections in parallel (#64, commitment 5). */
  parallel?: boolean;
  /** Before an exchange's transaction: store the original, leaving the fence to the exchange. */
  retainOnly?: boolean;
  /** `context` leaves the review list out: the exchange's checks never read it. */
  skipReviews?: boolean;
  /** The originals this exchange stored, so its reply attaches them without reading them back. */
  retained?: Map<
    string,
    { data: Buffer; mime: string; sha256: string; bytes: number }
  >;
};

/** Argument paths and fixed messages of a refused shape, never values. */
function issuePaths(error: z.ZodError) {
  return error.issues
    .slice(0, 4)
    .map(
      (issue) =>
        (issue.path.length ? issue.path.join(".") + ": " : "") + issue.message,
    )
    .join("; ")
    .slice(0, 240);
}

/** One context work row. A failed row carries the bounded reason it produced no result. */
export function workFact(row: WorkV2 & { resultAvailable: boolean }) {
  const asked =
    row.status === "partial" ? askedForInput(row.resultPayload) : null;
  return {
    callId: row.callId,
    requestHash: row.requestHash,
    service: row.service,
    operation: row.operation,
    // What the work is for, so the Manager never pairs a picture with the wrong
    // subject (#64, P7 journey 2).
    targetIds: row.targetIds,
    status: row.status,
    category: row.category,
    retryable: row.retryable,
    retryOrdinal: row.retryOrdinal,
    retryNotBefore: row.retryNotBefore?.toISOString() ?? null,
    dispatchReady: !row.retryNotBefore || row.retryNotBefore <= new Date(),
    retryAuthorized: row.retryAuthorization?.consumedByCallId === null,
    correction: row.correction,
    correctionRootId: row.correctionRootId,
    // A lost picture's result names a link that no longer works: nothing to read or
    // reconcile. The fact says what brings the picture back (real journey 4: the Manager
    // spent turns on reconcile_work and retain_original).
    resultAvailable:
      row.resultAvailable && row.failureReason !== lostPicture.reason,
    ...(row.failureReason ? { failureReason: row.failureReason } : {}),
    ...(asked ? { needs_input: asked } : {}),
    ...(row.status === "failed" && row.failureReason === lostPicture.reason
      ? {
          recovery:
            "Send the Prepare for the same target again: the app draws the lost picture again.",
        }
      : {}),
    document: { kind: "work", id: row.callId },
    preflight: null as null | {
      mode: string;
      targetHash: string;
      disposition: string;
      complete: boolean;
      policyBinding: string;
      reviewerBinding: string;
    },
  };
}

/** What the Manager does about an item that failed beside a made one. */
const sendFailedItemAgain =
  "Send only this item again as new work with a fresh callId: do not pause.";

/**
 * The items of a mixed result that made nothing, for the Manager's work row (#251): once a
 * sibling's version is saved, the result itself leaves the context and the row only says
 * `partial`. Null when there are none. It names what the exchange's chain leaves unsaved
 * (`askedForInputAbout`), until the target gets a newer version or a newer result of its
 * own. A result whose every item only asked keeps `needs_input` instead.
 */
export function unmadeItems(
  row: WorkV2,
  subjects: ProductionV2["subjects"],
  newer: Pick<WorkV2, "service" | "status" | "targetIds">[],
  savedAt: ReadonlyMap<string, Date>,
) {
  if (row.status !== "partial" || askedForInput(row.resultPayload)) return null;
  const open = row.targetIds.flatMap((targetId) => {
    const owner = subjects.find((subject) =>
      subject.artifacts.some((artifact) => artifact.id === targetId),
    );
    const saved = savedAt.get(targetId);
    return owner &&
      !(saved && saved > row.createdAt) &&
      // A review of the target is not a result of making it.
      !newer.some(
        (work) =>
          work.service !== "quality-reviewer" &&
          ["succeeded", "partial", "failed"].includes(work.status) &&
          work.targetIds.includes(targetId),
      ) &&
      askedForInputAbout(row, [owner.id], { orFailed: true })
      ? [{ targetId, subjectId: owner.id }]
      : [];
  });
  if (!open.length) return null;
  // Both were parsed by `askedForInputAbout`.
  const requested = (
    row.requestPayload as unknown as {
      items: {
        itemId: string;
        targetId?: string;
        targetIds?: string[];
        input?: { pageIds?: string[] };
      }[];
    }
  ).items;
  const returned = (
    row.resultPayload as unknown as {
      items: { itemId: string; status: string; limitations?: unknown }[];
    }
  ).items;
  const unmade = requested.flatMap((item) => {
    const named = [
      item.targetId,
      ...(item.targetIds ?? []),
      ...(item.input?.pageIds ?? []),
    ];
    const targetIds = open
      .filter((target) => named.includes(target.subjectId))
      .map((target) => target.targetId);
    const result = returned.find((entry) => entry.itemId === item.itemId);
    return targetIds.length && result ? [{ targetIds, result }] : [];
  });
  // Shared, so many items cannot push other work out of the bounded facts.
  const limit = Math.min(200, Math.floor(600 / unmade.length));
  const short = (text: string) =>
    text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  return unmade.map(({ targetIds, result }) => {
    const reasons = (
      Array.isArray(result.limitations) ? result.limitations : []
    ).filter((value): value is string => typeof value === "string");
    return result.status === "failed"
      ? {
          targetIds,
          status: "failed",
          // The specialists' packs put their notes first and the broken rule last.
          failureReason: short(
            boundedFailureReason(
              reasons.at(-1) ?? "The specialist returned a failed result.",
            ),
          ),
        }
      : {
          targetIds,
          status: "needs_input",
          limitations: reasons.length
            ? [short(reasons.slice(0, 3).join(" "))]
            : [],
        };
  });
}

export function createBookletMcpToolsV2(
  getDb: () => Db = database,
): readonly RegisteredTool[] {
  async function scope(
    secret: string,
    name: string,
    context: ToolContext,
  ): Promise<Scope> {
    context.signal.throwIfAborted();
    const db = getDb();
    const started = performance.now();
    // The MCP handler already authorized this Run for this tool; authorizing again
    // repeated its Firebase account check on every call (#64). The job and account
    // access are still re-read inside the transaction below.
    const authorized =
      context.ownedRun ??
      (await authorizedRun(db, secret, context.clientId, name));
    const actor = { uid: authorized.uid, authTime: authorized.authTime };
    const c = bookletContext(db, actor);
    return c
      .transaction(async (session) => {
        // The reads alone; "scope" minus "scopeRead" is the transaction's setup (#64).
        const readStarted = performance.now();
        try {
          return await readScope(db, authorized, secret, context, session);
        } finally {
          context.phase?.("scopeRead", performance.now() - readStarted);
        }
      })
      .finally(() => context.phase?.("scope", performance.now() - started));
  }
  /** The Run, its production, entitlement and workflow, read on `session`. */
  async function readScope(
    db: Db,
    authorized: AiJob,
    secret: string,
    context: ToolContext,
    session: import("mongodb").ClientSession,
  ): Promise<Scope> {
    const actor = { uid: authorized.uid, authTime: authorized.authTime };
    const c = bookletContext(db, actor);
    // Re-read the native parent and prepaid binding with the owned production. The
    // exchange checks the job the handler has just read instead (#64 R2, item 3a): a
    // cancellation sets the production's stop flag, which the exchange reads (D23), and
    // a job that ends otherwise is caught by the dispatch check's own job read.
    const job = exchangeSession(db)
      ? !authorized.cancelRequested &&
        (liveManagerStatuses as readonly string[]).includes(
          authorized.status,
        ) &&
        authorized.run?.target?.adapter === "booklet" &&
        authorized.run.target.version === "2"
        ? authorized
        : null
      : await db.collection<AiJob>("aiJobs").findOne(
          {
            _id: authorized._id,
            uid: actor.uid,
            cancelRequested: false,
            status: { $in: [...liveManagerStatuses] },
            "run.target.adapter": "booklet",
            "run.target.version": "2",
          },
          { session },
        );
    if (!job || !isLiveManagerJob(job) || !job.run?.target || job.run.answerer)
      throw bookletMissing();
    const production = await c.owned(job.run.target.id, session, 2);
    const order = await c.entitled(production, session);
    const flowFilter = {
      _id: order.activeWorkflow as never,
      uid: actor.uid,
      orderId: production.orderId,
      state: "active",
      jobId: job._id,
    };
    // Same key as the dispatch check (repository-v2), so the exchange reads it once.
    const flow = await exchangeRead(
      db,
      "consumptionWorkflows",
      JSON.stringify(flowFilter),
      () =>
        db.collection("consumptionWorkflows").findOne(flowFilter, { session }),
    );
    if (
      !flow ||
      job.consumption?.orderId !== production.orderId ||
      job.consumption.workflowId !== order.activeWorkflow
    )
      throw bookletMissing();
    context.signal.throwIfAborted();
    context.note?.({ productionId: production._id });
    return {
      db,
      job,
      production,
      actor,
      signal: context.signal,
      secret,
      phase: context.phase ?? (() => undefined),
      note: context.note ?? (() => undefined),
    };
  }
  async function mutation(
    s: Scope,
    operation: string,
    request: unknown,
    fence: number,
  ) {
    const key = fingerprint([s.job._id, operation, request]);
    // In an exchange the exchange's own receipt and fence cover every action (#64).
    if (exchangeSession(s.db))
      return {
        key,
        holderId: s.job._id,
        fence: s.production.fenceCounter,
        expectedVersion: s.production.version,
      };
    const prior = await s.db
      .collection<{
        _id: string;
        ownerId: string;
        productionId: string;
        result: { version: number };
      }>("bookletRepositoryWrites")
      .findOne({
        _id: fingerprint([s.actor.uid, "production-v2", s.production._id, key]),
        ownerId: s.actor.uid,
        productionId: s.production._id,
      });
    // Reconstruct the original CAS input for exact lost-reply receipt replay.
    // A fresh production version must not turn a replay into a changed payload.
    return {
      key,
      holderId: s.job._id,
      fence,
      expectedVersion: prior
        ? z.number().int().min(2).safe().parse(prior.result.version) - 1
        : s.production.version,
    };
  }
  const effects: BookletEffectsV2 = {};
  function tool(
    name: string,
    description: string,
    effect: (request: unknown, s: Scope) => Promise<unknown>,
    write = true,
  ): RegisteredTool {
    const fullName = `booklet_${name}_v2`;
    effects[name] = effect;
    return {
      name: fullName,
      description,
      permission: `extension:booklets:${write ? "write" : "read"}`,
      write,
      runContext: true,
      input,
      output,
      async run(raw, context) {
        const value = input.parse(raw);
        const s = await scope(value.runContext, fullName, context);
        const request: unknown = JSON.parse(value.request);
        if (JSON.stringify(request).includes(s.secret))
          throw bookletConflict(
            "Remove private Run context from the request: it cannot enter the payload.",
          );
        const response = await effect(request, s);
        context.signal.throwIfAborted();
        if (JSON.stringify(response).includes(s.secret))
          throw bookletConflict(
            "Pause: private Run context cannot be returned.",
          );
        return { result: z.json().parse(JSON.parse(JSON.stringify(response))) };
      },
    };
  }
  return [
    tool(
      "context",
      "Read owned Manager facts and configured suite identity. Follow document references for complete bodies; dispatch remains gated by application safeguards.",
      async (raw, s) => {
        const { aiModeProtocol, brief, reviewOf } = z
          .strictObject({
            aiModeProtocol: z.literal(1).optional(),
            // After an action the workflow needs only the checkpoint, the fence and
            // the pending work row; the full facts follow on the next turn (#64).
            brief: z.literal(true).optional(),
            // Resolve acceptanceReview for this revision, whatever lastResult holds.
            reviewOf: id.optional(),
          })
          .parse(raw);
        if (brief) {
          const pendingCall = z
            .object({
              pending: z.object({ callId: id, action: z.string().optional() }),
            })
            .safeParse(s.production.checkpoint);
          const read = () =>
            pendingCall.success
              ? s.db.collection<WorkV2>("bookletWork").findOne({
                  ownerId: s.actor.uid,
                  productionId: s.production._id,
                  callId: pendingCall.data.pending.callId,
                })
              : null;
          let row = await read();
          // The workflow asks right after the specialist node ends, but the worker
          // records that result from the Run stream a moment later, and not at all
          // while it is between stream attempts or busy with another Run. Wait
          // briefly, then read the node result from the provider directly, so a
          // finished specialist is not read as lost (#64).
          const waiting = () =>
            row?.status === "dispatching" &&
            row.resultPayload === undefined &&
            pendingCall.success &&
            pendingCall.data.pending.action === row.service;
          const waitStarted = performance.now();
          let readbacks = 0;
          let reading = false;
          while (
            waiting() &&
            !s.signal.aborted &&
            performance.now() - waitStarted < briefResultWait.ms
          ) {
            const due = [
              briefResultWait.readbackAfterMs,
              briefResultWait.secondReadbackAfterMs,
            ][readbacks];
            if (
              !reading &&
              due !== undefined &&
              performance.now() - waitStarted >= due
            ) {
              readbacks += 1;
              reading = true;
              // Not awaited: a slow provider must not outlast the bound or hide a result
              // the worker records meanwhile. It runs on its own time limit, not the
              // request's, so a result that lands after this call returns still serves
              // the next turn. A second read covers a node Dify had not listed yet.
              void briefResultWait
                .readback(
                  s.db,
                  s.actor,
                  s.production._id,
                  row!.callId,
                  AbortSignal.timeout(briefResultWait.readbackTimeoutMs),
                )
                .catch(() => undefined)
                .finally(() => {
                  reading = false;
                });
            }
            await new Promise((resolve) =>
              setTimeout(resolve, briefResultWait.pollMs),
            );
            row = await read();
          }
          s.signal.throwIfAborted();
          if (performance.now() - waitStarted > briefResultWait.pollMs)
            s.phase("resultWait", performance.now() - waitStarted);
          return {
            productionId: s.production._id,
            version: s.production.version,
            state: s.production.lifecycleState,
            checkpointVersion: s.production.checkpointVersion,
            checkpoint: s.production.checkpoint ?? {},
            fence: s.production.fenceCounter,
            brief: true,
            work: row
              ? [
                  workFact({
                    ...row,
                    resultAvailable: row.resultPayload !== undefined,
                  }),
                ]
              : [],
          };
        }
        // Each section adds its time when it ends, so a timed-out call's record
        // shows which section was still running (#64).
        let lapStarted = performance.now();
        const lap = (name: Parameters<Scope["phase"]>[0]) => {
          const now = performance.now();
          s.phase(name, now - lapStarted);
          lapStarted = now;
        };
        // The costs and the bounds count the same Runs, read once for both (#64).
        let ownedJobs: ReturnType<typeof bookletRunJobsV2> | undefined;
        const jobs = () => {
          if (!ownedJobs) {
            ownedJobs = bookletRunJobsV2(s.db, s.production);
            // Each reader awaits it; a failed read fails the reader, not the process.
            ownedJobs.catch(() => undefined);
          }
          return ownedJobs;
        };
        // D21 (#64 R3): an exchange reads its costs and bounds from the production's
        // counters, not from the usage records; a production without them aggregates as
        // before. The work counts stay one exact read, because the reply shows open work
        // that the worker and the chain finish outside the production's write.
        const counted = inExchangeCall(s.db)
          ? bookletUsageFromCountersV2(s.production)
          : null;
        // Started together for the exchange; awaited where the sequential reads were.
        const ahead = s.parallel
          ? {
              binding: readBookletSuiteV2(s.db, s.production, s.job),
              aiModes: readAiModes(s.db),
              usage: bookletWorkUsageV2(s.db, s.production),
              ...(counted
                ? {}
                : {
                    costs: bookletNativeCostsV2(
                      s.db,
                      s.production,
                      undefined,
                      jobs(),
                    ),
                    bounds: bookletRunBoundsV2(
                      s.db,
                      s.production,
                      undefined,
                      undefined,
                      jobs(),
                    ),
                  }),
            }
          : null;
        for (const pending of Object.values(ahead ?? {}))
          (pending as Promise<unknown>).catch(() => undefined);
        const binding = await (ahead?.binding ??
          readBookletSuiteV2(s.db, s.production, s.job, (ms) =>
            s.phase("suiteRead", ms),
          ));
        const aiModes = await (ahead?.aiModes ?? readAiModes(s.db));
        lap("suite");
        const owned = { ownerId: s.actor.uid, productionId: s.production._id };
        const currentIds = s.production.subjects.flatMap((subject) =>
          subject.artifacts.flatMap((artifact) =>
            artifact.currentRevisionId ? [artifact.currentRevisionId] : [],
          ),
        );
        const [revisions, work, assessments] = await Promise.all([
          // No artifact has a revision yet: nothing to read (#64 R2, item 3a).
          currentIds.length === 0
            ? []
            : s.db
                .collection("bookletRevisions")
                .find(
                  { ...owned, _id: { $in: currentIds as never[] } },
                  {
                    // Their sources show work made from an older version of other work.
                    // One row per artifact with a revision (currentIds), so it is bounded.
                    projection: {
                      _id: 1,
                      artifactId: 1,
                      contentHash: 1,
                      createdAt: 1,
                      "sources.artifactId": 1,
                      "sources.revisionId": 1,
                    },
                  },
                )
                .sort({ _id: 1 })
                .toArray(),
          s.db
            .collection<WorkV2 & { resultAvailable: boolean }>("bookletWork")
            // The Manager's own reasoning rows would crowd specialist work out of
            // these bounded facts (#64: staging run 68a9db9e showed only them).
            .find(
              { ...owned, service: { $ne: "manager" } },
              {
                projection: {
                  _id: 0,
                  callId: 1,
                  requestHash: 1,
                  service: 1,
                  operation: 1,
                  targetIds: 1,
                  status: 1,
                  category: 1,
                  retryable: 1,
                  retryOrdinal: 1,
                  retryOf: 1,
                  retryNotBefore: 1,
                  retryAuthorization: 1,
                  correction: 1,
                  correctionRootId: 1,
                  failureReason: 1,
                  resultObservation: 1,
                  createdAt: 1,
                  // Only what `askedForInput` and `unmadeItems` read: page IDs are
                  // all of an item's input, and a proposal's content is never read.
                  "requestPayload.items.itemId": 1,
                  "requestPayload.items.targetId": 1,
                  "requestPayload.items.targetIds": 1,
                  "requestPayload.items.input.pageIds": 1,
                  "resultPayload.items.itemId": 1,
                  "resultPayload.items.status": 1,
                  "resultPayload.items.limitations": 1,
                  "resultPayload.items.proposals.kind": 1,
                  "resultPayload.items.proposals.subjectId": 1,
                  resultAvailable: {
                    $ne: [{ $type: "$resultPayload" }, "missing"],
                  },
                },
              },
            )
            .sort({ createdAt: -1, _id: -1 })
            .limit(17)
            .toArray(),
          s.skipReviews
            ? []
            : s.db
                .collection("bookletAssessments")
                .find(owned, {
                  projection: {
                    _id: 1,
                    assessment: 1,
                    complete: 1,
                    policyBinding: 1,
                    reviewerBinding: 1,
                  },
                })
                .sort({ createdAt: -1, _id: -1 })
                .limit(9)
                .toArray(),
        ]);
        function bounded<T>(
          rows: T[],
          limit: number,
          shown: (row: T) => unknown = (row) => row,
        ) {
          const selected: T[] = [];
          for (const row of rows.slice(0, limit)) {
            const sent = [...selected, row].map(shown);
            if (Buffer.byteLength(JSON.stringify(sent)) > 8192) break;
            selected.push(row);
          }
          return selected;
        }
        const sources = bounded(
          revisions.map((row) => ({
            artifactId: row.artifactId,
            revisionId: row._id,
            contentHash: row.contentHash,
          })),
          16,
        );
        const older = new Map(
          revisions.map((row) => [
            String(row.artifactId),
            madeFromOlder(s.production, {
              artifactId: String(row.artifactId),
              sources: Array.isArray(row.sources) ? row.sources : [],
            }),
          ]),
        );
        // Indexed identities, including artifacts with no revision yet. Without them a
        // read that replaced lastResult made the Manager index the same book again
        // (#64: staging run 1afb2236 looped read, read, index).
        const indexFacts = bounded(
          s.production.subjects.map((subject) => ({
            id: subject.id,
            kind: subject.kind,
            label: subject.label,
            pageRole: subject.pageRole,
            artifacts: subject.artifacts.map((artifact) => ({
              id: artifact.id,
              kind: artifact.kind,
              currentRevisionId: artifact.currentRevisionId,
              acceptedRevisionId: artifact.acceptedRevisionId,
              ...(older.get(artifact.id)?.length
                ? { madeFromOlder: older.get(artifact.id) }
                : {}),
            })),
          })),
          64,
          // Its revision IDs never reach the Manager. Counted, they pushed the last pages out
          // of a book of 15 subjects, and a finished page was made again (#271).
          indexView,
        );
        // Over the whole book, in book order, so it names what the dispatch refusal would
        // even when the bounded index left the artifact out.
        const flagged = new Map(
          s.production.subjects.flatMap((subject) =>
            subject.artifacts
              .filter((artifact) => older.get(artifact.id)?.length)
              .map(
                (artifact) => [artifact.id, older.get(artifact.id)!] as const,
              ),
          ),
        );
        // Over the whole book: each saved artifact whose current revision is not accepted,
        // so the Manager reviews and accepts it before complete. Without it the Manager read
        // a null acceptanceReview as the manifest's and paused (#251, Book A).
        const unaccepted = s.production.subjects
          .flatMap((subject) => subject.artifacts)
          .filter(
            (artifact) =>
              typeof artifact.currentRevisionId === "string" &&
              artifact.currentRevisionId !== artifact.acceptedRevisionId,
          )
          .map((artifact) => ({
            artifactId: artifact.id,
            kind: artifact.kind,
            reason:
              artifact.acceptedRevisionId == null
                ? "never-accepted"
                : "newer-revision",
          }));
        // #251, Book C: when the story stage is locked over an accepted manuscript, offer
        // one fresh re-review for an unaccepted page-spec whose newest complete review is
        // `repair` with a confirmed finding and ran without `constraints.lockedText`.
        let reviewNext: string | null = null;
        const locked = lockedManuscript(
          s.production as Record<string, unknown>,
        );
        if (locked) {
          const pages = s.production.subjects
            .flatMap((subject) => subject.artifacts)
            .filter(
              (artifact) =>
                artifact.kind === "page-spec" &&
                typeof artifact.currentRevisionId === "string" &&
                artifact.currentRevisionId !== artifact.acceptedRevisionId,
            );
          for (const page of pages) {
            const rev = await s.db
              .collection<RevisionV2>("bookletRevisions")
              .findOne({ ...owned, _id: page.currentRevisionId as string });
            if (
              !rev ||
              !madeFromLocked(
                s.production as Record<string, unknown>,
                locked,
                rev,
              )
            )
              continue;
            const latestAssessment = await s.db
              .collection<AssessmentV2>("bookletAssessments")
              .findOne(
                {
                  ...owned,
                  productionId: s.production._id,
                  complete: true,
                  "assessment.mode": "specification",
                  "assessment.targetHash": rev.contentHash,
                  "assessment.coverage.targetIds": page.id,
                },
                { sort: { createdAt: -1, _id: -1 } },
              );
            if (
              latestAssessment?.assessment.disposition !== "repair" ||
              !latestAssessment.assessment.findings.some(
                (finding) => finding.classification === "confirmed",
              )
            )
              continue;
            const alreadyWithLock = await s.db
              .collection<WorkV2>("bookletWork")
              .findOne(
                {
                  ...owned,
                  productionId: s.production._id,
                  service: "quality-reviewer",
                  operation: "specification",
                  status: {
                    $in: [
                      "succeeded",
                      "partial",
                      "registered",
                      "dispatching",
                      "unknown",
                    ],
                  },
                  "requestPayload.items.input.targetHash": rev.contentHash,
                  "requestPayload.constraints.lockedText.revisionId":
                    locked.revisionId,
                  "requestPayload.sources.revisionId": locked.revisionId,
                },
                { projection: { _id: 1 } },
              );
            if (alreadyWithLock) continue;
            reviewNext = reviewLockedPage(page.id);
            break;
          }
        }
        // Work already retried names its successor (staging 2026-12-21, run 87df544c: a
        // failed style whose retry came back needs_input was retried a second time, refused,
        // and the Manager paused). Its retryable flag stays: the prompt pauses on a failed
        // row that is not retryable.
        const retriedAs = new Map(
          work
            .filter((row) => row.retryOf)
            .map((row) => [row.retryOf as string, row.callId] as const),
        );
        const savedAt = new Map(
          revisions.map((row) => [
            String(row.artifactId),
            row.createdAt as Date,
          ]),
        );
        const factOf = (row: WorkV2 & { resultAvailable: boolean }) => {
          // Newest first: the rows before this one are newer. A row outside the list is older.
          const at = work.findIndex((other) => other.callId === row.callId);
          const unmade = unmadeItems(
            row,
            s.production.subjects,
            at < 0 ? work : work.slice(0, at),
            savedAt,
          )?.map((item) => {
            const owners = s.production.subjects.filter((subject) =>
              subject.artifacts.some((a) => item.targetIds.includes(a.id)),
            );
            const subjectIds = owners.map((subject) => subject.id);
            // Said only while `beginWork` would let it through: never made before, and
            // not failed too often under the same funding.
            return item.status === "failed" &&
              row.category === "paidLlm" &&
              row.service !== "quality-reviewer" &&
              !owners.some((subject) =>
                subject.artifacts.some(
                  (a) => item.targetIds.includes(a.id) && a.currentRevisionId,
                ),
              ) &&
              work.filter(
                (other) =>
                  other.service === row.service &&
                  other.operation === row.operation &&
                  other.correctionRootId ===
                    correctionRootOf(
                      s.production._id,
                      other,
                      s.production.revisionChargeId ?? "platform",
                    ) &&
                  failedBesideMade(other, subjectIds),
              ).length <= s.production.retryPolicy.paidLlm
              ? { ...item, recovery: sendFailedItemAgain }
              : item;
          });
          return { ...workFact(row), ...(unmade ? { unmade } : {}) };
        };
        const workFacts = bounded(
          work.map((row) => {
            const fact = factOf(row);
            const successor = retriedAs.get(row.callId);
            return successor ? { ...fact, retriedAs: successor } : fact;
          }),
          16,
        );
        const assessmentFacts = bounded(
          assessments.map((row) => ({
            ...row.assessment,
            assessmentId: row._id,
            complete: row.complete,
            policyBinding: row.policyBinding,
            reviewerBinding: row.reviewerBinding,
          })),
          8,
        );
        const pending = z
          .object({
            pending: z
              .object({ callId: id.nullable().optional() })
              .nullable()
              .optional(),
          })
          .safeParse(s.production.checkpoint);
        const pendingCallId = pending.success
          ? pending.data.pending?.callId
          : undefined;
        if (
          pendingCallId &&
          !workFacts.some((row) => row.callId === pendingCallId) &&
          (await s.db
            .collection("bookletWork")
            .findOne(
              { ...owned, callId: pendingCallId },
              { projection: { _id: 1 } },
            ))
        ) {
          const retained = await bookletRepositoryV2(s.db, s.actor).getWork(
            s.production._id,
            pendingCallId,
          );
          const focused = factOf({
            ...retained,
            resultAvailable: retained.resultPayload !== undefined,
          });
          workFacts.unshift(focused);
          while (
            Buffer.byteLength(JSON.stringify(workFacts)) > 8192 ||
            workFacts.length > 16
          ) {
            if (workFacts.length === 1)
              throw bookletConflict(
                "Read its document instead: the pending work summary exceeds context capacity.",
              );
            workFacts.pop();
          }
        }
        lap("facts");
        // The recent assessment preview is navigation, not all prior evidence.
        // Resolve the exact preflight needed by each registered Generate action.
        for (const fact of workFacts) {
          if (
            fact.status !== "registered" ||
            fact.service !== "image-executor" ||
            fact.operation !== "generate"
          )
            continue;
          const selected = await s.db
            .collection<WorkV2>("bookletWork")
            .findOne({ ...owned, callId: fact.callId });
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
            .safeParse(selected?.requestPayload);
          if (!prepared.success) continue;
          const match = await s.db
            .collection<AssessmentV2>("bookletAssessments")
            .findOne(
              {
                ...owned,
                "assessment.mode": "image_request",
                "assessment.targetHash":
                  prepared.data.items[0].input.prepared.requestHash,
                "assessment.coverage.targetIds": selected!.targetIds,
                "assessment.disposition": "pass",
                complete: true,
                policyBinding: binding.policyBinding,
                reviewerBinding: binding.reviewerBinding,
              },
              {
                projection: {
                  assessment: 1,
                  complete: 1,
                  policyBinding: 1,
                  reviewerBinding: 1,
                },
              },
            );
          if (match)
            fact.preflight = {
              mode: match.assessment.mode,
              targetHash: match.assessment.targetHash,
              disposition: match.assessment.disposition,
              complete: match.complete,
              policyBinding: match.policyBinding,
              reviewerBinding: match.reviewerBinding,
            };
        }
        while (Buffer.byteLength(JSON.stringify(workFacts)) > 8192) {
          if (workFacts.length === 1)
            throw bookletConflict(
              "Read its document instead: the pending work summary exceeds context capacity.",
            );
          workFacts.pop();
        }
        lap("preflight");
        const repo = bookletRepositoryV2(s.db, s.actor);
        const correctionRoots = [
          ...new Set(
            // Only paid work spends a correction allowance: a picture's preparation
            // carries its correction for the Generate, whose own chain is the one counted
            // (P7 real journey 3: the preparation's chain read "used 1 of 1" and paused).
            workFacts
              .filter((row) => row.correction && row.category !== "nonPaid")
              .map((row) => row.correctionRootId as string),
          ),
        ];
        const correctionFacts = bounded(
          await Promise.all(
            correctionRoots.map((root) =>
              repo.getCorrection(s.production._id, root),
            ),
          ),
          16,
        );
        lap("corrections");
        // Whole-book evidence is an exact immutable selection, not the recent preview.
        const manifestEntry = s.production.subjects
          .find((subject) => subject.kind === "book")
          ?.artifacts.find((artifact) => artifact.kind === "book-manifest");
        const state = z
          .object({
            lastResult: z
              .object({
                kind: z.string().optional(),
                id: id.optional(),
                revisionId: id.optional(),
                assessmentId: id.optional(),
              })
              .optional(),
          })
          .safeParse(s.production.checkpoint);
        const last = state.success ? state.data.lastResult : undefined;
        let focused =
          reviewOf ??
          last?.revisionId ??
          (last?.kind === "revision" ? last.id : undefined);
        const assessmentId =
          last?.assessmentId ??
          (last?.kind === "assessment" ? last.id : undefined);
        if (!focused && assessmentId) {
          const row = await s.db
            .collection<AssessmentV2>("bookletAssessments")
            .findOne({ ...owned, _id: assessmentId });
          const exact = row?.assessment.sources.filter(
            (source) => source.contentHash === row.assessment.targetHash,
          );
          focused =
            row?.assessment.sources.find(
              (source) => source.artifactId === manifestEntry?.id,
            )?.revisionId ??
            (exact?.length === 1 ? exact[0].revisionId : undefined);
        }
        const selectedRevision = focused
          ? await s.db
              .collection<RevisionV2>("bookletRevisions")
              .findOne({ ...owned, _id: focused })
          : null;
        // The complete passing review that lets this revision be accepted, if any.
        const passingReview = async (selectedRevision: RevisionV2) => {
          let acceptanceReview: Record<string, unknown> | null = null;
          const subject = s.production.subjects.find(
            (subject) =>
              subject.id === selectedRevision.subjectId &&
              subject.artifacts.some(
                (artifact) =>
                  artifact.id === selectedRevision.artifactId &&
                  artifact.kind === selectedRevision.kind,
              ),
          );
          const image = ["reference", "page-image"].includes(
            selectedRevision.kind,
          );
          const modes = image
            ? ["image", "correction"]
            : ["text", "specification", "correction"];
          const visited = new Set<string>();
          let candidate: RevisionV2 | null = subject ? selectedRevision : null;
          while (
            candidate &&
            !visited.has(candidate._id) &&
            !acceptanceReview
          ) {
            visited.add(candidate._id);
            const source = {
              artifactId: candidate.artifactId,
              revisionId: candidate._id,
              contentHash: candidate.contentHash,
            };
            for await (const row of s.db
              .collection<AssessmentV2>("bookletAssessments")
              .find({
                ...owned,
                productionId: candidate.productionId,
                complete: true,
                policyBinding: binding.policyBinding,
                reviewerBinding: binding.reviewerBinding,
                "assessment.disposition": "pass",
                "assessment.mode": {
                  $in: modes as AssessmentV2["assessment"]["mode"][],
                },
                "assessment.sources": { $elemMatch: source },
              })
              .batchSize(20)) {
              const assessment = row.assessment;
              const aliases = [candidate.artifactId, candidate.subjectId];
              const targets = assessment.sources.filter(
                (source) =>
                  assessment.coverage.targetIds.includes(source.artifactId) ||
                  s.production.subjects.some(
                    (subject) =>
                      assessment.coverage.targetIds.includes(subject.id) &&
                      subject.artifacts.some(
                        (artifact) => artifact.id === source.artifactId,
                      ),
                  ),
              );
              if (
                !aliases.some((alias) =>
                  assessment.coverage.targetIds.includes(alias),
                ) ||
                (assessment.targetHash !== candidate.contentHash &&
                  assessment.targetHash !== fingerprint(targets)) ||
                (image &&
                  candidate.assets.some(
                    (asset) =>
                      !(assessment.coverage.assetIds ?? []).includes(
                        asset.assetId,
                      ),
                  ))
              )
                continue;
              acceptanceReview = {
                revisionId: selectedRevision._id,
                contentHash: selectedRevision.contentHash,
                reviewedRevisionId: candidate._id,
                assessmentId: row._id,
                targetIds: aliases,
                assetIds: selectedRevision.assets.map((asset) => asset.assetId),
                mode: assessment.mode,
                disposition: assessment.disposition,
                complete: row.complete,
                policyBinding: row.policyBinding,
                reviewerBinding: row.reviewerBinding,
              };
              break;
            }
            if (acceptanceReview || !candidate.revalidatedFrom) break;
            candidate = await repo
              .getRevision(s.production._id, candidate.revalidatedFrom)
              .catch((error) => {
                if (
                  error instanceof AppError &&
                  ["BOOKLET_NOT_FOUND", "BOOKLET_CONFLICT"].includes(error.code)
                )
                  return null;
                throw error;
              });
            if (
              candidate &&
              (candidate.artifactId !== selectedRevision.artifactId ||
                candidate.kind !== selectedRevision.kind ||
                candidate.contentHash !== selectedRevision.contentHash ||
                fingerprint(candidate.assets) !==
                  fingerprint(selectedRevision.assets))
            )
              candidate = null;
          }
          return acceptanceReview;
        };
        let acceptanceReview =
          selectedRevision && selectedRevision.kind !== "book-manifest"
            ? await passingReview(selectedRevision)
            : null;
        // Nothing focused, or the focused revision has no pass: name the next current
        // revision a complete passing review covers and nothing accepted yet, so the
        // Manager can accept each one, one per turn. A review of several targets (the
        // cast and its roster) focuses none of them on its own (#64, P7 journey 1).
        if (!acceptanceReview && !reviewOf) {
          const waiting = s.production.subjects.flatMap((subject) =>
            subject.artifacts.filter(
              (artifact) =>
                artifact.kind !== "book-manifest" &&
                typeof artifact.currentRevisionId === "string" &&
                artifact.currentRevisionId !== artifact.acceptedRevisionId &&
                artifact.currentRevisionId !== selectedRevision?._id,
            ),
          );
          const reviewed = waiting.length
            ? new Set(
                (
                  await s.db
                    .collection<AssessmentV2>("bookletAssessments")
                    .find(
                      {
                        ...owned,
                        productionId: s.production._id,
                        complete: true,
                        policyBinding: binding.policyBinding,
                        reviewerBinding: binding.reviewerBinding,
                        "assessment.disposition": "pass",
                        "assessment.sources.revisionId": {
                          $in: waiting.map(
                            (artifact) => artifact.currentRevisionId as string,
                          ),
                        },
                      },
                      { projection: { "assessment.sources": 1 } },
                    )
                    .toArray()
                ).flatMap((row) =>
                  row.assessment.sources.map((source) => source.revisionId),
                ),
              )
            : new Set<string>();
          for (const artifact of waiting
            .filter((artifact) =>
              reviewed.has(artifact.currentRevisionId as string),
            )
            .slice(0, 8)) {
            const revision = await s.db
              .collection<RevisionV2>("bookletRevisions")
              .findOne({ ...owned, _id: artifact.currentRevisionId as string });
            acceptanceReview = revision ? await passingReview(revision) : null;
            if (acceptanceReview) break;
          }
        }
        const manifestFilter = {
          ...owned,
          artifactId: manifestEntry?.id,
          kind: "book-manifest" as const,
        };
        let selectedManifest =
          selectedRevision?.kind === "book-manifest" &&
          selectedRevision.artifactId === manifestEntry?.id
            ? selectedRevision
            : null;
        const defaultManifest =
          manifestEntry?.acceptedRevisionId ?? manifestEntry?.currentRevisionId;
        if (!selectedManifest && defaultManifest)
          selectedManifest = await s.db
            .collection<RevisionV2>("bookletRevisions")
            .findOne({ ...manifestFilter, _id: defaultManifest });
        let manifestReview = null;
        if (selectedManifest?.content.kind === "book-manifest") {
          const required = {
            pages: new Set(
              selectedManifest.content.pages.map((page) => page.pageId),
            ),
            originals: new Set(
              selectedManifest.content.pages.map((page) => page.assetId),
            ),
            comparisons: new Set(
              selectedManifest.content.continuityPairs.map((pair) =>
                fingerprint(pair),
              ),
            ),
          };
          const covered = {
            pages: new Set<string>(),
            originals: new Set<string>(),
            comparisons: new Set<string>(),
          };
          for await (const row of s.db
            .collection<AssessmentV2>("bookletAssessments")
            .find(
              {
                ...owned,
                complete: true,
                policyBinding: binding.policyBinding,
                reviewerBinding: binding.reviewerBinding,
                "assessment.mode": "whole_book",
                "assessment.disposition": "pass",
                "assessment.targetHash": selectedManifest.contentHash,
                "assessment.sources": {
                  $elemMatch: {
                    artifactId: selectedManifest.artifactId,
                    revisionId: selectedManifest._id,
                    contentHash: selectedManifest.contentHash,
                  },
                },
              },
              { projection: { "assessment.coverage": 1 } },
            )
            .batchSize(20)) {
            for (const page of row.assessment.coverage.targetIds)
              if (required.pages.has(page)) covered.pages.add(page);
            for (const asset of row.assessment.coverage.assetIds ?? [])
              if (required.originals.has(asset)) covered.originals.add(asset);
            for (const pair of row.assessment.coverage.continuityPairs ?? []) {
              const hash = fingerprint(pair);
              if (required.comparisons.has(hash)) covered.comparisons.add(hash);
            }
          }
          manifestReview = {
            manifestRevisionId: selectedManifest._id,
            manifestHash: selectedManifest.contentHash,
            policyBinding: binding.policyBinding,
            reviewerBinding: binding.reviewerBinding,
            required: {
              pages: required.pages.size,
              originals: required.originals.size,
              comparisons: required.comparisons.size,
            },
            covered: {
              pages: covered.pages.size,
              originals: covered.originals.size,
              comparisons: covered.comparisons.size,
            },
          };
          // The current manifest, once whole-book review covers all of it and it is
          // not accepted yet, is the next revision to accept (#64, P7 journey 1).
          if (
            !acceptanceReview &&
            (!reviewOf || reviewOf === selectedManifest._id) &&
            manifestEntry &&
            manifestEntry.currentRevisionId === selectedManifest._id &&
            manifestEntry.acceptedRevisionId !== selectedManifest._id &&
            required.pages.size > 0 &&
            covered.pages.size === required.pages.size &&
            covered.originals.size === required.originals.size &&
            covered.comparisons.size === required.comparisons.size
          )
            acceptanceReview = {
              revisionId: selectedManifest._id,
              contentHash: selectedManifest.contentHash,
              reviewedRevisionId: selectedManifest._id,
              targetIds: [manifestEntry.id],
              assetIds: [...required.originals],
              mode: "whole_book",
              disposition: "pass",
              complete: true,
              policyBinding: binding.policyBinding,
              reviewerBinding: binding.reviewerBinding,
            };
        }
        lap("review");
        const workAttempts = await (ahead?.usage ??
          bookletWorkUsageV2(s.db, s.production));
        // The Manager turns recorded when this context was read (#64).
        s.note({ turn: workAttempts.managerTurns });
        lap("usage");
        const costs =
          counted?.costs ??
          (await (ahead?.costs ??
            bookletNativeCostsV2(s.db, s.production, undefined, jobs())));
        lap("costs");
        const execution =
          counted?.execution ??
          (await (ahead?.bounds ??
            bookletRunBoundsV2(
              s.db,
              s.production,
              undefined,
              (ms) => s.phase("boundsEvents", ms),
              jobs(),
            )));
        lap("bounds");
        const textLimit =
          s.production.creativeConfigSnapshot.execution.maxTextCalls;
        // The next AI step would be refused, so pause instead of reasoning about it.
        const modes = aiModes.modes;
        const blocked = (mode: "text" | "image") =>
          !modes || (modes[mode] === "fake" && aiModeProtocol !== 1);
        const managerTurnLimit =
          s.production.creativeConfigSnapshot.execution.maxManagerTurns ??
          defaultMaxManagerTurns;
        const withinBounds =
          s.production.lifecycleState === "in-progress" &&
          workAttempts.paidLlm < textLimit &&
          !costs.overCeiling &&
          !execution.overLimit;
        const canDispatch = withinBounds && !blocked("text");
        // Manager turns have their own bound; the workflow reasons only while this holds.
        const canReason =
          s.production.lifecycleState === "in-progress" &&
          workAttempts.managerTurns < managerTurnLimit &&
          !costs.overCeiling &&
          !execution.overLimit &&
          !blocked("text");
        const canDispatchImage =
          !blocked("image") &&
          s.production.lifecycleState === "in-progress" &&
          workAttempts.paidImage <
            s.production.creativeConfigSnapshot.execution.maxImageCalls &&
          !costs.overCeiling &&
          !execution.overLimit;
        const facts = {
          productionId: s.production._id,
          version: s.production.version,
          state: s.production.lifecycleState,
          checkpointVersion: s.production.checkpointVersion,
          checkpoint: s.production.checkpoint ?? {},
          checkpointDocument: { kind: "checkpoint", id: s.production._id },
          productionDocument: { kind: "production", id: s.production._id },
          workHistoryDocument: { kind: "work_history", id: s.production._id },
          assessmentHistoryDocument: {
            kind: "assessment_history",
            id: s.production._id,
          },
          acceptanceHistoryDocument: {
            kind: "acceptance_history",
            id: s.production._id,
          },
          humanHistoryDocument: { kind: "human_history", id: s.production._id },
          executionHistoryDocument: {
            kind: "execution_history",
            id: s.production._id,
          },
          productionHistoryDocument: {
            kind: "production_history",
            id: s.production.bookletId,
          },
          fence: s.production.fenceCounter,
          leaseHeld:
            !!s.production.mutationLease &&
            s.production.mutationLease.expiresAt > new Date(),
          cancelled: s.job.cancelRequested,
          policyBinding: binding.policyBinding,
          reviewerBinding: binding.reviewerBinding,
          suiteBinding: fingerprint(binding.suite),
          retryPolicy: s.production.retryPolicy,
          stageLocks: s.production.stageLocks,
          sources,
          sourcesComplete: sources.length === currentIds.length,
          index: indexFacts,
          indexComplete: indexFacts.length === s.production.subjects.length,
          ...(flagged.size
            ? {
                reviseNext: reviseAll(
                  flagged,
                  new Map(
                    s.production.subjects.flatMap((subject) =>
                      subject.artifacts.map(
                        (artifact) => [artifact.id, artifact.kind] as const,
                      ),
                    ),
                  ),
                ),
              }
            : {}),
          ...(reviewNext ? { reviewNext } : {}),
          ...(unaccepted.length
            ? {
                unaccepted: unaccepted.slice(0, 16),
                unacceptedOmitted: Math.max(0, unaccepted.length - 16),
              }
            : {}),
          indexOmitted: s.production.subjects
            .slice(indexFacts.length)
            .map((subject) => subject.id),
          work: workFacts,
          workComplete: workFacts.length === work.length,
          workOmitted: Math.max(0, work.length - workFacts.length),
          assessments: assessmentFacts,
          assessmentsComplete: assessmentFacts.length === assessments.length,
          assessmentsOmitted: Math.max(
            0,
            assessments.length - assessmentFacts.length,
          ),
          manifestReview,
          acceptanceReview,
          ...(s.production.currentManifestRevisionId
            ? {
                currentManifestRevisionId:
                  s.production.currentManifestRevisionId,
              }
            : {}),
          ...(s.production.revisionChargeId ||
          s.production.openRevisionChargeIds?.length ||
          (
            (s.production.checkpoint as Record<string, unknown> | null)
              ?.humanInteraction as Record<string, unknown> | undefined
          )?.change
            ? { hasOpenChange: true }
            : {}),
          // Each dispatch rechecks the modes; this read never decides a source.
          ...(aiModeProtocol
            ? { aiModes: { protocol: aiModeProtocol, modes } }
            : {}),
          corrections: correctionFacts,
          correctionsComplete:
            workFacts.length === work.length &&
            correctionFacts.length === correctionRoots.length,
          correctionsOmitted: correctionRoots.length - correctionFacts.length,
          usage: {
            canDispatch,
            canDispatchImage,
            canReason,
            managerTurnLimit,
            reason:
              canDispatch && canReason
                ? null
                : blocked("text")
                  ? "ai_modes_unavailable"
                  : !canReason && workAttempts.managerTurns >= managerTurnLimit
                    ? "manager_turn_bound_reached"
                    : "production_usage_bound_reached",
            // Text work may go on while pictures cannot: the pause for a picture then
            // names why, so the page does not offer a Continue that meets the same gate.
            ...(canDispatchImage
              ? {}
              : {
                  imageReason: blocked("image")
                    ? "ai_modes_unavailable"
                    : "production_usage_bound_reached",
                }),
            workAttempts,
            costs,
            execution,
          },
        };
        if (Buffer.byteLength(JSON.stringify(facts)) > 128 * 1024)
          throw bookletConflict(
            "Read complete documents separately: the context exceeds capacity.",
          );
        return facts;
      },
      false,
    ),
    tool(
      "lease",
      "Refresh the Run-owned mutation fence atomically. Not needed before writes: every write checks its own fence. Holds no lease between calls and always returns leaseHeld:false.",
      async (raw, s) => {
        const request = z
          .strictObject({
            action: z.enum(["acquire", "renew", "release"]),
            fence: count,
          })
          .parse(raw);
        const m = await mutation(s, "refreshFence", request, request.fence);
        const receipt = await bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        }).refreshFence(s.production._id, m);
        return { ...receipt, leaseHeld: false };
      },
    ),
    tool(
      "record_evidence",
      "Retain redacted diagnostic JSON under a Manager key. Returns an evidence reference only; it never establishes provider usage, cost, success, quality or approval.",
      async (raw, s) => {
        const request = z
          .strictObject({
            key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
            content: z.json(),
          })
          .parse(raw);
        const runId = s.job.run!.logicalId;
        // Exact retries return the same receipt; a different body under one key conflicts.
        return retainEvidence(s.db, s.actor.uid, {
          id: fingerprint([
            "booklet-evidence-v2",
            s.production._id,
            runId,
            request.key,
          ]),
          runId,
          // One operation per production and logical Run: an operation binds to a single Run.
          operationId: fingerprint([
            "booklet-diagnostics-v2",
            s.production._id,
            runId,
          ]),
          kind: "trace",
          payload: request.content,
          secrets: [s.secret],
        });
      },
    ),
    tool(
      "record_assessment",
      "Record an exact retained Reviewer proposal with server-derived policy identity. Model claims cannot create execution, coverage or Reviewer authority.",
      async (raw, s) => {
        const full = z.strictObject({
          assessment: bookletAssessmentV2Schema,
          executionLocator: z.union([
            z.strictObject({
              runId: id,
              nodeId: z.string().regex(/^child-quality-reviewer(?:-[1-5])?$/),
              executionId: id,
            }),
            // A simulated review has no native execution, only its own call.
            z.strictObject({ simulatedCallId: id }),
          ]),
          fence: count,
        });
        // By reference: the app loads the retained Reviewer proposal and its
        // execution itself, so the Manager copies neither (#64).
        const byCall = z
          .strictObject({ callId: id, itemId: id.optional(), fence: count })
          .safeParse(raw);
        let request: z.infer<typeof full>;
        if (byCall.success) {
          const reviewed = await s.db
            .collection<WorkV2>("bookletWork")
            .findOne({
              ownerId: s.actor.uid,
              productionId: s.production._id,
              callId: byCall.data.callId,
              service: "quality-reviewer",
              status: { $in: ["succeeded", "partial"] },
            });
          const retained = z
            .object({
              items: z.array(
                z.object({
                  itemId: id,
                  status: z.string(),
                  proposals: z
                    .array(z.object({ content: z.json() }))
                    .default([]),
                }),
              ),
            })
            .safeParse(reviewed?.resultPayload);
          if (!reviewed || !retained.success)
            throw bookletConflict(
              "Check callId: no retained successful Reviewer work exists for it.",
            );
          const proposals = retained.data.items
            .filter(
              (item) =>
                item.status === "succeeded" &&
                (byCall.data.itemId === undefined ||
                  item.itemId === byCall.data.itemId),
            )
            .flatMap((item) => item.proposals);
          if (proposals.length !== 1)
            throw bookletConflict(
              proposals.length
                ? "Add itemId: this Reviewer work holds several assessments."
                : "Check itemId: this Reviewer work holds no assessment for that item.",
            );
          const assessment = bookletAssessmentV2Schema.safeParse(
            proposals[0].content,
          );
          if (!assessment.success)
            throw bookletConflict(
              "Correct the retained assessment: it is not valid and cannot be recorded: " +
                issuePaths(assessment.error),
            );
          const origin =
            (await readCallOrigin(s.db, reviewed))?.simulated ?? false;
          const observation = reviewed.resultObservation;
          if (!origin && !observation)
            throw bookletConflict(
              "Name one retained Reviewer execution with callId and itemId: the match is ambiguous or missing.",
            );
          request = {
            assessment: assessment.data,
            executionLocator: origin
              ? { simulatedCallId: reviewed.callId }
              : {
                  runId: observation!.runId,
                  nodeId: observation!.nodeId,
                  executionId: observation!.executionId,
                },
            fence: byCall.data.fence,
          };
        } else {
          const parsed = full.safeParse(raw);
          if (!parsed.success)
            throw bookletConflict(
              "Send {callId, fence} or {assessment, executionLocator, fence}: record_assessment names the Reviewer work by callId (itemId when it reviewed several items). " +
                issuePaths(parsed.error),
            );
          request = parsed.data;
        }
        const locator = request.executionLocator;
        const candidates = await s.db
          .collection<WorkV2>("bookletWork")
          .find({
            ownerId: s.actor.uid,
            productionId: s.production._id,
            service: "quality-reviewer",
            status: { $in: ["succeeded", "partial"] },
            ...("simulatedCallId" in locator
              ? { callId: locator.simulatedCallId }
              : {
                  "resultObservation.runId": locator.runId,
                  "resultObservation.nodeId": locator.nodeId,
                  "resultObservation.executionId": locator.executionId,
                }),
          })
          .limit(2)
          .toArray();
        if (
          candidates.length !== 1 ||
          candidates[0].requestPayload === undefined
        )
          throw bookletConflict(
            "Name one retained Reviewer execution with callId and itemId: the match is ambiguous or missing.",
          );
        const work = candidates[0];
        const simulated =
          (await readCallOrigin(s.db, work))?.simulated ?? false;
        if (simulated !== "simulatedCallId" in locator)
          throw bookletConflict(
            "Use the review locator recorded for its source: it differs.",
          );
        const parentFilter = {
          _id: work.runId,
          uid: s.actor.uid,
          ...("simulatedCallId" in locator ? {} : { runId: locator.runId }),
          "run.target.adapter": "booklet",
          "run.target.version": "2",
          "run.target.id": s.production._id,
        };
        // Once per exchange transaction (#64): nothing inside an exchange writes jobs.
        const parent = await exchangeRead(
          s.db,
          "aiJobs",
          JSON.stringify(parentFilter),
          () => s.db.collection<AiJob>("aiJobs").findOne(parentFilter),
        );
        if (!parent) throw bookletMissing();
        // Retain the originating Run's immutable configured policy across continuation.
        const binding = await readBookletSuiteV2(s.db, s.production, parent);
        const m = await mutation(s, "recordAssessment", request, request.fence);
        const receipt = await bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        }).recordAssessment(s.production._id, {
          ...m,
          callId: work.callId,
          policyBinding: binding.policyBinding,
          reviewerBinding: binding.reviewerBinding,
          assessment: request.assessment,
          evidenceIds: work.evidenceIds,
        });
        const found = await readImmutable<AssessmentV2>(
          s.db,
          "bookletAssessments",
          s.actor.uid,
          receipt.assessmentId!,
        );
        const recorded =
          found?.productionId === s.production._id ? found : null;
        if (!recorded) throw bookletMissing();
        return {
          assessmentId: receipt.assessmentId,
          complete: recorded.complete,
          fence: receipt.fence,
        };
      },
    ),
    tool(
      "complete",
      "Complete the explicitly selected immutable manifest after owned structural/product/original checks. Manager owns quality and human policy; this does not terminate or replay its native Run.",
      async (raw, s) => {
        const request = z
          .strictObject({ manifestRevisionId: id, fence: count })
          .parse(raw);
        const m = await mutation(s, "complete", request, request.fence);
        const receipt = await bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        }).complete(s.production._id, {
          ...m,
          runId: s.job._id,
          manifestRevisionId: request.manifestRevisionId,
        });
        return {
          status: "complete",
          manifestRevisionId: receipt.revisionId,
          version: receipt.version,
          fence: receipt.fence,
        };
      },
    ),
    tool(
      "request_human",
      "Retain an exact current-target presentation for the existing native Human Input. Read human_response by requestId for authenticated replies; this never creates an answer or acceptance.",
      async (raw, s) => {
        const request = humanRequestInputV2Schema
          .extend({ fence: count })
          .parse(raw);
        if (s.job.run?.orchestrator.responseMode !== "raw-v1")
          throw bookletConflict(
            "Use the accepted raw-v1 response mode: booklet Human Input requires it.",
          );
        const m = await mutation(s, "requestHuman", request, request.fence);
        const receipt = await bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        }).requestHuman(s.production._id, {
          ...m,
          ...request,
          runId: s.job._id,
        });
        const human = receipt.humanRequest!;
        return {
          requestId: human.requestId,
          presentationHash: human.presentationHash,
          formContent: human.formContent,
          fence: receipt.fence,
        };
      },
    ),
    tool(
      "record_acceptance",
      "Record the current Manager's selection of an exact owned revision, sources and originals. This is distinct from a Reviewer assessment or authenticated human response.",
      async (raw, s) => {
        const given = z
          .strictObject({
            revisionId: id,
            contentHash: z.string().regex(/^[a-f0-9]{64}$/),
            targetIds: z.array(id).min(1),
            assetIds: z.array(id),
            // Both are derivable: sources only repeat the revision's own, and the
            // evidence of an acceptance is the passing review of that revision (#64).
            sources: z.array(bookletSourceV2Schema).optional(),
            evidence: z.array(id).optional(),
            fence: count,
          })
          .parse(raw);
        const repo = bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        });
        const revision = await repo.getRevision(
          s.production._id,
          given.revisionId,
        );
        if (
          given.sources &&
          fingerprint(revision.sources) !== fingerprint(given.sources)
        )
          throw bookletConflict(
            "Cite the sources of the selected immutable revision: the acceptance sources differ.",
          );
        let evidence = given.evidence;
        if (!evidence) {
          // Only a review of this exact revision under the current policy counts,
          // as for context.acceptanceReview; a review that merely cited it does not.
          const binding = await readBookletSuiteV2(s.db, s.production, s.job);
          const search = () =>
            s.db.collection<AssessmentV2>("bookletAssessments").findOne(
              {
                ownerId: s.actor.uid,
                productionId: s.production._id,
                complete: true,
                policyBinding: binding.policyBinding,
                reviewerBinding: binding.reviewerBinding,
                "assessment.disposition": "pass",
                "assessment.targetHash": revision.contentHash,
                "assessment.coverage.targetIds": { $in: given.targetIds },
                "assessment.sources": {
                  $elemMatch: {
                    artifactId: revision.artifactId,
                    revisionId: revision._id,
                    contentHash: revision.contentHash,
                  },
                },
              },
              { projection: { _id: 1 }, sort: { createdAt: -1, _id: -1 } },
            );
          // A review this exchange just recorded answers the search without a command
          // (#64): it meets every condition above, and nothing older sorts before it,
          // because createdAt does not decrease (one clock; an earlier row was stored
          // by an earlier transaction).
          const recent = newestPassing(
            exchangeInserted<AssessmentV2>(s.db, "bookletAssessments"),
            {
              ownerId: s.actor.uid,
              productionId: s.production._id,
              ...binding,
              revision,
              targetIds: given.targetIds,
            },
          );
          const passed = recent ?? (await search());
          evidence = passed ? [passed._id] : [];
        }
        const request = { ...given, sources: revision.sources, evidence };
        const m = await mutation(s, "recordAcceptance", request, request.fence);
        const receipt = await repo.recordAcceptance(s.production._id, {
          ...m,
          runId: s.job._id,
          revisionId: request.revisionId,
          contentHash: request.contentHash,
          targetIds: request.targetIds,
          assetIds: request.assetIds,
          evidenceIds: request.evidence,
        });
        return {
          acceptanceId: receipt.acceptanceId,
          version: receipt.version,
          fence: receipt.fence,
        };
      },
    ),
    tool(
      "retain_original",
      "Retain one exact observed native image output using the restricted Dify downloader and existing original-byte store, or draw one simulated output's labelled placeholder. Storage retries never regenerate.",
      async (raw, s) => {
        const request = z
          .strictObject({
            callId: id,
            outputKey: id,
            nativeFile: z.json().optional(),
            fence: count,
          })
          .parse(raw);
        const repo = bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        });
        const work = await repo.getWork(s.production._id, request.callId);
        const result = z
          .object({
            items: z
              .array(
                z.object({
                  outputs: z.array(
                    z.object({
                      outputKey: id,
                      nativeFile: z.json().optional(),
                      placeholder: z
                        .strictObject({ version: z.literal(1), output: count })
                        .optional(),
                    }),
                  ),
                }),
              )
              .length(1),
          })
          .safeParse(work.resultPayload);
        const simulated =
          (await readCallOrigin(s.db, work))?.simulated ?? false;
        const selected = result.success
          ? result.data.items[0].outputs.filter(
              (output) => output.outputKey === request.outputKey,
            )
          : [];
        if (
          work.service !== "image-executor" ||
          work.operation !== "generate" ||
          work.category !== "paidImage" ||
          !["succeeded", "partial"].includes(work.status) ||
          !(await hasTrustedResult(s.db, work)) ||
          selected.length !== 1 ||
          (simulated
            ? request.nativeFile !== undefined || !selected[0].placeholder
            : // The stored observed file is used; a supplied copy must still equal it (#64:
              // the Manager need not copy a signed link).
              selected[0].nativeFile === undefined ||
              (request.nativeFile !== undefined &&
                fingerprint(selected[0].nativeFile) !==
                  fingerprint(request.nativeFile)))
        )
          throw bookletConflict(
            "Retain only the exact observed native image output.",
          );
        const receipt = s.retainOnly
          ? { fence: request.fence }
          : await repo.refreshFence(
              s.production._id,
              await mutation(s, "refreshFence", request, request.fence),
            );
        const media = bookletMedia(s.db, s.actor, {
          documentVersion: 2,
          maxBytes: 8 * 1024 * 1024,
        });
        const assetId = fingerprint([
          s.actor.uid,
          s.production._id,
          request.callId,
          request.outputKey,
          null,
        ]);
        const prior = await s.db.collection("bookletAssets").findOne({
          _id: assetId as never,
          ownerId: s.actor.uid,
          productionId: s.production._id,
          state: "ready",
          originalAssetId: null,
        });
        // Already retained: its receipt is the answer; reading its bytes again cost a slow
        // store a whole transfer (#64, P7 real journey 1).
        if (prior)
          return {
            asset: media.view(prior as never),
            fence: receipt.fence,
          };
        const payload = z
          .object({
            items: z
              .array(
                z.object({
                  input: z.object({
                    prepared: z.object({
                      settings: z.object({
                        format: z.enum(["png", "jpeg", "webp"]),
                        canvas: z
                          .object({
                            width: z.number().int().positive(),
                            height: z.number().int().positive(),
                          })
                          .optional(),
                      }),
                    }),
                  }),
                }),
              )
              .length(1),
          })
          .parse(work.requestPayload);
        const { format, canvas } = payload.items[0].input.prepared.settings;
        let bytes: Buffer;
        if (simulated) {
          if (!canvas)
            throw bookletConflict(
              "Pause: the prepared picture size is unavailable.",
            );
          bytes = await renderPlaceholder({
            callId: work.callId,
            output: selected[0].placeholder!.output,
            ...canvas,
            format,
          });
        } else {
          const file = z
            .object({
              type: z.literal("image"),
              transfer_method: z.literal("tool_file"),
              related_id: z.string().uuid(),
              url: z.string().max(2048),
            })
            .parse(selected[0].nativeFile);
          const config = parseDifyConfig(process.env);
          if (config.mode !== "live")
            throw bookletConflict(
              "Pause: native original download configuration is unavailable.",
            );
          bytes = await downloadProviderImage(
            file,
            config.baseUrl,
            8 * 1024 * 1024,
          ).catch(async (error) => {
            if (
              !(error instanceof AppError) ||
              error.code !== "PROVIDER_IMAGE_EXPIRED"
            )
              throw error;
            // The provider no longer serves the picture and nothing was stored: the work
            // made nothing the book can use, so it is recorded as failed. That lets the
            // creator's Continue grant its one more attempt (2026-12-19: a Run ended
            // between a page picture and its storage, and the link expired).
            await s.db.collection("bookletWork").updateOne(
              {
                ownerId: s.actor.uid,
                productionId: s.production._id,
                callId: work.callId,
                status: { $in: ["succeeded", "partial"] },
              } as never,
              {
                $set: {
                  status: "failed",
                  // As a failed outcome is recorded: retryable while the allowance lasts.
                  retryable:
                    work.retryOrdinal <
                    (s.production.retryPolicy[work.category] ?? 0),
                  failureReason: lostPicture.reason,
                  updatedAt: new Date(),
                },
              },
            );
            throw bookletConflict(
              lostPicture.opening +
                " before it was stored, so it is recorded as failed. The creator's Continue allows drawing it once more.",
            );
          });
        }
        s.signal.throwIfAborted();
        const asset = await media.retainOriginal(
          s.production._id,
          {
            operationId: work.callId,
            outputKey: request.outputKey,
            mime: `image/${format}`,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
          bytes,
        );
        if (!asset.originalAssetId)
          s.retained?.set(asset.id, {
            data: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
            mime: asset.mime,
            sha256: asset.sha256,
            bytes: asset.bytes,
          });
        return { asset, fence: receipt.fence };
      },
    ),
    tool(
      "save_revision",
      "Publish an exact retained proposal/original, or a Manager-assembled manifest bound to immutable page-image sources and originals. Text/image producer evidence and creative funding/locks remain required; manifest assembly needs no provider call. For a specialist's text proposal send {artifactId, content:{callId}, fence}: the app takes the proposal, sources and evidence from the retained work.",
      async (raw, s) => {
        const shape = z
          .strictObject({
            artifactId: id,
            content: z
              .union([
                bookletContentV2Schema,
                z.strictObject({ transferId: id }),
                z.strictObject({
                  callId: id,
                  itemId: id.optional(),
                  proposalIndex: count.optional(),
                }),
              ])
              .optional(),
            revalidatedFrom: id.optional(),
            sources: z.array(bookletSourceV2Schema).optional(),
            assets: z.array(assetIdentitySchema).optional(),
            evidence: z.array(id).optional(),
            mutationKey: id.optional(),
            fence: count,
          })
          .safeParse(raw);
        if (!shape.success)
          throw bookletConflict(
            "Send {artifactId, content:{callId}, fence} for a specialist proposal: otherwise save_revision needs artifactId, content, sources, assets, evidence, mutationKey and fence. " +
              issuePaths(shape.error),
          );
        const given = shape.data;
        // A work reference lets the app take sources and evidence from the retained
        // work, so the Manager never copies them across paged reads (#64).
        const cited =
          given.content &&
          !("kind" in given.content) &&
          "callId" in given.content
            ? given.content
            : null;
        const citedWork = cited
          ? await s.db.collection<WorkV2>("bookletWork").findOne({
              ownerId: s.actor.uid,
              productionId: s.production._id,
              callId: cited.callId,
              status: { $in: ["succeeded", "partial"] },
            })
          : null;
        if (cited && !citedWork)
          throw bookletConflict(
            "Check content.callId: no retained successful work exists for it.",
          );
        if (
          !citedWork &&
          (!given.sources ||
            !given.assets ||
            !given.evidence ||
            !given.mutationKey)
        )
          throw bookletConflict(
            "Add sources, assets, evidence and mutationKey: they are required unless content is {callId} of retained specialist work.",
          );
        const request = {
          ...given,
          sources: given.sources ?? citedWork!.sources,
          assets: given.assets ?? [],
          evidence: given.evidence ?? citedWork!.evidenceIds,
          mutationKey:
            given.mutationKey ??
            fingerprint([
              "save-revision",
              given.artifactId,
              cited!.callId,
              cited!.itemId ?? null,
              cited!.proposalIndex ?? null,
            ]),
        };
        const previous = request.revalidatedFrom
          ? await bookletRepositoryV2(s.db, s.actor).getRevision(
              s.production._id,
              request.revalidatedFrom,
            )
          : null;
        const origin =
          previous?.productionId === s.production._id &&
          !request.evidence.length &&
          previous.provenance.operationId.startsWith("reuse:")
            ? await bookletRepositoryV2(s.db, s.actor).getRevision(
                s.production._id,
                previous.provenance.operationId.slice(6),
              )
            : null;
        const reuse =
          previous &&
          (previous.productionId !== s.production._id ||
            (origin &&
              origin.productionId !== s.production._id &&
              origin.contentHash === previous.contentHash &&
              fingerprint(origin.assets) === fingerprint(previous.assets)));
        let resolved = request.content;
        const transfers = bookletTransfers(s.db, s.actor, s.production._id, 2);
        // An identical retry (same Run, tool and request, as the repository's own key
        // judges it) of a call that already saved returns its saved result.
        const useKey = fingerprint([s.job._id, "appendRevision", request]);
        let transferRow:
          Awaited<ReturnType<typeof transfers.begin>>["row"] | undefined;
        if (resolved && !("kind" in resolved) && "transferId" in resolved) {
          const begun = await transfers.begin(resolved.transferId, useKey);
          if (begun.done) return begun.done.result as SavedRevision;
          transferRow = begun.row;
        }
        if (resolved === undefined) {
          if (!request.revalidatedFrom)
            throw bookletConflict(
              "Send content or a revalidatedFrom revision: one is required.",
            );
          resolved = previous!.content;
        } else if (!("kind" in resolved) && "transferId" in resolved) {
          resolved = bookletContentV2Schema.parse(
            JSON.parse(
              (
                await transfers.read(
                  resolved.transferId,
                  "revision",
                  s.signal,
                  transferRow,
                )
              ).toString("utf8"),
            ),
          );
        }
        const manifest =
          "kind" in resolved && resolved.kind === "book-manifest";
        if (reuse && !("kind" in resolved))
          throw bookletConflict(
            "Send the predecessor's exact content body: reuse requires it.",
          );
        if (reuse && request.evidence.length)
          throw bookletConflict(
            "Leave evidence empty: predecessor reuse does not claim current producer evidence.",
          );
        if (!reuse && !manifest && !request.evidence.length)
          throw bookletConflict(
            "Add retained producer evidence: it is required.",
          );
        const producers =
          manifest || reuse
            ? []
            : await s.db
                .collection<WorkV2>("bookletWork")
                .find({
                  ownerId: s.actor.uid,
                  productionId: s.production._id,
                  status: { $in: ["succeeded", "partial"] },
                  evidenceIds: { $all: request.evidence },
                })
                .limit(2)
                .toArray();
        if (!manifest && !reuse && producers.length !== 1)
          throw bookletConflict(
            "Name one retained producer (content.callId, itemId): the match is ambiguous or missing.",
          );
        let content: z.infer<typeof bookletContentV2Schema>;
        if ("kind" in resolved) content = resolved;
        else if ("callId" in resolved) {
          const reference = resolved;
          if (reference.callId !== producers[0].callId)
            throw bookletConflict(
              "Match the proposal reference to the retained producer: they differ.",
            );
          const result = z
            .object({
              items: z.array(
                z.object({
                  itemId: id,
                  status: z.string(),
                  proposals: z
                    .array(
                      z.object({
                        subjectId: z.string().optional(),
                        kind: z.string().optional(),
                        content: z.json(),
                      }),
                    )
                    .default([]),
                }),
              ),
            })
            .parse(producers[0].resultPayload);
          const items = result.items.filter(
            (item) =>
              item.status === "succeeded" &&
              (reference.itemId === undefined ||
                item.itemId === reference.itemId),
          );
          let candidates = items.flatMap((item) => item.proposals);
          if (reference.proposalIndex !== undefined) {
            if (items.length !== 1)
              throw bookletConflict(
                "Add the itemId of one succeeded item: proposalIndex needs it.",
              );
            candidates = candidates.slice(
              reference.proposalIndex,
              reference.proposalIndex + 1,
            );
          } else {
            // Without an index, the artifact's own subject and kind select the proposal.
            const subject = s.production.subjects.find((subject) =>
              subject.artifacts.some(
                (artifact) => artifact.id === request.artifactId,
              ),
            );
            const artifact = subject?.artifacts.find(
              (artifact) => artifact.id === request.artifactId,
            );
            candidates = candidates.filter(
              (proposal) =>
                proposal.subjectId === subject?.id &&
                proposal.kind === artifact?.kind,
            );
            if (!candidates.length && subject && artifact?.currentRevisionId) {
              const current = await s.db
                .collection<{ _id: string; content: unknown }>(
                  "bookletRevisions",
                )
                .findOne({
                  _id: artifact.currentRevisionId,
                  ownerId: s.actor.uid,
                  productionId: s.production._id,
                });
              const kept = keptContent(
                producers[0],
                result.items.flatMap((item) => item.proposals),
                { subjectId: subject.id, kind: artifact.kind },
                current?.content,
                s.production.subjects,
              );
              if (kept)
                candidates = [
                  {
                    subjectId: subject.id,
                    kind: artifact.kind,
                    content: kept,
                  },
                ];
            }
          }
          if (candidates.length > 1)
            throw bookletConflict(
              "Add content.itemId and content.proposalIndex: several retained proposals match this artifact.",
            );
          if (!candidates.length)
            throw bookletConflict(
              "Check artifactId, or add content.itemId and content.proposalIndex: no retained proposal of this work matches the artifact's subject and kind.",
            );
          const selected = bookletContentV2Schema.safeParse(
            candidates[0].content,
          );
          if (!selected.success)
            throw bookletConflict(
              "Choose a valid retained proposal: it is not valid " +
                String(candidates[0].kind) +
                " content and cannot be saved: " +
                issuePaths(selected.error),
            );
          content = selected.data;
        } else
          throw bookletConflict(
            "Check the content: the revision content could not be resolved.",
          );
        const m = await mutation(s, "appendRevision", request, request.fence);
        const repo = bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        });
        const receipt = await repo.appendRevision(s.production._id, {
          ...m,
          artifactId: request.artifactId,
          content,
          sources: request.sources,
          assets: request.assets,
          ...(request.revalidatedFrom
            ? { revalidatedFrom: request.revalidatedFrom }
            : {}),
          provenance: {
            runId: s.job._id,
            operationId: reuse
              ? "reuse:" + (origin?._id ?? previous!._id)
              : manifest
                ? "manifest:" +
                  fingerprint([
                    request.artifactId,
                    content,
                    request.sources,
                    request.assets,
                  ])
                : producers[0].callId,
            evidenceIds: request.evidence,
          },
        });
        const revision = await repo.getRevision(
          s.production._id,
          receipt.revisionId!,
        );
        const saved: SavedRevision = {
          revisionId: revision._id,
          ordinal: revision.ordinal,
          contentHash: revision.contentHash,
          fence: receipt.fence,
          version: receipt.version,
        };
        return transferRow
          ? transfers.finish(transferRow, useKey, saved)
          : saved;
      },
    ),
    tool(
      "reconcile_work",
      "Read an existing work item's native execution and retain matching results. Never starts a provider or infers safe replay from missing evidence.",
      async (raw, s) => {
        const request = z
          .strictObject({
            callId: id,
            executionLocator: z
              .strictObject({
                runId: id,
                nodeId: id.optional(),
                executionId: id.optional(),
              })
              .optional(),
          })
          .parse(raw);
        return reconcileBookletWorkV2(
          s.db,
          s.actor,
          s.production._id,
          request.callId,
          s.signal,
          { executionLocator: request.executionLocator },
        );
      },
    ),
    tool(
      "transfer",
      "Stage a complete bounded payload with immutable metadata and replayable chunks; this does not publish content or authorize dispatch.",
      async (raw, s) => {
        const request = z
          .discriminatedUnion("action", [
            transferSchema.extend({ action: z.literal("open") }),
            z.strictObject({
              action: z.literal("part"),
              transferId: id,
              index: count,
              data: z.string().max(10924),
            }),
          ])
          .parse(raw);
        const transfers = bookletTransfers(s.db, s.actor, s.production._id, 2);
        if (request.action === "part")
          return transfers.put(
            request.transferId,
            request.index,
            request.data,
            s.signal,
            s.secret,
          );
        const { key, kind, bytes, sha256 } = request;
        return transfers.open({ key, kind, bytes, sha256 });
      },
    ),
    tool(
      "index",
      "Register stable subject and artifact identities atomically within purchased capacity; matching existing entries are reused.",
      async (raw, s) => {
        const request = z
          .strictObject({
            // Only a page has a role; a missing one is no role (stage 2a, 2026-12-16:
            // a character indexed without it was refused).
            subjects: z.array(
              z.preprocess(
                (value) =>
                  value && typeof value === "object" && !("pageRole" in value)
                    ? { ...value, pageRole: null }
                    : value,
                subjectInputSchema,
              ),
            ),
            artifacts: z.array(
              z.strictObject({
                subjectId: id,
                artifactId: id,
                kind: artifactKindV2Schema,
              }),
            ),
            fence: count,
          })
          .parse(raw);
        const m = await mutation(s, "indexEntries", request, request.fence);
        const receipt = await bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        }).indexEntries(s.production._id, {
          ...m,
          subjects: request.subjects,
          artifacts: request.artifacts,
        });
        return {
          subjects: Object.fromEntries(
            request.subjects.map((subject) => [subject.id, subject.id]),
          ),
          artifacts: Object.fromEntries(
            request.artifacts.map((artifact) => [
              artifact.artifactId,
              artifact.artifactId,
            ]),
          ),
          fence: receipt.fence,
        };
      },
    ),
    tool(
      "read_document",
      "Read complete typed values or bounded decoded sections. Follow section and page cursors; incomplete responses are not whole documents.",
      (raw, s) => readBookletDocumentV2(s.db, s.actor, s.production._id, raw),
      false,
    ),
    tool(
      "checkpoint",
      "Save bounded Manager intent with a current fence and checkpoint CAS; no lease spans a workflow wait.",
      async (raw, s) => {
        const request = z
          .strictObject({
            expectedVersion: count,
            fence: count,
            state: z.json(),
          })
          .parse(raw);
        const m = await mutation(s, "checkpoint", request, request.fence);
        return bookletRepositoryV2(s.db, s.actor, undefined, {
          atomicMutations: true,
        }).checkpoint(s.production._id, {
          ...m,
          expectedCheckpointVersion: request.expectedVersion,
          state: request.state,
        });
      },
    ),
    {
      name: "booklet_sources_v2",
      description:
        "Verify owned immutable sources and return exact original pixels in requested order. Never return derivatives or resize originals.",
      permission: "extension:booklets:read",
      write: false,
      runContext: true,
      input,
      // Strip the internal binary carrier before JSON output. The existing MCP
      // handler projects it separately as ordered image content blocks.
      output: z.object({
        result: z.object({ references: bookletReferencesV2Schema }),
      }),
      images: (result) =>
        z
          .array(
            z.object({ data: z.instanceof(Uint8Array), mimeType: z.string() }),
          )
          .parse(result.images),
      async run(raw, context) {
        const value = input.parse(raw);
        const s = await scope(value.runContext, "booklet_sources_v2", context);
        const payload: unknown = JSON.parse(value.request);
        if (JSON.stringify(payload).includes(s.secret))
          throw bookletConflict(
            "Remove private Run context from the source request: it cannot enter it.",
          );
        const request = z
          .strictObject({
            sources: z.array(bookletSourceV2Schema),
            references: bookletReferencesV2Schema,
          })
          .parse(payload);
        const records = await s.db
          .collection<RevisionV2>("bookletRevisions")
          .find(
            {
              ownerId: s.actor.uid,
              productionId: s.production._id,
              documentVersion: 2,
              _id: { $in: request.sources.map((source) => source.revisionId) },
            },
            { projection: { _id: 1, artifactId: 1, contentHash: 1 } },
          )
          .toArray();
        for (const source of request.sources)
          if (
            !records.some(
              (row) =>
                row._id === source.revisionId &&
                row.artifactId === source.artifactId &&
                row.contentHash === source.contentHash,
            )
          )
            throw bookletConflict(
              "Cite the owned immutable revision exactly: the source identity differs.",
            );
        const media = bookletMedia(s.db, s.actor, {
          documentVersion: 2,
          maxBytes: 8 * 1024 * 1024,
        });
        const images: { data: Uint8Array; mimeType: string }[] = [];
        const references: { assetId: string; sha256: string; bytes: number }[] =
          [];
        for (const ref of request.references) {
          s.signal.throwIfAborted();
          if (
            !(await s.db.collection("bookletAssets").findOne(
              {
                _id: ref.assetId as never,
                ownerId: s.actor.uid,
                originalAssetId: null,
                state: "ready",
                sha256: ref.sha256,
                bytes: ref.bytes,
              },
              { projection: { _id: 1 } },
            ))
          )
            throw bookletConflict(
              "Cite the exact retained original identity: the source does not match it.",
            );
          const original = await media.read(s.production._id, ref.assetId);
          if (
            original.asset.originalAssetId ||
            original.asset.sha256 !== ref.sha256 ||
            original.asset.bytes !== ref.bytes
          )
            throw bookletConflict(
              "Cite the exact retained original identity: the source does not match it.",
            );
          references.push({
            assetId: ref.assetId,
            sha256: ref.sha256,
            bytes: ref.bytes,
          });
          images.push({ data: original.bytes, mimeType: original.asset.mime });
        }
        s.signal.throwIfAborted();
        if (JSON.stringify(references).includes(s.secret))
          throw bookletConflict(
            "Pause: private Run context cannot be returned.",
          );
        return { result: { references }, images };
      },
    },
    bookletExchangeToolV2({
      getDb,
      effects,
      readScope,
      workFact,
      input: input.extend({
        // Package 0.4.0: the decide node's actions_json and reason, and its execution_ready variable.
        decision: z
          .string()
          .max(256 * 1024)
          .optional(),
        reason: z.string().max(4000).optional(),
        executionReady: z.string().max(16).optional(),
      }),
    }),
    tool(
      "begin_work",
      "Register child intent or atomically authorize configured text/image work or unpaid preparation, checking ownership, funding, locks and usage.",
      async (raw, s) => {
        const request = z
          .discriminatedUnion("action", [
            z.strictObject({
              action: z.literal("register"),
              childRequest: z.json(),
              // Optional: the app completes cited sources and derives the hash itself.
              requestHash: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              // Optional for a review only: its targets are the IDs in items[].input.targetIds.
              targets: z.array(id).min(1).optional(),
              retryOf: id.nullable().optional(),
              correction: workRegistrationV2Schema.shape.correction,
              fence: count,
            }),
            z.strictObject({
              action: z.literal("dispatch"),
              callId: id,
              requestHash: z.string().regex(/^[a-f0-9]{64}$/),
              fence: count,
              // Only a Manager that skips the provider for a simulated step sends this.
              aiModeProtocol: z.literal(1).optional(),
            }),
            z.strictObject({
              // Read-only: return registered work's stored, app-completed request, so a
              // Manager that lost it between Runs dispatches it without copying sources.
              action: z.literal("recall"),
              callId: id,
              fence: count,
            }),
          ])
          .parse(raw);
        if (request.action === "recall") {
          const repo = bookletRepositoryV2(s.db, s.actor);
          const work = await repo.getWork(s.production._id, request.callId);
          if (work.status !== "registered" || work.requestPayload === undefined)
            throw bookletConflict(
              "Choose registered, undispatched work: only that can be recalled.",
            );
          return {
            callId: work.callId,
            requestHash: work.requestHash,
            status: "registered",
            fence: request.fence,
            childRequest: work.requestPayload,
          };
        }
        if (request.action === "dispatch") {
          await readBookletSuiteV2(s.db, s.production, s.job);
          const repo = bookletRepositoryV2(s.db, s.actor, undefined, {
            atomicMutations: true,
          });
          const work = await repo.getWork(s.production._id, request.callId);
          const payload = z
            .object({ references: bookletReferencesV2Schema })
            .safeParse(work.requestPayload);
          const prepare =
            work.service === "image-executor" &&
            work.operation === "prepare" &&
            work.category === "nonPaid";
          const generate =
            work.service === "image-executor" &&
            work.operation === "generate" &&
            work.category === "paidImage";
          if (
            (!prepare && !generate && work.category !== "paidLlm") ||
            work.service === "manager" ||
            (work.service === "image-executor" && !prepare && !generate) ||
            (work.service === "quality-reviewer" &&
              ![
                "text",
                "specification",
                "image_request",
                "image",
                "whole_book",
                "correction",
              ].includes(work.operation)) ||
            !payload.success
          )
            throw bookletConflict(
              "Dispatch only registered specialist work with bounded original references: this work is not eligible.",
            );
          const m = await mutation(s, "dispatchWork", request, request.fence);
          const receipt = await repo.dispatchWork(s.production._id, {
            ...m,
            callId: request.callId,
            requestHash: request.requestHash,
            ...(request.aiModeProtocol
              ? { aiModeProtocol: request.aiModeProtocol }
              : {}),
          });
          // Read what dispatch saved, so a repeat after a switch answers the same.
          const origin = await readCallOrigin(s.db, work);
          if (origin?.simulated || origin?.reason === "app-prepare") {
            const saved = await repo.getWork(s.production._id, request.callId);
            if (!(await hasTrustedResult(s.db, saved)))
              throw bookletConflict(
                "Pause: the simulated result is unavailable.",
              );
            return {
              callId: request.callId,
              requestHash: request.requestHash,
              status: saved.status,
              // The app's own picture preparation is not a simulation (#64).
              ...(origin.simulated ? { simulated: true } : { appResult: true }),
              result: saved.resultPayload,
              fence: receipt.fence,
            };
          }
          return {
            callId: request.callId,
            requestHash: request.requestHash,
            status: "dispatching",
            fence: receipt.fence,
          };
        }
        const {
          fence,
          childRequest,
          requestHash,
          targets,
          retryOf,
          correction,
        } = request;
        const registration = {
          childRequest,
          requestHash,
          targets,
          retryOf,
          correction,
        };
        // D15: only an exchange asks for two image checks, so each discard is one it counted.
        if (!exchangeSession(s.db) && asksTwoChecks(childRequest))
          throw bookletConflict(twoChecksRefusal);
        const m = await mutation(s, "registerWork", request, fence);
        const receipt = await registerBookletWorkV2(
          s.db,
          s.actor,
          s.production._id,
          s.job._id,
          m,
          registration,
        );
        return {
          callId: receipt.childRequest.callId,
          requestHash: receipt.requestHash,
          status: "registered",
          fence: receipt.fence,
          // The Manager dispatches exactly this completed request.
          childRequest: receipt.childRequest,
        };
      },
    ),
  ];
}

/** How a brief context waits for a dispatched call's result: poll the row, read the
 * provider once after `readbackAfterMs`, and stop at `ms`. Keep `ms` well inside the
 * MCP tool time limit (10 seconds by default). */
export const briefResultWait = {
  ms: 7000,
  pollMs: 200,
  readbackAfterMs: 1000,
  secondReadbackAfterMs: 3500,
  readbackTimeoutMs: 20000,
  readback: reconcileBookletWorkV2 as (
    ...args: Parameters<typeof reconcileBookletWorkV2>
  ) => Promise<unknown>,
};

export const bookletMcpToolsV2 = createBookletMcpToolsV2();

/**
 * The newest passing, complete review of `revision` under the given bindings among
 * `rows`, by the acceptance search's own conditions and order (#64).
 */
export function newestPassing(
  rows: AssessmentV2[],
  want: {
    ownerId: string;
    productionId: string;
    policyBinding: string;
    reviewerBinding: string;
    revision: { _id: string; artifactId: string; contentHash: string };
    targetIds: string[];
  },
): AssessmentV2 | undefined {
  const { revision } = want;
  return rows
    .filter(
      (row) =>
        row.ownerId === want.ownerId &&
        row.productionId === want.productionId &&
        row.complete === true &&
        row.policyBinding === want.policyBinding &&
        row.reviewerBinding === want.reviewerBinding &&
        row.assessment.disposition === "pass" &&
        row.assessment.targetHash === revision.contentHash &&
        row.assessment.coverage.targetIds.some((id) =>
          want.targetIds.includes(id),
        ) &&
        row.assessment.sources.some(
          (source) =>
            source.artifactId === revision.artifactId &&
            source.revisionId === revision._id &&
            source.contentHash === revision.contentHash,
        ),
    )
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a._id < b._id ? 1 : a._id > b._id ? -1 : 0),
    )[0];
}
