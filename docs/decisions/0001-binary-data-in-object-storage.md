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
  `ASSET_FS_ROOT`. It is refused unless `APP_ENV=local`.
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
- Execution evidence keeps digests plus links to the stored objects, not embedded
  images; the stored copy is the single holder of the bytes.
- Derived variants (thumbnail, preview) are not stored. They are rebuilt from the
  original when viewed; only their size, dimensions and digest facts are recorded.

## Implementation status

Implemented (checkpoints 1 and 2): the file store backend; every new write uses the
configured store (booklet originals, Run images, product copies, private files and
their parts) and variants keep no bytes when a store is configured; with a store
configured, Run evidence replaces embedded images with the stored copy's digest and
asset id after the result is attached.

Not yet implemented, decided: Redis transfer parts and the evidence chunk storage
(issue #64 follow-up), the startup refusal of the Mongo byte store, migration or
removal of old Mongo data, and changing deployment tooling that selects `mongo`
(`scripts/deploy/prepare-host.py`, `staging-setup.py`, `deploy/environments/production.json`,
`scripts/integration.mjs`, `scripts/project-initializer.ts`).

## Consequences

Documents stay small and queries fast; bytes can be verified by digest and removed
with their owner. Local runs need a writable folder instead of only Mongo. Variant
views cost a decode per view until a cache is justified. Removing the Mongo path later
is a separate, announced checkpoint.

## Alternatives considered

- Keep Mongo as the default byte store: slow on Atlas and unbounded document growth.
- Migrate old staging booklets: owner chose to discard them instead.
- Store variants too: rejected; they are derived and rebuilt on view.
