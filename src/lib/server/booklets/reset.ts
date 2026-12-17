import "server-only";
import type { Db } from "mongodb";
import { parseAssetConfig } from "../../config/assets";
import {
  s3ObjectStore,
  type ObjectReference,
  type PrivateObjectStore,
} from "../runs/object-store";

// Migration `booklets:0008-reset` (#64 P2): the owner-approved wipe of booklet data
// made before the redesign. Production is inactive and holds no booklets, so there
// every step finds nothing and the migration changes nothing.
//
// Deleted: everything only booklets use. Kept as history: the credit ledger and
// reservations, consumption orders/charges/allocations, audit events, runtime logs and
// execution evidence, and the configuration rows (`bookletSettings`,
// `bookletWorkflowPolicies`).
export const bookletResetCollections = [
  "bookletBooks",
  "bookletProductions",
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
  "bookletMcpTransfers",
  "bookletMcpTransferParts",
  "bookletMcpTransferBudgets",
  "bookletSignals",
  "responsivenessRounds",
  // Last: the file rows are the only record of where the object files are.
  "bookletAssets",
  "bookletAssetBytes",
] as const;
// Collections keyed by the booklet Run's job, deleted with those Runs.
const runRecords = ["runEvents", "runDecisions", "aiUsage"] as const;
const terminal = ["succeeded", "failed", "cancelled"];

// Refuses while a booklet Run is active or a hold of one is open; returns the Run ids.
async function quietBookletRuns(db: Db) {
  const runs = db.collection<{
    _id: string;
    status: string;
    reservationId?: string | null;
  }>("aiJobs");
  const parents = await runs
    .find(
      { "run.target.adapter": "booklet" },
      { projection: { status: 1, reservationId: 1 } },
    )
    .toArray();
  // A persona responder's child Run has no target: it belongs to its booklet Run.
  const children = parents.length
    ? await runs
        .find(
          { "responder.parentId": { $in: parents.map((job) => job._id) } },
          { projection: { status: 1, reservationId: 1 } },
        )
        .toArray()
    : [];
  const jobs = [...parents, ...children];
  const jobIds = jobs.map((job) => job._id);
  // Holds are released through the existing settlement.
  if (jobs.some((job) => !terminal.includes(job.status)))
    throw new Error(
      "Booklet reset refused: a booklet Run is still active. Let it finish or cancel it, then run again.",
    );
  const reservationIds = jobs
    .map((job) => job.reservationId)
    .filter((id): id is string => !!id);
  if (
    jobIds.length &&
    (await db.collection("creditReservations").findOne({
      status: "active",
      $or: [
        { _id: { $in: reservationIds } as never },
        { managedJobId: { $in: jobIds } },
      ],
    }))
  )
    throw new Error(
      "Booklet reset refused: a credit hold of a booklet Run is open. Settle it first, then run again.",
    );
  return jobIds;
}

export async function resetBooklets(
  db: Db,
  options: { store?: PrivateObjectStore | null } = {},
) {
  // Refuse before any change.
  let jobIds = await quietBookletRuns(db);

  // Files first: the asset rows stay until every file is gone, so a retry after a
  // failure still knows what is left. Removing a missing object succeeds.
  const assets = db.collection<{
    storage?: { kind: string; object?: ObjectReference };
  }>("bookletAssets");
  const references = (
    await assets.find({ "storage.kind": "object" }).toArray()
  ).flatMap((row) => (row.storage?.object ? [row.storage.object] : []));
  if (references.length) {
    const store =
      options.store !== undefined
        ? options.store
        : (() => {
            try {
              const config = parseAssetConfig(process.env);
              return config.mode === "s3" ? s3ObjectStore(config) : null;
            } catch {
              return null;
            }
          })();
    if (!store || references.some((ref) => ref.storeId !== store.id))
      throw new Error(
        "Booklet reset refused: the stored image files belong to a storage that is not configured here.",
      );
    for (const reference of references) await store.remove(reference);
  }

  // A Run created since the first check must not be deleted while it is active.
  jobIds = await quietBookletRuns(db);
  for (const name of runRecords)
    if (jobIds.length)
      await db.collection(name).deleteMany({ jobId: { $in: jobIds } });
  if (jobIds.length)
    await db.collection("aiJobs").deleteMany({ _id: { $in: jobIds } as never });
  for (const name of bookletResetCollections)
    await db.collection(name).deleteMany({});

  // Verify none remain.
  for (const name of bookletResetCollections)
    if (await db.collection(name).findOne({}))
      throw new Error(`Booklet reset left records in ${name}.`);
  if (
    await db.collection("aiJobs").findOne({ "run.target.adapter": "booklet" })
  )
    throw new Error("Booklet reset left booklet Runs.");
  if (
    jobIds.length &&
    (
      await Promise.all(
        runRecords.map((name) =>
          db.collection(name).findOne({ jobId: { $in: jobIds } }),
        ),
      )
    ).some(Boolean)
  )
    throw new Error("Booklet reset left Run records.");
}

// The migration's read-only check: no booklet record or booklet Run remains.
export async function verifyBookletsReset(db: Db) {
  if (
    await db.collection("bookletAssets").findOne({ "storage.kind": "object" })
  )
    throw new Error("Migration booklet reset verification failed.");
  for (const name of bookletResetCollections)
    if (await db.collection(name).findOne({}))
      throw new Error("Migration booklet reset verification failed.");
  if (
    await db.collection("aiJobs").findOne({ "run.target.adapter": "booklet" })
  )
    throw new Error("Migration booklet reset verification failed.");
}
