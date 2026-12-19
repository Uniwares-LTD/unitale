import "server-only";
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rm,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { AppError } from "@/lib/auth-policy";
import { OBJECT_ASSET_LIMIT, type AssetConfig } from "@/lib/config/assets";

export type ObjectReference = {
  storeId: string;
  key: string;
  versionId?: string;
};
export type ObjectInfo = { bytes: number; digest: string; versionId?: string };
export interface PrivateObjectStore {
  id: string;
  key: (stageId: string) => string;
  put: (
    key: string,
    bytes: Buffer,
    mime: string,
    digest: string,
  ) => Promise<ObjectReference>;
  get: (reference: ObjectReference, expected: ObjectInfo) => Promise<Buffer>;
  head: (reference: ObjectReference) => Promise<ObjectInfo | null>;
  remove: (reference: ObjectReference) => Promise<void>;
}
type S3Config = Extract<AssetConfig, { mode: "s3" }>;
export const objectStoreId = (config: S3Config) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        config.endpoint,
        config.region,
        config.bucket,
        config.prefix,
      ]),
    )
    .digest("hex");
const unavailable = () =>
  new AppError(
    "ASSET_STORAGE_UNAVAILABLE",
    "Private storage is unavailable. Check its configuration or try again.",
    503,
  );
const notFound = (error: unknown) =>
  !!error &&
  typeof error === "object" &&
  "$metadata" in error &&
  (error.$metadata as { httpStatusCode?: number }).httpStatusCode === 404;
export function s3ObjectStore(config: S3Config): PrivateObjectStore {
  const id = objectStoreId(config);
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  const validate = (reference: ObjectReference) => {
    if (
      reference.storeId !== id ||
      !new RegExp(`^${config.prefix}/[a-f0-9-]{36}$`).test(reference.key)
    )
      throw unavailable();
  };
  const options = () => ({ abortSignal: AbortSignal.timeout(30_000) });
  const head = async (
    reference: ObjectReference,
  ): Promise<ObjectInfo | null> => {
    validate(reference);
    try {
      const found = await client.send(
        new HeadObjectCommand({
          Bucket: config.bucket,
          Key: reference.key,
          VersionId: reference.versionId,
        }),
        options(),
      );
      if (!found.ContentLength || !found.Metadata?.sha256) throw unavailable();
      return {
        bytes: found.ContentLength,
        digest: found.Metadata.sha256,
        ...(found.VersionId && found.VersionId !== "null"
          ? { versionId: found.VersionId }
          : {}),
      };
    } catch (error) {
      if (notFound(error)) return null;
      throw unavailable();
    }
  };
  return {
    id,
    key: (stageId) => `${config.prefix}/${stageId}`,
    async put(key, bytes, mime, digest) {
      validate({ storeId: id, key });
      try {
        const result = await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: bytes,
            ContentType: mime,
            ContentLength: bytes.length,
            Metadata: { sha256: digest },
            IfNoneMatch: "*",
          }),
          options(),
        );
        return {
          storeId: id,
          key,
          ...(result.VersionId && result.VersionId !== "null"
            ? { versionId: result.VersionId }
            : {}),
        };
      } catch {
        throw unavailable();
      }
    },
    async get(reference, expected) {
      validate(reference);
      if (
        !Number.isSafeInteger(expected.bytes) ||
        expected.bytes <= 0 ||
        expected.bytes > OBJECT_ASSET_LIMIT
      )
        throw unavailable();
      try {
        const result = await client.send(
          new GetObjectCommand({
            Bucket: config.bucket,
            Key: reference.key,
            VersionId: reference.versionId,
          }),
          options(),
        );
        if (!result.Body) throw unavailable();
        const reader = result.Body.transformToWebStream().getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          if (result.ContentLength !== expected.bytes) throw unavailable();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > expected.bytes) throw unavailable();
            chunks.push(value);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        const bytes = Buffer.concat(chunks);
        if (
          bytes.length !== expected.bytes ||
          createHash("sha256").update(bytes).digest("hex") !== expected.digest
        )
          throw unavailable();
        return bytes;
      } catch {
        throw unavailable();
      }
    },
    head,
    async remove(reference) {
      validate(reference);
      try {
        await client.send(
          new DeleteObjectCommand({
            Bucket: config.bucket,
            Key: reference.key,
            VersionId: reference.versionId,
          }),
          options(),
        );
      } catch (error) {
        if (notFound(error)) return;
        throw unavailable();
      }
    },
  };
}

type FsConfig = Extract<AssetConfig, { mode: "fs" }>;
const FS_PREFIX = "run-assets";
export const fsObjectStoreId = (config: FsConfig) =>
  createHash("sha256")
    .update(JSON.stringify(["fs", resolve(config.root)]))
    .digest("hex");
// File-system backend for local work and tests only; ASSET_STORE=fs is refused
// outside APP_ENV=local. Keys are generated names under one prefix, checked
// against a fixed pattern and against the resolved root before any file access.
export function fsObjectStore(config: FsConfig): PrivateObjectStore {
  const id = fsObjectStoreId(config);
  const root = resolve(config.root);
  const pathOf = (reference: ObjectReference) => {
    if (
      reference.storeId !== id ||
      reference.versionId !== undefined ||
      !new RegExp(`^${FS_PREFIX}/[a-f0-9-]{36}$`).test(reference.key)
    )
      throw unavailable();
    const path = resolve(root, ...reference.key.split("/"));
    const inside = relative(root, path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside))
      throw unavailable();
    return path;
  };
  const sha = (bytes: Buffer) =>
    createHash("sha256").update(bytes).digest("hex");
  const missing = (error: unknown) =>
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT";
  const head = async (
    reference: ObjectReference,
  ): Promise<ObjectInfo | null> => {
    const path = pathOf(reference);
    try {
      const info = await lstat(path);
      // lstat: a symbolic link is never followed.
      if (!info.isFile() || info.size > OBJECT_ASSET_LIMIT || !info.size)
        throw unavailable();
      return { bytes: info.size, digest: sha(await readFile(path)) };
    } catch (error) {
      if (missing(error)) return null;
      throw unavailable();
    }
  };
  return {
    id,
    key: (stageId) => `${FS_PREFIX}/${stageId}`,
    async put(key, bytes, _mime, digest) {
      const reference = { storeId: id, key };
      const path = pathOf(reference);
      if (
        !bytes.length ||
        bytes.length > OBJECT_ASSET_LIMIT ||
        sha(bytes) !== digest
      )
        throw unavailable();
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true });
        if ((await lstat(dirname(path))).isSymbolicLink()) throw unavailable();
        const handle = await open(temporary, "wx");
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        // A hard link fails when the name exists, so a put never overwrites.
        await link(temporary, path);
        return reference;
      } catch {
        throw unavailable();
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    },
    async get(reference, expected) {
      const path = pathOf(reference);
      if (
        !Number.isSafeInteger(expected.bytes) ||
        expected.bytes <= 0 ||
        expected.bytes > OBJECT_ASSET_LIMIT
      )
        throw unavailable();
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.size !== expected.bytes) throw unavailable();
        const bytes = await readFile(path);
        if (bytes.length !== expected.bytes || sha(bytes) !== expected.digest)
          throw unavailable();
        return bytes;
      } catch {
        throw unavailable();
      }
    },
    head,
    async remove(reference) {
      const path = pathOf(reference);
      try {
        await rm(path, { force: true });
      } catch {
        throw unavailable();
      }
    },
  };
}
// The configured private object store, or null while the legacy MongoDB byte
// store is still selected. Every new binary write uses this when it is set.
export function configuredObjectStore(
  config: AssetConfig,
): PrivateObjectStore | null {
  if (config.mode === "s3") return s3ObjectStore(config);
  if (config.mode === "fs") return fsObjectStore(config);
  return null;
}
