import "server-only";

import { randomUUID } from "node:crypto";
import type { Db } from "mongodb";

/**
 * One document per booklet that changes whenever its book page would show
 * something new (#64, commitment 8). The stamp is opaque and unique per write.
 */
export type BookletSignal = { _id: string; stamp: string; updatedAt: Date };

export const bookletSignals = (db: Db) =>
  db.collection<BookletSignal>("bookletSignals");

/**
 * Called after a write has committed, never inside its transaction. A failure is
 * logged and ignored: the page's 2 s fallback poll still finds the change.
 */
export async function signalBooklet(db: Db, productionId: string) {
  try {
    await bookletSignals(db).updateOne(
      { _id: productionId },
      { $set: { stamp: randomUUID(), updatedAt: new Date() } },
      { upsert: true },
    );
  } catch {
    console.warn('{"event":"booklet-signal-failed","severity":"warn"}');
  }
}

/** The current stamp, or "" before the booklet's first signal. */
export async function bookletStamp(db: Db, productionId: string) {
  return (
    (
      await bookletSignals(db).findOne(
        { _id: productionId },
        { projection: { stamp: 1 } },
      )
    )?.stamp ?? ""
  );
}
