import "server-only";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Db } from "mongodb";
import { AppError } from "../../auth-policy";
import type { GrantView } from "../../contracts/diagnostics";
import type { AuditEntry } from "../store/access";
import { readLimit, writeWithin } from "../db-time";

/**
 * One permanent, full-access grant per issuing administrator (#91). A grant is
 * valid until revoked: it does not expire and is not tied to the issuer's
 * session, role or account. Creating a grant replaces the issuer's previous one.
 * The secret is 32 random bytes, so a SHA-256 hash is a sufficient verifier.
 */
export type GrantRecord = {
  /** `${scope}:${issuerUid}`: one grant per issuer per project environment. */
  _id: string;
  scope: string;
  id: string;
  issuerUid: string;
  issuerEmail: string | null;
  secretHash: string;
  createdAt: Date;
  lastUsedAt: Date | null;
};
export const grantCollection = "diagnosticAccessGrants";
const grants = (db: Db) => db.collection<GrantRecord>(grantCollection);
const hash = (secret: Buffer) =>
  createHash("sha256").update(secret).digest("hex");

export async function createGrantIndexes(db: Db) {
  await grants(db).createIndex({ scope: 1, id: 1 }, { unique: true });
}

type Issuer = { uid: string; email?: string | null };
const unavailable = () =>
  new AppError(
    "DIAGNOSTICS_STORAGE_UNAVAILABLE",
    "Diagnostic access storage is unavailable.",
    503,
  );

async function audit(
  db: Db,
  event: "diagnostic-grant-activated" | "diagnostic-grant-revoked",
  actorUid: string,
  grant: Pick<GrantRecord, "id" | "issuerUid">,
) {
  await writeWithin(5000, (limit) =>
    db.collection<AuditEntry>("auditEvents").insertOne(
      {
        _id: randomUUID(),
        event,
        actorUid,
        targetUid: grant.issuerUid,
        reason: `grant:${grant.id}`,
        timestamp: new Date(),
        grant: { id: grant.id },
      },
      limit,
    ),
  );
}

/** Replace the issuer's grant and return its credential, shown once. */
export async function createGrant(
  db: Db,
  scope: string,
  issuer: Issuer,
  now = new Date(),
) {
  const secret = randomBytes(32);
  const grant: GrantRecord = {
    _id: `${scope}:${issuer.uid}`,
    scope,
    id: randomBytes(16).toString("base64url"),
    issuerUid: issuer.uid,
    issuerEmail: issuer.email ?? null,
    secretHash: hash(secret),
    createdAt: now,
    lastUsedAt: null,
  };
  try {
    await writeWithin(5000, (limit) =>
      grants(db).replaceOne({ _id: grant._id }, grant, {
        upsert: true,
        ...limit,
      }),
    );
  } catch {
    throw unavailable();
  }
  try {
    await audit(db, "diagnostic-grant-activated", issuer.uid, grant);
  } catch {
    // An unrecorded grant must not stay usable.
    await grants(db)
      .deleteOne({ _id: grant._id, id: grant.id })
      .catch(() => undefined);
    throw unavailable();
  }
  return {
    id: grant.id,
    createdAt: now.toISOString(),
    credential: `${grant.id}.${secret.toString("base64url")}`,
  };
}

export async function listGrants(
  db: Db,
  scope: string,
  viewerUid: string,
): Promise<{ grants: GrantView[] }> {
  try {
    const rows = await grants(db)
      .find({ scope }, readLimit(5000))
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    return {
      grants: rows.map((row) => ({
        id: row.id,
        issuerUid: row.issuerUid,
        issuerEmail: row.issuerEmail,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        mine: row.issuerUid === viewerUid,
      })),
    };
  } catch {
    throw unavailable();
  }
}

/** Any administrator can revoke any grant. */
export async function revokeGrant(
  db: Db,
  scope: string,
  actorUid: string,
  id: string,
) {
  let removed;
  try {
    removed = await writeWithin(5000, (limit) =>
      grants(db).findOneAndDelete({ scope, id }, limit),
    );
  } catch {
    throw unavailable();
  }
  if (!removed)
    throw new AppError(
      "DIAGNOSTIC_GRANT_NOT_FOUND",
      "That grant is no longer active.",
      404,
    );
  const recorded = await audit(
    db,
    "diagnostic-grant-revoked",
    actorUid,
    removed,
  )
    .then(() => true)
    .catch(() => false);
  return { ok: true as const, recorded };
}

/** The grant matching a credential's ID and secret, or null. */
export async function findGrant(
  db: Db,
  scope: string,
  id: string,
  secret: Buffer,
) {
  const grant = await grants(db).findOne({ scope, id }, readLimit(3000));
  if (!grant) return null;
  const expected = Buffer.from(grant.secretHash, "hex");
  const actual = Buffer.from(hash(secret), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual)
    ? grant
    : null;
}

/** Best-effort, at most once a minute per grant. */
export async function touchGrant(db: Db, grant: GrantRecord, now: Date) {
  if (grant.lastUsedAt && now.getTime() - grant.lastUsedAt.getTime() < 60_000)
    return;
  await writeWithin(1000, (limit) =>
    grants(db).updateOne(
      { _id: grant._id, id: grant.id },
      { $set: { lastUsedAt: now } },
      limit,
    ),
  ).catch(() => undefined);
}
