import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoClient, type Db, type Document } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import {
  bookletResetCollections,
  resetBooklets,
  verifyBookletsReset,
} from "../../src/lib/server/booklets/reset";
import { runMigrations } from "../../src/lib/server/migrations";
import {
  migrationManifest,
  migrationStatus,
} from "../../src/lib/server/migration-report";
import type {
  ObjectReference,
  PrivateObjectStore,
} from "../../src/lib/server/runs/object-store";
import example from "../../docs/features/booklet-generation/model-document-example.json";

// #64 P2: the reset migrations on a copy of the model's fixture data. 0008 was
// applied on staging on 2026-12-17; 0010 repeats it for booklets made since.
const migrations = bookletsServerExtension.migrations!;
const resetIds = ["booklets:0008-reset", "booklets:0010-reset"];
const service = example.serviceRecordExamples as Record<string, Document>;
const v2 = example.v2StorageExamples as unknown as Record<string, Document>;

// Every booklet collection with one or more fixture rows from the model example.
const fixture: Record<string, Document[]> = {
  ...(example.collections as Record<string, Document[]>),
  bookletMcpTransfers: [service.bookletMcpTransfers],
  bookletMcpTransferParts: [service.bookletMcpTransferParts],
  bookletMcpTransferBudgets: [service.bookletMcpTransferBudgets],
  bookletReviewRequests: [service.bookletReviewRequests],
  bookletGenerations: [service.bookletGenerations],
  bookletServiceWrites: [service.bookletServiceWrites],
  bookletReuseAcceptances: [service.bookletReuseAcceptances],
  bookletQualityReviews: [service.bookletQualityReviews],
  bookletAssets: [service.bookletAssets],
  bookletWork: [v2.work],
  bookletAssessments: [v2.assessment],
  bookletCallOrigins: [v2.callOrigin],
  responsivenessRounds: [v2.responsivenessRound],
  bookletAcceptances: [v2.acceptance],
  bookletSignals: [v2.bookletSignal],
};
fixture.bookletProductions.push(v2.production);
fixture.bookletRevisions.push(v2.revision);
// The human request receipt lives with the repository writes.
fixture.bookletRepositoryWrites.push(v2.humanRequestReceipt);
// Rows kept as history or configuration.
const kept: Record<string, Document[]> = {
  creditLedger: [{ _id: "ledger-1", kind: "commit" }],
  creditReservations: [
    { _id: "res-settled", status: "committed", managedJobId: "job-done" },
  ],
  consumptionOrders: [{ _id: "order-1" }],
  consumptionCharges: [{ _id: "charge-1" }],
  consumptionAllocations: [{ _id: "alloc-1" }],
  auditEvents: [{ _id: "audit-1" }],
  runtimeLogs: [{ _id: "log-1", productionId: "production_001" }],
  bookletSettings: [{ _id: "default-package" }],
  bookletWorkflowPolicies: [{ _id: "policy-1" }],
  // Not a booklet Run: untouched.
  aiJobs: [
    {
      _id: "other-job",
      status: "succeeded",
      run: { target: { adapter: "notes", id: "n1" } },
    },
  ],
  runEvents: [{ _id: "other-event", jobId: "other-job" }],
};
const bookletJob = (status: string, extra: Document = {}) => ({
  _id: "job-done",
  uid: "owner_demo",
  status,
  run: { target: { adapter: "booklet", id: "production_001", version: "2" } },
  reservationId: "res-settled",
  ...extra,
});

async function seed(db: Db, job: Document = bookletJob("succeeded")) {
  for (const [name, rows] of Object.entries({ ...fixture, ...kept }))
    await db.collection(name).insertMany(structuredClone(rows) as never[]);
  await db.collection("aiJobs").insertOne(job as never);
  await db
    .collection("runEvents")
    .insertOne({ _id: "e1", jobId: job._id } as never);
  await db
    .collection("runDecisions")
    .insertOne({ _id: "d1", jobId: job._id } as never);
  await db
    .collection("aiUsage")
    .insertOne({ _id: "u1", jobId: job._id } as never);
}
const count = (db: Db, name: string) => db.collection(name).countDocuments();
async function assertKept(db: Db) {
  for (const [name, rows] of Object.entries(kept))
    assert.equal(await count(db, name), rows.length, name);
  assert.equal(await count(db, "runEvents"), 1);
}
const fakeStore = (id = "store-1") => {
  const removed: ObjectReference[] = [];
  const store = {
    id,
    async remove(reference: ObjectReference) {
      removed.push(reference);
    },
  } as unknown as PrivateObjectStore;
  return { store, removed };
};

for (const id of resetIds)
  test(id, async (t) => {
    const reset = migrations.find((m) => m.id === id)!;
    const previous = migrations.filter((m) => m.id !== reset.id);
    assert.equal(reset.releasePhase, "before-release");
    assert.ok(reset.verify, "approved batches need a verifier");
    for (const name of Object.keys(fixture))
      assert.ok(
        (bookletResetCollections as readonly string[]).includes(name),
        `${name} is deleted`,
      );

    const repl = await MongoMemoryReplSet.create({
      binary: { downloadDir: ".cache/mongodb-binaries" },
      replSet: { count: 1 },
    });
    const client = new MongoClient(repl.getUri());
    const fresh = async (name: string) => {
      const db = client.db(name);
      await db.dropDatabase();
      return db;
    };
    try {
      await t.test(
        "changes nothing on a database without booklets",
        async () => {
          const db = await fresh("reset_empty");
          const report = await runMigrations(db, migrations, () => true);
          assert.ok(report.applied.includes(reset.id));
          for (const name of bookletResetCollections)
            assert.equal(await count(db, name), 0);
          await verifyBookletsReset(db);
          await resetBooklets(db); // again, still fine
        },
      );

      await t.test(
        "deletes booklets, files and Runs; keeps ledger and audit; second run is safe",
        async () => {
          const db = await fresh("reset_full");
          await seed(db);
          await db.collection("bookletAssets").updateOne(
            { _id: service.bookletAssets._id as never },
            {
              $set: {
                storage: {
                  kind: "object",
                  object: { storeId: "store-1", key: "run-assets/file-1" },
                },
              },
            },
          );
          // A persona responder's child Run has no target: it goes with its booklet Run.
          await db.collection("aiJobs").insertOne({
            _id: "job-responder",
            status: "succeeded",
            responder: { parentId: "job-done" },
          } as never);
          await db
            .collection("aiUsage")
            .insertOne({ _id: "u2", jobId: "job-responder" } as never);
          const { store, removed } = fakeStore();
          await resetBooklets(db, { store });
          assert.deepEqual(removed, [
            { storeId: "store-1", key: "run-assets/file-1" },
          ]);
          for (const name of bookletResetCollections)
            assert.equal(await count(db, name), 0, name);
          assert.equal(
            await db
              .collection("aiJobs")
              .countDocuments({ "run.target.adapter": "booklet" }),
            0,
          );
          for (const name of ["runEvents", "runDecisions", "aiUsage"])
            assert.equal(await count(db, name), name === "runEvents" ? 1 : 0);
          assert.equal(await count(db, "aiJobs"), 1);
          await assertKept(db);
          await verifyBookletsReset(db);
          // A second run (no store needed: no files remain) deletes nothing more.
          await resetBooklets(db);
          await assertKept(db);
        },
      );

      await t.test("refuses while a booklet Run is active", async () => {
        for (const status of ["queued", "running", "paused", "needs-review"]) {
          const db = await fresh("reset_active");
          await seed(db, bookletJob(status));
          await assert.rejects(resetBooklets(db), /Run is still active/);
          assert.equal(await count(db, "bookletProductions"), 2);
        }
        // A responder child still running holds the reset too.
        const db = await fresh("reset_active_child");
        await seed(db);
        await db.collection("aiJobs").insertOne({
          _id: "job-responder",
          status: "running",
          responder: { parentId: "job-done" },
        } as never);
        await assert.rejects(resetBooklets(db), /Run is still active/);
      });

      await t.test("refuses while a credit hold is open", async () => {
        const db = await fresh("reset_hold");
        await seed(db);
        await db
          .collection("creditReservations")
          .updateOne(
            { _id: "res-settled" as never },
            { $set: { status: "active" } },
          );
        await assert.rejects(resetBooklets(db), /credit hold/);
        assert.equal(await count(db, "bookletProductions"), 2);
        // Once the existing settlement releases it, the reset goes ahead.
        await db
          .collection("creditReservations")
          .updateOne(
            { _id: "res-settled" as never },
            { $set: { status: "released" } },
          );
        await resetBooklets(db);
        assert.equal(await count(db, "bookletProductions"), 0);
      });

      await t.test(
        "refuses, deleting nothing, when files sit in another store",
        async () => {
          const db = await fresh("reset_store");
          await seed(db);
          await db.collection("bookletAssets").updateMany(
            {},
            {
              $set: {
                storage: {
                  kind: "object",
                  object: { storeId: "other", key: "run-assets/x" },
                },
              },
            },
          );
          const { store, removed } = fakeStore();
          await assert.rejects(resetBooklets(db, { store }), /not configured/);
          await assert.rejects(
            resetBooklets(db, { store: null }),
            /not configured/,
          );
          assert.deepEqual(removed, []);
          assert.equal(await count(db, "bookletProductions"), 2);
        },
      );

      await t.test(
        "an invalid storage configuration is a refusal",
        async () => {
          const db = await fresh("reset_badconfig");
          await seed(db);
          await db.collection("bookletAssets").updateMany(
            {},
            {
              $set: {
                storage: {
                  kind: "object",
                  object: { storeId: "store-1", key: "run-assets/x" },
                },
              },
            },
          );
          const before = process.env.ASSET_STORE;
          process.env.ASSET_STORE = "bogus";
          try {
            await assert.rejects(resetBooklets(db), /not configured/);
          } finally {
            if (before === undefined) delete process.env.ASSET_STORE;
            else process.env.ASSET_STORE = before;
          }
          assert.equal(await count(db, "bookletProductions"), 2);
        },
      );

      await t.test(
        "a reverted app tolerates the recorded migration; release status flags it for the owner",
        async () => {
          const db = await fresh("reset_revert");
          await runMigrations(db, migrations, () => true);
          assert.ok(
            await db
              .collection("migrations")
              .findOne({ _id: reset.id as never }),
          );
          // The previous release does not know this migration: it runs without error, applies
          // nothing and does not touch the record. Startup never reads the ledger.
          const report = await runMigrations(db, previous, () => true);
          assert.deepEqual(report, { applied: [], skipped: [], changed: [] });
          assert.ok(
            await db
              .collection("migrations")
              .findOne({ _id: reset.id as never }),
          );
          // Read-only status reports the id as unknown history (owner review).
          const status = await migrationStatus(
            db,
            migrationManifest("unitale", previous, ["core", "booklets"]),
          );
          assert.deepEqual(status.unknown, [reset.id]);
          assert.equal(status.activationDecision, "owner-action-required");
        },
      );
    } finally {
      await client.close();
      await repl.stop();
    }
  });
