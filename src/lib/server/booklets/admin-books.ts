import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Collection, Db } from "mongodb";
import { AppError } from "../../auth-policy";
import {
  accessPermitsSession,
  accessTransaction,
  accountAccess,
} from "../store/access";
import { requireModule } from "../modules";
import { extensionProductTypes } from "../extensions";
import { moduleEnabled } from "../../project";
import { serverExtensions } from "../../../project/server";
import { bookletApplication } from "./application";
import { bookletMissing } from "./context";
import { id } from "./documents";
import { exchangeCallDb } from "./session-db";

// Administrator read-only access to another account's booklet (#228). The owner's
// readers run scoped to the owner's records on a database view that refuses every
// write, and outside the wallet transaction, so viewing never changes, continues,
// charges or retries the booklet. No owner session is created or used.

type Admin = { uid: string; auth_time: number };
/** One administrator opening of a booklet; listed in Reports with the owner as target. */
type AdminViewEvent = {
  _id: string;
  event: "booklet-admin-view";
  actorUid: string;
  targetUid: string;
  productionId: string;
  reason: string;
  timestamp: Date;
};
const listLimit = 50;
const writes = new Set([
  "insertOne",
  "insertMany",
  "updateOne",
  "updateMany",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "bulkWrite",
  "findOneAndUpdate",
  "findOneAndReplace",
  "findOneAndDelete",
  "createIndex",
  "createIndexes",
  "drop",
  "dropIndex",
  "dropIndexes",
  "rename",
  "initializeOrderedBulkOp",
  "initializeUnorderedBulkOp",
  "createSearchIndex",
  "createSearchIndexes",
  "dropSearchIndex",
  "updateSearchIndex",
]);
// Database-level calls that could write past the collection guard.
const dbWrites = new Set([
  "command",
  "createCollection",
  "dropCollection",
  "dropDatabase",
  "renameCollection",
]);
const refuse = (key: string, name: string) => () => {
  throw new Error(`Read-only booklet view refused ${key} on ${name}.`);
};
const writesInPipeline = (pipeline: unknown) =>
  Array.isArray(pipeline) &&
  pipeline.some(
    (stage) =>
      stage &&
      typeof stage === "object" &&
      ("$out" in stage || "$merge" in stage),
  );

/** A view of `db` whose collections refuse every write. */
export function readOnlyDb(db: Db): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property === "string" && dbWrites.has(property))
        return refuse(property, "the database");
      if (property === "collection")
        return (name: string, options?: object) =>
          new Proxy(target.collection(name, options) as Collection, {
            get(c, key, r) {
              if (typeof key === "string" && writes.has(key))
                return refuse(key, name);
              if (key === "aggregate")
                return (pipeline?: unknown, ...rest: unknown[]) => {
                  if (writesInPipeline(pipeline))
                    refuse("aggregate $out/$merge", name)();
                  return (c.aggregate as (...a: unknown[]) => unknown).call(
                    c,
                    pipeline,
                    ...rest,
                  );
                };
              const member = Reflect.get(c, key, r);
              return typeof member === "function" ? member.bind(c) : member;
            },
          });
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function requireAdmin(db: Db, actor: Admin) {
  requireModule("booklets");
  const access = await accountAccess(db, actor.uid);
  if (access.role !== "admin" || !accessPermitsSession(access, actor.auth_time))
    throw new AppError("FORBIDDEN", "Administrator access is required.", 403);
}

function pathId(value: string) {
  if (!id.safeParse(value).success) throw bookletMissing();
}

/** The owner's readers, run as reads only: no wallet, account or booklet writes. */
function ownerReader(db: Db, ownerId: string) {
  return bookletApplication(
    readOnlyDb(exchangeCallDb(db)),
    // Read scope only: the owner's records, never the owner's session or access.
    { uid: ownerId, authTime: Number.MAX_SAFE_INTEGER },
    { types: extensionProductTypes(serverExtensions, moduleEnabled) },
  );
}

export const adminBookletListSchema = z.object({
  owner: z.string().trim().max(128).optional(),
  book: z.string().trim().max(128).optional(),
});

/** Newest live books, optionally one owner's or one book/production ID. */
export async function adminBookletList(
  db: Db,
  actor: Admin,
  raw: z.input<typeof adminBookletListSchema>,
) {
  await requireAdmin(db, actor);
  const filters = adminBookletListSchema.parse(raw);
  const rows = await db
    .collection<{
      _id: string;
      ownerId: string;
      title: string;
      currentProductionId: string | null;
      updatedAt: Date;
    }>("bookletBooks")
    .find(
      {
        "deletion.deletedAt": null,
        currentProductionId: { $ne: null },
        ...(filters.owner ? { ownerId: filters.owner } : {}),
        ...(filters.book
          ? {
              $or: [
                { _id: filters.book },
                { currentProductionId: filters.book },
              ],
            }
          : {}),
      },
      {
        sort: { updatedAt: -1, _id: -1 },
        limit: listLimit,
        projection: {
          ownerId: 1,
          title: 1,
          currentProductionId: 1,
          updatedAt: 1,
        },
      },
    )
    .toArray();
  return {
    filters,
    limit: listLimit,
    rows: rows.map((row) => ({
      bookId: row._id,
      productionId: row.currentProductionId!,
      ownerId: row.ownerId,
      title: row.title,
      updatedAt: row.updatedAt.toISOString(),
    })),
  };
}

export const defaultViewReason = "Support review";
const reasonSchema = z.string().trim().max(200);

/** Reads the booklet as its owner would, then records who opened it, when and why. */
export async function adminBookletView(
  db: Db,
  actor: Admin,
  productionId: string,
  rawReason?: string | null,
) {
  requireModule("booklets");
  pathId(productionId);
  const reason =
    reasonSchema.catch("").parse(rawReason ?? "") || defaultViewReason;
  await requireAdmin(db, actor);
  const row = await db
    .collection<{ _id: string; ownerId: string }>("bookletProductions")
    .findOne({ _id: productionId }, { projection: { ownerId: 1 } });
  if (!row) throw bookletMissing();
  // Read first, so a deleted or unreadable book records no opening.
  const conversation = await ownerReader(db, row.ownerId).conversation(
    productionId,
  );
  await accessTransaction(
    db,
    actor.uid,
    async (session) => {
      await db.collection<AdminViewEvent>("auditEvents").insertOne(
        {
          _id: randomUUID(),
          event: "booklet-admin-view",
          actorUid: actor.uid,
          targetUid: row.ownerId,
          productionId,
          reason,
          timestamp: new Date(),
        },
        { session },
      );
    },
    actor.auth_time,
  );
  return { ownerId: row.ownerId, reason, conversation };
}

/** One picture of the booklet, for the read-only view. Not audited per picture. */
export async function adminBookletPicture(
  db: Db,
  actor: Admin,
  productionId: string,
  assetId: string,
) {
  await requireAdmin(db, actor);
  pathId(productionId);
  pathId(assetId);
  const row = await db
    .collection<{ _id: string; ownerId: string }>("bookletProductions")
    .findOne({ _id: productionId }, { projection: { ownerId: 1 } });
  if (!row) throw bookletMissing();
  return ownerReader(db, row.ownerId).original(productionId, assetId);
}
