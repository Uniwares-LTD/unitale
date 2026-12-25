import "server-only";
import type { Db, Document } from "mongodb";
import { parseAssetConfig } from "../../config/assets";
import { AppError } from "../../auth-policy";
import { aiJobs } from "../ai/jobs";
import { releaseOperationEvidence } from "../execution/measurements";
import { releaseFileReference } from "../private-files";
import { variantReferences } from "../runs/asset-variants";
import { scheduleAssetDeletion, type ProductAsset } from "../runs/assets";
import {
  configuredObjectStore,
  type PrivateObjectStore,
} from "../runs/object-store";
import type { BookletAsset } from "./media";
import { bookRuns, settled } from "./deletion";
import { workEvidenceOperation } from "./observations-v2";
import { writeStepRecord } from "./step-limits";

/**
 * Erasing a deleted book for good (#325, PRD R14). It starts an hour after the last
 * moment the owner could bring the book back, so a restore at the deadline, or a clock
 * that runs a little ahead here, never meets a half-erased book.
 */
export const erasureMarginMs = 3600_000;

const SWEEP_EVERY_MS = 10 * 60_000;
const SWEEP_LIMIT = 5;

/** Everything a version owns, by `productionId`. The version and the book go after these. */
const versionRecords = [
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
  "responsivenessRounds",
] as const;

type Row = Document & { _id: string };

function configuredStore(): PrivateObjectStore | null {
  try {
    return configuredObjectStore(parseAssetConfig(process.env));
  } catch {
    return null;
  }
}

/** The versions' stored pictures and their display copies: each file, then its row. */
async function erasePictures(
  db: Db,
  ownerId: string,
  versions: string[],
  store: PrivateObjectStore | null,
) {
  const assets = db.collection<BookletAsset>("bookletAssets");
  const rows = await assets
    .find({ ownerId, productionId: { $in: versions } })
    .toArray();
  for (const row of rows) {
    const files = [
      ...(row.storage.kind === "object" ? [row.storage.object] : []),
      // Booklet sizes, stored in the same shape as a Run picture's.
      ...variantReferences(
        row.variants as Parameters<typeof variantReferences>[0],
      ),
    ];
    // Another store's files cannot be removed here; the row is the only record of them.
    if (files.some((file) => file.storeId !== store?.id))
      throw new Error("A stored picture belongs to another storage.");
    for (const file of files) await store!.remove(file);
    await db.collection("bookletAssetBytes").deleteMany({ assetId: row._id });
    await assets.deleteOne({ _id: row._id });
  }
}

/**
 * Lets the Runs' raw execution evidence expire on its own date (90 days by default). A hold
 * keeps it past that date, and nothing else ends a booklet Run's hold. A paid call whose
 * outcome is unknown keeps its evidence held (R14), until an operator reconciles it. That is
 * marked on its operation first, because the work rows that say so are erased.
 */
async function releaseEvidence(
  db: Db,
  uid: string,
  versions: string[],
  runs: Awaited<ReturnType<typeof bookRuns>>,
) {
  const open = await db
    .collection<Row>("bookletWork")
    .find(
      {
        ownerId: uid,
        productionId: { $in: versions },
        status: { $in: ["dispatching", "unknown"] },
      },
      { projection: { callId: 1 } },
    )
    .toArray();
  const operations = db.collection("executionOperations");
  if (open.length)
    await operations.updateMany(
      {
        uid,
        operationId: {
          $in: open.flatMap((row) => [
            row.callId,
            ...runs.map((run) => workEvidenceOperation(row, run._id)),
          ]),
        },
        state: "active",
      },
      { $set: { state: "unresolved" } },
    );
  const settledOperations = operations.find({
    uid,
    runId: {
      $in: runs.flatMap((run) => [run._id, run.run?.logicalId ?? run._id]),
    },
    state: "active",
  });
  for await (const { operationId } of settledOperations)
    await releaseOperationEvidence(db, uid, operationId).catch((error) => {
      if (!(error instanceof AppError && error.code === "EVIDENCE_UNRESOLVED"))
        throw error;
    });
}

/**
 * Removes what a Run of the book said, showed and stored, as the admin's history cleanup
 * does (`executeCleanup`). The Run's own row stays, emptied: it carries the charge. Its
 * picture files are queued for the worker's file deletion, which retries. A picture that
 * something else still references is kept.
 */
async function eraseRun(db: Db, uid: string, jobId: string, now: Date) {
  await db.client.withSession((session) =>
    session.withTransaction(async () => {
      const run = await aiJobs(db).findOne({ _id: jobId, uid }, { session });
      if (!run || !settled(run)) throw new Error("The Run changed.");
      await aiJobs(db).updateOne(
        { _id: jobId, uid },
        {
          $set: { inputs: {}, source: null, cleanedAt: now },
          $unset: { "execution.outputs": "" },
        },
        { session },
      );
      await releaseFileReference(db, uid, `run:${jobId}`, session);
      await db
        .collection<Row>("runResults")
        .deleteMany({ _id: jobId }, { session });
      for (const name of ["runDecisions", "runEvents"])
        await db.collection(name).deleteMany({ jobId }, { session });

      const kept: string[] = [];
      const images = await db
        .collection<Row>("runAssets")
        .find({ jobId }, { session })
        .toArray();
      const copies = await db
        .collection<ProductAsset>("productAssets")
        .find({ jobId, state: "ready" }, { session })
        .toArray();
      for (const copy of copies)
        if (copy.references.length) kept.push(copy._id);
        else
          await scheduleAssetDeletion(
            db,
            copy,
            session,
            // The Run's row may record display copies this one does not.
            variantReferences(
              images.find((image) => image._id === copy._id)?.variants,
            ),
          );
      const stages = db.collection<Row>("runAssetStages");
      for (const image of images)
        if (image.object && !copies.some((copy) => copy._id === image._id))
          await stages.updateOne(
            { _id: image._id },
            {
              $set: {
                ...image.object,
                digest: image.digest,
                bytes: image.bytes,
                variantObjects: variantReferences(image.variants),
                state: "deleting",
                nextDeleteAt: now,
              },
            },
            { upsert: true, session },
          );
      await db.collection("runAssets").deleteMany({ jobId }, { session });
      // An upload that never became a picture still names a file.
      await stages.updateMany(
        {
          jobId,
          _id: { $nin: kept },
          state: { $in: ["uploading", "ready"] },
        },
        { $set: { state: "deleting", nextDeleteAt: now } },
        { session },
      );
    }),
  );
}

/** Erases one book, or leaves it for later while a Run of it is not settled. */
async function eraseBook(
  db: Db,
  book: { _id: string; ownerId: string },
  now: Date,
  store: PrivateObjectStore | null,
) {
  const { _id: bookletId, ownerId } = book;
  const productions = db.collection<Row>("bookletProductions");
  const versions = (
    await productions
      .find({ bookletId, ownerId }, { projection: { _id: 1 } })
      .toArray()
  ).map((row) => row._id);
  const runs = await bookRuns(db, ownerId, versions);
  // R14: work that may still run, or whose outcome is unknown, keeps its evidence.
  if (!runs.every(settled)) return false;
  // A result still being saved reads the Run's stored result.
  if (
    await db.collection("resultApplications").findOne({
      jobId: { $in: runs.map((run) => run._id) },
      status: { $in: ["pending", "applying"] },
    })
  )
    return false;

  await erasePictures(db, ownerId, versions, store);
  await releaseEvidence(db, ownerId, versions, runs);
  for (const run of runs) await eraseRun(db, ownerId, run._id, now);
  const mine = { ownerId, productionId: { $in: versions } };
  const transfers = db.collection<Row>("bookletMcpTransfers");
  await db.collection("bookletMcpTransferParts").deleteMany({
    transferId: {
      $in: (
        await transfers.find(mine, { projection: { _id: 1 } }).toArray()
      ).map((row) => row._id),
    },
  });
  await transfers.deleteMany(mine);
  for (const name of versionRecords)
    await db
      .collection(name)
      .deleteMany(
        name === "responsivenessRounds"
          ? { productionId: mine.productionId }
          : mine,
      );
  // Receipts of the first repository name their book or version only in `scope`.
  await db.collection("bookletRepositoryWrites").deleteMany({
    ownerId,
    scope: {
      $in: [`book:${bookletId}`, ...versions.map((v) => `production:${v}`)],
    },
  });
  await db.collection<Row>("bookletSignals").deleteMany({
    _id: { $in: versions },
  });
  // Last: these two are how an interrupted erasure finds its way back.
  await productions.deleteMany({ bookletId, ownerId });
  await db.collection<Row>("bookletBooks").deleteOne({
    _id: bookletId,
    ownerId,
    "deletion.recoverUntil": {
      $lte: new Date(now.getTime() - erasureMarginMs),
    },
  });
  return true;
}

/**
 * Erases the books whose recovery time has passed, oldest first, at most `limit` a sweep.
 * A book that fails or must wait stays hidden and is tried again; every step can repeat.
 * Kept, as R14 says: credits, orders, usage, audit and runtime records, and the raw
 * execution evidence until its own date. Copies at Dify and the AI providers, and backups,
 * are out of this app's reach.
 */
export async function eraseExpiredBooks(
  db: Db,
  now: Date,
  {
    store = configuredStore(),
    limit = SWEEP_LIMIT,
  }: { store?: PrivateObjectStore | null; limit?: number } = {},
) {
  let erased = 0;
  // ponytail: scans the small book rows every ten minutes; index `deletion.recoverUntil`
  // when there are hundreds of thousands of books.
  const books = db.collection<Row & { ownerId: string }>("bookletBooks").find(
    {
      "deletion.recoverUntil": {
        $lte: new Date(now.getTime() - erasureMarginMs),
      },
    },
    { projection: { ownerId: 1 }, sort: { "deletion.recoverUntil": 1 } },
  );
  for await (const book of books) {
    try {
      if (await eraseBook(db, book, now, store)) erased++;
    } catch (error) {
      // The book's opaque ID, so an operator can find one that keeps failing.
      console.warn(
        JSON.stringify({
          event: "booklet-erase-failed",
          severity: "warn",
          bookletId: book._id,
          code: error instanceof AppError ? error.code : "ERASE_FAILED",
        }),
      );
    }
    if (erased >= limit) break;
  }
  return erased;
}

// When this process last swept, per database.
const lastSweep = new Map<string, number>();

/** Worker maintenance: every ten minutes; records a count when it erased any book. */
export async function erasureMaintenance(db: Db, now: Date) {
  const key = db.databaseName;
  if (now.getTime() - (lastSweep.get(key) ?? 0) < SWEEP_EVERY_MS) return false;
  lastSweep.set(key, now.getTime());
  const count = await eraseExpiredBooks(db, now);
  if (count) await writeStepRecord(db, "booklet-books-erased", { count });
  return count > 0;
}
