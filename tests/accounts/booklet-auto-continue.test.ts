import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoClient, type Db, type Document } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  createCatalogIndexes,
  previewCatalog,
  publishCatalog,
  saveCatalogDraft,
} from "../../src/lib/server/commerce/catalogs";
import { createConsumptionIndexes } from "../../src/lib/server/commerce/orders";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import { readSettings } from "../../src/lib/server/settings";
import { orchestratorSchema } from "../../src/lib/contracts/runs";
import { aiJobs } from "../../src/lib/server/ai/jobs";
import { creativeFieldsSchema } from "../../src/lib/server/booklets/documents";
import { bookletApplication } from "../../src/lib/server/booklets/application";
import { bookletDomainV2 } from "../../src/project/booklets/domain";
import {
  AUTO_CONTINUE_GRACE_MS,
  AUTO_CONTINUE_MAX_TRIES,
  autoContinueMaintenance,
  carryOnBooklet,
  continueSettled,
  resetAutoContinueMaintenance,
} from "../../src/lib/server/booklets/auto-continue";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { requestBookletStop } from "../../src/lib/server/booklets/stop-requests";
import { bookletLifecycleV2 } from "../../src/lib/server/booklets/lifecycle-v2";
import { createBookletMcpToolsV2 } from "../../src/lib/server/booklets/mcp-tools-v2";
import { settlementDependencies } from "../../src/lib/server/ai/settlement";
import { processOneAiJob } from "../../src/lib/server/ai/worker";
import { createAiJob } from "../../src/lib/server/ai/jobs";
import type {
  ProviderExecution,
  WorkflowProvider,
} from "../../src/lib/server/ai/types";
import { stopReplSet } from "./booklet-test-helpers";

const admin = { uid: "admin", auth_time: 1 };
const owner = { uid: "owner", authTime: 1 };
const types = [
  { id: "booklet", schemaVersion: 1, fields: creativeFieldsSchema },
];
const language = { tag: "en", direction: "ltr" as const };
const canvas = { width: 1024, height: 1024, mime: "image/png" as const };
const profile = { id: "profile", revision: 1 };
const fields = {
  executionProfileId: profile.id,
  executionProfileRevision: profile.revision,
  storyPages: 4,
  includeCover: true,
  maxCharacters: 2,
  maxLocations: 2,
  maxPanelsPerPage: 3,
  styleSamples: 1,
  canvas,
  languages: [language],
  repairLimitPerOutput: 1,
  execution: {
    maxTextCalls: 50,
    maxImageCalls: 10,
    maxWorkflowSteps: 100,
    maxElapsedSeconds: 3600,
    spendingCeiling: { amountMinor: 100, currency: "USD" },
  },
};
const capacity = {
  ...profile,
  maxStoryPages: 8,
  coverSupported: true,
  maxCharacters: 4,
  maxLocations: 4,
  maxPanelsPerPage: 4,
  maxStyleSamples: 2,
  canvases: [canvas],
  languages: [language],
};
const retryDefaults = { paidLlm: 1, paidImage: 0, nonPaid: 2 };
const brief = {
  idea: "A lantern learns to glow.",
  audience: "Children",
  language,
  characters: ["Lantern"],
  locations: ["Harbour"],
  visualPreferences: "Soft watercolour",
};

function terms(revision: number, credits: number) {
  return {
    kind: "consumption",
    terms: {
      identity: { id: "booklet-small", revision, schemaVersion: 1 },
      productType: "booklet",
      productSchemaVersion: 1,
      credits,
      allowances: [
        { category: "story", unit: "request", included: 1, extraCredits: 5 },
        { category: "style", unit: "subject", included: 1, extraCredits: 3 },
        {
          category: "reference",
          unit: "subject",
          included: 1,
          extraCredits: 3,
        },
        { category: "page", unit: "subject", included: 0, extraCredits: 3 },
      ],
      entitlementDays: null,
    },
    fields,
  };
}

test("booklet auto continue", async (t) => {
  const previous = {
    mode: process.env.DIFY_MODE,
    key: process.env.DIFY_KEY_FIXTURE,
  };
  process.env.DIFY_MODE = "fake";
  process.env.DIFY_KEY_FIXTURE = "fixture-not-a-key";
  const mongo = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1, ip: "127.0.0.1", storageEngine: "wiredTiger" },
  });
  const client = new MongoClient(mongo.getUri());
  let serial = 0;

  async function publish(db: Db, revision: number, credits: number) {
    const saved = await saveCatalogDraft(
      db,
      admin,
      terms(revision, credits),
      revision - 1,
      types,
    );
    const preview = await previewCatalog(db, admin, saved.id, types);
    return publishCatalog(db, admin, saved.id, revision, preview.hash, types);
  }
  async function orchestrator(db: Db, id: string, revision = 1) {
    const definition = orchestratorSchema.parse({
      id,
      name: "Booklet",
      description: "Fixture",
      order: 0,
      keyEnv: "DIFY_KEY_FIXTURE",
      workflowId: "00000000-0000-4000-8000-000000000001",
      enabled: true,
      domainAdapter: { id: "booklet", version: "2" },
      responseMode: "raw-v1",
      legacyInputs: [],
      inputs: [],
      pricing: null,
      recovery: null,
    });
    await db.collection("orchestrators").insertOne({
      _id: id as never,
      revision,
      definition,
      validated: true,
      updatedAt: new Date(),
    });
  }
  async function policy(db: Db, orchestratorId: string, extra: object = {}) {
    await db.collection("bookletWorkflowPolicies").insertOne({
      profileId: profile.id,
      profileRevision: profile.revision,
      orchestratorId,
      configurationRevision: 1,
      capacity,
      retryDefaults,
      ...extra,
    });
  }
  async function fixture(credits = 500) {
    const db = client.db("booklet_application_" + ++serial);
    await createCreditIndexes(db);
    await createCatalogIndexes(db);
    await createConsumptionIndexes(db);
    await bookletsServerExtension.indexes!(db);
    await db.collection("accountAccess").insertOne({
      _id: admin.uid as never,
      role: "admin",
      status: "active",
      notBefore: 0,
      revision: 0,
    });
    if (credits)
      await grantCredits(db, owner.uid, "initial", {
        amount: credits,
        source: "purchase",
        reference: "fixture",
      });
    await readSettings(db);
    await db
      .collection("baseSettings")
      .updateOne(
        { _id: "base" as never },
        { $set: { "settings.runs.enabled": true } },
      );
    const catalog = await publish(db, 1, 20);
    await orchestrator(db, "booklet-v2");
    await policy(db, "booklet-v2");
    return { db, catalog, app: bookletApplication(db, owner, { types }) };
  }
  const start = (
    catalog: { id: string; revision: number; hash: string },
    key = randomUUID(),
    overrides: object = {},
  ) => ({
    action: "start",
    key,
    catalogId: catalog.id,
    revision: catalog.revision,
    quoteHash: catalog.hash,
    acceptedCredits: 20,
    title: "The lantern",
    brief,
    ...overrides,
  });
  const charges = (db: Db) =>
    db.collection("consumptionCharges").countDocuments();
  const jobs = (db: Db) => db.collection("aiJobs").countDocuments();
  async function settle(db: Db, runId: string, status: "succeeded" | "failed") {
    const job = await db
      .collection("aiJobs")
      .findOne({ "run.logicalId": runId }, { sort: { createdAt: -1 } });
    await db
      .collection("consumptionWorkflows")
      .updateOne(
        { _id: job!.consumption.workflowId },
        { $set: { jobId: job!._id } },
      );
    await db.collection("aiJobs").updateOne(
      { _id: job!._id },
      {
        $set: {
          status,
          terminationEvidence:
            status === "succeeded" ? "provider-completed" : "provider-failed",
        },
      },
    );
    return job!;
  }

  // Ends the booklet's newest Run the way the worker settles one: failed with verified
  // termination and the Manager's outcome, with the mark the settlement writes.
  // The code "crash" is a workflow the provider reports failed, with no outcome.
  async function endRun(db: Db, runId: string, code: string, progress = true) {
    const job = await settle(db, runId, "failed");
    // The Run's specialist step that finished: the signal that it made progress.
    if (progress)
      await db.collection("bookletWork").insertOne({
        _id: randomUUID() as never,
        ownerId: owner.uid,
        productionId: job.run.target.id,
        runId: job._id,
        service: "story-planner",
        callId: randomUUID(),
        actionKey: randomUUID(),
        retryOrdinal: 0,
        status: "succeeded",
      });
    const execution =
      code === "crash"
        ? { status: "failed", outputs: null }
        : {
            status: "succeeded",
            outputs: {
              booklet_result: JSON.stringify({
                status: "partial",
                code,
                reason: "Out of steps.",
              }),
            },
          };
    await db.collection("aiJobs").updateOne(
      { _id: job._id },
      {
        $set: {
          execution,
          createdAt: new Date(Date.now() - 50_000 + serial),
        },
      },
    );
    const saved = (await aiJobs(db).findOne({
      _id: job._id as unknown as string,
    }))!;
    const session = db.client.startSession();
    try {
      await session.withTransaction(() =>
        bookletDomainV2.settling!(db, saved, execution as never, session),
      );
    } finally {
      await session.endSession();
    }
    return (await aiJobs(db).findOne({ _id: job._id as unknown as string }))!;
  }
  const records = (db: Db, event: string) =>
    db.collection<Document>("runtimeLogs").find({ event }).toArray();
  const production = (db: Db, id: string) =>
    db.collection<Document>("bookletProductions").findOne({ _id: id as never });

  try {
    await t.test(
      "a Run that ended at its step budget is continued once, with no page and no charge",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        assert.equal(stopped.autoContinue?.state, "due");
        assert.equal(await jobs(db), 1);
        // The worker's call at the end of the attempt, as many times as it likes.
        await continueSettled(db, stopped);
        await continueSettled(db, stopped);
        assert.equal(await jobs(db), 2);
        assert.equal(await charges(db), 1);
        const marked = (await aiJobs(db).findOne({ _id: stopped._id }))!;
        assert.equal(marked.autoContinue?.state, "started");
        const next = (await aiJobs(db).findOne(
          { _id: { $ne: stopped._id } },
          { sort: { createdAt: -1 } },
        ))!;
        assert.equal(next.run?.logicalId, started.runId);
        assert.equal(next.credits, 0);
        const events = await records(db, "booklet-auto-continued");
        assert.equal(events.length, 1);
        assert.equal(events[0].step.productionId, started.productionId);
        assert.equal(JSON.stringify(events[0]).includes("lantern"), false);
        assert.equal(
          (await records(db, "booklet-auto-continue-refused")).length,
          0,
        );
        // The page shows the new Run working, not a pause.
        const view = await app.conversation(started.productionId);
        assert.equal(view.autoContinue, false);
        assert.equal(view.working, true);
      },
    );

    await t.test(
      "the page shows the book carrying on until the server decides, then the pause on a refusal",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        const before = await app.conversation(started.productionId);
        assert.equal(before.autoContinue, true);
        assert.equal(before.pause, "run-length");
        await db
          .collection("accountAccess")
          .updateOne(
            { _id: owner.uid as never },
            { $set: { status: "suspended" } },
            { upsert: true },
          );
        await carryOnBooklet(db, stopped._id);
        assert.equal(
          (await aiJobs(db).findOne({ _id: stopped._id }))!.autoContinue?.state,
          "declined",
        );
        // The account is active again: the page shows the pause, not a book carrying on.
        await db
          .collection("accountAccess")
          .updateOne(
            { _id: owner.uid as never },
            { $set: { status: "active" } },
          );
        assert.equal(
          (await app.conversation(started.productionId)).autoContinue,
          false,
        );
        assert.equal(await jobs(db), 1);
      },
    );

    await t.test(
      "the fourth Run in a row at the step budget is not continued; another outcome resets the count",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        for (let n = 1; n <= 3; n++) {
          const stopped = await endRun(db, started.runId, "step_budget");
          await continueSettled(db, stopped);
          assert.equal(await jobs(db), n + 1, `run ${n} was continued`);
        }
        const fourth = await endRun(db, started.runId, "step_budget");
        assert.equal(fourth.autoContinue?.state, "due");
        await continueSettled(db, fourth);
        assert.equal(await jobs(db), 4);
        const closed = (await aiJobs(db).findOne({ _id: fourth._id }))!;
        assert.deepEqual(
          [closed.autoContinue?.state, closed.autoContinue?.reason],
          ["declined", "limit"],
        );
        const refused = await records(db, "booklet-auto-continue-refused");
        assert.equal(refused.length, 1);
        assert.deepEqual(refused[0].step.byReason, { limit: 1 });
        assert.equal(
          (await app.conversation(started.productionId)).autoContinue,
          false,
        );
        assert.equal(
          (await app.conversation(started.productionId)).pause,
          "run-length",
        );
        // The creator's own Continue still works, and a Run that ended otherwise resets.
        await app.command(started.productionId, {
          action: "continue",
          key: randomUUID(),
        });
        const paused = await endRun(db, started.runId, "paused");
        assert.equal(paused.autoContinue, undefined);
        await app.command(started.productionId, {
          action: "continue",
          key: randomUUID(),
        });
        const again = await endRun(db, started.runId, "step_budget");
        await continueSettled(db, again);
        assert.equal(await jobs(db), 7);
      },
    );

    await t.test(
      "a Run whose workflow crashed is continued once without a charge; a second crash in a row waits for the creator (#251, Dify run 64ff4e90)",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        // It crashed before any step finished, as when the first app call timed out.
        const crashed = await endRun(db, started.runId, "crash", false);
        assert.equal(crashed.autoContinue?.state, "due");
        const shown = await app.conversation(started.productionId);
        assert.equal(shown.autoContinue, true);
        await continueSettled(db, crashed);
        await continueSettled(db, crashed);
        assert.equal(await jobs(db), 2);
        assert.equal(await charges(db), 1);
        const second = await endRun(db, started.runId, "crash");
        await continueSettled(db, second);
        assert.equal(await jobs(db), 2);
        assert.equal(
          (await aiJobs(db).findOne({ _id: second._id }))!.autoContinue?.reason,
          "limit",
        );
        const paused = await app.conversation(started.productionId);
        assert.equal(paused.autoContinue, false);
        assert.equal(paused.pause, "provider-error");
        // The creator's own Continue still works. Step budgets and crashes together
        // still stop at four in a row.
        await app.command(started.productionId, {
          action: "continue",
          key: randomUUID(),
        });
        const budget = await endRun(db, started.runId, "step_budget");
        await continueSettled(db, budget);
        assert.equal(await jobs(db), 4);
        const fourth = await endRun(db, started.runId, "crash");
        await continueSettled(db, fourth);
        assert.equal(await jobs(db), 4);
        assert.equal(
          (await aiJobs(db).findOne({ _id: fourth._id }))!.autoContinue?.reason,
          "limit",
        );

        // A step the crashed Run sent but never started is released first (Dify runs
        // 77f25280, cc506968 and 64ff4e90 crashed while sending one).
        const sent = await fixture();
        const sending = await sent.app.start(start(sent.catalog));
        const row = (await sent.db.collection("aiJobs").findOne({}))!;
        await sent.db.collection("bookletWork").insertOne({
          _id: "sent" as never,
          ownerId: owner.uid,
          productionId: sending.productionId,
          runId: row._id,
          service: "quality-reviewer",
          callId: "review-1",
          actionKey: "review-1",
          retryOrdinal: 0,
          status: "dispatching",
        });
        const waiting = await endRun(sent.db, sending.runId, "crash", false);
        await continueSettled(sent.db, waiting);
        assert.equal(await jobs(sent.db), 1);
        assert.equal(
          (await aiJobs(sent.db).findOne({ _id: waiting._id }))!.autoContinue
            ?.state,
          "due",
        );
        await sent.db
          .collection("bookletWork")
          .updateOne({ _id: "sent" as never }, { $set: { status: "failed" } });
        await autoContinueMaintenance(
          sent.db,
          new Date(Date.now() + AUTO_CONTINUE_GRACE_MS + 1_000),
        );
        assert.equal(await jobs(sent.db), 2);

        // A stop the creator asked for is never undone by a crash.
        const stopped = await fixture();
        const run = await stopped.app.start(start(stopped.catalog));
        await stopped.db
          .collection("aiJobs")
          .updateOne(
            { "run.logicalId": run.runId },
            { $set: { cancelRequested: true } },
          );
        const ended = await endRun(stopped.db, run.runId, "crash");
        assert.equal(ended.autoContinue, undefined);
      },
    );

    await t.test(
      "a stop flag, a failed or paused Run, and an unfinished or expired book are not continued",
      async () => {
        for (const [name, flag] of [
          ["account", "account"],
          ["run", "run"],
          ["change", "change"],
        ] as const) {
          const { db, catalog, app } = await fixture();
          const started = await app.start(start(catalog));
          const stopped = await endRun(db, started.runId, "step_budget");
          const session = db.client.startSession();
          try {
            await session.withTransaction(() =>
              requestBookletStop(
                db,
                { ownerId: owner.uid, productionId: started.productionId },
                flag,
                session,
              ),
            );
          } finally {
            await session.endSession();
          }
          await continueSettled(db, stopped);
          assert.equal(await jobs(db), 1, name);
          assert.equal(
            (await aiJobs(db).findOne({ _id: stopped._id }))!.autoContinue
              ?.reason,
            `stop-${flag}`,
            name,
          );
          // The creator's Continue still clears the flag and starts the Run.
          await app.command(started.productionId, {
            action: "continue",
            key: randomUUID(),
          });
          assert.equal(await jobs(db), 2, name);
        }
        // A Run that paused on purpose, or stopped for its own reason, is never marked.
        for (const code of [
          "paused",
          "usage_gate",
          "loop_guard",
          "uncertain",
          "child_failed",
        ]) {
          const { db, catalog, app } = await fixture();
          const started = await app.start(start(catalog));
          const ended = await endRun(db, started.runId, code);
          assert.equal(ended.autoContinue, undefined, code);
          await continueSettled(db, ended);
          assert.equal(await carryOnBooklet(db, ended._id), false, code);
          assert.deepEqual(await app.carryOn(started.productionId, ended._id), {
            started: false,
            reason: "not-ended-early",
          });
          assert.equal(await jobs(db), 1, code);
        }
        {
          const { db, catalog, app } = await fixture();
          const started = await app.start(start(catalog));
          const failed = await settle(db, started.runId, "failed");
          await continueSettled(db, failed as never);
          assert.equal(await jobs(db), 1);
        }
        // A booklet that is no longer unfinished or whose entitlement ended: declined.
        for (const [reason, change] of [
          ["not-in-progress", { lifecycleState: "completed" }],
          ["expired", { expiresAt: new Date(Date.now() - 1000) }],
        ] as const) {
          const { db, catalog, app } = await fixture();
          const started = await app.start(start(catalog));
          const stopped = await endRun(db, started.runId, "step_budget");
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: started.productionId as never },
              { $set: change },
            );
          assert.deepEqual(
            await app.carryOn(started.productionId, stopped._id),
            {
              started: false,
              reason,
            },
          );
          assert.equal(await jobs(db), 1, reason);
          assert.equal(await charges(db), 1, reason);
        }
      },
    );

    await t.test(
      "an open question, an unfinished start, or a newer Run is not continued",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        // The creator got there first: the server finds a newer Run and starts nothing.
        await app.command(started.productionId, {
          action: "continue",
          key: randomUUID(),
        });
        assert.deepEqual(await app.carryOn(started.productionId, stopped._id), {
          started: false,
          reason: "superseded",
        });
        await continueSettled(db, stopped);
        assert.equal(await jobs(db), 2);
        assert.equal(
          (await records(db, "booklet-auto-continue-refused")).length,
          0,
        );
        // A start the creator committed but that has no Run yet is resumed, not continued.
        const open = await fixture();
        const second = await open.app.start(start(open.catalog));
        const ended = await endRun(open.db, second.runId, "step_budget");
        await open.db.collection("consumptionOrders").updateMany(
          {},
          {
            $set: { activeWorkflow: "committed-without-run" },
          },
        );
        await open.db.collection("consumptionWorkflows").insertOne({
          _id: "committed-without-run" as never,
          uid: owner.uid,
          orderId: (await production(open.db, second.productionId))!.orderId,
          state: "active",
          jobId: null,
        } as never);
        assert.deepEqual(
          await open.app.carryOn(second.productionId, ended._id),
          {
            started: false,
            reason: "unfinished-start",
          },
        );
        assert.equal(await jobs(open.db), 1);
      },
    );

    await t.test(
      "a crash right after a story change keeps the change, starts one Run and charges nothing more (#251, review of #375)",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const id = started.productionId;
        await endRun(db, started.runId, "paused");
        const wallets = () =>
          db
            .collection("creditWallets")
            .find()
            .project({ balance: 1, reserved: 1, debt: 1 })
            .toArray();
        // The first story change is included in the package; the second one is paid.
        for (const credits of [0, 5]) {
          const scope = {
            requestId: randomUUID(),
            expectedVersion: (await app.view(id)).version,
            category: "story" as const,
            subjects: [],
          };
          const quote = (await app.command(id, {
            action: "quote-revision",
            ...scope,
          })) as { quoteHash: string; credits: number };
          assert.equal(quote.credits, credits);
          const revision = (await app.command(id, {
            action: "start-revision",
            ...scope,
            quoteHash: quote.quoteHash,
            acceptedCredits: quote.credits,
          })) as { runId: string };
          const changed = (await production(db, id))!;
          assert.ok(changed.revisionChargeId);
          const paid = await charges(db);
          const ran = await jobs(db);
          const crashed = await endRun(db, revision.runId, "crash", false);
          // After the crash settled, before the server carries the book on.
          const held = await wallets();
          await continueSettled(db, crashed);
          await continueSettled(db, crashed);
          assert.equal(await jobs(db), ran + 1);
          assert.equal(await charges(db), paid);
          assert.deepEqual(await wallets(), held);
          const kept = (await production(db, id))!;
          assert.equal(kept.revisionChargeId, changed.revisionChargeId);
          assert.deepEqual(kept.brief, changed.brief);
          assert.equal((await app.conversation(id)).working, true);
          await endRun(db, revision.runId, "paused");
        }
      },
    );

    for (const how of ["paused", "crash"])
      await t.test(
        `a checkpoint call of the Run that ended never overwrites what Continue wrote (${how}, #258, #251)`,
        async () => {
          const { db, catalog, app } = await fixture();
          const started = await app.start(start(catalog));
          const id = started.productionId;
          const first = (await db.collection<Document>("aiJobs").findOne({}))!;
          await db
            .collection("consumptionWorkflows")
            .updateOne(
              { _id: first.consumption.workflowId },
              { $set: { jobId: first._id } },
            );
          await db.collection("aiJobs").updateOne(
            { _id: first._id },
            {
              $set: {
                status: "running",
                runId: "native-first",
                execution: { status: "running" },
              },
            },
          );
          const running = (await aiJobs(db).findOne({
            _id: first._id as unknown as string,
          }))!;
          // `between` runs once inside a call: after its Run was found live and the
          // production was read, before anything is written.
          let between: (() => Promise<void>) | undefined;
          const raced = new Proxy(db, {
            get(target, property) {
              const value = Reflect.get(target, property, target);
              if (typeof value !== "function") return value;
              return (...args: unknown[]) => {
                const found = value.apply(target, args);
                if (property !== "collection" || !between) return found;
                if (args[0] !== "bookletRepositoryWrites") return found;
                const step = between;
                between = undefined;
                return {
                  findOne: async (...query: unknown[]) => {
                    await step();
                    return found.findOne(...query);
                  },
                };
              };
            },
          });
          const checkpoint = createBookletMcpToolsV2(() => raced).find(
            (tool) => tool.name === "booklet_checkpoint_v2",
          )!;
          const call = (
            expectedVersion: number,
            fence: number,
            state: object,
          ) =>
            checkpoint.run(
              {
                runContext: "c".repeat(43),
                request: JSON.stringify({ expectedVersion, fence, state }),
              },
              {
                // Authorized while it was live, as a call already on its way was.
                ownedRun: running,
                clientId: "fixture",
                signal: new AbortController().signal,
              } as never,
            );
          // Live, the same call is accepted: the refusals below are not a malformed call.
          await call(0, 0, {
            pending: { action: "pause", reason: "Waiting." },
          });
          const before = (await production(db, id))!;
          assert.deepEqual(
            [before.checkpointVersion, before.fenceCounter],
            [1, 1],
          );

          // The Run ends and the creator presses Continue while a late call is on its way.
          const late = { pending: { action: "pause", reason: "Late." } };
          let continued = undefined as Document | undefined;
          between = async () => {
            const ended = await endRun(db, started.runId, how, false);
            // The server carries a crashed Run on by itself, right after it settled.
            if (how === "crash") await continueSettled(db, ended);
            else
              await app.command(id, { action: "continue", key: randomUUID() });
            continued = (await production(db, id))!;
          };
          await assert.rejects(call(1, 1, late), /the production changed/);
          assert.ok(continued, "Continue ran inside the late call");
          assert.equal(await jobs(db), 2);
          // Continue edited the checkpoint and raised neither number, so the late call
          // carried current ones: only the production's own version refused it.
          assert.equal(continued.checkpoint.pending, null);
          assert.deepEqual(
            [continued.checkpointVersion, continued.fenceCounter],
            [1, 1],
          );
          assert.ok(continued.version > before.version);
          // A call that arrives afterwards: its Run is no longer live.
          await assert.rejects(call(1, 1, late), /Booklet record not found/);
          assert.deepEqual(await production(db, id), continued);
        },
      );

    await t.test(
      "concurrent triggers, and the creator's press at the same time, start one Run",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        await Promise.all([
          continueSettled(db, stopped),
          continueSettled(db, stopped),
          carryOnBooklet(db, stopped._id),
          autoContinueMaintenance(db, new Date(Date.now() + 60_000)),
        ]);
        assert.equal(await jobs(db), 2);
        assert.equal(await charges(db), 1);
        assert.equal((await records(db, "booklet-auto-continued")).length, 1);

        const racing = await fixture();
        const run = await racing.app.start(start(racing.catalog));
        const budget = await endRun(racing.db, run.runId, "step_budget");
        const results = await Promise.allSettled([
          continueSettled(racing.db, budget),
          racing.app.command(run.productionId, {
            action: "continue",
            key: randomUUID(),
          }),
          carryOnBooklet(racing.db, budget._id),
        ]);
        assert.equal(
          await jobs(racing.db),
          2,
          JSON.stringify(results.map((r) => r.status)),
        );
        assert.equal(await charges(racing.db), 1);
      },
    );

    await t.test(
      "the worker's maintenance cycle continues a Run whose settling worker did not",
      async () => {
        const { db, catalog } = await fixture();
        const started = await bookletApplication(db, owner, { types }).start(
          start(catalog),
        );
        const stopped = await endRun(db, started.runId, "step_budget");
        // Settled just now: left to the worker that settled it.
        resetAutoContinueMaintenance();
        assert.equal(await autoContinueMaintenance(db, new Date()), false);
        assert.equal(await jobs(db), 1);
        // The worker restarted before it acted: a later cycle picks the Run up, once.
        resetAutoContinueMaintenance();
        const later = new Date(Date.now() + AUTO_CONTINUE_GRACE_MS + 1000);
        assert.equal(await autoContinueMaintenance(db, later), true);
        assert.equal(await autoContinueMaintenance(db, later), false);
        resetAutoContinueMaintenance();
        assert.equal(await autoContinueMaintenance(db, later), false);
        assert.equal(await jobs(db), 2);
        assert.equal(
          (await aiJobs(db).findOne({ _id: stopped._id }))!.autoContinue?.state,
          "started",
        );
        // An error that is not a refusal is tried again, then left to the creator.
        const flaky = await fixture();
        const run = await flaky.app.start(start(flaky.catalog));
        const budget = await endRun(flaky.db, run.runId, "step_budget");
        await flaky.db
          .collection("aiJobs")
          .updateOne(
            { _id: budget._id as never },
            { $set: { "run.target.id": "x".repeat(300) } },
          );
        for (let n = 1; n <= AUTO_CONTINUE_MAX_TRIES; n++)
          await carryOnBooklet(flaky.db, budget._id);
        const left = (await aiJobs(flaky.db).findOne({ _id: budget._id }))!;
        assert.deepEqual(
          [left.autoContinue?.state, left.autoContinue?.reason],
          ["declined", "error"],
        );
        assert.equal(await jobs(flaky.db), 1);
      },
    );

    const fill = (db: Db, n: number) =>
      db.collection("aiJobs").insertMany(
        Array.from({ length: n }, (_, i) => ({
          _id: `filler-${i}` as never,
          uid: owner.uid,
          status: "queued",
        })),
      );
    const unfill = (db: Db) =>
      db.collection("aiJobs").deleteMany({ _id: /^filler-/ as never });

    await t.test(
      "a start that cannot begin yet is retried with the same key, then given up",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        // The account's concurrency cap: the flow commits, the Run cannot be queued.
        await fill(db, 5);
        assert.equal(await carryOnBooklet(db, stopped._id), false);
        let mark = (await aiJobs(db).findOne({ _id: stopped._id }))!
          .autoContinue;
        assert.deepEqual([mark?.state, mark?.tries], ["due", 1]);
        assert.equal(
          await db
            .collection("consumptionWorkflows")
            .countDocuments({ jobId: null }),
          1,
        );
        assert.equal(
          (await app.conversation(started.productionId)).autoContinue,
          true,
        );
        // Capacity returns: the same key resumes its own flow and starts exactly one Run.
        await unfill(db);
        assert.equal(await carryOnBooklet(db, stopped._id), true);
        assert.equal(await jobs(db), 2);
        assert.equal(await charges(db), 1);
        assert.equal((await records(db, "booklet-auto-continued")).length, 1);

        // Past the retry bound the Run is declined and the page shows Continue.
        const late = await fixture();
        const run = await late.app.start(start(late.catalog));
        const budget = await endRun(late.db, run.runId, "step_budget");
        await fill(late.db, 5);
        await late.db
          .collection("aiJobs")
          .updateOne(
            { _id: budget._id as never },
            { $set: { "autoContinue.at": new Date(Date.now() - 3 * 60_000) } },
          );
        await carryOnBooklet(late.db, budget._id);
        mark = (await aiJobs(late.db).findOne({ _id: budget._id }))!
          .autoContinue;
        assert.deepEqual(
          [mark?.state, mark?.reason],
          ["declined", "start-pending"],
        );
        assert.equal(
          (await late.app.conversation(run.productionId)).autoContinue,
          false,
        );
        // The bound is on tries too.
        const many = await fixture();
        const third = await many.app.start(start(many.catalog));
        const last = await endRun(many.db, third.runId, "step_budget");
        await fill(many.db, 5);
        for (let n = 0; n < AUTO_CONTINUE_MAX_TRIES; n++)
          await carryOnBooklet(many.db, last._id);
        assert.equal(
          (await aiJobs(many.db).findOne({ _id: last._id }))!.autoContinue
            ?.state,
          "declined",
        );
      },
    );

    await t.test(
      "Runs disabled leaves the mark due and commits no flow; no progress is declined",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        await db
          .collection("baseSettings")
          .updateOne(
            { _id: "base" as never },
            { $set: { "settings.runs.enabled": false } },
          );
        assert.equal(await carryOnBooklet(db, stopped._id), false);
        assert.equal(
          (await aiJobs(db).findOne({ _id: stopped._id }))!.autoContinue?.state,
          "due",
        );
        assert.equal(
          await db
            .collection("consumptionWorkflows")
            .countDocuments({ jobId: null }),
          0,
        );
        await db
          .collection("baseSettings")
          .updateOne(
            { _id: "base" as never },
            { $set: { "settings.runs.enabled": true } },
          );
        assert.equal(await carryOnBooklet(db, stopped._id), true);

        // A Run that finished no step and no acceptance shows the pause instead.
        const idle = await fixture();
        const run = await idle.app.start(start(idle.catalog));
        const budget = await endRun(idle.db, run.runId, "step_budget", false);
        await continueSettled(idle.db, budget);
        assert.equal(await jobs(idle.db), 1);
        assert.deepEqual(
          (await aiJobs(idle.db).findOne({ _id: budget._id }))!.autoContinue
            ?.reason,
          "no-progress",
        );
        // A Manager's own row is not progress; an acceptance is.
        const manager = await fixture();
        const second = await manager.app.start(start(manager.catalog));
        const mgr = await endRun(
          manager.db,
          second.runId,
          "step_budget",
          false,
        );
        await manager.db.collection("bookletWork").insertOne({
          _id: "m" as never,
          ownerId: owner.uid,
          productionId: second.productionId,
          runId: mgr._id,
          service: "manager",
          callId: randomUUID(),
          actionKey: randomUUID(),
          retryOrdinal: 0,
          status: "succeeded",
        });
        assert.deepEqual(
          await manager.app.carryOn(second.productionId, mgr._id),
          { started: false, reason: "no-progress" },
        );
        await manager.db.collection("bookletAcceptances").insertOne({
          _id: "a" as never,
          ownerId: owner.uid,
          productionId: second.productionId,
          runId: mgr._id,
        });
        assert.deepEqual(
          await manager.app.carryOn(second.productionId, mgr._id),
          {
            started: true,
          },
        );
      },
    );

    await t.test(
      "a stop flagged during the continue is not cleared by the server; a started Run closes as started on retry",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const stopped = await endRun(db, started.runId, "step_budget");
        const flag = async () => {
          const session = db.client.startSession();
          try {
            await session.withTransaction(() =>
              requestBookletStop(
                db,
                { ownerId: owner.uid, productionId: started.productionId },
                "run",
                session,
              ),
            );
          } finally {
            await session.endSession();
          }
        };
        await flag();
        // The server's Continue transaction refuses a flagged book itself.
        await assert.rejects(
          bookletLifecycleV2(db, owner).continue(
            started.productionId,
            randomUUID(),
            undefined,
            { refuseStopped: true },
          ),
          /stopped/,
        );
        assert.ok((await production(db, started.productionId))!.stopRequested);
        assert.equal(await jobs(db), 1);
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: started.productionId as never },
            { $unset: { stopRequested: "" } },
          );
        // The Run started but its mark was not closed: the retry closes it as started.
        assert.deepEqual(await app.carryOn(started.productionId, stopped._id), {
          started: true,
        });
        assert.equal(await carryOnBooklet(db, stopped._id), true);
        const mark = (await aiJobs(db).findOne({ _id: stopped._id }))!
          .autoContinue;
        assert.equal(mark?.state, "started");
        assert.equal(await jobs(db), 2);
        assert.equal((await records(db, "booklet-auto-continued")).length, 1);
      },
    );

    await t.test(
      "the settlement mark is guarded in its write; a hook failure never fails the settlement",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const result = {
          status: "succeeded",
          outputs: {
            booklet_result: JSON.stringify({
              status: "partial",
              code: "step_budget",
            }),
          },
        } as unknown as ProviderExecution;
        const mark = async (set: object) => {
          const job = (await db
            .collection("aiJobs")
            .findOne({ "run.logicalId": started.runId }))!;
          await db
            .collection("aiJobs")
            .updateOne({ _id: job._id }, { $set: set });
          const saved = (await aiJobs(db).findOne({ _id: job._id as never }))!;
          const session = db.client.startSession();
          try {
            await session.withTransaction(() =>
              bookletDomainV2.settling!(db, saved, result, session),
            );
          } finally {
            await session.endSession();
          }
          return (await aiJobs(db).findOne({ _id: job._id as never }))!
            .autoContinue;
        };
        assert.equal(await mark({ stopReason: "step-limit" }), undefined);
        await db
          .collection("aiJobs")
          .updateMany({}, { $unset: { stopReason: "" } });
        assert.equal(await mark({ cancelRequested: true }), undefined);
        assert.equal((await mark({ cancelRequested: false }))?.state, "due");
        // A hook that throws something that is not a database error.
        const deps = settlementDependencies(db, () => ({
          settling: async () => {
            throw new TypeError("boom");
          },
        }));
        const job = (await db.collection("aiJobs").findOne())!;
        const session = db.client.startSession();
        try {
          await session.withTransaction(() =>
            deps.materialize!(job as never, result, session),
          );
        } finally {
          await session.endSession();
        }
        void app;
      },
    );

    type Outputs = Record<string, string> | null;
    for (const end of ["step_budget", "crash"])
      await t.test(
        `the worker loop (${end}): settlement writes the mark, settled continues once, other jobs are untouched`,
        async () => {
          const { db, catalog, app } = await fixture();
          const started = await app.start(start(catalog));
          const queued = (await db
            .collection("aiJobs")
            .findOne({ "run.logicalId": started.runId }))!;
          // The Run's finished step, so the stop made progress.
          await db.collection("bookletWork").insertOne({
            _id: "w" as never,
            ownerId: owner.uid,
            productionId: started.productionId,
            runId: queued._id,
            service: "story-planner",
            callId: randomUUID(),
            actionKey: randomUUID(),
            retryOrdinal: 0,
            status: "succeeded",
          });
          const runId = "00000000-0000-4000-8000-0000000000a1";
          const taskId = "00000000-0000-4000-8000-0000000000a2";
          // No outputs: the workflow crashed, as Dify reports one (#251).
          const done = (outputs: Outputs): ProviderExecution => ({
            runId,
            workflowId: "00000000-0000-4000-8000-0000000000a3",
            status: outputs ? "succeeded" : "failed",
            outputs,
            usage: {
              scope: "execution",
              id: runId,
              inputTokens: null,
              outputTokens: null,
              totalTokens: 1,
              cost: null,
              elapsedMs: 1,
            },
          });
          const finish = (outputs: Outputs): WorkflowProvider => ({
            async start(_input, observe) {
              await observe({ type: "identity", runId, taskId });
              return { kind: "ok", value: done(outputs) };
            },
            async retrieve() {
              throw new Error("Unexpected retrieve");
            },
            async stop() {
              return { kind: "ok", value: undefined };
            },
          });
          let settled = 0;
          const real = settlementDependencies(db);
          const deps = (outputs: Outputs) => ({
            provider: () => finish(outputs),
            authorize: async () => true,
            validateOutput: () => true,
            terminalOutput: async () => "failed" as const,
            ...real,
            settled: async (
              job: Parameters<NonNullable<typeof real.settled>>[0],
            ) => {
              settled++;
              await real.settled!(job);
            },
          });
          assert.equal(
            await processOneAiJob(
              db,
              deps(
                end === "crash"
                  ? null
                  : {
                      booklet_result: JSON.stringify({
                        status: "partial",
                        code: "step_budget",
                      }),
                    },
              ),
            ),
            true,
          );
          const after = (await aiJobs(db).findOne({
            _id: queued._id as unknown as string,
          }))!;
          assert.equal(after.status, "failed");
          assert.equal(after.autoContinue?.state, "started");
          assert.equal(settled, 1);
          assert.equal(await jobs(db), 2);
          assert.equal(await charges(db), 1);

          // A job that is not a booklet's is untouched.
          const other = await createAiJob(db, owner, "plain", {
            capability: "example",
            capabilityVersion: "1",
            binding: {
              name: "example",
              revision: "1",
              kind: "workflow" as const,
              mode: "fake" as const,
              fingerprint: "fake-1",
            },
            inputs: { text: "hello" },
            source: null,
            credits: 1,
          });
          await db
            .collection("aiJobs")
            .updateOne(
              { _id: queued._id },
              { $set: { nextAttemptAt: new Date(Date.now() + 3_600_000) } },
            );
          await db.collection("aiJobs").updateMany(
            {
              _id: { $nin: [other._id] } as never,
              status: { $nin: ["failed", "succeeded"] },
            },
            { $set: { nextAttemptAt: new Date(Date.now() + 3_600_000) } },
          );
          await processOneAiJob(
            db,
            deps({
              booklet_result: JSON.stringify({
                status: "partial",
                code: "step_budget",
              }),
            }),
          );
          const plain = (await aiJobs(db).findOne({ _id: other._id }))!;
          assert.equal(plain.autoContinue, undefined);
          assert.equal(await jobs(db), 3);
        },
      );
  } finally {
    await client.close();
    await stopReplSet(mongo);
    if (previous.mode === undefined) delete process.env.DIFY_MODE;
    else process.env.DIFY_MODE = previous.mode;
    if (previous.key === undefined) delete process.env.DIFY_KEY_FIXTURE;
    else process.env.DIFY_KEY_FIXTURE = previous.key;
  }
});
