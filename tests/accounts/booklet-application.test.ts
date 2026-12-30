import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Binary, MongoClient, type Db } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  createCatalogIndexes,
  previewCatalog,
  publishCatalog,
  saveCatalogDraft,
} from "../../src/lib/server/commerce/catalogs";
import {
  createConsumptionIndexes,
  queueConsumption,
} from "../../src/lib/server/commerce/orders";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import { readSettings } from "../../src/lib/server/settings";
import { orchestratorSchema } from "../../src/lib/contracts/runs";
import type { AiJob } from "../../src/lib/server/ai/jobs";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { creativeFieldsSchema } from "../../src/lib/server/booklets/documents";
import { bookletApplication } from "../../src/lib/server/booklets/application";
import {
  bookletRepositoryV2,
  correctionRootOf,
} from "../../src/lib/server/booklets/repository-v2";
import { bookletLifecycleV2 } from "../../src/lib/server/booklets/lifecycle-v2";
import {
  bookletRunBoundsV2,
  bookletUsageFromCountersV2,
  bookletUsageTotalsV2,
} from "../../src/lib/server/booklets/usage-v2";
import { enqueueBookletRun } from "../../src/lib/server/booklets/runs";
import {
  adminBookletList,
  adminBookletPicture,
  adminBookletView,
  readOnlyDb,
} from "../../src/lib/server/booklets/admin-books";
import { adminBookletHistory } from "../../src/lib/server/booklets/admin-history";
import {
  bookletAdminView,
  updateBookletDefaultPackage,
  updateBookletRetryDefaults,
  updateBookletImageChecks,
} from "../../src/lib/server/booklets/admin";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { requestBookletStop } from "../../src/lib/server/booklets/stop-requests";
import {
  bookletRevisionQuoteSchema,
  libraryStatus,
} from "../../src/project/booklets/application-contract";
import {
  eraseExpiredBooks,
  erasureMarginMs,
} from "../../src/lib/server/booklets/erasure";
import { fsObjectStore } from "../../src/lib/server/runs/object-store";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupEvidence,
  retainEvidence,
} from "../../src/lib/server/execution/measurements";
import { processOneAssetDeletion } from "../../src/lib/server/runs/cleanup";
import { workEvidenceOperation } from "../../src/lib/server/booklets/observations-v2";
import { signalBooklet } from "../../src/lib/server/booklets/signals";
import { stopBookletSignalWatch } from "../../src/lib/server/booklets/signal-watch";
import { setTimeout as delay } from "node:timers/promises";
import { stopReplSet } from "./booklet-test-helpers";

const admin = { uid: "admin", auth_time: 1 };
const owner = { uid: "owner", authTime: 1 };
const stranger = { uid: "stranger", authTime: 1 };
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

test("booklet application facade", async (t) => {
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
  // #126: another booklet package on sale, with its own size and price.
  async function publishPackage(
    db: Db,
    id: string,
    credits: number,
    storyPages: number,
  ) {
    const base = terms(1, credits);
    const saved = await saveCatalogDraft(
      db,
      admin,
      {
        ...base,
        terms: {
          ...base.terms,
          identity: { id, revision: 1, schemaVersion: 1 },
        },
        // Enough pictures for every page, cover, sample and reference.
        fields: {
          ...fields,
          storyPages,
          execution: { ...fields.execution, maxImageCalls: 30 },
        },
      },
      0,
      types,
    );
    const preview = await previewCatalog(db, admin, saved.id, types);
    return publishCatalog(db, admin, saved.id, 1, preview.hash, types);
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
  // Synthetic saved state (Manager writes are covered by MCP suites): a
  // selected cover, a draft page and a staging picture.
  async function seedPictures(db: Db, productionId: string) {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    );
    const sha256 = createHash("sha256").update(png).digest("hex");
    const art = (
      id: string,
      kind: string,
      current: string | null,
      accepted: string | null,
    ) => ({
      id,
      kind,
      currentRevisionId: current,
      acceptedRevisionId: accepted,
    });
    await db.collection("bookletProductions").updateOne(
      { _id: productionId as never },
      {
        $set: {
          subjects: [
            {
              id: "cover",
              kind: "page",
              label: "Cover",
              pageRole: "cover",
              artifacts: [
                art("cover-image", "page-image", "rev-cover", "rev-cover"),
              ],
            },
            {
              id: "page-1",
              kind: "page",
              label: "Page 1",
              pageRole: "story",
              artifacts: [art("page-1-image", "page-image", "rev-draft", null)],
            },
          ],
        },
      },
    );
    await db.collection("bookletRevisions").insertMany([
      {
        _id: "rev-cover" as never,
        ownerId: owner.uid,
        productionId,
        artifactId: "cover-image",
        documentVersion: 2,
        assets: [{ assetId: "asset-cover", sha256 }],
      },
      {
        _id: "rev-draft" as never,
        ownerId: owner.uid,
        productionId,
        artifactId: "page-1-image",
        documentVersion: 2,
        assets: [{ assetId: "asset-draft", sha256 }],
      },
    ]);
    const asset = (id: string, state: string, production = productionId) => ({
      _id: id as never,
      documentVersion: 1,
      ownerId: owner.uid,
      productionId: production,
      operationId: "op",
      outputKey: id,
      inputHash: sha256,
      sha256,
      bytes: png.length,
      mime: "image/png",
      width: 1,
      height: 1,
      state,
      storage: { kind: "mongo" },
      sourceRevisions: [],
      originalAssetId: null,
      attachments: [],
      fence: 1,
      createdAt: new Date(),
    });
    await db
      .collection("bookletAssets")
      .insertMany([
        asset("asset-cover", "ready"),
        asset("asset-draft", "ready"),
        asset("asset-staging", "staging"),
      ]);
    await db.collection("bookletAssetBytes").insertMany(
      ["asset-cover", "asset-draft", "asset-staging"].map((assetId) => ({
        _id: (assetId + ":0") as never,
        assetId,
        index: 0,
        sha256,
        bytes: new Binary(png),
      })),
    );

    return { png };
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
  // The library's one summary read equals what conversation() gives (#64, row 7).
  async function assertLibraryMatches(
    app: ReturnType<typeof bookletApplication>,
  ) {
    const rows = (await app.picker()).rows;
    const summary = await app.library(rows.map((row) => row.id));
    for (const row of rows) {
      const c = await app.conversation(row.id);
      assert.deepEqual(summary.get(row.id), {
        title: c.title,
        completed: c.completed,
        status: libraryStatus(c),
        locks: c.locks,
        simulated: c.simulated,
        coverAssetId: c.reader?.pages[0].assetId ?? null,
      });
    }
    return rows.length;
  }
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

  try {
    await t.test(
      "lists allowlisted packages with owner-bound cursors",
      async () => {
        const { db, app } = await fixture();
        const page = await app.packages();
        assert.equal(page.rows.length, 1);
        const [row] = page.rows;
        assert.equal(row.available, true);
        assert.equal(row.credits, 20);
        for (const hidden of [
          "executionProfileId",
          "execution",
          "canvas",
          "fields",
          "terms",
        ])
          assert.equal(hidden in row, false);
        assert.deepEqual(
          await app.quote({ action: "quote", catalogId: row.catalogId }),
          row,
        );
        const foreign = Buffer.from(
          JSON.stringify({ scope: "other", after: "x" }),
        ).toString("base64url");
        await assert.rejects(
          app.packages({ cursor: foreign }),
          /Invalid pagination cursor/,
        );
        await assert.rejects(
          bookletApplication(db, stranger, { types }).packages({
            cursor: page.next ?? foreign,
          }),
          /Invalid pagination cursor/,
        );
      },
    );

    await t.test(
      "start charges once, snapshots defaults and replays exactly",
      async () => {
        const { db, catalog, app } = await fixture();
        const command = start(catalog);
        const result = await app.start(command);
        assert.deepEqual(await app.start(command), result);
        assert.equal(await charges(db), 1);
        assert.equal(await jobs(db), 1);
        const production = await bookletRepositoryV2(db, owner).getProduction(
          result.productionId,
        );
        assert.deepEqual(production.retryPolicy, retryDefaults);
        assert.equal(production.lifecycleState, "in-progress");
        const job = await db
          .collection("aiJobs")
          .findOne({ "run.logicalId": result.runId });
        assert.equal(job!.credits, 0);
        assert.equal(job!.run.configurationRevision, 1);
        // Later retry-default edits cannot change an in-progress purchase.
        await db.collection("bookletWorkflowPolicies").updateOne(
          {},
          {
            $set: { retryDefaults: { paidLlm: 5, paidImage: 5, nonPaid: 5 } },
          },
        );
        assert.deepEqual(await app.start(command), result);
        assert.deepEqual(
          (
            await bookletRepositoryV2(db, owner).getProduction(
              result.productionId,
            )
          ).retryPolicy,
          retryDefaults,
        );
        await assert.rejects(
          app.start({ ...command, brief: { ...brief, idea: "Changed" } }),
          /Changed order retry/,
        );
        await assert.rejects(
          app.start({ ...command, title: "Changed" }),
          /different input/,
        );
        assert.equal(await charges(db), 1);
        // Domain picker: owned live books with a current production only.
        assert.deepEqual(await app.picker(), {
          rows: [{ id: result.productionId, title: "The lantern" }],
          next: null,
        });
        assert.deepEqual((await app.picker({ search: "lant" })).rows.length, 1);
        // Searching by approved story title (T1) finds the book even when the stored idea differs.
        await db.collection("bookletRevisions").insertOne({
          _id: "rev-concept-t1",
          ownerId: owner.uid,
          productionId: result.productionId,
          kind: "concept",
          content: { kind: "concept", title: "Starlight Fox" },
        } as never);
        await db.collection<{ _id: string }>("bookletProductions").updateOne(
          { _id: result.productionId, ownerId: owner.uid },
          {
            $set: {
              "stageLocks.story": "locked",
              subjects: [
                {
                  kind: "book",
                  artifacts: [
                    { kind: "concept", acceptedRevisionId: "rev-concept-t1" },
                  ],
                },
              ],
            },
          },
        );
        assert.equal(
          (await app.picker({ search: "Starlight" })).rows.length,
          1,
        );
        assert.deepEqual((await app.picker({ search: "(.*" })).rows, []);
        assert.deepEqual(
          (await bookletApplication(db, stranger, { types }).picker()).rows,
          [],
        );
        await assert.rejects(
          app.picker({ cursor: "bm90LWEtY3Vyc29y" }),
          /Invalid pagination cursor/,
        );
      },
    );

    await t.test(
      "conversation entry quotes the default package and starts from the idea",
      async () => {
        const { db, catalog, app } = await fixture(30);
        const setDefault = (catalogId: string) =>
          db
            .collection<{ _id: string; catalogId: string }>("bookletSettings")
            .updateOne(
              { _id: "default-package" },
              { $set: { catalogId } },
              { upsert: true },
            );
        // No setting, or a setting naming no published package: nothing offered.
        assert.deepEqual(await app.entry(), {
          package: null,
          packages: [
            await app.quote({ action: "quote", catalogId: catalog.id }),
          ],
          availableCredits: 30,
        });
        await setDefault("consumption:missing");
        assert.equal((await app.entry()).package, null);
        await setDefault(catalog.id);
        const entry = await app.entry();
        assert.equal(entry.package?.catalogId, catalog.id);
        assert.equal(entry.package?.credits, 20);
        assert.equal(entry.availableCredits, 30);
        for (const hidden of ["executionProfileId", "fields", "terms"])
          assert.equal(hidden in entry.package!, false);

        const idea = `${"A lantern who is afraid of the dark ".repeat(4)}\nShe lives by the sea.`;
        const command = {
          action: "start-idea" as const,
          key: randomUUID(),
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          idea,
          // The package offers only English: the start falls back to it.
          language: "ar" as const,
        };
        // A stale quote or price is refused before anything is created.
        await assert.rejects(
          app.startIdea({
            ...command,
            key: randomUUID(),
            quoteHash: "0".repeat(64),
          }),
          /package changed/,
        );
        await assert.rejects(
          app.startIdea({ ...command, key: randomUUID(), acceptedCredits: 19 }),
          /price changed/,
        );
        assert.equal(await db.collection("bookletBooks").countDocuments(), 0);
        assert.equal(await charges(db), 0);

        const result = await app.startIdea(command);
        assert.deepEqual(await app.startIdea(command), result);
        assert.equal(await charges(db), 1);
        const production = await bookletRepositoryV2(db, owner).getProduction(
          result.productionId,
        );
        assert.deepEqual(production.brief, {
          idea,
          audience: "Not stated",
          language,
          characters: [],
          locations: [],
          visualPreferences: "",
        });
        const book = await db
          .collection("bookletBooks")
          .findOne({ _id: production.bookletId as never });
        // Title: the idea's first line, cut to 80 characters.
        assert.equal(book!.title.length, 80);
        assert.ok(book!.title.endsWith("…"));
        assert.ok(idea.startsWith(book!.title.slice(0, 79)));
        const conversation = await app.conversation(result.productionId);
        assert.equal(conversation.idea, idea);
        assert.deepEqual(conversation.turns, []);
        // The same key with a changed idea (and so a changed title) is a
        // conflict, never a second book.
        await assert.rejects(
          app.startIdea({ ...command, idea: "Another idea" }),
          /different input/,
        );
        assert.equal(await charges(db), 1);
        // The remaining 10 credits cannot fund another 20-credit book.
        await assert.rejects(
          app.startIdea({ ...command, key: randomUUID() }),
          /not enough available credits/,
        );
        assert.equal(await charges(db), 1);
        assert.equal((await app.entry()).availableCredits, 10);
        // Strict commands: unknown fields and unsupported languages are refused.
        await assert.rejects(app.startIdea({ ...command, title: "x" }));
        await assert.rejects(app.startIdea({ ...command, language: "fr" }));
        await assert.rejects(app.startIdea({ ...command, idea: " " }));
      },
    );

    await t.test(
      "owned view shows only selected results and media never leaks",
      async () => {
        const { db, catalog, app } = await fixture();
        const { productionId } = await app.start(start(catalog));
        const other = await app.start(start(catalog));
        const { png } = await seedPictures(db, productionId);

        const view = await app.view(productionId);
        assert.deepEqual(Object.keys(view).sort(), [
          "actions",
          "bookletId",
          "completed",
          "expiresAt",
          "gates",
          "locks",
          "newVersion",
          "pages",
          "predecessorId",
          "productionId",
          "simulated",
          "stages",
          "state",
          "subjects",
          "title",
          "version",
        ]);
        // This suite runs on the fake provider, so its Runs mark the book (D8).
        assert.equal(view.simulated, true);
        assert.equal(JSON.stringify(view).includes("lantern learns"), false);
        assert.deepEqual(view.pages, { accepted: 1, total: 5 });
        assert.equal(view.state, "in-progress");
        const [cover, page] = view.subjects;
        assert.equal(cover.artifacts[0].status, "selected");
        assert.deepEqual(cover.artifacts[0].images, [
          {
            assetId: "asset-cover",
            url: `/api/booklets/${productionId}/assets/asset-cover`,
          },
        ]);
        // A current draft is in progress, never presented as a selected result.
        assert.equal(page.artifacts[0].status, "in-progress");
        assert.deepEqual(page.artifacts[0].images, []);

        const original = await app.original(productionId, "asset-cover");
        assert.equal(original.mime, "image/png");
        assert.ok(original.bytes.equals(png));
        const strangerApp = bookletApplication(db, stranger, { types });
        await assert.rejects(
          strangerApp.view(productionId),
          /not found|not in this booklet/,
        );
        await assert.rejects(
          strangerApp.original(productionId, "asset-cover"),
          /not found|not in this booklet/,
        );
        // Another owned production cannot read this production's media.
        await assert.rejects(
          app.original(other.productionId, "asset-cover"),
          /not found|not in this booklet/,
        );
        await assert.rejects(
          app.original(productionId, "asset-staging"),
          /not found|not in this booklet/,
        );
        await assert.rejects(
          app.original(productionId, "missing"),
          /not found|not in this booklet/,
        );
      },
    );

    await t.test(
      "#228 administrators read another user's booklet without changing it",
      async () => {
        const { db, catalog, app } = await fixture();
        const { productionId } = await app.start(start(catalog));
        const other = await app.start(start(catalog));
        const { png } = await seedPictures(db, productionId);
        const notFound = (error: unknown) =>
          (error as { status?: number }).status === 404;
        const forbidden = (error: unknown) =>
          (error as { status?: number }).status === 403;
        // Every record except the audit trail and the admin access tick.
        const snapshot = async () => {
          const names = (await db.listCollections().toArray())
            .map((c) => c.name)
            .filter((name) => !["auditEvents", "control"].includes(name))
            .sort();
          return JSON.stringify(
            await Promise.all(
              names.map(async (name) => [
                name,
                await db.collection(name).find().sort({ _id: 1 }).toArray(),
              ]),
            ),
          );
        };
        const audits = () =>
          db
            .collection("auditEvents")
            .find({ event: "booklet-admin-view" })
            .sort({ timestamp: 1 })
            .toArray();
        const before = await snapshot();

        const list = await adminBookletList(db, admin, { owner: owner.uid });
        assert.deepEqual(
          list.rows.map((row) => row.productionId).sort(),
          [productionId, other.productionId].sort(),
        );
        assert.deepEqual(
          (await adminBookletList(db, admin, { book: productionId })).rows.map(
            (row) => [row.productionId, row.ownerId],
          ),
          [[productionId, owner.uid]],
        );
        const viewed = await adminBookletView(
          db,
          admin,
          productionId,
          " Ticket 42 ",
        );
        assert.equal(viewed.ownerId, owner.uid);
        assert.equal(viewed.reason, "Ticket 42");
        const picture = await adminBookletPicture(
          db,
          admin,
          productionId,
          "asset-cover",
        );
        assert.equal(picture.mime, "image/png");
        assert.ok(picture.bytes.equals(png));
        // Viewing wrote no booklet, work, Run, wallet, credit or account record.
        assert.equal(await snapshot(), before);
        const [event] = await audits();
        assert.deepEqual(
          {
            ...event,
            _id: typeof event._id,
            timestamp: typeof event.timestamp,
          },
          {
            _id: "string",
            event: "booklet-admin-view",
            actorUid: admin.uid,
            targetUid: owner.uid,
            productionId,
            reason: "Ticket 42",
            timestamp: "object",
          },
        );
        // One row per opening; pictures add none. A blank reason is the default.
        assert.equal(
          (await adminBookletView(db, admin, productionId, "  ")).reason,
          "Support review",
        );
        // Overlong reasons are truncated rather than silently replaced.
        const longReason = "r".repeat(250);
        assert.equal(
          (await adminBookletView(db, admin, productionId, longReason)).reason,
          "r".repeat(200),
        );
        assert.equal((await audits()).length, 3);

        // Older production IDs find their live book and open that older version.
        const olderProductionId = "f".repeat(64);
        await db.collection("bookletProductions").insertOne({
          _id: olderProductionId as never,
          ownerId: owner.uid,
          bookletId: (await db
            .collection("bookletBooks")
            .findOne({ currentProductionId: productionId }))!._id,
        });
        assert.deepEqual(
          (
            await adminBookletList(db, admin, { book: olderProductionId })
          ).rows.map((row) => row.productionId),
          [olderProductionId],
        );
        // A new version not paid for yet: the row opens what the owner still sees, and
        // shows when the work last changed, not when the book was started.
        const productions = db.collection("bookletProductions");
        const changedAt = new Date("2030-01-02T03:04:05.000Z");
        const { lifecycleState, sourceProductionId, updatedAt } =
          (await productions.findOne({ _id: productionId as never }))!;
        await productions.updateOne(
          { _id: productionId as never },
          {
            $set: {
              lifecycleState: "draft",
              sourceProductionId: olderProductionId,
              updatedAt: changedAt,
            },
          },
        );
        const drafted = (
          await adminBookletList(db, admin, { owner: owner.uid })
        ).rows.find((row) => row.productionId === olderProductionId);
        assert.equal(drafted?.updatedAt, changedAt.toISOString());
        // Searching for the unpaid version itself opens the same book.
        assert.deepEqual(
          (await adminBookletList(db, admin, { book: productionId })).rows.map(
            (row) => row.productionId,
          ),
          [olderProductionId],
        );
        await productions.updateOne(
          { _id: productionId as never },
          { $set: { lifecycleState, sourceProductionId, updatedAt } },
        );
        await db
          .collection("bookletProductions")
          .deleteOne({ _id: olderProductionId as never });

        // Non-administrators are refused and leave no audit row.
        const member = { uid: stranger.uid, auth_time: 1 };
        await assert.rejects(adminBookletList(db, member, {}), forbidden);
        await assert.rejects(
          adminBookletView(db, member, productionId, null),
          forbidden,
        );
        await assert.rejects(
          adminBookletPicture(db, member, productionId, "asset-cover"),
          forbidden,
        );
        assert.equal((await audits()).length, 3);

        // Missing or malformed IDs and unattached pictures are not found.
        for (const id of ["0".repeat(64), "../books", ""])
          await assert.rejects(adminBookletView(db, admin, id, null), notFound);
        for (const [production, asset] of [
          [productionId, "asset-staging"],
          [productionId, "missing"],
          [other.productionId, "asset-cover"],
          ["0".repeat(64), "asset-cover"],
        ])
          await assert.rejects(
            adminBookletPicture(db, admin, production, asset),
            notFound,
          );
        assert.equal((await audits()).length, 3);
        assert.equal(await snapshot(), before);

        // A suspended owner's book still opens for review.
        const access = db.collection("accountAccess");
        const status = (value: string) =>
          access.updateOne(
            { _id: owner.uid as never },
            { $set: { status: value } },
          );
        await status("suspended");
        const suspended = await adminBookletView(db, admin, productionId, null);
        await status("active");
        // The administrator sees what the owner sees.
        assert.deepEqual(
          suspended.conversation,
          await app.conversation(productionId),
        );

        // A deleted book is not found and records no opening.
        const books = db.collection("bookletBooks");
        const deleted = (value: Date | null) =>
          books.updateOne(
            { currentProductionId: productionId },
            { $set: { "deletion.deletedAt": value } },
          );
        const opened = (await audits()).length;
        await deleted(new Date());
        await assert.rejects(
          adminBookletView(db, admin, productionId, "Deleted"),
          notFound,
        );
        await deleted(null);
        assert.equal((await audits()).length, opened);

        // The read-only view also refuses writes outside plain collection calls.
        const guarded = readOnlyDb(db);
        const refused = /Read-only booklet view refused/;
        // Driver getters still work through the guard, and the client view is stable.
        assert.equal(
          guarded.collection("auditEvents").collectionName,
          "auditEvents",
        );
        assert.equal(guarded.databaseName, db.databaseName);
        assert.equal(guarded.client, guarded.client);
        assert.throws(
          () => guarded.createIndex("auditEvents", { x: 1 }),
          refused,
        );
        assert.throws(() => guarded.runCursorCommand({ ping: 1 }), refused);
        assert.throws(() => guarded.setProfilingLevel("all"), refused);
        await assert.rejects(
          async () =>
            guarded.collection("auditEvents").aggregate([{ $merge: "x" }]),
          refused,
        );
        assert.throws(() => guarded.aggregate([{ $out: "x" }]), refused);
        assert.throws(() => guarded.aggregate([{ $merge: "x" }]), refused);
        assert.throws(
          () => guarded.collection("auditEvents").dropIndexes(),
          refused,
        );
        assert.throws(
          () => guarded.collection("auditEvents").initializeOrderedBulkOp(),
          refused,
        );
        assert.throws(
          () => guarded.collection("auditEvents").initializeUnorderedBulkOp(),
          refused,
        );
        const cols = await guarded.collections();
        assert.ok(cols.length > 0);
        assert.throws(() => cols[0].dropIndexes(), refused);
        assert.throws(() => guarded.client.db("other"), refused);
        assert.throws(() => guarded.admin(), refused);
        assert.throws(
          () =>
            (
              guarded.collection("auditEvents") as unknown as {
                client: () => void;
              }
            ).client(),
          refused,
        );
        assert.throws(() => guarded.command({ ping: 1 }), refused);
        assert.throws(() => guarded.dropDatabase(), refused);
        // Plain reads still work.
        const [count] = await guarded
          .collection("auditEvents")
          .aggregate<{ n: number }>([{ $count: "n" }])
          .toArray();
        assert.equal(
          count.n,
          await db.collection("auditEvents").countDocuments(),
        );
      },
    );

    await t.test(
      "Continue grants a retry only for the failure that caused the pause",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const id = started.productionId;
        const production = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        const funding = String(production?.revisionChargeId ?? "platform");
        let n = 0;
        const row = (over: Record<string, unknown> = {}) => {
          n += 1;
          const base = {
            _id: String(n).repeat(64).slice(0, 64),
            documentVersion: 2,
            createdAt: new Date(),
            ownerId: owner.uid,
            productionId: id,
            callId: "call-" + n,
            runId: "run-failed",
            actionKey: String(n + 4)
              .repeat(64)
              .slice(0, 64),
            requestHash: "e".repeat(64),
            requestPayload: {},
            service: "story-planner",
            operation: "plan",
            targetIds: ["story-" + n],
            sources: [],
            category: "paidLlm",
            retryOf: null,
            reviewScope: null,
            correction: null,
            status: "failed",
            retryable: false,
            retryOrdinal: 1,
            evidenceIds: [],
            updatedAt: new Date(Date.now() + n * 1000),
            ...over,
          };
          return {
            correctionRootId: correctionRootOf(id, base as never, funding),
            ...base,
          };
        };
        const named = (callId: string | null) => ({
          pending: { action: "pause", reason: "A step failed." },
          lastResult: callId ? { document: { kind: "work", id: callId } } : {},
        });
        // [name, rows, checkpoint, offered, granted callId]
        const cases: [
          string,
          Record<string, unknown>[],
          Record<string, unknown>,
          boolean,
        ][] = [
          ["the pause names the failed step", [row()], named("call-1"), true],
          [
            "a pause for another cause, an older failure stays",
            [row()],
            named(null),
            false,
          ],
          [
            "not paused by the Manager",
            [row()],
            { pending: null, lastResult: { document: { id: "call-3" } } },
            false,
          ],
          [
            "a newer step limit stop than the failure",
            [row(), row({ stop: { reason: "step-limit" } })],
            named("call-4"),
            false,
          ],
          [
            "a step limit stop alone",
            [row({ stop: { reason: "step-limit" } })],
            named("call-6"),
            false,
          ],
          [
            "the Manager's own failure",
            [row({ service: "manager" })],
            named("call-7"),
            false,
          ],
          [
            "no stored request",
            [(({ requestPayload: _, ...rest }) => rest)(row())],
            named("call-8"),
            false,
          ],
          [
            "a correction root that no longer matches",
            [{ ...row(), correctionRootId: "0".repeat(64) }],
            named("call-9"),
            false,
          ],
          [
            "a picture step with no automatic attempt",
            [
              row({
                service: "image-executor",
                operation: "generate",
                category: "paidImage",
                retryOrdinal: 0,
              }),
            ],
            named("call-10"),
            true,
          ],
        ];
        for (const [name, rows, checkpoint, expected] of cases) {
          await db.collection("bookletWork").deleteMany({ ownerId: owner.uid });
          await db.collection("bookletWork").insertMany(rows as never[]);
          await db
            .collection("bookletProductions")
            .updateOne({ _id: id as never }, { $set: { checkpoint } });
          // What Retry would offer, with no pause condition.
          const offered = (await app.view(id)).actions.retry !== null;
          await settle(db, started.runId, "failed");
          await app.command(id, { action: "continue", key: randomUUID() });
          const granted =
            (await db
              .collection("bookletWork")
              .countDocuments({ retryAuthorization: { $exists: true } })) === 1;
          assert.equal(granted, expected, name);
          // A grant only ever goes to a step the page also offered to retry.
          if (granted) assert.equal(offered, true, name);
        }
      },
    );

    await t.test(
      "recovery and revision actions never replay or double charge",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const id = started.productionId;
        // Active Run: Manager keeps control; no continue or revision offered.
        let actions = (await app.view(id)).actions;
        assert.deepEqual(
          {
            running: actions.running,
            continue: actions.continue,
            revisions: actions.revisions,
          },
          { running: true, continue: false, revisions: [] },
        );
        assert.equal(actions.retry, null);
        // A confirmed failure after its automatic allowance is offered. Observers
        // store it as not retryable, since no automatic attempt is left.
        await db.collection("bookletWork").insertMany([
          {
            ownerId: owner.uid,
            productionId: id,
            callId: "stopped-call",
            requestPayload: {},
            actionKey: "a2",
            status: "failed",
            retryable: false,
            category: "paidLlm",
            retryOrdinal: 1,
            stop: { reason: "step-limit" },
            updatedAt: new Date(Date.now() + 1000),
          },
          {
            ownerId: owner.uid,
            productionId: id,
            callId: "manager-call",
            requestPayload: {},
            actionKey: "a3",
            service: "manager",
            status: "failed",
            retryable: false,
            category: "paidLlm",
            retryOrdinal: 1,
            updatedAt: new Date(Date.now() + 1000),
          },
        ]);
        assert.equal((await app.view(id)).actions.retry, null);
        // A failure whose correction root no longer matches the production's is
        // refused by the grant, so the page must not offer it (F).
        const production = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        const failedRow = {
          _id: "f".repeat(64),
          documentVersion: 2,
          createdAt: new Date(),
          ownerId: owner.uid,
          productionId: id,
          callId: "failed-call",
          runId: "run-failed",
          actionKey: "a".repeat(64),
          requestHash: "e".repeat(64),
          requestPayload: {},
          service: "story-planner",
          operation: "plan",
          targetIds: ["story-1"],
          sources: [],
          category: "paidLlm",
          retryOf: null,
          reviewScope: null,
          correction: null,
          status: "failed",
          retryable: false,
          retryOrdinal: 1,
          evidenceIds: [],
          updatedAt: new Date(Date.now() + 2000),
        };
        const rootId = correctionRootOf(
          id,
          failedRow as never,
          String(production?.revisionChargeId ?? "platform"),
        );
        await db.collection("bookletWork").insertOne({
          ...failedRow,
          correctionRootId: "0".repeat(64),
        } as never);
        assert.equal((await app.view(id)).actions.retry, null);
        await db
          .collection("bookletWork")
          .updateOne(
            { callId: "failed-call" },
            { $set: { correctionRootId: rootId } },
          );
        assert.deepEqual((await app.view(id)).actions.retry, {
          callId: "failed-call",
        });

        // The Manager paused on that failure, so Continue may grant its retry.
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              checkpoint: {
                pending: { action: "pause", reason: "A step failed." },
                lastResult: { document: { kind: "work", id: "failed-call" } },
              },
            },
          },
        );
        // Verified failure: two concurrent Continue clicks (different keys)
        // admit exactly one new attempt.
        await settle(db, started.runId, "failed");
        actions = (await app.view(id)).actions;
        assert.equal(actions.continue, true);
        assert.ok(actions.revisions.some((r) => r.category === "story"));
        const before = await jobs(db);
        const clicks = await Promise.allSettled([
          app.command(id, { action: "continue", key: randomUUID() }),
          app.command(id, { action: "continue", key: randomUUID() }),
        ]);
        assert.equal(clicks.filter((c) => c.status === "fulfilled").length, 1);
        assert.equal(await jobs(db), before + 1);
        assert.equal(await charges(db), 1);
        // Continue is the creator's grant for the failed step (2026-12-19): the
        // step carries the authorization and the page no longer offers Retry.
        const granted = await db
          .collection("bookletWork")
          .findOne({ callId: "failed-call" });
        assert.ok(granted?.retryAuthorization);
        assert.equal(granted.retryable, true);
        assert.equal((await app.view(id)).actions.retry, null);

        // Revision: exact replay returns the same Run; a second request while
        // that Run is active is refused without another charge.
        await settle(db, started.runId, "succeeded");
        const version = (await app.view(id)).version;
        const scope = {
          requestId: randomUUID(),
          expectedVersion: version,
          category: "page" as const,
          subjects: [],
        };
        await assert.rejects(
          app.command(id, { action: "quote-revision", ...scope }),
        );
        const story = { ...scope, category: "story" as const };
        const quote = (await app.command(id, {
          action: "quote-revision",
          ...story,
        })) as { quoteHash: string; credits: number };
        const command = {
          action: "start-revision" as const,
          ...story,
          quoteHash: quote.quoteHash,
          acceptedCredits: quote.credits,
        };
        const revision = await app.command(id, command);
        assert.deepEqual(await app.command(id, command), revision);
        const chargesAfter = await charges(db);
        await assert.rejects(
          app.command(id, {
            ...command,
            requestId: randomUUID(),
          }),
        );
        assert.equal(await charges(db), chargesAfter);
        assert.equal((await app.view(id)).actions.running, true);

        // A completed booklet cannot be continued (no successful-work replay).
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: id as never },
            { $set: { lifecycleState: "completed" } },
          );
        await settle(db, (revision as { runId: string }).runId, "succeeded");
        actions = (await app.view(id)).actions;
        assert.equal(actions.continue, false);
        await assert.rejects(
          app.command(id, { action: "continue", key: randomUUID() }),
          /Only unfinished production can continue/,
        );
      },
    );

    // R06 revision gates on a finished book (story/style/references locked by
    // page pictures). Fixture package: Story 1 included then 5; page 0 then 3.
    async function finishedBook(credits: number) {
      const { db, catalog, app } = await fixture(credits);
      const started = await app.start(start(catalog));
      const id = started.productionId;
      await settle(db, started.runId, "succeeded");
      const lock = {
        operationId: "pictures",
        lockedAt: new Date(),
        sourceRevisionIds: [],
      };
      const page = (sid: string, role: "cover" | "story") => ({
        id: sid,
        kind: "page",
        label: sid,
        pageRole: role,
        artifacts: [],
      });
      await db.collection("bookletProductions").updateOne(
        { _id: id as never },
        {
          $set: {
            lifecycleState: "completed",
            "stageLocks.story": lock,
            "stageLocks.style": lock,
            "stageLocks.references": lock,
            subjects: [page("cover", "cover"), page("page-1", "story")],
          },
        },
      );
      return { db, catalog, app, id };
    }

    const thirtyDays = 30 * 86400_000;
    await t.test(
      "#325: the owner deletes a finished book, and it is gone everywhere at once",
      async () => {
        const { db, app, id } = await finishedBook(80);
        const kept = ["consumptionCharges", "creditLedger", "aiJobs"];
        const counts = () =>
          Promise.all(kept.map((name) => db.collection(name).countDocuments()));
        const before = await counts();
        const deleted = await app.command(id, { action: "delete" });
        assert.ok("recoverUntil" in deleted && deleted.recoverUntil);
        const book = await db.collection("bookletBooks").findOne({});
        // The data model's rule: both dates together, exactly 30 days apart.
        assert.equal(
          book!.deletion.recoverUntil - book!.deletion.deletedAt,
          thirtyDays,
        );
        assert.deepEqual((await app.picker()).rows, []);
        assert.equal((await app.library([id])).size, 0);
        for (const read of [
          () => app.view(id),
          () => app.conversation(id),
          () => app.changes(id, ""),
          () => app.history(id, { kind: "versions" }),
          () => app.original(id, "any"),
          () => app.picture(id, "any", 480),
          () => app.command(id, { action: "continue", key: randomUUID() }),
          () => app.versionEntry(id),
        ])
          await assert.rejects(read(), { status: 404 });
        // A second press changes nothing, the deadline included.
        assert.deepEqual(await app.command(id, { action: "delete" }), deleted);
        // Money and Run history stay.
        assert.deepEqual(await counts(), before);
      },
    );
    await t.test(
      "#325: only the owner can delete, see or bring back a deleted book",
      async () => {
        const { db, app, id } = await finishedBook(80);
        const other = bookletApplication(db, stranger, { types });
        await assert.rejects(other.command(id, { action: "delete" }), {
          status: 404,
        });
        assert.equal((await app.picker()).rows.length, 1);
        await app.command(id, { action: "delete" });
        await assert.rejects(other.command(id, { action: "restore" }), {
          status: 404,
        });
        assert.deepEqual(await other.deletedBooks(), []);
        const [row] = await app.deletedBooks();
        assert.equal(row.id, id);
        assert.equal(row.title, "The lantern");
        assert.deepEqual(await app.command(id, { action: "restore" }), {
          recoverUntil: null,
        });
        // Bringing it back twice is harmless.
        await app.command(id, { action: "restore" });
        assert.deepEqual(await app.deletedBooks(), []);
        assert.equal((await app.picker()).rows.length, 1);
        assert.equal((await app.conversation(id)).title, "The lantern");
      },
    );
    await t.test(
      "#325: after 30 days a deleted book cannot be brought back",
      async () => {
        const { db, app, id } = await finishedBook(80);
        await app.command(id, { action: "delete" });
        const past = new Date(Date.now() - 1000);
        await db.collection("bookletBooks").updateOne(
          {},
          {
            $set: {
              "deletion.deletedAt": new Date(past.getTime() - thirtyDays),
              "deletion.recoverUntil": past,
            },
          },
        );
        assert.deepEqual(await app.deletedBooks(), []);
        for (const action of ["restore", "delete"])
          await assert.rejects(app.command(id, { action }), { status: 404 });
      },
    );
    await t.test(
      "#325: a deleted book's text and pictures are erased after 30 days, its accounting is kept",
      async () => {
        const root = await mkdtemp(join(tmpdir(), "erase-objects-"));
        const store = fsObjectStore({ mode: "fs", root });
        const { db, catalog, app, id } = await finishedBook(160);
        const other = await app.start(start(catalog));
        await settle(db, other.runId, "succeeded");
        const put = async (text: string) => {
          const bytes = Buffer.from(`${text}-${randomUUID()}`);
          return store.put(
            store.key(randomUUID()),
            bytes,
            "image/png",
            createHash("sha256").update(bytes).digest("hex"),
          );
        };
        const production = (key: string) =>
          db.collection("bookletProductions").findOne({ _id: key as never });
        // Words and pictures of one book, in every place a book keeps them.
        const fill = async (key: string, word: string) => {
          const { ownerId } = (await production(key))!;
          const job = (await db
            .collection("aiJobs")
            .findOne({ "run.target.id": key }))!;
          const files = {
            original: await put(word),
            small: await put(word),
            run: await put(word),
            upload: await put(word),
            copy: await put(word),
          };
          // A Run's file rows record what the file holds; its deletion checks that.
          const facts = async (file: typeof files.run) => {
            const { digest, bytes } = (await store.head(file))!;
            return { digest, bytes };
          };
          for (const name of [
            "bookletRevisions",
            "bookletRepositoryWrites",
            "bookletWork",
            "bookletAssessments",
            "bookletAcceptances",
            "bookletCallOrigins",
            "bookletGenerations",
            "bookletServiceWrites",
            "bookletReviewRequests",
            "bookletQualityReviews",
            "bookletReuseAcceptances",
            "bookletMcpTransferBudgets",
            "bookletMcpTransfers",
            "responsivenessRounds",
          ])
            await db.collection(name).insertOne({
              _id: `${name}-${word}` as never,
              ownerId,
              productionId: key,
              text: word,
              // Fields of the unique indexes.
              artifactId: word,
              ordinal: 1,
              callId: word,
              actionKey: word,
              retryOrdinal: 0,
              scope: word,
              key: word,
              revisionId: word,
              value: { target: { revisionId: word } },
            });
          // The first repository's receipts have no `productionId`.
          for (const scope of [
            `production:${key}`,
            `book:${(await production(key))!.bookletId}`,
          ])
            await db.collection("bookletRepositoryWrites").insertOne({
              _id: `${scope}-${word}` as never,
              ownerId,
              scope,
              key: word,
            });
          await db.collection("bookletMcpTransferParts").insertOne({
            transferId: `bookletMcpTransfers-${word}`,
            index: 0,
            text: word,
          });
          await db.collection("bookletAssets").insertOne({
            _id: `asset-${word}` as never,
            ownerId,
            productionId: key,
            state: "ready",
            storage: { kind: "object", object: files.original },
            variants: { 480: { mime: "image/webp", object: files.small } },
          });
          await db
            .collection("bookletAssetBytes")
            .insertOne({ assetId: `asset-${word}`, index: 0, text: word });
          await db.collection("aiJobs").updateOne(
            { _id: job._id },
            {
              $set: {
                inputs: { text: word },
                execution: { status: "succeeded", outputs: { text: word } },
              },
            },
          );
          for (const name of ["runEvents", "runDecisions"])
            await db.collection(name).insertOne({
              _id: `${name}-${word}` as never,
              uid: ownerId,
              jobId: job._id,
              text: word,
              key: word,
              sequence: 9000,
            });
          await db
            .collection("runResults")
            .updateOne(
              { _id: job._id },
              { $set: { uid: ownerId, result: { text: word } } },
              { upsert: true },
            );
          await db.collection("runAssets").insertOne({
            _id: `run-${word}` as never,
            uid: ownerId,
            jobId: job._id,
            logicalId: word,
            status: "ready",
            object: files.run,
            ...(await facts(files.run)),
          });
          // A second Run picture, already copied for its owner's own pages.
          const copy = {
            _id: `copy-${word}` as never,
            uid: ownerId,
            jobId: job._id,
            logicalId: `copy-${word}`,
            status: "ready",
            object: files.copy,
            ...(await facts(files.copy)),
          };
          await db.collection("runAssets").insertOne({ ...copy });
          await db
            .collection("productAssets")
            .insertOne({ ...copy, state: "ready", references: [], fence: 0 });
          await retainEvidence(db, ownerId, {
            id: `evidence-${word}`,
            runId: job.run.logicalId,
            operationId: `operation-${word}`,
            kind: "trace",
            payload: { text: word },
            secrets: [],
          });
          // A paid call that never reported back, although its Run is settled.
          const lost = { _id: `lost-${word}`, callId: `lost-call-${word}` };
          await db.collection("bookletWork").insertOne({
            ...lost,
            _id: lost._id as never,
            ownerId,
            productionId: key,
            actionKey: lost.callId,
            retryOrdinal: 0,
            status: "unknown",
          });
          await retainEvidence(db, ownerId, {
            id: `lost-evidence-${word}`,
            runId: String(job._id),
            operationId: workEvidenceOperation(lost, String(job._id)),
            kind: "trace",
            payload: { text: word },
            secrets: [],
          });
          await db.collection("runAssetStages").insertOne({
            _id: `upload-${word}` as never,
            jobId: job._id,
            state: "uploading",
            ...files.upload,
            ...(await facts(files.upload)),
            createdAt: new Date(),
          });
          return {
            files,
            job: job._id,
            lost: workEvidenceOperation(lost, String(job._id)),
          };
        };
        const gone = await fill(id, "vanishing-word");
        const stays = await fill(other.productionId, "staying-word");
        // Every collection that still holds a text.
        const holding = async (text: string) => {
          const names: string[] = [];
          for (const { name } of await db.listCollections().toArray()) {
            const rows = await db.collection(name).find().toArray();
            if (JSON.stringify(rows).includes(text)) names.push(name);
          }
          return names.sort();
        };
        const kept = [
          "consumptionCharges",
          "consumptionOrders",
          "creditLedger",
          "creditReservations",
          "aiJobs",
        ];
        const counts = () =>
          Promise.all(kept.map((name) => db.collection(name).countDocuments()));
        const before = await counts();
        const untouched = await holding("staying-word");
        try {
          await app.command(id, { action: "delete" });
          const { bookletId } = (await production(id))!;
          const { deletion } = (await db
            .collection("bookletBooks")
            .findOne({ _id: bookletId }))!;
          const deadline = deletion.recoverUntil.getTime();
          const erase = (at: number, use: typeof store = store) =>
            eraseExpiredBooks(db, new Date(at), { store: use });
          // Not while it can come back, nor in the hour after.
          assert.equal(await erase(deadline - 1), 0);
          assert.equal(await erase(deadline + erasureMarginMs - 1), 0);
          assert.ok(await production(id));
          const due = deadline + erasureMarginMs;
          // Work with an unknown outcome keeps its evidence.
          const status = (value: string) =>
            db
              .collection("aiJobs")
              .updateOne({ _id: gone.job }, { $set: { status: value } });
          await status("unknown");
          assert.equal(await erase(due), 0);
          assert.ok((await holding("vanishing-word")).includes("runEvents"));
          await status("succeeded");
          // A storage failure loses no record of what is left; the next sweep finishes.
          const down = async () => {
            throw new Error("storage down");
          };
          assert.equal(await erase(due, { ...store, remove: down }), 0);
          assert.ok(
            await db.collection("bookletAssets").findOne({ productionId: id }),
          );
          // A result that is still being saved keeps the Run's stored result.
          const saving = db.collection("resultApplications");
          await saving.insertOne({ jobId: gone.job, status: "pending" });
          assert.equal(await erase(due), 0);
          assert.ok(await production(id));
          await saving.updateOne(
            { jobId: gone.job },
            { $set: { status: "applied" } },
          );
          // Interrupted after the work rows went: the lost call's evidence stays held.
          const cut = new Proxy(db, {
            get(target, name) {
              if (name !== "collection") {
                const value = Reflect.get(target, name, target);
                return typeof value === "function" ? value.bind(target) : value;
              }
              return (of: string) => {
                const rows = target.collection(of);
                if (of !== "bookletProductions") return rows;
                return new Proxy(rows, {
                  get(inner, method) {
                    if (method === "deleteMany") return down;
                    const value = Reflect.get(inner, method, inner);
                    return typeof value === "function"
                      ? value.bind(inner)
                      : value;
                  },
                });
              };
            },
          }) as Db;
          assert.equal(
            await eraseExpiredBooks(cut, new Date(due), { store }),
            0,
          );
          assert.equal(
            await db
              .collection("bookletWork")
              .countDocuments({ productionId: id }),
            0,
          );
          assert.equal(await erase(due), 1);
          assert.equal(await erase(due), 0);

          assert.equal(await production(id), null);
          assert.equal(
            await db.collection("bookletBooks").findOne({ _id: bookletId }),
            null,
          );
          // Only the Run's file rows are left, for the worker's file deletion.
          // The evidence rows name the word in their IDs; their text is encoded.
          assert.deepEqual(await holding("vanishing-word"), [
            "auditEvents",
            "executionEvidence",
            "executionOperations",
            "productAssets",
            "runAssetStages",
          ]);
          assert.equal(await store.head(gone.files.original), null);
          assert.equal(await store.head(gone.files.small), null);
          const queued = await db
            .collection("runAssetStages")
            .find({ state: "deleting" })
            .toArray();
          assert.deepEqual(
            queued.map((row) => row.key).sort(),
            [gone.files.run, gone.files.upload, gone.files.copy]
              .map((file) => file.key)
              .sort(),
          );
          // The worker's file deletion accepts every one of them.
          const { ASSET_STORE, ASSET_FS_ROOT, APP_ENV } = process.env;
          Object.assign(process.env, {
            ASSET_STORE: "fs",
            ASSET_FS_ROOT: root,
            APP_ENV: "local",
          });
          try {
            // Queued for the sweep's own time, which this test set in the future.
            await db
              .collection("runAssetStages")
              .updateMany(
                { state: "deleting" },
                { $set: { nextDeleteAt: new Date(0) } },
              );
            while (await processOneAssetDeletion(db));
          } finally {
            for (const [name, value] of Object.entries({
              ASSET_STORE,
              ASSET_FS_ROOT,
              APP_ENV,
            }))
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
          }
          for (const file of Object.values(gone.files))
            assert.equal(await store.head(file), null);
          // The raw evidence goes on its own date; the other book's is still held.
          assert.equal(await cleanupEvidence(db, new Date(Date.now())), 0);
          await cleanupEvidence(db, new Date(Date.now() + 91 * 86400_000));
          assert.deepEqual(
            (await db.collection("executionEvidence").find().toArray())
              .map((row) => row.operationId)
              .sort(),
            [gone.lost, stays.lost, "operation-staying-word"].sort(),
          );
          // Money, the order and the emptied Run stay.
          assert.deepEqual(await counts(), before);
          const run = (await db
            .collection("aiJobs")
            .findOne({ _id: gone.job }))!;
          assert.deepEqual(run.inputs, {});
          assert.ok(run.cleanedAt);
          // The other book kept everything.
          assert.deepEqual(await holding("staying-word"), untouched);
          for (const file of Object.values(stays.files))
            assert.ok(await store.head(file));
          assert.ok(await production(other.productionId));
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
    await t.test(
      "#325: a book with work running, unconfirmed or paid but not started is not deleted",
      async () => {
        const { db, app, id } = await finishedBook(80);
        const job = (await db.collection("aiJobs").findOne({}))!;
        const refused = async (why: string) => {
          await assert.rejects(
            app.command(id, { action: "delete" }),
            { code: "BOOKLET_CONFLICT" },
            why,
          );
          assert.equal((await app.picker()).rows.length, 1, why);
        };
        const set = (fields: object) =>
          db.collection("aiJobs").updateOne({ _id: job._id }, { $set: fields });
        for (const status of [
          "queued",
          "dispatching",
          "running",
          "paused",
          "unknown",
          "needs-review",
          "settlement-blocked",
        ]) {
          await set({ status });
          await refused(status);
        }
        await set({ status: "failed", terminationEvidence: "unverified" });
        await refused("failed with an unknown outcome");
        await set({ status: "failed", terminationEvidence: "provider-failed" });
        // A helper Run of a finished Run still works for this book.
        await db.collection("aiJobs").insertOne({
          _id: "helper" as never,
          uid: owner.uid,
          status: "running",
          responder: { parentId: job._id },
        });
        await refused("helper");
        await db.collection("aiJobs").deleteOne({ _id: "helper" as never });
        // The paid step was saved, but its Run never started.
        const flow = { _id: job.consumption.workflowId };
        await db
          .collection("consumptionOrders")
          .updateOne({}, { $set: { activeWorkflow: flow._id } });
        await db
          .collection("consumptionWorkflows")
          .updateOne(flow, { $set: { jobId: null } });
        await set({ "consumption.workflowId": "another" });
        await refused("paid, not started");
        // Once its order has expired that step can never start, so it no longer counts.
        await db
          .collection("consumptionOrders")
          .updateOne(
            {},
            { $set: { "value.expiresAt": new Date(0).toISOString() } },
          );
        await app.command(id, { action: "delete" });
        assert.deepEqual((await app.picker()).rows, []);
      },
    );
    await t.test(
      "#325: a deleted book with an unpaid new version keeps its story's title",
      async () => {
        const { db, catalog, app, id } = await finishedBook(80);
        const productions = db.collection("bookletProductions");
        const next = (await app.command(id, {
          action: "start-version",
          key: randomUUID(),
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          change: "Make it rain.",
        })) as { productionId: string; runId: string };
        // The finished version has an approved story title.
        const concept = {
          id: "concept",
          kind: "concept",
          currentRevisionId: "rev-concept",
          acceptedRevisionId: "rev-concept",
        };
        await productions.updateOne(
          { _id: id as never },
          {
            $push: {
              subjects: {
                id: "book",
                kind: "book",
                label: "Book",
                pageRole: null,
                artifacts: [concept],
              },
            } as never,
          },
        );
        await db.collection("bookletRevisions").insertOne({
          _id: "rev-concept" as never,
          ownerId: owner.uid,
          content: { kind: "concept", title: "The Glowing Harbour" },
        });
        // The new version as it is before its paid start.
        await settle(db, next.runId, "succeeded");
        await productions.updateOne(
          { _id: next.productionId as never },
          { $set: { lifecycleState: "draft" } },
        );
        const [shown] = (await app.picker()).rows;
        assert.equal(shown.id, id);
        const { title } = (await app.library([id])).get(id)!;
        assert.equal(title, "The Glowing Harbour");
        await app.command(id, { action: "delete" });
        assert.deepEqual(
          (await app.deletedBooks()).map((row) => [row.id, row.title]),
          [[id, title]],
        );
      },
    );
    await t.test(
      "#325: two deletes at the same moment delete once, with one deadline",
      async () => {
        const { db, app, id } = await finishedBook(80);
        const books = db.collection("bookletBooks");
        const before = (await books.findOne({}))!.version;
        const [first, second] = await Promise.all([
          app.command(id, { action: "delete" }),
          app.command(id, { action: "delete" }),
        ]);
        assert.ok("recoverUntil" in first && first.recoverUntil);
        assert.deepEqual(second, first);
        const book = (await books.findOne({}))!;
        assert.equal(book.version, before + 1);
        assert.equal(
          book.deletion.recoverUntil.toISOString(),
          first.recoverUntil,
        );
      },
    );
    await t.test(
      "#325: a delete and a new start at the same moment never both win",
      async () => {
        // Later each time, so the delete meets a different step of the start.
        for (const wait of [0, 10, 25, 50, 100]) {
          const { db, catalog, app, id } = await finishedBook(80);
          const [removed, started] = await Promise.allSettled([
            delay(wait).then(() => app.command(id, { action: "delete" })),
            app.command(id, {
              action: "start-version",
              key: randomUUID(),
              catalogId: catalog.id,
              revision: catalog.revision,
              quoteHash: catalog.hash,
              acceptedCredits: 20,
              change: "Make it rain.",
            }),
          ]);
          const book = await db.collection("bookletBooks").findOne({});
          const running = await db
            .collection("aiJobs")
            .countDocuments({ status: "queued" });
          assert.equal(
            !!book!.deletion.deletedAt,
            removed.status === "fulfilled",
          );
          assert.ok(
            !(book!.deletion.deletedAt && running),
            "a deleted book has no Run",
          );
          assert.ok(
            removed.status === "fulfilled" || started.status === "fulfilled",
          );
        }
      },
    );

    await t.test(
      "#64: a finished Run shows before settlement, then each charge failure",
      async () => {
        const { db, app, id } = await finishedBook(80);
        const first = await app.conversation(id);
        assert.equal(first.charge, null);
        // K6: the storyboard's pictures are read only while pictures are being made.
        assert.deepEqual(first.pictures, []);
        const job = (await db
          .collection<{ _id: string }>("aiJobs")
          .findOne({ "run.target.id": id }, { sort: { createdAt: -1 } }))!;
        const set = (fields: object) =>
          db
            .collection<{ _id: string }>("aiJobs")
            .updateOne({ _id: job._id }, { $set: fields });
        // The Run's execution ended; settlement has not run yet.
        await set({
          status: "running",
          execution: { runId: randomUUID(), status: "succeeded" },
        });
        let c = await app.conversation(id);
        assert.deepEqual(
          [c.working, c.charge, c.activity],
          [false, "confirming", null],
        );
        assert.equal(libraryStatus(c), "working");
        await assertLibraryMatches(app);
        for (const failure of [
          "decision-outcome-unconfirmed",
          "reconciliation-deadline",
          "usage-unavailable",
          "reservation-closed",
          "settlement-blocked",
          "settlement-failed",
        ]) {
          await set({ status: "needs-review", failure });
          c = await app.conversation(id);
          assert.deepEqual([c.charge, c.activity], ["failed", null], failure);
          await assertLibraryMatches(app);
        }
        // Any other failure keeps today's confirming message.
        await set({ status: "needs-review", failure: "partial-success" });
        c = await app.conversation(id);
        assert.deepEqual([c.charge, c.activity], [null, "confirming"]);
        await set({ status: "succeeded", failure: null });
        assert.equal((await app.conversation(id)).charge, "settled");
        await assertLibraryMatches(app);
      },
    );

    await t.test(
      "#64: Continue on a finished book whose charge failed only retries the charge (question a)",
      async () => {
        const { db, app, id } = await finishedBook(80);
        const job = (await db
          .collection<AiJob>("aiJobs")
          .findOne({ "run.target.id": id }, { sort: { createdAt: -1 } }))!;
        const read = async () =>
          (await db.collection<AiJob>("aiJobs").findOne({ _id: job._id }))!;
        const set = (fields: object) =>
          db
            .collection<AiJob>("aiJobs")
            .updateOne({ _id: job._id }, { $set: fields });
        await set({
          status: "needs-review",
          failure: "settlement-failed",
          execution: { runId: randomUUID(), status: "succeeded" },
          leaseUntil: new Date(0),
        });
        assert.equal((await app.conversation(id)).charge, "failed");
        const before = [await jobs(db), await charges(db)];
        const continued = await app.command(id, {
          action: "continue",
          key: randomUUID(),
        });
        assert.deepEqual(continued, {
          productionId: id,
          runId: job.run!.logicalId,
        });
        // The parked job goes back to the worker once, keeping its execution and hold.
        const retried = await read();
        assert.equal(retried.status, "unknown");
        assert.equal(retried.failure, undefined);
        assert.ok(retried.nextAttemptAt.getTime() <= Date.now());
        assert.deepEqual(retried.execution, (await read()).execution);
        const c = await app.conversation(id);
        assert.deepEqual([c.charge, c.activity], ["confirming", "confirming"]);
        await assertLibraryMatches(app);
        // A repeat press changes nothing; no Run starts and nothing is charged.
        assert.deepEqual(
          await app.command(id, { action: "continue", key: randomUUID() }),
          continued,
        );
        assert.deepEqual(await read(), retried);
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // A settlement the worker still retries on its own is left to it.
        await set({ failure: "settlement-failed" });
        assert.deepEqual(
          await app.command(id, { action: "continue", key: randomUUID() }),
          continued,
        );
        assert.equal((await read()).status, "unknown");
        // Only a charge that could not be confirmed is retried.
        await set({ status: "needs-review", failure: "partial-success" });
        await assert.rejects(
          app.command(id, { action: "continue", key: randomUUID() }),
          /Only unfinished production can continue/,
        );
        assert.equal((await read()).status, "needs-review");
      },
    );

    await t.test(
      "#64: the long poll wakes on a signal, returns empty and checks ownership",
      async () => {
        const { db, catalog } = await fixture(30);
        const quick = bookletApplication(db, owner, {
          types,
          longPoll: { timeoutMs: 400 },
        });
        const app = bookletApplication(db, owner, {
          types,
          longPoll: { timeoutMs: 10_000 },
        });
        try {
          const id = (await app.start(start(catalog))).productionId;
          const { stamp } = await app.conversation(id);
          // No change: empty after the wait.
          assert.deepEqual(await quick.changes(id, stamp), { stamp: null });
          // A signal wakes the waiting request at once.
          let started = performance.now();
          const waiting = app.changes(id, stamp);
          await delay(300);
          await signalBooklet(db, id);
          const woke = await waiting;
          assert.ok(woke.stamp && woke.stamp !== stamp);
          // The woken poll returns the conversation itself (#64 R2 item 6).
          assert.deepEqual(woke.conversation, await app.conversation(id));
          assert.equal(woke.conversation?.stamp, woke.stamp);
          assert.ok(performance.now() - started < 3000);
          // The page's next read carries the new stamp, so it waits again.
          assert.equal((await app.conversation(id)).stamp, woke.stamp);
          // Ownership is checked before the wait...
          await assert.rejects(
            bookletApplication(db, stranger, { types }).changes(id, ""),
            /not found|not in this booklet/i,
          );
          // ...and again after it.
          const during = app.changes(id, woke.stamp!);
          await delay(200);
          await db
            .collection("bookletBooks")
            .updateOne(
              { ownerId: owner.uid },
              { $set: { "deletion.deletedAt": new Date() } },
            );
          await signalBooklet(db, id);
          await assert.rejects(during, /not found|not in this booklet/i);
          await db
            .collection("bookletBooks")
            .updateOne(
              { ownerId: owner.uid },
              { $set: { "deletion.deletedAt": null } },
            );
          // Without the change stream, the stamp is checked once a second.
          await stopBookletSignalWatch(db);
          const { stamp: current } = await app.conversation(id);
          started = performance.now();
          const fallback = app.changes(id, current);
          await delay(200);
          await signalBooklet(db, id);
          assert.ok((await fallback).stamp);
          assert.ok(performance.now() - started < 2500);
        } finally {
          await stopBookletSignalWatch(db);
        }
      },
    );

    await t.test(
      "R06: a finished book refuses an in-place Story revision",
      async () => {
        const { db, app, id } = await finishedBook(30);
        const view = await app.view(id);
        assert.deepEqual(
          view.actions.revisions.map((r) => r.category),
          ["page"],
        );
        assert.deepEqual(
          view.gates.map((g) => [g.category, g.locked]),
          [
            ["story", true],
            ["style", true],
            ["reference", true],
            ["page", false],
          ],
        );
        assert.equal(view.newVersion, true);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: view.version,
          category: "story" as const,
          subjects: [],
        };
        await assert.rejects(
          app.command(id, { action: "quote-revision", ...scope }),
          /stage is locked/,
        );
        // No quote exists, so a start is refused before any charge or Run.
        const before = [await jobs(db), await charges(db)];
        await assert.rejects(
          app.command(id, {
            action: "start-revision",
            ...scope,
            quoteHash: "0".repeat(64),
            acceptedCredits: 0,
          }),
          /stage is locked|Refresh the revision quote/,
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // Finished alone locks them, even with no recorded stage lock.
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              stageLocks: { story: null, style: null, references: null },
            },
          },
        );
        const bare = await app.view(id);
        assert.deepEqual(
          bare.actions.revisions.map((r) => r.category),
          ["page"],
        );
        assert.deepEqual(
          bare.gates.filter((g) => g.locked).map((g) => g.category),
          ["story", "style", "reference"],
        );
        await assert.rejects(
          app.command(id, {
            action: "quote-revision",
            ...scope,
            expectedVersion: bare.version,
          }),
          /stage is locked/,
        );
      },
    );

    await t.test(
      "R06: a finished book accepts a page revision within budget",
      async () => {
        // 26 credits: 20 start the book, 6 pay for two page edits at 3.
        const { db, app, id } = await finishedBook(26);
        const view = await app.view(id);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: view.version,
          category: "page" as const,
          subjects: ["page-1"],
        };
        const quote = (await app.command(id, {
          action: "quote-revision",
          ...scope,
        })) as { quoteHash: string; credits: number; availableCredits: number };
        assert.deepEqual([quote.credits, quote.availableCredits], [3, 6]);
        // #251: the balance line reads the credits alone, and drops with the charge.
        assert.deepEqual(await app.balance(), { availableCredits: 6 });
        const run = (await app.command(id, {
          action: "start-revision",
          ...scope,
          quoteHash: quote.quoteHash,
          acceptedCredits: quote.credits,
        })) as { productionId: string };
        assert.equal(run.productionId, id);
        assert.deepEqual(await app.balance(), { availableCredits: 3 });
        const p = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        // The page edit runs under the still-locked sources.
        assert.equal(p!.lifecycleState, "in-progress");
        assert.equal(p!.stageLocks.story.operationId, "pictures");
        assert.equal(p!.stageLocks.references.operationId, "pictures");
      },
    );

    // R06 at a question: an open Manager turn on a running book. The turn is
    // seeded as the question receipt the Manager's exchange would have stored.
    const outline = {
      artifactId: "outline",
      revisionId: "rev-outline",
      contentHash: "c".repeat(64),
    };
    const approvalTurn = {
      version: 1,
      parts: [
        { type: "prose", text: "Here is the outline." },
        { type: "approval", target: outline, subject: "the story outline" },
      ],
    };
    const textTurn = {
      version: 1,
      parts: [
        {
          type: "question",
          kind: "text",
          prompt: "What is the fox called?",
          options: [],
          freeText: true,
        },
      ],
    };
    async function showBook(db: Db, id: string) {
      await db.collection("bookletProductions").updateOne(
        { _id: id as never },
        {
          $set: {
            subjects: [
              {
                id: "book",
                kind: "book",
                label: "Book",
                pageRole: null,
                artifacts: [
                  {
                    id: "outline",
                    kind: "outline",
                    currentRevisionId: "rev-outline",
                    acceptedRevisionId: null,
                  },
                ],
              },
            ],
          },
        },
      );
    }
    async function ask(db: Db, id: string, turn: object, seconds = 0) {
      const job = (await db
        .collection("aiJobs")
        .findOne({ "run.target.id": id }, { sort: { createdAt: -1 } }))!;
      const requestId = randomUUID();
      const formContent = "```unibase-ui\n{}\n```";
      await db.collection("bookletRepositoryWrites").insertOne({
        _id: fingerprint(["ask", requestId]) as never,
        ownerId: owner.uid,
        productionId: id,
        scope: "production-v2:" + id,
        key: "ask-" + requestId,
        inputHash: "a".repeat(64),
        result: {
          id,
          version: 1,
          checkpointVersion: 1,
          fence: 1,
          humanRequest: {
            requestId,
            runId: job._id,
            targets: [outline],
            responseContract: { mode: "raw-v1" },
            turn,
            presentationHash: fingerprint(
              formContent + "\n{{#$output.response#}}",
            ),
            formContent,
          },
        },
        createdAt: new Date(Date.now() + seconds * 1000),
      });
      return requestId;
    }
    // G21: the Manager proposes the change; the app prices it from the targets.
    const proposalTurn = {
      version: 1,
      parts: [
        { type: "prose", text: "You asked to change the outline." },
        {
          type: "change",
          id: "fox-blue",
          targets: ["outline"],
          summary: "Make the fox blue.",
        },
      ],
    };
    const answer = (choices: string[], text = "") => ({
      version: 1 as const,
      kind: "answer" as const,
      choices,
      text,
    });
    const confirm = answer(["confirm"]);
    const changeReply = () => ({
      version: 1 as const,
      kind: "changes" as const,
      target: outline,
      text: "Make the fox blue.",
    });
    const raw = (db: Db, id: string) =>
      db.collection("bookletProductions").findOne({ _id: id as never });

    await t.test(
      "#325: a book waiting for an answer is not deleted until its Run has ended",
      async () => {
        const { db, catalog, app } = await fixture(100);
        const { productionId: id, runId } = await app.start(start(catalog));
        await showBook(db, id);
        await ask(db, id, textTurn);
        await db
          .collection("aiJobs")
          .updateOne({ "run.target.id": id }, { $set: { status: "paused" } });
        assert.equal((await app.library([id])).get(id)?.status, "needs-answer");
        await assert.rejects(app.command(id, { action: "delete" }), {
          code: "BOOKLET_CONFLICT",
        });
        assert.equal((await app.picker()).rows.length, 1);
        await settle(db, runId, "succeeded");
        await app.command(id, { action: "delete" });
        assert.deepEqual((await app.picker()).rows, []);
      },
    );
    await t.test(
      "G21: the conversation prices only a change the Manager proposed",
      async () => {
        const { db, catalog, app } = await fixture(100);
        const id = (await app.start(start(catalog))).productionId;
        const change = async () => (await app.conversation(id)).change;
        // No open turn yet.
        assert.equal(await change(), null);
        await showBook(db, id);
        // A plain question shows nothing revisable: typed text is an answer.
        await ask(db, id, textTurn);
        assert.equal((await app.conversation(id)).turns.at(-1)?.status, "open");
        assert.equal(await change(), null);
        // An approval shows the outline, but typed text there is sent to the Manager
        // unpriced (decision 1): only a proposal is priced.
        await ask(db, id, approvalTurn, 1);
        assert.equal((await app.conversation(id)).turns.at(-1)?.status, "open");
        assert.equal(await change(), null);
        // The proposal names the outline, so the app prices the book's story.
        await ask(db, id, proposalTurn, 2);
        assert.equal((await app.conversation(id)).turns.at(-1)?.status, "open");
        assert.deepEqual(await change(), {
          category: "story",
          subjects: [],
          soldOut: false,
        });
        // #309: its price comes with what it redoes, and nothing is locked yet.
        assert.deepEqual((await app.conversation(id)).locked, []);
        const quote = bookletRevisionQuoteSchema.parse(
          await app.command(id, {
            action: "quote-revision",
            requestId: randomUUID(),
            expectedVersion: (await app.view(id)).version,
            category: "story",
            subjects: [],
          }),
        );
        assert.equal(quote.effect?.redo.story, true);
        assert.equal(quote.effect?.locksNext, "story");
        // #251: with no included change left and none for sale, it says so at once.
        const { orderId } = (await db
          .collection("bookletProductions")
          .findOne({ _id: id as never }))!;
        const terms = (included: number, extraCredits: number | null) =>
          db.collection("consumptionOrders").updateOne(
            { _id: orderId },
            {
              $set: {
                "value.terms.allowances.$[a].included": included,
                "value.terms.allowances.$[a].extraCredits": extraCredits,
              },
            },
            {
              arrayFilters: [{ "a.category": { $in: ["story", "reference"] } }],
            },
          );
        await terms(0, 5);
        assert.equal((await change())?.soldOut, false, "it can be bought");
        await terms(0, null);
        assert.equal((await change())?.soldOut, true);
        assert.ok(!("soldOut" in (await app.view(id)).gates[0]));
        await terms(1, null);
        assert.equal((await change())?.soldOut, false, "one is included");
        // Each character has its own change: one used up still leaves the other.
        const cast = ["olive", "rusty"];
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $push: {
              subjects: {
                $each: cast.map((name) => ({
                  id: name,
                  kind: "character",
                  label: name,
                  pageRole: null,
                  artifacts: [
                    {
                      id: name + "-ref",
                      kind: "reference",
                      currentRevisionId: "rev-" + name,
                      acceptedRevisionId: null,
                    },
                    {
                      id: name + "-description",
                      kind: "description",
                      currentRevisionId: `rev-${name}-description`,
                      acceptedRevisionId: `rev-${name}-description`,
                    },
                  ],
                })),
              },
            } as never,
          },
        );
        await ask(
          db,
          id,
          {
            version: 1,
            parts: [
              {
                type: "change",
                id: "friends",
                targets: cast.map((name) => name + "-ref"),
                summary: "Give both friends red hats.",
              },
            ],
          },
          3,
        );
        // Olive was renamed: the list of what may change says so (#251).
        await db.collection("bookletRevisions").insertOne({
          _id: "rev-olive-description" as never,
          documentVersion: 2,
          ownerId: owner.uid,
          productionId: id,
          artifactId: "olive-description",
          subjectId: "olive",
          kind: "description",
          ordinal: 2,
          content: { kind: "description", name: "Ivy" },
          assets: [],
        });
        const spend = (subjectId: string) =>
          db.collection("consumptionAllocations").insertOne({
            _id: ("used-" + subjectId) as never,
            orderId,
            category: "reference",
            subjectId,
            funding: { kind: "included" },
            revoked: false,
          });
        assert.deepEqual((await app.conversation(id)).locked, []);
        await spend("olive");
        assert.deepEqual(await change(), {
          category: "reference",
          subjects: [
            { id: "olive", label: "Ivy", soldOut: true },
            { id: "rusty", label: "rusty", soldOut: false },
          ],
          soldOut: false,
        });
        await spend("rusty");
        assert.equal((await change())?.soldOut, true);
        await ask(db, id, proposalTurn, 4);
        // Once the story stage is locked, nothing here can be revised.
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              "stageLocks.story": {
                operationId: "pictures",
                lockedAt: new Date(),
                sourceRevisionIds: [],
              },
            },
          },
        );
        assert.equal(await change(), null);
        // The page is told, so a new name or title is refused before any price (#309).
        assert.deepEqual((await app.conversation(id)).locked, ["story"]);
      },
    );

    await t.test(
      "#228 the administrator's history explains a stuck book on its own",
      async () => {
        const { db, catalog, app } = await fixture(100);
        const { productionId: id, runId } = await app.start(start(catalog));
        const other = await app.start(start(catalog));
        const requestId = await ask(
          db,
          id,
          {
            version: 1,
            parts: [
              { type: "prose", text: "The package allows two characters." },
              {
                type: "question",
                id: "cast",
                kind: "single",
                prompt: "What should I prioritize?",
                options: [
                  { id: "two", label: "Keep two friends" },
                  { id: "seven", label: "Keep all seven" },
                ],
                freeText: true,
              },
            ],
          },
          1,
        );
        const at = (seconds: number) => new Date(Date.now() + seconds * 1000);
        await db.collection("bookletRepositoryWrites").updateOne(
          { "result.humanRequest.requestId": requestId },
          {
            $set: {
              reply: {
                key: "reply",
                hash: "a".repeat(64),
                response: {
                  version: 1,
                  kind: "answer",
                  choices: ["two"],
                  text: "Mira, a bearer of gifts, and Tom, cupbearer of the king. Keep it basic.\nBasic black-and-white words only. Bearer abcdefghijklmnopqrst\nBasic dXNlcjpwYXNz\nBearer correct-horse-battery-staple",
                },
                authTime: 1,
                at: at(2),
              },
            },
          },
        );
        const refusal = (productionId: string, run: string, reason: string) =>
          db.collection("bookletRepositoryWrites").insertOne({
            _id: fingerprint(["refusal", productionId]) as never,
            ownerId: owner.uid,
            productionId,
            scope: "exchange-v2:" + productionId,
            key: "5:" + run,
            inputHash: "a".repeat(64),
            result: {
              next: "decide-strong",
              outcomes: [{ action: "service", status: "refused" }],
              refusal: { action: "service", reason },
            },
            createdAt: at(3),
          });
        await refusal(
          id,
          runId,
          "Refused begin_work: cast-1 already ran. Bearer abc.def Basic lowercase https://x.test/a?token=hidden",
        );
        await refusal(
          other.productionId,
          other.runId,
          "Another book's refusal",
        );
        await db.collection("runDecisions").insertOne({
          _id: "history-decision" as never,
          uid: owner.uid,
          jobId: runId,
          nodeId: "human",
          token: "decision-token",
          status: "pending",
          error: "The answer was not accepted.",
          createdAt: at(4),
        });
        await db.collection("runtimeLogs").insertOne({
          _id: "history-log" as never,
          event: "mcp-tool",
          productionId: id,
          toolName: "booklet_exchange_v2",
          outcome: "timeout",
          requestId: "request-1",
          timestamp: at(5),
        });
        // The same call, recorded again when its work ended after the timeout.
        await db.collection("runtimeLogs").insertOne({
          _id: "history-log-late" as never,
          event: "mcp-tool",
          productionId: id,
          toolName: "booklet_exchange_v2",
          outcome: "late",
          requestId: "request-1",
          timestamp: at(5.5),
        });
        await settle(db, runId, "failed");
        await db.collection("aiJobs").updateOne(
          { _id: runId as never },
          {
            $set: {
              updatedAt: at(6),
              execution: {
                status: "succeeded",
                outputs: {
                  booklet_result: JSON.stringify({
                    status: "partial",
                    code: "paused",
                    reason: "The cast result is not shown here.",
                  }),
                },
              },
            },
          },
        );

        const names = (await db.listCollections().toArray())
          .map((c) => c.name)
          .filter((name) => !["auditEvents", "control"].includes(name))
          .sort();
        const snapshot = async () =>
          JSON.stringify(
            await Promise.all(
              names.map((name) =>
                db.collection(name).find().sort({ _id: 1 }).toArray(),
              ),
            ),
          );
        const before = await snapshot();
        const { history } = await adminBookletView(db, admin, id, null);
        assert.equal(await snapshot(), before);

        // What the owner typed, was shown and answered, then each failure, in order.
        assert.deepEqual(
          history.entries
            .filter((e) => e.kind !== "credits")
            .map((e) => [e.kind, e.title, e.error]),
          [
            ["owner", "Story idea", false],
            ["run", "Work started", false],
            ["shown", "Question", false],
            ["owner", "Answer", false],
            ["refusal", "App refused: service", true],
            ["refusal", "An answer could not be delivered", true],
            ["step", "Tool call failed: booklet_exchange_v2", true],
            // The question's work changed, so the owner's page asks about that: no pause.
            ["run", "Work ended: failed", true],
          ],
        );
        const of = (title: string) =>
          history.entries.find((e) => e.title === title)!;
        assert.equal(of("Story idea").detail, brief.idea);
        assert.equal(
          of("Question").detail,
          "The package allows two characters.\nWhat should I prioritize?\n• Keep two friends\n• Keep all seven",
        );
        // The owner's ordinary words stay; a credential typed by mistake does not.
        assert.equal(
          of("Answer").detail,
          "Keep two friends\nMira, a bearer of gifts, and Tom, cupbearer of the king. Keep it basic.\nBasic black-and-white words only. [REDACTED]\n[REDACTED]\n[REDACTED]",
        );
        assert.match(of("App refused: service").detail!, /cast-1 already ran/);
        assert.match(
          of("Work ended: failed").detail!,
          /The cast result is not shown here\./,
        );
        assert.equal(of("Work ended: failed").pause, null);
        assert.ok(
          of("App refused: service").ids.some((ref) => ref.value === runId),
        );
        assert.deepEqual(history.shortened, []);
        // No credential, no decision token and no other book reaches the page.
        assert.doesNotMatch(
          JSON.stringify(history),
          /abc\.def|lowercase|hidden|decision-token|Another book/,
        );

        // Only a real pause is called one, and only what the owner saw is quoted.
        const jobs = db.collection("aiJobs");
        const job = (await jobs.findOne({ _id: runId as never }))!;
        const endOf = async (
          set: object,
          shown: "general" | "book-limit" | "charge-failed" | null = null,
        ) => {
          await jobs.replaceOne({ _id: runId as never }, { ...job, ...set });
          const row = (await db
            .collection("bookletProductions")
            .findOne({ _id: id as never }))!;
          const { entries } = await adminBookletHistory(
            readOnlyDb(db),
            row as never,
            shown && { message: shown, reason: null },
          );
          const end = entries.find((e) => e.id === "end:" + runId);
          return end && [end.title, end.pause, end.error];
        };
        const ran = (status: string, result?: object) => ({
          status,
          outputs: result ? { booklet_result: JSON.stringify(result) } : {},
        });
        // Between two polls the job is "unknown" while its Run still works.
        assert.equal(
          await endOf({
            status: "unknown",
            failure: "timeout",
            execution: ran("running"),
          }),
          undefined,
        );
        // Finished well, with its charge still settling.
        assert.deepEqual(
          await endOf({
            status: "unknown",
            failure: "timeout",
            execution: ran("succeeded"),
          }),
          ["Work ended: succeeded", null, false],
        );
        // The owner reads "confirming the charge" here, not a pause.
        assert.deepEqual(
          await endOf({
            status: "unknown",
            failure: null,
            execution: ran("succeeded", { code: "paused" }),
          }),
          ["Work ended: succeeded", null, false],
        );
        const budget = ran("succeeded", { code: "step_budget" });
        assert.deepEqual(
          await endOf({
            execution: budget,
            autoContinue: { state: "started", at: at(6) },
          }),
          ["Work reached its step limit and continues by itself", null, false],
        );
        assert.deepEqual(
          await endOf(
            {
              execution: budget,
              autoContinue: { state: "declined", at: at(6) },
            },
            "general",
          ),
          ["Book paused", "general", true],
        );
        // A crashed Run the server carried on was no pause either (review of #311).
        const crashed = { status: "failed", outputs: null };
        assert.deepEqual(
          await endOf({
            execution: crashed,
            autoContinue: { state: "started", at: at(6) },
          }),
          ["The workflow crashed and work continues by itself", null, false],
        );
        assert.deepEqual(
          await endOf(
            {
              execution: crashed,
              autoContinue: { state: "declined", at: at(6) },
            },
            "general",
          ),
          ["Book paused", "general", true],
        );
        // The newest Run quotes the owner's own page, also when the Run has no code.
        assert.deepEqual(
          await endOf(
            { status: "cancelled", failure: null, execution: null },
            "general",
          ),
          ["Book paused", "general", true],
        );
        assert.deepEqual(await endOf({}, "book-limit"), [
          "Book paused",
          "book-limit",
          true,
        ]);
        // A finished book whose charge failed is not called paused.
        assert.deepEqual(
          await endOf(
            { status: "completed", failure: null, execution: ran("succeeded") },
            "charge-failed",
          ),
          ["The charge did not go through", "charge-failed", true],
        );
        // An older stopped Run: the book no longer knows why, so nothing is quoted.
        await jobs.insertOne({
          ...job,
          _id: "history-later-run" as never,
          status: "running",
          execution: null,
          createdAt: at(7),
        });
        assert.deepEqual(
          await endOf({
            execution: ran("succeeded", { code: "stop_requested" }),
          }),
          ["Book paused", null, true],
        );
        // A revision inside the allowance: free, at the time its Run started.
        const { orderId } = (await db
          .collection("bookletProductions")
          .findOne({ _id: id as never }))!;
        await db.collection("consumptionCharges").insertOne({
          _id: "history-revision" as never,
          uid: owner.uid,
          orderId,
          kind: "revision",
          amount: 0,
          refunded: 0,
          ledgerId: null,
        });
        await db.collection("consumptionWorkflows").insertOne({
          _id: "history-revision" as never,
          uid: owner.uid,
          orderId,
          inputHash: "a".repeat(64),
          state: "active",
          jobId: "history-later-run",
        });
        const later = (await jobs.findOne({
          _id: "history-later-run" as never,
        }))!;
        const free = (
          await adminBookletView(db, admin, id, null)
        ).history.entries.find((e) => e.id === "charge:history-revision");
        assert.equal(free?.title, "Included revision, no charge");
        assert.equal(free?.at, later.createdAt.toISOString());

        // Past a source's limit the newest records are kept, and the page is told.
        await db.collection("bookletWork").insertMany(
          Array.from({ length: 301 }, (_, n) => ({
            _id: "history-work-" + n,
            ownerId: owner.uid,
            productionId: id,
            callId: "call-" + n,
            actionKey: "history-" + n,
            runId,
            service: "story-planner",
            operation: "cast",
            targetIds: ["book"],
            status: "failed",
            retryOrdinal: 0,
            retryable: false,
            failureReason: "x".repeat(5000),
            updatedAt: at(10 + n),
          })) as never,
        );
        const long = (await adminBookletView(db, admin, id, null)).history;
        const steps = long.entries.filter((e) => e.id.startsWith("step:"));
        assert.deepEqual(long.shortened, ["Steps"]);
        assert.equal(steps.length, 300);
        assert.ok(!steps.some((e) => e.id === "step:history-work-0"));
        assert.ok(steps.every((e) => e.detail!.length <= 4001));
      },
    );

    await t.test(
      "R06 at a question: a change after the Run ended starts the revision at the fresh price",
      async () => {
        const { db, catalog, app } = await fixture(100);
        const started = await app.start(start(catalog));
        const id = started.productionId;
        await showBook(db, id);
        const requestId = await ask(db, id, proposalTurn);
        await settle(db, started.runId, "failed");
        const view = await app.view(id);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: view.version,
          category: "story" as const,
          subjects: [],
        };
        const quote = (await app.command(id, {
          action: "quote-revision",
          ...scope,
        })) as { quoteHash: string; credits: number };
        const question = { key: randomUUID(), requestId, reply: confirm };
        const command = {
          action: "start-revision" as const,
          ...scope,
          quoteHash: quote.quoteHash,
          acceptedCredits: quote.credits,
          question,
        };
        const before = [await jobs(db), await charges(db)];
        // The Run ended and the question holds no such reply: it has closed.
        await assert.rejects(
          app.command(id, command),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_CONFLICT" &&
            /This question has closed/.test((error as Error).message),
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // It holds the creator's typed answer, under the page's one key per question: a
        // stale Confirm for the same question starts nothing and charges nothing.
        const typed = answer([], "Leave the fox as it is.");
        await db.collection("bookletRepositoryWrites").updateOne(
          { "result.humanRequest.requestId": requestId },
          {
            $set: {
              reply: {
                key: question.key,
                hash: fingerprint(typed),
                response: typed,
                authTime: 1,
                at: new Date(),
              },
            },
          },
        );
        await assert.rejects(
          app.command(id, command),
          /This question has closed/,
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // The question holds this very reply (sent while the Run still waited).
        await db.collection("bookletRepositoryWrites").updateOne(
          { "result.humanRequest.requestId": requestId },
          {
            $set: {
              reply: {
                key: question.key,
                hash: fingerprint(question.reply),
                response: question.reply,
                authTime: 1,
                at: new Date(),
              },
            },
          },
        );
        // The price changed since the creator accepted it: nothing starts.
        await assert.rejects(
          app.command(id, {
            ...command,
            acceptedCredits: quote.credits + 1,
          }),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_CONFLICT" &&
            /price of this change is different/.test((error as Error).message),
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // K1: a change stop flagged before the refused start does not stay: the book
        // falls back to the ordinary pause its creator can continue.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: id as never },
            { $set: { stopRequested: { at: new Date(), reason: "change" } } },
          );
        await assert.rejects(
          app.command(id, {
            ...command,
            acceptedCredits: quote.credits + 1,
          }),
          /price of this change is different/,
        );
        assert.equal(
          "stopRequested" in
            (await db
              .collection("bookletProductions")
              .findOne({ _id: id as never }))!,
          false,
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // The Run the app ended kept its counts and last refusal; the revision Run
        // starts fresh (staging 2026-12-21).
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              checkpoint: {
                idle: 7,
                lastResult: {
                  refused: true,
                  action: "begin_work",
                  note: "Refused begin_work: then.",
                },
              },
            },
          },
        );
        // The same change at the accepted price starts the revision. The Run
        // had ended, so no stop is flagged and the reply is not submitted here.
        const run = (await app.command(id, command)) as {
          productionId: string;
          runId: string;
        };
        assert.equal(run.productionId, id);
        assert.ok(run.runId);
        assert.equal(await jobs(db), before[0] + 1);
        const p = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        assert.equal(p!.stopRequested?.reason === "change", false);
        assert.equal(p!.checkpoint.idle, 0);
        assert.match(
          p!.checkpoint.lastResult.note,
          /^Act on the current context/,
        );
        // The change's charge is the one open scope; showing its work ends it.
        assert.deepEqual(p!.openRevisionChargeIds, [p!.revisionChargeId]);
        // The change brings 8 text and 2 image calls for the one item it redoes, the
        // story, beside the package's own frozen limits. A repeated start adds nothing.
        const allowances = [
          {
            chargeId: p!.revisionChargeId,
            items: 1,
            textCalls: 8,
            imageCalls: 2,
          },
        ];
        assert.deepEqual(p!.changeAllowances, allowances);
        assert.deepEqual(await app.command(id, command), run);
        const repeated = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        assert.deepEqual(repeated!.changeAllowances, allowances);
        assert.deepEqual(
          repeated!.creativeConfigSnapshot,
          p!.creativeConfigSnapshot,
        );
      },
    );

    await t.test(
      "R06 at a question: a change flags the waiting Run to stop, keeps the reply and starts once it ends",
      async () => {
        const { db, catalog, app } = await fixture(100);
        const started = await app.start(start(catalog));
        const id = started.productionId;
        const waiting = bookletApplication(db, owner, {
          types,
          changeWaitMs: 300,
        });
        await showBook(db, id);
        const older = await ask(db, id, proposalTurn, 0);
        const latest = await ask(db, id, proposalTurn, 1);
        const view = await waiting.view(id);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: view.version,
          category: "story" as const,
          subjects: [],
        };
        const quote = (await waiting.command(id, {
          action: "quote-revision",
          ...scope,
        })) as { quoteHash: string; credits: number };
        const command = (requestId: string) => ({
          action: "start-revision" as const,
          ...scope,
          quoteHash: quote.quoteHash,
          acceptedCredits: quote.credits,
          question: {
            key: "00000000-0000-4000-8000-000000000001",
            requestId,
            reply: confirm,
          },
        });
        const raw = () =>
          db.collection("bookletProductions").findOne({ _id: id as never });
        const before = [await jobs(db), await charges(db)];
        // Only the latest question can take a change: nothing is flagged or sent.
        await assert.rejects(
          waiting.command(id, command(older)),
          /Only the latest question/,
        );
        assert.equal((await raw())!.stopRequested, undefined);
        // A reply the turn cannot take is refused and leaves no stop flag behind.
        await assert.rejects(
          waiting.command(id, {
            ...command(latest),
            question: {
              ...command(latest).question,
              reply: answer(["confirm", "decline"]),
            },
          }),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_REPLY_INVALID",
        );
        const flagged = await raw();
        assert.equal("stopRequested" in flagged!, false);
        // The Run never ends: the change is saved and the command asks to retry.
        await assert.rejects(
          waiting.command(id, command(latest)),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_START_PENDING" &&
            /Your change is saved/.test((error as Error).message),
        );
        assert.equal((await raw())!.stopRequested.reason, "change");
        const receipt = await db
          .collection("bookletRepositoryWrites")
          .findOne({ "result.humanRequest.requestId": latest });
        assert.equal(
          receipt!.reply.key,
          "00000000-0000-4000-8000-000000000001",
        );
        assert.deepEqual(receipt!.reply.response.choices, ["confirm"]);
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // The Run ends; the same command (same ids) now starts the revision.
        await settle(db, started.runId, "failed");
        // The question the Run asked is the checkpoint's latest one, as the exchange keeps it.
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              checkpoint: {
                humanInteraction: {
                  requestId: latest,
                  part: proposalTurn.parts[1],
                },
              },
            },
          },
        );
        const run = (await waiting.command(id, command(latest))) as {
          productionId: string;
        };
        assert.equal(run.productionId, id);
        assert.equal(await jobs(db), before[0] + 1);
        // The app records what it started with that question, for the Manager to read.
        assert.deepEqual((await raw())!.checkpoint.humanInteraction.change, {
          category: "story",
          subjects: [],
        });
      },
    );

    await t.test(
      "G21: only a confirmed proposal starts at a question, in its own scope; a decline is an answer",
      async () => {
        const { db, catalog, app } = await fixture(100);
        const started = await app.start(start(catalog));
        const id = started.productionId;
        await showBook(db, id);
        const approval = await ask(db, id, approvalTurn, 0);
        const view = await app.view(id);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: view.version,
          category: "story" as const,
          subjects: [],
        };
        const quote = (await app.command(id, {
          action: "quote-revision",
          ...scope,
        })) as { quoteHash: string; credits: number };
        const command = (requestId: string, reply: object = confirm) => ({
          action: "start-revision" as const,
          ...scope,
          quoteHash: quote.quoteHash,
          acceptedCredits: quote.credits,
          question: { key: randomUUID(), requestId, reply },
        });
        const raw = () =>
          db.collection("bookletProductions").findOne({ _id: id as never });
        const before = [await jobs(db), await charges(db)];
        // Typed text at an ordinary question never starts a paid revision.
        await assert.rejects(
          app.command(id, command(approval, changeReply())),
          /Send your text as an answer/,
        );
        const proposal = await ask(db, id, proposalTurn, 1);
        // A scope other than the proposal's is refused.
        await assert.rejects(
          app.command(id, { ...command(proposal), category: "style" }),
          /differs from the one proposed/,
        );
        // The confirmation comes only from the priced start, never as a plain reply.
        await assert.rejects(
          app.command(id, {
            action: "reply",
            key: randomUUID(),
            requestId: proposal,
            reply: confirm,
          }),
          /Confirm the change from its price/,
        );
        assert.equal("stopRequested" in (await raw())!, false);
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // Declining is an ordinary answer: held for the Manager, nothing consumed.
        const declined = (await app.command(id, {
          action: "reply",
          key: randomUUID(),
          requestId: proposal,
          reply: answer(["decline"]),
        })) as { status: string };
        assert.equal(declined.status, "held");
        assert.deepEqual([await jobs(db), await charges(db)], before);
        assert.equal("stopRequested" in (await raw())!, false);
      },
    );

    await t.test(
      "G21: a lock that closes after the proposal refuses its start; short credits show before Confirm",
      async () => {
        // 20 credits pay for the start, so a story change past the included one is short.
        const { db, catalog, app } = await fixture(20);
        const started = await app.start(start(catalog));
        const id = started.productionId;
        await showBook(db, id);
        const requestId = await ask(db, id, proposalTurn);
        await settle(db, started.runId, "failed");
        const view = await app.view(id);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: view.version,
          category: "story" as const,
          subjects: [],
        };
        const priced = async () =>
          (await app.command(id, { action: "quote-revision", ...scope })) as {
            quoteHash: string;
            credits: number;
            availableCredits: number;
          };
        const quote = await priced();
        // The package includes one story change.
        assert.deepEqual([quote.credits, quote.availableCredits], [0, 0]);
        const question = { key: randomUUID(), requestId, reply: confirm };
        await db.collection("bookletRepositoryWrites").updateOne(
          { "result.humanRequest.requestId": requestId },
          {
            $set: {
              reply: {
                key: question.key,
                hash: fingerprint(question.reply),
                response: question.reply,
                authTime: 1,
                at: new Date(),
              },
            },
          },
        );
        const before = [await jobs(db), await charges(db)];
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              "stageLocks.story": {
                operationId: "pictures",
                lockedAt: new Date(),
                sourceRevisionIds: [],
              },
            },
          },
        );
        assert.equal((await app.conversation(id)).change, null);
        await assert.rejects(
          app.command(id, {
            action: "start-revision",
            ...scope,
            quoteHash: quote.quoteHash,
            acceptedCredits: quote.credits,
            question,
          }),
          /stage is locked/,
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: id as never },
            { $set: { "stageLocks.story": null } },
          );
        // The included change is used elsewhere: the next one costs credits the wallet lacks.
        const { orderId } = (await raw(db, id))!;
        await db.collection("consumptionAllocations").insertOne({
          _id: randomUUID() as never,
          orderId,
          category: "story",
          subjectId: null,
          funding: { kind: "included" },
          revoked: false,
        });
        const short = await priced();
        assert.equal(short.availableCredits < short.credits, true);
      },
    );

    await t.test(
      "R06: a new version creates a successor and keeps the finished book",
      async () => {
        const { db, catalog, app, id } = await finishedBook(40);
        const before = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        const command = {
          action: "start-version",
          key: randomUUID(),
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          change: "Make the dragon blue.",
        };
        const paidBefore = await charges(db);
        type Ref = { productionId: string };
        const next = (await app.command(id, command)) as Ref;
        assert.notEqual(next.productionId, id);
        // A same-key retry resumes the same successor, never a second one.
        assert.equal(
          ((await app.command(id, command)) as Ref).productionId,
          next.productionId,
        );
        const successor = await app.view(next.productionId);
        assert.equal(successor.predecessorId, id);
        assert.equal(successor.bookletId, before!.bookletId);
        const after = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        assert.equal(after!.lifecycleState, "completed");
        assert.equal(after!.version, before!.version);
        const versions = await app.history(next.productionId, {
          kind: "versions",
        });
        assert.deepEqual(
          versions.items
            .map((v) => ("productionId" in v ? v.productionId : ""))
            .sort(),
          [id, next.productionId].sort(),
        );
        // The predecessor is no longer the latest version.
        await assert.rejects(
          app.command(id, { ...command, key: randomUUID() }),
          /latest finished version/,
        );
        // Paid: the new version holds its own start charge.
        assert.equal(await charges(db), paidBefore + 1);
        // The library opens the new version once it is paid for. While its
        // paid start has not succeeded (a draft), the finished book stays.
        const listed = async () => (await app.picker()).rows.map((r) => r.id);
        assert.deepEqual(await listed(), [next.productionId]);
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: next.productionId as never },
            { $set: { lifecycleState: "draft" } },
          );
        assert.deepEqual(await listed(), [id]);
      },
    );

    await t.test(
      "#126: any available package starts a book at its own price",
      async () => {
        const { db, catalog, app } = await fixture(100);
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "default-package" as never },
            { $set: { catalogId: catalog.id } },
            { upsert: true },
          );
        const large = await publishPackage(db, "booklet-large", 35, 8);
        // 12 pages is above the fixture profile's capacity (8): not on sale.
        const tooBig = await publishPackage(db, "booklet-huge", 50, 12);
        const entry = await app.entry();
        assert.equal(entry.package?.catalogId, catalog.id);
        assert.deepEqual(
          entry.packages.map((p) => [p.catalogId, p.storyPages, p.credits]),
          [
            [catalog.id, 4, 20],
            [large.id, 8, 35],
          ],
        );
        assert.equal((await app.packages()).rows.length, 3);
        const idea = (
          pack: { id: string; revision: number; hash: string },
          credits: number,
        ) => ({
          action: "start-idea" as const,
          key: randomUUID(),
          catalogId: pack.id,
          revision: pack.revision,
          quoteHash: pack.hash,
          acceptedCredits: credits,
          idea: "A lantern who is afraid of the dark",
          language: "en" as const,
        });
        await assert.rejects(app.startIdea(idea(tooBig, 50)), /unavailable/);
        await assert.rejects(
          app.startIdea({ ...idea(large, 35), acceptedCredits: 20 }),
          /price changed/,
        );
        assert.equal(await db.collection("bookletBooks").countDocuments(), 0);
        const command = idea(large, 35);
        const result = await app.startIdea(command);
        // A same-key retry resumes the same book and never charges twice.
        assert.deepEqual(await app.startIdea(command), result);
        assert.equal(await charges(db), 1);
        assert.equal((await app.entry()).availableCredits, 65);
        const p = await bookletRepositoryV2(db, owner).getProduction(
          result.productionId,
        );
        assert.equal(p.creativeConfigSnapshot.storyPages, 8);
      },
    );

    await t.test(
      "#126: the entry lists an available package beyond the first page of 20",
      async () => {
        const { db, app } = await fixture(100);
        // 20 published sizes above capacity (not on sale) sort first.
        for (let i = 0; i < 20; i++)
          await publishPackage(
            db,
            `booklet-a${String(i).padStart(2, "0")}`,
            50,
            12,
          );
        const late = await publishPackage(db, "booklet-z-late", 35, 8);
        assert.notEqual((await app.packages()).next, null);
        assert.ok(
          (await app.entry()).packages.some((p) => p.catalogId === late.id),
        );
      },
    );

    await t.test(
      "#126: a first start with a published but unavailable package is refused before any charge",
      async () => {
        const { db, app } = await fixture(100);
        const large = await publishPackage(db, "booklet-large", 35, 8);
        // Still published, but its workflow policy is withdrawn: not on sale.
        await db.collection("bookletWorkflowPolicies").deleteMany({});
        assert.equal((await app.entry()).packages.length, 0);
        await assert.rejects(
          app.startIdea({
            action: "start-idea",
            key: randomUUID(),
            catalogId: large.id,
            revision: large.revision,
            quoteHash: large.hash,
            acceptedCredits: 35,
            idea: "A lantern who is afraid of the dark",
            language: "en",
          }),
          /unavailable/,
        );
        assert.equal(await charges(db), 0);
        assert.equal(await db.collection("bookletBooks").countDocuments(), 0);
        assert.equal(
          await db.collection("consumptionOrders").countDocuments(),
          0,
        );
        assert.equal((await app.entry()).availableCredits, 100);
      },
    );

    await t.test(
      "#126: republishing the same catalog cannot resize or reprice a new version",
      async () => {
        const { db, app, id, catalog } = await finishedBook(100);
        const paid = await charges(db);
        for (const [revision, credits, storyPages] of [
          [2, 35, 4],
          [3, 20, 8],
          [4, 20, 4],
        ]) {
          const revised = terms(revision, credits);
          revised.fields = {
            ...fields,
            storyPages,
            execution: { ...fields.execution, maxImageCalls: 30 },
          };
          const saved = await saveCatalogDraft(
            db,
            admin,
            revised,
            revision - 1,
            types,
          );
          const preview = await previewCatalog(db, admin, saved.id, types);
          const publication = await publishCatalog(
            db,
            admin,
            saved.id,
            revision,
            preview.hash,
            types,
          );
          const entry = await app.versionEntry(id);
          if (revision === 4) {
            assert.equal(entry.package?.revision, 4);
            continue;
          }
          assert.equal(entry.package, null);
          assert.deepEqual(entry.packages, []);
          await assert.rejects(
            app.command(id, {
              action: "start-version",
              key: randomUUID(),
              catalogId: catalog.id,
              revision,
              quoteHash: publication.hash,
              acceptedCredits: credits,
              change: "Make the dragon blue.",
            }),
            /keeps the book's package/,
          );
          assert.equal(await charges(db), paid);
        }
      },
    );

    await t.test(
      "#126: a new version keeps the book's own package",
      async () => {
        const { db, catalog, app, id } = await finishedBook(100);
        const large = await publishPackage(db, "booklet-large", 35, 8);
        // The default differs from the book's package; the quote does not.
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "default-package" as never },
            { $set: { catalogId: large.id } },
            { upsert: true },
          );
        assert.equal((await app.entry()).package?.credits, 35);
        const version = await app.versionEntry(id);
        assert.equal(version.package?.catalogId, catalog.id);
        assert.equal(version.package?.credits, 20);
        assert.deepEqual(version.packages, [version.package]);
        const command = {
          action: "start-version",
          key: randomUUID(),
          catalogId: large.id,
          revision: large.revision,
          quoteHash: large.hash,
          acceptedCredits: 35,
          change: "Make the dragon blue.",
        };
        const paid = await charges(db);
        await assert.rejects(
          app.command(id, command),
          /keeps the book's package/,
        );
        assert.equal(await charges(db), paid);
        const next = (await app.command(id, {
          ...command,
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
        })) as { productionId: string };
        assert.notEqual(next.productionId, id);
        assert.equal(await charges(db), paid + 1);
        // A stranger cannot read another owner's book package.
        await assert.rejects(
          bookletApplication(db, stranger, { types }).versionEntry(id),
        );
      },
    );

    await t.test(
      "R06: overlapping new versions with different keys charge only once",
      // Fails instead of hanging if a request never reaches the gate below.
      { timeout: 30_000 },
      async () => {
        const { db, catalog, app, id } = await finishedBook(60);
        const command = (key: string) => ({
          action: "start-version",
          key,
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          change: "Make the dragon blue.",
        });
        // Holds both requests just after the latest-version check, before
        // either one creates its draft.
        let waiting = 0;
        let open!: () => void;
        const bothChecked = new Promise<void>((resolve) => (open = resolve));
        const bound = (target: object, key: PropertyKey) => {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        };
        const gated = new Proxy(db, {
          get(target, key) {
            if (key !== "collection") return bound(target, key);
            return (name: string) => {
              const rows = target.collection(name);
              if (name !== "bookletBooks") return rows;
              return new Proxy(rows, {
                get(books, method) {
                  if (method !== "findOne") return bound(books, method);
                  return async (...args: Parameters<typeof books.findOne>) => {
                    const row = await books.findOne(...args);
                    const projection = args[1]?.projection;
                    if (projection?.title && projection.currentProductionId) {
                      if (++waiting === 2) open();
                      await bothChecked;
                    }
                    return row;
                  };
                },
              });
            };
          },
        });
        const racing = bookletApplication(gated, owner, { types });
        const paidBefore = await charges(db);
        const keys = [randomUUID(), randomUUID()];
        const results = await Promise.allSettled(
          keys.map((key) => racing.command(id, command(key))),
        );
        assert.equal(waiting, 2);
        assert.equal(await charges(db), paidBefore + 1);
        assert.equal(
          await db
            .collection("bookletProductions")
            .countDocuments({ sourceProductionId: id }),
          1,
        );
        const won = results.findIndex((r) => r.status === "fulfilled");
        const lost = results[1 - won];
        assert.ok(won >= 0 && lost.status === "rejected");
        assert.match(String(lost.reason), /latest finished version/);
        // The winner's retry resumes its version; the other key stays refused.
        assert.deepEqual(
          await app.command(id, command(keys[won])),
          (results[won] as PromiseFulfilledResult<unknown>).value,
        );
        await assert.rejects(
          app.command(id, command(keys[1 - won])),
          /latest finished version/,
        );
        assert.equal(await charges(db), paidBefore + 1);
      },
    );

    await t.test(
      "T1: the approved story title replaces the idea text",
      async () => {
        const { db, app, id } = await finishedBook(30);
        const p = await db
          .collection("bookletProductions")
          .findOne({ _id: id as never });
        const concept = {
          _id: "rev-concept" as never,
          documentVersion: 2,
          ownerId: owner.uid,
          productionId: id,
          artifactId: "concept",
          subjectId: "book",
          kind: "concept",
          ordinal: 1,
          content: {
            kind: "concept",
            title: "The Lighthouse Fox",
            premise: "A fox keeps a lighthouse.",
            audience: "Children",
            tone: "Warm",
            constraints: [],
          },
          sources: [],
          assets: [],
          provenance: { operationId: "op", runId: "run", evidenceIds: [] },
          contentHash: "a".repeat(64),
          createdAt: new Date(),
        };
        await db.collection("bookletRevisions").insertOne(concept);
        const book = (outline: string | null) => ({
          id: "book",
          kind: "book",
          label: "Book",
          pageRole: null,
          artifacts: [
            {
              id: "concept",
              kind: "concept",
              currentRevisionId: "rev-concept",
              acceptedRevisionId: "rev-concept",
            },
            {
              id: "outline",
              kind: "outline",
              currentRevisionId: outline,
              acceptedRevisionId: outline,
            },
          ],
        });
        // An accepted concept alone is not an approved story yet.
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              "stageLocks.story": null,
              subjects: [book(null), ...p!.subjects],
            },
          },
        );
        assert.equal((await app.view(id)).title, "The lantern");
        assert.equal((await app.conversation(id)).title, "The lantern");
        // Once the outline is accepted, the story title names the book.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: id as never },
            { $set: { subjects: [book("rev-outline"), ...p!.subjects] } },
          );
        assert.equal((await app.view(id)).title, "The Lighthouse Fox");
        assert.equal((await app.conversation(id)).title, "The Lighthouse Fox");
        // The stored title (library search) is unchanged.
        assert.deepEqual((await app.picker()).rows, [
          { id, title: "The lantern" },
        ]);
        assert.equal(await assertLibraryMatches(app), 1);
      },
    );

    await t.test(
      "#251: a renamed character is shown by its current name everywhere",
      async () => {
        const { db, app, id } = await finishedBook(30);
        const character = (key: string, label: string) => ({
          id: key,
          kind: "character",
          label,
          pageRole: null,
          artifacts: ["description", "reference"].map((kind) => ({
            id: `${key}-${kind}`,
            kind,
            currentRevisionId: `rev-${key}-${kind}`,
            acceptedRevisionId: `rev-${key}-${kind}`,
          })),
        });
        const description = (key: string, ownerId: string, name: string) => ({
          _id: `rev-${key}-description` as never,
          documentVersion: 2,
          ownerId,
          productionId: id,
          artifactId: `${key}-description`,
          subjectId: key,
          kind: "description",
          ordinal: 2,
          content: {
            kind: "description",
            name,
            subjectKind: "character",
            description: "A small forest animal.",
            establishedFacts: [],
            continuityConstraints: [],
          },
          sources: [],
          assets: [],
          provenance: { operationId: "op", runId: "run", evidenceIds: [] },
          contentHash: "a".repeat(64),
          createdAt: new Date(),
        });
        await db
          .collection("bookletRevisions")
          .insertMany([
            description("squirrel", owner.uid, " Hazel "),
            description("owl", owner.uid, "O".repeat(161)),
            description("fox", "someone-else", "Not yours"),
          ]);
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              lifecycleState: "in-progress",
              currentManifestRevisionId: null,
              stageLocks: { story: null, style: null, references: null },
              subjects: [
                character("squirrel", "Squirrel"),
                character("owl", "Owl"),
                character("fox", "Fox"),
              ],
            },
          },
        );
        // Renamed: the new name. Too long to show, or not the owner's: the label.
        assert.deepEqual(
          (await app.conversation(id)).finished.map((done) => done.label),
          ["Hazel", "Owl", "Fox"],
        );
        // Book details says the same, also in its list of what may change.
        const { orderId } = (await db
          .collection("bookletProductions")
          .findOne({ _id: id as never }))!;
        await db
          .collection("consumptionOrders")
          .updateOne(
            { _id: orderId },
            { $set: { "value.state": "started", locks: [] } },
          );
        const view = await app.view(id);
        assert.deepEqual(
          view.subjects.map((s) => s.label),
          ["Hazel", "Owl", "Fox"],
        );
        assert.deepEqual(
          view.actions.revisions
            .find((r) => r.category === "reference")
            ?.subjects.map((s) => s.label),
          ["Hazel", "Owl", "Fox"],
        );
      },
    );

    await t.test(
      "#41: a page edit and a new version never run at once",
      async () => {
        const { db, catalog, app, id } = await finishedBook(80);
        const fresh = await app.view(id);
        assert.deepEqual(fresh.locks, { pages: null, version: null });
        assert.equal((await app.conversation(id)).locks.version, null);
        const scope = {
          requestId: randomUUID(),
          expectedVersion: fresh.version,
          category: "page" as const,
          subjects: ["page-1"],
        };
        const quote = (await app.command(id, {
          action: "quote-revision",
          ...scope,
        })) as { quoteHash: string; credits: number };
        const edit = {
          action: "start-revision" as const,
          ...scope,
          quoteHash: quote.quoteHash,
          acceptedCredits: quote.credits,
        };
        const editRun = await app.command(id, edit);
        // The finished book is back in progress for the page edit.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: id as never },
            { $set: { currentManifestRevisionId: "manifest-1" } },
          );
        const editing = await app.view(id);
        assert.deepEqual(editing.locks, { pages: "busy", version: "busy" });
        assert.equal(editing.newVersion, false);
        assert.deepEqual(editing.actions.revisions, []);
        // Another page edit is refused in plain words, before any charge...
        const another = { ...scope, requestId: randomUUID() };
        await assert.rejects(
          app.command(id, { action: "quote-revision", ...another }),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_CONFLICT" &&
            /Wait until the work in progress/.test((error as Error).message),
        );
        await assert.rejects(
          app.command(id, { ...edit, ...another }),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_CONFLICT" &&
            /Wait until the work in progress/.test((error as Error).message),
        );
        // ...while a same-key retry of the running edit still resumes it.
        assert.deepEqual(await app.command(id, edit), editRun);
        const version = (key = randomUUID()) => ({
          action: "start-version",
          key,
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          change: "Make the dragon blue.",
        });
        const paid = await charges(db);
        await assert.rejects(
          app.command(id, version()),
          /Wait until the work in progress/,
        );
        assert.equal(await charges(db), paid);

        // The page edit finishes; a new version starts and locks this one.
        // (The synthetic manifest above has no revision, so it is cleared.)
        await db.collection("bookletProductions").updateOne(
          { _id: id as never },
          {
            $set: {
              lifecycleState: "completed",
              currentManifestRevisionId: null,
            },
          },
        );
        const next = (await app.command(id, version())) as {
          productionId: string;
        };
        const old = await app.view(id);
        assert.deepEqual(old.locks, {
          pages: "newer-version",
          version: "newer-version",
        });
        assert.equal(old.newVersion, false);
        assert.deepEqual(old.actions.revisions, []);
        assert.equal((await app.conversation(id)).locks.pages, "newer-version");
        await assertLibraryMatches(app);
        const later = { ...scope, requestId: randomUUID() };
        await assert.rejects(
          app.command(id, {
            action: "quote-revision",
            ...later,
            expectedVersion: old.version,
          }),
          /latest finished version can be edited/,
        );
        const before = [await jobs(db), await charges(db)];
        await assert.rejects(
          app.command(id, {
            ...edit,
            ...later,
            expectedVersion: old.version,
          }),
          /latest finished version can be edited/,
        );
        // The paying transaction rechecks the latest version on its own.
        await settle(db, (editRun as { runId: string }).runId, "succeeded");
        const lifecycle = bookletLifecycleV2(db, owner);
        const request = {
          requestId: later.requestId,
          expectedVersion: old.version,
          category: "page" as const,
          subjects: ["page-1"],
          inputHash: fingerprint({ category: "page", subjects: ["page-1"] }),
        };
        const direct = await lifecycle.quoteRevision(id, request);
        await assert.rejects(
          lifecycle.startRevision(id, request, direct.hash, direct.credits),
          /latest finished version can be edited/,
        );
        assert.deepEqual([await jobs(db), await charges(db)], before);
        // A same-key retry of the earlier page edit still resumes its Run.
        assert.deepEqual(await app.command(id, edit), editRun);
        // The new version itself is open to change.
        assert.equal((await app.view(next.productionId)).locks.pages, null);
        // An unpaid (draft) newer version does not lock this one.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: next.productionId as never },
            { $set: { lifecycleState: "draft" } },
          );
        assert.deepEqual((await app.view(id)).locks, {
          pages: null,
          version: null,
        });
      },
    );

    await t.test(
      "#41: a paid new-version start rechecks that no page edit runs",
      // Fails instead of hanging if a request never reaches the gate below.
      { timeout: 30_000 },
      async () => {
        const { db, catalog, app, id } = await finishedBook(80);
        // Holds one start-version request just after its application-level
        // checks (which still see the finished book), so only the paying
        // transaction can notice a page edit that starts meanwhile.
        const bound = (target: object, key: PropertyKey) => {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        };
        function gatedRequest(command: object) {
          let reached!: () => void;
          const atGate = new Promise<void>((resolve) => (reached = resolve));
          let release!: () => void;
          const released = new Promise<void>((resolve) => (release = resolve));
          let armed = true;
          const gated = new Proxy(db, {
            get(target, key) {
              if (key !== "collection") return bound(target, key);
              return (name: string) => {
                const rows = target.collection(name);
                if (name !== "bookletBooks") return rows;
                return new Proxy(rows, {
                  get(books, method) {
                    if (method !== "findOne") return bound(books, method);
                    return async (
                      ...args: Parameters<typeof books.findOne>
                    ) => {
                      const row = await books.findOne(...args);
                      const projection = args[1]?.projection;
                      if (
                        armed &&
                        projection?.title &&
                        projection.currentProductionId
                      ) {
                        armed = false;
                        reached();
                        await released;
                      }
                      return row;
                    };
                  },
                });
              };
            },
          });
          const result = bookletApplication(gated, owner, { types }).command(
            id,
            command,
          );
          return { result, atGate, release };
        }
        async function startPageEdit() {
          const scope = {
            requestId: randomUUID(),
            expectedVersion: (await app.view(id)).version,
            category: "page" as const,
            subjects: ["page-1"],
          };
          const quote = (await app.command(id, {
            action: "quote-revision",
            ...scope,
          })) as { quoteHash: string; credits: number };
          const run = (await app.command(id, {
            action: "start-revision",
            ...scope,
            quoteHash: quote.quoteHash,
            acceptedCredits: quote.credits,
          })) as { runId: string };
          const source = await db
            .collection("bookletProductions")
            .findOne({ _id: id as never });
          assert.equal(source!.lifecycleState, "in-progress");
          return run;
        }
        const money = async () => [
          await charges(db),
          await jobs(db),
          await db.collection("creditLedger").countDocuments(),
          // Balances only: the refused paid start may touch the wallet's
          // revision without moving any credit.
          await db
            .collection("creditWallets")
            .find({}, { projection: { balance: 1, reserved: 1, debt: 1 } })
            .toArray(),
        ];
        const refusedPending = (error: unknown) =>
          (error as { code?: string }).code === "BOOKLET_START_PENDING" &&
          /Wait until the work in progress/.test((error as Error).message);
        const version = {
          action: "start-version",
          key: randomUUID(),
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          change: "Make the dragon blue.",
        };
        const successorId = fingerprint([
          owner.uid,
          "booklet-start-production",
          version.key,
        ]);
        const successor = () =>
          db
            .collection("bookletProductions")
            .findOne({ _id: successorId as never });

        // First attempt: a page edit starts after the checks; the draft is
        // saved but its paid start is refused, so it stays unpaid.
        const first = gatedRequest(version);
        await first.atGate;
        const edit = await startPageEdit();
        let before = await money();
        first.release();
        await assert.rejects(first.result, refusedPending);
        assert.deepEqual(await money(), before);
        assert.equal((await successor())!.lifecycleState, "draft");
        assert.equal((await successor())!.sourceProductionId, id);

        // The page edit finishes. An unpaid successor draft exists, a second
        // page edit starts, and the same-key retry is refused the same way.
        await settle(db, edit.runId, "succeeded");
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: id as never },
            { $set: { lifecycleState: "completed" } },
          );
        const retry = gatedRequest(version);
        await retry.atGate;
        await startPageEdit();
        before = await money();
        retry.release();
        await assert.rejects(retry.result, refusedPending);
        // Nothing is charged and the successor stays an unpaid draft.
        assert.deepEqual(await money(), before);
        assert.equal((await successor())!.lifecycleState, "draft");
      },
    );

    await t.test(
      "owned history pages beyond one page and rejects foreign cursors",
      async () => {
        const { db, catalog, app } = await fixture();
        const { productionId } = await app.start(start(catalog));
        const other = await app.start(start(catalog));
        const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i));
        await db.collection("aiJobs").insertMany(
          Array.from({ length: 21 }, (_, i) => ({
            _id: `job-${String(i).padStart(2, "0")}` as never,
            uid: owner.uid,
            runId: "native-secret",
            status: i === 0 ? "unknown" : "failed",
            createdAt: at(i),
            run: {
              logicalId: `run-${i}`,
              target: { adapter: "booklet", version: "2", id: productionId },
            },
          })),
        );
        const first = await app.history(productionId, { kind: "runs" });
        assert.equal(first.kind, "runs");
        assert.equal(first.items.length, 20);
        assert.ok(first.next);
        assert.equal(JSON.stringify(first).includes("native-secret"), false);
        assert.ok(first.items.some((item) => item.status === "confirming"));
        const second = await app.history(productionId, {
          kind: "runs",
          cursor: first.next,
        });
        assert.equal(second.items.length, 2);
        assert.equal(second.next, null);
        // Cursors are owner/production/query scoped; malformed text is input.
        await assert.rejects(
          app.history(other.productionId, { kind: "runs", cursor: first.next }),
          /cursor belongs to another query/,
        );
        await assert.rejects(
          app.history(productionId, { kind: "runs", cursor: "%%%" }),
          (error: unknown) => (error as { status?: number }).status === 400,
        );
        await assert.rejects(
          app.history(productionId, { kind: "secrets" }),
          (error: unknown) => (error as { status?: number }).status === 400,
        );
        await assert.rejects(
          bookletApplication(db, stranger, { types }).history(productionId, {
            kind: "runs",
          }),
          /not found|not in this booklet/,
        );
        await assert.rejects(
          app.view("../bad id"),
          /not found|not in this booklet/,
        );

        // Artifact revisions: selected and current versus historical.
        await db.collection("bookletProductions").updateOne(
          { _id: productionId as never },
          {
            $set: {
              subjects: [
                {
                  id: "book",
                  kind: "book",
                  label: "Book",
                  pageRole: null,
                  artifacts: [
                    {
                      id: "outline",
                      kind: "outline",
                      currentRevisionId: "rev-21",
                      acceptedRevisionId: "rev-20",
                    },
                  ],
                },
              ],
            },
          },
        );
        await db.collection("bookletRevisions").insertMany(
          Array.from({ length: 21 }, (_, i) => ({
            _id: `rev-${i + 1}` as never,
            ownerId: owner.uid,
            productionId,
            artifactId: "outline",
            documentVersion: 2,
            ordinal: i + 1,
            kind: "outline",
            contentHash: "a".repeat(64),
            createdAt: at(i),
          })),
        );
        const revisions = await app.history(productionId, {
          kind: "revisions",
          artifactId: "outline",
        });
        assert.equal(revisions.items.length, 20);
        assert.ok(revisions.next);
        const rest = await app.history(productionId, {
          kind: "revisions",
          artifactId: "outline",
          cursor: revisions.next,
        });
        assert.deepEqual(
          rest.kind === "revisions" &&
            rest.items.map((item) => [
              item.revisionId,
              item.selected,
              item.current,
            ]),
          [["rev-21", false, true]],
        );
        assert.equal(
          revisions.kind === "revisions" &&
            revisions.items.find((item) => item.revisionId === "rev-20")
              ?.selected,
          true,
        );
        await assert.rejects(
          app.history(productionId, {
            kind: "revisions",
            artifactId: "missing",
          }),
          /not found|not in this booklet/,
        );
        const versions = await app.history(productionId, { kind: "versions" });
        assert.deepEqual(
          versions.items.map((item) => (item as { current: boolean }).current),
          [true],
        );
      },
    );

    await t.test(
      "administrators can set an eligible default package and stale edits conflict",
      async () => {
        const { db, catalog, app } = await fixture();
        const initial = (await bookletAdminView(db, admin)).defaultPackage;
        assert.equal(initial.catalogId, null);
        const command = {
          catalogId: catalog.id,
          expectedVersion: initial.version,
        };
        await assert.rejects(
          updateBookletDefaultPackage(
            db,
            { uid: owner.uid, auth_time: 1 },
            command,
          ),
          /Administrator access is required/,
        );
        const other = await saveCatalogDraft(
          db,
          admin,
          {
            ...terms(1, 20),
            terms: {
              ...terms(1, 20).terms,
              identity: { id: "booklet-draft", revision: 1, schemaVersion: 1 },
            },
          },
          0,
          types,
        );
        await assert.rejects(
          updateBookletDefaultPackage(db, admin, {
            ...command,
            catalogId: other.id,
          }),
          /Choose a published booklet package/,
        );
        const preview = await previewCatalog(db, admin, other.id, types);
        await publishCatalog(db, admin, other.id, 1, preview.hash, types);
        await db
          .collection("bookletWorkflowPolicies")
          .updateOne({}, { $unset: { retryDefaults: "" } });
        await assert.rejects(
          updateBookletDefaultPackage(db, admin, command),
          /matching, usable workflow policy/,
        );
        await db
          .collection("bookletWorkflowPolicies")
          .updateOne({}, { $set: { retryDefaults } });
        const saved = await updateBookletDefaultPackage(db, admin, command);
        assert.deepEqual((await bookletAdminView(db, admin)).defaultPackage, {
          ...saved,
          available: true,
        });
        assert.equal((await app.entry()).package?.catalogId, catalog.id);
        const idea = {
          action: "start-idea",
          key: randomUUID(),
          catalogId: catalog.id,
          revision: catalog.revision,
          quoteHash: catalog.hash,
          acceptedCredits: 20,
          idea: "A lantern who is afraid of the dark",
          language: "en",
        };
        const started = await app.startIdea(idea);
        await assert.rejects(
          updateBookletDefaultPackage(db, admin, {
            ...command,
            catalogId: other.id,
          }),
          /changed after you opened/,
        );
        await updateBookletDefaultPackage(db, admin, {
          catalogId: other.id,
          expectedVersion: saved.version,
        });
        assert.equal((await app.entry()).package?.catalogId, other.id);
        // #126: the default only preselects; any available package starts.
        await app.startIdea({ ...idea, key: randomUUID() });
        assert.deepEqual(await app.startIdea(idea), started);
        assert.equal(await charges(db), 2);
        assert.equal(
          await db.collection("auditEvents").countDocuments({
            event: "booklet-default-package-updated",
          }),
          2,
        );
      },
    );

    await t.test(
      "administration edits only retry defaults for new productions",
      async () => {
        const { db, catalog, app } = await fixture();
        const before = await app.start(start(catalog));
        await db.collection("bookletWorkflowPolicies").updateOne(
          {},
          {
            $set: {
              suite: { managerWorkflowId: "provider-secret-suite" },
              reviewer: {
                id: "reviewer",
                revision: 2,
                publicationId: "11111111-1111-4111-8111-111111111111",
              },
            },
          },
        );
        const adminActor = { uid: admin.uid, auth_time: 1 };
        await assert.rejects(
          bookletAdminView(db, { uid: owner.uid, auth_time: 1 }),
          /Administrator access is required/,
        );
        const view = await bookletAdminView(db, adminActor);
        assert.equal(view.policies.length, 1);
        const [row] = view.policies;
        assert.deepEqual(row.retryDefaults, retryDefaults);
        assert.equal(row.current, true);
        assert.deepEqual(row.reviewer, { id: "reviewer", revision: 2 });
        for (const secret of ["provider-secret-suite", "11111111-1111"])
          assert.equal(JSON.stringify(view).includes(secret), false);
        const next = { paidLlm: 4, paidImage: 1, nonPaid: 5 };
        await assert.rejects(
          updateBookletRetryDefaults(db, adminActor, {
            policyId: row.id,
            expectedVersion: row.retryDefaultsVersion,
            next: { ...next, paidLlm: 11 },
          }),
          (error: unknown) => (error as { status?: number }).status === 400,
        );
        await assert.rejects(
          updateBookletRetryDefaults(
            db,
            { uid: owner.uid, auth_time: 1 },
            {
              policyId: row.id,
              expectedVersion: row.retryDefaultsVersion,
              next,
            },
          ),
          /Administrator access is required/,
        );
        assert.equal(row.retryDefaultsState, "valid");
        await updateBookletRetryDefaults(db, adminActor, {
          policyId: row.id,
          expectedVersion: row.retryDefaultsVersion,
          next,
        });
        // A stale second edit (based on the old values) conflicts.
        await assert.rejects(
          updateBookletRetryDefaults(db, adminActor, {
            policyId: row.id,
            expectedVersion: row.retryDefaultsVersion,
            next: { paidLlm: 0, paidImage: 0, nonPaid: 0 },
          }),
          (error: unknown) => (error as { status?: number }).status === 409,
        );
        const stored = await db
          .collection("bookletWorkflowPolicies")
          .findOne({});
        assert.deepEqual(stored!.retryDefaults, next);
        assert.equal(stored!.suite.managerWorkflowId, "provider-secret-suite");
        assert.deepEqual(stored!.capacity, capacity);
        assert.equal(
          await db
            .collection("auditEvents")
            .countDocuments({ event: "booklet-retry-defaults-updated" }),
          1,
        );
        // Existing productions keep their snapshot; new ones take the new defaults.
        const repo = bookletRepositoryV2(db, owner);
        assert.deepEqual(
          (await repo.getProduction(before.productionId)).retryPolicy,
          retryDefaults,
        );
        const after = await app.start(start(catalog));
        assert.deepEqual(
          (await repo.getProduction(after.productionId)).retryPolicy,
          next,
        );

        // A malformed stored value is shown as invalid and can be repaired.
        await db
          .collection("bookletWorkflowPolicies")
          .updateOne({}, { $set: { retryDefaults: { paidLlm: "two" } } });
        const broken = (await bookletAdminView(db, adminActor)).policies[0];
        assert.equal(broken.retryDefaultsState, "invalid");
        assert.equal(broken.retryDefaults, null);
        await updateBookletRetryDefaults(db, adminActor, {
          policyId: broken.id,
          expectedVersion: broken.retryDefaultsVersion,
          next: retryDefaults,
        });
        assert.equal(
          (await bookletAdminView(db, adminActor)).policies[0]
            .retryDefaultsState,
          "valid",
        );
        // String row identities work as well as ObjectIds.
        await db.collection("bookletWorkflowPolicies").insertOne({
          _id: "binding-string-id" as never,
          profileId: "other",
          profileRevision: 1,
          orchestratorId: "other",
          configurationRevision: 1,
        });
        const stringRow = (
          await bookletAdminView(db, adminActor)
        ).policies.find((p) => p.id === "binding-string-id")!;
        assert.equal(stringRow.retryDefaultsState, "missing");
        await updateBookletRetryDefaults(db, adminActor, {
          policyId: stringRow.id,
          expectedVersion: stringRow.retryDefaultsVersion,
          next: retryDefaults,
        });
        assert.deepEqual(
          (await db
            .collection("bookletWorkflowPolicies")
            .findOne({ _id: "binding-string-id" as never }))!.retryDefaults,
          retryDefaults,
        );
        await assert.rejects(
          updateBookletRetryDefaults(db, adminActor, {
            policyId: "missing-binding",
            expectedVersion: stringRow.retryDefaultsVersion,
            next: retryDefaults,
          }),
          (error: unknown) => (error as { status?: number }).status === 404,
        );
      },
    );

    await t.test(
      "administration sets one or two image checks for new productions; a policy without it runs one",
      async () => {
        const { db, catalog, app } = await fixture();
        const adminActor = { uid: admin.uid, auth_time: 1 };
        const repo = bookletRepositoryV2(db, owner);
        // A policy provisioned before the field: one check is snapshotted.
        const before = await app.start(start(catalog));
        assert.equal(
          (await repo.getProduction(before.productionId)).imageChecks,
          1,
        );
        const [row] = (await bookletAdminView(db, adminActor)).policies;
        assert.deepEqual(
          [row.imageChecks, row.imageChecksState],
          [1, "missing"],
        );
        await assert.rejects(
          updateBookletImageChecks(
            db,
            { uid: owner.uid, auth_time: 1 },
            {
              policyId: row.id,
              expectedVersion: row.imageChecksVersion,
              next: 2,
            },
          ),
          /Administrator access is required/,
        );
        await assert.rejects(
          updateBookletImageChecks(db, adminActor, {
            policyId: row.id,
            expectedVersion: row.imageChecksVersion,
            next: 3,
          }),
          (error: unknown) => (error as { status?: number }).status === 400,
        );
        const saved = await updateBookletImageChecks(db, adminActor, {
          policyId: row.id,
          expectedVersion: row.imageChecksVersion,
          next: 2,
        });
        assert.equal(saved.imageChecks, 2);
        await assert.rejects(
          updateBookletImageChecks(db, adminActor, {
            policyId: row.id,
            expectedVersion: row.imageChecksVersion,
            next: 1,
          }),
          (error: unknown) => (error as { status?: number }).status === 409,
        );
        const event = await db
          .collection("auditEvents")
          .findOne({ event: "booklet-image-checks-updated" });
        assert.deepEqual(
          [event!.previous, event!.next, event!.actorUid],
          ["missing", 2, admin.uid],
        );
        const stored = (await db
          .collection("bookletWorkflowPolicies")
          .findOne({}))!;
        assert.equal(stored.imageChecks, 2);
        assert.ok(stored.retryDefaults && stored.capacity);
        // Existing productions keep theirs; a new one snapshots two checks.
        assert.equal(
          (await repo.getProduction(before.productionId)).imageChecks,
          1,
        );
        const after = await app.start(start(catalog));
        assert.equal(
          (await repo.getProduction(after.productionId)).imageChecks,
          2,
        );
        const view = (await bookletAdminView(db, adminActor)).policies[0];
        assert.deepEqual(
          [view.imageChecks, view.imageChecksState, view.imageChecksVersion],
          [2, "valid", saved.imageChecksVersion],
        );
        // A malformed stored value is shown as invalid and stops new productions, like retry defaults.
        await db
          .collection("bookletWorkflowPolicies")
          .updateOne({}, { $set: { imageChecks: "two" } });
        assert.deepEqual(
          [
            (await bookletAdminView(db, adminActor)).policies[0]
              .imageChecksState,
            (await bookletAdminView(db, adminActor)).policies[0].imageChecks,
          ],
          ["invalid", null],
        );
      },
    );

    await t.test(
      "a committed continuation refused at Run admission resumes by key or Resume, never a new key",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        await settle(db, started.runId, "failed");
        const runs = (enabled: boolean) =>
          db
            .collection("baseSettings")
            .updateOne(
              { _id: "base" as never },
              { $set: { "settings.runs.enabled": enabled } },
            );
        await runs(false);
        const key = randomUUID();
        await assert.rejects(
          app.command(started.productionId, { action: "continue", key }),
          (error: unknown) =>
            (error as { code?: string }).code === "BOOKLET_START_PENDING",
        );
        await runs(true);
        // A different key is refused while the committed flow is unbound.
        await assert.rejects(
          app.command(started.productionId, {
            action: "continue",
            key: randomUUID(),
          }),
        );
        // After a reload the browser has lost the key: the view offers Resume
        // (not Continue or revisions), which needs no key.
        const actions = (await app.view(started.productionId)).actions;
        assert.equal(actions.resume, true);
        assert.equal(actions.continue, false);
        assert.deepEqual(actions.revisions, []);
        const before = await jobs(db);
        const resumed = await app.command(started.productionId, {
          action: "resume",
        });
        assert.deepEqual(resumed, {
          productionId: started.productionId,
          runId: started.runId,
        });
        // Resume and the original key converge on the same single Run.
        assert.deepEqual(
          await app.command(started.productionId, { action: "resume" }),
          resumed,
        );
        assert.deepEqual(
          await app.command(started.productionId, { action: "continue", key }),
          resumed,
        );
        assert.equal(await jobs(db), before + 1);
        assert.equal(await charges(db), 1);
        assert.equal(
          (await app.view(started.productionId)).actions.resume,
          false,
        );
      },
    );

    await t.test(
      "resume delivers a late reply committed with the continuation",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        await settle(db, started.runId, "failed");
        // A Manager that declares the optional late-reply inputs.
        await db.collection("orchestrators").updateOne(
          {},
          {
            $set: {
              "definition.inputs": ["late_reply_for", "late_reply"].map(
                (name) => ({ name, kind: "text", required: false }),
              ),
            },
          },
        );
        // Committed with its late reply, but its Run start was refused.
        const late = { requestId: randomUUID(), text: "Make the fox orange." };
        await bookletLifecycleV2(db, owner).continue(
          started.productionId,
          randomUUID(),
          late,
        );
        const resumed = await app.command(started.productionId, {
          action: "resume",
        });
        const job = await db
          .collection("aiJobs")
          .findOne(
            { "run.logicalId": (resumed as { runId: string }).runId },
            { sort: { createdAt: -1, _id: -1 } },
          );
        assert.deepEqual(job?.inputs, {
          late_reply_for: late.requestId,
          late_reply: late.text,
        });
      },
    );

    await t.test(
      "pendingLateReply is saved only while a late reply is pending",
      async () => {
        // The previous release rejects unknown production fields, so ordinary
        // writes must not add this one or a rollback could not read the book.
        const { db, catalog, app } = await fixture();
        const { productionId, runId } = await app.start(start(catalog));
        const lifecycle = bookletLifecycleV2(db, owner);
        const raw = () =>
          db
            .collection("bookletProductions")
            .findOne({ _id: productionId as never });
        // Created, then saved by the paid start.
        assert.equal("pendingLateReply" in (await raw())!, false);
        await settle(db, runId, "failed");
        await db.collection("orchestrators").updateOne(
          {},
          {
            $set: {
              "definition.inputs": ["late_reply_for", "late_reply"].map(
                (name) => ({ name, kind: "text", required: false }),
              ),
            },
          },
        );
        const late = { requestId: randomUUID(), text: "Make the fox orange." };
        const flowId = await lifecycle.continue(
          productionId,
          randomUUID(),
          late,
        );
        assert.deepEqual((await raw())!.pendingLateReply, { flowId, ...late });
        const resumed = (await app.command(productionId, {
          action: "resume",
        })) as { runId: string };
        // The admitted Run carries the reply, so the book's copy is removed.
        assert.equal("pendingLateReply" in (await raw())!, false);
        const job = await db
          .collection("aiJobs")
          .findOne({ "run.logicalId": resumed.runId, status: "queued" });
        assert.deepEqual(job?.inputs, {
          late_reply_for: late.requestId,
          late_reply: late.text,
        });
        // A repeated resume finds the same Run without that copy.
        assert.deepEqual(
          await app.command(productionId, { action: "resume" }),
          resumed,
        );
        await settle(db, resumed.runId, "failed");
        // Records saved earlier with an empty value stay readable.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: productionId as never },
            { $set: { pendingLateReply: null } },
          );
        assert.equal(
          (await bookletRepositoryV2(db, owner).getProduction(productionId))
            .pendingLateReply,
          null,
        );
        // A Continue answers a pause: the pause and its reason leave the checkpoint,
        // the rest stays (#64, P7 real journey 2). The new Run counts its own loop and
        // refusals: a Run the app paused (a stop, a usage gate) kept them (2026-12-21).
        await db.collection("bookletProductions").updateOne(
          { _id: productionId as never },
          {
            $set: {
              checkpoint: {
                lastAction: "begin_work",
                lastResult: {
                  refused: true,
                  action: "begin_work",
                  note: "Refused begin_work: then.",
                },
                pending: { action: "pause", reason: "Blocked then." },
                idle: 7,
                refusals: [{ action: "begin_work", count: 1 }],
              },
            },
          },
        );
        // The next continuation without a late reply removes it.
        await lifecycle.continue(productionId, randomUUID());
        assert.equal("pendingLateReply" in (await raw())!, false);
        assert.deepEqual((await raw())!.checkpoint, {
          lastAction: "begin_work",
          // A refusal that ended the Run is not shown to the next one (2026-12-21); it
          // stays a refusal, so the newest finished work still stands in for a save.
          lastResult: {
            refused: true,
            action: "begin_work",
            note: "Act on the current context: the creator restarted the book, so the refusal before may no longer hold.",
          },
          pending: null,
          idle: 0,
          refusals: [],
        });
      },
    );

    await t.test(
      "a stop flag stays until a Continue that passes its account check clears it (D23)",
      async () => {
        const { db, catalog, app } = await fixture();
        const { productionId, runId } = await app.start(start(catalog));
        const lifecycle = bookletLifecycleV2(db, owner);
        const raw = () =>
          db
            .collection("bookletProductions")
            .findOne({ _id: productionId as never });
        await settle(db, runId, "failed");
        const access = (status: "active" | "suspended") =>
          db.collection("accountAccess").updateOne(
            { _id: owner.uid as never },
            {
              $set: {
                status,
                role: "member",
                notBefore: 0,
                updatedAt: new Date(),
              },
              $inc: { revision: 1 },
            },
            { upsert: true },
          );
        // A suspension flags the in-progress book in its own transaction.
        const session = db.client.startSession();
        try {
          await session.withTransaction(async () => {
            await access("suspended");
            await bookletsServerExtension.accessRevoked!(
              db,
              owner.uid,
              session,
            );
          });
        } finally {
          await session.endSession();
        }
        assert.equal((await raw())!.stopRequested.reason, "account");
        // A later cancellation does not replace the account as the reason (K1).
        const again = db.client.startSession();
        try {
          await again.withTransaction(() =>
            requestBookletStop(
              db,
              { ownerId: owner.uid, productionId },
              "run",
              again,
            ),
          );
        } finally {
          await again.endSession();
        }
        assert.equal((await raw())!.stopRequested.reason, "account");
        // Continue checks the account first: while suspended it is refused and the
        // flag stays.
        await assert.rejects(lifecycle.continue(productionId, randomUUID()));
        assert.equal((await raw())!.stopRequested.reason, "account");
        // Reactivated, the paying transaction that checks the account clears it.
        await access("active");
        await lifecycle.continue(productionId, randomUUID());
        assert.equal("stopRequested" in (await raw())!, false);
      },
    );

    await t.test(
      "a book closed by its waiting time opens again on the first Continue (staging 2026-12-27)",
      async () => {
        const { db, catalog, app } = await fixture();
        const { productionId, runId } = await app.start(start(catalog));
        const lifecycle = bookletLifecycleV2(db, owner);
        const read = () =>
          bookletRepositoryV2(db, owner).getProduction(productionId);
        await settle(db, runId, "failed");
        const job = await db
          .collection("aiJobs")
          .findOne({ "run.logicalId": runId });
        // The staging Run: a loop open for 18 hours of waiting around 105 seconds of work.
        const records = [
          { id: "loop", scope: "node", elapsedMs: 65_554_000 },
          { id: "execution", scope: "execution", elapsedMs: 105_036 },
        ].map((row) => ({
          ...row,
          _id: `waited-${productionId}-${row.id}` as never,
          uid: owner.uid,
          jobId: String(job!._id),
          cost: null,
        }));
        await db.collection("aiUsage").insertMany(records);
        // The total an earlier release saved, waiting included.
        await db.collection("bookletProductions").updateOne(
          { _id: productionId as never },
          {
            $set: {
              usage: {
                ...(await bookletUsageTotalsV2(db, await read())),
                elapsedMs: 65_554_000,
                readAt: new Date(),
              },
            },
          },
        );
        assert.equal(
          bookletUsageFromCountersV2(await read())!.execution.overLimit,
          true,
        );
        await lifecycle.continue(productionId, randomUUID());
        // Nothing saved: the new Run's first exchange counts from the records.
        assert.equal(bookletUsageFromCountersV2(await read()), null);
        const bounds = await bookletRunBoundsV2(db, await read());
        assert.equal(bounds.reportedElapsedMs, 105_036);
        assert.equal(bounds.overLimit, false);
        await db
          .collection("aiUsage")
          .deleteMany({ _id: { $in: records.map((row) => row._id) } });
      },
    );

    await t.test(
      "resume finds a Run admitted under any key and never duplicates it",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        await settle(db, started.runId, "failed");
        // A continuation flow admitted directly under an unrelated key.
        const flow = await bookletLifecycleV2(db, owner).continue(
          started.productionId,
          randomUUID(),
        );
        const job = await db
          .collection("aiJobs")
          .findOne({ "run.logicalId": started.runId });
        await enqueueBookletRun(db, owner, started.productionId, {
          key: "other-key",
          workflowId: flow,
          orchestratorId: "booklet-v2",
          configurationRevision: 1,
          inputs: {},
          predecessorId: String(job!._id),
        });
        assert.equal(
          (await app.view(started.productionId)).actions.resume,
          false,
        );
        const before = await jobs(db);
        assert.deepEqual(
          await app.command(started.productionId, { action: "resume" }),
          { productionId: started.productionId, runId: started.runId },
        );
        assert.equal(await jobs(db), before);
      },
    );

    await t.test(
      "explicit consent, changed catalog and brief bounds",
      async () => {
        const { db, catalog, app } = await fixture();
        await assert.rejects(
          app.start(start(catalog, randomUUID(), { acceptedCredits: 19 })),
          /price changed/,
        );
        await assert.rejects(
          app.start(
            start(catalog, randomUUID(), {
              brief: { ...brief, characters: ["a", "b", "c"] },
            }),
          ),
          /exceeds the selected package/,
        );
        const next = await publish(db, 2, 25);
        await assert.rejects(app.start(start(catalog)), /package changed/);
        // Refusals before consent leave no empty owned booklet behind.
        assert.equal(await db.collection("bookletBooks").countDocuments(), 0);
        const fresh = await app.quote({
          action: "quote",
          catalogId: catalog.id,
        });
        assert.equal(fresh.revision, 2);
        assert.equal(fresh.quoteHash, next.hash);
        assert.ok(
          await app.start(start(next, randomUUID(), { acceptedCredits: 25 })),
        );
        assert.equal(
          await db.collection("consumptionOrders").countDocuments(),
          1,
        );
      },
    );

    await t.test(
      "resumes after each committed effect without a second charge",
      async () => {
        // Simulated interruption after the book and queued order were committed.
        async function queueOnly(
          db: Db,
          catalog: { id: string; revision: number; hash: string },
          command: ReturnType<typeof start>,
        ) {
          const base = (
            await import("../../src/lib/server/booklets/repository")
          ).bookletRepository(db, owner);
          await base.createBook({
            id: fingerprint([owner.uid, "booklet-start-book", command.key]),
            title: command.title,
            key: command.key,
          });
          await queueConsumption(
            db,
            owner,
            {
              key: command.key,
              targetId: fingerprint([
                owner.uid,
                "booklet-start-production",
                command.key,
              ]),
              catalogId: catalog.id,
              revision: catalog.revision,
              quoteHash: catalog.hash,
              inputHash: fingerprint({
                title: command.title,
                brief,
                acceptedCredits: command.acceptedCredits,
              }),
            },
            types,
            async () => {},
          );
        }
        const runsSetting = (db: Db) => (enabled: boolean) =>
          db
            .collection("baseSettings")
            .updateOne(
              { _id: "base" as never },
              { $set: { "settings.runs.enabled": enabled } },
            );
        // After the queued order only: a republish cannot change frozen terms.
        {
          const { db, catalog, app } = await fixture();
          const command = start(catalog);
          await queueOnly(db, catalog, command);
          await publish(db, 2, 99);
          const result = await app.start(command);
          assert.equal(
            result.productionId,
            fingerprint([owner.uid, "booklet-start-production", command.key]),
          );
          assert.equal(await charges(db), 1);
        }
        // First attempts refuse before anything exists (credits or Runs).
        {
          const { db, catalog, app } = await fixture(0);
          const command = start(catalog);
          await assert.rejects(app.start(command), /not enough available/);
          await grantCredits(db, owner.uid, "late", {
            amount: 50,
            source: "purchase",
            reference: "late",
          });
          await runsSetting(db)(false);
          await assert.rejects(
            app.start(command),
            (error: unknown) =>
              (error as { code?: string }).code === "BOOKLET_UNAVAILABLE" &&
              /Runs are disabled/.test((error as Error).message),
          );
          assert.equal(await db.collection("bookletBooks").countDocuments(), 0);
          assert.equal(await charges(db), 0);
          await runsSetting(db)(true);
          assert.ok(await app.start(command));
          assert.equal(await charges(db), 1);
        }
        // Once the draft exists, refusals keep the request (never editable);
        // the unpaid draft is hidden; after the paid start, Resume needs no key.
        {
          const { db, catalog, app } = await fixture();
          const command = start(catalog);
          const runs = runsSetting(db);
          await queueOnly(db, catalog, command);
          await runs(false);
          await assert.rejects(
            app.start(command),
            (error: unknown) =>
              (error as { code?: string }).code === "BOOKLET_START_PENDING" &&
              /Runs are disabled/.test((error as Error).message),
          );
          assert.equal(
            await db.collection("bookletProductions").countDocuments(),
            1,
          );
          assert.equal(await charges(db), 0);
          assert.deepEqual((await app.picker()).rows, []);
          await runs(true);
          const productionId = fingerprint([
            owner.uid,
            "booklet-start-production",
            command.key,
          ]);
          await bookletLifecycleV2(db, owner).start(productionId);
          assert.equal(await charges(db), 1);
          assert.equal(await jobs(db), 0);
          await runs(false);
          await assert.rejects(
            app.start(command),
            (error: unknown) =>
              (error as { code?: string }).code === "BOOKLET_START_PENDING",
          );
          await runs(true);
          assert.equal((await app.view(productionId)).actions.resume, true);
          const result = await app.command(productionId, { action: "resume" });
          assert.deepEqual(await app.start(command), result);
          assert.deepEqual(
            await app.command(productionId, { action: "resume" }),
            result,
          );
          assert.equal(await charges(db), 1);
          assert.equal(await jobs(db), 1);
          // An orchestrator upgrade after admission does not break exact replay.
          await db
            .collection("orchestrators")
            .updateOne(
              { _id: "booklet-v2" as never },
              { $set: { revision: 2 } },
            );
          assert.deepEqual(await app.start(command), result);
        }
        // Balance race after the draft exists: the paid start's refusal keeps
        // the request; topping up starts it once; nothing is orphaned.
        {
          const { db, catalog, app } = await fixture(20);
          const first = start(catalog);
          await queueOnly(db, catalog, first);
          await app.start(start(catalog)); // spends the whole balance
          await assert.rejects(
            app.start(first),
            (error: unknown) =>
              (error as { code?: string }).code === "BOOKLET_START_PENDING" &&
              /not enough/i.test((error as Error).message),
          );
          assert.equal(await charges(db), 1);
          assert.equal((await app.picker()).rows.length, 1);
          await grantCredits(db, owner.uid, "top-up", {
            amount: 20,
            source: "purchase",
            reference: "top-up",
          });
          assert.ok(await app.start(first));
          assert.equal(await charges(db), 2);
          assert.equal((await app.picker()).rows.length, 2);
        }
      },
    );
    await t.test(
      "rejects absent, duplicate and mismatched policy bindings",
      async () => {
        const cases: [string, (db: Db) => Promise<void>][] = [
          [
            "orchestrator requires browser inputs",
            (db) =>
              db
                .collection("orchestrators")
                .updateOne(
                  {},
                  {
                    $set: {
                      "definition.inputs": [
                        { name: "topic", kind: "text", required: true },
                      ],
                    },
                  },
                )
                .then(() => {}),
          ],
          [
            "absent",
            (db) =>
              db
                .collection("bookletWorkflowPolicies")
                .deleteMany({})
                .then(() => {}),
          ],
          [
            "duplicate",
            async (db) => {
              await orchestrator(db, "booklet-v2-b");
              await policy(db, "booklet-v2-b");
            },
          ],
          [
            "capacity mismatch",
            (db) =>
              db
                .collection("bookletWorkflowPolicies")
                .updateOne({}, { $set: { "capacity.revision": 2 } })
                .then(() => {}),
          ],
          [
            "missing retry defaults",
            (db) =>
              db
                .collection("bookletWorkflowPolicies")
                .updateOne({}, { $unset: { retryDefaults: "" } })
                .then(() => {}),
          ],
          [
            "stale configuration",
            (db) =>
              db
                .collection("orchestrators")
                .updateOne({}, { $set: { revision: 2 } })
                .then(() => {}),
          ],
          [
            "oversized package",
            (db) =>
              db
                .collection("bookletWorkflowPolicies")
                .updateOne({}, { $set: { "capacity.maxStoryPages": 2 } })
                .then(() => {}),
          ],
        ];
        for (const [name, change] of cases) {
          const { db, catalog, app } = await fixture();
          await change(db);
          assert.equal((await app.packages()).rows[0].available, false, name);
          await assert.rejects(
            app.quote({ action: "quote", catalogId: catalog.id }),
            /unavailable/,
            name,
          );
          await assert.rejects(
            app.start(start(catalog)),
            /unavailable|exceeds/,
            name,
          );
          assert.equal(
            await db.collection("consumptionOrders").countDocuments(),
            0,
            name,
          );
          assert.equal(await charges(db), 0, name);
        }
      },
    );

    await t.test(
      "owned continuation, retry and revision commands",
      async () => {
        const { db, catalog, app } = await fixture();
        const started = await app.start(start(catalog));
        const id = started.productionId;
        const foreign = bookletApplication(db, stranger, { types });
        await assert.rejects(
          foreign.command(id, { action: "continue", key: randomUUID() }),
          /not found|not in this booklet/,
        );
        await assert.rejects(
          foreign.command(id, {
            action: "quote-revision",
            requestId: randomUUID(),
            expectedVersion: 1,
            category: "story",
            subjects: [],
          }),
          /not found|not in this booklet/,
        );
        const busy = randomUUID();
        await assert.rejects(
          app.command(id, { action: "continue", key: busy }),
          /still running/,
        );
        assert.equal(await jobs(db), 1);

        // Failed with verified termination: predecessor chaining keeps the logical Run.
        await settle(db, started.runId, "failed");
        const key = randomUUID();
        const chained = await app.command(id, { action: "continue", key });
        assert.deepEqual(chained, { productionId: id, runId: started.runId });
        assert.deepEqual(
          await app.command(id, { action: "continue", key }),
          chained,
        );
        assert.equal(await jobs(db), 2);
        assert.equal(await charges(db), 1);

        // Verified success: a fresh logical Run against the same production.
        await settle(db, started.runId, "succeeded");
        const fresh = (await app.command(id, {
          action: "continue",
          key: randomUUID(),
        })) as { runId: string };
        assert.notEqual(fresh.runId, started.runId);
        assert.equal(await charges(db), 1);

        // Retry needs a confirmed retriable failure after automatic allowance.
        await assert.rejects(
          app.command(id, {
            action: "retry",
            key: randomUUID(),
            callId: "missing",
          }),
          /not found|not in this booklet/,
        );

        // Revision: quote binds scope; consent must match; exact replay.
        await settle(db, fresh.runId, "succeeded");
        const version = (await bookletRepositoryV2(db, owner).getProduction(id))
          .version;
        const scope = {
          requestId: randomUUID(),
          expectedVersion: version,
          category: "story" as const,
          subjects: [],
        };
        const quote = (await app.command(id, {
          action: "quote-revision",
          ...scope,
        })) as { quoteHash: string; credits: number };
        assert.equal(quote.credits, 0);
        await assert.rejects(
          app.command(id, {
            action: "start-revision",
            ...scope,
            quoteHash: quote.quoteHash,
            acceptedCredits: 1,
          }),
          /Refresh the revision quote/,
        );
        const revision = await app.command(id, {
          action: "start-revision",
          ...scope,
          quoteHash: quote.quoteHash,
          acceptedCredits: 0,
        });
        assert.deepEqual(
          await app.command(id, {
            action: "start-revision",
            ...scope,
            quoteHash: quote.quoteHash,
            acceptedCredits: 0,
          }),
          revision,
        );
        await assert.rejects(
          app.command(id, { action: "continue", key: "not-a-uuid" }),
        );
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
