import assert from "node:assert/strict";
import { test } from "node:test";
import { BSON, MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  bookletRepository,
  createBookletIndexes,
} from "../../src/lib/server/booklets/repository";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { enqueueBookletRun } from "../../src/lib/server/booklets/runs";
import {
  bookletDomain,
  bookletDomainV2,
} from "../../src/project/booklets/domain";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import { createConsumptionIndexes } from "../../src/lib/server/commerce/orders";
import { bookletLifecycleV2 } from "../../src/lib/server/booklets/lifecycle-v2";
import { bookletContext } from "../../src/lib/server/booklets/context";
import { exchangeCallDb } from "../../src/lib/server/booklets/session-db";
import { registerBookletWorkV2 } from "../../src/lib/server/booklets/work-v2";
import { bookletWorkUsageV2 } from "../../src/lib/server/booklets/usage-v2";
import {
  observeBookletNodeV2,
  workEvidenceOperation,
} from "../../src/lib/server/booklets/observations-v2";
import { checkBookletSteps } from "../../src/lib/server/booklets/step-limits";
import type { AiJob } from "../../src/lib/server/ai/jobs";
import type {
  ProviderExecution,
  ProviderNodeObservation,
} from "../../src/lib/server/ai/types";
import { readBookletDocumentV2 } from "../../src/lib/server/booklets/read-v2";
import {
  reconcileBookletWorkV2,
  reconcileOneBookletWorkV2,
} from "../../src/lib/server/booklets/reconcile-v2";
import { bookletContentV2Schema } from "../../src/project/booklets/contracts-v2";
import { orchestratorSchema } from "../../src/lib/contracts/runs";
import {
  bookletRepositoryV2,
  createBookletV2Indexes,
} from "../../src/lib/server/booklets/repository-v2";
import {
  productionV2Schema,
  revisionV2Schema,
  storedProductionSchema,
  workV2Schema,
  assessmentDocumentV2Schema,
  acceptanceDocumentV2Schema,
  humanRequestV2Schema,
} from "../../src/lib/server/booklets/documents-v2";
import type {
  AppendInput,
  Mutation,
  SubjectInput,
  ArtifactKind,
} from "../../src/lib/server/booklets/documents";

const language = { tag: "en", direction: "ltr" as const };
const canvas = { width: 1024, height: 1024, mime: "image/png" as const };
const fields = {
  executionProfileId: "fixture",
  executionProfileRevision: 1,
  storyPages: 1,
  includeCover: false,
  maxCharacters: 1,
  maxLocations: 1,
  maxPanelsPerPage: 2,
  styleSamples: 1,
  canvas,
  languages: [language],
  repairLimitPerOutput: 1,
  execution: {
    maxTextCalls: 20,
    maxImageCalls: 10,
    maxWorkflowSteps: 60,
    maxElapsedSeconds: 600,
    spendingCeiling: { amountMinor: 100, currency: "USD" },
  },
};
const capacity = {
  id: "fixture",
  revision: 1,
  maxStoryPages: 10,
  coverSupported: true,
  maxCharacters: 5,
  maxLocations: 5,
  maxPanelsPerPage: 4,
  maxStyleSamples: 2,
  canvases: [canvas],
  languages: [language],
};
const brief = {
  idea: "Mira finds a lantern.",
  audience: "Children",
  language,
  characters: ["Mira"],
  locations: [],
  visualPreferences: "Watercolor",
};
const actor = { uid: "owner", authTime: 1 };
const content = {
  kind: "manuscript" as const,
  units: [
    {
      id: "unit-1",
      prose: "Mira finds a lantern.",
      characterIds: [],
      locationIds: [],
    },
  ],
};
const hash = "a".repeat(64);

test("booklet repositories preserve embedded identities and transactional boundaries", async (t) => {
  const mongo = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1, ip: "127.0.0.1", storageEngine: "wiredTiger" },
  });
  const client = new MongoClient(mongo.getUri());
  let serial = 0;
  async function fixture() {
    const db = client.db("booklet_" + ++serial);
    // These cases cover real dispatch; booklet-ai-modes.test.ts covers the rest.
    await db.collection("bookletSettings").insertOne({
      _id: "ai-modes" as never,
      text: "real",
      image: "real",
      updatedAt: new Date(),
    });
    await createBookletIndexes(db);
    let time = new Date("2026-11-07T09:00:00Z");
    const now = () => time;
    const repo = bookletRepository(db, actor, { now });
    const order = {
      _id: "order",
      value: {
        schemaVersion: 1,
        id: "order",
        ownerId: actor.uid,
        targetId: "production",
        idempotencyKey: "checkout",
        inputHash: hash,
        terms: {
          identity: { id: "fixture-package", revision: 1, schemaVersion: 1 },
          productType: "booklet",
          productSchemaVersion: 1,
          credits: 50,
          allowances: ["story", "style", "reference", "page"].map(
            (category) => ({
              category,
              unit: "subject",
              included: 1,
              extraCredits: 5,
            }),
          ),
          entitlementDays: null,
        },
        state: "queued",
        chargedCredits: 0,
        refundedCredits: 0,
        chargeLedgerId: null,
        startedAt: null,
        expiresAt: null,
        createdAt: time.toISOString(),
      },
      fields,
      locks: [],
      activeWorkflow: null,
    };
    await db.collection<typeof order>("consumptionOrders").insertOne(order);
    await repo.createBook({ id: "book", title: "The lantern", key: "create" });
    const creation = {
      id: "production",
      bookletId: "book",
      orderId: "order",
      brief,
      capacity,
      key: "production-create",
    };
    await repo.createProduction(creation);
    let version = 1;
    let fence = 0;
    let key = 0;
    const mutation = (): Mutation => ({
      key: "mutation-" + ++key,
      expectedVersion: version,
      holderId: "worker",
      fence,
    });
    async function lease() {
      const result = await repo.acquireLease("production", {
        key: "lease-" + ++key,
        expectedVersion: version,
        holderId: "worker",
        durationMs: 10000,
      });
      version = result.version;
      fence = result.fence!;
      return result;
    }
    async function subject(s: SubjectInput) {
      const result = await repo.addSubject("production", {
        ...mutation(),
        subject: s,
      });
      version = result.version;
    }
    async function artifact(
      subjectId: string,
      artifactId: string,
      kind: ArtifactKind,
    ) {
      const result = await repo.addArtifact("production", {
        ...mutation(),
        subjectId,
        artifactId,
        kind,
      });
      version = result.version;
    }
    function append(override: Partial<AppendInput> = {}): AppendInput {
      return {
        ...mutation(),
        artifactId: "story",
        content,
        sources: [],
        assets: [],
        provenance: { operationId: "operation", runId: "run", evidenceIds: [] },
        ...override,
      };
    }
    async function ready() {
      await lease();
      await subject({
        id: "book-subject",
        kind: "book",
        label: "Book",
        pageRole: null,
      });
      await artifact("book-subject", "story", "manuscript");
    }
    return {
      db,
      repo,
      order,
      creation,
      now,
      mutation,
      lease,
      subject,
      artifact,
      append,
      ready,
      setVersion: (v: number) => {
        version = v;
      },
      advance: (ms: number) => {
        time = new Date(time.getTime() + ms);
      },
    };
  }
  async function managerFixture(retryPolicy = {}) {
    const f = await fixture();
    await createBookletV2Indexes(f.db);
    const v2 = bookletRepositoryV2(f.db, actor, f.now);
    const order = structuredClone(f.order);
    order._id = "order-v2";
    order.value.id = "order-v2";
    order.value.targetId = "production-v2";
    await f.db.collection<typeof order>("consumptionOrders").insertOne(order);
    await v2.createProduction(
      {
        ...f.creation,
        id: "production-v2",
        orderId: "order-v2",
        key: "create-v2",
      },
      retryPolicy,
    );
    const lease = await v2.acquireLease("production-v2", {
      key: "lease",
      holderId: "worker",
      expectedVersion: 1,
      durationMs: 300000,
    });
    let version = lease.version;
    let ordinal = 0;
    async function write<T extends { version: number }>(
      effect: (mutation: Mutation) => Promise<T>,
    ) {
      const result = await effect({
        key: "write-" + ++ordinal,
        expectedVersion: version,
        holderId: "worker",
        fence: lease.fence!,
      });
      version = result.version;
      return result;
    }
    await write((m) =>
      v2.addSubject("production-v2", {
        ...m,
        subject: {
          id: "book-subject",
          kind: "book",
          label: "Book",
          pageRole: null,
        },
      }),
    );
    await write((m) =>
      v2.addArtifact("production-v2", {
        ...m,
        subjectId: "book-subject",
        artifactId: "story-v2",
        kind: "manuscript",
      }),
    );
    const saved = await write((m) =>
      v2.appendRevision("production-v2", {
        ...m,
        artifactId: "story-v2",
        content: { kind: "manuscript", units: [] },
        sources: [],
        assets: [],
        provenance: { runId: "run", operationId: "op", evidenceIds: [] },
      }),
    );
    const revision = await v2.getRevision("production-v2", saved.revisionId!);
    return {
      ...f,
      v2,
      write,
      revision,
      source: {
        artifactId: revision.artifactId,
        revisionId: revision._id,
        contentHash: revision.contentHash,
      },
    };
  }
  /** The first picture locks the story, so it needs the story's saved work accepted
   * (#251); the fixture's revisions are recorded as accepted (fixture state only). */
  async function acceptSaved(db: Parameters<typeof bookletRepositoryV2>[0]) {
    const p = (await db
      .collection("bookletProductions")
      .findOne({ _id: "production-v2" as never }))!;
    for (const s of p.subjects)
      for (const a of s.artifacts) a.acceptedRevisionId = a.currentRevisionId;
    await db
      .collection("bookletProductions")
      .updateOne(
        { _id: "production-v2" as never },
        { $set: { subjects: p.subjects } },
      );
  }
  try {
    await t.test(
      "Reviewer registration retains both immutable correction revisions without duplicate sources",
      async () => {
        const f = await managerFixture();
        const after = {
          kind: "manuscript" as const,
          units: [{ id: "corrected", texts: [] }],
        };
        const saved = await f.write((m) =>
          f.v2.appendRevision("production-v2", {
            ...m,
            artifactId: "story-v2",
            content: after,
            sources: [f.source],
            assets: [],
            provenance: {
              runId: "draft",
              operationId: "correction-fixture",
              evidenceIds: [],
            },
          }),
        );
        const revision = await f.v2.getRevision(
          "production-v2",
          saved.revisionId!,
        );
        await createCreditIndexes(f.db);
        await createConsumptionIndexes(f.db);
        await grantCredits(f.db, actor.uid, "review-funding", {
          amount: 500,
          source: "purchase",
          reference: "fixture",
        });
        const paid = await bookletLifecycleV2(f.db, actor).start(
          "production-v2",
        );
        const jobId = "review-manager";
        await f.db.collection("aiJobs").insertOne({
          _id: jobId as never,
          uid: actor.uid,
          authTime: actor.authTime,
          status: "running",
          cancelRequested: false,
          runId: crypto.randomUUID(),
          consumption: { orderId: "order-v2", workflowId: paid.workflowId },
          run: {
            target: {
              adapter: "booklet",
              version: "2",
              kind: "booklet-production",
              id: "production-v2",
            },
          },
        });
        await f.db
          .collection("consumptionWorkflows")
          .updateOne({ _id: paid.workflowId as never }, { $set: { jobId } });
        const repo = bookletRepositoryV2(f.db, actor, undefined, {
          atomicMutations: true,
        });
        const p = await repo.getProduction("production-v2");
        const mutation = {
          key: "review-registration",
          holderId: jobId,
          expectedVersion: p.version,
          fence: p.fenceCounter,
        };
        const originalFinding = {
          id: "original-finding",
          criterion: "exact-text",
          classification: "confirmed" as const,
          targetId: "story-v2",
          expected: "Correct text",
          observed: "Text defect",
        };
        const reviewSources = [
          f.source,
          {
            artifactId: revision.artifactId,
            revisionId: revision._id,
            contentHash: revision.contentHash,
          },
        ];
        for (const baseline of [f.revision, revision])
          await f.db.collection("bookletAssessments").insertOne(
            assessmentDocumentV2Schema.parse({
              _id: fingerprint(["original-review", baseline._id]),
              documentVersion: 2,
              ownerId: actor.uid,
              productionId: p._id,
              createdAt: new Date(),
              callId: "original-review-" + baseline._id,
              policyBinding: "policy",
              reviewerBinding: "reviewer",
              complete: true,
              evidenceIds: ["trusted-fixture"],
              assessment: {
                mode: "text",
                targetHash: baseline.contentHash,
                requestHash: null,
                sources: reviewSources,
                coverage: { targetIds: ["story-v2"], referencePositions: [] },
                disposition: "repair",
                findings: [originalFinding],
                limitations: [],
              },
            }) as never,
          );
        const request = {
          contractVersion: 2,
          invocationId: "review-invocation",
          callId: "review-correction",
          service: "quality-reviewer",
          operation: "correction",
          intent: "create",
          items: [
            {
              itemId: "review-item",
              input: {
                targetIds: ["story-v2"],
                targetHash: revision.contentHash,
                before: f.revision.content,
                after,
                findings: [originalFinding],
              },
            },
          ],
          sources: [
            { ...f.source, content: f.revision.content },
            {
              artifactId: revision.artifactId,
              revisionId: revision._id,
              contentHash: revision.contentHash,
              content: after,
            },
          ],
          references: [],
          constraints: {},
        };
        const invoke = (childRequest: typeof request) =>
          registerBookletWorkV2(f.db, actor, p._id, jobId, mutation, {
            childRequest,
            targets: ["story-v2"],
            requestHash: fingerprint(childRequest),
          });
        const duplicated = structuredClone(request);
        duplicated.sources.push(duplicated.sources[0]);
        await assert.rejects(
          invoke(duplicated),
          /Remove the duplicate review source/,
        );
        const changed = structuredClone(request);
        changed.sources[1].content = f.revision.content as typeof after;
        await assert.rejects(
          invoke(changed),
          /its content differs from its stored revision/,
        );
        const wrongTarget = structuredClone(request);
        wrongTarget.items[0].input.targetHash = "0".repeat(64);
        await assert.rejects(invoke(wrongTarget), /Review hash/);
        const forgedFinding = structuredClone(request);
        forgedFinding.items[0].input.findings[0].observed = "Invented defect";
        await assert.rejects(
          invoke(forgedFinding),
          /original confirmed finding/,
        );
        const copy = {
          ...revision,
          _id: crypto.randomUUID(),
          ordinal: revision.ordinal + 1,
        };
        await f.db.collection("bookletRevisions").insertOne(copy as never);
        const stale = {
          ...request,
          items: [
            {
              ...request.items[0],
              input: {
                ...request.items[0].input,
                targetHash: f.revision.contentHash,
                before: after,
                after: f.revision.content as typeof after,
              },
            },
          ],
          sources: [
            request.sources[0],
            { ...request.sources[1], revisionId: copy._id },
          ],
        };
        await assert.rejects(invoke(stale), /exact selected baseline/);
        const corrective = (baseline: typeof revision) => ({
          contractVersion: 2,
          invocationId: "correct-creative",
          callId: "correct-creative",
          service: "manuscript",
          operation: "write",
          intent: "revise",
          items: [
            {
              itemId: "correct-item",
              targetId: "book-subject",
              input: {},
              baseline: baseline.content,
              feedback: originalFinding,
            },
          ],
          sources: [
            {
              artifactId: baseline.artifactId,
              revisionId: baseline._id,
              contentHash: baseline.contentHash,
              content: baseline.content,
            },
          ],
          references: [],
          constraints: {},
        });
        const correction = {
          rootId: fingerprint([
            p._id,
            "manuscript",
            "write",
            ["story-v2"],
            p.revisionChargeId ?? "platform",
          ]),
          family: "llm",
          findingIds: [originalFinding.id],
        };
        const registerCorrection = (
          baseline: typeof revision,
          findingIds = correction.findingIds,
        ) => {
          const child = corrective(baseline);
          return registerBookletWorkV2(
            f.db,
            actor,
            p._id,
            jobId,
            { ...mutation, key: "corrective-registration" },
            {
              childRequest: child,
              targets: ["story-v2"],
              requestHash: fingerprint(child),
              correction: { ...correction, findingIds },
            },
          );
        };
        await assert.rejects(
          registerCorrection(copy),
          /exact selected baseline/,
        );
        await assert.rejects(
          registerCorrection(f.revision, ["invented"]),
          /exact selected baseline/,
        );
        // The Manager cites sources without content or hash; the app completes both from storage.
        const full = corrective(f.revision);
        const citedSource = Object.fromEntries(
          Object.entries(full.sources[0]).filter(([key]) => key !== "content"),
        );
        const registerCited = (sources: unknown[]) =>
          registerBookletWorkV2(
            f.db,
            actor,
            p._id,
            jobId,
            { ...mutation, key: "corrective-registration" },
            {
              childRequest: { ...full, sources },
              targets: ["story-v2"],
              correction,
            },
          );
        await assert.rejects(
          registerCited([{ ...citedSource, contentHash: "0".repeat(64) }]),
          /does not match its stored revision/,
        );
        await assert.rejects(
          registerCited([{ ...citedSource, artifactId: "other-artifact" }]),
          /does not match its stored revision/,
        );
        await assert.rejects(
          registerBookletWorkV2(
            f.db,
            actor,
            p._id,
            jobId,
            { ...mutation, key: "missing-revise-fields" },
            {
              childRequest: {
                ...full,
                items: [
                  {
                    itemId: "item-1",
                    input: { instruction: "Revise without fields." },
                  },
                ],
                sources: [citedSource],
              },
              targets: ["story-v2"],
              correction,
            },
          ),
          /selected target, baseline and feedback: missing target, baseline, feedback\./,
        );
        await assert.rejects(
          registerBookletWorkV2(
            f.db,
            actor,
            p._id,
            jobId,
            { ...mutation, key: "corrective-registration" },
            {
              childRequest: { ...full, sources: [citedSource] },
              targets: ["story-v2"],
              correction,
              requestHash: "0".repeat(64),
            },
          ),
          /it differs from the actual payload/,
        );
        const corrected = await registerCited([citedSource]);
        assert.equal(corrected.requestHash, fingerprint(full));
        assert.deepEqual(
          corrected.childRequest.sources[0].content,
          f.revision.content,
        );
        assert.equal(
          (await repo.getWork(p._id, "correct-creative")).requestHash,
          fingerprint(full),
        );
        assert.equal(
          (await repo.getWork(p._id, "correct-creative")).correction
            ?.findingIds[0],
          originalFinding.id,
        );
        mutation.expectedVersion = corrected.version;
        mutation.fence = corrected.fence!;
        // A batch may review different immutable versions of the same artifact.
        request.items.push({
          itemId: "review-earlier",
          input: {
            ...request.items[0].input,
            targetHash: f.revision.contentHash,
            before: after,
            after: f.revision.content as typeof after,
          },
        });
        request.items.push({
          ...structuredClone(request.items[1]),
          itemId: "review-earlier-again",
        });
        const registered = await invoke(request);
        const work = await repo.getWork(p._id, request.callId);
        assert.equal(work.service, "quality-reviewer");
        assert.equal(work.category, "paidLlm");
        assert.deepEqual(
          work.sources.map((source) => source.revisionId),
          [f.revision._id, revision._id],
        );
        assert.deepEqual(work.requestPayload, request);
        assert.equal(work.status, "registered");
        const assessment = {
          mode: "correction" as const,
          targetHash: f.revision.contentHash,
          requestHash: null,
          sources: work.sources,
          coverage: { targetIds: ["story-v2"], referencePositions: [] },
          disposition: "pass" as const,
          findings: [],
          limitations: [],
        };
        const alternate = {
          ...assessment,
          disposition: "inconclusive" as const,
        };
        await f.db
          .collection("bookletWork")
          .updateOne(
            { _id: work._id as never },
            { $set: { status: "dispatching" } },
          );
        const parent = await f.db
          .collection("aiJobs")
          .findOne({ _id: jobId as never });
        const workflowId = crypto.randomUUID();
        const job = {
          ...parent,
          execution: { workflowId, status: "running" },
          run: {
            ...parent!.run,
            orchestrator: { id: "booklet-manager", workflowId },
          },
        } as unknown as AiJob;
        const nativeResult = {
          contractVersion: 2,
          invocationId: request.invocationId,
          callId: request.callId,
          service: request.service,
          operation: request.operation,
          status: "partial",
          items: [
            { itemId: "review-item", status: "failed", proposals: [] },
            {
              itemId: "review-earlier",
              status: "succeeded",
              proposals: [{ content: assessment }],
            },
            {
              itemId: "review-earlier-again",
              status: "succeeded",
              proposals: [{ content: alternate }],
            },
          ],
        };
        const session = client.startSession();
        try {
          await session.withTransaction(async () => {
            await observeBookletNodeV2(
              f.db,
              job,
              {
                runId: job.runId!,
                id: "native-review",
                nodeId: "child-quality-reviewer",
                nodeType: "tool",
                status: "succeeded",
                retryIndex: null,
                iterationId: null,
                loopId: null,
                outputs: { json: [{ result: JSON.stringify(nativeResult) }] },
                outputsTruncated: false,
                error: null,
                executionMetadata: null,
              },
              session,
            );
          });
        } finally {
          await session.endSession();
        }
        const observed = await repo.getWork(p._id, work.callId);
        assert.deepEqual(observed.resultPayload, nativeResult);
        assert.equal(observed.status, "partial");
        const assessmentInput = {
          key: "batch-second-assessment",
          holderId: jobId,
          fence: registered.fence!,
          expectedVersion: registered.version,
          callId: work.callId,
          policyBinding: "policy-fixture",
          reviewerBinding: "reviewer-fixture",
          evidenceIds: observed.evidenceIds,
          assessment,
        };
        await assert.rejects(
          repo.recordAssessment(p._id, {
            ...assessmentInput,
            assessment: { ...assessment, disposition: "blocked" },
          }),
          /observed review work|retained native proposal/,
        );
        const recorded = await repo.recordAssessment(p._id, assessmentInput);
        assert.ok(recorded.assessmentId);
        const repeated = await repo.recordAssessment(p._id, {
          ...assessmentInput,
          key: "batch-repeated-scope",
          expectedVersion: recorded.version,
          fence: recorded.fence!,
          assessment: alternate,
        });
        assert.ok(repeated.assessmentId);
        assert.notEqual(repeated.assessmentId, recorded.assessmentId);
      },
    );
    await t.test(
      "creative work derives retry identity from the actual request and bound paid Run",
      async (t) => {
        const f = await managerFixture();
        await f.write((m) =>
          f.v2.indexEntries("production-v2", {
            ...m,
            subjects: [
              {
                id: "character-v2",
                kind: "character",
                label: "Mira",
                pageRole: null,
              },
              {
                id: "location-v2",
                kind: "location",
                label: "Garden",
                pageRole: null,
              },
              {
                id: "sample-v2",
                kind: "style-sample",
                label: "Style",
                pageRole: null,
              },
              { id: "page-v2", kind: "page", label: "Page", pageRole: "story" },
            ],
            artifacts: [
              ...(
                [
                  "concept",
                  "outline",
                  "roster",
                  "style",
                  "book-layout",
                ] as const
              ).map((kind) => ({
                subjectId: "book-subject",
                artifactId: "book-" + kind,
                kind,
              })),
              ...(["character", "location"] as const).flatMap((kind) => [
                {
                  subjectId: kind + "-v2",
                  artifactId: kind + "-description",
                  kind: "description" as const,
                },
                {
                  subjectId: kind + "-v2",
                  artifactId: kind + "-spec",
                  kind: "image-spec" as const,
                },
              ]),
              {
                subjectId: "sample-v2",
                artifactId: "sample-spec",
                kind: "image-spec",
              },
              {
                subjectId: "page-v2",
                artifactId: "page-spec",
                kind: "page-spec",
              },
            ],
          }),
        );
        // A refused index names the stored identity, so the Manager can correct it (#64, run b05be7a0).
        await assert.rejects(
          f.write((m) =>
            f.v2.indexEntries("production-v2", {
              ...m,
              subjects: [
                {
                  id: "character-v2",
                  kind: "character",
                  label: "Mira the brave",
                  pageRole: null,
                },
              ],
              artifacts: [],
            }),
          ),
          /Leave it out or repeat it exactly: subject "character-v2" is already indexed as kind character, label "Mira", pageRole null\./,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.indexEntries("production-v2", {
              ...m,
              subjects: [],
              artifacts: [
                {
                  subjectId: "location-v2",
                  artifactId: "character-description",
                  kind: "description",
                },
              ],
            }),
          ),
          /Leave it out or repeat it exactly: artifact "character-description" is already indexed under subject "character-v2" as kind description/,
        );
        await createCreditIndexes(f.db);
        await createConsumptionIndexes(f.db);
        await grantCredits(f.db, actor.uid, "work-funding", {
          amount: 500,
          source: "purchase",
          reference: "fixture",
        });
        const paid = await bookletLifecycleV2(f.db, actor).start(
          "production-v2",
        );
        const jobId = "manager-run";
        await f.db.collection("aiJobs").insertOne({
          _id: jobId as never,
          uid: actor.uid,
          authTime: actor.authTime,
          status: "running",
          cancelRequested: false,
          runId: crypto.randomUUID(),
          consumption: { orderId: "order-v2", workflowId: paid.workflowId },
          run: {
            target: {
              adapter: "booklet",
              version: "2",
              kind: "booklet-production",
              id: "production-v2",
            },
          },
        });
        await f.db
          .collection("consumptionWorkflows")
          .updateOne({ _id: paid.workflowId as never }, { $set: { jobId } });
        let clockAdvance = 0;
        const repo = bookletRepositoryV2(
          f.db,
          actor,
          () => new Date(Date.now() + clockAdvance),
          { atomicMutations: true },
        );
        let p = await repo.getProduction("production-v2");
        let version = p.version;
        let fence = p.fenceCounter;
        let ordinal = 0;
        const m = () => ({
          key: "registration-" + ++ordinal,
          holderId: jobId,
          fence,
          expectedVersion: version,
        });
        const request = {
          contractVersion: 2,
          invocationId: "invocation-1",
          callId: "call-1",
          service: "manuscript",
          operation: "write",
          intent: "create",
          items: [
            {
              itemId: "item-1",
              targetId: "book-subject",
              input: {
                instruction:
                  "Keep exact text.\n\u0645\u0631\u062d\u0628\u0627 \ud83d\ude00 e\u0301 Bearer creative-dialogue",
              },
            },
          ],
          sources: [{ ...f.source, content: f.revision.content }],
          references: [
            {
              assetId: "original-1",
              sha256: "a".repeat(64),
              bytes: 100,
              nativeFileId: "handle-1",
              url: "https://files.invalid/old",
            },
          ],
          constraints: { language: "ar" },
        };
        const payload = (
          childRequest: typeof request,
          retryOf: string | null = null,
        ) => ({
          childRequest,
          targets: ["story-v2"],
          retryOf,
          requestHash: fingerprint({
            ...childRequest,
            references: childRequest.references.map(
              ({ assetId, sha256, bytes }) => ({ assetId, sha256, bytes }),
            ),
          }),
        });
        const firstMutation = m();
        const invoke = (mutation: Mutation, value: unknown) =>
          registerBookletWorkV2(f.db, actor, p._id, jobId, mutation, value);
        await assert.rejects(
          invoke(firstMutation, { ...payload(request), category: "nonPaid" }),
        );
        await assert.rejects(
          invoke(firstMutation, {
            ...payload(request),
            requestHash: "0".repeat(64),
          }),
          /actual payload/,
        );
        const changed = structuredClone(request);
        changed.sources[0].content = {
          kind: "manuscript",
          units: [{ id: "altered", texts: [] }],
        };
        await assert.rejects(
          invoke(firstMutation, payload(changed)),
          /its content differs/,
        );
        await assert.rejects(
          invoke(firstMutation, {
            ...payload(request),
            childRequest: {
              ...request,
              constraints: { authorization: "private" },
            },
          }),
          /private bindings/,
        );
        // Registration checks owned retained metadata; the MCP suite separately
        // verifies complete original bytes and native image delivery.
        await f.db.collection("bookletAssets").insertOne({
          _id: "original-1" as never,
          ownerId: actor.uid,
          productionId: p._id,
          originalAssetId: null,
          state: "ready",
          sha256: "a".repeat(64),
          bytes: 100,
        });
        // An unindexed target says to index it (staging Run 6b); an indexed artifact of
        // the wrong kind keeps the responsibility reason.
        for (const [target, reason] of [
          ["book-subject", /not in the production index/],
          ["book-concept", /responsibility for the selected operation/],
          ["missing-target", /not in the production index/],
        ] as const) {
          const invalid = structuredClone(request);
          invalid.items[0].targetId = target;
          await assert.rejects(
            invoke(firstMutation, { ...payload(invalid), targets: [target] }),
            reason,
          );
        }
        const wrongSubject = {
          ...request,
          service: "art-director",
          operation: "character_spec",
          items: [{ ...request.items[0], targetId: "location-v2" }],
        };
        await assert.rejects(
          invoke(firstMutation, {
            ...payload(wrongSubject),
            targets: ["location-spec"],
          }),
          /responsibility for the selected operation/,
        );
        const inheritedOperation = { ...request, operation: "constructor" };
        await assert.rejects(
          invoke(firstMutation, payload(inheritedOperation)),
          /Use a supported operation: "constructor" is not available for "[a-z-]+"\. Choices: \w/,
        );
        // Stage 2a (2026-12-16): artifact IDs in prepare input were refused without a path.
        const idsAsContent = {
          ...request,
          service: "image-executor",
          operation: "prepare",
          items: [
            {
              itemId: "item-1",
              targetId: "book-subject",
              input: {
                specification: "style-sample-spec",
                style: "book-style",
                imageKind: "style-sample",
              },
            },
          ],
        };
        await assert.rejects(
          invoke(firstMutation, payload(idsAsContent as never)),
          (error: Error) =>
            /childRequest\.items\.0\.input\.specification must be the full content object/.test(
              error.message,
            ) && !error.message.includes("style-sample-spec"),
        );
        // A retyped source revisionId was refused as a bare "record not found". Since
        // r2-after-1 one whose artifact and hash name one revision is resolved, so this
        // citation also carries a hash no revision has.
        const retyped = structuredClone(request);
        const { content: _content, ...citation } = retyped.sources[0];
        void _content;
        await assert.rejects(
          invoke(firstMutation, {
            ...payload(retyped),
            childRequest: {
              ...retyped,
              sources: [
                {
                  ...citation,
                  revisionId: f.source.revisionId.slice(0, -1) + "x",
                  contentHash: "0".repeat(64),
                },
              ],
            },
          }),
          /Copy the exact revisionId that save_revision or the index returned for artifact "[^"]+": childRequest\.sources\.0\.revisionId "[^"]+" is not a revision of this production\./,
        );
        // An ID the format refuses (a space) names the same field.
        await assert.rejects(
          invoke(firstMutation, {
            ...payload(retyped),
            childRequest: {
              ...retyped,
              sources: [{ ...citation, revisionId: "not an id" }],
            },
          }),
          /Copy each source exactly as save_revision or the index returned it: childRequest\.sources\.0\.revisionId /,
        );
        const escapedSubject = {
          ...request,
          items: [{ ...request.items[0], targetId: "character-v2" }],
        };
        await assert.rejects(
          invoke(firstMutation, payload(escapedSubject)),
          /Keep the work inside the registered artifact scope/,
        );
        const artifactSelector = {
          ...request,
          items: [{ ...request.items[0], targetId: "story-v2" }],
        };
        await assert.rejects(
          invoke(firstMutation, payload(artifactSelector)),
          /Keep the work inside the registered artifact scope/,
        );
        const registered = await invoke(firstMutation, payload(request));
        version = registered.version;
        fence = registered.fence!;
        assert.deepEqual(
          await invoke(firstMutation, payload(request)),
          registered,
        );
        const first = await repo.getWork(p._id, "call-1");
        assert.equal(first.category, "paidLlm");
        assert.equal(first.runId, jobId);
        const expectedRequest = {
          ...request,
          references: request.references.map(({ assetId, sha256, bytes }) => ({
            assetId,
            sha256,
            bytes,
          })),
        };
        assert.deepEqual(first.requestPayload, expectedRequest);
        // A fresh repository instance after the registration reply is lost can
        // reconstruct the exact intent, without diagnostic redaction or expiring URLs.
        assert.deepEqual(
          (await bookletRepositoryV2(f.db, actor).getWork(p._id, "call-1"))
            .requestPayload,
          expectedRequest,
        );
        assert.equal(fingerprint(first.requestPayload), first.requestHash);
        await assert.rejects(
          repo.registerWork(p._id, {
            ...m(),
            callId: "forged-body",
            runId: jobId,
            actionKey: first.actionKey,
            requestHash: first.requestHash,
            requestPayload: { changed: true },
            service: "manuscript",
            operation: "write",
            targetIds: ["story-v2"],
            sources: [],
            category: "paidLlm",
          }),
          /stored request differs/,
        );
        assert.equal((await repo.getProduction(p._id)).mutationLease, null);
        const retry = structuredClone(request);
        retry.invocationId = "invocation-2";
        retry.callId = "call-2";
        retry.items[0].itemId = "item-2";
        retry.references[0].nativeFileId = "handle-2";
        retry.references[0].url = "https://files.invalid/renewed";
        await assert.rejects(
          invoke(m(), payload(retry, "call-1")),
          /Reconcile existing work, or reuse it/,
        );
        await t.test(
          "dispatch rejects exhausted usage, reported cost, locked stages and unfunded revisions atomically",
          async () => {
            const before = await repo.getProduction(p._id);
            const call = () =>
              repo.dispatchWork(p._id, {
                ...m(),
                callId: first.callId,
                requestHash: first.requestHash,
              });
            const unchanged = async () => {
              assert.equal(
                (await repo.getWork(p._id, first.callId)).status,
                "registered",
              );
              const current = await repo.getProduction(p._id);
              assert.equal(current.version, before.version);
              assert.equal(current.fenceCounter, before.fenceCounter);
            };
            // Manager turns have their own bound (#64): only specialist attempts use maxTextCalls.
            const turn = {
              ...first,
              _id: fingerprint("counted-manager") as never,
              callId: "counted-manager",
              actionKey: fingerprint("counted-manager-action"),
              service: "manager",
              operation: "reason",
              status: "unknown",
            };
            const counted = {
              ...first,
              _id: fingerprint("counted-specialist") as never,
              callId: "counted-specialist",
              actionKey: fingerprint("counted-specialist-action"),
              status: "unknown",
            };
            await f.db.collection("bookletWork").insertMany([turn, counted]);
            const split = await bookletWorkUsageV2(f.db, before);
            assert.equal(split.managerTurns, 1);
            assert.equal(split.paidLlm, 1);
            await f.db.collection("bookletProductions").updateOne(
              { _id: p._id as never },
              {
                $set: {
                  "creativeConfigSnapshot.execution.maxTextCalls": 1,
                },
              },
            );
            await assert.rejects(call(), /spending ceiling is reached/);
            await unchanged();
            await f.db
              .collection("bookletWork")
              .deleteMany({ _id: { $in: [turn._id, counted._id] } });
            await f.db.collection("bookletProductions").updateOne(
              { _id: p._id as never },
              {
                $set: {
                  "creativeConfigSnapshot.execution.maxTextCalls":
                    before.creativeConfigSnapshot.execution.maxTextCalls,
                },
              },
            );
            const costId = fingerprint("dispatch-cost-fixture");
            await f.db.collection("aiUsage").insertOne({
              _id: costId as never,
              uid: actor.uid,
              jobId,
              scope: "execution",
              cost: {
                amount: "999999",
                currency:
                  before.creativeConfigSnapshot.execution.spendingCeiling
                    .currency,
              },
            });
            await assert.rejects(call(), /spending ceiling is reached/);
            await unchanged();
            await f.db
              .collection("aiUsage")
              .deleteOne({ _id: costId as never });
            // Its targets are accepted, so the lock refuses them; a current revision
            // never accepted still passes a lock (#251), tested with older work below.
            const targets = (await repo.getProduction(p._id)).subjects.flatMap(
              (s) => s.artifacts.filter((a) => first.targetIds.includes(a.id)),
            );
            const acceptTargets = (accepted: (string | null)[]) =>
              Promise.all(
                targets.map((a, i) =>
                  f.db.collection("bookletProductions").updateOne(
                    { _id: p._id as never },
                    {
                      $set: {
                        "subjects.$[].artifacts.$[a].acceptedRevisionId":
                          accepted[i],
                      },
                    },
                    { arrayFilters: [{ "a.id": a.id }] },
                  ),
                ),
              );
            await acceptTargets(targets.map((a) => a.currentRevisionId));
            await f.db.collection("bookletProductions").updateOne(
              { _id: p._id as never },
              {
                $set: {
                  "stageLocks.story": {
                    operationId: "locked-before-dispatch",
                    lockedAt: new Date(),
                    sourceRevisionIds: [],
                  },
                },
              },
            );
            await assert.rejects(call(), /stage is locked/);
            await unchanged();
            await acceptTargets(targets.map((a) => a.acceptedRevisionId));
            await f.db.collection("bookletProductions").updateOne(
              { _id: p._id as never },
              {
                $set: {
                  "stageLocks.story": null,
                  revisionChargeId: "unfunded-revision",
                },
              },
            );
            await assert.rejects(call(), /the creator.s [a-z ]*change/);
            await unchanged();
            await f.db.collection("bookletProductions").updateOne(
              { _id: p._id as never },
              {
                $set: {
                  revisionChargeId: before.revisionChargeId,
                },
              },
            );
            assert.deepEqual(await repo.getProduction(p._id), before);
          },
        );
        const dispatch = await repo.dispatchWork(p._id, {
          ...m(),
          callId: "call-1",
          requestHash: first.requestHash,
        });
        version = dispatch.version;
        fence = dispatch.fence!;
        const outcome = await repo.recordWorkOutcome(p._id, {
          ...m(),
          callId: "call-1",
          status: "failed",
          retryable: true,
          evidenceIds: ["trusted-fixture"],
        });
        version = outcome.version;
        fence = outcome.fence!;
        await assert.rejects(
          repo.authorizeRetry(p._id, {
            callId: "call-1",
            key: "automatic-allowance-remains",
          }),
          /latest confirmed/,
        );
        await t.test(
          "work made from an older version of other work is named, and kept once its stage locks",
          async () => {
            // Staging 2026-12-21: a story change revised the outline; the text written from
            // the old outline stayed, pages were built on it, and completion refused the book.
            const before = await repo.getProduction(p._id);
            const all = before.subjects.flatMap((s) =>
              s.artifacts.map((a) => ({ subject: s, artifact: a })),
            );
            const text = all.find((e) =>
              ["concept", "outline", "manuscript"].includes(e.artifact.kind),
            )!;
            const other = all.find((e) => e.artifact.id !== text.artifact.id)!;
            const changed = structuredClone(before);
            for (const s of changed.subjects)
              for (const a of s.artifacts) {
                if (a.id === text.artifact.id) {
                  a.currentRevisionId = "made-from-older";
                  a.acceptedRevisionId = "made-from-older";
                }
                if (a.id === other.artifact.id) {
                  a.currentRevisionId = "newer-version";
                  a.acceptedRevisionId = "newer-version";
                }
              }
            const review = {
              ...first,
              _id: fingerprint("older-review"),
              callId: "older-review",
              actionKey: fingerprint(["older-review", "action"]),
              targetIds: [other.artifact.id],
              sources: [
                {
                  artifactId: text.artifact.id,
                  revisionId: "made-from-older",
                  contentHash: "0".repeat(64),
                },
              ],
            };
            const remake = {
              ...first,
              _id: fingerprint("older-remake"),
              callId: "older-remake",
              actionKey: fingerprint(["older-remake", "action"]),
              targetIds: [text.artifact.id],
              sources: [],
              correctionRootId: fingerprint("not-this-funding"),
            };
            // Staging 2026-12-21 (run ae1686d7): on Continue the Manager reviewed the old
            // book again instead of revising; any other work is refused naming what to revise.
            const unrelated = {
              ...first,
              _id: fingerprint("older-unrelated"),
              callId: "older-unrelated",
              actionKey: fingerprint(["older-unrelated", "action"]),
              service: "quality-reviewer",
              operation: "whole_book",
              targetIds: [other.artifact.id],
              sources: [],
            };
            // A review of one artifact that cites the same work.
            const citing = {
              ...review,
              _id: fingerprint("older-citing"),
              callId: "older-citing",
              actionKey: fingerprint(["older-citing", "action"]),
              service: "quality-reviewer",
              operation: "text",
            };
            const fix = {
              ...remake,
              _id: fingerprint("older-fix"),
              callId: "older-fix",
              actionKey: fingerprint(["older-fix", "action"]),
            };
            try {
              await f.db
                .collection("bookletProductions")
                .replaceOne({ _id: p._id as never }, changed);
              await f.db.collection("bookletRevisions").insertOne({
                _id: "made-from-older" as never,
                ownerId: actor.uid,
                productionId: p._id,
                documentVersion: 2,
                artifactId: text.artifact.id,
                subjectId: text.subject.id,
                kind: text.artifact.kind,
                sources: [
                  {
                    artifactId: other.artifact.id,
                    revisionId: "older-version",
                    contentHash: "0".repeat(64),
                  },
                ],
              });
              await f.db
                .collection("bookletWork")
                .insertMany([review, remake, unrelated, citing] as never[]);
              // Work built on it is refused by name.
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: review.callId,
                  requestHash: review.requestHash,
                }),
                new RegExp(
                  `Revise ${text.artifact.id} first: it was made from an earlier ${other.artifact.id}\\.`,
                ),
              );
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: unrelated.callId,
                  requestHash: unrelated.requestHash,
                }),
                new RegExp(
                  `Revise [\\w-]+ first \\(intent revise\\): it was made from .*Nothing else is built or reviewed until then\\.`,
                ),
              );
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: citing.callId,
                  requestHash: citing.requestHash,
                }),
                new RegExp(`Revise ${text.artifact.id} first`),
              );
              // Its own remake passes while the story stage is open; the funding check,
              // next, refuses this deliberately wrong root.
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: remake.callId,
                  requestHash: remake.requestHash,
                }),
                /work funding identity changed/,
              );
              // #309 (owner decision 2026-12-23): once the story locks, the accepted text
              // is kept. Its remake is refused, and other work goes on past it to the
              // funding check, whether it cites the kept text or not.
              await f.db.collection("bookletProductions").updateOne(
                { _id: p._id as never },
                {
                  $set: {
                    "stageLocks.story": {
                      operationId: "story-locked",
                      lockedAt: new Date(),
                      sourceRevisionIds: [],
                    },
                  },
                },
              );
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: remake.callId,
                  requestHash: remake.requestHash,
                }),
                /the story stage is locked/,
              );
              for (const row of [unrelated, citing])
                await assert.rejects(
                  repo.dispatchWork(p._id, {
                    ...m(),
                    callId: row.callId,
                    requestHash: row.requestHash,
                  }),
                  /work funding identity changed/,
                );
              // Its revision made since the lock, until accepted, is corrected in the
              // locked stage too (staging 2026-12-21, runs be7960dc and 2f79eaa2).
              await f.db.collection("bookletRevisions").insertOne({
                _id: "made-after-lock" as never,
                ownerId: actor.uid,
                productionId: p._id,
                documentVersion: 2,
                ordinal: 9999,
                artifactId: text.artifact.id,
                subjectId: text.subject.id,
                kind: text.artifact.kind,
                sources: [],
                createdAt: new Date(Date.now() + 60_000),
              });
              await f.db.collection("bookletProductions").updateOne(
                { _id: p._id as never },
                {
                  $set: {
                    "subjects.$[s].artifacts.$[a].currentRevisionId":
                      "made-after-lock",
                  },
                },
                {
                  arrayFilters: [
                    { "s.id": text.subject.id },
                    { "a.id": text.artifact.id },
                  ],
                },
              );
              await f.db
                .collection("bookletWork")
                .insertOne({ ...fix } as never);
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: fix.callId,
                  requestHash: fix.requestHash,
                }),
                (error: Error) =>
                  !/stage is locked/.test(error.message) || assert.fail(error),
              );
              // #251 (staging Book A, moon-description): a revision saved before the
              // lock and never accepted is reviewed, corrected and accepted in the locked
              // stage too, or the book could never complete.
              await f.db.collection("bookletRevisions").insertOne({
                _id: "made-before-lock" as never,
                ownerId: actor.uid,
                productionId: p._id,
                documentVersion: 2,
                ordinal: 9998,
                artifactId: text.artifact.id,
                subjectId: text.subject.id,
                kind: text.artifact.kind,
                sources: [],
                createdAt: new Date(Date.now() - 3_600_000),
              });
              const setText = (current: string, accepted: string | null) =>
                f.db.collection("bookletProductions").updateOne(
                  { _id: p._id as never },
                  {
                    $set: {
                      "subjects.$[s].artifacts.$[a].currentRevisionId": current,
                      "subjects.$[s].artifacts.$[a].acceptedRevisionId":
                        accepted,
                    },
                  },
                  {
                    arrayFilters: [
                      { "s.id": text.subject.id },
                      { "a.id": text.artifact.id },
                    ],
                  },
                );
              await setText("made-before-lock", null);
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: fix.callId,
                  requestHash: fix.requestHash,
                }),
                (error: Error) =>
                  !/stage is locked/.test(error.message) || assert.fail(error),
              );
              // Accepted work in the locked stage stays locked.
              await setText("made-before-lock", "made-before-lock");
              await assert.rejects(
                repo.dispatchWork(p._id, {
                  ...m(),
                  callId: fix.callId,
                  requestHash: fix.requestHash,
                }),
                /the story stage is locked/,
              );
            } finally {
              await f.db.collection("bookletWork").deleteMany({
                _id: {
                  $in: [
                    review._id,
                    remake._id,
                    unrelated._id,
                    citing._id,
                    fix._id,
                  ] as never[],
                },
              });
              await f.db.collection("bookletRevisions").deleteMany({
                _id: {
                  $in: [
                    "made-from-older",
                    "made-after-lock",
                    "made-before-lock",
                  ] as never[],
                },
              });
              await f.db
                .collection("bookletProductions")
                .replaceOne({ _id: p._id as never }, before);
            }
          },
        );
        await t.test(
          "image dispatch preserves funding, stage locks and unresolved target isolation",
          async (referenceTest) => {
            const before = await repo.getProduction(p._id);
            for (const kind of [
              "character",
              "location",
              "style-sample",
              "page",
            ] as const) {
              const subjectId =
                  kind === "style-sample" ? "sample-v2" : kind + "-v2",
                targetId = kind + "-original";
              const revised = structuredClone(before);
              revised.revisionChargeId = "reference-revision-fixture";
              const subject = revised.subjects.find((s) => s.id === subjectId)!;
              subject.artifacts.push({
                ...subject.artifacts[0],
                id: targetId,
                kind: kind === "page" ? "page-image" : "reference",
                currentRevisionId: null,
                acceptedRevisionId: null,
              });
              const callId = "reference-dispatch-" + kind;
              const row = {
                ...first,
                _id: fingerprint(callId),
                callId,
                actionKey: fingerprint([callId, "action"]),
                service: "image-executor",
                operation: "generate",
                category: "paidImage",
                targetIds: [targetId],
                correctionRootId: fingerprint([
                  p._id,
                  "image-executor",
                  "generate",
                  [targetId],
                  revised.revisionChargeId,
                ]),
              };
              const allocationId = "reference-allocation-" + kind;
              try {
                await f.db
                  .collection("bookletProductions")
                  .replaceOne({ _id: p._id as never }, revised);
                await f.db.collection("bookletWork").insertOne(row as never);
                await f.db.collection("consumptionAllocations").insertOne({
                  _id: allocationId as never,
                  orderId: p.orderId,
                  ownerId: actor.uid,
                  chargeId: revised.revisionChargeId,
                  category:
                    kind === "page"
                      ? "page"
                      : kind === "style-sample"
                        ? "style"
                        : "reference",
                  subjectId: "wrong-subject",
                  revoked: false,
                });
                const dispatch = () =>
                  repo.dispatchWork(p._id, {
                    ...m(),
                    callId,
                    requestHash: row.requestHash,
                  });
                await assert.rejects(dispatch(), /the creator.s [a-z ]*change/);
                if (kind === "character") {
                  // A book changed before the scope could end at acceptance (staging
                  // 2026-12-21): the change's work, accepted after the change started,
                  // ends it when a target outside it is next refused. The funding check
                  // after the scope then refuses this deliberately wrong root instead.
                  const story = before.subjects
                    .flatMap((s) => s.artifacts)
                    .find((a) =>
                      ["concept", "outline", "manuscript"].includes(a.kind),
                    )!;
                  // The change's work is accepted (marked here directly).
                  const stored = (await f.db
                    .collection("bookletProductions")
                    .findOne({ _id: p._id as never }))!;
                  const marked = structuredClone(stored);
                  for (const s of marked.subjects)
                    for (const a of s.artifacts)
                      if (a.id === story.id)
                        a.acceptedRevisionId = "legacy-accepted-revision";
                  await f.db
                    .collection("bookletProductions")
                    .replaceOne({ _id: p._id as never }, marked);
                  const wrongRoot = {
                    ...row,
                    _id: fingerprint([callId, "wrong-root"]),
                    callId: callId + "-wrong-root",
                    actionKey: fingerprint([callId, "wrong-root"]),
                    correctionRootId: fingerprint("not-this-funding"),
                  };
                  await f.db
                    .collection("bookletWork")
                    .insertOne(wrongRoot as never);
                  await f.db.collection("consumptionAllocations").insertOne({
                    _id: "legacy-change-story" as never,
                    orderId: p.orderId,
                    ownerId: actor.uid,
                    chargeId: revised.revisionChargeId,
                    category: "story",
                    subjectId: "book-subject",
                    createdAt: new Date(Date.now() - 60_000).toISOString(),
                    revoked: false,
                  });
                  await f.db.collection("bookletAcceptances").insertOne({
                    _id: "legacy-change-acceptance" as never,
                    ownerId: actor.uid,
                    productionId: p._id,
                    // recordAcceptance takes the subject ID too; the revision
                    // names which of its artifacts was accepted.
                    targetIds: [
                      before.subjects.find((s) =>
                        s.artifacts.some((a) => a.id === story.id),
                      )!.id,
                    ],
                    revisionId: "legacy-accepted-revision",
                    createdAt: new Date(),
                  });
                  try {
                    await assert.rejects(
                      repo.dispatchWork(p._id, {
                        ...m(),
                        callId: wrongRoot.callId,
                        requestHash: wrongRoot.requestHash,
                      }),
                      /work funding identity changed/,
                    );
                  } finally {
                    await f.db
                      .collection("bookletWork")
                      .deleteOne({ _id: wrongRoot._id as never });
                    await f.db
                      .collection("consumptionAllocations")
                      .deleteOne({ _id: "legacy-change-story" as never });
                    await f.db
                      .collection("bookletAcceptances")
                      .deleteOne({ _id: "legacy-change-acceptance" as never });
                    await f.db
                      .collection("bookletProductions")
                      .replaceOne({ _id: p._id as never }, stored);
                  }
                  // Nothing was written: the refused dispatch rolled back.
                  assert.equal(
                    (await repo.getProduction(p._id)).openRevisionChargeIds,
                    undefined,
                  );
                }
                await f.db
                  .collection("consumptionAllocations")
                  .updateOne(
                    { _id: allocationId as never },
                    { $set: { subjectId } },
                  );
                await f.db.collection("bookletProductions").updateOne(
                  { _id: p._id as never },
                  {
                    $set: {
                      [kind === "style-sample"
                        ? "stageLocks.style"
                        : "stageLocks.references"]: {
                        operationId: "page-started",
                        lockedAt: new Date(),
                        sourceRevisionIds: [],
                      },
                    },
                  },
                );
                if (kind !== "page") {
                  await assert.rejects(dispatch(), /stage is locked/);
                  if (kind === "character") {
                    // #251's rescue is for text: a picture of a reference saved before
                    // the lock and never accepted is still refused in a locked stage.
                    await f.db.collection("bookletRevisions").insertOne({
                      _id: "reference-before-lock" as never,
                      ownerId: actor.uid,
                      productionId: p._id,
                      documentVersion: 2,
                      ordinal: 9997,
                      artifactId: targetId,
                      subjectId,
                      kind: "reference",
                      sources: [],
                      createdAt: new Date(Date.now() - 3_600_000),
                    });
                    const setTarget = (id: string | null) =>
                      f.db.collection("bookletProductions").updateOne(
                        { _id: p._id as never },
                        {
                          $set: {
                            "subjects.$[].artifacts.$[a].currentRevisionId": id,
                          },
                        },
                        { arrayFilters: [{ "a.id": targetId }] },
                      );
                    try {
                      await setTarget("reference-before-lock");
                      await assert.rejects(
                        dispatch(),
                        /the reference stage is locked/,
                      );
                    } finally {
                      await setTarget(null);
                      await f.db
                        .collection("bookletRevisions")
                        .deleteOne({ _id: "reference-before-lock" as never });
                    }
                  }
                  // Its preparation is refused too, before a child runs.
                  const prepare = {
                    ...row,
                    _id: fingerprint([callId, "prepare"]),
                    callId: callId + "-prepare",
                    actionKey: fingerprint([callId, "prepare"]),
                    operation: "prepare",
                    category: "nonPaid",
                    correctionRootId: fingerprint([
                      p._id,
                      "image-executor",
                      "prepare",
                      [targetId],
                      revised.revisionChargeId,
                    ]),
                  };
                  await f.db
                    .collection("bookletWork")
                    .insertOne(prepare as never);
                  try {
                    await assert.rejects(
                      repo.dispatchWork(p._id, {
                        ...m(),
                        callId: prepare.callId,
                        requestHash: prepare.requestHash,
                      }),
                      kind === "style-sample"
                        ? /the style stage is locked/
                        : /the reference stage is locked/,
                    );
                    if (kind === "character") {
                      // The creator's change, already made and accepted, is answered as
                      // done in a locked stage too (#251, staging 2026-12-27: a red
                      // raincoat and a new dog's name were sent again after the lock, and
                      // the book paused on "stage is locked" until it could not go on).
                      const held = (await f.db
                        .collection("bookletProductions")
                        .findOne({ _id: p._id as never }))!;
                      const madeAt = Date.now() - 60_000;
                      const made = {
                        ...prepare,
                        _id: fingerprint([callId, "made"]),
                        callId: callId + "-made",
                        actionKey: fingerprint([callId, "made"]),
                        status: "succeeded",
                        createdAt: new Date(madeAt),
                      };
                      const picture = (createdAt: number, extra = {}) =>
                        f.db.collection("bookletRevisions").replaceOne(
                          { _id: "raincoat" as never },
                          {
                            ownerId: actor.uid,
                            productionId: p._id,
                            documentVersion: 2,
                            ordinal: 9996,
                            artifactId: targetId,
                            subjectId,
                            kind: "reference",
                            sources: [],
                            createdAt: new Date(createdAt),
                            ...extra,
                          },
                          { upsert: true },
                        );
                      const setTarget = (current: string, accepted: string) =>
                        f.db.collection("bookletProductions").updateOne(
                          { _id: p._id as never },
                          {
                            $set: {
                              checkpoint: {
                                humanInteraction: {
                                  change: {
                                    category: "reference",
                                    subjects: [subjectId],
                                  },
                                },
                              },
                              "subjects.$[].artifacts.$[a].currentRevisionId":
                                current,
                              "subjects.$[].artifacts.$[a].acceptedRevisionId":
                                accepted,
                            },
                          },
                          { arrayFilters: [{ "a.id": targetId }] },
                        );
                      const again = () =>
                        repo.dispatchWork(p._id, {
                          ...m(),
                          callId: prepare.callId,
                          requestHash: prepare.requestHash,
                        });
                      try {
                        await f.db
                          .collection("bookletWork")
                          .insertOne(made as never);
                        await setTarget("raincoat", "raincoat");
                        await picture(madeAt + 30_000);
                        // With no page begun, showing it is the only step left: told also
                        // to revise later work, the Manager sent finished portraits again
                        // until the book could not go on (#251, staging 2026-12-28).
                        const pages = (update: object) =>
                          f.db
                            .collection("bookletProductions")
                            .updateOne({ _id: p._id as never }, update);
                        await pages({ $pull: { subjects: { kind: "page" } } });
                        // Work the change did not name is not the creator's change to show.
                        const change = (category: string, subjects: string[]) =>
                          pages({
                            $set: {
                              "checkpoint.humanInteraction.change": {
                                category,
                                subjects,
                              },
                            },
                          });
                        await change("style", ["style-sample-1"]);
                        await assert.rejects(
                          again(),
                          /Go on with the creator's change: reference-dispatch-character-made/,
                        );
                        await change("reference", [subjectId]);
                        await assert.rejects(
                          again(),
                          /Show the creator their change with request_human once all they named is made: reference-dispatch-character-made already made this and it is accepted\./,
                        );
                        await pages({
                          $push: {
                            subjects: {
                              id: "later-page",
                              kind: "page",
                              label: "Page 1",
                              pageRole: "story",
                              artifacts: [
                                {
                                  id: "later-page-spec",
                                  kind: "page-spec",
                                  currentRevisionId: "later",
                                  acceptedRevisionId: "later",
                                },
                              ],
                            },
                          },
                        });
                        await assert.rejects(
                          again(),
                          /Go on with the creator's change: reference-dispatch-character-made already made this and it is accepted\./,
                        );
                        // The accepted picture is older than the change's attempt, so the
                        // change was not made: it is never reported as done.
                        await picture(madeAt - 30_000);
                        await assert.rejects(
                          again(),
                          /the reference stage is locked/,
                        );
                        // Nor is an older picture saved again unchanged.
                        await picture(madeAt + 30_000, {
                          revalidatedFrom: "older-picture",
                        });
                        await assert.rejects(
                          again(),
                          /the reference stage is locked/,
                        );
                        // Nor one the attempt never covered.
                        await picture(madeAt + 30_000);
                        const covers = (targetIds: string[]) =>
                          f.db
                            .collection("bookletWork")
                            .updateOne(
                              { _id: prepare._id as never },
                              { $set: { targetIds } },
                            );
                        const other = subject.artifacts[0].id;
                        await f.db.collection("bookletRevisions").insertOne({
                          _id: "other-accepted" as never,
                          ownerId: actor.uid,
                          productionId: p._id,
                          documentVersion: 2,
                          ordinal: 9995,
                          artifactId: other,
                          subjectId,
                          sources: [],
                          createdAt: new Date(madeAt + 30_000),
                        });
                        await f.db.collection("bookletProductions").updateOne(
                          { _id: p._id as never },
                          {
                            $set: {
                              "subjects.$[].artifacts.$[a].currentRevisionId":
                                "other-accepted",
                              "subjects.$[].artifacts.$[a].acceptedRevisionId":
                                "other-accepted",
                            },
                          },
                          { arrayFilters: [{ "a.id": other }] },
                        );
                        await covers([targetId, other]);
                        await assert.rejects(
                          again(),
                          /the reference stage is locked/,
                        );
                        await covers([targetId]);
                        // Nor is a picture still waiting to be accepted.
                        await picture(madeAt + 30_000);
                        await setTarget("raincoat", "older-picture");
                        await assert.rejects(
                          again(),
                          /the reference stage is locked/,
                        );
                      } finally {
                        await f.db
                          .collection("bookletWork")
                          .deleteOne({ _id: made._id as never });
                        await f.db.collection("bookletRevisions").deleteMany({
                          _id: {
                            $in: ["raincoat", "other-accepted"] as never[],
                          },
                        });
                        await f.db
                          .collection("bookletProductions")
                          .replaceOne({ _id: p._id as never }, held);
                      }
                    }
                  } finally {
                    await f.db
                      .collection("bookletWork")
                      .deleteOne({ _id: prepare._id as never });
                  }
                }
                assert.equal(
                  (await repo.getWork(p._id, callId)).status,
                  "registered",
                );
                await f.db.collection("bookletProductions").updateOne(
                  { _id: p._id as never },
                  {
                    $set: {
                      "stageLocks.references": null,
                      "stageLocks.style": null,
                    },
                  },
                );
                if (kind === "character") {
                  // #251: the first picture's preparation is refused while story work
                  // is saved but not accepted, before it is spent on a Generate the
                  // same check would refuse.
                  assert.equal(
                    (await repo.getProduction(p._id)).stageLocks.story,
                    null,
                  );
                  const early = {
                    ...row,
                    _id: fingerprint([callId, "early-prepare"]),
                    callId: callId + "-early-prepare",
                    actionKey: fingerprint([callId, "early-prepare"]),
                    operation: "prepare",
                    category: "nonPaid",
                    correctionRootId: fingerprint([
                      p._id,
                      "image-executor",
                      "prepare",
                      [targetId],
                      revised.revisionChargeId,
                    ]),
                  };
                  await f.db
                    .collection("bookletWork")
                    .insertOne(early as never);
                  try {
                    await assert.rejects(
                      repo.dispatchWork(p._id, {
                        ...m(),
                        callId: early.callId,
                        requestHash: early.requestHash,
                      }),
                      /Review and accept [\w-]+(, [\w-]+)* first: the story stage locks when the first picture starts\./,
                    );
                    // Unaccepted work that was made from an older version is revised, not
                    // accepted first: the refusal names the revision, as at Generate.
                    const kept = (await f.db
                      .collection("bookletProductions")
                      .findOne({ _id: p._id as never }))!;
                    const stale = structuredClone(kept);
                    const saved = stale.subjects.flatMap(
                      (s: { artifacts: { id: string; kind: string }[] }) =>
                        s.artifacts,
                    ) as {
                      id: string;
                      kind: string;
                      currentRevisionId: string | null;
                      acceptedRevisionId: string | null;
                    }[];
                    const text = saved.find((a) => a.kind === "manuscript")!;
                    const source = saved.find((a) => a.kind === "outline")!;
                    text.currentRevisionId = "early-from-older";
                    text.acceptedRevisionId = null;
                    source.currentRevisionId ??= "early-newer";
                    source.acceptedRevisionId = source.currentRevisionId;
                    await f.db.collection("bookletRevisions").insertOne({
                      _id: "early-from-older" as never,
                      ownerId: actor.uid,
                      productionId: p._id,
                      documentVersion: 2,
                      artifactId: text.id,
                      kind: text.kind,
                      sources: [
                        {
                          artifactId: source.id,
                          revisionId: "early-older",
                          contentHash: "0".repeat(64),
                        },
                      ],
                    });
                    try {
                      await f.db
                        .collection("bookletProductions")
                        .replaceOne({ _id: p._id as never }, stale);
                      await assert.rejects(
                        repo.dispatchWork(p._id, {
                          ...m(),
                          callId: early.callId,
                          requestHash: early.requestHash,
                        }),
                        new RegExp(`Revise ${text.id} first`),
                      );
                    } finally {
                      await f.db
                        .collection("bookletProductions")
                        .replaceOne({ _id: p._id as never }, kept);
                      await f.db
                        .collection("bookletRevisions")
                        .deleteOne({ _id: "early-from-older" as never });
                    }
                  } finally {
                    await f.db
                      .collection("bookletWork")
                      .deleteOne({ _id: early._id as never });
                  }
                }
                // The first picture locks the story, which needs its saved work
                // accepted (#251): recorded here directly (fixture state only).
                const unlocked = (await f.db
                  .collection("bookletProductions")
                  .findOne({ _id: p._id as never }))!;
                for (const s of unlocked.subjects)
                  for (const a of s.artifacts)
                    if (
                      [
                        "concept",
                        "outline",
                        "manuscript",
                        "roster",
                        "description",
                      ].includes(a.kind)
                    )
                      a.acceptedRevisionId = a.currentRevisionId;
                await f.db
                  .collection("bookletProductions")
                  .updateOne(
                    { _id: p._id as never },
                    { $set: { subjects: unlocked.subjects } },
                  );
                if (kind === "style-sample") {
                  // #64: inside an exchange the app computes a Prepare itself; a request its
                  // check refuses is refused at dispatch, the row stays registered, and no
                  // call origin is written.
                  const refused = {
                    ...row,
                    _id: fingerprint([callId, "app-prepare-refused"]),
                    callId: callId + "-app-prepare-refused",
                    actionKey: fingerprint([callId, "app-prepare-refused"]),
                    operation: "prepare",
                    category: "nonPaid",
                    status: "registered",
                    correctionRootId: fingerprint([
                      p._id,
                      "image-executor",
                      "prepare",
                      [targetId],
                      revised.revisionChargeId,
                    ]),
                  };
                  await f.db
                    .collection("bookletWork")
                    .insertOne(refused as never);
                  try {
                    await assert.rejects(
                      bookletRepositoryV2(
                        exchangeCallDb(f.db),
                        actor,
                        undefined,
                        { atomicMutations: true },
                      ).dispatchWork(p._id, {
                        ...m(),
                        callId: refused.callId,
                        requestHash: refused.requestHash,
                      }),
                      /Correct the picture preparation/,
                    );
                    assert.equal(
                      (await repo.getWork(p._id, refused.callId)).status,
                      "registered",
                    );
                    assert.equal(
                      await f.db
                        .collection("bookletCallOrigins")
                        .countDocuments({ callId: refused.callId }),
                      0,
                    );
                  } finally {
                    await f.db
                      .collection("bookletWork")
                      .deleteOne({ _id: refused._id as never });
                  }
                }
                const blocker = {
                  ...row,
                  _id: fingerprint([callId, "prior"]),
                  callId: callId + "-prior",
                  actionKey: fingerprint([callId, "prior"]),
                  correctionRootId: fingerprint([p._id, "prior-funding"]),
                  status: "unknown",
                  runId: "terminated-prior-run",
                };
                await f.db
                  .collection("bookletWork")
                  .insertOne(blocker as never);
                await referenceTest.test(
                  kind + " unresolved work crosses funding boundaries",
                  async () => {
                    const blockedSnapshot = await repo.getProduction(p._id);
                    try {
                      await assert.rejects(dispatch(), /Reconcile unresolved/);
                      await f.db
                        .collection("bookletWork")
                        .updateOne(
                          { _id: blocker._id as never },
                          { $set: { status: "dispatching" } },
                        );
                      await assert.rejects(dispatch(), /Reconcile unresolved/);
                      assert.deepEqual(
                        await repo.getProduction(p._id),
                        blockedSnapshot,
                      );
                    } finally {
                      await f.db
                        .collection("bookletWork")
                        .deleteOne({ _id: blocker._id as never });
                    }
                  },
                );
                const dispatchInput = {
                  ...m(),
                  callId,
                  requestHash: row.requestHash,
                };
                const dispatched = await repo.dispatchWork(
                  p._id,
                  dispatchInput,
                );
                assert.deepEqual(
                  await repo.dispatchWork(p._id, dispatchInput),
                  dispatched,
                );
                assert.equal(
                  (await repo.getWork(p._id, callId)).status,
                  "dispatching",
                );
                const locked = await repo.getProduction(p._id);
                assert.equal(locked.stageLocks.story?.operationId, callId);
                assert.equal(
                  locked.stageLocks.style?.operationId ?? null,
                  kind === "style-sample" ? null : callId,
                );
                assert.equal(
                  locked.stageLocks.references?.operationId ?? null,
                  kind === "page" ? callId : null,
                );
                await assert.rejects(
                  bookletLifecycleV2(f.db, actor).quoteRevision(p._id, {
                    requestId: "locked-story-quote",
                    expectedVersion: locked.version,
                    category: "story",
                    subjects: [],
                    inputHash: hash,
                  }),
                  /stage is locked/,
                );
                await repo.recordWorkOutcome(p._id, {
                  ...m(),
                  expectedVersion: dispatched.version,
                  fence: dispatched.fence!,
                  callId,
                  status: kind === "character" ? "unknown" : "failed",
                  retryable: false,
                  evidenceIds: ["trusted-fixture"],
                });
                assert.deepEqual(
                  (await repo.getProduction(p._id)).stageLocks,
                  locked.stageLocks,
                );
              } finally {
                await f.db
                  .collection("bookletProductions")
                  .replaceOne({ _id: p._id as never }, before);
                await f.db
                  .collection("bookletWork")
                  .deleteOne({ _id: row._id as never });
                await f.db
                  .collection("consumptionAllocations")
                  .deleteOne({ _id: allocationId as never });
              }
            }
          },
        );
        const retried = await invoke(m(), payload(retry, "call-1"));
        version = retried.version;
        fence = retried.fence!;
        const second = await repo.getWork(p._id, "call-2");
        assert.equal(second.actionKey, first.actionKey);
        assert.equal(second.retryOrdinal, 1);
        clockAdvance = 60000; // Advance the accepted retry's clock, never sleep in tests.
        const tasks = [
          ["story-planner", "concept", "book-concept"],
          ["story-planner", "outline", "book-outline"],
          ["story-planner", "cast", "book-roster"],
          ["story-planner", "cast", "character-description"],
          ["story-planner", "locations", "book-roster"],
          ["story-planner", "locations", "location-description"],
          ["manuscript", "reconcile_characters", "character-description"],
          ["manuscript", "reconcile_locations", "location-description"],
          ["art-director", "style", "book-style"],
          ["art-director", "sample_spec", "sample-spec"],
          ["art-director", "character_spec", "character-spec"],
          ["art-director", "location_spec", "location-spec"],
          ["page-composer", "paginate", "book-book-layout"],
          ["page-composer", "compose", "page-spec"],
        ];
        for (const [service, operation, targetId] of tasks) {
          const subjectId = targetId.startsWith("character-")
            ? "character-v2"
            : targetId.startsWith("location-")
              ? "location-v2"
              : targetId === "sample-spec"
                ? "sample-v2"
                : targetId === "page-spec"
                  ? "page-v2"
                  : "book-subject";
          const child = {
            ...request,
            service,
            operation,
            callId: "scoped-" + service + "-" + operation + "-" + targetId,
            items: [
              {
                ...request.items[0],
                targetId: subjectId,
                // Registration refuses work that omits the input its specialist cannot run without.
                ...(operation.endsWith("_spec") && operation !== "sample_spec"
                  ? {
                      input: {
                        ...request.items[0].input,
                        descriptionRevisionId: "description-revision",
                      },
                    }
                  : operation === "compose"
                    ? {
                        input: {
                          ...request.items[0].input,
                          pageIds: [subjectId],
                        },
                      }
                    : {}),
              },
            ],
          };
          const result = await invoke(m(), {
            ...payload(child),
            targets: [targetId],
          });
          version = result.version;
          fence = result.fence!;
          const work = await repo.getWork(p._id, child.callId);
          assert.deepEqual(
            work.targetIds,
            [targetId],
            service + ":" + operation,
          );
        }
        const localSubject = {
          ...request,
          service: "story-planner",
          operation: "cast",
          callId: "local-character-proposal",
          items: [{ ...request.items[0], targetId: "new-local-character" }],
        };
        const localResult = await invoke(m(), {
          ...payload(localSubject),
          targets: ["book-roster"],
        });
        version = localResult.version;
        fence = localResult.fence!;
        assert.deepEqual(
          (await repo.getWork(p._id, localSubject.callId)).targetIds,
          ["book-roster"],
        );
        const wrongKnownSubject = {
          ...localSubject,
          callId: "wrong-known-character",
          items: [{ ...request.items[0], targetId: "location-v2" }],
        };
        await assert.rejects(
          invoke(m(), {
            ...payload(wrongKnownSubject),
            targets: ["book-roster"],
          }),
          /Keep the work inside the registered artifact scope/,
        );
        const grouped = {
          ...request,
          callId: "grouped-revision",
          service: "manuscript",
          operation: "reconcile_characters",
          intent: "revise",
          items: [
            {
              itemId: "grouped-item",
              input: { instruction: "Reconcile the selected character." },
              targetIds: ["character-v2"],
              baseline: { name: "Mira" },
              feedback: { instruction: "Keep established facts." },
            },
          ],
        };
        const groupedResult = await invoke(m(), {
          childRequest: grouped,
          targets: ["character-description"],
          requestHash: fingerprint({
            ...grouped,
            references: grouped.references.map(
              ({ assetId, sha256, bytes }) => ({ assetId, sha256, bytes }),
            ),
          }),
        });
        version = groupedResult.version;
        fence = groupedResult.fence!;
        const different = structuredClone(retry);
        different.callId = "call-3";
        different.items[0].input.instruction = "Changed instructions.";
        // A changed request is new work, whatever retryOf names: the app decides what is a
        // retry (staging 2026-12-21, run 87df544c).
        const changedRetry = structuredClone(different);
        changedRetry.callId = "call-3-changed";
        changedRetry.invocationId = "invocation-3-changed";
        const changedResult = await invoke(
          m(),
          payload(changedRetry, "call-2"),
        );
        version = changedResult.version;
        fence = changedResult.fence!;
        const changedRow = await repo.getWork(p._id, "call-3-changed");
        assert.equal(changedRow.retryOf, null);
        assert.equal(changedRow.retryOrdinal, 0);
        await f.db
          .collection("consumptionWorkflows")
          .updateOne(
            { _id: paid.workflowId as never },
            { $set: { jobId: "foreign-run" } },
          );
        await assert.rejects(
          invoke(m(), payload(different)),
          /prepaid Manager/,
        );
        await assert.rejects(
          repo.dispatchWork(p._id, {
            ...m(),
            callId: "call-2",
            requestHash: second.requestHash,
          }),
          /prepaid Manager/,
        );
        await f.db
          .collection("consumptionWorkflows")
          .updateOne({ _id: paid.workflowId as never }, { $set: { jobId } });
        await f.db
          .collection("aiJobs")
          .updateOne(
            { _id: jobId as never },
            { $set: { cancelRequested: true } },
          );
        await assert.rejects(
          invoke(m(), payload(different)),
          /prepaid Manager/,
        );
        await assert.rejects(
          repo.dispatchWork(p._id, {
            ...m(),
            callId: "call-2",
            requestHash: second.requestHash,
          }),
          /prepaid Manager/,
        );
        assert.equal(
          (await repo.getWork(p._id, "call-2")).status,
          "registered",
        );
        await f.db.collection("aiJobs").updateOne(
          { _id: jobId as never },
          {
            $set: { cancelRequested: false, execution: { status: "failed" } },
          },
        );
        await assert.rejects(
          repo.dispatchWork(p._id, {
            ...m(),
            callId: "call-2",
            requestHash: second.requestHash,
          }),
          /prepaid Manager/,
        );

        p = await repo.getProduction(p._id);
        assert.equal(p.version, version);
        assert.equal(
          await f.db
            .collection("bookletWork")
            .countDocuments({ productionId: p._id }),
          5 + tasks.length, // with the changed request registered as new work
        );
        const nextJobId = "successor-manager";
        const nextFlowId = "successor-flow";
        const oldJob = await f.db
          .collection("aiJobs")
          .findOne({ _id: jobId as never });
        const oldFlow = await f.db
          .collection("consumptionWorkflows")
          .findOne({ _id: paid.workflowId as never });
        await f.db.collection("aiJobs").insertOne({
          ...oldJob!,
          _id: nextJobId as never,
          cancelRequested: false,
          runId: crypto.randomUUID(),
          execution: null,
          consumption: { orderId: "order-v2", workflowId: nextFlowId },
        });
        await f.db.collection("consumptionWorkflows").insertOne({
          ...oldFlow!,
          _id: nextFlowId as never,
          jobId: nextJobId,
        });
        await f.db
          .collection("consumptionOrders")
          .updateOne(
            { _id: "order-v2" as never },
            { $set: { activeWorkflow: nextFlowId } },
          );
        await repo.dispatchWork(p._id, {
          key: "successor-dispatch",
          holderId: nextJobId,
          fence: p.fenceCounter,
          expectedVersion: p.version,
          callId: "call-2",
          requestHash: second.requestHash,
        });
        assert.equal((await repo.getWork(p._id, "call-2")).runId, nextJobId);
        assert.equal(
          (await repo.getWork(p._id, "call-2")).status,
          "dispatching",
        );
        await t.test(
          "native child retention survives terminal parents and rolls back with its worker transaction",
          async (t) => {
            const nativeId = crypto.randomUUID();
            const workflowId = crypto.randomUUID();
            const parent = await f.db
              .collection("aiJobs")
              .findOne({ _id: nextJobId as never });
            const job = {
              ...parent,
              runId: nativeId,
              status: "cancelled",
              cancelRequested: true,
              execution: { runId: nativeId, workflowId, status: "stopped" },
              run: {
                ...parent!.run,
                orchestrator: { id: "booklet-manager", workflowId },
              },
            } as unknown as AiJob;
            await f.db
              .collection("aiJobs")
              .replaceOne({ _id: nextJobId as never }, job as never);
            await f.db
              .collection("consumptionOrders")
              .updateOne(
                { _id: "order-v2" as never },
                { $set: { "value.state": "revoked" } },
              );
            const exact =
              "\u0645\u0631\u062d\u0628\u0627 e\u0301 \ud83d\ude00\nBearer creative-dialogue ".repeat(
                3000,
              );
            const result = {
              contractVersion: 2,
              invocationId: retry.invocationId,
              callId: retry.callId,
              service: "manuscript",
              operation: "write",
              status: "succeeded",
              items: [
                {
                  itemId: "item-2",
                  status: "succeeded",
                  proposals: [
                    {
                      kind: "manuscript",
                      subjectId: "book-subject",
                      content: {
                        kind: "manuscript",
                        units: [
                          {
                            id: "unit",
                            texts: [{ id: "text", kind: "prose", text: exact }],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            };
            const node: ProviderNodeObservation = {
              runId: nativeId,
              id: "observed-execution",
              nodeId: "child-manuscript",
              nodeType: "tool",
              status: "succeeded",
              retryIndex: 0,
              iterationId: null,
              loopId: "iteration-2",
              outputs: { json: [{ result: JSON.stringify(result) }] },
              outputsTruncated: false,
              error: null,
              executionMetadata: { total_tokens: 42 },
            };
            const observe = async (
              observation: ProviderNodeObservation,
              parent = job,
              rollback = false,
            ) => {
              const session = client.startSession();
              try {
                await session.withTransaction(async () => {
                  await observeBookletNodeV2(
                    f.db,
                    parent,
                    observation,
                    session,
                  );
                  if (rollback) throw Error("fixture rollback");
                });
              } finally {
                await session.endSession();
              }
            };
            for (const invalid of [
              { ...node, outputsTruncated: true },
              { ...node, runId: crypto.randomUUID() },
              { ...node, nodeId: "untrusted-node" },
              {
                ...node,
                outputs: {
                  json: [
                    {
                      result: JSON.stringify({
                        ...result,
                        invocationId: "forged",
                      }),
                    },
                  ],
                },
              },
            ])
              await observe(invalid);
            await observe(node, {
              ...job,
              execution: { ...job.execution!, workflowId: crypto.randomUUID() },
            });
            assert.equal(
              (await repo.getWork(p._id, "call-2")).resultPayload,
              undefined,
            );
            await assert.rejects(observe(node, job, true), /fixture rollback/);
            assert.equal(
              (await repo.getWork(p._id, "call-2")).resultPayload,
              undefined,
            );
            assert.equal(
              await f.db
                .collection("executionEvidence")
                .countDocuments({ runId: nextJobId }),
              0,
            );
            const execution: ProviderExecution = {
              runId: nativeId,
              workflowId,
              status: "stopped",
              outputs: null,
              usage: {
                scope: "execution",
                id: nativeId,
                inputTokens: null,
                outputTokens: null,
                totalTokens: null,
                cost: null,
                elapsedMs: null,
              },
            };
            let reads = 0,
              traces = 0;
            const reconcile = (
              executionRead: NonNullable<
                Parameters<typeof reconcileBookletWorkV2>[5]
              >["execution"],
              nodes: ProviderNodeObservation[] = [],
            ) =>
              reconcileBookletWorkV2(
                f.db,
                actor,
                p._id,
                retry.callId,
                AbortSignal.timeout(5000),
                {
                  execution: async (accepted, signal) => {
                    reads++;
                    assert.equal(accepted._id, nextJobId);
                    assert.equal(accepted.runId, nativeId);
                    return executionRead!(accepted, signal);
                  },
                  trace: async () => {
                    traces++;
                    return nodes.map((node) => ({
                      type: "node-observation" as const,
                      node,
                    }));
                  },
                },
              );
            const unconfirmed = await reconcile(async () => ({
              kind: "unknown",
              failure: "timeout",
            }));
            assert.equal(unconfirmed.status, "dispatching");
            assert.equal(unconfirmed.retryable, false);
            assert.equal(unconfirmed.reconciliation, "execution_unconfirmed");
            const mismatched = await reconcile(async () => ({
              kind: "ok",
              value: { ...execution, workflowId: crypto.randomUUID() },
            }));
            assert.equal(
              mismatched.reconciliation,
              "execution_identity_mismatch",
            );
            assert.equal(traces, 0);
            // An empty trace may not have loaded yet: it never releases the row.
            const missing = await reconcile(async () => ({
              kind: "ok",
              value: execution,
            }));
            assert.equal(missing.reconciliation, "child_result_pending");
            assert.equal(missing.status, "dispatching");
            const recovered = await reconcile(
              async () => ({ kind: "ok", value: execution }),
              [node],
            );
            assert.equal(recovered.resultAvailable, true);
            assert.equal(recovered.status, "succeeded");
            assert.equal(reads, 4);
            await reconcile(async () => {
              throw Error("Known result must not read or restart a provider");
            });
            assert.equal(reads, 4);
            const retained = await bookletRepositoryV2(f.db, actor).getWork(
              p._id,
              "call-2",
            );
            assert.deepEqual(retained.resultPayload, result);
            type Page = {
              complete: boolean;
              sections: { key: string; complete: boolean; cursor?: string }[];
              cursor: string | null;
            };
            let ownedRead = (await readBookletDocumentV2(f.db, actor, p._id, {
              kind: "work",
              id: retry.callId,
            })) as Page;
            assert.equal(ownedRead.complete, false);
            while (
              !ownedRead.sections.some(
                (section) => section.key === "resultPayload",
              ) &&
              ownedRead.cursor
            )
              ownedRead = (await readBookletDocumentV2(f.db, actor, p._id, {
                kind: "work",
                id: retry.callId,
                cursor: ownedRead.cursor,
              })) as Page;
            assert.ok(
              ownedRead.sections.some(
                (section) =>
                  section.key === "resultPayload" && !section.complete,
              ),
            );
            assert.equal(retained.status, "succeeded");
            assert.equal(retained.retryable, false);
            assert.deepEqual(retained.resultObservation, {
              runId: nativeId,
              nodeId: node.nodeId,
              executionId: node.id,
              retryIndex: 0,
              iterationId: null,
              loopId: "iteration-2",
            });
            await observe(node);
            assert.equal(
              await f.db
                .collection("executionEvidence")
                .countDocuments({ runId: nextJobId }),
              1,
            );
            assert.equal(
              await f.db
                .collection("bookletRevisions")
                .countDocuments({ productionId: p._id }),
              1,
            );
            assert.equal(
              (await repo.getProduction(p._id)).lifecycleState,
              "in-progress",
            );
            await t.test(
              "Manager reasoning is counted once with fenced retention and unknown failures",
              async () => {
                const reason: ProviderNodeObservation = {
                  ...node,
                  id: "manager-reason",
                  nodeId: "decide",
                  nodeType: "llm",
                  outputs: { structured_output: { action: "read_document" } },
                  executionMetadata: { total_tokens: 17 },
                };
                const before = await repo.getProduction(p._id);
                const counts = await bookletWorkUsageV2(f.db, before);
                await observe({ ...reason, nodeId: "untrusted-reason" });
                await assert.rejects(
                  observe(reason, job, true),
                  /fixture rollback/,
                );
                assert.equal(
                  (await repo.getProduction(p._id)).version,
                  before.version,
                );
                await observe(reason);
                await observe(reason);
                await observe({ ...reason, retryIndex: null });
                // Package 0.4.0's strong node counts as a decision too, under its own node ID (commitment 6).
                await observe({
                  ...reason,
                  id: "manager-reason-strong",
                  nodeId: "decide-strong",
                });
                assert.equal(
                  (
                    await f.db.collection("bookletWork").findOne({
                      productionId: p._id,
                      service: "manager",
                      "resultObservation.executionId": "manager-reason-strong",
                    })
                  )?.resultObservation?.nodeId,
                  "decide-strong",
                );
                const after = await repo.getProduction(p._id);
                assert.equal(after.version, before.version);
                const measured = await bookletWorkUsageV2(f.db, after);
                assert.equal(measured.managerTurns, counts.managerTurns + 2);
                assert.equal(measured.paidLlm, counts.paidLlm);
                assert.equal(after.fenceCounter, before.fenceCounter);
                const stored = await f.db.collection("bookletWork").findOne({
                  ownerId: actor.uid,
                  productionId: p._id,
                  service: "manager",
                });
                assert.deepEqual(stored!.resultPayload, reason.outputs);
                assert.equal(stored!.requestPayload, undefined);
                assert.equal(stored!.category, "paidLlm");
                await observe({
                  ...reason,
                  id: "manager-failed",
                  status: "failed",
                  outputs: null,
                });
                const failed = await f.db.collection("bookletWork").findOne({
                  ownerId: actor.uid,
                  productionId: p._id,
                  service: "manager",
                  status: "unknown",
                });
                assert.equal(failed!.retryable, false);
                assert.equal(
                  (
                    await bookletWorkUsageV2(
                      f.db,
                      await repo.getProduction(p._id),
                    )
                  ).unresolved,
                  measured.unresolved + 1,
                );
                const recovered = await reconcileBookletWorkV2(
                  f.db,
                  actor,
                  p._id,
                  failed!.callId,
                  AbortSignal.timeout(5000),
                  {
                    execution: async () => ({ kind: "ok", value: execution }),
                    trace: async () => [
                      {
                        type: "node-observation",
                        node: {
                          ...reason,
                          id: "manager-failed",
                          status: "succeeded",
                        },
                      },
                    ],
                  },
                );
                assert.equal(recovered.status, "succeeded");
                // A call the provider refused made nothing (#251): failed at once, and an older
                // unknown row is settled by the same trace. A server error stays unknown.
                const refusal =
                  "[models] Bad Request Error, You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.";
                const outcome = (executionId: string) =>
                  f.db.collection("bookletWork").findOne({
                    productionId: p._id,
                    service: "manager",
                    "resultObservation.executionId": executionId,
                  });
                await observe({
                  ...reason,
                  id: "manager-refused",
                  status: "exception",
                  outputs: null,
                  error: refusal,
                });
                assert.deepEqual(
                  [
                    (await outcome("manager-refused"))!.status,
                    (await outcome("manager-refused"))!.retryable,
                    (await outcome("manager-refused"))!.failureReason,
                  ],
                  [
                    "failed",
                    false,
                    "The AI provider refused this request and made nothing (no credit).",
                  ],
                );
                const older = {
                  ...reason,
                  id: "manager-older",
                  status: "failed",
                  outputs: null,
                };
                await observe({ ...older, error: "Error code: 500" });
                assert.equal(
                  (await outcome("manager-older"))!.status,
                  "unknown",
                );
                const settled = await reconcileBookletWorkV2(
                  f.db,
                  actor,
                  p._id,
                  (await outcome("manager-older"))!.callId,
                  AbortSignal.timeout(5000),
                  {
                    execution: async () => ({ kind: "ok", value: execution }),
                    trace: async () => [
                      {
                        type: "node-observation",
                        node: { ...older, error: refusal },
                      },
                    ],
                  },
                );
                assert.equal(settled.status, "failed");
                await f.db.collection("bookletWork").deleteMany({
                  productionId: p._id,
                  "resultObservation.executionId": {
                    $in: ["manager-refused", "manager-older"],
                  },
                }); // Only these fixture rows, so the counts below stay as they were.
                const reconciled = await bookletWorkUsageV2(
                  f.db,
                  await repo.getProduction(p._id),
                );
                assert.equal(reconciled.unresolved, measured.unresolved);
                assert.equal(
                  reconciled.managerTurns,
                  measured.managerTurns + 1,
                );
                // The readback finds a strong decision under its own node ID.
                await observe({
                  ...reason,
                  id: "manager-strong-failed",
                  nodeId: "decide-strong",
                  status: "failed",
                  outputs: null,
                });
                const strongFailed = await f.db
                  .collection("bookletWork")
                  .findOne({
                    ownerId: actor.uid,
                    productionId: p._id,
                    "resultObservation.executionId": "manager-strong-failed",
                  });
                const strongRecovered = await reconcileBookletWorkV2(
                  f.db,
                  actor,
                  p._id,
                  strongFailed!.callId,
                  AbortSignal.timeout(5000),
                  {
                    execution: async () => ({ kind: "ok", value: execution }),
                    trace: async () => [
                      {
                        type: "node-observation",
                        node: {
                          ...reason,
                          id: "manager-strong-failed",
                          nodeId: "decide",
                          status: "succeeded",
                        },
                      },
                      {
                        type: "node-observation",
                        node: {
                          ...reason,
                          id: "manager-strong-failed",
                          nodeId: "decide-strong",
                          status: "succeeded",
                        },
                      },
                    ],
                  },
                );
                assert.equal(strongRecovered.status, "succeeded");
                assert.equal(
                  (await f.db
                    .collection("bookletWork")
                    .findOne({ _id: strongFailed!._id }))!.resultObservation
                    .nodeId,
                  "decide-strong",
                );
                await observe({
                  ...reason,
                  id: "manager-large",
                  outputs: { values: Array(400000).fill(0) },
                });
                const oversized = await f.db.collection("bookletWork").findOne({
                  ownerId: actor.uid,
                  productionId: p._id,
                  "resultObservation.executionId": "manager-large",
                });
                assert.equal(oversized!.resultPayload, undefined);
                assert.ok(
                  BSON.calculateObjectSize(oversized!) < 4 * 1024 * 1024,
                );
                assert.equal(
                  (
                    await bookletWorkUsageV2(
                      f.db,
                      await repo.getProduction(p._id),
                    )
                  ).managerTurns,
                  reconciled.managerTurns + 2,
                );
                await observe({
                  ...reason,
                  id: "manager-truncated",
                  outputsTruncated: true,
                });
                const partial = await f.db.collection("bookletWork").findOne({
                  ownerId: actor.uid,
                  productionId: p._id,
                  "resultObservation.executionId": "manager-truncated",
                });
                assert.equal(partial!.resultPayload, undefined);
                await observe({ ...reason, id: "manager-truncated" });
                const hydrated = await f.db
                  .collection("bookletWork")
                  .findOne({ _id: partial!._id });
                assert.deepEqual(hydrated!.resultPayload, reason.outputs);
                assert.equal(hydrated!.evidenceIds.length, 2);
              },
            );
            await t.test(
              "a continuing Manager publishes the retained proposal without replaying its child",
              async () => {
                const publicationId = "publisher-manager",
                  publicationFlow = "publisher-flow";
                let current = await repo.getProduction(p._id);
                const proposal = bookletContentV2Schema.parse(
                  result.items[0].proposals[0].content,
                );
                const save = (key: string, overrides: object = {}) =>
                  repo.appendRevision(p._id, {
                    key,
                    holderId: publicationId,
                    fence: current.fenceCounter,
                    expectedVersion: current.version,
                    artifactId: "story-v2",
                    content: proposal,
                    sources: [f.source],
                    assets: [],
                    provenance: {
                      runId: publicationId,
                      operationId: retry.callId,
                      evidenceIds: retained.evidenceIds,
                    },
                    ...overrides,
                  });
                await assert.rejects(save("not-admitted"), /entitlement/);
                const publicationRun = crypto.randomUUID();
                await f.db.collection("aiJobs").insertOne({
                  ...job,
                  _id: publicationId as never,
                  status: "running",
                  cancelRequested: false,
                  runId: publicationRun,
                  execution: {
                    ...execution,
                    runId: publicationRun,
                    status: "running",
                  },
                  consumption: {
                    orderId: "order-v2",
                    workflowId: publicationFlow,
                  },
                });
                await f.db.collection("consumptionWorkflows").insertOne({
                  ...oldFlow!,
                  _id: publicationFlow as never,
                  jobId: publicationId,
                });
                await f.db.collection("consumptionOrders").updateOne(
                  { _id: "order-v2" as never },
                  {
                    $set: {
                      activeWorkflow: publicationFlow,
                      "value.state": "started",
                    },
                  },
                );
                await assert.rejects(
                  save("changed-body", { content: { ...proposal, units: [] } }),
                  /observed proposal/,
                );
                await assert.rejects(
                  save("changed-evidence", {
                    provenance: {
                      runId: publicationId,
                      operationId: retry.callId,
                      evidenceIds: ["invented-evidence"],
                    },
                  }),
                  /retained creative work/,
                );
                await assert.rejects(
                  save("changed-source", { sources: [] }),
                  /retained creative work/,
                );
                // Accepted story work is refused in a locked stage; a current revision
                // never accepted is not (#251), so story-v2 is accepted for this check.
                const story = (await repo.getProduction(p._id)).subjects
                  .flatMap((s) => s.artifacts)
                  .find((a) => a.id === "story-v2")!;
                const acceptStory = (id: string | null) =>
                  f.db.collection("bookletProductions").updateOne(
                    { _id: p._id as never },
                    {
                      $set: {
                        "subjects.$[].artifacts.$[a].acceptedRevisionId": id,
                      },
                    },
                    { arrayFilters: [{ "a.id": "story-v2" }] },
                  );
                await acceptStory(story.currentRevisionId);
                await f.db.collection("bookletProductions").updateOne(
                  { _id: p._id as never },
                  {
                    $set: {
                      "stageLocks.story": {
                        operationId: "locked",
                        lockedAt: new Date(),
                        sourceRevisionIds: [f.source.revisionId],
                      },
                    },
                  },
                );
                await assert.rejects(
                  save("locked-story"),
                  /the story stage is locked/,
                );
                await acceptStory(story.acceptedRevisionId);
                await f.db
                  .collection("bookletProductions")
                  .updateOne(
                    { _id: p._id as never },
                    { $set: { "stageLocks.story": null } },
                  );
                const originalVersion = current;
                const saved = await save("publish-retained");
                assert.deepEqual(
                  (await repo.getRevision(p._id, saved.revisionId!)).content,
                  proposal,
                );
                assert.deepEqual(await save("publish-retained"), saved);
                current = await repo.getProduction(p._id);
                assert.equal(current.version, originalVersion.version + 1);
                assert.equal(
                  (await save("same-work-new-reply-key")).revisionId,
                  saved.revisionId,
                );
                assert.equal(
                  await f.db.collection("bookletRevisions").countDocuments({
                    productionId: p._id,
                    "provenance.operationId": retry.callId,
                  }),
                  1,
                );
                assert.equal(
                  (await repo.getWork(p._id, retry.callId)).runId,
                  nextJobId,
                );
                let rosterSource: typeof f.source | undefined;
                for (const operation of ["cast", "locations"] as const) {
                  const callId =
                    "scoped-story-planner-" + operation + "-book-roster";
                  const planned = await repo.getWork(p._id, callId);
                  current = await repo.getProduction(p._id);
                  await repo.dispatchWork(p._id, {
                    key: "dispatch-" + operation,
                    holderId: publicationId,
                    fence: current.fenceCounter,
                    expectedVersion: current.version,
                    callId,
                    requestHash: planned.requestHash,
                  });
                  const roster = {
                    kind: "roster" as const,
                    subjectIds: [
                      operation === "cast" ? "character-v2" : "location-v2",
                    ],
                  };
                  const description = {
                    kind: "description" as const,
                    name: "Mira",
                    subjectKind: "character" as const,
                    description: "Exact original description.",
                    establishedFacts: [],
                    continuityConstraints: [],
                  };
                  const proposals = [
                    {
                      kind: "roster",
                      subjectId: "book-subject",
                      content: roster,
                    },
                    ...(operation === "cast"
                      ? [
                          {
                            kind: "description",
                            subjectId: "character-v2",
                            content: description,
                          },
                        ]
                      : []),
                  ];
                  const childResult = {
                    contractVersion: 2,
                    invocationId: request.invocationId,
                    callId,
                    service: "story-planner",
                    operation,
                    status: "succeeded",
                    items: [
                      { itemId: "item-1", status: "succeeded", proposals },
                    ],
                  };
                  const publisher = await f.db
                    .collection<AiJob>("aiJobs")
                    .findOne({ _id: publicationId });
                  const session = client.startSession();
                  try {
                    await session.withTransaction(async () =>
                      observeBookletNodeV2(
                        f.db,
                        publisher!,
                        {
                          ...node,
                          runId: publicationRun,
                          nodeId: "child-story-planner",
                          id: "roster-" + operation,
                          outputs: {
                            json: [{ result: JSON.stringify(childResult) }],
                          },
                        },
                        session,
                      ),
                    );
                  } finally {
                    await session.endSession();
                  }
                  const captured = await repo.getWork(p._id, callId);
                  current = await repo.getProduction(p._id);
                  const rosterSaved = await repo.appendRevision(p._id, {
                    key: "roster-" + operation,
                    holderId: publicationId,
                    fence: current.fenceCounter,
                    expectedVersion: current.version,
                    artifactId: "book-roster",
                    content: roster,
                    sources: [f.source],
                    assets: [],
                    provenance: {
                      runId: publicationId,
                      operationId: callId,
                      evidenceIds: captured.evidenceIds,
                    },
                  });
                  const rosterRevision = await repo.getRevision(
                    p._id,
                    rosterSaved.revisionId!,
                  );
                  assert.deepEqual(rosterRevision.content, {
                    kind: "roster",
                    subjectIds:
                      operation === "cast"
                        ? ["character-v2"]
                        : ["character-v2", "location-v2"],
                  });
                  if (rosterSource)
                    assert.ok(
                      rosterRevision.sources.some(
                        (source) =>
                          fingerprint(source) === fingerprint(rosterSource),
                      ),
                    );
                  rosterSource = {
                    artifactId: "book-roster",
                    revisionId: rosterRevision._id,
                    contentHash: rosterRevision.contentHash,
                  };
                  assert.deepEqual(
                    (captured.resultPayload as typeof childResult).items[0]
                      .proposals[0].content,
                    roster,
                  );
                  if (operation === "cast") {
                    current = await repo.getProduction(p._id);
                    const savedDescription = await repo.appendRevision(p._id, {
                      key: "cast-description",
                      holderId: publicationId,
                      fence: current.fenceCounter,
                      expectedVersion: current.version,
                      artifactId: "character-description",
                      content: description,
                      sources: [f.source],
                      assets: [],
                      provenance: {
                        runId: publicationId,
                        operationId: callId,
                        evidenceIds: captured.evidenceIds,
                      },
                    });
                    assert.deepEqual(
                      (
                        await repo.getRevision(
                          p._id,
                          savedDescription.revisionId!,
                        )
                      ).content,
                      description,
                    );
                  }
                }
                const pageCall = "scoped-page-composer-compose-page-spec";
                const pageWork = await repo.getWork(p._id, pageCall);
                current = await repo.getProduction(p._id);
                await repo.dispatchWork(p._id, {
                  key: "dispatch-page-capacity",
                  holderId: publicationId,
                  fence: current.fenceCounter,
                  expectedVersion: current.version,
                  callId: pageCall,
                  requestHash: pageWork.requestHash,
                });
                const overCapacityPage = {
                  kind: "page-spec" as const,
                  pageId: "page-v2",
                  panels: Array.from(
                    { length: p.creativeConfigSnapshot.maxPanelsPerPage + 1 },
                    (_, i) => ({
                      id: "panel-" + i,
                      noText: true,
                      lettering: [],
                    }),
                  ),
                };
                const publisher = await f.db
                  .collection<AiJob>("aiJobs")
                  .findOne({ _id: publicationId });
                const session = client.startSession();
                try {
                  await session.withTransaction(async () =>
                    observeBookletNodeV2(
                      f.db,
                      publisher!,
                      {
                        ...node,
                        runId: publicationRun,
                        nodeId: "child-page-composer",
                        id: "page-capacity-result",
                        outputs: {
                          json: [
                            {
                              result: JSON.stringify({
                                contractVersion: 2,
                                invocationId: request.invocationId,
                                callId: pageCall,
                                service: "page-composer",
                                operation: "compose",
                                status: "succeeded",
                                items: [
                                  {
                                    itemId: "item-1",
                                    status: "succeeded",
                                    proposals: [
                                      {
                                        kind: "page-spec",
                                        subjectId: "page-v2",
                                        content: overCapacityPage,
                                      },
                                    ],
                                  },
                                ],
                              }),
                            },
                          ],
                        },
                      },
                      session,
                    ),
                  );
                } finally {
                  await session.endSession();
                }
                current = await repo.getProduction(p._id);
                const pageOutcome = await repo.getWork(p._id, pageCall);
                await assert.rejects(
                  repo.appendRevision(p._id, {
                    key: "over-capacity-page",
                    holderId: publicationId,
                    fence: current.fenceCounter,
                    expectedVersion: current.version,
                    artifactId: "page-spec",
                    content: overCapacityPage,
                    sources: [f.source],
                    assets: [],
                    provenance: {
                      runId: publicationId,
                      operationId: pageCall,
                      evidenceIds: pageOutcome.evidenceIds,
                    },
                  }),
                  /purchased panel capacity/,
                );
                assert.equal(
                  await f.db.collection("bookletRevisions").countDocuments({
                    productionId: p._id,
                    "provenance.operationId": pageCall,
                  }),
                  0,
                );
              },
            );
          },
        );
      },
    );
    await t.test(
      "v2 prepaid Run admission preserves funding, versions and saved state across continuation",
      async () => {
        const f = await managerFixture();
        await f.write((m) =>
          f.v2.checkpoint("production-v2", {
            ...m,
            expectedCheckpointVersion: 0,
            state: { pending: { callId: "retained-work" } },
          }),
        );
        await createCreditIndexes(f.db);
        await createConsumptionIndexes(f.db);
        await f.db.collection("consumptionOrders").updateOne(
          { _id: "order-v2" as never },
          {
            $set: {
              "value.terms.allowances": f.order.value.terms.allowances.map(
                (a) => (a.category === "story" ? { ...a, unit: "request" } : a),
              ),
            },
          },
        );
        await grantCredits(f.db, actor.uid, "admission-funding", {
          amount: 500,
          source: "purchase",
          reference: "fixture",
        });
        const lifecycle = bookletLifecycleV2(f.db, actor);
        const paid = await lifecycle.start("production-v2");
        assert.equal(
          (await lifecycle.start("production-v2")).workflowId,
          paid.workflowId,
        );
        const before = await f.v2.getProduction("production-v2");
        const legacy = await f.repo.getProduction("production");
        const context = bookletContext(f.db, actor);
        await assert.rejects(
          context.transaction((session) =>
            context.save(
              { ...before, _id: "production", orderId: "order" },
              legacy.version,
              session,
            ),
          ),
          /production changed/,
        );
        assert.equal(
          (await f.repo.getProduction("production")).documentVersion,
          1,
        );
        const definition = orchestratorSchema.parse({
          id: "booklet-manager-v2",
          name: "Booklet fixture",
          description: "Fake",
          order: 0,
          keyEnv: "DIFY_KEY_TEST",
          enabled: true,
          domainAdapter: { id: "booklet", version: "2" },
          responseMode: "raw-v1",
          legacyInputs: [],
          inputs: [],
          pricing: null,
          recovery: null,
        });
        await f.db.collection("orchestrators").insertOne({
          _id: definition.id as never,
          revision: 1,
          definition,
          validated: true,
          updatedAt: new Date(),
        });
        await bookletDomainV2.own(f.db, actor.uid, "production-v2");
        await assert.rejects(
          bookletDomainV2.own(f.db, "foreign", "production-v2"),
        );
        await assert.rejects(
          bookletDomain.own(f.db, actor.uid, "production-v2"),
        );
        await assert.rejects(
          bookletDomainV2.own(f.db, actor.uid, "production"),
        );
        const session = client.startSession();
        try {
          await assert.rejects(
            session.withTransaction(() =>
              bookletDomainV2.admit(f.db, actor.uid, "production-v2", session),
            ),
            /paid entitlement/,
          );
        } finally {
          await session.endSession();
        }
        const oldMode = process.env.DIFY_MODE;
        process.env.DIFY_MODE = "fake";
        try {
          const input = {
            key: "v2-admission",
            workflowId: paid.workflowId,
            orchestratorId: definition.id,
            configurationRevision: 1,
            inputs: {},
          };
          const [admitted, duplicate] = await Promise.all([
            enqueueBookletRun(f.db, actor, "production-v2", input),
            enqueueBookletRun(f.db, actor, "production-v2", input),
          ]);
          assert.deepEqual(duplicate, admitted);
          assert.deepEqual(
            await enqueueBookletRun(f.db, actor, "production-v2", input),
            admitted,
          );
          const job = await f.db
            .collection("aiJobs")
            .findOne({ _id: admitted.attemptId as never });
          assert.equal(job!.run.target.version, "2");
          assert.equal(job!.reservationId, null);
          assert.equal(job!.credits, 0);
          assert.equal(job!.consumption.orderId, "order-v2");
          await assert.rejects(
            lifecycle.finishRun("production-v2", paid.workflowId),
            /Reconcile/,
          );
          await assert.rejects(
            lifecycle.continue("production-v2", "still-active"),
            /Reconcile/,
          );
          await f.db
            .collection("aiJobs")
            .updateOne(
              { _id: admitted.attemptId as never },
              { $set: { status: "failed", terminationEvidence: "unverified" } },
            );
          await assert.rejects(
            lifecycle.finishRun("production-v2", paid.workflowId),
            /Reconcile/,
          );
          await assert.rejects(
            lifecycle.continue("production-v2", "unverified-termination"),
            /Reconcile/,
          );
          await f.db
            .collection("aiJobs")
            .updateOne(
              { _id: admitted.attemptId as never },
              { $set: { terminationEvidence: "provider-failed" } },
            );
          const [nextFlow, repeatedFlow] = await Promise.all([
            lifecycle.continue("production-v2", "explicit-continuation"),
            lifecycle.continue("production-v2", "explicit-continuation"),
          ]);
          assert.equal(repeatedFlow, nextFlow);
          assert.equal(
            (await f.db
              .collection("consumptionWorkflows")
              .findOne({ _id: paid.workflowId as never }))!.state,
            "finished",
          );
          assert.equal(
            await lifecycle.continue("production-v2", "explicit-continuation"),
            nextFlow,
          );
          await assert.rejects(
            lifecycle.continue("production-v2", "another-unbound-continuation"),
            /Unbound/,
          );
          const successor = await enqueueBookletRun(
            f.db,
            actor,
            "production-v2",
            {
              ...input,
              key: "v2-continuation",
              workflowId: nextFlow,
              predecessorId: admitted.attemptId,
            },
          );
          assert.equal(successor.id, admitted.id);
          assert.equal(
            await lifecycle.continue("production-v2", "explicit-continuation"),
            nextFlow,
          );
          assert.equal(
            (await f.db
              .collection("consumptionWorkflows")
              .findOne({ _id: nextFlow as never }))!.state,
            "active",
          );
          const nextJob = await f.db
            .collection("aiJobs")
            .findOne({ _id: successor.attemptId as never });
          assert.equal(nextJob!.run.attempt, 2);
          assert.equal(nextJob!.credits, 0);
          const activeProduction = await f.v2.getProduction("production-v2");
          const activeRevision = {
            requestId: "active-revision",
            category: "story" as const,
            subjects: [],
            inputHash: fingerprint("premature revision"),
            expectedVersion: activeProduction.version,
          };
          const activeQuote = await lifecycle.quoteRevision(
            "production-v2",
            activeRevision,
          );
          await assert.rejects(
            lifecycle.startRevision(
              "production-v2",
              activeRevision,
              activeQuote.hash,
              activeQuote.credits,
            ),
            /Reconcile/,
          );
          assert.equal(
            await f.db
              .collection("consumptionCharges")
              .countDocuments({ orderId: "order-v2" }),
            1,
          );
          const after = await f.v2.getProduction("production-v2");
          assert.equal(after.documentVersion, 2);
          assert.deepEqual(after.retryPolicy, before.retryPolicy);
          assert.deepEqual(after.checkpoint, before.checkpoint);
          assert.deepEqual(after.subjects, before.subjects);
          assert.equal(after.version, before.version + 3);
          await f.db.collection("aiJobs").updateOne(
            { _id: successor.attemptId as never },
            {
              $set: {
                status: "failed",
                terminationEvidence: "provider-failed",
              },
            },
          );
          const revisionRequest = {
            requestId: "story-revision",
            category: "story" as const,
            subjects: [],
            inputHash: fingerprint("revised brief"),
            expectedVersion: after.version,
          };
          const quote = await lifecycle.quoteRevision(
            "production-v2",
            revisionRequest,
          );
          assert.equal(quote.credits, 0);
          await assert.rejects(
            lifecycle.quoteRevision("production-v2", {
              ...revisionRequest,
              expectedVersion: after.version + 1,
            }),
            /changed/,
          );
          await assert.rejects(
            lifecycle.quoteRevision("production-v2", {
              ...revisionRequest,
              subjects: ["book-subject"],
            }),
            /one round/,
          );
          await assert.rejects(
            lifecycle.startRevision(
              "production-v2",
              revisionRequest,
              quote.hash,
              1,
            ),
            /quote/,
          );
          const revisionFlow = await lifecycle.startRevision(
            "production-v2",
            revisionRequest,
            quote.hash,
            quote.credits,
          );
          assert.equal(
            (await f.db
              .collection("consumptionWorkflows")
              .findOne({ _id: nextFlow as never }))!.state,
            "finished",
          );
          assert.equal(
            await lifecycle.startRevision(
              "production-v2",
              revisionRequest,
              quote.hash,
              quote.credits,
            ),
            revisionFlow,
          );
          assert.equal(
            await lifecycle.continue("production-v2", "explicit-continuation"),
            nextFlow,
          );
          assert.equal(
            (await f.db
              .collection("consumptionOrders")
              .findOne({ _id: "order-v2" as never }))!.activeWorkflow,
            revisionFlow,
          );
          const revised = await f.v2.getProduction("production-v2");
          assert.equal(revised.revisionChargeId, revisionFlow);
          assert.deepEqual(revised.checkpoint, before.checkpoint);
          assert.equal(
            await f.db
              .collection("consumptionAllocations")
              .countDocuments({ orderId: "order-v2" }),
            1,
          );
          await f.db.collection("bookletProductions").updateOne(
            { _id: "production-v2" as never },
            {
              $set: {
                "stageLocks.story": {
                  operationId: "downstream",
                  lockedAt: new Date(),
                  sourceRevisionIds: [],
                },
              },
            },
          );
          await assert.rejects(
            lifecycle.quoteRevision("production-v2", {
              ...revisionRequest,
              requestId: "locked-revision",
              expectedVersion: revised.version,
            }),
            /locked/,
          );
          await f.db
            .collection("orchestrators")
            .updateOne(
              { _id: definition.id as never },
              { $set: { "definition.domainAdapter.version": "1" } },
            );
          await assert.rejects(
            enqueueBookletRun(f.db, actor, "production-v2", {
              ...input,
              key: "wrong-version",
            }),
            /validated booklet/,
          );
        } finally {
          if (oldMode === undefined) delete process.env.DIFY_MODE;
          else process.env.DIFY_MODE = oldMode;
        }
      },
    );
    await t.test(
      "authenticated retry authorization adds exactly one attempt without resetting automatic counters",
      async () => {
        const f = await managerFixture({ paidLlm: 0 });
        await createCreditIndexes(f.db);
        await createConsumptionIndexes(f.db);
        await grantCredits(f.db, actor.uid, "retry-funding", {
          amount: 500,
          source: "purchase",
          reference: "fixture",
        });
        const paid = await bookletLifecycleV2(f.db, actor).start(
            "production-v2",
          ),
          jobId = "retry-manager";
        await f.db.collection("aiJobs").insertOne({
          _id: jobId as never,
          uid: actor.uid,
          status: "running",
          cancelRequested: false,
          runId: crypto.randomUUID(),
          consumption: { orderId: "order-v2", workflowId: paid.workflowId },
          run: {
            retryBaseSeconds: 2,
            retryMaxSeconds: 8,
            target: {
              adapter: "booklet",
              version: "2",
              kind: "booklet-production",
              id: "production-v2",
            },
          },
        });
        await f.db
          .collection("consumptionWorkflows")
          .updateOne({ _id: paid.workflowId as never }, { $set: { jobId } });
        let retryClock = new Date();
        const repo = bookletRepositoryV2(f.db, actor, () => retryClock, {
          atomicMutations: true,
        });
        let ordinal = 0;
        const mutation = async () => {
          const p = await repo.getProduction("production-v2");
          return {
            key: "retry-write-" + ++ordinal,
            holderId: jobId,
            expectedVersion: p.version,
            fence: p.fenceCounter,
          };
        };
        const request = (callId: string) => ({
          contractVersion: 2,
          invocationId: callId,
          callId,
          service: "manuscript",
          operation: "write",
          intent: "create",
          items: [
            {
              itemId: callId,
              targetId: "book-subject",
              input: { instruction: "Keep exact content." },
            },
          ],
          sources: [{ ...f.source, content: f.revision.content }],
          references: [],
          constraints: {},
        });
        const register = (
          callId: string,
          retryOf: string | null,
          m: Mutation,
        ) => {
          const childRequest = request(callId);
          return registerBookletWorkV2(f.db, actor, "production-v2", jobId, m, {
            childRequest,
            requestHash: fingerprint(childRequest),
            targets: ["story-v2"],
            retryOf,
          });
        };
        await register("initial", null, await mutation());
        await repo.dispatchWork("production-v2", {
          ...(await mutation()),
          callId: "initial",
          requestHash: fingerprint(request("initial")),
        });
        await assert.rejects(
          repo.authorizeRetry("production-v2", {
            callId: "initial",
            key: "one-click",
          }),
          /latest confirmed/,
        );
        // Trusted application failure fixture; model text/native timeout cannot set retryable.
        await repo.recordWorkOutcome("production-v2", {
          ...(await mutation()),
          callId: "initial",
          status: "unknown",
          retryable: false,
          evidenceIds: ["trusted-outcome"],
        });
        await assert.rejects(
          repo.authorizeRetry("production-v2", {
            callId: "initial",
            key: "one-click",
          }),
          /latest confirmed/,
        );
        // The observers store an exhausted failure as not retryable (real journey 2):
        // the creator's grant must still be available for it.
        await repo.recordWorkOutcome("production-v2", {
          ...(await mutation()),
          callId: "initial",
          status: "failed",
          retryable: false,
          evidenceIds: ["trusted-outcome"],
        });
        await assert.rejects(
          register("extra", "initial", await mutation()),
          /allowance is exhausted/,
        );
        await assert.rejects(
          bookletRepositoryV2(f.db, {
            ...actor,
            uid: "foreign",
          }).authorizeRetry("production-v2", {
            callId: "initial",
            key: "one-click",
          }),
          /not found/i,
        );
        const value = { callId: "initial", key: "one-click" };
        const [first, repeated] = await Promise.all([
          repo.authorizeRetry("production-v2", value),
          repo.authorizeRetry("production-v2", value),
        ]);
        assert.deepEqual(repeated, first);
        await assert.rejects(
          repo.authorizeRetry("production-v2", { ...value, callId: "extra" }),
          /the retry authorization changed/,
        );
        await assert.rejects(
          repo.authorizeRetry("production-v2", {
            ...value,
            key: "another-click",
          }),
          /latest confirmed/,
        );
        const before = await repo.getProduction("production-v2");
        const nextMutation = await mutation();
        const registered = await register("extra", "initial", nextMutation);
        assert.deepEqual(
          await register("extra", "initial", nextMutation),
          registered,
        );
        assert.equal(
          (await repo.getWork("production-v2", "initial")).retryAuthorization!
            .consumedByCallId,
          "extra",
        );
        assert.equal(
          (await repo.getWork("production-v2", "extra")).retryOrdinal,
          1,
        );
        assert.deepEqual(
          await repo.authorizeRetry("production-v2", value),
          first,
        ); // Receipt replay cannot add another grant.
        assert.equal(
          await f.db
            .collection("auditEvents")
            .countDocuments({ event: "booklet-action-retry-authorized" }),
          1,
        );
        const waiting = await repo.getProduction("production-v2");
        await assert.rejects(
          repo.dispatchWork("production-v2", {
            ...(await mutation()),
            callId: "extra",
            requestHash: fingerprint(request("extra")),
          }),
          /backoff/,
        );
        assert.deepEqual(await repo.getProduction("production-v2"), waiting);
        assert.equal(
          (
            await repo.getWork("production-v2", "extra")
          ).retryNotBefore!.getTime(),
          retryClock.getTime() + 2000,
        );
        retryClock = new Date(retryClock.getTime() + 2000);
        await repo.dispatchWork("production-v2", {
          ...(await mutation()),
          callId: "extra",
          requestHash: fingerprint(request("extra")),
        });
        await repo.recordWorkOutcome("production-v2", {
          ...(await mutation()),
          callId: "extra",
          status: "failed",
          retryable: true,
          retryAfterMs: 60000,
          evidenceIds: ["trusted-outcome"],
        });
        assert.equal(
          (
            await repo.getWork("production-v2", "extra")
          ).retryNotBefore!.getTime(),
          retryClock.getTime() + 8000,
        );
        await assert.rejects(
          register("unapproved", "extra", await mutation()),
          /allowance is exhausted/,
        );
        assert.equal(
          (await repo.getProduction("production-v2")).retryPolicy.paidLlm,
          before.retryPolicy.paidLlm,
        );
        const read = (await readBookletDocumentV2(
          f.db,
          actor,
          "production-v2",
          { kind: "work", id: "initial" },
        )) as { value: Record<string, unknown> };
        assert.equal(JSON.stringify(read).includes("one-click"), false);
        assert.ok(read.value.retryAuthorization);
      },
    );
    await t.test(
      "Continue straight after a stopped step dispatches its retry, and a second stop is not retried (#64, checkpoint 7)",
      async () => {
        const f = await managerFixture({ paidLlm: 2 });
        await createCreditIndexes(f.db);
        await createConsumptionIndexes(f.db);
        await grantCredits(f.db, actor.uid, "stop-funding", {
          amount: 500,
          source: "purchase",
          reference: "fixture",
        });
        const paid = await bookletLifecycleV2(f.db, actor).start(
          "production-v2",
        );
        const limits = {
          imageStepSeconds: 300,
          otherStepSeconds: 180,
          stoppedStepRetries: 1,
          stopBreakerPerHour: 5,
          stoppedStepsWarn: 5,
        };
        // Each Run is its own job: Continue starts a new one after a stop.
        const runJob = async (jobId: string) => {
          await f.db.collection("aiJobs").insertOne({
            _id: jobId as never,
            uid: actor.uid,
            status: "running",
            cancelRequested: false,
            lease: "lease-" + jobId,
            leaseUntil: new Date(Date.now() + 300_000),
            runId: crypto.randomUUID(),
            consumption: { orderId: "order-v2", workflowId: paid.workflowId },
            run: {
              retryBaseSeconds: 2,
              retryMaxSeconds: 8,
              target: {
                adapter: "booklet",
                version: "2",
                kind: "booklet-production",
                id: "production-v2",
              },
            },
          });
          await f.db
            .collection("consumptionWorkflows")
            .updateOne({ _id: paid.workflowId as never }, { $set: { jobId } });
          return (await f.db
            .collection<AiJob>("aiJobs")
            .findOne({ _id: jobId }))!;
        };
        const repo = bookletRepositoryV2(f.db, actor, () => new Date(), {
          atomicMutations: true,
        });
        let ordinal = 0;
        const mutation = async (holderId: string) => {
          const p = await repo.getProduction("production-v2");
          return {
            key: "stop-write-" + ++ordinal,
            holderId,
            expectedVersion: p.version,
            fence: p.fenceCounter,
          };
        };
        const request = (callId: string) => ({
          contractVersion: 2,
          invocationId: callId,
          callId,
          service: "manuscript",
          operation: "write",
          intent: "create",
          items: [
            {
              itemId: callId,
              targetId: "book-subject",
              input: { instruction: "Keep exact content." },
            },
          ],
          sources: [{ ...f.source, content: f.revision.content }],
          references: [],
          constraints: {},
        });
        const start = async (
          jobId: string,
          callId: string,
          retryOf: string | null,
        ) => {
          const childRequest = request(callId);
          await registerBookletWorkV2(
            f.db,
            actor,
            "production-v2",
            jobId,
            await mutation(jobId),
            {
              childRequest,
              requestHash: fingerprint(childRequest),
              targets: ["story-v2"],
              retryOf,
            },
          );
          await repo.dispatchWork("production-v2", {
            ...(await mutation(jobId)),
            callId,
            requestHash: fingerprint(childRequest),
          });
          const dispatched = await repo.getWork("production-v2", callId);
          assert.equal(dispatched.status, "dispatching");
          assert.ok(dispatched.dispatchedAt);
          // The specialist node started over three minutes ago.
          await f.db.collection("bookletWork").updateOne(
            { callId },
            {
              $set: {
                nodeExecutionId: "node-" + callId,
                nodeStartedAt: new Date(Date.now() - 181_000),
              },
            },
          );
        };
        const first = await runJob("stop-run-1");
        await start(first._id, "first", null);
        assert.equal(await checkBookletSteps(f.db, first, limits), true);
        const stopped = await repo.getWork("production-v2", "first");
        assert.equal(stopped.status, "failed");
        assert.equal(stopped.retryable, true);
        assert.equal(stopped.stop?.end, undefined);
        // Continue at once: the retry dispatches under a new callId with no backoff,
        // while the first call's end is still unknown.
        const second = await runJob("stop-run-2");
        // A retry under the failed work's own callId is refused, naming the fix.
        const sameCall = request("first");
        await assert.rejects(
          registerBookletWorkV2(
            f.db,
            actor,
            "production-v2",
            second._id,
            await mutation(second._id),
            {
              childRequest: sameCall,
              requestHash: fingerprint(sameCall),
              targets: ["story-v2"],
              retryOf: null,
            },
          ),
          /Use a new callId for the retry: first already names the failed manuscript work/,
        );
        // Sent without retryOf: the same request as failed work is its retry.
        await start(second._id, "second", null);
        const retry = await repo.getWork("production-v2", "second");
        assert.equal(retry.retryOrdinal, 1);
        assert.equal(retry.retryOf, "first");
        assert.equal(
          (await repo.getWork("production-v2", "first")).stop?.end,
          undefined,
        );
        // The retry is stopped too: not tried a third time, though paidLlm allows it.
        assert.equal(await checkBookletSteps(f.db, second, limits), true);
        assert.equal(
          (await repo.getWork("production-v2", "second")).retryable,
          false,
        );
        const third = await runJob("stop-run-3");
        const childRequest = request("third");
        await assert.rejects(
          registerBookletWorkV2(
            f.db,
            actor,
            "production-v2",
            third._id,
            await mutation(third._id),
            {
              childRequest,
              requestHash: fingerprint(childRequest),
              targets: ["story-v2"],
              retryOf: "second",
            },
          ),
          /Reconcile existing work, or reuse it/,
        );
        // A changed request is new work, whatever retryOf names, here work already
        // retried (staging 2026-12-21, run 87df544c paused on the refusal).
        const changed = {
          ...childRequest,
          items: [
            {
              ...childRequest.items[0],
              input: { instruction: "Use the current story." },
            },
          ],
        };
        await registerBookletWorkV2(
          f.db,
          actor,
          "production-v2",
          third._id,
          await mutation(third._id),
          {
            childRequest: changed,
            requestHash: fingerprint(changed),
            targets: ["story-v2"],
            retryOf: "first",
          },
        );
        const fresh = await repo.getWork("production-v2", "third");
        assert.equal(fresh.retryOf, null);
        assert.equal(fresh.retryOrdinal, 0);
      },
    );
    await t.test(
      "worker readback is bounded, leased and preserves unresolved liability after stopping",
      async () => {
        const f = await managerFixture(),
          now = new Date();
        const production = await f.v2.getProduction("production-v2");
        const nativeId = crypto.randomUUID(),
          workflowId = crypto.randomUUID();
        const job = {
          _id: "readback-manager",
          uid: actor.uid,
          status: "cancelled",
          cancelRequested: true,
          runId: nativeId,
          execution: { runId: nativeId, workflowId, status: "stopped" },
          reviewAfter: new Date(now.getTime() + 3600000),
          run: {
            logicalId: "readback-logical",
            target: {
              adapter: "booklet",
              version: "2",
              kind: "booklet-production",
              id: production._id,
            },
            orchestrator: { workflowId },
            retryBaseSeconds: 2,
            retryMaxSeconds: 60,
            pollSeconds: 5,
          },
        };
        await f.db.collection("aiJobs").insertOne(job as never);
        // Admission revocation/cancellation must not prevent retaining already paid results.
        await f.db
          .collection("consumptionOrders")
          .updateOne(
            { _id: production.orderId as never },
            { $set: { "value.state": "revoked" } },
          );
        const records = f.db.collection("bookletWork");
        const seed = async (callId: string) => {
          const request = {
            invocationId: callId,
            callId,
            service: "manuscript",
            operation: "write",
            items: [{ itemId: "only" }],
          };
          const row = workV2Schema.parse({
            _id: fingerprint(callId),
            documentVersion: 2,
            ownerId: actor.uid,
            productionId: production._id,
            callId,
            runId: job._id,
            actionKey: fingerprint(["action", callId]),
            requestHash: fingerprint(request),
            requestPayload: request,
            service: "manuscript",
            operation: "write",
            category: "paidLlm",
            targetIds: ["story-v2"],
            sources: [f.source],
            status: "dispatching",
            retryOrdinal: 0,
            correctionRootId: fingerprint(["root", callId]),
            retryable: false,
            evidenceIds: [],
            createdAt: now,
            updatedAt: now,
          });
          await records.insertOne(row as never);
          return row;
        };
        const read = async (callId: string) =>
          (await records.findOne({ callId }))!;
        const execution: ProviderExecution = {
          runId: nativeId,
          workflowId,
          status: "running",
          outputs: null,
          usage: {
            scope: "execution",
            id: nativeId,
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            elapsedMs: null,
            cost: null,
          },
        };
        let reads = 0;
        const failure = {
          execution: async () => {
            reads++;
            return { kind: "unknown" as const, failure: "timeout" as const };
          },
        };
        assert.equal(
          await reconcileOneBookletWorkV2(f.db, now, failure),
          false,
        );
        await seed("exhaust");
        assert.equal(await reconcileOneBookletWorkV2(f.db, now, failure), true);
        assert.equal((await read("exhaust")).reconciliation.failedReads, 1);
        assert.ok(
          (await read("exhaust")).reconciliation.nextAt.getTime() >=
            now.getTime() + 2000,
        );
        assert.equal(
          await reconcileOneBookletWorkV2(f.db, now, failure),
          false,
        );
        // A successful active read does not reset the episode's previous failure count.
        await reconcileOneBookletWorkV2(
          f.db,
          (await read("exhaust")).reconciliation.nextAt,
          {
            execution: async () => ({ kind: "ok", value: execution }),
            trace: async () => [],
          },
        );
        assert.equal((await read("exhaust")).reconciliation.failedReads, 1);
        for (let n = 2; n <= 4; n++) {
          const eligible = (await read("exhaust")).reconciliation.nextAt;
          await reconcileOneBookletWorkV2(
            f.db,
            eligible,
            n === 2
              ? {
                  execution: async () => {
                    reads++;
                    return {
                      kind: "rejected",
                      failure: "rate-limit",
                      retryAfterMs: 1000000,
                    };
                  },
                }
              : failure,
          );
          assert.equal((await read("exhaust")).reconciliation.failedReads, n);
          if (n === 2)
            assert.equal(
              (await read("exhaust")).reconciliation.nextAt.getTime() -
                eligible.getTime(),
              60000,
            );
        }
        const exhausted = await read("exhaust");
        assert.equal(reads, 4);
        assert.equal(exhausted.reconciliation.nextAt, null);
        assert.equal(exhausted.reconciliation.reason, "read_retries_exhausted");
        assert.equal(exhausted.status, "dispatching");
        assert.equal(exhausted.retryable, false);
        assert.equal(
          await reconcileOneBookletWorkV2(
            f.db,
            new Date(now.getTime() + 60000),
            failure,
          ),
          false,
        );
        const late = await seed("late");
        const result = {
          contractVersion: 2,
          invocationId: late.callId,
          callId: late.callId,
          service: "manuscript",
          operation: "write",
          status: "succeeded",
          items: [
            {
              itemId: "only",
              status: "succeeded",
              exact: "  e\u0301 مرحبا 😀\n",
            },
          ],
        };
        const node: ProviderNodeObservation = {
          runId: nativeId,
          id: "late-node",
          nodeId: "child-manuscript",
          nodeType: "tool",
          status: "succeeded",
          retryIndex: null,
          iterationId: null,
          loopId: null,
          outputs: { result: JSON.stringify(result) },
          outputsTruncated: false,
          error: null,
          executionMetadata: null,
        };
        let release!: () => void, started!: () => void;
        const waiting = new Promise<void>((resolve) => {
          release = resolve;
        });
        const claimed = new Promise<void>((resolve) => {
          started = resolve;
        });
        const first = reconcileOneBookletWorkV2(f.db, now, {
          execution: async () => {
            started();
            await waiting;
            return { kind: "ok", value: { ...execution, status: "stopped" } };
          },
          trace: async () => [
            {
              type: "node-observation",
              node: {
                ...node,
                id: "another-call",
                outputs: {
                  result: JSON.stringify({
                    ...result,
                    invocationId: "exhaust",
                    callId: "exhaust",
                  }),
                },
              },
            },
            { type: "node-observation", node },
          ],
        });
        await claimed;
        try {
          assert.equal(
            await reconcileOneBookletWorkV2(f.db, now, failure),
            false,
          );
        } finally {
          release();
        }
        await first;
        const retained = await read("late");
        assert.deepEqual(retained.resultPayload, result);
        assert.equal((await read("exhaust")).resultPayload, undefined); // This pass owns only its selected call.
        assert.equal(retained.reconciliation.reason, "result_retained");
        assert.equal(retained.reconciliation.nextAt, null);
        assert.equal(await records.countDocuments(), 2); // No retry/successor action was created.
        assert.deepEqual(
          await f.db.collection("aiJobs").findOne({ _id: job._id as never }),
          job,
        );
        assert.equal(
          (await f.v2.getProduction(production._id)).version,
          production.version,
        );
        // Evidence names the row's own operation, not its call ID (#64).
        const operation = workEvidenceOperation(
          exhausted as unknown as { _id: string },
          String(exhausted.runId),
        );
        assert.equal(
          await f.db
            .collection("executionEvidence")
            .countDocuments({ operationId: operation }),
          5,
        );
        assert.equal(
          await f.db
            .collection("executionEvidence")
            .countDocuments({ operationId: "exhaust" }),
          0,
        );
        // A stale worker cannot retain a result after losing its short readback claim.
        const stale = await seed("stale");
        await reconcileOneBookletWorkV2(f.db, now, {
          execution: async () => {
            await records.updateOne(
              { _id: stale._id as never },
              { $set: { "reconciliation.leaseUntil": new Date(0) } },
            );
            return { kind: "ok", value: execution };
          },
          trace: async () => [
            {
              type: "node-observation",
              node: {
                ...node,
                outputs: {
                  result: JSON.stringify({
                    ...result,
                    invocationId: stale.callId,
                    callId: stale.callId,
                  }),
                },
              },
            },
          ],
        });
        assert.equal((await read("stale")).resultPayload, undefined);
        const staleResult = {
          ...result,
          invocationId: stale.callId,
          callId: stale.callId,
        };
        await reconcileOneBookletWorkV2(f.db, now, {
          execution: async () => ({ kind: "ok", value: execution }),
          trace: async () => [
            {
              type: "node-observation",
              node: {
                ...node,
                id: "stale-node",
                outputs: { result: JSON.stringify(staleResult) },
              },
            },
          ],
        });
        assert.deepEqual((await read("stale")).resultPayload, staleResult);
        assert.equal((await read("stale")).reconciliation.leaseId, null);
        await seed("credentials");
        await reconcileOneBookletWorkV2(f.db, now, {
          execution: async () => ({
            kind: "rejected",
            failure: "authentication",
          }),
        });
        assert.equal(
          (await read("credentials")).reconciliation.reason,
          "read_non_retriable",
        );
        assert.equal((await read("credentials")).reconciliation.nextAt, null);
        await seed("deadline");
        await f.db
          .collection("aiJobs")
          .updateOne(
            { _id: job._id as never },
            { $set: { reviewAfter: new Date(now.getTime() - 1) } },
          );
        await reconcileOneBookletWorkV2(f.db, now, failure);
        assert.equal(
          (await read("deadline")).reconciliation.reason,
          "reconciliation_deadline",
        );
        const missing = await seed("missing-identity");
        await records.updateOne(
          { _id: missing._id as never },
          { $set: { runId: "missing-manager" } },
        );
        await reconcileOneBookletWorkV2(f.db, now, failure);
        assert.equal(
          (await read("missing-identity")).reconciliation.reason,
          "native_identity_pending",
        );
        assert.equal(
          (await read("missing-identity")).reconciliation.nextAt,
          null,
        );
        assert.equal(reads, 4); // Deadline handling performs no provider request.
        // Explicit trusted readback can still retain a late result after automatic
        // checks exhaust, without granting or resetting an action retry allowance.
        const exhaustedResult = {
          ...result,
          invocationId: "exhaust",
          callId: "exhaust",
        };
        await reconcileBookletWorkV2(
          f.db,
          actor,
          production._id,
          "exhaust",
          AbortSignal.timeout(5000),
          {
            execution: async () => ({ kind: "ok", value: execution }),
            trace: async () => [
              {
                type: "node-observation",
                node: {
                  ...node,
                  id: "exhausted-late",
                  outputs: { result: JSON.stringify(exhaustedResult) },
                },
              },
            ],
          },
        );
        assert.deepEqual(
          (await read("exhaust")).resultPayload,
          exhaustedResult,
        );
        assert.equal((await read("exhaust")).reconciliation.failedReads, 4);
        assert.equal((await read("exhaust")).retryable, false);
        await f.db
          .collection("aiJobs")
          .updateOne(
            { _id: job._id as never },
            { $set: { reviewAfter: job.reviewAfter } },
          );
        await f.db
          .collection("bookletProductions")
          .updateOne(
            { _id: production._id as never },
            { $set: { "retryPolicy.nonPaid": 0 } },
          );
        await seed("no-read-retries");
        await reconcileOneBookletWorkV2(f.db, now, failure);
        assert.equal(
          (await read("no-read-retries")).reconciliation.failedReads,
          1,
        );
        assert.equal(
          (await read("no-read-retries")).reconciliation.nextAt,
          null,
        );
        assert.equal(reads, 5);
        assert.equal(
          bookletsServerExtension.reconcile,
          reconcileOneBookletWorkV2,
        );
      },
    );
    await t.test(
      "a dispatch its ended Run never started is released on the second readback (#64, question l)",
      async () => {
        const f = await managerFixture(),
          now = new Date();
        const production = await f.v2.getProduction("production-v2");
        const nativeId = crypto.randomUUID(),
          workflowId = crypto.randomUUID();
        const job = {
          _id: "unstarted-manager",
          uid: actor.uid,
          status: "paused",
          cancelRequested: false,
          runId: nativeId,
          reviewAfter: new Date(now.getTime() + 3600000),
          run: {
            logicalId: "unstarted-logical",
            target: {
              adapter: "booklet",
              version: "2",
              kind: "booklet-production",
              id: production._id,
            },
            orchestrator: { workflowId },
            retryBaseSeconds: 2,
            retryMaxSeconds: 60,
            pollSeconds: 5,
          },
        };
        await f.db.collection("aiJobs").insertOne(job as never);
        const records = f.db.collection("bookletWork");
        const seed = async (
          callId: string,
          extra: Record<string, unknown> = {},
        ) => {
          const request = {
            invocationId: callId,
            callId,
            service: "manuscript",
            operation: "write",
            items: [{ itemId: "only" }],
          };
          await records.insertOne(
            workV2Schema.parse({
              _id: fingerprint(callId),
              documentVersion: 2,
              ownerId: actor.uid,
              productionId: production._id,
              callId,
              runId: job._id,
              actionKey: fingerprint(["action", callId]),
              requestHash: fingerprint(request),
              requestPayload: request,
              service: "manuscript",
              operation: "write",
              category: "paidLlm",
              targetIds: ["story-v2"],
              sources: [f.source],
              status: "dispatching",
              retryOrdinal: 0,
              correctionRootId: fingerprint(["root", callId]),
              retryable: false,
              evidenceIds: [],
              createdAt: now,
              updatedAt: now,
              ...extra,
            }) as never,
          );
        };
        const read = async (callId: string) =>
          workV2Schema.parse(await records.findOne({ callId }));
        // An earlier call of the same service started in this Run; its readback is not due.
        await seed("started", {
          nodeExecutionId: "started-node",
          nodeStartedAt: now,
          reconciliation: {
            nextAt: null,
            failedReads: 0,
            leaseId: null,
            leaseUntil: new Date(0),
            reason: "child_result_pending",
          },
        });
        await seed("never");
        const node: ProviderNodeObservation = {
          runId: nativeId,
          id: "started-node",
          nodeId: "child-manuscript",
          nodeType: "tool",
          status: "running",
          retryIndex: null,
          iterationId: null,
          loopId: null,
          outputs: null,
          outputsTruncated: null,
          error: null,
          executionMetadata: null,
        };
        const pass = async (
          at: Date,
          status: ProviderExecution["status"],
          nodes: ProviderNodeObservation[],
        ) =>
          reconcileOneBookletWorkV2(f.db, at, {
            execution: async () => ({
              kind: "ok",
              value: {
                runId: nativeId,
                workflowId,
                status,
                outputs: null,
                usage: {
                  scope: "execution",
                  id: nativeId,
                  inputTokens: null,
                  outputTokens: null,
                  totalTokens: null,
                  elapsedMs: null,
                  cost: null,
                },
              },
            }),
            trace: async () =>
              nodes.map((observed) => ({
                type: "node-observation" as const,
                node: observed,
              })),
          });
        const due = async () => (await read("never")).reconciliation!.nextAt!;
        // A Run that still runs may yet start it.
        assert.equal(await pass(now, "running", [node]), true);
        assert.equal(
          (await read("never")).reconciliation?.reason,
          "child_result_pending",
        );
        // Ended, and every node is another row's: read once more, then released.
        await pass(await due(), "stopped", [node]);
        const seen = await read("never");
        assert.equal(seen.status, "dispatching");
        assert.equal(seen.reconciliation?.reason, "child_not_started");
        assert.ok(seen.reconciliation?.nextAt);
        await pass(await due(), "stopped", [node]);
        const released = await read("never");
        assert.equal(released.status, "failed");
        assert.equal(
          released.failureReason,
          "The step never started: its Run ended before the specialist ran.",
        );
        assert.equal(
          released.retryable,
          released.retryOrdinal <
            (await f.v2.getProduction(production._id)).retryPolicy.paidLlm,
        );
        assert.equal(released.reconciliation?.nextAt, null);
        assert.equal(released.resultPayload, undefined);
        // An ended Run with a node no row has may be this call's: it counts as started.
        await seed("maybe");
        for (let n = 0; n < 2; n++)
          await pass(now, "stopped", [node, { ...node, id: "unknown-node" }]);
        const maybe = await read("maybe");
        assert.equal(maybe.status, "dispatching");
        assert.equal(maybe.nodeExecutionId, "unknown-node");
        // The started call is untouched, and nothing new was dispatched.
        assert.equal((await read("started")).status, "dispatching");
        assert.equal(await records.countDocuments(), 3);
        assert.equal(
          (await f.v2.getProduction(production._id)).version,
          production.version,
        );
      },
    );
    await t.test(
      "v2 work state preserves unknown outcomes and enforces retries across runs",
      async () => {
        const f = await managerFixture();
        const registration = {
          callId: "call-0",
          runId: "run-1",
          actionKey: fingerprint("same-action"),
          requestHash: fingerprint("request-0"),
          service: "manuscript" as const,
          operation: "write",
          category: "paidLlm" as const,
          targetIds: ["story-v2"],
          sources: [f.source],
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...registration }),
        );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: registration.callId,
            requestHash: registration.requestHash,
          }),
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.dispatchWork("production-v2", {
              ...m,
              callId: registration.callId,
              requestHash: registration.requestHash,
            }),
          ),
          /already dispatched/,
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: "call-0",
            status: "unknown",
            retryable: false,
            evidenceIds: ["timeout-evidence"],
          }),
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...registration,
              callId: "unsafe-replay",
              retryOf: "call-0",
              runId: "new-run",
            }),
          ),
          /[Rr]econcile/,
        );
        assert.equal(
          (
            await bookletRepositoryV2(f.db, actor, f.now).getWork(
              "production-v2",
              "call-0",
            )
          ).status,
          "unknown",
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: "call-0",
            status: "failed",
            retryable: true,
            evidenceIds: ["confirmed-failure"],
          }),
        );
        for (let n = 1; n <= 2; n++) {
          const retry = {
            ...registration,
            callId: "call-" + n,
            retryOf: "call-" + (n - 1),
            runId: "run-" + (n + 1),
            requestHash: fingerprint("request-" + n),
          };
          await f.write((m) =>
            f.v2.registerWork("production-v2", { ...m, ...retry }),
          );
          const previous = await f.v2.getWork("production-v2", retry.retryOf);
          assert.equal(
            (
              await f.v2.getWork("production-v2", retry.callId)
            ).retryNotBefore!.getTime(),
            previous.updatedAt.getTime() + 2 ** n * 1000,
          );
          f.advance(10000);
          await f.write((m) =>
            f.v2.dispatchWork("production-v2", {
              ...m,
              callId: retry.callId,
              requestHash: retry.requestHash,
            }),
          );
          await f.write((m) =>
            f.v2.recordWorkOutcome("production-v2", {
              ...m,
              callId: retry.callId,
              status: "failed",
              retryable: true,
              evidenceIds: ["failure-" + n],
            }),
          );
        }
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...registration,
              callId: "exhausted",
              retryOf: "call-2",
              runId: "fresh-run",
            }),
          ),
          /allowance is exhausted/,
        );
        assert.equal(await f.db.collection("bookletWork").countDocuments(), 3);
        assert.equal(
          (await f.v2.getWork("production-v2", "call-2")).retryOrdinal,
          2,
        );
        assert.deepEqual(
          (await f.v2.getWork("production-v2", "call-0")).evidenceIds,
          ["timeout-evidence", "confirmed-failure"],
        );
        await assert.rejects(
          bookletRepositoryV2(
            f.db,
            { uid: "other", authTime: 1 },
            f.now,
          ).getWork("production-v2", "call-0"),
        );
        const image = {
          ...registration,
          callId: "image",
          actionKey: fingerprint("image-action"),
          service: "image-executor" as const,
          operation: "generate",
          category: "paidImage" as const,
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...image }),
        );
        await acceptSaved(f.db);
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: image.callId,
            requestHash: image.requestHash,
          }),
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: image.callId,
            status: "failed",
            retryable: true,
            evidenceIds: ["image-failure"],
          }),
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...image,
              callId: "image-retry",
              retryOf: "image",
            }),
          ),
          /allowance is exhausted/,
        );
        const nonPaid = {
          ...registration,
          callId: "local-0",
          actionKey: fingerprint("local-action"),
          service: "image-executor" as const,
          operation: "prepare",
          category: "nonPaid" as const,
        };
        for (let n = 0; n <= 3; n++) {
          const callId = "local-" + n;
          await f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...nonPaid,
              callId,
              retryOf: n ? "local-" + (n - 1) : null,
            }),
          );
          if (n) f.advance(10000);
          await f.write((m) =>
            f.v2.dispatchWork("production-v2", {
              ...m,
              callId,
              requestHash: nonPaid.requestHash,
            }),
          );
          await f.write((m) =>
            f.v2.recordWorkOutcome("production-v2", {
              ...m,
              callId,
              status: "failed",
              retryable: true,
              evidenceIds: ["local-failure-" + n],
            }),
          );
        }
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...nonPaid,
              callId: "local-4",
              retryOf: "local-3",
            }),
          ),
          /allowance is exhausted/,
        );
        assert.equal(
          (await f.v2.getWork("production-v2", "local-3")).retryOrdinal,
          3,
        );
      },
    );
    await t.test(
      "duplicate succeeded non-reviewer work warns not to repeat and names accepted current targets (#271)",
      async () => {
        const f = await managerFixture();
        const work = {
          callId: "prep-once",
          runId: "run-1",
          actionKey: fingerprint("prep-once-action"),
          requestHash: fingerprint("prep-once-request"),
          service: "image-executor" as const,
          operation: "prepare",
          category: "nonPaid" as const,
          targetIds: ["story-v2"],
          sources: [f.source],
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...work }),
        );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: work.callId,
            requestHash: work.requestHash,
          }),
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: work.callId,
            status: "succeeded",
            retryable: false,
            evidenceIds: ["prep-done"],
          }),
        );
        // Unsaved succeeded call (even when an older revision is accepted & current): must say save first!
        await f.db.collection("bookletProductions").updateOne(
          { _id: "production-v2" as never },
          {
            $set: {
              "subjects.$[].artifacts.$[a].acceptedRevisionId":
                f.source.revisionId,
              "subjects.$[].artifacts.$[a].currentRevisionId":
                f.source.revisionId,
            },
          },
          { arrayFilters: [{ "a.id": "story-v2" }] },
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...work,
              callId: "prep-unsaved",
            }),
          ),
          (err: unknown) => {
            const msg = String((err as Error)?.message ?? "");
            assert.match(
              msg,
              /Save the existing result first: prep-once \(succeeded\) has no saved revision yet; do not repeat this request\./,
            );
            assert.doesNotMatch(msg, /Continue|read_document/);
            return true;
          },
        );
        // Saved revision from prep-once, not yet accepted -> review/acceptance wording.
        await f.db
          .collection("bookletRevisions")
          .updateOne(
            { _id: f.source.revisionId as never },
            { $set: { "provenance.operationId": "prep-once" } },
          );
        await f.db.collection("bookletProductions").updateOne(
          { _id: "production-v2" as never },
          {
            $set: {
              "subjects.$[].artifacts.$[a].acceptedRevisionId": null,
              "subjects.$[].artifacts.$[a].currentRevisionId":
                f.source.revisionId,
            },
          },
          { arrayFilters: [{ "a.id": "story-v2" }] },
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...work,
              callId: "prep-twice",
            }),
          ),
          (err: unknown) => {
            const msg = String((err as Error)?.message ?? "");
            assert.match(
              msg,
              /Review or accept the existing result: prep-once \(succeeded\) already ran for story-v2, not yet accepted; do not repeat this request\./,
            );
            assert.doesNotMatch(msg, /read_document|Continue/);
            return true;
          },
        );
        // Normal revise on top of an older accepted revision (v1 accepted, v2 saved from prep-once, not yet accepted) -> pending, NOT replaced!
        const oldRev = (await f.db
          .collection("bookletRevisions")
          .findOne({ _id: f.source.revisionId as never }))!;
        const oldOrdinal = Number(oldRev.ordinal ?? 1);
        await f.db.collection("bookletRevisions").insertOne({
          ...oldRev,
          _id: "older-accepted-rev" as never,
          ordinal: oldOrdinal - 1,
          provenance: { ...oldRev.provenance, operationId: "older-op" },
        });
        await f.db.collection("bookletProductions").updateOne(
          { _id: "production-v2" as never },
          {
            $set: {
              "subjects.$[].artifacts.$[a].acceptedRevisionId":
                "older-accepted-rev",
              "subjects.$[].artifacts.$[a].currentRevisionId":
                f.source.revisionId,
            },
          },
          { arrayFilters: [{ "a.id": "story-v2" }] },
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...work,
              callId: "prep-revise-pending",
            }),
          ),
          (err: unknown) => {
            const msg = String((err as Error)?.message ?? "");
            assert.match(
              msg,
              /Review or accept the existing result: prep-once \(succeeded\) already ran for story-v2, not yet accepted; do not repeat this request\./,
            );
            assert.doesNotMatch(msg, /replaced by newer accepted/);
            return true;
          },
        );
        // Saved revision from prep-once, later replaced by a strictly newer accepted revision -> says replaced, not "not yet accepted".
        await f.db.collection("bookletRevisions").insertOne({
          ...oldRev,
          _id: "newer-rev-id" as never,
          ordinal: oldOrdinal + 1,
          provenance: { ...oldRev.provenance, operationId: "newer-op" },
        });
        await f.db.collection("bookletProductions").updateOne(
          { _id: "production-v2" as never },
          {
            $set: {
              "subjects.$[].artifacts.$[a].acceptedRevisionId": "newer-rev-id",
              "subjects.$[].artifacts.$[a].currentRevisionId": "newer-rev-id",
            },
          },
          { arrayFilters: [{ "a.id": "story-v2" }] },
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...work,
              callId: "prep-replaced",
            }),
          ),
          (err: unknown) => {
            const msg = String((err as Error)?.message ?? "");
            assert.match(
              msg,
              /Continue to the next open step: prep-once \(succeeded\) already ran, and replaced by newer accepted: story-v2\./,
            );
            assert.doesNotMatch(msg, /not yet accepted/);
            return true;
          },
        );
        // Accepted current version FROM prep-once -> safe to say "Continue to the next open step".
        await f.db.collection("bookletProductions").updateOne(
          { _id: "production-v2" as never },
          {
            $set: {
              "subjects.$[].artifacts.$[a].acceptedRevisionId":
                f.source.revisionId,
              "subjects.$[].artifacts.$[a].currentRevisionId":
                f.source.revisionId,
            },
          },
          { arrayFilters: [{ "a.id": "story-v2" }] },
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...work,
              callId: "prep-thrice",
            }),
          ),
          (err: unknown) => {
            const msg = String((err as Error)?.message ?? "");
            assert.match(
              msg,
              /Continue to the next open step: prep-once \(succeeded\) already ran, and story-v2 already has an accepted current version from it\./,
            );
            assert.doesNotMatch(msg, /read_document/);
            return true;
          },
        );
        // Partial work: warns not to repeat the whole request and tells caller to send only unfinished targets.
        const part = {
          ...work,
          callId: "part-once",
          actionKey: fingerprint("part-once-action"),
          requestHash: fingerprint("part-once-request"),
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...part }),
        );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: part.callId,
            requestHash: part.requestHash,
          }),
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: part.callId,
            status: "partial",
            retryable: false,
            evidenceIds: ["part-done"],
          }),
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...part,
              callId: "part-twice",
            }),
          ),
          (err: unknown) => {
            const msg = String((err as Error)?.message ?? "");
            assert.match(
              msg,
              /Send new work for unfinished targets only: part-once \(partial\) already ran and has unfinished items; do not repeat the whole request\./,
            );
            assert.doesNotMatch(msg, /Move on|read_document/);
            return true;
          },
        );
      },
    );
    await t.test(
      "correction allowances survive invocation changes and exclude technical retries",
      async () => {
        const f = await managerFixture();
        const initial = {
          callId: "initial",
          runId: "run-initial",
          actionKey: fingerprint("initial"),
          requestHash: fingerprint("initial-request"),
          service: "manuscript" as const,
          operation: "write",
          category: "paidLlm" as const,
          targetIds: ["story-v2", "book-subject"],
          sources: [f.source],
        };
        async function dispatch(
          registration: Omit<
            Parameters<typeof f.v2.registerWork>[1],
            keyof Mutation
          >,
        ) {
          await f.write((m) =>
            f.v2.registerWork("production-v2", { ...m, ...registration }),
          );
          await f.write((m) =>
            f.v2.dispatchWork("production-v2", {
              ...m,
              callId: registration.callId,
              requestHash: registration.requestHash,
            }),
          );
        }
        async function outcome(
          callId: string,
          status: "succeeded" | "failed",
          retryable = false,
        ) {
          await f.write((m) =>
            f.v2.recordWorkOutcome("production-v2", {
              ...m,
              callId,
              status,
              retryable,
              evidenceIds: ["observed-" + callId],
            }),
          );
        }
        await dispatch(initial);
        await outcome(initial.callId, "succeeded");
        const rootId = (await f.v2.getWork("production-v2", initial.callId))
          .correctionRootId;
        const disguised = {
          ...initial,
          callId: "disguised-initial",
          actionKey: fingerprint("disguised-initial"),
          requestHash: fingerprint("changed-creative-request"),
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...disguised }),
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.dispatchWork("production-v2", {
              ...m,
              callId: disguised.callId,
              requestHash: disguised.requestHash,
            }),
          ),
          /Add correction metadata/,
        );
        // Work already made and accepted is done: the refusal says to go on, not to add
        // correction metadata (staging 2026-12-21: a creator's change, revised and
        // accepted, was sent again and the Manager paused on the refusal).
        const live = await f.v2.getProduction("production-v2");
        const accepted = (subjects: typeof live.subjects, id: string | null) =>
          subjects.map((s) => ({
            ...s,
            artifacts: s.artifacts.map((a) =>
              a.id === "story-v2"
                ? {
                    ...a,
                    currentRevisionId: id ?? a.currentRevisionId,
                    acceptedRevisionId: id ?? a.acceptedRevisionId,
                  }
                : a,
            ),
          }));
        const setSubjects = (subjects: unknown) =>
          f.db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production-v2" as never },
              { $set: { subjects } },
            );
        await setSubjects(accepted(live.subjects, "accepted-story-fixture"));
        try {
          await assert.rejects(
            f.write((m) =>
              f.v2.dispatchWork("production-v2", {
                ...m,
                callId: disguised.callId,
                requestHash: disguised.requestHash,
              }),
            ),
            /Go on with the next step: initial already made this work and it is accepted\./,
          );
          // A failed attempt whose retry made the work is answered by the retry: naming the
          // failure asked for a finding that cannot exist, and the book paused (#251,
          // staging 2026-12-27, compose-pages-after-sam-change).
          const sendAgain = () =>
            f.write((m) =>
              f.v2.dispatchWork("production-v2", {
                ...m,
                callId: disguised.callId,
                requestHash: disguised.requestHash,
              }),
            );
          const works = f.db.collection("bookletWork");
          const first = (await works.findOne({ callId: initial.callId }))!;
          const retried = {
            ...first,
            _id: "initial-retried" as never,
            callId: "initial-retried",
            actionKey: fingerprint("initial-retried"),
            retryOrdinal: 1,
            createdAt: new Date(first.createdAt.getTime() + 1000),
          };
          const failure = { items: [], reason: "contract" };
          try {
            await works.updateOne(
              { _id: first._id },
              { $set: { status: "failed", resultPayload: failure } },
            );
            await assert.rejects(
              sendAgain(),
              /Add correction metadata: .* by initial \(failed\)/,
            );
            await works.insertOne(retried);
            await assert.rejects(
              sendAgain(),
              /Go on with the next step: initial-retried already made this work/,
            );
            // Work made before the failure, or for only some of the targets, is no answer.
            for (const change of [
              { createdAt: new Date(first.createdAt.getTime() - 1000) },
              { targetIds: ["story-v2"] },
            ]) {
              await works.updateOne({ _id: retried._id }, { $set: change });
              await assert.rejects(
                sendAgain(),
                /Add correction metadata: .* by initial \(failed\)/,
              );
              await works.replaceOne({ _id: retried._id }, retried);
            }
          } finally {
            await works.deleteOne({ _id: retried._id });
            await works.replaceOne({ _id: first._id }, first);
          }
          // With every page accepted only the page list is left, so the refusal says so
          // instead of sending the Manager back into finished work (same book).
          const { storyPages, includeCover } = live.creativeConfigSnapshot;
          const pages = storyPages + (includeCover ? 1 : 0);
          const whole = (made: number) =>
            [
              ...live.subjects,
              ...Array.from({ length: made }, (_, n) => ({
                id: `made-page-${n}`,
                kind: "page",
                label: `Page ${n}`,
                pageRole: "story",
                artifacts: [{ id: `made-page-${n}-image`, kind: "page-image" }],
              })),
            ].map((s) => ({
              ...s,
              artifacts: s.artifacts.map((a) => ({
                ...a,
                currentRevisionId: `${a.id}-accepted`,
                acceptedRevisionId: `${a.id}-accepted`,
              })),
            }));
          await setSubjects(whole(pages));
          await assert.rejects(
            sendAgain(),
            /Finish the book: initial already made this and every page is accepted\. Revise nothing more; index and save the book-manifest next/,
          );
          await setSubjects(whole(pages - 1));
          await assert.rejects(
            sendAgain(),
            /Go on with the next step: initial/,
          );
          await setSubjects(whole(Math.max(pages, 2)));
          const goOn = /Go on with the next step: initial already made/;
          // A creator's change still open may have pages left, though all look accepted.
          const books = f.db.collection("bookletProductions");
          const book = { _id: "production-v2" as never };
          const before = (await books.findOne(book))!;
          const old = "made-page-0-image-accepted" as never;
          try {
            await books.updateOne(book, {
              $set: { openRevisionChargeIds: ["open-change"] },
            });
            await assert.rejects(sendAgain(), goOn);
            await books.replaceOne(book, before);
            // Nor are two closed changes, a page each, finished with one page remade.
            const since = Date.now() - 60_000;
            const allocations = f.db.collection("consumptionAllocations");
            const remade = (n: number) =>
              f.db.collection("bookletRevisions").insertOne({
                _id: `made-page-${n}-image-accepted` as never,
                ownerId: before.ownerId,
                productionId: "production-v2",
                documentVersion: 2,
                ordinal: 9990 + n,
                artifactId: `made-page-${n}-image`,
                sources: [],
                createdAt: new Date(since + 30_000),
              });
            await allocations.insertMany(
              [0, 1].map((n) => ({
                _id: `asked-page-${n}` as never,
                subjectId: `made-page-${n}`,
                ownerId: before.ownerId,
                orderId: before.orderId,
                chargeId: `change-${n}`,
                revoked: false,
                category: "page",
                createdAt: new Date(since),
              })),
            );
            await remade(0);
            await assert.rejects(sendAgain(), goOn);
            await remade(1);
            await assert.rejects(sendAgain(), /Finish the book: initial/);
            await allocations.deleteMany({ chargeId: /^change-/ });
            await f.db
              .collection("bookletRevisions")
              .deleteMany({ artifactId: /^made-page-/ });
            // So may a page made from older work.
            await f.db.collection("bookletRevisions").insertOne({
              _id: old,
              ownerId: before.ownerId,
              productionId: "production-v2",
              documentVersion: 2,
              ordinal: 9994,
              artifactId: "made-page-0-image",
              sources: [{ artifactId: "story-v2", revisionId: "older-story" }],
            });
            await assert.rejects(sendAgain(), goOn);
          } finally {
            await books.replaceOne(book, before);
            await f.db.collection("bookletRevisions").deleteOne({ _id: old });
          }
        } finally {
          await setSubjects(live.subjects);
        }
        // A result that only asked for input made nothing, so the changed request is a first
        // attempt (#64, P7 real journey 1).
        const asked = {
          items: [{ itemId: "item", status: "needs_input", proposals: [] }],
        };
        const kept = (await f.db
          .collection("bookletWork")
          .findOne({ callId: initial.callId }))!.resultPayload;
        await f.db
          .collection("bookletWork")
          .updateOne(
            { callId: initial.callId },
            { $set: { resultPayload: asked } },
          );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: disguised.callId,
            requestHash: disguised.requestHash,
          }),
        );
        await outcome(disguised.callId, "succeeded");
        await f.db
          .collection("bookletWork")
          .updateOne(
            { callId: initial.callId },
            kept === undefined
              ? { $unset: { resultPayload: "" } }
              : { $set: { resultPayload: kept } },
          );
        const separateTask = {
          ...initial,
          callId: "reconcile-cast",
          operation: "reconcile_characters",
          actionKey: fingerprint("reconcile-cast"),
        };
        await dispatch(separateTask);
        await outcome(separateTask.callId, "succeeded");
        const review = {
          ...initial,
          callId: "review",
          actionKey: fingerprint("review"),
          service: "quality-reviewer" as const,
          operation: "text",
          reviewScope: {
            targetHash: f.revision.contentHash,
            referencePositions: [],
          },
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...review }),
        );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: review.callId,
            requestHash: review.requestHash,
          }),
        );
        await outcome(review.callId, "succeeded");
        await f.write((m) =>
          f.v2.recordAssessment("production-v2", {
            ...m,
            callId: review.callId,
            policyBinding: "policy",
            reviewerBinding: "reviewer",
            evidenceIds: ["observed-review"],
            assessment: {
              mode: "text",
              targetHash: f.revision.contentHash,
              requestHash: null,
              sources: [f.source],
              coverage: {
                targetIds: initial.targetIds,
                referencePositions: [],
              },
              disposition: "repair",
              findings: [
                {
                  id: "missing-text",
                  criterion: "lettering",
                  classification: "confirmed",
                  targetId: "story-v2",
                  expected: "Exact text",
                  observed: "Text omitted",
                },

                {
                  id: "book-defect",
                  criterion: "lettering",
                  classification: "confirmed",
                  targetId: "book-subject",
                  expected: "Exact text",
                  observed: "Text omitted",
                },
              ],
              limitations: [],
            },
          }),
        );
        const correction = {
          rootId,
          family: "llm" as const,
          findingIds: ["missing-text", "book-defect"],
        };
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...initial,
              callId: "reset-root",
              actionKey: fingerprint("reset"),
              correction: { ...correction, rootId: "a".repeat(64) },
            }),
          ),
          /identity changed/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...initial,
              callId: "invented-finding",
              actionKey: fingerprint("invented"),
              correction: { ...correction, findingIds: ["invented"] },
            }),
          ),
          /confirmed findings/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", {
              ...m,
              ...initial,
              callId: "uncovered-target",
              actionKey: fingerprint("uncovered-target"),
              correction: { ...correction, findingIds: ["missing-text"] },
            }),
          ),
          /every target/,
        );
        const exhausted = {
          ...initial,
          callId: "fourth-correction",
          runId: "yet-another-run",
          actionKey: fingerprint("fourth"),
          requestHash: fingerprint("fourth-request"),
          correction,
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...exhausted }),
        );
        for (let n = 1; n <= 4; n++) {
          // Independent target repairs do not spend each other's allowance.
          const targetIds =
            n === 1
              ? ["story-v2"]
              : n === 2
                ? ["book-subject"]
                : initial.targetIds;
          const attempt = {
            ...initial,
            callId: "correction-" + n,
            runId: "fresh-run-" + n,
            actionKey: fingerprint("corrective-action-" + n),
            requestHash: fingerprint("corrective-request-" + n),
            targetIds,
            correction: {
              ...correction,
              rootId: fingerprint([
                "production-v2",
                "manuscript",
                "write",
                [...targetIds].sort(),
                "platform",
              ]),
              findingIds:
                n === 1
                  ? ["missing-text"]
                  : n === 2
                    ? ["book-defect"]
                    : correction.findingIds,
            },
          };
          await dispatch(attempt);
          if (n === 1) {
            await outcome(attempt.callId, "failed", true);
            const retry = {
              ...attempt,
              callId: "technical-retry",
              retryOf: attempt.callId,
              requestHash: fingerprint("retry-envelope"),
            };
            f.advance(10000);
            await dispatch(retry);
            await outcome(retry.callId, "succeeded");
          } else await outcome(attempt.callId, "succeeded");
          assert.equal(
            (await f.v2.getCorrection("production-v2", rootId)).used,
            Math.max(1, n - 1),
          );
        }
        // Registered while the allowance lasted, it is refused at its dispatch.
        await assert.rejects(
          f.write((m) =>
            f.v2.dispatchWork("production-v2", {
              ...m,
              callId: exhausted.callId,
              requestHash: exhausted.requestHash,
            }),
          ),
          /correction allowance is exhausted/,
        );
        assert.deepEqual(
          await bookletRepositoryV2(f.db, actor, f.now).getCorrection(
            "production-v2",
            rootId,
          ),
          {
            rootId,
            family: "llm",
            targetIds: initial.targetIds,
            used: 3,
            limit: 3,
          },
        );
        assert.equal(
          (await f.v2.getWork("production-v2", exhausted.callId)).status,
          "registered",
        );
        {
          const operation = initial.operation;
          const subset = {
            ...initial,
            callId: "subset-" + operation,
            operation,
            actionKey: fingerprint("subset-" + operation),
            targetIds: ["story-v2"],
            correction: {
              ...correction,
              rootId: fingerprint([
                "production-v2",
                "manuscript",
                operation,
                ["story-v2"],
                "platform",
              ]),
              findingIds: ["missing-text"],
            },
          };
          // Past the allowance it is refused before it is registered (#251).
          await assert.rejects(
            f.write((m) =>
              f.v2.registerWork("production-v2", { ...m, ...subset }),
            ),
            /correction allowance is exhausted/,
          );
          assert.equal(
            (
              await f.v2.getCorrection(
                "production-v2",
                subset.correction.rootId,
              )
            ).used,
            3,
          );
        }
        const image = {
          ...initial,
          targetIds: ["story-v2"],
          callId: "image-initial",
          actionKey: fingerprint("image-initial"),
          service: "image-executor" as const,
          operation: "generate",
          category: "paidImage" as const,
        };
        await acceptSaved(f.db);
        await dispatch(image);
        await outcome(image.callId, "succeeded");
        const imageRoot = (await f.v2.getWork("production-v2", image.callId))
          .correctionRootId;
        const imageCorrection = {
          ...image,
          callId: "image-correction-1",
          actionKey: fingerprint("image-correction-1"),
          correction: {
            rootId: imageRoot,
            family: "image" as const,
            findingIds: ["missing-text"],
          },
        };
        await dispatch(imageCorrection);
        await outcome(imageCorrection.callId, "failed", true);
        assert.deepEqual(await f.v2.getCorrection("production-v2", imageRoot), {
          rootId: imageRoot,
          family: "image",
          targetIds: ["story-v2"],
          used: 1,
          limit: 1,
        });
        const extraImage = {
          ...imageCorrection,
          callId: "image-correction-2",
          actionKey: fingerprint("image-correction-2"),
        };
        // Past the allowance it is refused before it is registered (#251).
        await assert.rejects(
          f.write((m) =>
            f.v2.registerWork("production-v2", { ...m, ...extraImage }),
          ),
          /correction allowance is exhausted/,
        );
        // The financial lifecycle has separate integration tests. These stored receipt
        // fixtures isolate how work scopes survive successive purchased revisions.
        for (const funding of ["customer-revision-1", "customer-revision-2"]) {
          await f.db
            .collection<{
              _id: string;
              uid: string;
              orderId: string;
              kind: string;
            }>("consumptionCharges")
            .insertOne({
              _id: funding,
              uid: actor.uid,
              orderId: "order-v2",
              kind: "revision",
            });
          await f.db
            .collection<{ _id: string; revisionChargeId: string }>(
              "bookletProductions",
            )
            .updateOne(
              { _id: "production-v2" },
              { $set: { revisionChargeId: funding } },
            );
          const fresh = {
            ...initial,
            callId: funding,
            actionKey: fingerprint(funding),
          };
          await dispatch(fresh);
          await outcome(fresh.callId, "succeeded");
          assert.equal(
            (await f.v2.getCorrection("production-v2", rootId)).used,
            3,
          );
          if (funding === "customer-revision-1") {
            const paidRoot = (await f.v2.getWork("production-v2", fresh.callId))
              .correctionRootId;
            const repair = {
              ...fresh,
              callId: "paid-repair",
              actionKey: fingerprint("paid-repair"),
              correction: { ...correction, rootId: paidRoot },
            };
            await dispatch(repair);
            await outcome(repair.callId, "succeeded");
          } else {
            const paidRoot = (
              await f.v2.getWork("production-v2", "customer-revision-1")
            ).correctionRootId;
            assert.equal(
              (await f.v2.getCorrection("production-v2", paidRoot)).used,
              1,
            );
            const current = await f.v2.getProduction("production-v2");
            assert.deepEqual(await f.v2.getCorrections(current, []), []);
            assert.deepEqual(
              await f.v2.getCorrections(current, [rootId, paidRoot]),
              [
                await f.v2.getCorrection("production-v2", rootId),
                await f.v2.getCorrection("production-v2", paidRoot),
              ],
            );
            await assert.rejects(
              f.write((m) =>
                f.v2.dispatchWork("production-v2", {
                  ...m,
                  callId: exhausted.callId,
                  requestHash: exhausted.requestHash,
                }),
              ),
              /work funding identity changed/,
            );
          }
        }
      },
    );
    await t.test(
      "v2 predecessor reuse preserves owned selected content and empty responsibilities",
      async () => {
        const f = await managerFixture();
        await f.write((m) =>
          f.v2.recordAcceptance("production-v2", {
            ...m,
            runId: "manager-run",
            revisionId: f.revision._id,
            contentHash: f.revision.contentHash,
            targetIds: ["story-v2"],
            assetIds: [],
            evidenceIds: [],
          }),
        );
        const nextOrder = {
          ...structuredClone(f.order),
          _id: "next-order",
          value: {
            ...f.order.value,
            id: "next-order",
            targetId: "next-production",
          },
        };
        await f.db
          .collection<typeof nextOrder>("consumptionOrders")
          .insertOne(nextOrder);
        await f.v2.createProduction({
          ...f.creation,
          id: "next-production",
          orderId: "next-order",
          key: "next-create",
          sourceProductionId: "production-v2",
        });
        assert.deepEqual(
          await f.v2.getRevision("next-production", f.revision._id),
          f.revision,
        );
        await assert.rejects(f.v2.getRevision("production", f.revision._id));
        const foreign = bookletRepositoryV2(f.db, {
          uid: "foreign",
          authTime: 1,
        });
        await assert.rejects(
          foreign.getRevision("next-production", f.revision._id),
        );
        await f.db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production-v2" as never },
            { $set: { "subjects.0.artifacts.0.acceptedRevisionId": null } },
          );
        await assert.rejects(
          f.v2.getRevision("next-production", f.revision._id),
        );
        await f.db.collection("bookletProductions").updateOne(
          { _id: "production-v2" as never },
          {
            $set: {
              "subjects.0.artifacts.0.acceptedRevisionId": f.revision._id,
            },
          },
        );
        const lease = await f.v2.acquireLease("next-production", {
          key: "reuse-lease",
          holderId: "worker",
          expectedVersion: 1,
          durationMs: 10000,
        });
        const indexed = await f.v2.indexEntries("next-production", {
          key: "reuse-index",
          holderId: "worker",
          expectedVersion: lease.version,
          fence: lease.fence!,
          subjects: [
            { id: "book-subject", kind: "book", label: "Book", pageRole: null },
          ],
          artifacts: [
            {
              subjectId: "book-subject",
              artifactId: "story-v2",
              kind: "manuscript",
            },
          ],
        });
        const reuse = {
          key: "reuse-copy",
          holderId: "worker",
          expectedVersion: indexed.version,
          fence: lease.fence!,
          artifactId: "story-v2",
          content: f.revision.content,
          revalidatedFrom: f.revision._id,
          sources: [],
          assets: [],
          provenance: {
            operationId: "reuse:" + f.revision._id,
            runId: "worker",
            evidenceIds: [],
          },
        };
        await assert.rejects(
          f.v2.appendRevision("next-production", {
            ...reuse,
            content: {
              kind: "manuscript",
              units: [{ id: "changed", texts: [] }],
            },
          }),
          /Keep the exact content and assets/,
        );
        const copied = await f.v2.appendRevision("next-production", reuse);
        assert.deepEqual(
          await f.v2.appendRevision("next-production", reuse),
          copied,
        );
        const row = await f.v2.getRevision(
          "next-production",
          copied.revisionId!,
        );
        assert.equal(row.revalidatedFrom, f.revision._id);
        assert.deepEqual(row.content, f.revision.content);
        assert.equal(
          (await f.v2.getProduction("next-production")).subjects[0].artifacts[0]
            .acceptedRevisionId,
          null,
        );
        await f.db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production-v2" as never },
            { $set: { "subjects.0.artifacts.0.acceptedRevisionId": null } },
          );
        assert.deepEqual(
          await f.v2.getRevision("next-production", f.revision._id),
          f.revision,
        ); // Immutable copied lineage remains readable.
        const changed = await f.write((m) =>
          f.v2.appendRevision("production-v2", {
            ...m,
            artifactId: "story-v2",
            content: {
              kind: "manuscript",
              units: [{ id: "later-source", texts: [] }],
            },
            sources: [],
            assets: [],
            provenance: {
              runId: "worker",
              operationId: "later-source",
              evidenceIds: [],
            },
          }),
        );
        const nextSource = await f.v2.getRevision(
          "production-v2",
          changed.revisionId!,
        );
        await f.write((m) =>
          f.v2.recordAcceptance("production-v2", {
            ...m,
            runId: "manager-run",
            revisionId: nextSource._id,
            contentHash: nextSource.contentHash,
            targetIds: ["story-v2"],
            assetIds: [],
            evidenceIds: [],
          }),
        );
        const target = await f.v2.getProduction("next-production");
        await assert.rejects(
          f.v2.appendRevision("next-production", {
            ...reuse,
            key: "occupied-reuse",
            expectedVersion: target.version,
            revalidatedFrom: nextSource._id,
            content: nextSource.content,
          }),
          /Leave the responsibility empty/,
        );
      },
    );
    await t.test(
      "v2 assessments are repeatable and Manager acceptance is distinct from human/quality policy",
      async () => {
        const f = await managerFixture();
        const selection = {
          runId: "manager-run",
          revisionId: f.revision._id,
          contentHash: f.revision.contentHash,
          targetIds: ["story-v2"],
          assetIds: [],
          evidenceIds: [],
        };
        const accepted = await f.write((m) =>
          f.v2.recordAcceptance("production-v2", { ...m, ...selection }),
        );
        assert.ok(accepted.acceptanceId);
        assert.equal(
          (await f.v2.getProduction("production-v2")).subjects[0].artifacts[0]
            .acceptedRevisionId,
          f.revision._id,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAcceptance("production-v2", {
              ...m,
              ...selection,
              targetIds: ["story-v2", "foreign"],
            }),
          ),
          /the revision, hash or targets differ/,
        );
        const review = {
          callId: "review-1",
          runId: "review-run",
          actionKey: fingerprint("review-action"),
          requestHash: fingerprint("review-request"),
          service: "quality-reviewer" as const,
          operation: "text",
          category: "paidLlm" as const,
          targetIds: ["story-v2"],
          sources: [f.source],
          reviewScope: {
            targetHash: f.revision.contentHash,
            referencePositions: [],
          },
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...review }),
        );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: review.callId,
            requestHash: review.requestHash,
          }),
        );
        const assessment = {
          mode: "text" as const,
          targetHash: f.revision.contentHash,
          requestHash: null,
          sources: [f.source],
          coverage: { targetIds: ["story-v2"], referencePositions: [] },
          disposition: "pass" as const,
          findings: [],
          limitations: [],
        };
        const result = {
          callId: review.callId,
          policyBinding: "policy-1",
          reviewerBinding: "reviewer-1",
          assessment,
          evidenceIds: ["trusted-review-evidence"],
        };
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAssessment("production-v2", { ...m, ...result }),
          ),
          /observed review/,
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: review.callId,
            status: "succeeded",
            retryable: false,
            evidenceIds: ["trusted-review-evidence"],
          }),
        );
        await f.write((m) =>
          f.v2.recordAssessment("production-v2", { ...m, ...result }),
        );
        await f.write((m) =>
          f.v2.recordAssessment("production-v2", { ...m, ...result }),
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAssessment("production-v2", {
              ...m,
              ...result,
              assessment: {
                ...assessment,
                coverage: { targetIds: [], referencePositions: [] },
              },
            }),
          ),
          /Include the inspected scope/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAssessment("production-v2", {
              ...m,
              ...result,
              assessment: {
                ...assessment,
                disposition: "inconclusive",
                coverage: {
                  targetIds: ["story-v2", "book-subject"],
                  referencePositions: [],
                },
              },
            }),
          ),
          /Remove coverage the review did not observe/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAssessment("production-v2", {
              ...m,
              ...result,
              assessment: {
                ...assessment,
                disposition: "inconclusive",
                coverage: { targetIds: ["story-v2"], referencePositions: [0] },
              },
            }),
          ),
          /Remove coverage the review did not observe/,
        );
        assert.equal(
          await f.db.collection("bookletAssessments").countDocuments({
            "assessment.targetHash": f.revision.contentHash,
            complete: true,
          }),
          2,
        );
        assert.equal(
          await f.db.collection("bookletAcceptances").countDocuments(),
          1,
        );
        assert.equal(
          await f.db.collection("bookletQualityReviews").countDocuments(),
          0,
        );
        assert.equal(await f.db.collection("runDecisions").countDocuments(), 0);
        const wholeScope = {
          targetHash: fingerprint("manifest-window"),
          referencePositions: [0],
          assetIds: ["original-1"],
          continuityPairs: [["page-1", "page-2"]],
        };
        const whole = {
          ...review,
          callId: "whole-review",
          actionKey: fingerprint("whole-review-action"),
          requestHash: fingerprint("whole-review-request"),
          operation: "whole_book",
          reviewScope: wholeScope,
        };
        await f.write((m) =>
          f.v2.registerWork("production-v2", { ...m, ...whole }),
        );
        await f.write((m) =>
          f.v2.dispatchWork("production-v2", {
            ...m,
            callId: whole.callId,
            requestHash: whole.requestHash,
          }),
        );
        await f.write((m) =>
          f.v2.recordWorkOutcome("production-v2", {
            ...m,
            callId: whole.callId,
            status: "succeeded",
            retryable: false,
            evidenceIds: ["whole-observation"],
          }),
        );
        const wholeBody = {
          ...assessment,
          mode: "whole_book" as const,
          targetHash: wholeScope.targetHash,
          coverage: {
            targetIds: whole.targetIds,
            referencePositions: [0],
            assetIds: ["original-1"],
            continuityPairs: [] as string[][],
          },
        };
        const wholeResult = {
          ...result,
          callId: whole.callId,
          assessment: wholeBody,
          evidenceIds: ["whole-observation"],
        };
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAssessment("production-v2", { ...m, ...wholeResult }),
          ),
          /Include the inspected scope/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAssessment("production-v2", {
              ...m,
              ...wholeResult,
              assessment: {
                ...wholeBody,
                disposition: "inconclusive",
                coverage: {
                  ...wholeBody.coverage,
                  assetIds: ["unseen-original"],
                },
              },
            }),
          ),
          /Remove coverage the review did not observe/,
        );
        await f.write((m) =>
          f.v2.recordAssessment("production-v2", {
            ...m,
            ...wholeResult,
            assessment: {
              ...wholeBody,
              coverage: {
                ...wholeBody.coverage,
                continuityPairs: wholeScope.continuityPairs,
              },
            },
          }),
        );
        assert.equal(
          await f.db
            .collection("bookletAssessments")
            .countDocuments({ callId: whole.callId, complete: true }),
          1,
        );
        await bookletsServerExtension
          .migrations!.find((m) => m.id === "booklets:0004-manager-state")!
          .run(f.db);
        assert.equal(await f.db.collection("bookletWork").countDocuments(), 2);
      },
    );
    await t.test(
      "atomic v2 gateway writes release fences without holding leases across calls",
      async () => {
        const f = await managerFixture();
        const gateway = bookletRepositoryV2(f.db, actor, f.now, {
          atomicMutations: true,
        });
        const held = await f.v2.getProduction("production-v2");
        const checkpoint = {
          key: "atomic-checkpoint",
          holderId: "worker",
          expectedVersion: held.version,
          fence: held.fenceCounter,
          expectedCheckpointVersion: 0,
          state: { pending: "action" },
        };
        await assert.rejects(
          gateway.checkpoint(held._id, checkpoint),
          /production is leased/,
        );
        const released = await f.write((m) => f.v2.releaseLease(held._id, m));
        const input = { ...checkpoint, expectedVersion: released.version };
        const saved = await gateway.checkpoint(held._id, input);
        assert.equal(saved.fence, held.fenceCounter + 1);
        let current = await gateway.getProduction(held._id);
        assert.equal(current.mutationLease, null);
        assert.equal(current.checkpointVersion, 1);
        assert.deepEqual(await gateway.checkpoint(held._id, input), saved);
        await assert.rejects(
          gateway.checkpoint(held._id, { ...input, state: null }),
          /new mutationKey for changed content/,
        );
        const stale = {
          ...input,
          key: "stale-fence",
          expectedVersion: current.version,
          expectedCheckpointVersion: 1,
        };
        await assert.rejects(
          gateway.checkpoint(held._id, stale),
          /the fence changed or the production is leased/,
        );
        await assert.rejects(
          gateway.addArtifact(held._id, {
            key: "invalid-artifact",
            holderId: "worker",
            expectedVersion: current.version,
            fence: current.fenceCounter,
            subjectId: "missing",
            artifactId: "invalid",
            kind: "outline",
          }),
        );
        assert.deepEqual(await gateway.getProduction(held._id), current);
        const race = await Promise.allSettled(
          ["left", "right"].map((key) =>
            gateway.checkpoint(held._id, {
              ...input,
              key,
              expectedVersion: current.version,
              fence: current.fenceCounter,
              expectedCheckpointVersion: 1,
              state: { winner: key },
            }),
          ),
        );
        assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
        current = await gateway.getProduction(held._id);
        assert.equal(current.fenceCounter, held.fenceCounter + 2);
        assert.equal(current.checkpointVersion, 2);
        assert.equal(current.mutationLease, null);
        // A lost tool reply remains replayable after subsequent writes and lease expiry.
        f.advance(400000);
        assert.deepEqual(await gateway.checkpoint(held._id, input), saved);
        assert.equal(
          (await gateway.getProduction(held._id)).version,
          current.version,
        );
        await f.db
          .collection<{ _id: string; lifecycleState: string }>(
            "bookletProductions",
          )
          .updateOne(
            { _id: held._id },
            { $set: { lifecycleState: "completed" } },
          );
        const terminal = await gateway.checkpoint(held._id, {
          ...input,
          key: "atomic-terminal",
          expectedVersion: current.version,
          fence: current.fenceCounter,
          expectedCheckpointVersion: 2,
          state: { phase: "complete" },
        });
        assert.equal(terminal.fence, current.fenceCounter + 1);
        assert.equal(
          (await gateway.getProduction(held._id)).mutationLease,
          null,
        );
      },
    );
    await t.test(
      "completed v2 productions retain only terminal checkpoint and lease metadata",
      async () => {
        const f = await managerFixture();
        // Completion facade is the next gateway slice; isolate its persisted state here.
        await f.db
          .collection<{ _id: string; lifecycleState: string }>(
            "bookletProductions",
          )
          .updateOne(
            { _id: "production-v2" },
            { $set: { lifecycleState: "completed" } },
          );
        const terminal = await f.write((m) =>
          f.v2.checkpoint("production-v2", {
            ...m,
            expectedCheckpointVersion: 0,
            state: { phase: "complete" },
          }),
        );
        assert.equal(terminal.checkpointVersion, 1);
        await assert.rejects(
          f.write((m) =>
            f.v2.addArtifact("production-v2", {
              ...m,
              subjectId: "book-subject",
              artifactId: "after-completion",
              kind: "outline",
            }),
          ),
          /not mutable/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.appendRevision("production-v2", {
              ...m,
              artifactId: "story-v2",
              content: { kind: "manuscript", units: [] },
              sources: [],
              assets: [],
              provenance: { runId: "run", operationId: "op", evidenceIds: [] },
            }),
          ),
          /not mutable/,
        );
        await assert.rejects(
          f.write((m) =>
            f.v2.recordAcceptance("production-v2", {
              ...m,
              runId: "run",
              revisionId: f.revision._id,
              contentHash: f.revision.contentHash,
              targetIds: ["story-v2"],
              assetIds: [],
              evidenceIds: [],
            }),
          ),
          /not mutable/,
        );
        const released = await f.write((m) =>
          f.v2.releaseLease("production-v2", m),
        );
        const lease = await f.v2.acquireLease("production-v2", {
          key: "terminal-lease",
          holderId: "terminal-worker",
          expectedVersion: released.version,
          durationMs: 1000,
        });
        const next = {
          key: "terminal-checkpoint",
          holderId: "terminal-worker",
          fence: lease.fence!,
          expectedVersion: lease.version,
          expectedCheckpointVersion: 1,
          state: { phase: "complete", retained: true },
        };
        await assert.rejects(
          f.v2.checkpoint("production-v2", {
            ...next,
            key: "stale-fence",
            fence: lease.fence! - 1,
          }),
          /lease expired or changed/,
        );
        const saved = await f.v2.checkpoint("production-v2", next);
        assert.deepEqual(await f.v2.checkpoint("production-v2", next), saved);
        assert.equal(saved.fence, lease.fence);
        await f.v2.releaseLease("production-v2", {
          key: "terminal-release",
          holderId: next.holderId,
          fence: next.fence,
          expectedVersion: saved.version,
        });
        const current = await f.v2.getProduction("production-v2");
        assert.equal(current.lifecycleState, "completed");
        assert.equal(current.checkpointVersion, 2);
        assert.equal(current.mutationLease, null);
        await f.db
          .collection<{ _id: string; lifecycleState: string }>(
            "bookletProductions",
          )
          .updateOne(
            { _id: "production-v2" },
            { $set: { lifecycleState: "closed" } },
          );
        await assert.rejects(
          f.v2.acquireLease("production-v2", {
            key: "closed-lease",
            holderId: "terminal-worker",
            expectedVersion: current.version,
            durationMs: 1000,
          }),
          /not mutable/,
        );
      },
    );
    await t.test(
      "v2 creation and checkpoints preserve v1, ownership and durable CAS",
      async () => {
        const f = await fixture();
        const before = await f.db
          .collection("bookletProductions")
          .findOne({ orderId: "order" });
        const v2 = bookletRepositoryV2(f.db, actor, f.now);
        const order = structuredClone(f.order);
        order._id = "order-v2";
        order.value.id = "order-v2";
        order.value.targetId = "production-v2";
        await f.db
          .collection<typeof order>("consumptionOrders")
          .insertOne(order);
        const input = {
          ...f.creation,
          id: "production-v2",
          orderId: "order-v2",
          key: "create-v2",
        };
        assert.deepEqual(await v2.createProduction(input), {
          id: "production-v2",
          version: 1,
        });
        assert.deepEqual(await v2.createProduction(input), {
          id: "production-v2",
          version: 1,
        });
        await assert.rejects(
          v2.createProduction(input, { paidLlm: 1 }),
          /Use a new key for changed creation content/,
        );
        // imageChecks is outside creationHash: a booklet made before the field existed
        // takes a repeated creation request from a policy that has it without conflict.
        assert.deepEqual(
          await v2.createProduction(input, {}, { imageChecks: 2 }),
          {
            id: "production-v2",
            version: 1,
          },
        );
        const p = await v2.getProduction(input.id);
        assert.equal(p.imageChecks, 1);
        assert.equal(p.discardedImages, 0);
        assert.equal(p.documentVersion, 2);
        assert.deepEqual(p.retryPolicy, {
          paidLlm: 2,
          paidImage: 0,
          nonPaid: 3,
        });
        assert.equal(storedProductionSchema.parse(before).documentVersion, 1);
        assert.equal(storedProductionSchema.parse(p).documentVersion, 2);
        await assert.rejects(f.repo.getProduction(input.id));
        await assert.rejects(v2.getProduction("production"));
        await assert.rejects(
          bookletRepositoryV2(
            f.db,
            { uid: "other", authTime: 1 },
            f.now,
          ).getProduction(input.id),
        );
        const lease = await v2.acquireLease(input.id, {
          key: "lease-v2",
          holderId: "worker",
          expectedVersion: 1,
          durationMs: 10000,
        });
        assert.deepEqual(
          await v2.acquireLease(input.id, {
            key: "lease-v2",
            holderId: "worker",
            expectedVersion: 1,
            durationMs: 10000,
          }),
          lease,
        );
        const checkpoint = {
          key: "checkpoint-1",
          holderId: "worker",
          fence: lease.fence!,
          expectedVersion: lease.version,
          expectedCheckpointVersion: 0,
          state: {
            text: "  e\u0301 \ud83d\ude00\n",
            pending: { callId: "call-1" },
          },
        };
        const written = await v2.checkpoint(input.id, checkpoint);
        assert.deepEqual(await v2.checkpoint(input.id, checkpoint), written);
        await assert.rejects(
          v2.checkpoint(input.id, { ...checkpoint, state: null }),
          /new mutationKey for changed content/,
        );
        const race = await Promise.allSettled(
          ["left", "right"].map((key) =>
            v2.checkpoint(input.id, {
              ...checkpoint,
              key,
              expectedVersion: written.version,
              expectedCheckpointVersion: 1,
              state: { winner: key },
            }),
          ),
        );
        assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
        const current = await v2.getProduction(input.id);
        assert.equal(current.checkpointVersion, 2);
        await assert.rejects(
          v2.checkpoint(input.id, {
            ...checkpoint,
            key: "oversize",
            expectedVersion: current.version,
            expectedCheckpointVersion: 2,
            state: "x".repeat(65536),
          }),
          /Checkpoint exceeds/,
        );
        assert.equal((await v2.getProduction(input.id)).checkpointVersion, 2);
        assert.equal(
          productionV2Schema.safeParse({
            ...current,
            checkpoint: "x".repeat(65536),
          }).success,
          false,
        );
        f.advance(20000);
        await assert.rejects(
          v2.releaseLease(input.id, {
            key: "expired",
            expectedVersion: current.version,
            holderId: "worker",
            fence: lease.fence!,
          }),
          /lease expired/,
        );
        assert.deepEqual(
          await f.db
            .collection("bookletProductions")
            .findOne({ orderId: "order" }),
          before,
        );
      },
    );
    await t.test(
      "v2 revisions preserve exact text, source hashes and atomic history",
      async () => {
        const f = await fixture();
        const v2 = bookletRepositoryV2(f.db, actor, f.now);
        const order = structuredClone(f.order);
        order._id = "order-v2";
        order.value.id = "order-v2";
        order.value.targetId = "production-v2";
        await f.db
          .collection<typeof order>("consumptionOrders")
          .insertOne(order);
        await v2.createProduction({
          ...f.creation,
          id: "production-v2",
          orderId: "order-v2",
          key: "create-v2",
        });
        const lease = await v2.acquireLease("production-v2", {
          key: "lease",
          holderId: "worker",
          expectedVersion: 1,
          durationMs: 10000,
        });
        let version = lease.version;
        let key = 0;
        const mutation = () => ({
          key: "write-" + ++key,
          expectedVersion: version,
          holderId: "worker",
          fence: lease.fence!,
        });
        version = (
          await v2.addSubject("production-v2", {
            ...mutation(),
            subject: {
              id: "book-subject",
              kind: "book",
              label: "Book",
              pageRole: null,
            },
          })
        ).version;
        version = (
          await v2.addArtifact("production-v2", {
            ...mutation(),
            subjectId: "book-subject",
            artifactId: "story-v2",
            kind: "manuscript",
          })
        ).version;
        const content = {
          kind: "manuscript" as const,
          units: [
            {
              id: "u1",
              action: "A wave",
              texts: [
                {
                  id: "t1",
                  kind: "dialogue",
                  text: "  e\u0301 \ud83d\ude00\n",
                },
              ],
            },
          ],
        };
        const value = {
          ...mutation(),
          artifactId: "story-v2",
          content,
          sources: [],
          assets: [],
          provenance: { operationId: "op", runId: "run", evidenceIds: [] },
        };
        const first = await v2.appendRevision("production-v2", value);
        version = first.version;
        assert.deepEqual(
          await v2.appendRevision("production-v2", value),
          first,
        );
        const stored = await v2.getRevision("production-v2", first.revisionId!);
        assert.deepEqual(stored.content, content);
        assert.equal(stored.contentHash, fingerprint(content));
        const source = {
          artifactId: "story-v2",
          revisionId: stored._id,
          contentHash: stored.contentHash,
        };
        await assert.rejects(
          v2.appendRevision("production-v2", {
            ...value,
            ...mutation(),
            sources: [{ ...source, contentHash: "b".repeat(64) }],
          }),
          /Cite the source's exact identity/,
        );
        const race = await Promise.allSettled(
          [1, 2].map(() =>
            v2.appendRevision("production-v2", {
              ...value,
              ...mutation(),
              sources: [source],
            }),
          ),
        );
        assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
        assert.equal(
          await f.db
            .collection("bookletRevisions")
            .countDocuments({ productionId: "production-v2" }),
          2,
        );
        assert.deepEqual(
          await v2.getRevision("production-v2", stored._id),
          stored,
        );
        assert.equal(
          (await v2.getProduction("production-v2")).subjects[0].artifacts[0]
            .acceptedRevisionId,
          null,
        );
        await assert.rejects(v2.getRevision("production-v2", "other"));
      },
    );
    await t.test(
      "migration is repeatable and leaves existing records untouched",
      async () => {
        const f = await fixture();
        await f.db.collection("artifacts").insertOne({ existing: true });
        await bookletsServerExtension.migrations![0].run(f.db);
        await bookletsServerExtension.migrations![0].run(f.db);
        assert.equal(await f.db.collection("artifacts").countDocuments(), 1);
        assert.equal(
          (await f.db.listCollections({ name: "bookletArtifacts" }).toArray())
            .length,
          0,
        );
        assert.ok(
          (await f.db.collection("bookletProductions").indexes()).some(
            (i) => i.unique && i.key.orderId === 1,
          ),
        );
      },
    );
    await t.test(
      "creation uses frozen owned order terms and is idempotent",
      async () => {
        const f = await fixture();
        assert.deepEqual(await f.repo.createProduction(f.creation), {
          id: "production",
          version: 1,
        });
        assert.equal((await f.repo.getBook("book")).version, 2);
        const p = await f.repo.getProduction("production");
        assert.equal(p.creativeConfigSnapshot.storyPages, fields.storyPages);
        assert.equal("credits" in p.creativeConfigSnapshot, false);
        assert.equal(p.createdAt, "2026-11-07T09:00:00.000Z");
        await assert.rejects(
          f.repo.createProduction({
            ...f.creation,
            brief: { ...brief, idea: "different" },
          }),
          /different input/,
        );
        await assert.rejects(
          f.repo.createProduction({
            ...f.creation,
            id: "foreign-target",
            key: "new",
          }),
          /not found/,
        );
        const foreign = bookletRepository(f.db, {
          uid: "foreign",
          authTime: 1,
        });
        await assert.rejects(
          foreign.createBook({ id: "book", title: "stolen", key: "new" }),
          /not found/,
        );
        await assert.rejects(foreign.getProduction("production"), /not found/);
        assert.deepEqual(await foreign.listBooks(), {
          items: [],
          cursor: null,
        });
        await f.db.collection("bookletBooks").updateOne(
          { ownerId: actor.uid },
          {
            $set: {
              "deletion.deletedAt": new Date(),
              "deletion.recoverUntil": new Date(),
            },
          },
        );
        await assert.rejects(f.repo.getProduction("production"), /not found/);
        await assert.rejects(f.repo.createProduction(f.creation), /not found/);
      },
    );
    await t.test(
      "caller transaction rollback includes creation and receipts",
      async () => {
        const f = await fixture();
        const session = client.startSession();
        try {
          await assert.rejects(
            f.repo.createBook(
              { id: "bad-session", title: "No", key: "k" },
              session,
            ),
            /active transaction/,
          );
          await assert.rejects(
            session.withTransaction(async () => {
              await f.repo.createBook(
                { id: "rolled-back", title: "Abort", key: "k" },
                session,
              );
              throw new Error("abort fixture");
            }),
            /abort fixture/,
          );
          assert.equal(
            await f.db
              .collection("bookletBooks")
              .countDocuments({ title: "Abort" }),
            0,
          );
          assert.equal(
            await f.db
              .collection("bookletRepositoryWrites")
              .countDocuments({ scope: "book:rolled-back" }),
            0,
          );
        } finally {
          await session.endSession();
        }
      },
    );
    await t.test(
      "duplicate nested identities, kinds and package limits reject atomically",
      async () => {
        const f = await fixture();
        await f.ready();
        const p = await f.repo.getProduction("production");
        await assert.rejects(
          f.repo.addSubject("production", {
            ...f.mutation(),
            subject: {
              id: "book-subject",
              kind: "book",
              label: "duplicate",
              pageRole: null,
            },
          }),
          /Duplicate/,
        );
        await assert.rejects(
          f.repo.addArtifact("production", {
            ...f.mutation(),
            subjectId: "book-subject",
            artifactId: "story2",
            kind: "manuscript",
          }),
          /Duplicate responsibility for subject/,
        );
        await assert.rejects(
          f.repo.addArtifact("production", {
            ...f.mutation(),
            subjectId: "book-subject",
            artifactId: "image",
            kind: "page-image",
          }),
          /does not match/,
        );
        await assert.rejects(
          f.repo.addSubject("production", {
            ...f.mutation(),
            subject: {
              id: "cover",
              kind: "page",
              label: "cover",
              pageRole: "cover",
            },
          }),
          /Page roles/,
        );
        assert.equal(
          (await f.repo.getProduction("production")).version,
          p.version,
        );
        assert.equal(
          await f.db
            .collection<{ _id: string; [key: string]: unknown }>(
              "bookletRevisions",
            )
            .countDocuments(),
          0,
        );
      },
    );
    await t.test(
      "revision and pointer are atomic, immutable, hash-bound and replayable",
      async () => {
        const f = await fixture();
        await f.ready();
        const input = f.append();
        const first = await f.repo.appendRevision("production", input);
        f.setVersion(first.version);
        const original = await f.repo.getRevision(
          "production",
          first.revisionId!,
        );
        assert.equal(
          original.contentHash,
          fingerprint({
            hashVersion: 1,
            productionId: "production",
            subjectId: "book-subject",
            artifactId: "story",
            content: input.content,
            sources: [],
            assets: [],
          }),
        );
        const second = await f.repo.appendRevision(
          "production",
          f.append({
            content: {
              ...content,
              units: [{ ...content.units[0], prose: "Second version" }],
            },
            sources: [
              {
                artifactId: "story",
                revisionId: first.revisionId!,
                sha256: original.contentHash,
              },
            ],
          }),
        );
        assert.equal(second.ordinal, 2);
        assert.deepEqual(
          await f.repo.appendRevision("production", input),
          first,
        );
        await assert.rejects(
          f.repo.appendRevision("production", {
            ...input,
            content: {
              ...content,
              units: [{ ...content.units[0], prose: "changed retry" }],
            },
          }),
          /different input/,
        );
        assert.deepEqual(
          await f.repo.getRevision("production", first.revisionId!),
          original,
        );
        const artifact = await f.repo.getArtifact("production", "story");
        assert.equal(artifact.currentRevisionId, second.revisionId);
        assert.equal(artifact.acceptedRevisionId, null);
        assert.equal(
          await f.db
            .collection<{ _id: string; [key: string]: unknown }>(
              "bookletRevisions",
            )
            .countDocuments(),
          2,
        );
        const foreign = bookletRepository(f.db, {
          uid: "foreign",
          authTime: 1,
        });
        await assert.rejects(
          foreign.getRevision("production", first.revisionId!),
          /not found/,
        );
        await assert.rejects(
          foreign.appendRevision("production", input),
          /not found/,
        );
      },
    );
    await t.test(
      "concurrent writes produce one winner and no orphan revision",
      async () => {
        const f = await fixture();
        await f.ready();
        const results = await Promise.allSettled([
          f.repo.appendRevision("production", f.append()),
          f.repo.appendRevision("production", f.append()),
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        assert.equal(
          await f.db
            .collection<{ _id: string; [key: string]: unknown }>(
              "bookletRevisions",
            )
            .countDocuments(),
          1,
        );
        const p = await f.repo.getProduction("production");
        f.setVersion(p.version);
        const same = f.append();
        const retryResults = await Promise.all([
          f.repo.appendRevision("production", same),
          f.repo.appendRevision("production", same),
        ]);
        assert.deepEqual(retryResults[0], retryResults[1]);
        assert.equal(
          await f.db
            .collection<{ _id: string; [key: string]: unknown }>(
              "bookletRevisions",
            )
            .countDocuments(),
          2,
        );
      },
    );
    await t.test(
      "lease takeover fences stale workers; renewal/release and access revocation work",
      async () => {
        const f = await fixture();
        await f.ready();
        const stale = f.append();
        f.advance(10001);
        await assert.rejects(
          f.repo.appendRevision("production", stale),
          /expired or superseded/,
        );
        const lease = await f.lease();
        assert.equal(lease.fence, 2);
        await assert.rejects(
          f.repo.appendRevision("production", {
            ...stale,
            expectedVersion: lease.version,
          }),
          /expired or superseded/,
        );
        const renewed = await f.repo.renewLease("production", {
          ...f.mutation(),
          durationMs: 20000,
        });
        f.setVersion(renewed.version);
        assert.equal(renewed.fence, lease.fence);
        const releaseInput = f.mutation();
        const released = await f.repo.releaseLease("production", releaseInput);
        f.setVersion(released.version);
        assert.deepEqual(
          await f.repo.releaseLease("production", releaseInput),
          released,
        );
        await assert.rejects(
          f.repo.appendRevision("production", f.append()),
          /expired or superseded/,
        );
        await f.db
          .collection<{ _id: string; [key: string]: unknown }>("accountAccess")
          .insertOne({
            _id: actor.uid,
            role: "member",
            status: "suspended",
            notBefore: 0,
            revision: 1,
            updatedAt: new Date(),
          });
        await assert.rejects(f.repo.getBook("book"), /Account access/);
        await assert.rejects(
          f.repo.releaseLease("production", releaseInput),
          /Account access/,
        );
      },
    );
    await t.test(
      "source ownership, hashes and content identities cannot be forged",
      async () => {
        const f = await fixture();
        await f.ready();
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              content: {
                kind: "description",
                name: "Mira",
                description: "Child",
                continuityRules: [],
              },
            }),
          ),
          /Content kind/,
        );
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              content: {
                ...content,
                units: [{ ...content.units[0], characterIds: ["missing"] }],
              },
            }),
          ),
          /Unknown or incompatible/,
        );
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              sources: [
                { artifactId: "story", revisionId: "missing", sha256: hash },
              ],
            }),
          ),
          /not found/,
        );
        const first = await f.repo.appendRevision("production", f.append());
        f.setVersion(first.version);
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              sources: [
                {
                  artifactId: "story",
                  revisionId: first.revisionId!,
                  sha256: hash,
                },
              ],
            }),
          ),
          /hash mismatch/,
        );
        await f.db
          .collection<{ _id: string; [key: string]: unknown }>(
            "bookletRevisions",
          )
          .insertOne({
            _id: "foreign-revision",
            ownerId: "other",
            productionId: "other-production",
            artifactId: "other-artifact",
            ordinal: 1,
          });
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              sources: [
                {
                  artifactId: "other-artifact",
                  revisionId: "foreign-revision",
                  sha256: hash,
                },
              ],
            }),
          ),
          /not found/,
        );
      },
    );
    await t.test(
      "BSON limits reject without truncation or partial effects",
      async () => {
        const f = await fixture();
        await f.ready();
        const small = bookletRepository(f.db, actor, {
          now: f.now,
          limits: { revisionBytes: 1024 },
        });
        await assert.rejects(
          small.appendRevision(
            "production",
            f.append({
              content: {
                ...content,
                units: [{ ...content.units[0], prose: "x".repeat(2000) }],
              },
            }),
          ),
          /storage limit/,
        );
        assert.equal(
          await f.db
            .collection<{ _id: string; [key: string]: unknown }>(
              "bookletRevisions",
            )
            .countDocuments(),
          0,
        );
        const doc = await f.db
          .collection("bookletProductions")
          .findOne({ ownerId: actor.uid });
        const tight = bookletRepository(f.db, actor, {
          now: f.now,
          limits: { productionBytes: BSON.calculateObjectSize(doc!) + 10 },
        });
        await assert.rejects(
          tight.appendRevision("production", f.append()),
          /storage limit/,
        );
        assert.equal(
          await f.db
            .collection<{ _id: string; [key: string]: unknown }>(
              "bookletRevisions",
            )
            .countDocuments(),
          0,
        );
        assert.equal(
          (await f.repo.getArtifact("production", "story")).currentRevisionId,
          null,
        );
      },
    );
    await t.test(
      "terminal/expired production guards do not invalidate original committed receipts",
      async () => {
        const f = await fixture();
        await f.ready();
        const input = f.append();
        const saved = await f.repo.appendRevision("production", input);
        f.setVersion(saved.version);
        await f.db
          .collection("bookletProductions")
          .updateOne(
            { ownerId: actor.uid },
            { $set: { lifecycleState: "closed" } },
          );
        await assert.rejects(
          f.repo.appendRevision("production", f.append()),
          /not mutable/,
        );
        assert.deepEqual(
          await f.repo.appendRevision("production", input),
          saved,
        );
        await f.db.collection("bookletProductions").updateOne(
          { ownerId: actor.uid },
          {
            $set: {
              lifecycleState: "draft",
              expiresAt: new Date("2020-01-01"),
            },
          },
        );
        await assert.rejects(
          f.repo.appendRevision("production", f.append()),
          /not mutable/,
        );
        assert.equal(
          await f.db.collection("bookletRevisions").countDocuments(),
          1,
        );
      },
    );
    await t.test(
      "creation composes with order insertion in the caller transaction",
      async () => {
        const f = await fixture();
        const session = client.startSession();
        const order = {
          ...f.order,
          _id: "new-order",
          value: {
            ...f.order.value,
            id: "new-order",
            targetId: "new-production",
          },
        };
        const input = {
          ...f.creation,
          id: "new-production",
          orderId: "new-order",
          key: "new-production",
        };
        try {
          await assert.rejects(
            session.withTransaction(async () => {
              await f.db
                .collection<typeof order>("consumptionOrders")
                .insertOne(order, { session });
              await f.repo.createProduction(input, session);
              throw new Error("rollback production");
            }),
            /rollback production/,
          );
          await assert.rejects(
            f.repo.getProduction("new-production"),
            /not found/,
          );
          assert.equal(
            (await f.repo.getBook("book")).currentProductionId,
            "production",
          );
          await session.withTransaction(async () => {
            await f.db
              .collection<typeof order>("consumptionOrders")
              .insertOne(order, { session });
            await f.repo.createProduction(input, session);
          });
          assert.equal(
            (await f.repo.getProduction("new-production")).orderId,
            "new-order",
          );
        } finally {
          await session.endSession();
        }
      },
    );
    await t.test(
      "individual descriptions and roster preserve the legacy aggregate contract boundary",
      async () => {
        const f = await fixture();
        await f.ready();
        await f.subject({
          id: "mira",
          kind: "character",
          label: "Mira",
          pageRole: null,
        });
        await f.artifact("mira", "mira-description", "description");
        await f.artifact("book-subject", "roster", "roster");
        const description = await f.repo.appendRevision(
          "production",
          f.append({
            artifactId: "mira-description",
            content: {
              kind: "description",
              name: "Mira",
              description: "Yellow raincoat",
              continuityRules: [],
            },
          }),
        );
        f.setVersion(description.version);
        await f.repo.appendRevision(
          "production",
          f.append({
            artifactId: "roster",
            content: {
              kind: "roster",
              characterIds: ["mira"],
              locationIds: [],
            },
          }),
        );
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              content: {
                kind: "characters",
                entities: [],
              } as unknown as AppendInput["content"],
            }),
          ),
          /individual descriptions/,
        );
        assert.equal(
          (await f.repo.getRevision("production", description.revisionId!))
            .subjectId,
          "mira",
        );
      },
    );
    await t.test("pagination is bounded, stable and scoped", async () => {
      const f = await fixture();
      await f.ready();
      for (let i = 0; i < 3; i++) {
        const r = await f.repo.appendRevision("production", f.append());
        f.setVersion(r.version);
      }
      const first = await f.repo.listRevisions("production", "story", {
        limit: 1,
      });
      const second = await f.repo.listRevisions("production", "story", {
        limit: 2,
        cursor: first.cursor!,
      });
      assert.equal(
        new Set([...first.items, ...second.items].map((v) => v._id)).size,
        3,
      );
      assert.equal(second.cursor, null);
      await assert.rejects(
        f.repo.listBooks({ cursor: first.cursor! }),
        /Invalid pagination cursor/,
      );
      await assert.rejects(
        f.repo.listRevisions("production", "story", { limit: 101 }),
      );
      assert.equal((await f.repo.listProductions("book")).items.length, 1);
    });
    await t.test(
      "page and manifest drafts validate structure but never approve or complete",
      async () => {
        const f = await fixture();
        await f.ready();
        await f.subject({
          id: "page1",
          kind: "page",
          label: "Page",
          pageRole: "story",
        });
        await f.artifact("page1", "page-plan", "page-plan");
        await f.artifact("page1", "page-image", "page-image");
        await f.artifact("book-subject", "manifest", "book-manifest");
        const panel = {
          id: "panel",
          region: { x: 0, y: 0, width: 1, height: 1 },
          action: "Mira waves",
          characterIds: [],
          locationIds: [],
          manuscriptUnitIds: [],
          lettering: [],
        };
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              artifactId: "page-plan",
              content: {
                kind: "page-plan",
                panels: [panel, { ...panel, id: "p2" }, { ...panel, id: "p3" }],
              },
            }),
          ),
          /Panel count/,
        );
        const asset = { assetId: "retained-image", sha256: hash };
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              artifactId: "page-image",
              content: { kind: "page-image", asset },
            }),
          ),
          /explicit asset/,
        );
        const image = await f.repo.appendRevision(
          "production",
          f.append({
            artifactId: "page-image",
            content: { kind: "page-image", asset },
            assets: [asset],
          }),
        );
        f.setVersion(image.version);
        const savedImage = await f.repo.getRevision(
          "production",
          image.revisionId!,
        );
        const source = {
          artifactId: "page-image",
          revisionId: image.revisionId!,
          sha256: savedImage.contentHash,
        };
        const manifest = {
          kind: "book-manifest" as const,
          title: "Book",
          language,
          acceptedSources: [],
          pages: [
            {
              subjectId: "page1",
              role: "story" as const,
              index: 0,
              revision: source,
              asset,
              qualityReviewId: "future-review",
              approvalDecisionId: "future-decision",
            },
          ],
        };
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              artifactId: "manifest",
              content: { ...manifest, pages: [] },
            }),
          ),
        );
        await assert.rejects(
          f.repo.appendRevision(
            "production",
            f.append({
              artifactId: "manifest",
              content: manifest,
              assets: [asset],
            }),
          ),
          /does not match/,
        );
        await f.repo.appendRevision(
          "production",
          f.append({
            artifactId: "manifest",
            content: manifest,
            sources: [source],
            assets: [asset],
          }),
        );
        const p = await f.repo.getProduction("production");
        assert.equal(p.lifecycleState, "draft");
        assert.equal(p.currentManifestRevisionId, null);
        assert.equal(
          (await f.repo.getArtifact("production", "manifest"))
            .acceptedRevisionId,
          null,
        );
      },
    );
  } finally {
    await client.close();
    await mongo.stop();
  }
});
import { readFileSync } from "node:fs";
import {
  bookDocumentSchema,
  productionDocumentSchema,
  revisionDocumentSchema,
  writeReceiptSchema,
} from "../../src/lib/server/booklets/documents";

test("canonical document example matches persistence schemas and embedded references", () => {
  const example = JSON.parse(
    readFileSync(
      new URL(
        "../../docs/features/booklet-generation/model-document-example.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const c = example.collections;
  const v2Example = example.v2StorageExamples.production;
  const v2Parsed = productionV2Schema.parse({
    ...v2Example,
    createdAt: new Date(v2Example.createdAt),
    updatedAt: new Date(v2Example.updatedAt),
  });
  assert.equal(v2Parsed.documentVersion, 2);
  // A rollback from the #64 release reads productions that carry its fields.
  const next = {
    stopRequested: { at: new Date(0), reason: "account" },
    usage: {
      textCalls: 1,
      imageCalls: 0,
      nonPaidCalls: 0,
      managerTurns: 1,
      unresolved: 0,
      active: 0,
      steps: 1,
      elapsedMs: null,
      cost: { subtotal: "0", unknownRecords: 0, otherCurrencyRecords: 0 },
      readAt: new Date(0),
    },
  };
  const v2Next = productionV2Schema.parse({
    ...v2Example,
    ...next,
    createdAt: new Date(v2Example.createdAt),
    updatedAt: new Date(v2Example.updatedAt),
  });
  assert.deepEqual(
    { stopRequested: v2Next.stopRequested, usage: v2Next.usage },
    next,
  );
  const v2Revision = revisionV2Schema.parse({
    ...example.v2StorageExamples.revision,
    createdAt: new Date(example.v2StorageExamples.revision.createdAt),
  });
  assert.equal(v2Revision.contentHash, fingerprint(v2Revision.content));
  const v2Work = workV2Schema.parse({
    ...example.v2StorageExamples.work,
    createdAt: new Date(example.v2StorageExamples.work.createdAt),
    updatedAt: new Date(example.v2StorageExamples.work.updatedAt),
    reconciliation: {
      ...example.v2StorageExamples.work.reconciliation,
      leaseUntil: new Date(
        example.v2StorageExamples.work.reconciliation.leaseUntil,
      ),
    },
  });
  const v2Assessment = assessmentDocumentV2Schema.parse({
    ...example.v2StorageExamples.assessment,
    createdAt: new Date(example.v2StorageExamples.assessment.createdAt),
  });
  const v2Acceptance = acceptanceDocumentV2Schema.parse({
    ...example.v2StorageExamples.acceptance,
    createdAt: new Date(example.v2StorageExamples.acceptance.createdAt),
  });
  assert.equal(v2Assessment.callId, v2Work.callId);
  assert.equal(v2Assessment.assessment.targetHash, v2Revision.contentHash);
  assert.equal(v2Acceptance.revisionId, v2Revision._id);
  const human = humanRequestV2Schema.parse(
    example.v2StorageExamples.humanRequestReceipt.result.humanRequest,
  );
  assert.equal(
    human.presentationHash,
    fingerprint(human.formContent + "\n{{#$output.response#}}"),
  );
  assert.equal(human.targets[0].revisionId, v2Revision._id);
  assert.equal(
    v2Parsed.subjects[0].artifacts[0].acceptedRevisionId,
    v2Acceptance.revisionId,
  );
  assert.equal(
    v2Parsed.subjects[0].artifacts[0].currentRevisionId,
    v2Revision._id,
  );
  assert.deepEqual(v2Parsed.retryPolicy, {
    paidLlm: 2,
    paidImage: 0,
    nonPaid: 3,
  });
  const dated = (row: Record<string, unknown>) => ({
    ...row,
    createdAt: new Date(row.createdAt as string),
  });
  const b = bookDocumentSchema.parse({
    ...dated(c.bookletBooks[0]),
    updatedAt: new Date(c.bookletBooks[0].updatedAt),
  });
  const p = productionDocumentSchema.parse({
    ...dated(c.bookletProductions[0]),
    updatedAt: new Date(c.bookletProductions[0].updatedAt),
  });
  const revisions = c.bookletRevisions.map((r: Record<string, unknown>) =>
    revisionDocumentSchema.parse(dated(r)),
  );
  assert.equal(p.bookletId, b._id);
  for (const subject of p.subjects)
    for (const artifact of subject.artifacts) {
      const current = revisions.find(
        (r: { _id: string }) => r._id === artifact.currentRevisionId,
      )!;
      assert.equal(current.artifactId, artifact.id);
      assert.equal(current.subjectId, subject.id);
      assert.equal(artifact.acceptedRevisionId, null);
    }
  for (const r of revisions) {
    assert.equal(
      r.contentHash,
      fingerprint({
        hashVersion: 1,
        productionId: r.productionId,
        subjectId: r.subjectId,
        artifactId: r.artifactId,
        content: r.content,
        sources: r.sources,
        assets: r.assets,
      }),
    );
    for (const source of r.sources)
      assert.equal(
        revisions.find((s: { _id: string }) => s._id === source.revisionId)!
          .contentHash,
        source.sha256,
      );
  }
  for (const receipt of c.bookletRepositoryWrites)
    writeReceiptSchema.parse(dated(receipt));
  assert.equal("artifacts" in c, false);
});
