import "server-only";
import { z } from "zod";
import type { ClientSession, Db } from "mongodb";
import { fingerprint } from "../foundation/canonical";
import { AppError } from "../../auth-policy";
import { accessTransaction } from "../store/access";
import { requireModule } from "../modules";
import { exchangeRead } from "./session-db";
import { bookletConflict } from "./context";

export const aiModesId = "ai-modes";
export const aiModeSchema = z.enum(["real", "fake"]);
export type AiMode = z.infer<typeof aiModeSchema>;
const modesRowSchema = z.strictObject({
  _id: z.literal(aiModesId),
  text: aiModeSchema,
  image: aiModeSchema,
  updatedAt: z.date(),
});
const modesRows = (db: Db) => db.collection<{ _id: string }>("bookletSettings");

type Stored =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; text: AiMode; image: AiMode };
export type AiModes = {
  // Null means every new AI call must stop.
  modes: { text: AiMode; image: AiMode } | null;
  reason: "production" | "saved" | "default" | "invalid" | "environment";
  // Whether this environment may create or save fake work at all.
  fakeAllowed: boolean;
};

/** Pass the ORIGINAL APP_ENV. Config readers default a missing value to
 * "local", which would allow Fake where nobody chose it.
 * D4: a missing row means Real/Real everywhere, so nothing pauses.
 * D12: fake records live in their own collection, so staging may use Fake. */
export function resolveAiModes(
  environment: string | undefined,
  stored: Stored,
): AiModes {
  const real = { text: "real", image: "real" } as const;
  if (environment === "production")
    return { modes: real, reason: "production", fakeAllowed: false };
  const fakeAllowed = environment === "local" || environment === "staging";
  if (stored.kind === "invalid")
    return { modes: null, reason: "invalid", fakeAllowed };
  if (stored.kind === "missing")
    return { modes: real, reason: "default", fakeAllowed };
  const { text, image } = stored;
  if (!fakeAllowed && (text === "fake" || image === "fake"))
    return { modes: null, reason: "environment", fakeAllowed };
  return { modes: { text, image }, reason: "saved", fakeAllowed };
}

async function readStored(db: Db, session?: ClientSession) {
  // One read per exchange transaction (#64); only an admin transaction writes it.
  const raw = await exchangeRead(db, "bookletSettings", aiModesId, () =>
    modesRows(db).findOne({ _id: aiModesId }, { session }),
  );
  const parsed = raw ? modesRowSchema.safeParse(raw) : null;
  const stored: Stored = !parsed
    ? { kind: "missing" }
    : parsed.success
      ? { kind: "valid", text: parsed.data.text, image: parsed.data.image }
      : { kind: "invalid" };
  return {
    raw,
    stored,
    version: fingerprint(raw ? JSON.parse(JSON.stringify(raw)) : null),
  };
}

/** Modes for the next AI step. A failed read throws: it is never "missing". */
export async function readAiModes(db: Db, session?: ClientSession) {
  const environment = process.env.APP_ENV;
  // Production never depends on this row, so a bad one cannot stop books.
  if (environment === "production")
    return {
      ...resolveAiModes(environment, { kind: "missing" }),
      version: "production",
    };
  const { stored, version } = await readStored(db, session);
  return { ...resolveAiModes(environment, stored), version };
}

export function requireAiModes(value: AiModes) {
  if (!value.modes)
    throw bookletConflict(
      "The AI test modes are unavailable or not allowed here. An administrator must check them before new AI work starts.",
    );
  return value.modes;
}

type Actor = { uid: string; auth_time: number };
export const aiModesUpdateSchema = z.strictObject({
  text: aiModeSchema,
  image: aiModeSchema,
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
});

export async function aiModesAdminView(db: Db, session: ClientSession) {
  const { stored, version } = await readStored(db, session);
  const effective = resolveAiModes(process.env.APP_ENV, stored);
  const history = await db
    .collection("auditEvents")
    .find(
      { event: "booklet-ai-modes-updated" },
      { session, sort: { timestamp: -1, _id: -1 }, limit: 20 },
    )
    .toArray();
  const modes = z.object({ text: aiModeSchema, image: aiModeSchema });
  return {
    ...effective,
    version,
    stored:
      stored.kind === "valid"
        ? { text: stored.text, image: stored.image }
        : null,
    storedState: stored.kind,
    history: history.map((row) => ({
      id: String(row._id),
      at: row.timestamp instanceof Date ? row.timestamp.toISOString() : null,
      actorUid: String(row.actorUid ?? ""),
      previous: modes.safeParse(row.previous).data ?? null,
      next: modes.safeParse(row.next).data ?? null,
    })),
  };
}
export type AiModesAdminView = Awaited<ReturnType<typeof aiModesAdminView>>;

export async function updateAiModes(db: Db, actor: Actor, raw: unknown) {
  requireModule("booklets");
  const parsed = aiModesUpdateSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError("INVALID_INPUT", "Check the submitted values.", 400);
  const { text, image, expectedVersion } = parsed.data;
  return accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const { stored, version } = await readStored(db, session);
      if (version !== expectedVersion)
        throw new AppError(
          "CONFLICT",
          "The AI test modes changed after you opened this page. Reload and try again.",
          409,
        );
      const next = resolveAiModes(process.env.APP_ENV, {
        kind: "valid",
        text,
        image,
      });
      if ((text === "fake" || image === "fake") && !next.fakeAllowed)
        throw new AppError(
          "FORBIDDEN",
          "Fake AI is not allowed in this environment.",
          403,
        );
      if (
        stored.kind !== "valid" ||
        stored.text !== text ||
        stored.image !== image
      ) {
        const updatedAt = new Date();
        // Replacing repairs a malformed row too; unknown fields never survive.
        await modesRows(db).replaceOne(
          { _id: aiModesId },
          { text, image, updatedAt } as never,
          { session, upsert: true },
        );
        await db.collection("auditEvents").insertOne(
          {
            event: "booklet-ai-modes-updated",
            actorUid: actor.uid,
            target: aiModesId,
            previous:
              stored.kind === "valid"
                ? { text: stored.text, image: stored.image }
                : null,
            next: { text, image },
            timestamp: updatedAt,
          },
          { session },
        );
      }
      return aiModesAdminView(db, session);
    },
    actor.auth_time,
  );
}
