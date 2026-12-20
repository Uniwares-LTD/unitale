import "server-only";
import { createHash } from "node:crypto";
import sharp from "sharp";
import type { ObjectReference } from "./object-store";

// Display copies of a normalized result image. The original PNG stays the
// reference; variants are smaller WebP renditions for lists and viewers.
export const assetSizes = {
  thumb: { width: 400, quality: 72 },
  preview: { width: 1280, quality: 80 },
} as const;
export type AssetSize = keyof typeof assetSizes;
export type AssetVariant = {
  mime: "image/webp";
  bytes: number;
  digest: string;
  width: number;
  height: number;
  // Legacy bytes kept on the record; with a private store the bytes are an
  // object instead and only this reference stays in Mongo.
  base64?: string;
  object?: ObjectReference;
};
export type AssetVariants = Partial<Record<AssetSize, AssetVariant>>;

// The stored objects of an asset's variants. Variant keys derive from the asset id,
// the size and the variant's digest, so the digest is needed to name them; the store
// has no prefix listing, and the recorded references are therefore the list. Only a
// variant recorded on the asset is known: one written and never recorded is removed by
// the code that wrote it when its record fails (a rebuild or `ensureAssetVariants`).
export function variantReferences(variants?: AssetVariants | null) {
  return Object.values(variants ?? {}).flatMap((variant) =>
    variant?.object ? [variant.object] : [],
  );
}

// The references once each, by store, key and version.
export function uniqueReferences(references: ObjectReference[]) {
  return [
    ...new Map(
      references.map((reference) => [
        `${reference.storeId}\n${reference.key}\n${reference.versionId ?? ""}`,
        reference,
      ]),
    ).values(),
  ];
}

// Input is already validated and normalized. A size is omitted when it would
// not be smaller than the original; callers then serve the original.
export async function buildAssetVariants(original: Buffer, keepBytes = true) {
  const variants: AssetVariants = {};
  for (const [size, { width, quality }] of Object.entries(assetSizes)) {
    const { data, info } = await sharp(original)
      .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
      .webp({ quality, effort: 4 })
      .toBuffer({ resolveWithObject: true });
    if (data.length >= original.length) continue;
    variants[size as AssetSize] = {
      mime: "image/webp",
      bytes: data.length,
      digest: createHash("sha256").update(data).digest("hex"),
      width: info.width,
      height: info.height,
      ...(keepBytes ? { base64: data.toString("base64") } : {}),
    };
  }
  return variants;
}
