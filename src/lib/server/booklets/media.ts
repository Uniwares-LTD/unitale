import "server-only";
import type { RevisionDocument } from "./documents";
import { createHash, randomUUID } from "node:crypto";
import { Binary, type Db, type ClientSession } from "mongodb";
import sharp from "sharp";
import { z } from "zod";
import { parseAssetConfig } from "../../config/assets";
import type { CreditActor } from "../store/credit-types";
import { fingerprint } from "../foundation/canonical";
import {
  configuredObjectStore,
  type ObjectReference,
  type PrivateObjectStore,
} from "../runs/object-store";
import {
  buildAssetVariants,
  bookletSizes,
  uuid,
  limited,
  type AssetVariant,
  type BookletSize,
} from "../runs/asset-variants";
import { bookletContext, bookletConflict, bookletMissing } from "./context";
import { id } from "./documents";
import type { Generation } from "./lifecycle";
import type { WorkV2 } from "./documents-v2";
import { resolveReusedSource } from "./guards";
import { hasTrustedResult } from "./call-origins";

const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const PART = 1024 * 1024;
const READ_CHUNK = 8192;
const READ_CACHE_BYTES = 64 * 1024 * 1024;
const READ_CACHE_IDLE_MS = 60_000;
// Cache verified immutable bytes, never authorization. Shared by service instances
// for this Mongo client, with database isolation, bounded retention and idle expiry.
const readCaches = new WeakMap<
  Db["client"],
  Map<string, { bytes: Buffer; expiresAt: number }>
>();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** The openings of the store's refusals of a picture itself (frames, size or format). */
/** A drawn picture whose provider link expired before it was stored: its work is failed. */
export const lostPicture = {
  opening: "Pause: the picture was drawn but its download link expired",
  reason: "The picture's download link expired before the picture was stored.",
} as const;
export const pictureRefusals = [
  "Use a complete single-frame",
  "Keep the exact prepared",
  "Request a supported picture",
] as const;

export type AssetVariantRecord = Omit<AssetVariant, "base64"> & {
  object: ObjectReference;
};
// A build or store write that failed: tried again after variantRetryMs.
export type AssetVariantFailure = { failedAt: Date };
const variantRetryMs = 5 * 60_000;
export type BookletAsset = {
  _id: string;
  documentVersion: 1;
  ownerId: string;
  productionId: string;
  operationId: string;
  outputKey: string;
  inputHash: string;
  sha256: string;
  bytes: number;
  mime: string;
  width: number;
  height: number;
  state: "staging" | "ready";
  storage: { kind: "mongo" } | { kind: "object"; object: ObjectReference };
  sourceRevisions: Generation["sources"];
  originalAssetId: string | null;
  attachments: string[];
  // Width variants, made on first request. An object reference only; null records that
  // a size would not be smaller, so the original is served and nothing is retried.
  variants?: Partial<
    Record<BookletSize, AssetVariantRecord | AssetVariantFailure | null>
  >;
  fence: number;
  createdAt: Date;
};
type Chunk = {
  _id: string;
  assetId: string;
  index: number;
  sha256: string;
  bytes: Binary;
};
export async function createBookletMediaIndexes(db: Db) {
  await db
    .collection("bookletAssets")
    .createIndex({ ownerId: 1, productionId: 1, operationId: 1 });
  await db
    .collection("bookletAssetBytes")
    .createIndex({ assetId: 1, index: 1 }, { unique: true });
}
function view(row: BookletAsset) {
  return {
    id: row._id,
    sha256: row.sha256,
    bytes: row.bytes,
    mime: row.mime,
    width: row.width,
    height: row.height,
    originalAssetId: row.originalAssetId,
    createdAt: row.createdAt.toISOString(),
  };
}
// Internal service only. Buffer comes from a bounded provider/evidence transfer,
// never a client URL or customer upload. No fetching arbitrary URLs here.
export function bookletMedia(
  db: Db,
  actor: CreditActor,
  options: {
    store?: PrivateObjectStore | null;
    maxBytes?: number;
    maxPixels?: number;
    documentVersion?: 1 | 2;
  } = {},
) {
  const c = bookletContext(db, actor);
  const ownedProduction = (productionId: string, session?: ClientSession) =>
    options.documentVersion === 2
      ? c.owned(productionId, session, 2)
      : c.owned(productionId, session);
  const records = db.collection<BookletAsset>("bookletAssets");
  const chunks = db.collection<Chunk>("bookletAssetBytes");
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const maxPixels = options.maxPixels ?? 16_000_000;
  z.number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024)
    .parse(maxBytes);
  z.number().int().min(1).max(64_000_000).parse(maxPixels);
  function store() {
    if (options.store !== undefined) return options.store;
    const config = parseAssetConfig(process.env);
    return configuredObjectStore(config);
  }
  async function owned(
    productionId: string,
    assetId: string,
    s?: ClientSession,
  ) {
    await ownedProduction(productionId, s);
    const row = await records.findOne(
      { _id: assetId, ownerId: actor.uid, state: "ready" },
      { session: s },
    );
    if (!row) throw bookletMissing("asset", assetId);
    if (row.productionId !== productionId) {
      const original = row.originalAssetId
        ? await records.findOne(
            {
              _id: row.originalAssetId,
              ownerId: actor.uid,
              productionId: row.productionId,
              originalAssetId: null,
              state: "ready",
            },
            { session: s },
          )
        : row;
      if (
        !original ||
        !(await db.collection<RevisionDocument>("bookletRevisions").findOne(
          {
            productionId,
            ownerId: actor.uid,
            _id: { $in: original.attachments },
            assets: {
              $elemMatch: { assetId: original._id, sha256: original.sha256 },
            },
          },
          { session: s },
        ))
      )
        throw bookletMissing();
    }
    return row;
  }
  async function read(productionId: string, assetId: string) {
    const row = await c.transaction((s) => owned(productionId, assetId, s));
    let bytes: Buffer;
    if (row.storage.kind === "object") {
      const backend = store();
      if (!backend || backend.id !== row.storage.object.storeId)
        throw bookletConflict(
          "Pause: original storage configuration is unavailable.",
        );
      bytes = await backend.get(row.storage.object, {
        bytes: row.bytes,
        digest: row.sha256,
      });
    } else {
      const parts = await chunks
        .find({ assetId: row._id })
        .sort({ index: 1 })
        .limit(Math.ceil(row.bytes / PART) + 1)
        .toArray();
      if (parts.length !== Math.ceil(row.bytes / PART))
        throw bookletConflict("Retry later: the original image is incomplete.");
      bytes = Buffer.concat(
        parts.map((part, i) => {
          const b = Buffer.from(part.bytes.buffer);
          if (
            part.index !== i ||
            b.length !== Math.min(PART, row.bytes - i * PART) ||
            digest(b) !== part.sha256
          )
            throw bookletConflict(
              "Retry later: an original image part failed verification.",
            );
          return b;
        }),
      );
    }
    if (bytes.length !== row.bytes || digest(bytes) !== row.sha256)
      throw bookletConflict(
        "Retry later: the original image hash differs from the retained receipt.",
      );
    // Recheck deletion/access after storage IO.
    await c.transaction((s) => owned(productionId, assetId, s));
    return { asset: view(row), bytes };
  }

  // A width variant of one picture, made on the first request, never while a picture is
  // retained or a conversation is read. `variant` is null when the original must be
  // served: legacy Mongo-chunk storage, no object store or an object store with another
  // id, a size that is not smaller (recorded, so final), and a build or store write that
  // failed (`transient`: recorded as `failedAt` and tried again after a few minutes, and
  // the answer must not be cached as final).
  async function readVariant(
    productionId: string,
    assetId: string,
    size: BookletSize,
  ): Promise<{
    variant: { mime: string; bytes: Buffer; digest: string } | null;
    transient: boolean;
  }> {
    const original = { variant: null, transient: false } as const;
    const transient = { variant: null, transient: true } as const;
    const row = await c.transaction((s) => owned(productionId, assetId, s));
    const backend = store();
    if (
      row.storage.kind !== "object" ||
      !backend ||
      backend.id !== row.storage.object.storeId ||
      row.variants?.[size] === null
    )
      return original;
    const state = row.variants?.[size] ?? undefined;
    const recorded = state && "object" in state ? state : undefined;
    const failure = state && "failedAt" in state ? state : undefined;
    if (failure && Date.now() - failure.failedAt.getTime() < variantRetryMs)
      return transient;
    const found = async (variant: AssetVariantRecord, bytes: Buffer) => {
      // Recheck deletion/access after storage IO.
      await c.transaction((s) => owned(productionId, assetId, s));
      return {
        variant: { mime: variant.mime, bytes, digest: variant.digest },
        transient: false,
      };
    };
    if (recorded) {
      const bytes = await backend
        .get(recorded.object, recorded)
        .catch(() => null);
      // Missing or damaged: rebuilt below from the original.
      if (bytes) return found(recorded, bytes);
    }
    const object = row.storage.object;
    const made = await limited(async () => {
      const bytes = await backend.get(object, {
        bytes: row.bytes,
        digest: row.sha256,
      });
      if (bytes.length !== row.bytes || digest(bytes) !== row.sha256)
        throw bookletConflict(
          "Retry later: the original image hash differs from the retained receipt.",
        );
      try {
        const built = await buildAssetVariants(bytes, true, {
          [size]: bookletSizes[size],
        });
        return (built[size as never] as AssetVariant | undefined) ?? null;
      } catch {
        return undefined;
      }
    });
    const filter = {
      _id: row._id,
      ownerId: actor.uid,
      state: "ready" as const,
    };
    // Only the state this call read is replaced.
    const previous = recorded
      ? { [`variants.${size}.digest`]: recorded.digest }
      : failure
        ? { [`variants.${size}.failedAt`]: failure.failedAt }
        : { [`variants.${size}`]: { $exists: false } };
    const write = (value: unknown) =>
      records.updateOne(
        { ...filter, ...previous },
        { $set: { [`variants.${size}`]: value } },
      );
    const failed = async () => {
      const marked = await write({ failedAt: new Date() });
      // A damaged copy's object is no longer referenced.
      if (marked.matchedCount && recorded)
        await backend.remove(recorded.object).catch(() => undefined);
      return transient;
    };
    if (made === undefined) return failed();
    if (made === null) {
      await write(null);
      return original;
    }
    const { base64, ...facts } = made;
    const variantBytes = Buffer.from(base64!, "base64");
    const reference = {
      storeId: backend.id,
      key: backend.key(
        uuid(fingerprint([row._id, "variant", size, made.digest])),
      ),
    };
    const matches = async () => {
      const head = await backend.head(reference).catch(() => null);
      return head && head.digest === made.digest && head.bytes === made.bytes
        ? head
        : null;
    };
    let stored: ObjectReference;
    try {
      const put = () =>
        backend.put(reference.key, variantBytes, made.mime, made.digest);
      const present = await matches();
      const versionId = present
        ? present.versionId
        : (
            await put().catch(async () => {
              const winner = await matches();
              if (winner) return winner;
              await backend.remove(reference);
              return put();
            })
          ).versionId;
      stored = { ...reference, ...(versionId ? { versionId } : {}) };
    } catch {
      return failed();
    }
    const record: AssetVariantRecord = { ...facts, object: stored };
    const recordedNow = await write(record);
    if (recordedNow.matchedCount) {
      // The rebuilt copy sits under another key (a different digest): the old
      // object is no longer referenced.
      if (recorded && recorded.object.key !== stored.key)
        await backend.remove(recorded.object).catch(() => undefined);
    } else {
      const now = await records.findOne(filter, {
        projection: { [`variants.${size}`]: 1 },
      });
      const winner = now?.variants?.[size];
      // The picture was removed, or another call recorded another copy first: the
      // object just written is unused. (The same key is the winner's own; keep it.)
      if (
        !now ||
        !(winner && "object" in winner && winner.object.key === stored.key)
      )
        await backend.remove(stored).catch(() => undefined);
    }
    return found(record, variantBytes);
  }
  async function retain(
    productionId: string,
    raw: {
      operationId: string;
      outputKey: string;
      sha256: string;
      mime: string;
    },
    bytes: Buffer,
    originalAssetId: string | null = null,
  ) {
    const input = z
      .strictObject({
        operationId: id,
        outputKey: id,
        sha256: hash,
        mime: z.enum(["image/png", "image/jpeg", "image/webp"]),
      })
      .parse(raw);
    if (
      !bytes.length ||
      bytes.length > maxBytes ||
      digest(bytes) !== input.sha256
    )
      throw bookletConflict(
        "Complete original bytes and their correct hash are required.",
      );
    if (
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ) {
      for (let offset = 8; offset + 12 <= bytes.length;) {
        const length = bytes.readUInt32BE(offset);
        const type = bytes.toString("ascii", offset + 4, offset + 8);
        if (length > bytes.length - offset - 12 || type === "acTL")
          throw bookletConflict("Use a complete single-frame original image.");
        offset += length + 12;
        if (type === "IEND") break;
      }
    }
    const image = sharp(bytes, {
      animated: true,
      failOn: "warning",
      limitInputPixels: maxPixels,
    });
    const meta = await image.metadata();
    if (
      !meta.width ||
      !meta.height ||
      (meta.pages ?? 1) !== 1 ||
      `image/${meta.format}` !== input.mime
    )
      throw bookletConflict(
        `Request a supported picture: the provider returned ${String(meta.format ?? "an unknown format")} ${meta.width ?? "?"}x${meta.height ?? "?"}` +
          `${(meta.pages ?? 1) !== 1 ? ` with ${meta.pages} frames` : ""}, not ${input.mime}.`,
      );
    // Decode for validation, but persist the original buffer, including metadata.
    await image.clone().raw().toBuffer();
    const assetId = fingerprint([
      actor.uid,
      productionId,
      input.operationId,
      input.outputKey,
      originalAssetId,
    ]);
    const inputHash = fingerprint({
      input,
      bytes: bytes.length,
      originalAssetId,
    });
    const backend = store();
    const receipt = await c.transaction(async (s) => {
      const p = await ownedProduction(productionId, s);
      const prior = await records.findOne({ _id: assetId }, { session: s });
      if (prior) {
        if (prior.inputHash !== inputHash)
          throw bookletConflict(
            "Use a new asset key for different bytes or metadata: this key held other content.",
          );
        return prior;
      }
      let operation: Pick<Generation, "_id" | "sources">;
      if (options.documentVersion === 2) {
        const work = await db.collection<WorkV2>("bookletWork").findOne(
          {
            ownerId: actor.uid,
            productionId,
            callId: input.operationId,
            service: "image-executor",
            operation: "generate",
            category: "paidImage",
            status: { $in: ["succeeded", "partial"] },
          },
          { session: s },
        );
        const result = z
          .object({
            items: z
              .array(
                z.object({ outputs: z.array(z.object({ outputKey: id })) }),
              )
              .length(1),
          })
          .safeParse(work?.resultPayload);
        const request = z
          .object({
            items: z
              .array(
                z.object({
                  input: z.object({
                    prepared: z.object({
                      settings: z.object({
                        count: z.number().int().min(1).max(10),
                        format: z.enum(["png", "jpeg", "webp"]),
                        canvas: z.object({
                          width: z.number().int().positive(),
                          height: z.number().int().positive(),
                        }),
                      }),
                    }),
                  }),
                }),
              )
              .length(1),
          })
          .safeParse(work?.requestPayload);
        if (
          !work ||
          !(await hasTrustedResult(db, work, s)) ||
          !result.success ||
          !request.success ||
          result.data.items[0].outputs.length >
            request.data.items[0].input.prepared.settings.count ||
          (!originalAssetId &&
            result.data.items[0].outputs.filter(
              (output) => output.outputKey === input.outputKey,
            ).length !== 1)
        )
          throw bookletConflict(
            "Wait for an observed image output: original retention requires one.",
          );
        const canvas = request.data.items[0].input.prepared.settings.canvas;
        if (
          !originalAssetId &&
          (meta.width !== canvas.width || meta.height !== canvas.height)
        )
          throw bookletConflict(
            "Keep the exact prepared dimensions without resizing: the original's differ from the prepared request.",
          );
        if (
          !originalAssetId &&
          input.mime !==
            `image/${request.data.items[0].input.prepared.settings.format}`
        )
          throw bookletConflict(
            "Keep the exact prepared format: the original's format differs from the prepared request.",
          );
        operation = {
          _id: work.callId,
          sources: work.sources.map(
            ({ artifactId, revisionId, contentHash }) => ({
              artifactId,
              revisionId,
              sha256: contentHash,
            }),
          ),
        };
      } else {
        if (!originalAssetId) await c.entitled(p, s);
        const generation = await db
          .collection<Generation>("bookletGenerations")
          .findOne(
            { _id: input.operationId, productionId, ownerId: actor.uid },
            { session: s },
          );
        if (
          !generation ||
          (!originalAssetId &&
            !["authorized", "unknown"].includes(generation.state))
        )
          throw bookletConflict(
            "Pause: an authorized generation receipt is required.",
          );
        operation = generation;
      }
      if (
        options.documentVersion !== 2 &&
        !originalAssetId &&
        (await records.findOne(
          {
            productionId,
            operationId: input.operationId,
            originalAssetId: null,
          },
          { session: s },
        ))
      )
        throw bookletConflict(
          "Use the retained receipt: the generation already has a retained original.",
        );
      if (originalAssetId) {
        const original = await owned(productionId, originalAssetId, s);
        if (original.operationId !== operation._id || original.originalAssetId)
          throw bookletConflict(
            "Cite the generation's original: the derivative does not identify it.",
          );
      }
      const row: BookletAsset = {
        _id: assetId,
        documentVersion: 1,
        ownerId: actor.uid,
        productionId,
        operationId: operation._id,
        outputKey: input.outputKey,
        inputHash,
        sha256: input.sha256,
        bytes: bytes.length,
        mime: input.mime,
        width: meta.width!,
        height: meta.height!,
        state: "staging",
        storage: backend
          ? {
              kind: "object",
              object: { storeId: backend.id, key: backend.key(randomUUID()) },
            }
          : { kind: "mongo" },
        sourceRevisions: operation.sources,
        originalAssetId,
        attachments: [],
        fence: 0,
        createdAt: new Date(),
      };
      await records.insertOne(row, { session: s });
      return row;
    });
    if (receipt.state === "ready") return view(receipt);
    if (receipt.storage.kind === "object") {
      if (!backend || backend.id !== receipt.storage.object.storeId)
        throw bookletConflict("Pause: retained storage configuration changed.");
      // Same immutable key and same verified bytes make uncertain writes retryable: the
      // put refuses to overwrite an object an earlier attempt stored, so only a refused or
      // uncertain put is confirmed by the stored object's size and digest, without
      // downloading it again (#64, P7 real journey 2: two HEADs per picture saved).
      let put = false;
      try {
        await backend.put(
          receipt.storage.object.key,
          bytes,
          receipt.mime,
          receipt.sha256,
        );
        put = true;
      } catch {
        // Read below: an earlier attempt may already have stored it.
      }
      const stored = put ? null : await backend.head(receipt.storage.object);
      if (
        !put &&
        (!stored ||
          stored.bytes !== receipt.bytes ||
          stored.digest !== receipt.sha256)
      )
        throw bookletConflict("Retry later: the original was not stored.");
    } else {
      for (
        let offset = 0, index = 0;
        offset < bytes.length;
        offset += PART, index++
      ) {
        const part = bytes.subarray(offset, offset + PART);
        await chunks.updateOne(
          { _id: fingerprint([assetId, index]) },
          {
            $setOnInsert: {
              assetId,
              index,
              sha256: digest(part),
              bytes: new Binary(part),
            },
          },
          { upsert: true },
        );
      }
      // Every part is acknowledged; count them rather than read the bytes back.
      if (
        (await chunks.countDocuments({ assetId })) !==
        Math.ceil(bytes.length / PART)
      )
        throw bookletConflict("Retry later: the original image is incomplete.");
    }
    await c.transaction(async (s) => {
      await ownedProduction(productionId, s);
      // Only the staged row this call read may become ready: the sweeper moves the
      // fence before it removes an unfinished original, so an overlapping retry
      // fails here and starts again instead of leaving a ready row without its object.
      const marked = await records.updateOne(
        { _id: assetId, inputHash, state: "staging", fence: receipt.fence },
        { $set: { state: "ready" }, $inc: { fence: 1 } },
        { session: s },
      );
      if (!marked.matchedCount) {
        // An identical call that finished first is the same receipt.
        const now = await records.findOne(
          { _id: assetId, inputHash, state: "ready" },
          { session: s },
        );
        if (!now)
          throw bookletConflict("Retry later: the original was not stored.");
      }
    });
    return view(receipt);
  }
  return {
    /** The receipt of a retained original, without reading its bytes. */
    view: (row: BookletAsset) => view(row),
    retainOriginal: (
      productionId: string,
      input: Parameters<typeof retain>[1],
      bytes: Buffer,
    ) => retain(productionId, input, bytes),
    read,
    readVariant,
    async readChunk(
      productionId: string,
      assetId: string,
      offset: number,
      expectedHash?: string,
    ) {
      const row = await c.transaction((s) => owned(productionId, assetId, s));
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > row.bytes ||
        (expectedHash && expectedHash !== row.sha256) ||
        (offset > 0 && !expectedHash)
      )
        throw bookletConflict(
          "Restart the read: the document changed or the offset is invalid.",
        );
      if (
        row.storage.kind === "object" &&
        store()?.id !== row.storage.object.storeId
      )
        throw bookletConflict(
          "Pause: original storage configuration is unavailable.",
        );
      let cache = readCaches.get(db.client);
      if (!cache) {
        cache = new Map();
        readCaches.set(db.client, cache);
      }
      const now = Date.now();
      for (const [key, entry] of cache)
        if (entry.expiresAt <= now) cache.delete(key);
      const key = fingerprint([
        db.databaseName,
        row._id,
        row.sha256,
        row.bytes,
        row.storage,
      ]);
      let entry = cache.get(key);
      if (!entry) {
        // Existing full read verifies complete bytes before any chunk is exposed.
        const verified = await read(productionId, assetId);
        if (
          verified.asset.sha256 !== row.sha256 ||
          verified.asset.bytes !== row.bytes
        )
          throw bookletConflict(
            "Restart the read: the original changed during it.",
          );
        entry = { bytes: Buffer.from(verified.bytes), expiresAt: 0 };
      }
      cache.delete(key);
      let retained = [...cache.values()].reduce(
        (sum, item) => sum + item.bytes.length,
        0,
      );
      while (
        cache.size &&
        (retained + entry.bytes.length > READ_CACHE_BYTES || cache.size >= 32)
      ) {
        const oldest = cache.keys().next().value!;
        retained -= cache.get(oldest)!.bytes.length;
        cache.delete(oldest);
      }
      entry.expiresAt = Date.now() + READ_CACHE_IDLE_MS;
      if (entry.bytes.length <= READ_CACHE_BYTES) cache.set(key, entry);
      // A warm cache must not preserve deleted-book or revoked-account access.
      await c.transaction((s) => owned(productionId, assetId, s));
      const end = Math.min(row.bytes, offset + READ_CHUNK);
      return {
        sha256: row.sha256,
        bytes: row.bytes,
        offset,
        nextOffset: end < row.bytes ? end : null,
        data: entry.bytes.subarray(offset, end).toString("base64"),
      };
    },
    async reviewerInputs(productionId: string, revisionId: string) {
      const revision = await c.transaction(async (s) => {
        const p = await c.owned(productionId, s);
        const revision = await c.revision(p, revisionId, s);
        if (
          !["reference", "page-image"].includes(revision.kind) ||
          revision.assets.length !== 1
        )
          throw bookletConflict(
            "Select one original image revision: a visual review requires it.",
          );
        if (
          c.artifact(p, revision.artifactId).artifact.currentRevisionId !==
          revisionId
        )
          throw bookletConflict("Review target changed.");
        return revision;
      });
      const original = await read(productionId, revision.assets[0].assetId);
      if (
        original.asset.sha256 !== revision.assets[0].sha256 ||
        original.asset.originalAssetId
      )
        throw bookletConflict(
          "Cite the original as the reviewer target: this is not it.",
        );
      const sources = await c.transaction(async (s) => {
        const p = await c.owned(productionId, s);
        const values = [];
        for (const source of revision.sources) {
          const local = await db
            .collection<RevisionDocument>("bookletRevisions")
            .findOne(
              {
                _id: source.revisionId,
                productionId,
                ownerId: actor.uid,
              },
              { session: s },
            );
          const row = local
            ? await c.revision(p, source.revisionId, s)
            : await resolveReusedSource(db, p, source.revisionId, s);
          const artifact = local
            ? c.artifact(p, source.artifactId).artifact
            : null;
          if (
            row.contentHash !== source.sha256 ||
            (artifact &&
              (artifact.acceptedRevisionId !== row._id ||
                artifact.currentRevisionId !== row._id))
          )
            throw bookletConflict(
              "Read the context again: the reviewer sources are no longer approved.",
            );
          values.push({
            identity: source,
            content: row.content,
            assets: row.assets,
          });
        }
        return values;
      });
      const referenceImages = [];
      let bytes = original.bytes.length;
      for (const source of sources)
        for (const identity of source.assets) {
          const row = await c.transaction((s) =>
            owned(productionId, identity.assetId, s),
          );
          bytes += row.bytes;
          if (bytes > maxBytes)
            throw bookletConflict(
              "Reduce the reviewer image inputs: they exceed the bounded transfer limit.",
            );
          const image = await read(productionId, identity.assetId);
          if (
            image.asset.sha256 !== identity.sha256 ||
            image.asset.originalAssetId
          )
            throw bookletConflict(
              "Cite the approved original as the reviewer source: this is not it.",
            );
          referenceImages.push({
            revisionId: source.identity.revisionId,
            ...image,
          });
        }
      return {
        target: {
          artifactId: revision.artifactId,
          revisionId: revision._id,
          sha256: revision.contentHash,
        },
        original,
        sources,
        referenceImages,
      };
    },
    async derivative(productionId: string, assetId: string, width = 512) {
      z.number().int().min(64).max(2048).parse(width);
      const original = await read(productionId, assetId);
      if (original.asset.originalAssetId)
        throw bookletConflict(
          "Cite the original, not a derivative: a derivative cannot be used as an original.",
        );
      const row = await c.transaction((s) => owned(productionId, assetId, s));
      const bytes = await sharp(original.bytes)
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .webp()
        .toBuffer();
      return retain(
        row.productionId,
        {
          operationId: row.operationId,
          outputKey: `display-v1-${width}`,
          sha256: digest(bytes),
          mime: "image/webp",
        },
        bytes,
        assetId,
      );
    },
    async references(productionId: string, operationId: string) {
      const references = await c.transaction(async (s) => {
        const p = await c.owned(productionId, s);
        await c.entitled(p, s);
        const operation = await db
          .collection<Generation>("bookletGenerations")
          .findOne(
            {
              _id: operationId,
              productionId,
              ownerId: actor.uid,
              state: "authorized",
            },
            { session: s },
          );
        if (!operation) throw bookletMissing();
        const result: {
          revisionId: string;
          assetId: string;
          sha256: string;
        }[] = [];
        let totalBytes = 0;
        for (const source of operation.sources) {
          const row = await c.revision(p, source.revisionId, s);
          const entry = c.artifact(p, source.artifactId).artifact;
          if (
            row.contentHash !== source.sha256 ||
            entry.acceptedRevisionId !== row._id ||
            entry.currentRevisionId !== row._id
          )
            throw bookletConflict(
              "Read the context again: the reference approval changed.",
            );
          for (const asset of row.assets) {
            const retained = await owned(productionId, asset.assetId, s);
            if (
              retained.originalAssetId ||
              retained.sha256 !== asset.sha256 ||
              !retained.attachments.includes(row._id)
            )
              throw bookletConflict(
                "Pause: the approved original reference is unavailable.",
              );
            totalBytes += retained.bytes;
            if (totalBytes > maxBytes)
              throw bookletConflict(
                "Reduce the reference images: they exceed the bounded transfer limit.",
              );
            result.push({
              revisionId: row._id,
              assetId: retained._id,
              sha256: retained.sha256,
            });
          }
        }
        return result;
      });
      const result = [];
      for (const ref of references)
        result.push({ ...ref, ...(await read(productionId, ref.assetId)) });
      return result;
    },
  };
}
