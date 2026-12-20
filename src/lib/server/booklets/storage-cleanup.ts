import "server-only";
import type { Db, Document } from "mongodb";
import { parseAssetConfig } from "../../config/assets";
import {
  configuredObjectStore,
  type PrivateObjectStore,
} from "../runs/object-store";
import type { BookletAsset } from "./media";
import { writeStepRecord } from "./step-limits";

/**
 * Storage cleanup of booklet data (#64, K4).
 *
 * Transfer rows (`bookletMcpTransfers`, `bookletMcpTransferParts`) hold digests only;
 * the bytes sit in Redis for 2 hours. Both expire 30 days after they were created: long
 * enough for every retry of an upload or of an evidence call (a Run step lasts hours,
 * and a transfer's bytes are gone after 2), short enough that rows do not pile up.
 * `bookletMcpTransferBudgets` holds one row per production and stays: its `bytes` is
 * the production's cumulative bound, so expiring a transfer must not lower it.
 */
export const transferRetentionSeconds = 30 * 86400;

/**
 * An original whose row is still `staging` after this long never finished: the process
 * stopped between the put and the `ready` update. A put and the update after it take
 * seconds (one exchange has a 10 second limit, one object call 30 seconds), and a Run
 * that retries the same picture does so within its own lease, which is minutes. A day
 * is far beyond both and matches how private files reclaim an unfinished upload, so a
 * sweep cannot meet an upload in progress; and if a retry does arrive after the sweep
 * its `ready` update finds no row and it starts again (see `retain`).
 */
export const stagedOriginalAgeMs = 24 * 3600_000;

const SWEEP_EVERY_MS = 10 * 60_000;
const SWEEP_LIMIT = 20;

export const storageIndexes: {
  collection: string;
  name: string;
  key: Record<string, 1 | -1>;
  expireAfterSeconds?: number;
  partialFilterExpression?: Document;
}[] = [
  {
    collection: "bookletMcpTransfers",
    name: "booklet_transfers_30_days",
    key: { createdAt: 1 },
    expireAfterSeconds: transferRetentionSeconds,
  },
  {
    collection: "bookletMcpTransferParts",
    name: "booklet_transfer_parts_30_days",
    key: { createdAt: 1 },
    expireAfterSeconds: transferRetentionSeconds,
  },
  {
    // Lets the sweeper find unfinished originals without scanning every asset.
    collection: "bookletAssets",
    name: "booklet_assets_staging",
    key: { createdAt: 1 },
    partialFilterExpression: { state: "staging" },
  },
];

/** Index setup; idempotent, safe at every startup (it reads no rows). */
export async function createStorageCleanupIndexes(db: Db) {
  for (const { collection, key, ...options } of storageIndexes)
    await db.collection(collection).createIndex(key, options);
}

/**
 * The migration: dates part rows written before the field existed (they expire 30 days
 * from this run), then creates the indexes. The dating runs once, not at startup: it
 * would scan an unindexed collection every time. New code always writes `createdAt`;
 * a part row an older instance writes during a rolling deploy after this ran stays
 * undated and is not expired by the index (it is removed with the booklet reset).
 */
export async function migrateStorageCleanup(db: Db) {
  await db
    .collection("bookletMcpTransferParts")
    .updateMany(
      { createdAt: { $exists: false } },
      { $set: { createdAt: new Date() } },
    );
  await createStorageCleanupIndexes(db);
}

function configuredStore(): PrivateObjectStore | null {
  try {
    return configuredObjectStore(parseAssetConfig(process.env));
  } catch {
    return null;
  }
}

/**
 * Removes originals that stayed `staging` past `olderThanMs`: the object first, then the
 * row, so a failure leaves the row for the next sweep (removing a missing object
 * succeeds). The object key is random per row and every row is inserted before its
 * put, so an object without a row needs no listing. One rare case is recorded as a gap
 * (package review G19): a retry that read a row older than the limit and puts after the sweep.
 * Rows of another store, or of the Mongo byte store, are left alone. Returns the
 * number removed; at most `limit` rows are looked at.
 */
export async function sweepStagedOriginals(
  db: Db,
  now: Date,
  {
    store = configuredStore(),
    olderThanMs = stagedOriginalAgeMs,
    limit = SWEEP_LIMIT,
  }: {
    store?: PrivateObjectStore | null;
    olderThanMs?: number;
    limit?: number;
  } = {},
) {
  if (!store) return 0;
  const records = db.collection<BookletAsset>("bookletAssets");
  const rows = await records
    .find(
      {
        state: "staging",
        "storage.kind": "object",
        "storage.object.storeId": store.id,
        createdAt: { $lt: new Date(now.getTime() - olderThanMs) },
      },
      { sort: { createdAt: 1 }, limit },
    )
    .toArray();
  let swept = 0;
  for (const row of rows) {
    if (row.storage.kind !== "object") continue;
    try {
      // Claim the row by moving its fence: a retry that read the old fence can no
      // longer mark it ready. A lost claim means the row changed; leave it.
      const claimed = await records.updateOne(
        { _id: row._id, state: "staging", fence: row.fence },
        { $inc: { fence: 1 } },
      );
      if (!claimed.matchedCount) continue;
      await store.remove(row.storage.object);
      const removed = await records.deleteOne({
        _id: row._id,
        state: "staging",
        fence: row.fence + 1,
      });
      swept += removed.deletedCount;
    } catch {
      // The row stays; the next sweep tries again.
    }
  }
  return swept;
}

// When this process last swept, per database.
const lastSweep = new Map<string, number>();

/** Worker maintenance: sweeps every ten minutes and records a count when it removed any. */
export async function storageMaintenance(db: Db, now: Date) {
  const key = db.databaseName;
  if (now.getTime() - (lastSweep.get(key) ?? 0) < SWEEP_EVERY_MS) return false;
  lastSweep.set(key, now.getTime());
  const count = await sweepStagedOriginals(db, now);
  if (count) await writeStepRecord(db, "booklet-storage-swept", { count });
  return count > 0;
}

/** Tests: forget when the sweep last ran. */
export function resetStorageMaintenance() {
  lastSweep.clear();
}
