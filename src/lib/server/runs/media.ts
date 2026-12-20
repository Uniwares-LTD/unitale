import type { Document } from "mongodb";
import "server-only";
import { createHash } from "node:crypto";
import type { Db, ClientSession } from "mongodb";
import { AppError } from "@/lib/auth-policy";
import { parseAssetConfig } from "@/lib/config/assets";
import { parseResult } from "@/lib/contracts/runs";
import { cardRegistry } from "@/lib/runs/cards";
import { limits } from "@/lib/limits";
import { validatedImage } from "./image";
import { configuredObjectStore, type ObjectReference } from "./object-store";
import { aiJobs, fingerprint, type AiJob } from "../ai/jobs";
import type { ProviderExecution } from "../ai/types";
import { providerImages, downloadProviderImage } from "./provider-images";
import { renewProviderImage } from "./image-renewal";
import {
  buildAssetVariants,
  type AssetSize,
  type AssetVariant,
  type AssetVariants,
  variantReferences,
} from "./asset-variants";

export type RunAsset = {
  _id: string;
  uid: string;
  logicalId: string;
  jobId: string;
  name: string;
  mime: string;
  bytes: number;
  digest: string;
  base64?: string;
  object?: ObjectReference;
  // Present once display variants were generated; a missing size means the
  // original is already as small as that variant would be.
  variants?: AssetVariants;
  status: "staged" | "ready";
  createdAt: Date;
};
export function uuid(hash: string) {
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
export async function prepareResult(
  db: Db,
  job: AiJob,
  execution: ProviderExecution,
  progress?: () => Promise<void>,
) {
  if (!job.run) return;
  const result = parseResult(execution.outputs);
  const config = parseAssetConfig(process.env);
  const ids = new Map<string, string>();
  const files = providerImages(execution.outputs);
  if (
    files.length &&
    (job.binding.mode !== "live" || result.outcome !== "success")
  )
    throw new AppError("INVALID_RESULT", "Unexpected generated image output.");
  if (result.images.length + files.length > limits.runImages)
    throw new AppError("INVALID_RESULT", "Too many generated images.");
  const images = [
    ...result.images.map((image) => ({ ...image, file: null })),
    ...files.map((file) => ({
      id: file.related_id,
      name: "Generated image",
      base64: "",
      file,
    })),
  ];
  for (const image of images) {
    await progress?.();
    if (ids.has(image.id))
      throw new AppError("INVALID_RESULT", "Duplicate generated image.");
    const id = uuid(fingerprint([job._id, image.id]));
    ids.set(image.id, id);
    const collection = db.collection<RunAsset>("runAssets");
    const prior = await collection.findOne({ _id: id });
    if (image.file && prior) {
      if (prior.uid !== job.uid || prior.jobId !== job._id)
        throw new AppError("INVALID_RESULT", "Result image ownership changed.");
      continue;
    }
    // Evidence already holds a link instead of the embedded image.
    if (!image.file && !image.base64 && prior) {
      if (prior.uid !== job.uid || prior.jobId !== job._id)
        throw new AppError("INVALID_RESULT", "Result image ownership changed.");
      continue;
    }
    let base64 = image.base64;
    if (image.file) {
      const download = (file: typeof image.file) =>
        downloadProviderImage(
          file!,
          process.env.DIFY_BASE_URL!,
          job.run!.imageBytes,
        );
      let bytes: Buffer;
      try {
        bytes = await download(image.file);
      } catch (error) {
        if (
          !(error instanceof AppError) ||
          error.code !== "PROVIDER_IMAGE_EXPIRED"
        )
          throw error;
        bytes = await download(await renewProviderImage(job, image.file));
      }
      base64 = bytes.toString("base64");
    }
    const normalized = await validatedImage(
      base64,
      job.run.imageBytes,
      job.run.imagePixels,
    );
    const digest = createHash("sha256").update(normalized.bytes).digest("hex");
    if (prior) {
      if (prior.digest !== digest || prior.uid !== job.uid)
        throw new AppError("INVALID_RESULT", "Result image changed.");
      continue;
    }
    const asset: RunAsset = {
      _id: id,
      uid: job.uid,
      logicalId: job.run.logicalId,
      jobId: job._id,
      name: image.name,
      mime: normalized.mime,
      bytes: normalized.bytes.length,
      digest,
      // A variant failure never fails the result; the original is served.
      variants: await generateVariants(id, normalized.bytes).catch(() => ({})),
      status: "staged",
      createdAt: new Date(),
    };
    const store = configuredObjectStore(config);
    if (!store) asset.base64 = normalized.bytes.toString("base64");
    else {
      const key = store.key(id);
      // Record intent before external writes. Conditional put/head make retries safe.
      await db
        .collection<Document & { _id: string }>("runAssetStages")
        .updateOne(
          { _id: id },
          {
            $setOnInsert: {
              uid: job.uid,
              jobId: job._id,
              key,
              digest,
              bytes: asset.bytes,
              storeId: store.id,
              state: "uploading",
              createdAt: new Date(),
            },
          },
          { upsert: true },
        );
      const existing = await store.head({ storeId: store.id, key });
      if (
        existing &&
        (existing.digest !== digest || existing.bytes !== asset.bytes)
      )
        throw new AppError("INVALID_RESULT", "Stored result changed.");
      asset.object = existing
        ? {
            storeId: store.id,
            key,
            ...(existing.versionId ? { versionId: existing.versionId } : {}),
          }
        : await store.put(key, normalized.bytes, normalized.mime, digest);
    }
    await collection.updateOne(
      { _id: id },
      { $setOnInsert: asset },
      { upsert: true },
    );
  }
  const cards = result.cards.map((card) => {
    const content = structuredClone(card.content);
    if (content.type === "gallery") {
      const data = content.data as {
        items: { assetId: string; label: string }[];
      };
      for (const item of data.items)
        item.assetId = ids.get(item.assetId) ?? item.assetId;
    }
    return { ...card, content };
  });
  for (const card of cards)
    for (const id of cardRegistry
      .get(card.content.type, card.content.version)
      .assets(card.content.data)) {
      if (
        !(await db
          .collection<RunAsset>("runAssets")
          .findOne({ _id: id, uid: job.uid, logicalId: job.run.logicalId }))
      )
        throw new AppError(
          "INVALID_RESULT",
          "An image is unavailable for this run.",
        );
    }
  const safe = {
    ...result,
    images: images.map((image) => ({
      id: ids.get(image.id)!,
      name: image.name,
    })),
    cards,
  };
  await db
    .collection<{ _id: string; uid: string; result: typeof safe }>("runResults")
    .updateOne(
      { _id: job._id },
      { $setOnInsert: { uid: job.uid, result: safe } },
      { upsert: true },
    );
}
// With a private object store the embedded provider images are replaced in the
// Run evidence by the digest of, and a link to, the stored copy.
export async function replaceEvidenceImages(
  db: Db,
  job: AiJob,
  session: ClientSession,
) {
  if (!configuredObjectStore(parseAssetConfig(process.env))) return;
  const current = await aiJobs(db).findOne(
    { _id: job._id, uid: job.uid },
    { session, projection: { "execution.outputs": 1 } },
  );
  const outputs = current?.execution?.outputs;
  if (!outputs) return;
  const key =
    "result" in outputs
      ? "result"
      : Object.keys(outputs).length === 1 && "draft_result" in outputs
        ? "draft_result"
        : null;
  if (!key) return;
  const embedded = outputs[key];
  let envelope: unknown = embedded;
  if (typeof embedded === "string") {
    try {
      envelope = JSON.parse(embedded);
    } catch {
      return;
    }
  }
  const images =
    envelope && typeof envelope === "object" && "images" in envelope
      ? (envelope as { images: unknown }).images
      : null;
  if (!Array.isArray(images) || !images.some((image) => image?.base64)) return;
  const stored = new Map(
    (
      await db
        .collection<RunAsset>("runAssets")
        .find({ jobId: job._id, uid: job.uid })
        .project<{ _id: string; digest: string }>({ digest: 1 })
        .toArray()
    ).map((asset) => [asset._id, asset.digest]),
  );
  const replaced = images.map((image) => {
    if (!image || typeof image !== "object" || !image.base64) return image;
    const assetId = uuid(fingerprint([job._id, String(image.id)]));
    const sha256 = stored.get(assetId);
    // An image without a stored copy keeps its embedded form.
    return sha256 ? { ...image, base64: "", sha256, assetId } : image;
  });
  const next = { ...(envelope as object), images: replaced };
  await aiJobs(db).updateOne(
    { _id: job._id, uid: job.uid },
    {
      $set: {
        [`execution.outputs.${key}`]:
          typeof embedded === "string" ? JSON.stringify(next) : next,
      },
    },
    { session },
  );
}
export async function attachResult(db: Db, job: AiJob, session: ClientSession) {
  if (!job.run) return;
  await db
    .collection<RunAsset>("runAssets")
    .updateMany(
      { jobId: job._id, uid: job.uid },
      { $set: { status: "ready" } },
      { session },
    );
  await db
    .collection("runAssetStages")
    .updateMany(
      { jobId: job._id },
      { $set: { state: "published" } },
      { session },
    );
  await replaceEvidenceImages(db, job, session);
  const { queueResultApplication } = await import("../domain-results");
  const current = await aiJobs(db).findOne(
    { _id: job._id, uid: job.uid },
    { session },
  );
  if (
    current?.execution?.status === "succeeded" &&
    parseResult(current.execution.outputs).outcome === "success"
  )
    await queueResultApplication(db, job, session);
}
// Owned, ready assets: Run results first, then saved product copies.
const assetSources = [
  { collection: "runAssets", filter: { status: "ready" } },
  {
    collection: "productAssets",
    filter: { state: "ready", "references.0": { $exists: true } },
  },
] as const;
async function findRunAsset(
  db: Db,
  uid: string,
  id: string,
  projection?: Document,
) {
  for (const source of assetSources) {
    const asset = await db
      .collection<RunAsset>(source.collection)
      .findOne({ _id: id, uid, ...source.filter }, { projection });
    if (asset) return { asset, collection: source.collection };
  }
  throw new AppError("ASSET_NOT_FOUND", "Image unavailable.", 404);
}
// The verified original bytes of an asset document that includes its payload.
export async function readOriginalAsset(asset: RunAsset) {
  let bytes: Buffer;
  if (asset.base64) bytes = Buffer.from(asset.base64, "base64");
  else {
    const store = configuredObjectStore(parseAssetConfig(process.env));
    if (!store || !asset.object)
      throw new AppError(
        "ASSET_UNAVAILABLE",
        "Image storage unavailable.",
        503,
      );
    bytes = await store.get(asset.object, asset);
  }
  if (
    bytes.length !== asset.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== asset.digest
  )
    throw new AppError("ASSET_UNAVAILABLE", "Image unavailable.", 503);
  return bytes;
}
// Lazy generation decodes full images; keep it bounded per process.
let generating = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>) {
  // A released slot passes directly to the oldest waiter, so a new caller
  // cannot take it in between and exceed the limit.
  if (generating >= 2)
    await new Promise<void>((resolve) => waiting.push(resolve));
  else generating++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else generating--;
  }
}
// With a private store each variant is its own object under a key derived from
// the asset and the variant digest; Mongo keeps only facts and the reference.
// Without one (legacy) the bytes stay on the record.
async function generateVariants(
  assetId: string,
  original: Buffer,
  // Receives the freshly built bytes of every size, stored or not.
  built?: Partial<Record<AssetSize, Buffer>>,
) {
  const store = configuredObjectStore(parseAssetConfig(process.env));
  const variants = await buildAssetVariants(original, true);
  const stored: AssetVariants = {};
  for (const [size, variant] of Object.entries(variants) as [
    AssetSize,
    AssetVariant,
  ][]) {
    const { base64, ...facts } = variant;
    const bytes = Buffer.from(base64!, "base64");
    if (built) built[size] = bytes;
    if (!store) {
      stored[size] = variant;
      continue;
    }
    const reference = {
      storeId: store.id,
      key: store.key(
        uuid(fingerprint([assetId, "variant", size, variant.digest])),
      ),
    };
    const matches = async () => {
      const found = await store.head(reference).catch(() => null);
      return !!found &&
        found.digest === variant.digest &&
        found.bytes === variant.bytes
        ? found
        : null;
    };
    try {
      const put = () =>
        store.put(reference.key, bytes, variant.mime, variant.digest);
      const present = await matches();
      const versionId = present
        ? present.versionId
        : (
            await put().catch(async () => {
              // A concurrent writer may have won, or a damaged object sits here.
              const winner = await matches();
              if (winner) return winner;
              await store.remove(reference);
              return put();
            })
          ).versionId;
      stored[size] = {
        ...facts,
        object: { ...reference, ...(versionId ? { versionId } : {}) },
      };
    } catch {
      // This size stays unrecorded (the original is served for it); the
      // other sizes are kept.
    }
  }
  return stored;
}
// Generates and stores missing variants once. A processing failure is
// recorded as no variants, so the original is served without retrying.
export async function ensureAssetVariants(
  db: Db,
  collection: (typeof assetSources)[number]["collection"],
  asset: RunAsset,
) {
  if (asset.variants) return asset.variants;
  const original = await readOriginalAsset(asset);
  const variants = await limited(() =>
    generateVariants(asset._id, original),
  ).catch((): AssetVariants => ({}));
  // Only a still-ready, still-owned asset receives variants, so generation
  // racing a deletion never writes image data back onto a removed record.
  const source = assetSources.find((entry) => entry.collection === collection)!;
  const recorded = await db.collection<RunAsset>(collection).updateOne(
    {
      _id: asset._id,
      uid: asset.uid,
      ...source.filter,
      variants: { $exists: false },
    },
    { $set: { variants } },
  );
  // A deletion scheduled meanwhile: the objects just written have no record.
  if (
    !recorded.matchedCount &&
    // Variants another call recorded first share these keys: keep them.
    !(await db
      .collection<RunAsset>(collection)
      .findOne(
        { _id: asset._id, uid: asset.uid, ...source.filter },
        { projection: { _id: 1 } },
      ))
  ) {
    const store = configuredObjectStore(parseAssetConfig(process.env));
    for (const reference of variantReferences(variants))
      await store?.remove(reference).catch(() => undefined);
  }
  return variants;
}
export async function runAssetDigest(
  db: Db,
  uid: string,
  id: string,
  size: AssetSize | "original",
) {
  const { asset } = await findRunAsset(db, uid, id, {
    base64: 0,
    "variants.thumb.base64": 0,
    "variants.preview.base64": 0,
  });
  if (size === "original") return asset.digest;
  if (!asset.variants) return undefined;
  return asset.variants[size]?.digest ?? asset.digest;
}
export async function readRunAsset(
  db: Db,
  uid: string,
  id: string,
  size: AssetSize | "original" = "original",
) {
  if (size !== "original") {
    // Variant reads never load the large original payload.
    const other = size === "thumb" ? "preview" : "thumb";
    const found = await findRunAsset(db, uid, id, {
      base64: 0,
      [`variants.${other}`]: 0,
    });
    let variants = found.asset.variants;
    if (!variants) {
      const { asset } = await findRunAsset(db, uid, id);
      variants = await ensureAssetVariants(db, found.collection, asset);
    }
    const variant = variants?.[size];
    if (variant?.base64) {
      const bytes = Buffer.from(variant.base64, "base64");
      if (
        bytes.length === variant.bytes &&
        createHash("sha256").update(bytes).digest("hex") === variant.digest
      )
        return { bytes, mime: variant.mime, digest: variant.digest };
    } else if (variant) {
      const store = configuredObjectStore(parseAssetConfig(process.env));
      if (store && variant.object)
        try {
          const bytes = await store.get(variant.object, variant);
          return { bytes, mime: variant.mime, digest: variant.digest };
        } catch {
          /* Missing or damaged: rebuild below. */
        }
      // Rebuild from the original, store it again and record the new facts so
      // the digest served always matches the recorded one.
      const { asset } = await findRunAsset(db, uid, id, { variants: 0 });
      const bytesBySize: Partial<Record<AssetSize, Buffer>> = {};
      const rebuilt = (
        await limited(async () =>
          generateVariants(
            asset._id,
            await readOriginalAsset(asset),
            bytesBySize,
          ),
        ).catch((): AssetVariants => ({}))
      )[size];
      const fresh = bytesBySize[size];
      if (rebuilt && fresh) {
        const source = assetSources.find(
          (entry) => entry.collection === found.collection,
        )!;
        // Recorded only while the asset is still ready and owned; otherwise
        // the object just written is removed again.
        const recorded = await db
          .collection<RunAsset>(found.collection)
          .updateOne(
            { _id: asset._id, uid, ...source.filter },
            { $set: { [`variants.${size}`]: rebuilt } },
          );
        if (!recorded.matchedCount && rebuilt.object)
          await configuredObjectStore(parseAssetConfig(process.env))
            ?.remove(rebuilt.object)
            .catch(() => undefined);
        return { bytes: fresh, mime: rebuilt.mime, digest: rebuilt.digest };
      }
      // Storing failed: serve the rebuilt bytes for this request only.
      if (fresh)
        return {
          bytes: fresh,
          mime: "image/webp",
          digest: createHash("sha256").update(fresh).digest("hex"),
        };
    }
  }
  const { asset } = await findRunAsset(db, uid, id, { variants: 0 });
  return {
    bytes: await readOriginalAsset(asset),
    mime: asset.mime,
    digest: asset.digest,
  };
}
