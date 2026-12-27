import "server-only";
import { z } from "zod";
import { fingerprint } from "../foundation/canonical";
import { uiPayloadSchema } from "../../contracts/runs";
import {
  bookletContentV2Schema,
  bookletRetryPolicySchema,
  bookletSourceV2Schema,
  bookletAssessmentV2Schema,
} from "../../../project/booklets/contracts-v2";
import { bookletTurnSchema } from "../../../project/booklets/turn-contract";
import {
  artifactEntrySchema,
  productionDocumentSchema,
  revisionDocumentSchema,
  subjectInputSchema,
  id,
} from "./documents";

export const artifactKindV2Schema = z.enum([
  "concept",
  "outline",
  "description",
  "roster",
  "manuscript",
  "style",
  "image-spec",
  "book-layout",
  "page-spec",
  "reference",
  "page-image",
  "book-manifest",
]);
const subjectV2 = subjectInputSchema.safeExtend({
  artifacts: z.array(
    artifactEntrySchema.extend({ kind: artifactKindV2Schema }),
  ),
});
const count = z.number().int().nonnegative().safe();
// New productions opt in. Existing v1 readers intentionally keep rejecting v2.
export const productionV2Schema = productionDocumentSchema
  .extend({
    documentVersion: z.literal(2),
    subjects: z.array(subjectV2),
    creationHash: z.string().regex(/^[a-f0-9]{64}$/),
    retryPolicy: bookletRetryPolicySchema,
    // D5, snapshotted from the policy at creation (one check unless it says two).
    imageChecks: z.union([z.literal(1), z.literal(2)]),
    // D15: pictures discarded by a failed request check; zero at creation.
    discardedImages: z.number().int().nonnegative().safe(),
    // D23: set by a suspension or a Run cancellation, in that change's own transaction.
    // The next exchange reads it and ends the Run with a pause; start, Continue and a
    // page edit clear it after their own account check. Missing means not flagged.
    stopRequested: z
      // "change": the creator asked for a change at a question, which starts as a
      // revision once the waiting Run has ended (R06).
      .strictObject({
        at: z.date(),
        reason: z.enum(["account", "run", "change"]),
      })
      .optional(),
    // The revision charges whose scope still limits creative work (R06). A change typed
    // at a question before the book is assembled ends when the Manager shows its changed
    // work again; a change after assembly lasts until the next one. Set by revision
    // admission; missing on older productions, read as `revisionChargeId` alone. The
    // funding identity stays `revisionChargeId`: this list only bounds the targets.
    openRevisionChargeIds: z
      .array(z.string().min(1).max(128))
      .max(8)
      .optional(),
    // What each confirmed change added to the book's text and image call limits (#309,
    // change-allowance.ts), written by revision admission with the items it counted then.
    // Missing on a production no change started on since: only its package's limits.
    changeAllowances: z
      .array(
        z.strictObject({
          chargeId: id,
          items: count,
          textCalls: count,
          imageCalls: count,
        }),
      )
      .optional(),
    // D21 (#64 R3): the usage totals an exchange checks its limits against, instead of
    // aggregating the usage records on every call. Text, image and non-paid call
    // counts rise in the same write as their dispatch. All of them are read again
    // exactly from the records after each exchange (readAt), which corrects a total
    // the worker's records moved: Manager turns, open work, steps, elapsed time and
    // cost. Missing until that first read; an exchange then aggregates as before.
    usage: z
      .strictObject({
        textCalls: count,
        imageCalls: count,
        nonPaidCalls: count,
        managerTurns: count,
        unresolved: count,
        active: count,
        steps: count,
        elapsedMs: z.number().nonnegative().nullable(),
        cost: z.strictObject({
          subtotal: z.string().regex(/^(0|[1-9]\d*)(\.\d{1,18})?$/),
          unknownRecords: count,
          otherCurrencyRecords: count,
        }),
        readAt: z.date(),
      })
      .optional(),
    // Finished as is (owner decision 2026-12-22): the creator ended the book at its limit
    // with its accepted manifest while some work the reader never shows was unreviewed;
    // those artifacts are listed. Audit only; a later completion removes it.
    completedAsIs: z
      .strictObject({
        at: z.date(),
        unreviewed: z.array(id).max(1000),
      })
      .optional(),
    checkpointVersion: z.number().int().nonnegative().safe(),
    checkpoint: z.json().nullable(),
  })
  .superRefine((value, ctx) => {
    if (Buffer.byteLength(JSON.stringify(value.checkpoint), "utf8") > 64 * 1024)
      ctx.addIssue({ code: "custom", message: "Checkpoint exceeds 64 KiB." });
    const subjects = value.subjects.map((s) => s.id);
    const artifacts = value.subjects.flatMap((s) =>
      s.artifacts.map((a) => a.id),
    );
    if (
      new Set(subjects).size !== subjects.length ||
      new Set(artifacts).size !== artifacts.length
    )
      ctx.addIssue({ code: "custom", message: "Duplicate embedded identity." });
  });
export const revisionV2Schema = revisionDocumentSchema
  .extend({
    documentVersion: z.literal(2),
    kind: artifactKindV2Schema,
    content: bookletContentV2Schema,
    sources: z.array(bookletSourceV2Schema),
    revalidatedFrom: id.optional(),
  })
  .refine(
    (value) => value.kind === value.content.kind,
    "Revision kind mismatch.",
  );

export const storedProductionSchema = z.union([
  productionDocumentSchema,
  productionV2Schema,
]);
export const storedRevisionSchema = z.union([
  revisionDocumentSchema,
  revisionV2Schema,
]);
export type ProductionV2 = z.infer<typeof productionV2Schema>;
export type RevisionV2 = z.infer<typeof revisionV2Schema>;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const ids = z.array(id).refine((v) => new Set(v).size === v.length);
export const reviewInputV2Schema = z
  .object({
    targetHash: hash,
    targetIds: ids.min(1),
    referencePositions: z
      .array(z.number().int().nonnegative().safe())
      .refine((v) => new Set(v).size === v.length)
      .default([]),
    continuityPairs: z.array(z.json()).default([]),
    pageIds: ids.optional(),
    prepared: z.json().optional(),
    before: z.json().optional(),
    after: z.json().optional(),
    findings: z.array(z.json()).optional(),
    visual: z.boolean().optional(),
  })
  .catchall(z.json());
const scope = {
  _id: hash,
  documentVersion: z.literal(2),
  ownerId: z.string().min(1).max(128),
  productionId: id,
  createdAt: z.date(),
};
export const workRegistrationV2Schema = z.strictObject({
  callId: id,
  runId: id,
  // Constructed by the server gateway from task/target/funding identity, not
  // copied from a model's new invocation ID. Exact requestHash remains separate.
  actionKey: hash,
  requestHash: hash,
  // Exact meaningful request; renewable native file handles/URLs are excluded.
  // Optional for older records and metadata-only internal operations.
  requestPayload: z
    .json()
    .refine(
      (value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= 256 * 1024,
      "Work request exceeds 256 KiB.",
    )
    .optional(),
  service: z.enum([
    "manager",
    "story-planner",
    "manuscript",
    "art-director",
    "page-composer",
    "image-executor",
    "quality-reviewer",
  ]),
  operation: id,
  targetIds: ids,
  sources: z.array(bookletSourceV2Schema),
  category: z.enum(["paidLlm", "paidImage", "nonPaid"]),
  retryOf: id.nullable().default(null),
  reviewScope: z
    .strictObject({
      targetHash: hash,
      referencePositions: z
        .array(z.number().int().nonnegative().safe())
        .refine((v) => new Set(v).size === v.length),
      assetIds: ids.default([]),
      continuityPairs: z.array(z.json()).default([]),
    })
    .nullable()
    .default(null),
  correction: z
    .strictObject({
      rootId: hash,
      family: z.enum(["llm", "image"]),
      findingIds: ids.min(1),
    })
    .nullable()
    .default(null),
});
export const workV2Schema = workRegistrationV2Schema.extend({
  ...scope,
  resultPayload: z
    .json()
    .refine(
      (value) =>
        Buffer.byteLength(JSON.stringify(value), "utf8") <= 1024 * 1024,
      "Work result exceeds 1 MiB.",
    )
    .optional(),
  resultObservation: z
    .strictObject({
      runId: id,
      nodeId: id,
      executionId: id,
      retryIndex: z.number().int().nonnegative().safe().nullable(),
      iterationId: id.nullable(),
      loopId: id.nullable(),
    })
    .optional(),
  status: z.enum([
    "registered",
    "dispatching",
    "succeeded",
    "partial",
    "failed",
    "unknown",
  ]),
  retryOrdinal: z.number().int().nonnegative().safe(),
  correctionRootId: hash,
  retryable: z.boolean(),
  retryNotBefore: z.date().optional(),
  // Why confirmed failed work produced no result: a bounded, redacted line the
  // Manager can read. Set by the native observer, or by worker readback for a
  // dispatch its ended Run never started.
  failureReason: z.string().max(300).optional(),
  evidenceIds: ids,
  updatedAt: z.date(),
  retryAuthorization: z
    .strictObject({
      key: id,
      authorizedAt: z.date(),
      consumedByCallId: id.nullable(),
    })
    .optional(),
  // Step limits (#64, checkpoint 7): set where the row turns dispatching, and from
  // the specialist node's start, so the worker can time the step.
  dispatchedAt: z.date().optional(),
  nodeExecutionId: id.optional(),
  nodeStartedAt: z.date().optional(),
  // The worker stopped this step at its limit; `end` is how the abandoned call ended.
  stop: z
    .strictObject({
      reason: z.literal("step-limit"),
      stoppedAt: z.date(),
      limitSeconds: z.number().int().positive().safe(),
      end: z
        .strictObject({
          at: z.date(),
          outcome: z.enum([
            "succeeded",
            "failed",
            "stopped",
            "running",
            "not-found",
          ]),
          childRunId: z.string().uuid().nullable(),
          durationMs: z.number().int().nonnegative().safe().nullable(),
          tokens: z.number().int().nonnegative().safe().nullable(),
          endedAfterRetry: z.boolean().nullable(),
        })
        .optional(),
    })
    .optional(),
  // Worker-only readback scheduling; never authorizes another provider attempt.
  reconciliation: z
    .strictObject({
      nextAt: z.date().nullable(),
      failedReads: z.number().int().nonnegative().safe(),
      leaseId: z.string().uuid().nullable(),
      leaseUntil: z.date(),
      reason: z.string().max(100).nullable(),
    })
    .optional(),
});
export const assessmentDocumentV2Schema = z.strictObject({
  ...scope,
  callId: id,
  policyBinding: id,
  reviewerBinding: id,
  assessment: bookletAssessmentV2Schema,
  complete: z.boolean(),
  evidenceIds: ids,
});
export const acceptanceDocumentV2Schema = z.strictObject({
  ...scope,
  runId: id,
  revisionId: id,
  contentHash: hash,
  targetIds: ids,
  assetIds: ids,
  evidenceIds: ids,
});
export type WorkV2 = z.infer<typeof workV2Schema>;
export type AssessmentV2 = z.infer<typeof assessmentDocumentV2Schema>;
export type AcceptanceV2 = z.infer<typeof acceptanceDocumentV2Schema>;

// Existing Run raw responses and typed presentation; no parallel form engine.
// A conversational request adds a typed booklet turn (turn-contract.ts); its
// generic cards are then derived by the repository, so `presentation.cards` is empty.
export const humanRequestInputV2Schema = z.strictObject({
  question: z.string().trim().min(1).max(4000),
  targets: z.array(bookletSourceV2Schema).max(100),
  responseContract: z.strictObject({ mode: z.literal("raw-v1") }),
  presentation: z.strictObject({
    version: z.literal(1),
    cards: uiPayloadSchema.shape.cards.max(19),
  }),
  turn: bookletTurnSchema.optional(),
});
export const humanRequestV2Schema = z.strictObject({
  requestId: z.string().uuid(),
  runId: id,
  targets: z.array(bookletSourceV2Schema).max(100),
  responseContract: z.strictObject({ mode: z.literal("raw-v1") }),
  turn: bookletTurnSchema.nullable().default(null),
  presentationHash: z.string().regex(/^[a-f0-9]{64}$/),
  formContent: z.string().max(100000 - "\n{{#$output.response#}}".length),
});

/** A result whose every item asked for input and proposed nothing: nothing was made,
 * so the next request for its target is a first attempt, not a correction (#64, P7
 * real journey 1: a concept sent without its brief answered needs_input). */
export function onlyAskedForInput(result: unknown) {
  const items =
    result !== null && typeof result === "object" && "items" in result
      ? (result as { items?: unknown }).items
      : undefined;
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        (item as { status?: unknown }).status === "needs_input" &&
        !(
          Array.isArray((item as { proposals?: unknown }).proposals) &&
          (item as { proposals: unknown[] }).proposals.length > 0
        ),
    )
  );
}

/** Whether an item for one of `subjectIds` failed and made nothing beside a sibling that was
 * made. The row is `partial`, so it has no retry, and there is no result to correct: only new
 * work can make it (#251, staging 2026-12-27: one of three character plans came back as
 * broken JSON and the book paused). */
export function failedBesideMade(
  previous: {
    status: string;
    requestPayload?: unknown;
    resultPayload?: unknown;
  },
  subjectIds: string[],
) {
  return (
    previous.status === "partial" &&
    askedForInputAbout(previous, subjectIds, { orFailed: true }) &&
    !askedForInputAbout(previous, subjectIds)
  );
}

/** Whether `previous` failed for `subjectIds` and the creator has answered something else
 * since: the answers travel in the request, so its retry is a changed request, and a failed
 * result has no finding to correct. The new request is a first attempt (#251, review of
 * #369). A subject that failed beside one a sibling item made counts too. One change of
 * answers gives one new attempt with its own retries, inside the book's caps. */
export function failedBeforeAnswers(
  previous: {
    status: string;
    requestPayload?: unknown;
    resultPayload?: unknown;
  },
  row: { requestPayload?: unknown },
  subjectIds: string[],
) {
  const answers = (payload: unknown) =>
    fingerprint(
      (payload as { constraints?: { creatorAnswers?: unknown } } | undefined)
        ?.constraints?.creatorAnswers ?? null,
    );
  return (
    (previous.status === "failed" ||
      askedForInputAbout(previous, subjectIds, { orFailed: true })) &&
    answers(previous.requestPayload) !== answers(row.requestPayload)
  );
}

/**
 * What a cast or locations made again for the whole book leaves as it is. The planner returns
 * only what changed (its rules for a revise), while the app registers the roster and every
 * description with that call. Without this a part it left out was asked for again, could
 * never be saved, and the book paused (#251, staging 2026-12-26, run d861a86d). So a part
 * left out keeps its content, now made from the current story, and is reviewed like the rest.
 * Null when there is nothing to keep, or when the work was asked for that subject by itself:
 * a change to one character may not be dropped silently, also when it is sent as a cast made
 * afresh (`constraints.mustDescribe`).
 */
export function keptContent(
  work: { operation: string; status: string; requestPayload?: unknown },
  proposals: { kind?: string; subjectId?: string }[],
  target: { subjectId: string; kind: string },
  current: unknown,
  subjects: {
    id: string;
    kind: string;
    artifacts?: { kind: string; acceptedRevisionId?: string | null }[];
  }[],
) {
  const kind = { cast: "character", locations: "location" }[work.operation];
  const request = z
    .object({
      items: z.array(
        z.object({
          targetId: z.string().optional(),
          targetIds: z.array(z.string()).optional(),
        }),
      ),
      constraints: z
        .object({ mustDescribe: z.array(z.string()).optional() })
        .optional(),
    })
    .safeParse(work.requestPayload);
  const content = z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("roster"), subjectIds: z.array(z.string()) }),
      z.object({ kind: z.literal("description") }).catchall(z.json()),
    ])
    .safeParse(current);
  if (
    !kind ||
    !request.success ||
    !content.success ||
    content.data.kind !== target.kind ||
    !["succeeded", "partial"].includes(work.status)
  )
    return null;
  const is = (id: string | undefined, wanted: string) =>
    subjects.some((s) => s.id === id && s.kind === wanted);
  if (content.data.kind === "roster") {
    if (proposals.some((p) => p.kind === "roster")) return null;
    // Only this call's kind, as a planner's roster is: saving keeps the other kind. A
    // subject described for the first time joins the list. One with an accepted description
    // that is not listed was taken out by an earlier change: describing it again, as every
    // described subject is, does not bring it back (review of #393).
    const described = (id: string) =>
      subjects.some(
        (s) =>
          s.id === id &&
          s.artifacts?.some(
            (a) => a.kind === "description" && a.acceptedRevisionId,
          ),
      );
    const listed = [
      ...content.data.subjectIds,
      ...proposals.map((p) => p.subjectId ?? "").filter((id) => !described(id)),
    ].filter((id) => is(id, kind));
    return { kind: "roster" as const, subjectIds: [...new Set(listed)] };
  }
  const wholeBook = request.data.items.some((item) => {
    const named = [item.targetId, ...(item.targetIds ?? [])];
    return (
      named.includes(target.subjectId) && named.some((id) => is(id, "book"))
    );
  });
  if (
    !is(target.subjectId, kind) ||
    !wholeBook ||
    request.data.constraints?.mustDescribe?.includes(target.subjectId) ||
    askedForInputAbout(work, [target.subjectId], { orFailed: true })
  )
    return null;
  return content.data;
}

/** Whether the planner's checks refused an item for naming a subject the revision did not
 * hold: a changed story may need a new character or place, which only a cast or locations
 * made afresh may name (#251, four times in staging run 3bf40527). */
export function namedBeyondRevision(result: unknown) {
  const items = z
    .object({ items: z.array(z.object({ limitations: z.array(z.string()) })) })
    .safeParse(result);
  return (
    items.success &&
    items.data.items.some((item) =>
      item.limitations.some((text) => text.includes("Revision escaped target")),
    )
  );
}

/** Whether a cast or locations proposed nothing for a subject it was not asked for by
 * itself: one without any version yet still needs its own first attempt (#251). */
export function leftOutOfWhole(
  work: {
    operation: string;
    requestPayload?: unknown;
    resultPayload?: unknown;
  },
  subjectId: string,
) {
  if (!["cast", "locations"].includes(work.operation)) return false;
  const request = z
    .object({
      items: z.array(
        z.object({
          targetId: z.string().optional(),
          targetIds: z.array(z.string()).optional(),
        }),
      ),
    })
    .safeParse(work.requestPayload);
  const result = z
    .object({
      items: z.array(
        z.object({ proposals: z.array(z.object({ subjectId: z.string() })) }),
      ),
    })
    .safeParse(work.resultPayload);
  return (
    request.success &&
    result.success &&
    !request.data.items.some((item) => {
      const named = item.targetIds ?? [item.targetId];
      return named.length === 1 && named[0] === subjectId;
    }) &&
    !result.data.items.some((item) =>
      item.proposals.some((p) => p.subjectId === subjectId),
    )
  );
}

/** The subjects a cast or locations result describes that are not indexed yet, with the name
 * it gives each. One it only lists may be of the other kind, which an index cannot undo. */
export function newSubjects(
  work: { operation: string; resultPayload?: unknown },
  subjects: { id: string }[],
) {
  const found = new Map<string, string>();
  if (!["cast", "locations"].includes(work.operation)) return found;
  const result = z
    .object({
      items: z.array(
        z.object({
          proposals: z.array(
            z.object({
              subjectId: z.string(),
              content: z.object({
                name: z.string().optional(),
                subjectIds: z.array(z.string()).optional(),
              }),
            }),
          ),
        }),
      ),
    })
    .safeParse(work.resultPayload);
  for (const { subjectId, content } of result.success
    ? result.data.items.flatMap((item) => item.proposals)
    : [])
    if (!content.subjectIds && !subjects.some((s) => s.id === subjectId))
      found.set(subjectId, content.name || subjectId);
  return found;
}

/** Whether every item of `work` for one of `subjectIds` only asked for input, though a
 * sibling item made something (#251): nothing was made for those subjects, so the next
 * request for them is a first attempt too. An item names its subjects in `targetId`,
 * `targetIds` or a composition's `input.pageIds`. False when an item names none, when no
 * item names a given subject, or when any item returned a proposal for it: one item may
 * make several subjects (a composition its pages, a cast the book's roster). A proposal's
 * `subjectId` is what its saving matches too. With `orFailed`, an item that failed and
 * proposed nothing counts as well: there is nothing to save for it either. */
export function askedForInputAbout(
  work: { requestPayload?: unknown; resultPayload?: unknown },
  subjectIds: string[],
  { orFailed = false } = {},
) {
  const requested = z
    .object({
      items: z.array(
        z.object({
          itemId: z.string(),
          targetId: z.string().optional(),
          targetIds: z.array(z.string()).optional(),
          input: z
            .object({ pageIds: z.array(z.string()).optional() })
            .optional(),
        }),
      ),
    })
    .safeParse(work.requestPayload);
  const returned = z
    .object({
      items: z.array(
        z.looseObject({
          itemId: z.string(),
          proposals: z.array(z.looseObject({})).default([]),
        }),
      ),
    })
    .safeParse(work.resultPayload);
  if (!requested.success || !returned.success || !subjectIds.length)
    return false;
  const asked = requested.data.items.map((item) => ({
    itemId: item.itemId,
    subjects: [
      ...(item.targetId === undefined ? [] : [item.targetId]),
      ...(item.targetIds ?? []),
      ...(item.input?.pageIds ?? []),
    ],
  }));
  // An item that names no subject may have been for any of them.
  if (asked.some((item) => !item.subjects.length)) return false;
  const made = new Set(
    returned.data.items.flatMap((item) =>
      item.proposals.map((proposal) => proposal.subjectId),
    ),
  );
  return subjectIds.every((subjectId) => {
    if (made.has(subjectId)) return false;
    const itemIds = asked
      .filter((item) => item.subjects.includes(subjectId))
      .map((item) => item.itemId);
    const items = returned.data.items.filter((item) =>
      itemIds.includes(item.itemId),
    );
    return (
      items.length === itemIds.length &&
      onlyAskedForInput({
        items: orFailed
          ? items.map((item) =>
              item.status === "failed"
                ? { ...item, status: "needs_input" }
                : item,
            )
          : items,
      })
    );
  });
}

/**
 * What the Manager reads on the work row of a specialist that only asked for input
 * (#251): the row is stored as `partial`, and once the creator has answered, the result
 * itself is no longer in the context. It says that nothing was made, and why, in the
 * prompt's own words, so the Manager can send the work again. Null for other results.
 */
export function askedForInput(result: unknown) {
  if (!onlyAskedForInput(result)) return null;
  const limitations = (result as { items: { limitations?: unknown }[] }).items
    .flatMap((item) =>
      Array.isArray(item.limitations) ? item.limitations : [],
    )
    .filter((value): value is string => typeof value === "string")
    .slice(0, 3)
    .map((value) => (value.length > 200 ? `${value.slice(0, 199)}…` : value));
  return { proposals: 0, limitations };
}
