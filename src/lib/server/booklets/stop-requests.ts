import "server-only";
import type { ClientSession, Db } from "mongodb";

/**
 * D23 (#64 R3, C6): a suspension or a Run cancellation does not stop a booklet at
 * once. It flags the account's (or the Run's) unfinished productions in its own
 * transaction, and the next exchange, which reads the production anyway, ends the Run
 * there with a pause. The version moves too, so an exchange already under way
 * conflicts on its production write and retries, seeing the flag.
 */
export async function requestBookletStop(
  db: Db,
  target: { ownerId: string; productionId?: string },
  reason: "account" | "run" | "change",
  session: ClientSession,
) {
  await db.collection("bookletProductions").updateMany(
    {
      ownerId: target.ownerId,
      ...(target.productionId ? { _id: target.productionId as never } : {}),
      documentVersion: 2,
      lifecycleState: "in-progress",
    },
    // An account stop is never replaced by a later cancellation or change: the creator
    // needs to hear that the account is the cause (K1).
    [
      {
        $set: {
          stopRequested: {
            $cond: [
              { $eq: ["$stopRequested.reason", "account"] },
              "$stopRequested",
              { $literal: { at: new Date(), reason } },
            ],
          },
          version: { $add: ["$version", 1] },
        },
      },
    ],
    { session },
  );
}
