import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configuredObjectStore,
  fsObjectStore,
} from "../../src/lib/server/runs/object-store";
import { parseAssetConfig } from "../../src/lib/config/assets";

test("file store never overwrites, verifies reads and confines keys to its root", async () => {
  const root = await mkdtemp(join(tmpdir(), "object-fs-"));
  try {
    const config = parseAssetConfig({
      APP_ENV: "local",
      ASSET_STORE: "fs",
      ASSET_FS_ROOT: root,
    });
    assert.equal(config.mode, "fs");
    const store = configuredObjectStore(config)!;
    assert.equal(store.id, fsObjectStore({ mode: "fs", root }).id);
    const bytes = Buffer.from("picture bytes");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const key = store.key(randomUUID());
    const ref = await store.put(key, bytes, "image/png", digest);
    assert.deepEqual(ref, { storeId: store.id, key });
    assert.deepEqual(await store.head(ref), { bytes: bytes.length, digest });
    assert.deepEqual(
      await store.get(ref, { bytes: bytes.length, digest }),
      bytes,
    );

    // No overwrite, and no leftover temporary file.
    await assert.rejects(
      store.put(key, Buffer.from("other"), "image/png", "x".repeat(64)),
    );
    await assert.rejects(
      store.put(key, Buffer.from("other"), "image/png", digest),
    );
    assert.deepEqual(await readdir(join(root, "run-assets")), [
      key.split("/")[1],
    ]);
    assert.deepEqual(
      await store.get(ref, { bytes: bytes.length, digest }),
      bytes,
    );

    // Size and digest are checked on read; a damaged file is refused.
    await assert.rejects(store.get(ref, { bytes: bytes.length + 1, digest }));
    await assert.rejects(store.get(ref, { bytes: bytes.length, digest: "0" }));
    await writeFile(join(root, key), Buffer.from("tampered byte"));
    await assert.rejects(store.get(ref, { bytes: bytes.length, digest }));

    // Foreign stores, traversal and malformed keys never reach the disk.
    for (const bad of [
      "../outside",
      "run-assets/../../outside",
      "run-assets/not-a-uuid",
      `other/${randomUUID()}`,
      `/${key}`,
      `${key}/..`,
    ]) {
      const reference = { storeId: store.id, key: bad };
      await assert.rejects(store.head(reference));
      await assert.rejects(store.remove(reference));
      await assert.rejects(store.put(bad, bytes, "image/png", digest));
    }
    await assert.rejects(store.head({ ...ref, storeId: "other" }));
    await assert.rejects(store.head({ ...ref, versionId: "1" }));

    // A symbolic link in place of an object is never followed.
    const linked = { storeId: store.id, key: store.key(randomUUID()) };
    const outside = join(root, "outside.bin");
    await writeFile(outside, bytes);
    const linkable = await symlink(outside, join(root, linked.key)).then(
      () => true,
      () => false, // Creating links may need a privilege on Windows.
    );
    if (linkable) {
      await assert.rejects(store.head(linked));
      await assert.rejects(store.get(linked, { bytes: bytes.length, digest }));
    }

    await store.remove(ref);
    assert.equal(await store.head(ref), null);
    await store.remove(ref);
    assert.equal(configuredObjectStore({ mode: "mongo" }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
