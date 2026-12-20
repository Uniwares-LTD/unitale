import "server-only";
import type { Db, Document } from "mongodb";
import { parseAssetConfig } from "@/lib/config/assets";
import { configuredObjectStore, type ObjectReference } from "./object-store";

export async function processOneAssetDeletion(db: Db) {
  const now = new Date();
  const stages = db.collection<Document & { _id: string }>("runAssetStages");
  const token = crypto.randomUUID();
  const stage = await stages.findOneAndUpdate(
    { state: "deleting", nextDeleteAt: { $lte: now } },
    {
      $set: {
        deleteLease: token,
        nextDeleteAt: new Date(now.getTime() + 180000),
      },
    },
    { returnDocument: "after" },
  );
  if (!stage) return false;
  try {
    if (
      stage.productAssetId &&
      !(await db
        .collection<import("./assets").ProductAsset>("productAssets")
        .findOne({
          _id: stage.productAssetId,
          uid: stage.uid,
          state: "deleting",
          references: { $size: 0 },
        }))
    )
      throw new Error("Product reference changed");
    const config = parseAssetConfig(process.env);
    const store = configuredObjectStore(config);
    if (!store) throw new Error("Storage unavailable");
    // The variants' objects recorded when the deletion was scheduled. Removing a
    // missing object succeeds, so a retry after a failure finishes what is left.
    const variants = (stage.variantObjects ?? []) as ObjectReference[];
    if (
      stage.storeId !== store.id ||
      variants.some((variant) => variant.storeId !== store.id)
    )
      throw new Error("Storage changed");
    const reference = {
      storeId: stage.storeId,
      key: stage.key,
      ...(stage.versionId ? { versionId: stage.versionId } : {}),
    };
    const existing = await store.head(reference);
    if (
      existing &&
      (existing.digest !== stage.digest || existing.bytes !== stage.bytes)
    )
      throw new Error("Stored object changed");
    await store.remove({
      storeId: stage.storeId,
      key: stage.key,
      ...(stage.versionId ? { versionId: stage.versionId } : {}),
    });
    for (const variant of variants) await store.remove(variant);
    if (stage.productAssetId)
      await db.collection("productAssets").updateOne(
        {
          _id: stage.productAssetId,
          state: "deleting",
          references: { $size: 0 },
        },
        { $set: { state: "deleted" } },
      );
    await stages.updateOne(
      { _id: stage._id, deleteLease: token },
      {
        $set: { state: "deleted", deleteFailed: false },
        $unset: { deleteLease: "" },
      },
    );
  } catch {
    await stages.updateOne(
      { _id: stage._id, deleteLease: token },
      {
        $set: {
          deleteFailed: true,
          nextDeleteAt: new Date(now.getTime() + 60000),
        },
        $unset: { deleteLease: "" },
      },
    );
  }
  return true;
}
