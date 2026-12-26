import "server-only";
import { z } from "zod";
import type { ClientSession, Db } from "mongodb";
import { fingerprint } from "../foundation/canonical";
import { AppError } from "../../auth-policy";
import { accessTransaction } from "../store/access";
import { requireModule } from "../modules";
import { exchangeRead } from "./session-db";

/**
 * Which decide node the Manager's loop uses (commitment 6, D16). `fast` is the node
 * `decide`, `strong` is `decide-strong`; the exchange reply names it. A refused decision
 * goes to `decide-strong` whatever this says.
 */
export const managerModelId = "manager-model";
export const managerModelSchema = z.enum(["fast", "strong"]);
export type ManagerModel = z.infer<typeof managerModelSchema>;
/** The value a missing or unreadable row means. Checkpoint 4's replay decides it (R8). */
export const shippedManagerModel: ManagerModel = "strong";
const rowSchema = z.strictObject({
  _id: z.literal(managerModelId),
  value: managerModelSchema,
  updatedAt: z.date(),
});
const rows = (db: Db) => db.collection<{ _id: string }>("bookletSettings");

async function readStored(db: Db, session?: ClientSession) {
  // One read per exchange transaction (#64); only an admin transaction writes it.
  const raw = await exchangeRead(db, "bookletSettings", managerModelId, () =>
    rows(db).findOne({ _id: managerModelId }, { session }),
  );
  const parsed = raw ? rowSchema.safeParse(raw) : null;
  const state = !parsed ? "missing" : parsed.success ? "valid" : "invalid";
  return {
    stored: parsed?.success ? parsed.data.value : null,
    state: state as "missing" | "valid" | "invalid",
    version: fingerprint(raw ? JSON.parse(JSON.stringify(raw)) : null),
  };
}

/** The model for the next decision. A missing or malformed row is the shipped default:
 * this choice never stops a booklet. A failed read throws. */
export async function readManagerModel(
  db: Db,
  session?: ClientSession,
): Promise<ManagerModel> {
  return (await readStored(db, session)).stored ?? shippedManagerModel;
}

type Actor = { uid: string; auth_time: number };
/** `fast` cannot be saved until a faster model passes the decision replay (#271); a row that
 * already holds it is still read and used. */
export const managerModelUpdateSchema = z.strictObject({
  value: managerModelSchema.exclude(["fast"]),
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
});

export async function managerModelAdminView(db: Db, session: ClientSession) {
  const { stored, state, version } = await readStored(db, session);
  const history = await db
    .collection("auditEvents")
    .find(
      { event: "booklet-manager-model-updated" },
      { session, sort: { timestamp: -1, _id: -1 }, limit: 20 },
    )
    .toArray();
  return {
    value: stored ?? shippedManagerModel,
    stored,
    storedState: state,
    shipped: shippedManagerModel,
    version,
    history: history.map((row) => ({
      id: String(row._id),
      at: row.timestamp instanceof Date ? row.timestamp.toISOString() : null,
      actorUid: String(row.actorUid ?? ""),
      previous: managerModelSchema.safeParse(row.previous).data ?? null,
      next: managerModelSchema.safeParse(row.next).data ?? null,
    })),
  };
}
export type ManagerModelAdminView = Awaited<
  ReturnType<typeof managerModelAdminView>
>;

export async function updateManagerModel(db: Db, actor: Actor, raw: unknown) {
  requireModule("booklets");
  const parsed = managerModelUpdateSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError("INVALID_INPUT", "Check the submitted values.", 400);
  const { value, expectedVersion } = parsed.data;
  return accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const { stored, version } = await readStored(db, session);
      if (version !== expectedVersion)
        throw new AppError(
          "CONFLICT",
          "The Manager model changed after you opened this page. Reload and try again.",
          409,
        );
      if (stored !== value) {
        const updatedAt = new Date();
        // Replacing repairs a malformed row too; unknown fields never survive.
        await rows(db).replaceOne(
          { _id: managerModelId },
          { value, updatedAt } as never,
          { session, upsert: true },
        );
        await db.collection("auditEvents").insertOne(
          {
            event: "booklet-manager-model-updated",
            actorUid: actor.uid,
            target: managerModelId,
            previous: stored,
            next: value,
            timestamp: updatedAt,
          },
          { session },
        );
      }
      return managerModelAdminView(db, session);
    },
    actor.auth_time,
  );
}
