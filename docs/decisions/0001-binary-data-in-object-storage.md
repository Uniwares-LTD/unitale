# Binary data lives in object storage, not in the database

- Status: accepted
- Date: 2026-12-19
- Decided by: the repository owner (issue #64)

## Context

Pictures, display variants, product copies, private files and Run evidence images
were stored in MongoDB as base64 fields, byte chunks or GridFS files. Atlas storage
and transfer are slow and costly for bytes, large documents slow every query that
touches them, and real picture exchanges exceeded the time limits on staging. The
application already supports a private S3-compatible object store (`ASSET_STORE=s3`,
Cloudflare R2 on staging) for part of this data.

## Decision

All binary data (original pictures, variants, product copies, private files, evidence
images) is stored outside the database. Every future implementation follows this.

- Shared environments use the object store: `ASSET_STORE=s3` (R2 on staging).
- Local work and tests only may use a file store: `ASSET_STORE=fs` with an absolute
  `ASSET_FS_ROOT`. It is refused unless `APP_ENV` is explicitly `local` (an unset
  `APP_ENV` does not count). The store never follows symbolic links.
- MongoDB holds metadata, byte counts, SHA-256 digests and object references
  (`storeId`, `key`, optional `versionId`) only. Never `base64`, byte chunks or GridFS
  for new data.
- A Mongo byte store (`ASSET_STORE=mongo`, today's default) is a legacy reader and
  fallback only. Once migration is done the application refuses to start with it.
  Until then, readers of old data keep working.

Owner decisions recorded with it:

- Old staging booklets are discarded, not migrated; their pictures are not moved.
- MCP transfer parts of large files move to Redis with an expiry (chunk storage in
  `mcp-transfers.ts` stops using Mongo).
- Execution evidence keeps the digest plus the stored `assetId` instead of embedded
  images; the stored copy is the single holder of the bytes.
- Derived variants (thumbnail, preview) are objects too: each is stored under a key
  derived from the asset and its digest, and Mongo keeps only its facts and the
  object reference. A variant whose object is missing or damaged is rebuilt from the
  original, stored again and recorded, so the digest served matches the recorded one.

## Implementation status

Implemented (checkpoints 1 and 2): the file store backend; every new write uses the
configured store (booklet originals, Run images, product copies, private files and
their parts) and variants are stored as their own objects when a store is configured (staging
included: thumbnails and previews are served from R2 without re-decoding the original); with a store
configured, Run evidence replaces embedded images with the stored copy's digest and
asset id after the result is attached.

Implemented: MCP transfer parts are stored in Redis with a 2 hour expiry (an
in-process map with the same expiry only when `REDIS_URL` is unset in a local
environment); `bookletMcpTransferParts` keeps digests only.

Implemented (K4, 2026-12-20): deleting a Run image or product copy also deletes its
variant objects (a stage row keeps their references, because the variants are unset
from the asset when the deletion is scheduled; the store has no prefix listing, so the
recorded references are the list); the booklet reset removes the Run images of the
booklet Runs it deletes (originals, variants, product copies, stage rows); a worker sweep
removes booklet originals that stayed `staging` for 24 hours; transfer rows expire after
30 days. Private files and booklet originals have no variants. Failed and cancelled
Runs: evidence is replaced for any settled Run whose output is `result`; a failed Run
whose only output is `draft_result` is not prepared and keeps embedded images (no
package emits one).

Not yet implemented, decided: the startup refusal of the Mongo byte store, migration or
removal of old Mongo data, and changing deployment tooling that selects `mongo`
(`scripts/deploy/prepare-host.py`, `staging-setup.py`, `deploy/environments/production.json`,
`scripts/integration.mjs`, `scripts/project-initializer.ts`).

## Consequences

Documents stay small and queries fast; bytes can be verified by digest and removed
with their owner. Local runs need a writable folder instead of only Mongo. Variant
objects are removed with their asset; orphans can still come from a lost update (a
rebuild that loses a race leaves an unreferenced object) and from a deletion during a
rebuild. Removing the Mongo path later
is a separate, announced checkpoint.

## Alternatives considered

- Keep Mongo as the default byte store: slow on Atlas and unbounded document growth.
- Migrate old staging booklets: owner chose to discard them instead.
- Store variants too: rejected; they are derived and rebuilt on view.
