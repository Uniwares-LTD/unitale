import "server-only";
import { z } from "zod";
import type { ClientSession, Db } from "mongodb";
import type { AiJob } from "../ai/jobs";
import { fingerprint } from "../foundation/canonical";
import { aiModeSchema, requireAiModes, type AiModes } from "./ai-modes";
import { bookletConflict } from "./context";
import { id } from "./documents";
import type { AssessmentV2, RevisionV2, WorkV2 } from "./documents-v2";
import type { BookletAsset } from "./media";
import { exchangeRead, rememberExchangeRead } from "./session-db";

/** One unchangeable record per dispatched call. Content, request hashes and
 * provider observations stay as they are; every label follows links to this. */
export const callOriginSchema = z.strictObject({
  _id: z.string().regex(/^[a-f0-9]{64}$/),
  ownerId: z.string().min(1).max(128),
  productionId: id,
  callId: id,
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.enum(["real", "fake"]),
  reason: z.enum([
    "native-prepare",
    // #64: the app computed the picture preparation itself, inside the exchange.
    "app-prepare",
    "mode",
    "placeholder-review",
    "unverified-picture",
    // D3: a real creative or edit call used a placeholder as a reference.
    "placeholder-reference",
  ]),
  // Null only for Prepare, which uses no AI model and ignores the modes.
  textMode: aiModeSchema.nullable(),
  imageMode: aiModeSchema.nullable(),
  modeVersion: z.string().max(64),
  simulated: z.boolean(),
  createdAt: z.date(),
});
export type CallOrigin = z.infer<typeof callOriginSchema>;
type CallIdentity = Pick<WorkV2, "ownerId" | "productionId" | "callId">;
const originGroup = "bookletCallOrigins";
const origins = (db: Db) => db.collection<CallOrigin>(originGroup);
export const originId = (call: CallIdentity) =>
  fingerprint([call.ownerId, call.productionId, call.callId, "origin"]);
/** Evidence that the app made this result itself. Never a native trace. */
export const simulatedEvidenceId = (call: CallIdentity) =>
  "simulated:" + originId(call);

/** Evidence of a picture preparation the app computed (reason "app-prepare"). */
export const appPrepareEvidenceId = (call: CallIdentity) =>
  "app-prepare:" + originId(call);

export async function createCallOriginIndexes(db: Db) {
  await origins(db).createIndex({ ownerId: 1, productionId: 1, callId: 1 });
  await origins(db).createIndex({ simulated: 1, createdAt: -1 });
  await origins(db).createIndex({ ownerId: 1, simulated: 1 });
}

/** Only booklet Runs made with `DIFY_MODE=fake` are indexed, so the D8 lookup
 * for an owner or a version stays one small read on Real-only data. */
export async function createFakeRunIndexes(db: Db) {
  await db.collection("aiJobs").createIndex(
    { uid: 1, "run.target.id": 1, createdAt: -1 },
    {
      name: "booklet_fake_runs",
      partialFilterExpression: {
        "binding.mode": "fake",
        "run.target.adapter": "booklet",
      },
    },
  );
}

export async function readCallOrigin(
  db: Db,
  call: CallIdentity,
  session?: ClientSession,
) {
  // One read per exchange transaction (#64), a miss included: recordCallOrigin is the
  // only writer, and its insert replaces what the exchange remembered.
  const key = originId(call);
  const row = await exchangeRead(db, originGroup, key, () =>
    origins(db).findOne({ _id: key }, { session }),
  );
  if (!row) return null;
  const origin = callOriginSchema.parse(row);
  if (
    origin.ownerId !== call.ownerId ||
    origin.productionId !== call.productionId ||
    origin.callId !== call.callId ||
    origin.simulated !== (origin.source === "fake")
  )
    throw bookletConflict("The call's source record does not match it.");
  return origin;
}

export type PartSource = "real" | "fake" | "unknown";
const sourceOf = (origin: CallOrigin | null): PartSource =>
  origin?.source ?? "unknown";

/** A picture's source, following derived copies back to their original. */
export async function assetSource(
  db: Db,
  ownerId: string,
  assetId: string,
  session?: ClientSession,
): Promise<PartSource> {
  const assets = db.collection<BookletAsset>("bookletAssets");
  let row = await assets.findOne({ _id: assetId, ownerId }, { session });
  if (row?.originalAssetId)
    row = await assets.findOne(
      { _id: row.originalAssetId, ownerId, originalAssetId: null },
      { session },
    );
  // Uploaded pictures have no producing call, so they cannot be placeholders.
  if (!row?.operationId) return "unknown";
  return sourceOf(
    await readCallOrigin(
      db,
      { ownerId, productionId: row.productionId, callId: row.operationId },
      session,
    ),
  );
}

/** Choose and save this call's source inside its dispatch transaction. */
export async function recordCallOrigin(
  db: Db,
  work: WorkV2,
  current: AiModes & { version: string },
  // Fixed Manager nodes send 1. Older Managers would still call the provider.
  protocol: 1 | undefined,
  session: ClientSession,
  // The app computes this call's Prepare itself, inside an exchange (#64).
  appPrepare = false,
) {
  const prepare =
    work.service === "image-executor" && work.operation === "prepare";
  let source: CallOrigin["source"] = "real";
  let reason: CallOrigin["reason"] = "mode";
  const modes = prepare ? null : requireAiModes(current);
  if (!modes) reason = appPrepare ? "app-prepare" : "native-prepare";
  else if (work.service === "image-executor") source = modes.image;
  else source = modes.text;
  const request = z
    .object({ references: z.array(z.object({ assetId: id })) })
    .safeParse(work.requestPayload);
  // A placeholder must never reach the real Reviewer, whatever the modes are now.
  if (modes && work.service === "quality-reviewer" && source === "real") {
    // Older registrations kept only the asset IDs of their review scope.
    const assetIds = request.success
      ? request.data.references.map((reference) => reference.assetId)
      : (work.reviewScope?.assetIds ?? []);
    const pictures = new Set<PartSource>();
    for (const assetId of assetIds)
      pictures.add(await assetSource(db, work.ownerId, assetId, session));
    if (pictures.has("fake")) {
      source = "fake";
      reason = "placeholder-review";
    } else if (pictures.has("unknown")) {
      // D8: a picture with no source record counts as Real, so older books
      // keep today's review. The reason keeps that choice visible.
      reason = "unverified-picture";
    }
  }
  // D3: real creative models and edits may use placeholders as references.
  // The call stays real; the record says so, and the version is already fake.
  if (
    modes &&
    source === "real" &&
    work.service !== "quality-reviewer" &&
    request.success
  )
    for (const { assetId } of request.data.references)
      if ((await assetSource(db, work.ownerId, assetId, session)) === "fake") {
        reason = "placeholder-reference";
        break;
      }
  if (source === "fake" && !current.fakeAllowed)
    throw bookletConflict(
      "This step needs a simulated result, which is not allowed in this environment.",
    );
  if (source === "fake" && protocol !== 1)
    throw bookletConflict(
      "The AI test modes need an approved Manager update before this step can continue.",
    );
  const origin = callOriginSchema.parse({
    _id: originId(work),
    ownerId: work.ownerId,
    productionId: work.productionId,
    callId: work.callId,
    requestHash: work.requestHash,
    source,
    reason,
    textMode: modes?.text ?? null,
    imageMode: modes?.image ?? null,
    modeVersion: current.version,
    simulated: source === "fake",
    createdAt: new Date(),
  });
  await origins(db).insertOne(origin, { session });
  rememberExchangeRead(db, originGroup, origin._id, origin);
  return origin;
}

/** Real results still need their observed native execution. A fake result needs
 * its own source record and evidence instead, and may never carry native IDs. */
export async function hasTrustedResult(
  db: Db,
  work: WorkV2,
  session?: ClientSession,
) {
  const origin = await readCallOrigin(db, work, session);
  if (origin && origin.requestHash !== work.requestHash) return false;
  if (origin?.simulated)
    return (
      !work.resultObservation &&
      work.resultPayload !== undefined &&
      work.evidenceIds.length === 1 &&
      work.evidenceIds[0] === simulatedEvidenceId(work)
    );
  // The one exception to "observed native execution": the app-computed picture preparation.
  if (origin?.reason === "app-prepare")
    return (
      origin.source === "real" &&
      work.service === "image-executor" &&
      work.operation === "prepare" &&
      !work.resultObservation &&
      work.resultPayload !== undefined &&
      work.evidenceIds.length === 1 &&
      work.evidenceIds[0] === appPrepareEvidenceId(work)
    );
  return !!work.resultObservation;
}

type RevisionLink = Pick<
  RevisionV2,
  | "_id"
  | "ownerId"
  | "productionId"
  | "content"
  | "assets"
  | "provenance"
  | "sources"
> & { revalidatedFrom?: string };

/** The source of one saved part, through reuse, revalidation and manifests. */
export async function revisionSource(
  db: Db,
  revision: RevisionLink,
  session?: ClientSession,
  depth = 0,
): Promise<PartSource> {
  if (depth > 100) return "unknown";
  const follow = async (revisionId: string) => {
    const row = await db
      .collection<RevisionV2>("bookletRevisions")
      .findOne({ _id: revisionId, ownerId: revision.ownerId }, { session });
    return row
      ? revisionSource(db, row as RevisionLink, session, depth + 1)
      : "unknown";
  };
  if (revision.revalidatedFrom) return follow(revision.revalidatedFrom);
  const operation = revision.provenance.operationId;
  if (operation.startsWith("reuse:")) return follow(operation.slice(6));
  if (revision.content.kind === "book-manifest") {
    const parts: PartSource[] = [];
    for (const source of revision.sources)
      parts.push(await follow(source.revisionId));
    for (const { assetId } of revision.assets)
      parts.push(await assetSource(db, revision.ownerId, assetId, session));
    return parts.includes("fake")
      ? "fake"
      : !parts.length || parts.includes("unknown")
        ? "unknown"
        : "real";
  }
  if (revision.assets.length === 1)
    return assetSource(
      db,
      revision.ownerId,
      revision.assets[0].assetId,
      session,
    );
  return sourceOf(
    await readCallOrigin(
      db,
      {
        ownerId: revision.ownerId,
        productionId: revision.productionId,
        callId: operation,
      },
      session,
    ),
  );
}

export async function assessmentSource(
  db: Db,
  row: Pick<AssessmentV2, "ownerId" | "productionId" | "callId">,
  session?: ClientSession,
) {
  return sourceOf(await readCallOrigin(db, row, session));
}

/** Which of these parts are fake. Unknown older parts are not marked. Owners
 * without any simulated call (always so in production) need only one read. */
export async function fakeParts(
  db: Db,
  ownerId: string,
  parts: { revisionIds?: string[]; assetIds?: string[] },
) {
  const fake = new Set<string>();
  const { revisionIds = [], assetIds = [] } = parts;
  if (!revisionIds.length && !assetIds.length) return fake;
  if (!(await hasSimulatedCalls(db, ownerId))) return fake;
  const revisions = await db
    .collection<RevisionV2>("bookletRevisions")
    .find({ ownerId, _id: { $in: [...new Set(revisionIds)] } })
    .toArray();
  for (const row of revisions)
    if ((await revisionSource(db, row)) === "fake") fake.add(row._id);
  for (const assetId of new Set(assetIds))
    if ((await assetSource(db, ownerId, assetId)) === "fake") fake.add(assetId);
  return fake;
}

/** Whether any part of these book versions was simulated, even if discarded. */
export async function fakeProductions(
  db: Db,
  ownerId: string,
  productionIds: string[],
) {
  const fake = new Set<string>();
  if (!productionIds.length) return fake;
  if (
    !(await hasSimulatedCalls(db, ownerId)) &&
    !(await hasFakeProviderRun(db, ownerId))
  )
    return fake;
  for (const productionId of productionIds)
    if ((await evidenceStatus(db, ownerId, productionId)) === "contains-fake")
      fake.add(productionId);
  return fake;
}

async function hasSimulatedCalls(db: Db, ownerId: string) {
  return !!(await origins(db).findOne(
    { ownerId, simulated: true },
    { projection: { _id: 1 } },
  ));
}

/** D8 caveat: books made with `DIFY_MODE=fake`, including those made before
 * source records existed, ran on the fake provider. Each Run saved that mode
 * in its binding, so read it there, never from the current environment. */
async function hasFakeProviderRun(
  db: Db,
  ownerId: string,
  productionId?: string,
  session?: ClientSession,
) {
  return !!(await db.collection<AiJob>("aiJobs").findOne(
    {
      uid: ownerId,
      "run.target.adapter": "booklet",
      ...(productionId ? { "run.target.id": productionId } : {}),
      "binding.mode": "fake",
    },
    { session, projection: { _id: 1 } },
  ));
}

export type EvidenceStatus = "contains-fake" | "no-fake";
/** D8: whether this version may be used as evidence. Any fake work counts,
 * even if discarded, and follows anything reused from another version. Parts
 * with no source record count as Real. */
export async function evidenceStatus(
  db: Db,
  ownerId: string,
  productionId: string,
  session?: ClientSession,
  seen = new Set<string>(),
): Promise<EvidenceStatus> {
  if (seen.has(productionId)) return "no-fake";
  seen.add(productionId);
  const owned = { ownerId, productionId };
  if (
    (await origins(db).findOne({ ...owned, simulated: true }, { session })) ||
    (await hasFakeProviderRun(db, ownerId, productionId, session))
  )
    return "contains-fake";
  // A new version started from a fake version inherits its mark (D8).
  const production = await db
    .collection<{ _id: string; sourceProductionId?: string | null }>(
      "bookletProductions",
    )
    .findOne(
      { _id: productionId, ownerId },
      { session, projection: { sourceProductionId: 1 } },
    );
  if (
    production?.sourceProductionId &&
    (await evidenceStatus(
      db,
      ownerId,
      production.sourceProductionId,
      session,
      seen,
    )) === "contains-fake"
  )
    return "contains-fake";
  // Reused parts keep the version they came from, including through its own reuse.
  const reused = await db
    .collection<RevisionV2>("bookletRevisions")
    .find(
      { ...owned, "provenance.operationId": /^reuse:/ },
      { session, projection: { "provenance.operationId": 1 } },
    )
    .toArray();
  const parents = await db
    .collection<RevisionV2>("bookletRevisions")
    .find(
      {
        ownerId,
        _id: { $in: reused.map((row) => row.provenance.operationId.slice(6)) },
      },
      { session, projection: { productionId: 1 } },
    )
    .toArray();
  for (const parent of new Set(parents.map((row) => row.productionId))) {
    if (parent === productionId) continue;
    if (
      (await evidenceStatus(db, ownerId, parent, session, seen)) ===
      "contains-fake"
    )
      return "contains-fake";
  }
  return "no-fake";
}

/** Admin summary: attempts the app simulated, and the books they exclude. */
export async function simulatedSummary(db: Db, session?: ClientSession) {
  const counts = { text: 0, image: 0, reviews: 0 };
  const groups = await origins(db)
    .aggregate<{ _id: string | null; calls: number }>(
      [
        { $match: { simulated: true } },
        {
          $lookup: {
            from: "bookletWork",
            let: { o: "$ownerId", p: "$productionId", c: "$callId" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$ownerId", "$$o"] },
                      { $eq: ["$productionId", "$$p"] },
                      { $eq: ["$callId", "$$c"] },
                    ],
                  },
                },
              },
              { $project: { service: 1 } },
            ],
            as: "work",
          },
        },
        { $group: { _id: { $first: "$work.service" }, calls: { $sum: 1 } } },
      ],
      { session },
    )
    .toArray();
  for (const group of groups)
    if (group._id === "image-executor") counts.image += group.calls;
    else if (group._id === "quality-reviewer") counts.reviews += group.calls;
    else counts.text += group.calls;
  const books = await origins(db)
    .aggregate<{
      _id: { ownerId: string; productionId: string };
      calls: number;
      latest: Date;
    }>(
      [
        { $match: { simulated: true } },
        {
          $group: {
            _id: { ownerId: "$ownerId", productionId: "$productionId" },
            calls: { $sum: 1 },
            latest: { $max: "$createdAt" },
          },
        },
        { $sort: { latest: -1, _id: 1 } },
        { $limit: 20 },
      ],
      { session },
    )
    .toArray();
  // D8: versions made on the fake provider are excluded too, even with no
  // simulated call records.
  const runs = await db
    .collection<AiJob>("aiJobs")
    .aggregate<{
      _id: { ownerId: string; productionId: string };
      runs: number;
      latest: Date;
    }>(
      [
        {
          $match: { "binding.mode": "fake", "run.target.adapter": "booklet" },
        },
        {
          $group: {
            _id: { ownerId: "$uid", productionId: "$run.target.id" },
            runs: { $sum: 1 },
            latest: { $max: "$createdAt" },
          },
        },
        { $sort: { latest: -1, _id: 1 } },
        { $limit: 20 },
      ],
      { session },
    )
    .toArray();
  type Row = {
    ownerId: string;
    productionId: string;
    calls: number;
    fakeRuns: number;
    latest: number;
  };
  const merged = new Map<string, Row>();
  const key = (id: { ownerId: string; productionId: string }) =>
    `${id.ownerId}\u0000${id.productionId}`;
  const entry = (id: { ownerId: string; productionId: string }) => {
    let row = merged.get(key(id));
    if (!row)
      merged.set(key(id), (row = { ...id, calls: 0, fakeRuns: 0, latest: 0 }));
    return row;
  };
  for (const row of books) {
    const listed = entry(row._id);
    listed.calls = row.calls;
    listed.latest = Math.max(listed.latest, row.latest?.getTime() ?? 0);
  }
  for (const row of runs) {
    const listed = entry(row._id);
    listed.fakeRuns = row.runs;
    listed.latest = Math.max(listed.latest, row.latest?.getTime() ?? 0);
  }
  const shown = [...merged.values()]
    .sort(
      (a, b) =>
        b.latest - a.latest ||
        a.ownerId.localeCompare(b.ownerId) ||
        a.productionId.localeCompare(b.productionId),
    )
    .slice(0, 20);
  // Each source was cut to 20 before merging, so fill in a count the other
  // source left out for a version that is shown.
  for (const row of shown) {
    const owned = { ownerId: row.ownerId, productionId: row.productionId };
    if (!row.calls)
      row.calls = await origins(db).countDocuments(
        { ...owned, simulated: true },
        { session },
      );
    if (!row.fakeRuns)
      row.fakeRuns = await db.collection<AiJob>("aiJobs").countDocuments(
        {
          uid: row.ownerId,
          "run.target.adapter": "booklet",
          "run.target.id": row.productionId,
          "binding.mode": "fake",
        },
        { session },
      );
  }
  return {
    ...counts,
    books: shown.map(({ productionId, calls, fakeRuns }) => ({
      productionId,
      calls,
      fakeRuns,
    })),
  };
}
