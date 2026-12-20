import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient, type Document } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { checksum } from "../../src/lib/server/migrations";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { resetBooklets } from "../../src/lib/server/booklets/reset";
import {
  createStorageCleanupIndexes,
  resetStorageMaintenance,
  storageMaintenance,
  sweepStagedOriginals,
  transferRetentionSeconds,
} from "../../src/lib/server/booklets/storage-cleanup";
import { scheduleAssetDeletion } from "../../src/lib/server/runs/assets";
import { processOneAssetDeletion } from "../../src/lib/server/runs/cleanup";
import { ensureAssetVariants } from "../../src/lib/server/runs/media";
import {
  executeCleanup,
  previewCleanup,
} from "../../src/lib/server/store/cleanup";
import { readdir } from "node:fs/promises";
import sharp from "sharp";
import {
  fsObjectStore,
  type ObjectReference,
  type PrivateObjectStore,
} from "../../src/lib/server/runs/object-store";

// #64 K4: every deletion path removes its objects (variants included), unfinished
// booklet originals are swept, and transfer rows expire.
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const day = 86_400_000;

test("booklet storage cleanup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "k4-objects-"));
  const store = fsObjectStore({ mode: "fs", root });
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri());
  const old = { ...process.env };
  process.env.APP_ENV = "local";
  process.env.ASSET_STORE = "fs";
  process.env.ASSET_FS_ROOT = root;
  let serial = 0;
  const fresh = async () => {
    const db = client.db(`k4_${++serial}`);
    await db.dropDatabase();
    return db;
  };
  // A stored object with its reference.
  async function put(text: string): Promise<ObjectReference> {
    const bytes = Buffer.from(`${text}-${randomUUID()}`);
    const key = store.key(randomUUID());
    return store.put(key, bytes, "image/png", sha(bytes));
  }
  const exists = async (reference: ObjectReference) =>
    !!(await store
      .head(reference)
      .catch(() => ({ bytes: 0, digest: "unreadable" })));
  const variantsOf = (thumb: ObjectReference, preview: ObjectReference) => ({
    thumb: {
      mime: "image/webp",
      bytes: 1,
      digest: "a".repeat(64),
      width: 1,
      height: 1,
      object: thumb,
    },
    preview: {
      mime: "image/webp",
      bytes: 1,
      digest: "b".repeat(64),
      width: 1,
      height: 1,
      object: preview,
    },
  });
  try {
    await t.test("a variant leaves with its asset", async () => {
      const db = await fresh();
      const original = await put("original");
      const thumb = await put("thumb");
      const preview = await put("preview");
      const info = (await store.head(original))!;
      const asset = {
        _id: "asset-1",
        uid: "u1",
        jobId: "job-1",
        state: "ready",
        references: [],
        fence: 0,
        bytes: info.bytes,
        digest: info.digest,
        object: original,
        variants: variantsOf(thumb, preview),
      };
      await db.collection("productAssets").insertOne(asset as never);
      const session = client.startSession();
      try {
        await session.withTransaction(() =>
          scheduleAssetDeletion(db, asset as never, session),
        );
      } finally {
        await session.endSession();
      }
      assert.deepEqual(
        (
          await db
            .collection<Document>("runAssetStages")
            .findOne({ _id: "asset-1" as never })
        )?.variantObjects,
        [thumb, preview],
      );
      assert.equal(await processOneAssetDeletion(db), true);
      for (const reference of [original, thumb, preview])
        assert.equal(await exists(reference), false);
      assert.equal(
        (
          await db
            .collection<Document>("runAssetStages")
            .findOne({ _id: "asset-1" as never })
        )?.state,
        "deleted",
      );
      assert.equal(await processOneAssetDeletion(db), false);
    });

    await t.test(
      "a variant of another store keeps the whole deletion for a retry",
      async () => {
        const db = await fresh();
        const original = await put("original");
        const info = (await store.head(original))!;
        await db.collection("runAssetStages").insertOne({
          _id: "stage-1",
          uid: "u1",
          state: "deleting",
          ...original,
          digest: info.digest,
          bytes: info.bytes,
          variantObjects: [{ storeId: "other", key: "run-assets/x" }],
          nextDeleteAt: new Date(0),
        } as never);
        assert.equal(await processOneAssetDeletion(db), true);
        assert.equal(await exists(original), true);
        const stage = await db
          .collection<Document>("runAssetStages")
          .findOne({ _id: "stage-1" as never });
        assert.equal(stage?.deleteFailed, true);
        assert.equal(stage?.state, "deleting");
      },
    );

    await t.test(
      "the sweeper removes old unfinished originals and nothing else",
      async () => {
        const db = await fresh();
        const now = new Date("2026-12-20T12:00:00Z");
        const row = async (
          id: string,
          state: string,
          age: number,
          storage?: Document,
        ) => {
          const object = await put(id);
          await db.collection("bookletAssets").insertOne({
            _id: id,
            state,
            fence: 0,
            createdAt: new Date(now.getTime() - age),
            storage: storage ?? { kind: "object", object },
          } as never);
          return object;
        };
        const stale = await row("stale", "staging", 2 * day);
        const recent = await row("recent", "staging", day / 2);
        const ready = await row("ready", "ready", 30 * day);
        const foreign = await row("foreign", "staging", 2 * day, {
          kind: "object",
          object: { storeId: "other", key: "run-assets/x" },
        });
        await row("mongo", "staging", 2 * day, { kind: "mongo" });
        assert.equal(await sweepStagedOriginals(db, now, { store }), 1);
        assert.equal(await exists(stale), false);
        for (const kept of [recent, ready, foreign])
          assert.equal(await exists(kept), true);
        assert.deepEqual(
          (
            await db
              .collection("bookletAssets")
              .find({}, { projection: { _id: 1 } })
              .toArray()
          )
            .map((r) => r._id)
            .sort(),
          ["foreign", "mongo", "ready", "recent"],
        );
        // Nothing left to do on a second pass.
        assert.equal(await sweepStagedOriginals(db, now, { store }), 0);
      },
    );

    await t.test(
      "the sweeper is bounded, retry-safe and records a count only",
      async () => {
        const db = await fresh();
        const now = new Date("2026-12-20T12:00:00Z");
        const objects: ObjectReference[] = [];
        for (let n = 0; n < 5; n++) {
          const object = await put(`s${n}`);
          objects.push(object);
          await db.collection("bookletAssets").insertOne({
            _id: `s${n}`,
            state: "staging",
            fence: 0,
            createdAt: new Date(now.getTime() - (10 - n) * day),
            storage: { kind: "object", object },
          } as never);
        }
        // A failing store leaves every row for the next sweep.
        const failing = {
          ...store,
          id: store.id,
          remove: async () => {
            throw new Error("down");
          },
        } as PrivateObjectStore;
        assert.equal(
          await sweepStagedOriginals(db, now, { store: failing }),
          0,
        );
        assert.equal(await db.collection("bookletAssets").countDocuments(), 5);
        // Each was claimed (fence moved) before its removal failed.
        assert.equal(
          await db.collection("bookletAssets").countDocuments({ fence: 1 }),
          5,
        );
        assert.equal(
          await sweepStagedOriginals(db, now, { store, limit: 2 }),
          2,
        );
        assert.equal(await db.collection("bookletAssets").countDocuments(), 3);
        // The worker entry point: throttled, and the record holds a count, no key.
        resetStorageMaintenance();
        assert.equal(await storageMaintenance(db, now), true);
        assert.equal(await storageMaintenance(db, now), false);
        assert.equal(await db.collection("bookletAssets").countDocuments(), 0);
        for (const object of objects) assert.equal(await exists(object), false);
        const records = await db
          .collection<Document>("runtimeLogs")
          .find({ event: "booklet-storage-swept" })
          .toArray();
        assert.equal(records.length, 1);
        assert.equal(records[0].step.count, 3);
        assert.ok(
          !JSON.stringify(records[0]).includes("run-assets"),
          "no object key in the record",
        );
      },
    );

    await t.test(
      "the reset removes the Run images of the booklet Runs it deletes",
      async () => {
        const db = await fresh();
        const jobs = db.collection("aiJobs");
        await jobs.insertMany([
          {
            _id: "job-book",
            uid: "u1",
            status: "succeeded",
            run: { target: { adapter: "booklet", id: "p1", version: "2" } },
          },
          {
            _id: "job-other",
            uid: "u1",
            status: "succeeded",
            run: { target: { adapter: "notes", id: "n1" } },
          },
        ] as never[]);
        // The booklet Run's image, its product copy (same objects), a stage with no
        // image row yet, and another Run's image that must stay.
        const original = await put("o");
        const thumb = await put("t");
        const preview = await put("p");
        const pending = await put("pending");
        const unrelated = await put("unrelated");
        const unrelatedThumb = await put("unrelated-thumb");
        const image = (id: string, jobId: string, object: ObjectReference) => ({
          _id: id,
          uid: "u1",
          jobId,
          object,
          bytes: 1,
          digest: "c".repeat(64),
          status: "ready",
        });
        await db.collection("runAssets").insertMany([
          {
            ...image("a1", "job-book", original),
            variants: variantsOf(thumb, preview),
          },
          {
            ...image("a2", "job-other", unrelated),
            variants: variantsOf(unrelatedThumb, unrelatedThumb),
          },
        ] as never[]);
        await db.collection("productAssets").insertOne({
          ...image("a1", "job-book", original),
          variants: variantsOf(thumb, preview),
          state: "ready",
          references: ["artifact:1"],
        } as never);
        await db.collection("runAssetStages").insertMany([
          { _id: "a1", jobId: "job-book", state: "published", ...original },
          { _id: "p1", jobId: "job-book", state: "uploading", ...pending },
          { _id: "a2", jobId: "job-other", state: "published", ...unrelated },
        ] as never[]);

        // A failure partway keeps every row, so the retry knows what is left.
        const removedBefore: string[] = [];
        const failing = {
          id: store.id,
          async remove(reference: ObjectReference) {
            if (removedBefore.length === 2) throw new Error("down");
            removedBefore.push(reference.key);
            await store.remove(reference);
          },
        } as unknown as PrivateObjectStore;
        await assert.rejects(resetBooklets(db, { store: failing }), /down/);
        assert.equal(await db.collection("runAssets").countDocuments(), 2);
        assert.equal(await db.collection("runAssetStages").countDocuments(), 3);
        assert.equal(await jobs.countDocuments(), 2);

        await resetBooklets(db, { store });
        for (const reference of [original, thumb, preview, pending])
          assert.equal(await exists(reference), false);
        for (const reference of [unrelated, unrelatedThumb])
          assert.equal(await exists(reference), true);
        assert.deepEqual(
          (await db.collection("runAssets").find().toArray()).map((r) => r._id),
          ["a2"],
        );
        assert.equal(await db.collection("productAssets").countDocuments(), 0);
        assert.deepEqual(
          (await db.collection("runAssetStages").find().toArray()).map(
            (r) => r._id,
          ),
          ["a2"],
        );
        assert.deepEqual(
          (await jobs.find().toArray()).map((r) => r._id),
          ["job-other"],
        );
        // Safe to repeat, and with other storage it still refuses before deleting.
        await resetBooklets(db, { store });
      },
    );

    await t.test(
      "the reset removes the width variants of booklet pictures, and refuses their other store",
      async () => {
        const db = await fresh();
        const original = await put("booklet-original");
        const w160 = await put("w160");
        const w480 = await put("w480");
        const variant = (object: ObjectReference) => ({
          mime: "image/webp",
          bytes: 1,
          digest: "a".repeat(64),
          width: 1,
          height: 1,
          object,
        });
        await db.collection("bookletAssets").insertOne({
          _id: "asset-v",
          storage: { kind: "object", object: original },
          variants: { w160: variant(w160), w480: variant(w480), w1080: null },
        } as never);
        await db.collection("bookletAssets").insertOne({
          _id: "asset-w",
          storage: { kind: "object", object: original },
          variants: { w160: variant({ storeId: "elsewhere", key: w160.key }) },
        } as never);
        await assert.rejects(
          resetBooklets(db, { store }),
          /not configured here/,
        );
        for (const reference of [original, w160, w480])
          assert.equal(await exists(reference), true);
        await db
          .collection("bookletAssets")
          .deleteOne({ _id: "asset-w" as never });
        await resetBooklets(db, { store });
        for (const reference of [original, w160, w480])
          assert.equal(await exists(reference), false);
        assert.equal(await db.collection("bookletAssets").countDocuments(), 0);
      },
    );

    await t.test(
      "the reset refuses Run image files in a store not configured here",
      async () => {
        const db = await fresh();
        await db.collection("aiJobs").insertOne({
          _id: "job-book",
          uid: "u1",
          status: "succeeded",
          run: { target: { adapter: "booklet", id: "p1", version: "2" } },
        } as never);
        const original = await put("o");
        await db.collection("runAssets").insertOne({
          _id: "a1",
          uid: "u1",
          jobId: "job-book",
          object: { storeId: "elsewhere", key: original.key },
        } as never);
        await assert.rejects(
          resetBooklets(db, { store }),
          /not configured here/,
        );
        assert.equal(await exists(original), true);
        assert.equal(await db.collection("aiJobs").countDocuments(), 1);
      },
    );

    await t.test(
      "the reset checks every store before removing any file",
      async () => {
        const db = await fresh();
        await db.collection("aiJobs").insertOne({
          _id: "job-book",
          uid: "u1",
          status: "succeeded",
          run: { target: { adapter: "booklet", id: "p1", version: "2" } },
        } as never);
        const booklet = await put("booklet-original");
        const image = await put("run-image");
        await db.collection("bookletAssets").insertOne({
          _id: "asset-1",
          storage: { kind: "object", object: booklet },
        } as never);
        await db.collection("runAssets").insertOne({
          _id: "a1",
          uid: "u1",
          jobId: "job-book",
          object: { storeId: "elsewhere", key: image.key },
        } as never);
        await assert.rejects(
          resetBooklets(db, { store }),
          /not configured here/,
        );
        assert.equal(await exists(booklet), true);
        assert.equal(await db.collection("bookletAssets").countDocuments(), 1);
        assert.equal(await db.collection("aiJobs").countDocuments(), 1);
      },
    );

    await t.test(
      "executeCleanup keeps every variant object for the deletion, merged with the copy's",
      async () => {
        const db = await fresh();
        await db.collection("accountAccess").insertOne({
          _id: "admin",
          role: "admin",
          status: "active",
          notBefore: 0,
          revision: 0,
          updatedAt: new Date(0),
        } as never);
        const long = new Date(Date.now() - 90 * day);
        for (const id of ["job-a", "job-b"])
          await db.collection("aiJobs").insertOne({
            _id: id,
            uid: "u1",
            status: "succeeded",
            updatedAt: long,
            leaseUntil: long,
          } as never);
        const [oa, ta, pa, ob, tb, pb, copyThumb] = [
          await put("oa"),
          await put("ta"),
          await put("pa"),
          await put("ob"),
          await put("tb"),
          await put("pb"),
          await put("copy-thumb"),
        ];
        const row = (id: string, jobId: string, object: ObjectReference) => ({
          _id: id,
          uid: "u1",
          jobId,
          object,
          bytes: 1,
          digest: "c".repeat(64),
          status: "ready",
        });
        await db.collection("runAssets").insertMany([
          { ...row("a", "job-a", oa), variants: variantsOf(ta, pa) },
          { ...row("b", "job-b", ob), variants: variantsOf(tb, pb) },
        ] as never[]);
        // The copy of "b" recorded one variant under another digest.
        await db.collection("productAssets").insertOne({
          ...row("b", "job-b", ob),
          variants: { thumb: variantsOf(copyThumb, copyThumb).thumb },
          state: "ready",
          references: [],
          fence: 0,
        } as never);
        // The deletion checks the stored object against the recorded facts.
        for (const name of ["runAssets", "productAssets"])
          for (const doc of await db.collection(name).find().toArray()) {
            const info = (await store.head(doc.object))!;
            await db
              .collection(name)
              .updateOne(
                { _id: doc._id },
                { $set: { digest: info.digest, bytes: info.bytes } },
              );
          }
        const actor = { uid: "admin", authTime: Math.floor(Date.now() / 1000) };
        const preview = await previewCleanup(db, actor, {
          scope: "jobs",
          olderThanDays: 30,
          limit: 10,
        });
        await executeCleanup(db, actor, preview.id, "K4 test");
        const keys = async (id: string) =>
          (
            (
              await db
                .collection<Document>("runAssetStages")
                .findOne({ _id: id as never })
            )?.variantObjects as ObjectReference[]
          )
            .map((reference) => reference.key)
            .sort();
        assert.deepEqual(await keys("a"), [ta.key, pa.key].sort());
        assert.deepEqual(
          await keys("b"),
          [tb.key, pb.key, copyThumb.key].sort(),
        );
        while (await processOneAssetDeletion(db));
        for (const reference of [oa, ta, pa, ob, tb, pb, copyThumb])
          assert.equal(await exists(reference), false);
      },
    );

    await t.test(
      "variants written for an asset whose deletion was scheduled are removed again",
      async () => {
        const db = await fresh();
        const noise = await sharp(randomBytes(600 * 600 * 3), {
          raw: { width: 600, height: 600, channels: 3 },
        })
          .png()
          .toBuffer();
        const objects = async () =>
          (await readdir(join(root, "run-assets"))).filter(
            (name) => !name.endsWith(".tmp"),
          ).length;
        for (const status of ["staged", "ready"]) {
          const object = await store.put(
            store.key(randomUUID()),
            noise,
            "image/png",
            sha(noise),
          );
          const before = await objects();
          const asset = {
            _id: `asset-${status}`,
            uid: "u1",
            jobId: "j",
            logicalId: "l",
            name: "n",
            mime: "image/png",
            bytes: noise.length,
            digest: sha(noise),
            object,
            status,
            createdAt: new Date(),
          };
          await db.collection("runAssets").insertOne(asset as never);
          const variants = await ensureAssetVariants(
            db,
            "runAssets",
            asset as never,
          );
          assert.ok(variants.thumb?.object);
          // Staged: no ready record took them, so none stays; ready: they stay.
          assert.equal(await objects(), before + (status === "ready" ? 2 : 0));
        }
      },
    );

    await t.test(
      "migrations 0008, 0009 and 0010 keep their recorded identity",
      () => {
        const find = (id: string) =>
          bookletsServerExtension.migrations!.find((m) => m.id === id)!;
        // An applied migration is identified by its `run` function; changing it makes
        // an approved batch refuse. 0008 must stay a call of `resetBooklets`.
        assert.equal(
          checksum(find("booklets:0008-reset")),
          "7d24b58afbfdbdf661744cab896098581920e89e9638d9fa98fe5530751a7fb0",
        );
        assert.equal(
          checksum(find("booklets:0009-transfer-expiry")),
          "b49b9f9ed78e815fbe4dfc1f53e6863e681e66ea3ca3fb9bde935d966bbe7610",
        );
        // 0010 repeats 0008's call, so the two share one body and one checksum;
        // the ledger is keyed by id, so both can be recorded.
        assert.equal(
          checksum(find("booklets:0010-reset")),
          checksum(find("booklets:0008-reset")),
        );
        const ids = bookletsServerExtension.migrations!.map((m) => m.id);
        assert.ok(
          ids.indexOf("booklets:0010-reset") ===
            ids.indexOf("booklets:0009-transfer-expiry") + 1,
        );
      },
    );

    await t.test(
      "transfer rows expire after 30 days and old part rows are dated",
      async () => {
        const db = await fresh();
        await db
          .collection("bookletMcpTransferParts")
          .insertOne({ _id: "part", transferId: "t", index: 0 } as never);
        const migration = bookletsServerExtension.migrations!.find(
          (m) => m.id === "booklets:0009-transfer-expiry",
        )!;
        await migration.run(db);
        await migration.run(db); // idempotent
        await migration.verify!(db);
        const ttl = async (name: string) =>
          (await db.collection(name).listIndexes().toArray()).find(
            (index) => index.expireAfterSeconds !== undefined,
          )?.expireAfterSeconds;
        assert.equal(transferRetentionSeconds, 30 * 86400);
        assert.equal(
          await ttl("bookletMcpTransfers"),
          transferRetentionSeconds,
        );
        assert.equal(
          await ttl("bookletMcpTransferParts"),
          transferRetentionSeconds,
        );
        assert.ok(
          (
            await db
              .collection<Document>("bookletMcpTransferParts")
              .findOne({ _id: "part" as never })
          )?.createdAt instanceof Date,
        );
        // The startup index hook creates the same definitions.
        await bookletsServerExtension.indexes!(db);
        await createStorageCleanupIndexes(db);
        await migration.verify!(db);
      },
    );
  } finally {
    process.env = old;
    await client.close();
    await repl.stop();
    await rm(root, { recursive: true, force: true });
  }
});
