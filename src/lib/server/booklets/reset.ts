import "server-only";
import type { Db } from "mongodb";
import { parseAssetConfig } from "../../config/assets";
import {
  configuredObjectStore,
  type ObjectReference,
  type PrivateObjectStore,
} from "../runs/object-store";
import { uniqueReferences, variantReferences } from "../runs/asset-variants";

// Migration `booklets:0008-reset` (#64 P2): the owner-approved wipe of booklet data
// made before the redesign. Production is inactive and holds no booklets, so there
// every step finds nothing and the migration changes nothing.
//
// Deleted: everything only booklets use, including the images of the booklet Runs
// (`runAssets`, their product copies and stage rows, with every object file). Kept as history: the credit ledger and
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

// Run images keyed by the booklet Run's job: the images (`runAssets`), the product copies
// of them (`productAssets`) and the stage rows (`runAssetStages`) that also name objects.
const runImageCollections = [
  "runAssets",
  "productAssets",
  "runAssetStages",
] as const;

// Every object file of those Runs' images, once each: originals and display variants.
async function runImageObjects(db: Db, jobIds: string[]) {
  if (!jobIds.length) return [];
  const found = new Map<string, ObjectReference>();
  const add = (reference?: ObjectReference | null) => {
    if (reference?.key)
      found.set(
        `${reference.storeId}\n${reference.key}\n${reference.versionId ?? ""}`,
        {
          storeId: reference.storeId,
          key: reference.key,
          ...(reference.versionId ? { versionId: reference.versionId } : {}),
        },
      );
  };
  for (const name of ["runAssets", "productAssets"] as const)
    for (const row of await db
      .collection<{
        object?: ObjectReference;
        variants?: Parameters<typeof variantReferences>[0];
      }>(name)
      .find({ jobId: { $in: jobIds } })
      .toArray()) {
      add(row.object);
      variantReferences(row.variants).forEach(add);
    }
  // A stage whose object is already deleted needs nothing; the others name the
  // original and, once a deletion was scheduled, the variants.
  for (const stage of await db
    .collection<{
      state: string;
      storeId?: string;
      key?: string;
      versionId?: string;
      variantObjects?: ObjectReference[];
    }>("runAssetStages")
    .find({ jobId: { $in: jobIds }, state: { $ne: "deleted" } })
    .toArray()) {
    if (stage.storeId && stage.key)
      add({
        storeId: stage.storeId,
        key: stage.key,
        versionId: stage.versionId,
      });
    stage.variantObjects?.forEach(add);
  }
  return [...found.values()];
}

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
  // Refuse before any change; a Run created since the first check must not be
  // deleted while it is active, so the check runs again before any file goes.
  await quietBookletRuns(db);
  let jobIds = await quietBookletRuns(db);

  // Files first: the rows stay until every file is gone, so a retry after a failure
  // still knows what is left. Removing a missing object succeeds. Every list is
  // checked against the configured store before the first removal.
  const assets = db.collection<{
    storage?: { kind: string; object?: ObjectReference };
    variants?: Parameters<typeof variantReferences>[0];
  }>("bookletAssets");
  const configured =
    options.store !== undefined
      ? options.store
      : (() => {
          try {
            return configuredObjectStore(parseAssetConfig(process.env));
          } catch {
            return null;
          }
        })();
  const collect = async (ids: string[]) => ({
    // Originals and their width variants (made on request).
    booklet: uniqueReferences(
      (await assets.find({ "storage.kind": "object" }).toArray()).flatMap(
        (row) => [
          ...(row.storage?.object ? [row.storage.object] : []),
          ...variantReferences(row.variants),
        ],
      ),
    ),
    // The Run images (C9): originals, display variants and product copies.
    images: await runImageObjects(db, ids),
  });
  const remove = async (references: ObjectReference[]) => {
    for (const reference of references) await configured!.remove(reference);
  };
  const { booklet, images } = await collect(jobIds);
  const all = [...booklet, ...images];
  if (
    all.length &&
    (!configured || all.some((ref) => ref.storeId !== configured.id))
  )
    throw new Error(
      "Booklet reset refused: the stored image files belong to a storage that is not configured here.",
    );
  await remove(all);

  // A Run that appeared during the removals gets the same treatment.
  const later = await quietBookletRuns(db);
  const extra = await runImageObjects(
    db,
    later.filter((id) => !jobIds.includes(id)),
  );
  if (
    extra.length &&
    (!configured || extra.some((ref) => ref.storeId !== configured.id))
  )
    throw new Error(
      "Booklet reset refused: the stored image files belong to a storage that is not configured here.",
    );
  await remove(extra);
  jobIds = later;
  if (jobIds.length)
    for (const name of runImageCollections)
      await db.collection(name).deleteMany({ jobId: { $in: jobIds } });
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
  if (
    jobIds.length &&
    (
      await Promise.all(
        runImageCollections.map((name) =>
          db.collection(name).findOne({ jobId: { $in: jobIds } }),
        ),
      )
    ).some(Boolean)
  )
    throw new Error("Booklet reset left Run images.");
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
