import "server-only";
import type { ClientSession, Db } from "mongodb";
import type { z } from "zod";
import { requireModule } from "../modules";
import { aiJobs, canStartNewAttempt } from "../ai/jobs";
import type { CreditActor } from "../store/credit-types";
import { bookletConflict, bookletContext, bookletMissing } from "./context";
import type { bookDocumentSchema } from "./documents";

type BookDocument = z.infer<typeof bookDocumentSchema>;

/** PRD R14: the owner can bring a deleted book back for exactly this long. */
export const recoveryMs = 30 * 86400_000;

/** The booklet Runs of these versions and their helper Runs, with what settles them. */
export async function bookRuns(
  db: Db,
  uid: string,
  versions: string[],
  session?: ClientSession,
) {
  const projection = {
    "run.logicalId": 1,
    status: 1,
    terminationEvidence: 1,
    operatorResolved: 1,
    "execution.status": 1,
  };
  const runs = await aiJobs(db)
    .find(
      {
        uid,
        "run.target.adapter": "booklet",
        "run.target.id": { $in: versions },
      },
      { session, projection },
    )
    .toArray();
  // A persona responder's helper Run has no target; it belongs to its parent.
  const helpers = await aiJobs(db)
    .find(
      { uid, "responder.parentId": { $in: runs.map((run) => run._id) } },
      { session, projection },
    )
    .toArray();
  return [...runs, ...helpers];
}

/** Nothing of this Run can still happen: it succeeded, or it verifiably ended. */
export const settled = (run: Parameters<typeof canStartNewAttempt>[0]) =>
  run.status === "succeeded" || canStartNewAttempt(run);

/**
 * Deleting one's own book (#325). Every read of a book already filters on
 * `deletion.deletedAt`, so setting it closes the library, the page, pictures and
 * downloads at once; a browser that already loaded a picture may still show its own
 * private copy (`picture-response.ts`). Nothing is erased here: `erasure.ts` removes the
 * content after the recovery time. Credits, charges and Run rows are records.
 */
export function bookletDeletion(db: Db, actor: CreditActor) {
  const books = db.collection<BookDocument>("bookletBooks");
  const productions = db.collection<{
    _id: string;
    ownerId: string;
    bookletId: string;
    orderId: string;
  }>("bookletProductions");
  // The account's wallet transaction. Paying for a step and starting a Run write the
  // same wallet, so neither can overlap a deletion.
  const { transaction } = bookletContext(db, actor);

  /** The owned book of a production, deleted or not, while it can still be recovered. */
  async function bookOf(productionId: string, session: ClientSession) {
    const production = await productions.findOne(
      { _id: productionId, ownerId: actor.uid },
      { session, projection: { bookletId: 1 } },
    );
    const book =
      production &&
      (await books.findOne(
        { _id: production.bookletId, ownerId: actor.uid },
        { session },
      ));
    if (
      !book ||
      (book.deletion.recoverUntil && book.deletion.recoverUntil <= new Date())
    )
      throw bookletMissing();
    return book;
  }

  /** Whether any version has work running, unconfirmed, unsettled or paid but not started. */
  async function busy(bookletId: string, session: ClientSession) {
    const versions = await productions
      .find(
        { bookletId, ownerId: actor.uid },
        { session, projection: { orderId: 1 } },
      )
      .toArray();
    const runs = await bookRuns(
      db,
      actor.uid,
      versions.map((v) => v._id),
      session,
    );
    if (!runs.every(settled)) return true;
    const orders = await db
      .collection<{
        _id: string;
        activeWorkflow: string | null;
        value: { expiresAt: string | null };
      }>("consumptionOrders")
      .find(
        { _id: { $in: versions.map((v) => v.orderId) } },
        { session, projection: { activeWorkflow: 1, "value.expiresAt": 1 } },
      )
      .toArray();
    // An expired order can never start its Run, so it does not hold the book.
    const waiting = orders.flatMap((order) =>
      order.value.expiresAt && Date.parse(order.value.expiresAt) <= Date.now()
        ? []
        : (order.activeWorkflow ?? []),
    );
    return !!(await db
      .collection<{ _id: string; uid: string; jobId: string | null }>(
        "consumptionWorkflows",
      )
      .findOne(
        {
          _id: { $in: waiting },
          uid: actor.uid,
          jobId: null,
        },
        { session, projection: { _id: 1 } },
      ));
  }

  async function mark(
    book: BookDocument,
    deletion: BookDocument["deletion"],
    session: ClientSession,
  ) {
    await books.updateOne(
      { _id: book._id, ownerId: actor.uid },
      { $set: { deletion, updatedAt: new Date() }, $inc: { version: 1 } },
      { session },
    );
    return { recoverUntil: deletion.recoverUntil?.toISOString() ?? null };
  }

  return {
    /** Deletes the whole book, every version. A repeat returns the first deadline. */
    remove(productionId: string) {
      requireModule("booklets");
      return transaction(async (session) => {
        const book = await bookOf(productionId, session);
        if (book.deletion.recoverUntil)
          return { recoverUntil: book.deletion.recoverUntil.toISOString() };
        if (await busy(book._id, session))
          throw bookletConflict(
            "Wait until the work in progress on this book finishes.",
          );
        const deletedAt = new Date();
        return mark(
          book,
          {
            deletedAt,
            recoverUntil: new Date(deletedAt.getTime() + recoveryMs),
          },
          session,
        );
      });
    },

    /** Brings a deleted book back within its recovery time. A repeat changes nothing. */
    restore(productionId: string) {
      requireModule("booklets");
      return transaction(async (session) => {
        const book = await bookOf(productionId, session);
        return book.deletion.deletedAt
          ? mark(book, { deletedAt: null, recoverUntil: null }, session)
          : { recoverUntil: null };
      });
    },

    /** The books that can still be brought back, newest deletion first. */
    list() {
      return books
        .find(
          {
            ownerId: actor.uid,
            "deletion.recoverUntil": { $gt: new Date() },
            currentProductionId: { $ne: null },
          },
          { sort: { "deletion.deletedAt": -1, _id: 1 } },
        )
        .toArray();
    },
  };
}
