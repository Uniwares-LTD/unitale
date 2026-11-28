import "server-only";
import type { Db } from "mongodb";

export const defaultBookletPackageId = "default-package";

export function bookletSettings(db: Db) {
  return db.collection<{ _id: string; catalogId: string; updatedAt: Date }>(
    "bookletSettings",
  );
}

export async function readDefaultBookletPackage(db: Db) {
  const row = await bookletSettings(db).findOne({
    _id: defaultBookletPackageId,
  });
  return row?.catalogId ?? null;
}

/**
 * LOCAL PROTOTYPE (feature/book-reedit-prototype), not an accepted policy.
 * When true, a finished book takes a free-text change request any number of
 * times as a Story revision, although its story, style and references are
 * locked once page pictures exist. Credits still use the order's real Story
 * allowance (included rounds, then its extra price) and the wallet check.
 * Price, any cap and how the Dify Manager applies free-text changes need
 * Sina's sign-off: see docs/features/book-reedit-prototype.md.
 */
export const BOOK_REEDIT_PROTOTYPE = true;

/** A finished book reopens for a free-text Story change under the prototype. */
export function reeditReopensStory(
  p: { lifecycleState: string },
  category: string,
) {
  return (
    BOOK_REEDIT_PROTOTYPE &&
    category === "story" &&
    p.lifecycleState === "completed"
  );
}
