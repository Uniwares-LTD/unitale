import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../auth-policy";

const bodySchema = z.strictObject({
  c: z.string().max(64),
  q: z.string().length(64),
  v: z.union([z.string().max(200), z.number()]),
  i: z.string().max(200),
});
export type CursorScope = {
  capability: string;
  /** Normalized criteria, excluding the cursor itself. */
  criteria: unknown;
};
const criteriaHash = (criteria: unknown) =>
  createHash("sha256").update(JSON.stringify(criteria)).digest("hex");
const invalid = () =>
  new AppError("INVALID_CURSOR", "The page cursor is invalid.");

/**
 * Plain page cursors: every grant may read everything, so a cursor only has
 * to stay with the capability and criteria that produced it (#91).
 */
export function signCursor(
  scope: CursorScope,
  value: string | number,
  id: string,
) {
  return Buffer.from(
    JSON.stringify({
      c: scope.capability,
      q: criteriaHash(scope.criteria),
      v: value,
      i: id,
    }),
  ).toString("base64url");
}
export function readCursor(scope: CursorScope, cursor: string | undefined) {
  if (cursor === undefined) return null;
  if (cursor.length > 1024) throw invalid();
  let parsed;
  try {
    parsed = bodySchema.parse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
  } catch {
    throw invalid();
  }
  if (
    parsed.c !== scope.capability ||
    parsed.q !== criteriaHash(scope.criteria)
  )
    throw invalid();
  return { value: parsed.v, id: parsed.i };
}
