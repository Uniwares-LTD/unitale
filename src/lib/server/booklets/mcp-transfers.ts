import "server-only";
import type { ClientSession, Db } from "mongodb";
import { createHash } from "node:crypto";
import { z } from "zod";
import { fingerprint } from "../foundation/canonical";
import { bookletContext, bookletConflict, bookletMissing } from "./context";
import type { CreditActor } from "../store/credit-types";
import { callLimits } from "./change-allowance";
import { id } from "./documents";
import { rateConfig } from "../../config/rate-limits";
import { redis, resetBrokenRedis } from "../redis";
import { exchangeSession } from "./session-db";

/**
 * Transfer part bytes live outside MongoDB (ADR 0001): in Redis with an expiry, or
 * for local work and tests only (no REDIS_URL, APP_ENV unset or local) in a bounded
 * in-process map with the same expiry. MongoDB keeps only metadata and digests.
 */
export type PartStore = {
  set(key: string, data: Buffer, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  del(keys: string[]): Promise<void>;
};
/** Parts expire two hours after they are written; a full 64 MiB image at the 240 parts per minute limit needs about 35 minutes. */
export const partTtlSeconds = 2 * 60 * 60;
// Named per environment, as the rate limits are, so environments sharing a Redis never collide.
const keyOf = (transferId: string, index: number) =>
  `unitale:${process.env.APP_ENV ?? "local"}:booklet-transfer:${fingerprint([transferId, index])}`;

export function memoryPartStore(now: () => number = Date.now): PartStore {
  const map = new Map<string, { data: Buffer; until: number }>();
  return {
    async set(key, data, ttl) {
      const t = now();
      for (const [k, v] of map) if (v.until <= t) map.delete(k);
      map.set(key, { data: Buffer.from(data), until: t + ttl * 1000 });
    },
    async get(key) {
      const v = map.get(key);
      if (!v || v.until <= now()) return null;
      return Buffer.from(v.data);
    },
    async del(keys) {
      for (const k of keys) map.delete(k);
    },
  };
}

const delChunk = 512;
export function redisPartStore(
  client: () => Promise<{
    set(key: string, value: string, options: { EX: number }): Promise<unknown>;
    get(key: string): Promise<string | null>;
    del(keys: string[]): Promise<unknown>;
  }>,
): PartStore {
  const guard = async <T>(run: () => Promise<T>) => {
    try {
      return await run();
    } catch (error) {
      resetBrokenRedis();
      throw bookletConflict(
        "Transfer storage is unavailable; retry the same call.",
      );
    }
  };
  return {
    set: (key, data, ttl) =>
      guard(async () => {
        await (await client()).set(key, data.toString("base64"), { EX: ttl });
      }),
    get: (key) =>
      guard(async () => {
        const v = await (await client()).get(key);
        return v === null ? null : Buffer.from(v, "base64");
      }),
    // At most 512 keys per command keeps one release from becoming a huge request.
    del: (keys) =>
      guard(async () => {
        for (let i = 0; i < keys.length; i += delChunk)
          await (await client()).del(keys.slice(i, i + delChunk));
      }),
  };
}

let override: PartStore | undefined;
let local: PartStore | undefined;
/** Tests inject a store; undefined restores the environment's choice. */
export function setTransferPartStore(store?: PartStore) {
  override = store;
}
export function partStore(): PartStore {
  if (override) return override;
  // A deployed environment without a valid REDIS_URL has no transfer storage. The
  // rate-limit check fails for the same reason, but its text names rate limits, which
  // sent the staging check to the wrong setting; rate-limit behaviour is unchanged.
  let url: string | null;
  try {
    url = rateConfig().url;
  } catch {
    throw bookletConflict(
      "Transfer storage is unavailable: its configuration is missing or invalid in this environment.",
    );
  }
  if (url) return redisPartStore(() => redis(url));
  return (local ??= memoryPartStore());
}
const partsGone = () =>
  bookletConflict(
    "Transfer parts expired or are missing; send the transfer again (open it, then every part).",
  );

export const chunkBytes = 8192;
export const transferSchema = z.strictObject({
  key: id,
  kind: z.enum(["image", "revision", "evidence"]),
  bytes: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type Transfer = z.infer<typeof transferSchema> & {
  _id: string;
  ownerId: string;
  productionId: string;
  createdAt: Date;
  fence: number;
  evidenceInputHash?: string;
  completedEvidence?: { inputHash: string; result: unknown };
  // The first successful use of the parts: the call's input hash and its small result.
  completed?: { inputHash: string; result: unknown };
};
type PartsRow = { _id: string; bytes: number };
const savedLimit = 16 * 1024;
/**
 * The small tool result as a replay gives it back: no undefined keys (BSON would store
 * them as null), nothing binary, and bounded. Undefined means: do not store it.
 */
function savedResult(value: unknown): unknown {
  let binary = false;
  const plain = (v: unknown): unknown => {
    if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
      binary = true;
      return null;
    }
    if (v instanceof Date) return v;
    if (Array.isArray(v)) return v.map((x) => plain(x) ?? null);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .map(([k, x]) => [k, plain(x)] as const)
          .filter(([, x]) => x !== undefined),
      );
    return v;
  };
  const out = plain(value);
  if (binary || Buffer.byteLength(JSON.stringify(out) ?? "") > savedLimit)
    return undefined;
  return out;
}
type Part = {
  _id: string;
  transferId: string;
  index: number;
  sha256: string;
  // Expires with its transfer (30 days); rows from before the field lack it until the
  // `booklets:0009-transfer-expiry` migration dates them.
  createdAt?: Date;
};
type Budget = {
  _id: string;
  ownerId: string;
  productionId: string;
  bytes: number;
};
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

export async function createBookletMcpIndexes(db: Db) {
  await db
    .collection("bookletMcpTransfers")
    .createIndex({ ownerId: 1, productionId: 1 });
  await db
    .collection("bookletMcpTransferParts")
    .createIndex({ transferId: 1, index: 1 }, { unique: true });
  await db.collection("bookletWorkflowPolicies").createIndex(
    {
      profileId: 1,
      profileRevision: 1,
      orchestratorId: 1,
      configurationRevision: 1,
    },
    { unique: true },
  );
}

// Private bounded staging; never fetches a URL or invokes a generation provider.
// Receipts survive Run continuation; transfer and part rows expire 30 days after creation.
export function bookletTransfers(
  db: Db,
  actor: CreditActor,
  productionId: string,
  version: 1 | 2 = 1,
) {
  const c = bookletContext(db, actor);
  const production = (session: ClientSession) =>
    version === 2
      ? c.owned(productionId, session, 2)
      : c.owned(productionId, session);
  const records = db.collection<Transfer>("bookletMcpTransfers");
  const parts = db.collection<Part>("bookletMcpTransferParts");
  const budgets = db.collection<Budget>("bookletMcpTransferBudgets");
  // Best effort: the use is already stored, and parts left behind by an
  // unreachable store expire by themselves.
  // Inside a booklet exchange the writes are not committed yet and may roll back or run
  // again: nothing is released there; the identical retry or the expiry does it later.
  const release = (row: PartsRow) =>
    exchangeSession(db)
      ? Promise.resolve()
      : partStore()
          .del(
            Array.from({ length: Math.ceil(row.bytes / chunkBytes) }, (_, i) =>
              keyOf(row._id, i),
            ),
          )
          .catch(() => undefined);
  async function owned(transferId: string) {
    await c.transaction(async (session) => {
      await production(session);
    });
    const row = await records.findOne({
      _id: transferId,
      ownerId: actor.uid,
      productionId,
    });
    if (!row) throw bookletMissing();
    return row;
  }
  return {
    async open(raw: z.input<typeof transferSchema>) {
      const input = transferSchema.parse(raw);
      if (input.kind !== "image" && input.bytes > 4 * 1024 * 1024)
        throw bookletConflict("JSON transfer exceeds 4 MiB.");
      if (input.kind === "evidence" && input.bytes > 1024 * 1024)
        throw bookletConflict("Split evidence into records of at most 1 MiB.");
      const transferId = fingerprint([actor.uid, productionId, input.key]);
      await c.transaction(async (s) => {
        const p = await production(s);
        await c.entitled(p, s);
        const old = await records.findOne({ _id: transferId }, { session: s });
        if (old) {
          if (
            old.kind !== input.kind ||
            old.bytes !== input.bytes ||
            old.sha256 !== input.sha256
          )
            throw bookletConflict("Changed transfer identity.");
          return;
        }
        // A finite per-production staging budget prevents unbounded upload keys.
        const budgetId = fingerprint([actor.uid, productionId]);
        const used = await budgets.findOne({ _id: budgetId }, { session: s });
        const limits = callLimits(p);
        const budget =
          limits.maxImageCalls * 64 * 1024 * 1024 +
          limits.maxTextCalls * 4 * 1024 * 1024;
        if ((used?.bytes ?? 0) + input.bytes > budget)
          throw bookletConflict("Production transfer budget exceeded.");
        // Every reservation writes the same row, preventing concurrent write skew.
        await budgets.updateOne(
          { _id: budgetId },
          {
            $setOnInsert: { ownerId: actor.uid, productionId },
            $inc: { bytes: input.bytes },
          },
          { upsert: true, session: s },
        );
        await records.insertOne(
          {
            ...input,
            _id: transferId,
            ownerId: actor.uid,
            productionId,
            createdAt: new Date(),
            fence: 0,
          },
          { session: s },
        );
      });
      return {
        transferId,
        chunkBytes,
        parts: Math.ceil(input.bytes / chunkBytes),
      };
    },
    async put(
      transferId: string,
      index: number,
      encoded: string,
      signal: AbortSignal,
      secret: string,
    ) {
      signal.throwIfAborted();
      const row = await owned(transferId);
      const data = Buffer.from(encoded, "base64");
      if (
        data.toString("base64") !== encoded ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= Math.ceil(row.bytes / chunkBytes) ||
        data.length !== Math.min(chunkBytes, row.bytes - index * chunkBytes)
      )
        throw bookletConflict("Invalid transfer chunk.");
      await c.transaction(async (s) => {
        signal.throwIfAborted();
        await c.entitled(await production(s), s);
        await records.updateOne(
          { _id: transferId },
          { $inc: { fence: 1 } },
          { session: s },
        );
        const store = partStore();
        const [before, after] = await Promise.all([
          index > 0 ? store.get(keyOf(transferId, index - 1)) : null,
          store.get(keyOf(transferId, index + 1)),
        ]);
        if (
          Buffer.concat([
            before ?? Buffer.alloc(0),
            data,
            after ?? Buffer.alloc(0),
          ]).includes(Buffer.from(secret))
        )
          throw bookletConflict("Private Run context cannot be transferred.");
        const key = fingerprint([transferId, index]);
        const old = await parts.findOne({ _id: key }, { session: s });
        if (old && old.sha256 !== digest(data))
          throw bookletConflict("Changed transfer chunk.");
        if (!old)
          await parts.insertOne(
            {
              _id: key,
              transferId,
              index,
              sha256: digest(data),
              // Parts never outlive their transfer's 30-day expiry.
              createdAt: row.createdAt,
            },
            { session: s },
          );
        // A retry also restores a part that expired; a consumed evidence
        // transfer never gets its raw bytes back.
        if (!row.completedEvidence)
          await store.set(keyOf(transferId, index), data, partTtlSeconds);
      });
      return { transferId, index };
    },
    async evidenceReceipt(transferId: string, inputHash: string) {
      return c.transaction(async (s) => {
        await c.entitled(await production(s), s);
        const row = await records.findOne(
          { _id: transferId, ownerId: actor.uid, productionId },
          { session: s },
        );
        if (!row || row.kind !== "evidence") throw bookletMissing();
        if (row.evidenceInputHash && row.evidenceInputHash !== inputHash)
          throw bookletConflict(
            "Evidence transfer already consumed with different input.",
          );
        await records.updateOne(
          { _id: transferId },
          { $set: { evidenceInputHash: inputHash }, $inc: { fence: 1 } },
          { session: s },
        );
        return row.completedEvidence;
      });
    },
    async finishEvidence(
      transferId: string,
      inputHash: string,
      result: unknown,
    ) {
      await c.transaction(async (s) => {
        await c.entitled(await production(s), s);
        const row = await records.findOne(
          { _id: transferId, ownerId: actor.uid, productionId },
          { session: s },
        );
        if (!row || row.kind !== "evidence") throw bookletMissing();
        if (
          row.completedEvidence &&
          row.completedEvidence.inputHash !== inputHash
        )
          throw bookletConflict(
            "Evidence transfer already consumed with different input.",
          );
        await records.updateOne(
          { _id: transferId },
          {
            $set: { completedEvidence: { inputHash, result } },
            $inc: { fence: 1 },
          },
          { session: s },
        );
        // Retain hashes for upload retry checks, but raw logs live only in evidence storage.
        // (the part bytes are dropped from the store below).
      });
      await release(await owned(transferId));
    },
    /**
     * What an identical earlier call saved, with the transfer row so the rest of the use
     * does not check ownership again. No Redis read; leftover parts are released.
     */
    async begin(transferId: string, inputHash: string) {
      const row = await owned(transferId);
      if (row.completed?.inputHash !== inputHash) return { row };
      await release(row);
      return { row, done: { result: row.completed.result } };
    },
    /**
     * Records the first use (first wins), then removes the parts; the expiry is the
     * backstop. Never throws: the use is already stored. A marker that cannot be written
     * keeps the parts, so the retry can run again. Returns the result as a replay gives it.
     */
    async finish<T>(row: PartsRow, inputHash: string, result: T): Promise<T> {
      const saved = savedResult(result);
      if (saved === undefined) return result;
      try {
        await records.updateOne(
          {
            _id: row._id,
            ownerId: actor.uid,
            productionId,
            completed: { $exists: false },
          },
          { $set: { completed: { inputHash, result: saved } } },
        );
      } catch {
        return saved as T;
      }
      await release(row);
      return saved as T;
    },
    /** Read, store durably (effect), record, release: an identical retry returns the saved result. */
    async consume<T>(
      transferId: string,
      kind: Transfer["kind"],
      signal: AbortSignal,
      inputHash: string,
      effect: (bytes: Buffer) => Promise<T>,
    ): Promise<T> {
      const { row, done } = await this.begin(transferId, inputHash);
      if (done) return done.result as T;
      const result = await effect(
        await this.read(transferId, kind, signal, row),
      );
      return this.finish(row, inputHash, result);
    },
    async read(
      transferId: string,
      kind: Transfer["kind"],
      signal: AbortSignal,
      known?: Transfer,
    ) {
      const row = known ?? (await owned(transferId));
      if (row.kind !== kind) throw bookletConflict("Wrong transfer kind.");
      const count = Math.ceil(row.bytes / chunkBytes);
      const values = await parts
        .find({ transferId })
        .sort({ index: 1 })
        .limit(count + 1)
        .toArray();
      signal.throwIfAborted();
      if (values.length !== count || values.some((p, i) => p.index !== i))
        throw bookletConflict("Transfer is incomplete.");
      const store = partStore();
      const data = await Promise.all(
        values.map((_, i) => store.get(keyOf(transferId, i))),
      );
      signal.throwIfAborted();
      if (
        data.some(
          (d, i) =>
            !d || d.length !== Math.min(chunkBytes, row.bytes - i * chunkBytes),
        )
      )
        throw partsGone();
      if (values.some((p, i) => digest(data[i]!) !== p.sha256))
        throw bookletConflict("Transfer hash mismatch.");
      const bytes = Buffer.concat(data as Buffer[]);
      if (digest(bytes) !== row.sha256)
        throw bookletConflict("Transfer hash mismatch.");
      // The caller's own transaction checks ownership again when it stores the result.
      if (!known) await owned(transferId);
      return bytes;
    },
  };
}

export function boundedChunk(
  bytes: Buffer,
  offset: number,
  expectedHash?: string,
) {
  const sha256 = digest(bytes);
  if ((expectedHash && expectedHash !== sha256) || offset > bytes.length)
    throw bookletConflict(
      "Document changed or offset is invalid; restart the read.",
    );
  if (offset && !expectedHash)
    throw bookletConflict("Subsequent chunks require the document hash.");
  const end = Math.min(bytes.length, offset + chunkBytes);
  return {
    sha256,
    bytes: bytes.length,
    offset,
    nextOffset: end < bytes.length ? end : null,
    data: bytes.subarray(offset, end).toString("base64"),
  };
}
