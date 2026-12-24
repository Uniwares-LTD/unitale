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
import { shownPause } from "../../../project/booklets/application-contract";
import { serverExtensions } from "../../../project/server";
import { bookletApplication } from "./application";
import { adminBookletHistory } from "./admin-history";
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
// Database-level calls that could write past or escape the collection guard.
const dbWrites = new Set([
  "admin",
  "command",
  "runCursorCommand",
  "createIndex",
  "setProfilingLevel",
  "removeUser",
  "s",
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

function guardCollection(col: Collection, name: string): Collection {
  return new Proxy(col, {
    get(c, key) {
      if (key === "client" || key === "s" || key === "db")
        return refuse(String(key), name);
      if (typeof key === "string" && writes.has(key)) return refuse(key, name);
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
      const member = Reflect.get(c, key, c);
      return typeof member === "function" ? member.bind(c) : member;
    },
  });
}

/** A view of `db` that refuses writes on collections, database calls, aggregates, and client escapes. */
export function readOnlyDb(db: Db): Db {
  // `plainTransaction` needs `client.startSession()` for snapshot reads;
  // refuse `client.db(...)` and any other escape hatch off the database proxy.
  // One proxy per view, so caches keyed on `db.client` still hit.
  const client = new Proxy(db.client, {
    get(c, key) {
      if (key === "then") return undefined;
      if (key === "startSession") return c.startSession.bind(c);
      return refuse(String(key), "the database client");
    },
  });
  return new Proxy(db, {
    get(target, property) {
      if (property === "client") return client;
      const value = Reflect.get(target, property, target);
      if (typeof property === "string" && dbWrites.has(property))
        return refuse(property, "the database");
      if (property === "aggregate")
        return (pipeline?: unknown, ...rest: unknown[]) => {
          if (writesInPipeline(pipeline))
            refuse("aggregate $out/$merge", "the database")();
          return (target.aggregate as (...a: unknown[]) => unknown).call(
            target,
            pipeline,
            ...rest,
          );
        };
      if (property === "collections")
        return async (...args: unknown[]) => {
          const list = (await (
            target.collections as (...a: unknown[]) => Promise<Collection[]>
          ).apply(target, args)) as Collection[];
          return list.map((col) => guardCollection(col, col.collectionName));
        };
      if (property === "collection")
        return (name: string, options?: object) =>
          guardCollection(target.collection(name, options) as Collection, name);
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
    // Intentional read-only scope: reads the owner's records without creating
    // or checking an owner session. Admin auth and revocation were already checked
    // by `requireAdmin` on the caller; this never mutates or returns session state.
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
  // An older production ID also finds its book; the row then opens that version.
  const matchedBookIds: string[] = [];
  let matchedProduction: string | null = null;
  if (filters.book && id.safeParse(filters.book).success) {
    const prod = await db
      .collection<{ _id: string; bookletId?: string }>("bookletProductions")
      .findOne({ _id: filters.book }, { projection: { bookletId: 1 } });
    if (prod?.bookletId) {
      matchedBookIds.push(prod.bookletId);
      matchedProduction = prod._id;
    }
  }
  const rows = await db
    .collection<{
      _id: string;
      ownerId: string;
      title: string;
      currentProductionId: string | null;
      updatedAt?: Date | null;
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
                ...(matchedBookIds.length
                  ? [{ _id: { $in: matchedBookIds } }]
                  : []),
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
  // Progress updates the production, not the book. A new version is the book's current
  // production before its paid start; until then the owner still sees its source (R06).
  const current = new Map(
    (
      await db
        .collection<{
          _id: string;
          lifecycleState?: string;
          sourceProductionId?: string | null;
          updatedAt?: Date | null;
        }>("bookletProductions")
        .find(
          { _id: { $in: rows.map((row) => row.currentProductionId!) } },
          {
            projection: {
              lifecycleState: 1,
              sourceProductionId: 1,
              updatedAt: 1,
            },
          },
        )
        .toArray()
    ).map((row) => [row._id, row]),
  );
  return {
    filters,
    limit: listLimit,
    rows: rows.map((row) => {
      const production = current.get(row.currentProductionId!);
      const updatedAt = production?.updatedAt ?? row.updatedAt;
      return {
        bookId: row._id,
        productionId:
          (matchedProduction !== row.currentProductionId
            ? matchedProduction
            : null) ??
          (production?.lifecycleState === "draft"
            ? production.sourceProductionId
            : null) ??
          row.currentProductionId!,
        ownerId: row.ownerId,
        title: row.title,
        updatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : null,
      };
    }),
  };
}

export const defaultViewReason = "Support review";
const maxViewReasonLength = 200;

function normalizeViewReason(raw?: string | null) {
  if (typeof raw !== "string") return defaultViewReason;
  const trimmed = Array.from(raw.trim())
    .slice(0, maxViewReasonLength)
    .join("")
    .trim();
  return trimmed || defaultViewReason;
}

/** Reads the booklet as its owner would, then records who opened it, when and why. */
export async function adminBookletView(
  db: Db,
  actor: Admin,
  productionId: string,
  rawReason?: string | null,
) {
  requireModule("booklets");
  pathId(productionId);
  const reason = normalizeViewReason(rawReason);
  await requireAdmin(db, actor);
  const row = await db
    .collection<Parameters<typeof adminBookletHistory>[1]>("bookletProductions")
    .findOne(
      { _id: productionId },
      {
        projection: {
          ownerId: 1,
          orderId: 1,
          createdAt: 1,
          "brief.idea": 1,
        },
      },
    );
  if (!row) throw bookletMissing();
  // Read first, so a deleted or unreadable book records no opening.
  const conversation = await ownerReader(db, row.ownerId).conversation(
    productionId,
  );
  const history = await adminBookletHistory(
    readOnlyDb(db),
    row,
    shownPause(conversation),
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
  return { ownerId: row.ownerId, reason, conversation, history };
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
