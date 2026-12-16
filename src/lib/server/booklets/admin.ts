import "server-only";
import { z } from "zod";
import { ObjectId, type Db, type ClientSession } from "mongodb";
import { fingerprint } from "../foundation/canonical";
import { AppError } from "../../auth-policy";
import { accessTransaction } from "../store/access";
import { requireModule } from "../modules";
import {
  bookletPackageSummary,
  bookletPolicyDefaultsSchema,
  imageChecksSchema,
} from "./application";
import { id } from "./documents";
import { bookletSettings, defaultBookletPackageId } from "./settings";
import { aiModesAdminView } from "./ai-modes";
import { managerModelAdminView } from "./manager-model";
import { simulatedSummary } from "./call-origins";
import type { OrchestratorRecord } from "../runs/orchestrators";
import { managerIneligibility } from "./provisioning";

type Actor = { uid: string; auth_time: number };
const retryDefaults = bookletPolicyDefaultsSchema.shape.retryDefaults;
const imageChecks = imageChecksSchema;
const policies = (db: Db) => db.collection("bookletWorkflowPolicies");
function invalid() {
  return new AppError("INVALID_INPUT", "Check the submitted values.", 400);
}

/** Booklet settings, binding summaries and retry evidence. */
export async function bookletAdminView(db: Db, actor: Actor) {
  requireModule("booklets");
  return accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const rows = await policies(db)
        .find(
          {},
          { session, sort: { profileId: 1, profileRevision: -1 }, limit: 50 },
        )
        .toArray();
      const orchestrators = await db
        .collection<{ _id: string; revision: number }>("orchestrators")
        .find(
          { _id: { $in: rows.map((r) => String(r.orchestratorId)) } },
          { session, projection: { revision: 1 } },
        )
        .toArray();
      // Registered Dify apps, for the provisioning Manager picker (up to the
      // 1,000 apps the registration catalog itself reads).
      const apps = await db
        .collection<OrchestratorRecord>("orchestrators")
        .find(
          {
            "definition.appId": { $exists: true, $ne: "" },
            lifecycle: { $ne: "unregistered" },
          },
          { session, sort: { _id: 1 }, limit: 1001 },
        )
        .toArray();
      const events = await db
        .collection("auditEvents")
        .find(
          { event: "booklet-action-retry-authorized" },
          { session, sort: { timestamp: -1 }, limit: 20 },
        )
        .toArray();
      const setting = await bookletSettings(db).findOne(
        { _id: defaultBookletPackageId },
        { session },
      );
      const pack = setting
        ? await bookletPackageSummary(db, setting.catalogId, session)
        : null;
      return {
        aiModes: await aiModesAdminView(db, session),
        managerModel: await managerModelAdminView(db, session),
        simulated: await simulatedSummary(db, session),
        defaultPackage: {
          catalogId: setting?.catalogId ?? null,
          version: defaultPackageVersion(setting),
          available: pack?.available ?? false,
        },
        managersTruncated: apps.length > 1000,
        managers: apps.slice(0, 1000).map((app) => ({
          id: app._id,
          name: app.definition.name,
          reason: managerIneligibility(app),
        })),
        policies: rows.map((row) => {
          const capacity = bookletPolicyDefaultsSchema.shape.capacity.safeParse(
            row.capacity,
          );
          const defaults = retryDefaults.safeParse(row.retryDefaults);
          const checks = imageChecks.safeParse(row.imageChecks);
          const reviewer = z
            .object({ id: z.string(), revision: z.number() })
            .safeParse(row.reviewer);
          return {
            id: String(row._id),
            profileId: String(row.profileId),
            profileRevision: Number(row.profileRevision),
            orchestratorId: String(row.orchestratorId),
            configurationRevision: Number(row.configurationRevision),
            current:
              orchestrators.find((o) => o._id === String(row.orchestratorId))
                ?.revision === Number(row.configurationRevision),
            capacity: capacity.success
              ? {
                  maxStoryPages: capacity.data.maxStoryPages,
                  coverSupported: capacity.data.coverSupported,
                  maxCharacters: capacity.data.maxCharacters,
                  maxLocations: capacity.data.maxLocations,
                  languages: capacity.data.languages.map((l) => l.tag),
                }
              : null,
            retryDefaults: defaults.success ? defaults.data : null,
            // Raw stored state, so missing or malformed values can be repaired.
            retryDefaultsState: defaults.success
              ? ("valid" as const)
              : row.retryDefaults === undefined
                ? ("missing" as const)
                : ("invalid" as const),
            retryDefaultsVersion: storedVersion(row.retryDefaults),
            // A missing value means one check (D5); an invalid one stops new productions.
            imageChecks: checks.success
              ? checks.data
              : row.imageChecks === undefined
                ? 1
                : null,
            imageChecksState: checks.success
              ? ("valid" as const)
              : row.imageChecks === undefined
                ? ("missing" as const)
                : ("invalid" as const),
            imageChecksVersion: checksVersion(row.imageChecks),
            reviewer: reviewer.success
              ? { id: reviewer.data.id, revision: reviewer.data.revision }
              : null,
            // Full stored settings, so Re-provision can prefill the form.
            settings:
              capacity.success && reviewer.success
                ? {
                    capacity: capacity.data,
                    imageChecks: checks.success ? checks.data : (1 as const),
                    retryDefaults: defaults.success ? defaults.data : null,
                    reviewer: {
                      id: reviewer.data.id,
                      revision: reviewer.data.revision,
                    },
                  }
                : null,
          };
        }),
        retryEvidence: events.map((event) => ({
          at:
            event.timestamp instanceof Date
              ? event.timestamp.toISOString()
              : null,
          productionId: String(event.productionId ?? ""),
          category: String(event.category ?? ""),
          retryOrdinal: Number(event.retryOrdinal ?? 0),
        })),
      };
    },
    actor.auth_time,
  );
}

export const bookletDefaultPackageUpdateSchema = z.strictObject({
  catalogId: id,
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
});

function defaultPackageVersion(
  row: { catalogId: string; updatedAt?: Date } | null,
) {
  return fingerprint(
    row ? [row.catalogId, row.updatedAt?.toISOString() ?? null] : null,
  );
}

export async function updateBookletDefaultPackage(
  db: Db,
  actor: Actor,
  raw: unknown,
) {
  requireModule("booklets");
  const parsed = bookletDefaultPackageUpdateSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const { catalogId, expectedVersion } = parsed.data;
  return accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const settings = bookletSettings(db);
      const key = { _id: defaultBookletPackageId };
      const previous = await settings.findOne(key, { session });
      const version = defaultPackageVersion(previous);
      if (version !== expectedVersion)
        throw new AppError(
          "CONFLICT",
          "The default package changed after you opened this page. Reload and try again.",
          409,
        );
      const pack = await bookletPackageSummary(db, catalogId, session);
      if (!pack?.available)
        throw new AppError(
          "BOOKLET_UNAVAILABLE",
          "Choose a published booklet package with a matching, usable workflow policy.",
          409,
        );
      if (previous?.catalogId === catalogId) return { catalogId, version };
      const next = { catalogId, updatedAt: new Date() };
      await settings.updateOne(key, { $set: next }, { session, upsert: true });
      await db.collection("auditEvents").insertOne(
        {
          event: "booklet-default-package-updated",
          actorUid: actor.uid,
          target: defaultBookletPackageId,
          previous: previous?.catalogId ?? null,
          next: catalogId,
          timestamp: next.updatedAt,
        },
        { session },
      );
      return { catalogId, version: defaultPackageVersion(next) };
    },
    actor.auth_time,
  );
}

export const bookletRetryDefaultsUpdateSchema = z.strictObject({
  // Row identity as listed by the view (ObjectId hex or a string _id).
  policyId: z.string().min(1).max(128),
  // Version of the stored value the administrator read (any state, including
  // missing or malformed); a concurrent edit conflicts.
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  next: retryDefaults,
});

/** Version of the raw stored value, independent of key order and validity. */
function storedVersion(value: unknown) {
  return fingerprint({ retryDefaults: value === undefined ? null : value });
}

async function policyRow(db: Db, policyId: string, session: ClientSession) {
  const ids: unknown[] = [policyId];
  if (/^[a-f0-9]{24}$/.test(policyId)) ids.push(new ObjectId(policyId));
  const rows = await policies(db)
    .find({ _id: { $in: ids as never[] } }, { session, limit: 2 })
    .toArray();
  if (rows.length !== 1)
    throw new AppError("NOT_FOUND", "Booklet binding not found.", 404);
  return rows[0];
}

/** Edits only retry defaults; new productions snapshot them, existing keep theirs. */
export async function updateBookletRetryDefaults(
  db: Db,
  actor: Actor,
  raw: unknown,
) {
  requireModule("booklets");
  const parsed = bookletRetryDefaultsUpdateSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const input = parsed.data;
  return accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const row = await policyRow(db, input.policyId, session);
      if (storedVersion(row.retryDefaults) !== input.expectedVersion)
        throw new AppError(
          "CONFLICT",
          "These settings changed after you opened them. Reload and try again.",
          409,
        );
      // The transaction makes this read-compare-write atomic against other edits.
      await policies(db).updateOne(
        { _id: row._id },
        { $set: { retryDefaults: input.next } },
        { session },
      );
      const previous = retryDefaults.safeParse(row.retryDefaults);
      await db.collection("auditEvents").insertOne(
        {
          event: "booklet-retry-defaults-updated",
          actorUid: actor.uid,
          target: String(row._id),
          previous: previous.success
            ? previous.data
            : row.retryDefaults === undefined
              ? "missing"
              : "invalid",
          next: input.next,
          timestamp: new Date(),
        },
        { session },
      );
      return {
        policyId: String(row._id),
        retryDefaults: input.next,
        retryDefaultsVersion: storedVersion(input.next),
      };
    },
    actor.auth_time,
  );
}

export const bookletImageChecksUpdateSchema = z.strictObject({
  policyId: z.string().min(1).max(128),
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  next: imageChecks,
});

function checksVersion(value: unknown) {
  return fingerprint({ imageChecks: value === undefined ? null : value });
}

/** Edits only the number of image checks (D5); new productions snapshot it, existing keep theirs. */
export async function updateBookletImageChecks(
  db: Db,
  actor: Actor,
  raw: unknown,
) {
  requireModule("booklets");
  const parsed = bookletImageChecksUpdateSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const input = parsed.data;
  return accessTransaction(
    db,
    actor.uid,
    async (session) => {
      const row = await policyRow(db, input.policyId, session);
      if (checksVersion(row.imageChecks) !== input.expectedVersion)
        throw new AppError(
          "CONFLICT",
          "These settings changed after you opened them. Reload and try again.",
          409,
        );
      await policies(db).updateOne(
        { _id: row._id },
        { $set: { imageChecks: input.next } },
        { session },
      );
      const previous = imageChecks.safeParse(row.imageChecks);
      await db.collection("auditEvents").insertOne(
        {
          event: "booklet-image-checks-updated",
          actorUid: actor.uid,
          target: String(row._id),
          previous: previous.success
            ? previous.data
            : row.imageChecks === undefined
              ? "missing"
              : "invalid",
          next: input.next,
          timestamp: new Date(),
        },
        { session },
      );
      return {
        policyId: String(row._id),
        imageChecks: input.next,
        imageChecksVersion: checksVersion(input.next),
      };
    },
    actor.auth_time,
  );
}
