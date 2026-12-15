import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { AppError } from "../../src/lib/auth-policy";
import { errorDetail } from "../../src/lib/server/ai/error-detail";

test("an error's detail names its kind and code, never its message or values", () => {
  const app = errorDetail(new AppError("BOOKLET_CONFLICT", "secret book text"));
  assert.match(app, /^Error BOOKLET_CONFLICT/);
  assert.ok(!app.includes("secret"));

  const parsed = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .safeParse({ items: [{ id: 7 }], note: "private" });
  const zod = errorDetail(parsed.error);
  assert.match(zod, /^ZodError items\.0\.id:invalid_type/);
  assert.ok(!zod.includes("private"));
  // A record keyed by data names no key.
  const keyed = z
    .record(z.string(), z.number())
    .safeParse({ "owner-7f3a.slug": "x" });
  assert.equal(errorDetail(keyed.error), "ZodError (key):invalid_type");

  const mongo = Object.assign(new Error("E11000 dup key: { _id: 'secret' }"), {
    name: "MongoServerError",
    code: 11000,
    codeName: "DuplicateKey",
  });
  const db = errorDetail(mongo);
  assert.match(db, /^MongoServerError DuplicateKey/);
  assert.ok(!db.includes("secret"));

  // A cause is described too, and the first frame in the app's source is named.
  const wrapped = new Error("outer", { cause: new AppError("INNER", "x") });
  wrapped.stack = [
    "Error: outer",
    "    at inner (node:internal/x:1:1)",
    "    at observe (C:\\app\\src\\lib\\server\\booklets\\observations-v2.ts:342:11)",
  ].join("\n");
  assert.equal(
    errorDetail(wrapped),
    "Error; Error INNER; at src/lib/server/booklets/observations-v2.ts:342",
  );

  // Unsafe names are masked; non-errors still give a bounded answer.
  const odd = Object.assign(new Error("m"), { name: "bad name with spaces" });
  assert.match(errorDetail(odd), /^\?/);
  assert.equal(errorDetail("boom"), "string");
  assert.ok(errorDetail(new Error("x".repeat(1000))).length <= 300);
});
