import "server-only";
import { z } from "zod";
import type { Db } from "mongodb";
import type { CreditActor } from "../store/credit-types";
import { fingerprint } from "../foundation/canonical";
import {
  bookletContentV2Schema,
  bookletSourceV2Schema,
} from "../../../project/booklets/contracts-v2";
import { bookletRepositoryV2 } from "./repository-v2";
import {
  workRegistrationV2Schema,
  reviewInputV2Schema,
  type WorkV2,
  type RevisionV2,
} from "./documents-v2";
import { AppError } from "../../auth-policy";
import { hasTrustedResult } from "./call-origins";
import { bookletConflict } from "./context";
import { id, mutationSchema, type Mutation } from "./documents";
import { requireCorrectionFindingV2 } from "./guards";
import { bookletAssessmentV2Schema } from "../../../project/booklets/contracts-v2";

const bookletImageTargetsV2 = {
  "style-sample": ["reference"],
  character: ["reference"],
  location: ["reference"],
  page: ["page-image"],
} as const;
// Creative responsibilities; Reviewer operations use explicit immutable scopes below.
export const bookletOperationsV2 = {
  "story-planner": {
    concept: { book: ["concept"] },
    outline: { book: ["outline"] },
    cast: { book: ["roster"], character: ["description"] },
    locations: { book: ["roster"], location: ["description"] },
  },
  manuscript: {
    write: { book: ["manuscript"] },
    reconcile_characters: { character: ["description"] },
    reconcile_locations: { location: ["description"] },
  },
  "art-director": {
    style: { book: ["style"] },
    sample_spec: { "style-sample": ["image-spec"] },
    character_spec: { character: ["image-spec"] },
    location_spec: { location: ["image-spec"] },
  },
  "page-composer": {
    paginate: { book: ["book-layout"] },
    compose: { page: ["page-spec"] },
  },
  "image-executor": {
    prepare: bookletImageTargetsV2,
    generate: bookletImageTargetsV2,
  },
} as const;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const ids = z
  .array(id)
  .refine((values) => new Set(values).size === values.length);
// Actual child/source-tool boundary. Bound the whole native-image transfer, not
// product size; Manager must repartition requests that exceed this carrier.
export const bookletReferencesV2Schema = z
  .array(
    z.strictObject({
      assetId: id,
      sha256: hash,
      bytes: z
        .number()
        .int()
        .positive()
        .max(8 * 1024 * 1024),
      nativeFileId: id.optional(),
      url: z.string().max(4096).optional(),
    }),
  )
  .max(16)
  .refine(
    (refs) => refs.reduce((sum, ref) => sum + ref.bytes, 0) <= 8 * 1024 * 1024,
    "Original transfer exceeds 8 MiB: send fewer pictures per call, such as fewer pages per whole-book window, without resizing.",
  );
const childRequest = z.strictObject({
  contractVersion: z.literal(2),
  invocationId: id,
  callId: id,
  service: z.enum([
    "story-planner",
    "manuscript",
    "art-director",
    "page-composer",
    "quality-reviewer",
    "image-executor",
  ]),
  operation: id,
  intent: z.enum(["create", "revise"]),
  items: z
    .array(
      z.strictObject({
        itemId: id,
        input: z.record(z.string(), z.json()),
        targetId: id.optional(),
        targetIds: ids.optional(),
        baseline: z.json().optional(),
        feedback: z.json().optional(),
      }),
    )
    .min(1)
    .max(16),
  sources: z.array(
    bookletSourceV2Schema.extend({ content: bookletContentV2Schema }),
  ),
  references: bookletReferencesV2Schema,
  constraints: z.record(z.string(), z.json()),
});
const registration = z.strictObject({
  childRequest,
  // The app derives the hash from the completed payload; a supplied value must match it.
  requestHash: hash.optional(),
  targets: ids.min(1),
  retryOf: id.nullable().default(null),
  correction: workRegistrationV2Schema.shape.correction,
});
function containsPrivate(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsPrivate);
  return (
    value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([key, value]) =>
        ["runContext", "credentials", "authorization"].includes(key) ||
        containsPrivate(value),
    )
  );
}

/** A ready original as the registration reads it. */
type Original = {
  _id: string;
  bytes: number;
  sha256: string;
  productionId: string;
  attachments?: string[];
};

/** Validate the actual child payload; caller supplies authenticated actor, Run and
 * mutation fence. This registers an intent only, never dispatch authority. */
export async function registerBookletWorkV2(
  db: Db,
  actor: CreditActor,
  productionId: string,
  jobId: string,
  mutation: Mutation,
  raw: unknown,
) {
  mutationSchema
    .extend({ fence: z.number().int().nonnegative().safe() })
    .parse(mutation);
  if (mutation.holderId !== jobId || containsPrivate(raw))
    throw bookletConflict(
      "Pause: private bindings or a foreign Run cannot register child work.",
    );
  const repo = bookletRepositoryV2(db, actor, undefined, {
    atomicMutations: true,
  });
  const p = await repo.getProduction(productionId);
  // The ready originals the request cites, read once for all of them (K10: a page cites up
  // to four references): the byte counts are filled from them and the identities checked.
  const originals = new Map<string, Original | null>();
  const readOriginals = async (assetIds: string[]) => {
    const missing = [...new Set(assetIds)].filter((v) => !originals.has(v));
    if (missing.length) {
      const rows = await db
        .collection<Original>("bookletAssets")
        .find(
          {
            _id: { $in: missing },
            ownerId: actor.uid,
            state: "ready",
            originalAssetId: null,
          } as never,
          {
            projection: {
              bytes: 1,
              sha256: 1,
              productionId: 1,
              attachments: 1,
            },
          },
        )
        .toArray();
      for (const assetId of missing)
        originals.set(
          assetId,
          (rows.find((row) => row._id === assetId) as Original | undefined) ??
            null,
        );
    }
    return originals;
  };
  const value = registration.parse(
    derivePrepareInputs(
      withoutDroppedContext(
        await completeSources(
          await completeRequest(raw, p, async (refs) => {
            const read = await readOriginals(refs.map((ref) => ref.assetId));
            return refs.map((ref) => {
              const row = read.get(ref.assetId);
              return row && row.sha256 === ref.sha256 ? row : null;
            });
          }),
          (revisionId) => repo.getRevision(productionId, revisionId),
          async (artifactId, contentHash) =>
            (
              await db
                .collection<RevisionV2>("bookletRevisions")
                .find(
                  { ownerId: actor.uid, productionId, artifactId, contentHash },
                  { projection: { _id: 1 }, limit: 2 },
                )
                .toArray()
            ).map((row) => row._id),
        ),
      ),
    ),
  );
  const request = value.childRequest;
  if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024)
    throw bookletConflict(
      "Reduce the request: it exceeds its accepted capacity (fewer items, sources or targets).",
    );
  const review = request.service === "quality-reviewer";
  const prepare =
    request.service === "image-executor" && request.operation === "prepare";
  const generate =
    request.service === "image-executor" && request.operation === "generate";
  const supported = (
    review
      ? {}
      : bookletOperationsV2[request.service as keyof typeof bookletOperationsV2]
  ) as Record<string, Readonly<Record<string, readonly string[]>>>;
  const reviewModes = [
    "text",
    "specification",
    "image_request",
    "image",
    "whole_book",
    "correction",
  ];
  if (
    review
      ? !reviewModes.includes(request.operation)
      : !Object.hasOwn(supported, request.operation)
  )
    // Naming the choices lets the Manager correct the request (stage 2a, 2026-12-16:
    // a review sent as "create" was refused twice without them).
    throw bookletConflict(
      `Use a supported operation: ${JSON.stringify(String(request.operation)).slice(0, 80)} is not available for ${JSON.stringify(String(request.service)).slice(0, 80)}. Choices: ${(review ? reviewModes : Object.keys(supported ?? {})).join(", ") || "none"}.`,
    );
  const responsibilities = supported[request.operation];
  if (prepare) {
    if (request.items.length !== 1 || value.targets.length !== 1)
      throw bookletConflict(
        "Prepare requires one image target: send one Prepare per picture, each as the last action of its own decision.",
      );
    const data = request.items[0].input;
    // A bare parse loses the field path: stage 2a (2026-12-16) sent artifact IDs here and
    // the Manager only saw "expected object, received string".
    const inputContent = (field: "specification" | "style") => {
      const parsed = bookletContentV2Schema.safeParse(data[field]);
      if (parsed.success) return parsed.data;
      const where = `childRequest.items.0.input.${field}`;
      const issue = parsed.error.issues[0];
      throw bookletConflict(
        typeof data[field] === "object" && data[field] !== null
          ? `${[where, ...(issue?.path ?? [])].join(".")}: ${issue?.message ?? "Invalid input"}. Copy the full content of the selected ${field} source.`
          : `${where} must be the full content object of the selected ${field} source (copy its content from the source), not an artifact ID or other text.`,
      );
    };
    const specification = inputContent("specification");
    const style = inputContent("style");
    if (
      style.kind !== "style" ||
      (specification.kind !== "image-spec" &&
        specification.kind !== "page-spec") ||
      ![specification, style].every((content) =>
        request.sources.some(
          (source) => source.contentHash === fingerprint(content),
        ),
      )
    )
      throw bookletConflict(
        "Prepare requires exact selected image specification and style sources.",
      );
  }
  if (
    new Set(request.items.map((item) => item.itemId)).size !==
    request.items.length
  )
    throw bookletConflict(
      "Give each item its own itemId: two items share an identity.",
    );
  for (const item of request.items) {
    const selected = item.targetIds ?? (item.targetId ? [item.targetId] : []);
    if (
      request.intent === "revise" &&
      (!selected.length || !item.baseline || !item.feedback)
    )
      throw bookletConflict(
        "Give the revision its selected target, baseline and feedback: one is missing.",
      );
  }
  for (const source of request.sources)
    if (fingerprint(source.content) !== source.contentHash)
      throw bookletConflict(
        "Cite the source unchanged: its content differs from its stored revision.",
      );
  const sourceKeys = request.sources.map((source) =>
    review
      ? fingerprint([source.artifactId, source.revisionId, source.contentHash])
      : source.artifactId,
  );
  if (new Set(sourceKeys).size !== request.sources.length)
    throw bookletConflict(
      review
        ? "Remove the duplicate review source: it is cited twice."
        : "Select one immutable revision per source artifact: several are cited for one.",
    );
  const meaningful = {
    ...request,
    references: request.references.map(({ assetId, sha256, bytes }) => ({
      assetId,
      sha256,
      bytes,
    })),
  };
  const requestHash = fingerprint(meaningful);
  if (value.requestHash !== undefined && value.requestHash !== requestHash)
    throw bookletConflict(
      "Correct the request hash: it differs from the actual payload.",
    );
  if (p.lifecycleState !== "in-progress")
    throw bookletConflict("Pause: child work requires an admitted production.");
  async function requirePreparation(raw: unknown, targets: string[]) {
    const prepared = z
      .object({ callId: id, requestHash: hash })
      .catchall(z.json())
      .parse(raw);
    const { requestHash, ...body } = prepared;
    const preparation = await db.collection<WorkV2>("bookletWork").findOne({
      ownerId: actor.uid,
      productionId: p._id,
      callId: prepared.callId,
      service: "image-executor",
      operation: "prepare",
      category: "nonPaid",
      status: "succeeded",
    });
    const retained = z
      .object({ items: z.array(z.object({ prepared: z.json() })).length(1) })
      .safeParse(preparation?.resultPayload);
    if (
      fingerprint(body) !== requestHash ||
      !preparation ||
      !(await hasTrustedResult(db, preparation)) ||
      !retained.success ||
      fingerprint(retained.data.items[0].prepared) !== fingerprint(prepared) ||
      fingerprint([...preparation.targetIds].sort()) !==
        fingerprint([...targets].sort()) ||
      fingerprint(prepared.sources) !==
        fingerprint(
          request.sources.map(({ artifactId, revisionId, contentHash }) => ({
            artifactId,
            revisionId,
            contentHash,
          })),
        ) ||
      fingerprint(prepared.references) !== fingerprint(meaningful.references)
    )
      throw bookletConflict(
        "Use the exact retained preparation, target, sources and ordered originals.",
      );
    return prepared;
  }
  if (generate) {
    if (request.items.length !== 1 || value.targets.length !== 1)
      throw bookletConflict(
        "Send one image target: Generate takes exactly one.",
      );
    const prepared = await requirePreparation(
      request.items[0].input.prepared,
      value.targets,
    );
    if (prepared.callId === request.callId)
      throw bookletConflict(
        "Use a new callId for Generate: it must differ from the retained Prepare's.",
      );
  }
  const targetSubjects = new Set<string>();
  let allowLocalSubjects = false;
  const reviewScopes = review
    ? request.items.map((item) => reviewInputV2Schema.parse(item.input))
    : [];
  await readOriginals(request.references.map((ref) => ref.assetId));
  for (const ref of request.references) {
    const row = originals.get(ref.assetId);
    const original =
      row && row.sha256 === ref.sha256 && row.bytes === ref.bytes ? row : null;
    if (
      !original ||
      (original.productionId !== p._id &&
        !(await db.collection<RevisionV2>("bookletRevisions").findOne({
          ownerId: actor.uid,
          productionId: p._id,
          documentVersion: 2,
          _id: { $in: original.attachments as string[] },
          assets: { $elemMatch: { assetId: ref.assetId, sha256: ref.sha256 } },
        })))
    )
      throw bookletConflict(
        "Cite the original's exact retained identity: it differs from the owned bytes.",
      );
  }
  if (review) {
    const requested = [
      ...new Set(reviewScopes.flatMap((scope) => scope.targetIds)),
    ].sort();
    if (fingerprint(requested) !== fingerprint([...value.targets].sort()))
      throw bookletConflict(
        "Review scope differs from registered targets: registration.targets must be exactly the IDs in items[].input.targetIds.",
      );
    for (const scope of reviewScopes) {
      if (
        scope.referencePositions.some(
          (position) => position >= request.references.length,
        )
      )
        throw bookletConflict("Review reference position is unavailable.");
      if (
        ["image", "whole_book"].includes(request.operation) &&
        !scope.referencePositions.length
      )
        throw bookletConflict(
          "Include the actual original pixels: this review requires them.",
        );
      if (request.operation === "image_request") {
        const prepared = await requirePreparation(
          scope.prepared,
          scope.targetIds,
        );
        if (prepared.requestHash !== scope.targetHash)
          throw bookletConflict("Review requires the exact prepared request.");
      } else if (request.operation === "whole_book") {
        const selectedManifest = request.sources.find(
          (source) =>
            source.content.kind === "book-manifest" &&
            source.contentHash === scope.targetHash,
        );
        if (!selectedManifest)
          throw bookletConflict(
            "Cite the selected immutable manifest as a source: the whole-book review requires it.",
          );
        const manifest = await db.collection("bookletRevisions").findOne({
          _id: selectedManifest.revisionId as never,
          ownerId: actor.uid,
          productionId: p._id,
          kind: "book-manifest",
          contentHash: scope.targetHash,
        });
        const pages = z
          .object({ pages: z.array(z.object({ pageId: id, assetId: id })) })
          .parse(manifest?.content).pages;
        if (
          !scope.pageIds?.length ||
          scope.pageIds.length > 4 ||
          fingerprint(scope.pageIds) !== fingerprint(scope.targetIds) ||
          scope.pageIds.some(
            (pageId) => !pages.some((page) => page.pageId === pageId),
          ) ||
          scope.pageIds.some((pageId) => {
            const page = pages.find((page) => page.pageId === pageId);
            const original = request.references.find(
              (ref) => ref.assetId === page?.assetId,
            );
            const subject = p.subjects.find(
              (subject) => subject.id === pageId && subject.kind === "page",
            );
            return !request.sources.some(
              (source) =>
                source.content.kind === "page-image" &&
                source.content.asset.assetId === page?.assetId &&
                source.content.asset.sha256 === original?.sha256 &&
                subject?.artifacts.some(
                  (artifact) =>
                    artifact.id === source.artifactId &&
                    artifact.kind === "page-image",
                ),
            );
          }) ||
          scope.pageIds.some(
            (pageId) =>
              !scope.referencePositions.some(
                (position) =>
                  request.references[position].assetId ===
                  pages.find((page) => page.pageId === pageId)!.assetId,
              ),
          )
        )
          throw bookletConflict(
            "Review window must identify its actual manifest pages and originals.",
          );
      } else {
        const selected = request.sources.filter(
          (source) =>
            scope.targetIds.includes(source.artifactId) ||
            p.subjects.some(
              (subject) =>
                scope.targetIds.includes(subject.id) &&
                subject.artifacts.some(
                  (artifact) => artifact.id === source.artifactId,
                ),
            ),
        );
        const exact = selected.filter(
          (source) => source.contentHash === scope.targetHash,
        );
        const covers = (sources: typeof selected) =>
          scope.targetIds.every((target) =>
            sources.some(
              (source) =>
                source.artifactId === target ||
                p.subjects.some(
                  (subject) =>
                    subject.id === target &&
                    subject.artifacts.some(
                      (artifact) => artifact.id === source.artifactId,
                    ),
                ),
            ),
          );
        const identities = selected.map(
          ({ artifactId, revisionId, contentHash }) => ({
            artifactId,
            revisionId,
            contentHash,
          }),
        );
        if (
          !selected.length ||
          !covers(selected) ||
          (!(exact.length === 1 && covers(exact)) &&
            fingerprint(identities) !== scope.targetHash)
        )
          throw bookletConflict(
            "Review hash must identify its selected immutable target or ordered target group.",
          );
        if (
          request.operation === "image" &&
          selected.some((source) => {
            if (
              source.content.kind !== "reference" &&
              source.content.kind !== "page-image"
            )
              return true;
            const assetId = source.content.asset.assetId;
            return !scope.referencePositions.some(
              (position) => request.references[position].assetId === assetId,
            );
          })
        )
          throw bookletConflict("Review omitted its target original.");
        // D5: an image review's request check carries the exact retained preparation the
        // picture was drawn from, for the same targets.
        if (request.operation === "image" && scope.prepared !== undefined) {
          const prepared = z
            .object({ callId: id, requestHash: hash })
            .catchall(z.json())
            .safeParse(scope.prepared);
          const { requestHash: claimed, ...body } = prepared.success
            ? prepared.data
            : { requestHash: "" };
          const preparation = prepared.success
            ? await db.collection<WorkV2>("bookletWork").findOne({
                ownerId: actor.uid,
                productionId: p._id,
                callId: prepared.data.callId,
                service: "image-executor",
                operation: "prepare",
                category: "nonPaid",
                status: "succeeded",
              })
            : null;
          const retained = z
            .object({
              items: z.array(z.object({ prepared: z.json() })).length(1),
            })
            .safeParse(preparation?.resultPayload);
          if (
            !prepared.success ||
            fingerprint(body) !== claimed ||
            !retained.success ||
            fingerprint(retained.data.items[0].prepared) !==
              fingerprint(prepared.data) ||
            fingerprint([...preparation!.targetIds].sort()) !==
              fingerprint([...scope.targetIds].sort())
          )
            throw bookletConflict(
              "Include the exact retained preparation of its picture: a request check needs it.",
            );
        }
        if (
          request.operation === "correction" &&
          (!scope.before ||
            !scope.after ||
            !scope.findings?.length ||
            !request.sources.some(
              (source) => fingerprint(scope.before) === source.contentHash,
            ) ||
            !selected.some(
              (source) => fingerprint(scope.after) === source.contentHash,
            ) ||
            (scope.visual && scope.referencePositions.length < 2))
        )
          throw bookletConflict(
            "Cite exact before and after sources and the original findings: the correction review needs them.",
          );
        if (request.operation === "correction") {
          const before = request.sources.filter(
            (source) => source.contentHash === fingerprint(scope.before),
          );
          for (const finding of bookletAssessmentV2Schema.shape.findings.parse(
            scope.findings,
          )) {
            const original = await requireCorrectionFindingV2(
              db,
              p,
              finding.id,
              scope.targetIds,
              before.map(({ artifactId, revisionId, contentHash }) => ({
                artifactId,
                revisionId,
                contentHash,
              })),
            );
            if (fingerprint(finding) !== fingerprint(original.finding))
              throw bookletConflict(
                "Keep the original confirmed finding unchanged: the correction review altered it.",
              );
          }
        }
      }
    }
  }
  for (const target of review ? [] : value.targets) {
    const subject = p.subjects.find((subject) =>
      subject.artifacts.some((artifact) => artifact.id === target),
    );
    const artifact = subject?.artifacts.find(
      (artifact) => artifact.id === target,
    );
    // Staging Run 6b: the Manager sent outline work for an artifact it never indexed, and
    // the generic refusal didn't tell it what to correct (it repeated the request).
    if (!subject || !artifact)
      throw bookletConflict(
        "Index that artifact first, then send the work: a registration target is not in the production index.",
      );
    if (!responsibilities[subject.kind]?.includes(artifact.kind))
      throw bookletConflict(
        "Choose a creative target with a responsibility for the selected operation: this one has none.",
      );
    if (prepare && request.items[0].input.imageKind !== subject.kind)
      throw bookletConflict(
        "Match the prepared image kind to its registered target: they differ.",
      );
    targetSubjects.add(subject.id);
    if (request.intent === "create" && artifact.kind === "roster")
      allowLocalSubjects = true;
  }
  const existingIds = new Set(
    p.subjects.flatMap((subject) => [
      subject.id,
      ...subject.artifacts.map((artifact) => artifact.id),
    ]),
  );
  for (const item of request.items) {
    // Native pack nodes compare proposal.subjectId with these child selectors.
    // Accounting targets remain artifact IDs, never interchangeable aliases.
    const selected = item.targetIds ?? (item.targetId ? [item.targetId] : []);
    if (
      !review &&
      selected.some(
        (subjectId) =>
          !targetSubjects.has(subjectId) &&
          !(allowLocalSubjects && !existingIds.has(subjectId)),
      )
    )
      throw bookletConflict(
        "Keep the work inside the registered artifact scope: a subject lies outside it.",
      );
  }
  // Name the input a specialist would otherwise fail on after dispatch (#64).
  const requiredInput: Record<string, string> = {
    "page-composer:compose": "pageIds",
    "art-director:character_spec": "descriptionRevisionId",
    "art-director:location_spec": "descriptionRevisionId",
  };
  const needed = requiredInput[request.service + ":" + request.operation];
  if (
    needed &&
    request.items.some((item) => {
      const supplied = item.input[needed];
      return needed === "pageIds"
        ? !Array.isArray(supplied) || !supplied.length
        : typeof supplied !== "string" || !supplied;
    })
  )
    throw bookletConflict(
      needed === "pageIds"
        ? "compose needs items[].input.pageIds: the page subject IDs to compose."
        : request.operation +
            " needs items[].input.descriptionRevisionId: the revisionId of the description source it cites.",
    );
  const actionKey = fingerprint({
    productionId,
    funding: p.revisionChargeId ?? "platform",
    targets: [...value.targets].sort(),
    request: {
      contractVersion: request.contractVersion,
      service: request.service,
      operation: request.operation,
      intent: request.intent,
      items: request.items.map((item) =>
        Object.fromEntries(
          Object.entries(item).filter(([key]) => key !== "itemId"),
        ),
      ),
      sources: meaningful.sources,
      references: meaningful.references,
      constraints: meaningful.constraints,
    },
  });
  const receipt = await repo.registerWork(productionId, {
    ...mutation,
    runId: jobId,
    callId: request.callId,
    service: request.service,
    operation: request.operation,
    requestHash,
    requestPayload: meaningful,
    actionKey,
    category: prepare ? "nonPaid" : generate ? "paidImage" : "paidLlm",
    targetIds: value.targets,
    sources: request.sources.map(({ artifactId, revisionId, contentHash }) => ({
      artifactId,
      revisionId,
      contentHash,
    })),
    retryOf: value.retryOf,
    correction: value.correction,
    reviewScope: review
      ? {
          targetHash: reviewScopes[0].targetHash,
          referencePositions: reviewScopes[0].referencePositions,
          assetIds: reviewScopes[0].referencePositions.map(
            (position) => request.references[position].assetId,
          ),
          continuityPairs: reviewScopes[0].continuityPairs,
        }
      : null,
  });
  // The completed request is what the Manager dispatches, unchanged, under this hash.
  return { ...receipt, requestHash, childRequest: request };
}

/** Fill what the app already knows, so the Manager model need not supply it (#64):
 * empty references and constraints, package limits for the operations whose
 * specialists read them, original byte counts, and a review's registered targets.
 * Supplied values are kept and still checked. The completed request is hashed. In an
 * exchange, `fills-v2.ts` has already completed the request, the purchased picture
 * settings and the pack's constraints included. */
async function completeRequest(
  raw: unknown,
  p: Awaited<
    ReturnType<ReturnType<typeof bookletRepositoryV2>["getProduction"]>
  >,
  readAssets: (
    refs: { assetId: string; sha256: string }[],
  ) => Promise<({ bytes?: number } | null)[]>,
) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(raw) || !record(raw.childRequest)) return raw;
  const child: Record<string, unknown> = { ...raw.childRequest };
  child.references ??= [];
  child.constraints ??= {};
  // A caller that sends its own requestHash has hashed a complete payload: leave it as sent.
  const complete = raw.requestHash !== undefined;
  if (!complete && record(child.constraints)) {
    const pack = p.creativeConfigSnapshot;
    const known: Record<string, Record<string, unknown>> = {
      "story-planner:cast": { maxCharacters: pack.maxCharacters },
      "story-planner:locations": { maxLocations: pack.maxLocations },
      "page-composer:paginate": {
        canvas: { width: pack.canvas.width, height: pack.canvas.height },
        direction: p.brief.language.direction,
        storyPages: pack.storyPages,
        includeCover: pack.includeCover,
        maxPanelsPerPage: pack.maxPanelsPerPage,
      },
    };
    child.constraints = {
      ...known[String(child.service) + ":" + String(child.operation)],
      ...child.constraints,
    };
  }
  if (!complete && Array.isArray(child.references)) {
    const unsized = (
      ref: unknown,
    ): ref is { assetId: string; sha256: string } =>
      record(ref) &&
      ref.bytes === undefined &&
      typeof ref.assetId === "string" &&
      typeof ref.sha256 === "string";
    const wanted = child.references.filter(unsized);
    const found = wanted.length ? await readAssets(wanted) : [];
    child.references = child.references.map((ref: unknown) => {
      const at = wanted.indexOf(ref as never);
      const asset = at < 0 ? null : found[at];
      return typeof asset?.bytes === "number"
        ? { ...(ref as object), bytes: asset.bytes }
        : ref;
    });
    // A picture's preparation stays inside the 8 MiB transfer: the app's own reference
    // pictures follow what it draws, so the last ones are left out first (K10).
    if (child.service === "image-executor" && child.operation === "prepare") {
      const refs = child.references as unknown[];
      const size = () =>
        refs.reduce<number>(
          (sum, ref) =>
            sum +
            (record(ref) && typeof ref.bytes === "number" ? ref.bytes : 0),
          0,
        );
      // A reference left out is no longer cited (withoutDroppedContext), and a drawing
      // left with none is generated, not edited.
      while (refs.length && size() > 8 * 1024 * 1024) {
        const last = refs.pop();
        if (
          record(last) &&
          typeof last.assetId === "string" &&
          Array.isArray(child.items)
        )
          droppedContext.set(child.items, [
            ...(droppedContext.get(child.items) ?? []),
            last.assetId,
          ]);
      }
      if (!refs.length && Array.isArray(child.items))
        for (const item of child.items)
          if (
            record(item) &&
            record(item.input) &&
            record(item.input.settings) &&
            item.input.settings.mode === "edit"
          )
            item.input.settings = { ...item.input.settings, mode: "generate" };
    }
  }
  if (!complete) trimReviewContext(child);
  let targets = raw.targets;
  if (
    targets === undefined &&
    child.service === "quality-reviewer" &&
    Array.isArray(child.items)
  )
    targets = [
      ...new Set(
        child.items.flatMap((item: unknown) =>
          record(item) &&
          record(item.input) &&
          Array.isArray(item.input.targetIds)
            ? item.input.targetIds
            : [],
        ),
      ),
    ];
  return {
    ...raw,
    childRequest: child,
    ...(targets === undefined ? {} : { targets }),
  };
}

/**
 * A review's pictures beside its targets (cited references, a whole-book window's
 * character and location pictures) are context: trailing ones that no item positions or
 * pairs with are left out while the originals exceed the 8 MiB transfer (P7 real
 * journey 3: four pages and their references passed it, and the Manager could not
 * repartition). Targets and paired references are never dropped.
 */
/** The context pictures `trimReviewContext` left out of a request, by its item list. */
const droppedContext = new WeakMap<object, string[]>();

/**
 * A reference revision whose picture was left out is no longer cited: the reviewer is
 * told only about what it is shown (review of #226: a dropped picture stayed a source).
 */
export function withoutDroppedContext(raw: unknown) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(raw) || !record(raw.childRequest)) return raw;
  const child = raw.childRequest;
  const dropped = Array.isArray(child.items)
    ? droppedContext.get(child.items)
    : undefined;
  if (!dropped?.length || !Array.isArray(child.sources)) return raw;
  return {
    ...raw,
    childRequest: {
      ...child,
      sources: child.sources.filter(
        (source: unknown) =>
          !(
            record(source) &&
            record(source.content) &&
            source.content.kind === "reference" &&
            record(source.content.asset) &&
            dropped.includes(String(source.content.asset.assetId))
          ),
      ),
    },
  };
}

export function trimReviewContext(child: Record<string, unknown>) {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (
    child.service !== "quality-reviewer" ||
    !Array.isArray(child.references) ||
    !Array.isArray(child.items)
  )
    return;
  const refs = child.references as unknown[];
  const inputs = child.items
    .map((item: unknown) => (record(item) ? item.input : undefined))
    .filter(record);
  const positioned = new Set(
    inputs.flatMap((input) =>
      Array.isArray(input.referencePositions) ? input.referencePositions : [],
    ),
  );
  const paired = new Set(
    inputs.flatMap((input) =>
      Array.isArray(input.continuityPairs)
        ? input.continuityPairs.map((pair: unknown) =>
            record(pair) ? pair.referenceAssetId : undefined,
          )
        : [],
    ),
  );
  const size = () =>
    refs.reduce<number>(
      (sum, ref) =>
        sum + (record(ref) && typeof ref.bytes === "number" ? ref.bytes : 0),
      0,
    );
  while (refs.length && size() > 8 * 1024 * 1024) {
    const last = refs[refs.length - 1];
    if (
      positioned.has(refs.length - 1) ||
      !record(last) ||
      paired.has(last.assetId)
    )
      break;
    refs.pop();
    if (typeof last.assetId === "string")
      droppedContext.set(child.items, [
        ...(droppedContext.get(child.items) ?? []),
        last.assetId,
      ]);
  }
}

/** Source contents `completeSources` read from stored revisions; only these are
 * trusted to stand in for the Manager's copy. */
const storedContents = new WeakSet<object>();

/** An image `prepare` takes its specification and style from the one cited source of
 * each kind, so the Manager does not copy them: a copy that differs from its source
 * is replaced (r2-after-1, 2026-12-16). Other requests pass unchanged. */
function derivePrepareInputs(raw: unknown) {
  if (typeof raw !== "object" || raw === null) return raw;
  const child = (raw as { childRequest?: unknown }).childRequest;
  if (
    typeof child !== "object" ||
    child === null ||
    (child as { service?: unknown }).service !== "image-executor" ||
    (child as { operation?: unknown }).operation !== "prepare"
  )
    return raw;
  const { items, sources } = child as { items?: unknown; sources?: unknown };
  if (!Array.isArray(items) || items.length !== 1 || !Array.isArray(sources))
    return raw;
  const contents = sources
    .map((source) => (source as { content?: unknown }).content)
    .filter(
      (content): content is { kind: string } =>
        typeof content === "object" &&
        content !== null &&
        storedContents.has(content) &&
        typeof (content as { kind?: unknown }).kind === "string",
    );
  const one = (kinds: string[]) => {
    const found = contents.filter((content) => kinds.includes(content.kind));
    return found.length === 1 ? found[0] : undefined;
  };
  const specification = one(["image-spec", "page-spec"]);
  const style = one(["style"]);
  if (!specification || !style) return raw;
  const item = items[0] as { input?: unknown };
  const input =
    typeof item.input === "object" && item.input !== null ? item.input : {};
  return {
    ...raw,
    childRequest: {
      ...child,
      items: [{ ...item, input: { ...input, specification, style } }],
    },
  };
}

/** Fill each cited source without content from its stored immutable revision, so the
 * Manager never copies source text. Supplied content is still checked against its hash. */
async function completeSources(
  raw: unknown,
  readRevision: (revisionId: string) => Promise<RevisionV2>,
  revisionsWithHash: (
    artifactId: string,
    contentHash: string,
  ) => Promise<string[]>,
) {
  const shape = z
    .object({
      childRequest: z
        .object({ sources: z.array(z.record(z.string(), z.json())).optional() })
        .passthrough(),
    })
    .passthrough()
    .safeParse(raw);
  if (!shape.success || !shape.data.childRequest.sources) return raw;
  const sources = await Promise.all(
    shape.data.childRequest.sources.map(async (source, position) => {
      if (source.content !== undefined) return source;
      const parsedSource = bookletSourceV2Schema.safeParse(source);
      if (!parsedSource.success) {
        const issue = parsedSource.error.issues[0];
        throw bookletConflict(
          `Copy each source exactly as save_revision or the index returned it: ${["childRequest", "sources", position, ...(issue?.path ?? [])].join(".")} ${issue?.message ?? "Invalid input"}.`,
        );
      }
      const cited = parsedSource.data;
      // A retyped revisionId used to surface as "Booklet record not found." with no
      // field (stage 2a, 2026-12-16).
      const revision = await readRevision(cited.revisionId).catch(
        async (error) => {
          if (!(
            error instanceof AppError && error.code === "BOOKLET_NOT_FOUND"
          ))
            throw error;
          // A mistyped revisionId (r2-after-1, 2026-12-16): the artifact and content
          // hash still name exactly one revision of this production, so use it.
          const matches = await revisionsWithHash(
            cited.artifactId,
            cited.contentHash,
          );
          if (matches.length === 1) return readRevision(matches[0]);
          throw bookletConflict(
            `Copy the exact revisionId that save_revision or the index returned for artifact ${JSON.stringify(String(cited.artifactId)).slice(0, 80)}: childRequest.sources.${position}.revisionId ${JSON.stringify(String(cited.revisionId)).slice(0, 80)} is not a revision of this production${matches.length ? ", and several revisions have its contentHash" : ""}.`,
          );
        },
      );
      if (
        revision.artifactId !== cited.artifactId ||
        revision.contentHash !== cited.contentHash
      )
        throw bookletConflict(
          "Cite the source exactly as stored: it does not match its stored revision.",
        );
      storedContents.add(revision.content);
      return { ...source, revisionId: revision._id, content: revision.content };
    }),
  );
  return {
    ...shape.data,
    childRequest: { ...shape.data.childRequest, sources },
  };
}
