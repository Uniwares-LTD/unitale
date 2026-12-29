import { z } from "zod";
import {
  bookStages,
  doneLines,
  pauseMessages,
  type PauseMessage,
  stepLines,
  storyboardGroups,
} from "./page-progress";
import { bookletIdSchema, briefSchema } from "./contracts";
import { bookletReplySchema, bookletTurnSchema } from "./turn-contract";

// Client-safe public booklet commands and DTOs (version 1 of the public contract;
// a breaking shape needs explicit versioning, see contracts.md). Server records,
// policy rows, provider bindings and execution evidence never cross this boundary.
const id = bookletIdSchema;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().int().positive().safe();
const count = z.number().int().nonnegative().safe();
// Browser-generated once per intended action and reused on every retry of it.
const key = z.uuid();
const category = z.enum(["story", "style", "reference", "page"]);

export const bookletQuoteCommandSchema = z.strictObject({
  action: z.literal("quote"),
  catalogId: id,
});
export const bookletStartCommandSchema = z.strictObject({
  action: z.literal("start"),
  key,
  catalogId: id,
  revision: positive,
  quoteHash: hash,
  // Explicit financial consent: the exact credits the user accepted.
  acceptedCredits: positive,
  title: z.string().trim().min(1).max(160),
  brief: briefSchema,
});
// Conversational start from the idea alone; the server derives the title and
// brief (see the facade). Consent is the same exact quote and credits.
export const bookletIdeaStartCommandSchema = z.strictObject({
  action: z.literal("start-idea"),
  key,
  catalogId: id,
  revision: positive,
  quoteHash: hash,
  acceptedCredits: positive,
  idea: z.string().trim().min(1).max(4000),
  language: z.enum(["en", "ar"]),
});
export const bookletCreationCommandSchema = z.discriminatedUnion("action", [
  bookletQuoteCommandSchema,
  bookletStartCommandSchema,
  bookletIdeaStartCommandSchema,
]);

const revisionScope = {
  requestId: key,
  expectedVersion: positive,
  category,
  subjects: z.array(id).max(100),
};
export const bookletProductionCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("quote-revision"), ...revisionScope }),
  z.strictObject({
    action: z.literal("start-revision"),
    ...revisionScope,
    quoteHash: hash,
    acceptedCredits: count,
    // R06 at a question: the creator's typed change is their reply to the open question.
    // The waiting Run ends on it, then the revision starts at the accepted price.
    question: z
      .strictObject({ key, requestId: z.uuid(), reply: bookletReplySchema })
      .optional(),
  }),
  z.strictObject({ action: z.literal("retry"), key, callId: id }),
  z.strictObject({
    action: z.literal("continue"),
    key,
    // Optional, additive: text typed after the last question expired. The next
    // Manager attempt reads it as that question's `human_response`.
    lateReply: z
      .strictObject({
        requestId: z.uuid(),
        text: z.string().trim().min(1).max(2000),
      })
      .optional(),
  }),
  // Starts the saved committed step that has no Run yet (idempotent by flow).
  z.strictObject({ action: z.literal("resume") }),
  // R06: a finished book's locked story/style/references change only in a new
  // paid version (a successor production); the finished book is kept.
  z.strictObject({
    action: z.literal("start-version"),
    key,
    catalogId: id,
    revision: positive,
    quoteHash: hash,
    acceptedCredits: positive,
    change: z.string().trim().min(1).max(2000),
  }),
  // Finishing as is (owner decision 2026-12-22): at the book-limit pause, the owner ends
  // the book with its accepted pages; nothing runs and nothing is charged.
  z.strictObject({ action: z.literal("finish"), key }),
  // #325: the owner deletes the whole book (every version), or brings it back within
  // 30 days. Both are repeatable without a key: the second press changes nothing.
  z.strictObject({ action: z.literal("delete") }),
  z.strictObject({ action: z.literal("restore") }),
  // The owner's typed reply to one conversation turn (checked against it).
  z.strictObject({
    action: z.literal("reply"),
    key,
    requestId: z.uuid(),
    reply: bookletReplySchema,
  }),
]);

export type BookletStartCommand = z.infer<typeof bookletStartCommandSchema>;
export type BookletIdeaStartCommand = z.infer<
  typeof bookletIdeaStartCommandSchema
>;
export type BookletProductionCommand = z.infer<
  typeof bookletProductionCommandSchema
>;

// Response schemas: the browser parses with these; the server returns their types.
export const bookletPackageSummarySchema = z.object({
  catalogId: z.string(),
  revision: z.number(),
  quoteHash: z.string(),
  credits: z.number(),
  entitlementDays: z.number().nullable(),
  storyPages: z.number(),
  includeCover: z.boolean(),
  maxCharacters: z.number(),
  maxLocations: z.number(),
  maxPanelsPerPage: z.number(),
  styleSamples: z.number(),
  languages: z.array(
    z.object({ tag: z.string(), direction: z.enum(["ltr", "rtl"]) }),
  ),
  allowances: z.array(
    z.object({
      category: z.string(),
      unit: z.enum(["request", "subject"]),
      included: z.number(),
      // Null means additional revisions cannot be purchased.
      extraCredits: z.number().nullable(),
    }),
  ),
  available: z.boolean(),
});
/** The language a new book is made in: the page's own, when the package sells it. */
export const bookStartLanguage = <L extends { tag: string }>(
  languages: readonly L[],
  pageLanguage: string,
) => languages.find((l) => l.tag === pageLanguage) ?? languages[0];
export const bookletEntrySchema = z.object({
  package: bookletPackageSummarySchema.nullable(),
  // #126: every available package on sale, by story pages then price.
  packages: z.array(bookletPackageSummarySchema),
  availableCredits: z.number(),
});
export type BookletEntry = z.infer<typeof bookletEntrySchema>;
/** The balance line that stays in view while a book is made (#251). */
export const bookletBalanceSchema = bookletEntrySchema.pick({
  availableCredits: true,
});
export type BookletBalance = z.infer<typeof bookletBalanceSchema>;
export const bookletPackagePageSchema = z.object({
  rows: z.array(bookletPackageSummarySchema),
  next: z.string().nullable(),
});
export const bookletRunReferenceSchema = z.object({
  productionId: z.string(),
  runId: z.string(),
});
/** The stages that lock while a book is made (R06), in the order they lock. */
export const bookletLockStages = ["story", "style", "references"] as const;
const lockStage = z.enum(bookletLockStages);
const itemCount = z.number().int().nonnegative();
const changedWork = z.object({
  story: z.boolean(),
  style: z.boolean(),
  references: itemCount,
  pages: itemCount,
});
// What confirming a change does to the book (#309, point 4), from the app's saved work.
// `redo` and `keep` count characters and places, and pages; `redraw` counts pictures.
export const bookletChangeEffectSchema = z.object({
  redo: changedWork,
  redraw: z.object({
    samples: itemCount,
    references: itemCount,
    pages: itemCount,
  }),
  keep: changedWork,
  locksNext: lockStage.nullable(),
});
export const bookletRevisionQuoteSchema = z.object({
  quoteHash: z.string(),
  credits: z.number(),
  units: z.number(),
  availableCredits: z.number(),
  // Null on a finished book, whose page edit says what stays itself.
  effect: bookletChangeEffectSchema.nullable().default(null),
});
export const bookletRetryResultSchema = z.object({
  authorized: z.literal(true),
  // Null when the active Manager resumes from its own retry wait.
  continued: bookletRunReferenceSchema.nullable(),
});
// #325: the last moment a deleted book can be brought back; null once it is back.
export const bookletDeletionResultSchema = z.object({
  recoverUntil: z.string().nullable(),
});
export type BookletDeletionResult = z.infer<typeof bookletDeletionResultSchema>;
// Why a version cannot start a page edit or a new version right now (#41):
// a newer version of the book has started, or the other change is running.
// Null: allowed (other rules, such as allowances, still apply).
export const bookletChangeLockSchema = z
  .enum(["newer-version", "busy"])
  .nullable();
export const bookletChangeLocksSchema = z.object({
  pages: bookletChangeLockSchema,
  version: bookletChangeLockSchema,
});
export type BookletChangeLocks = z.infer<typeof bookletChangeLocksSchema>;
// Owned production view: status, saved progress, selected (accepted) results and
// owned original URLs only. No brief, prompts, work, checkpoints or audit data.
export const bookletViewSchema = z.object({
  productionId: z.string(),
  bookletId: z.string(),
  title: z.string(),
  state: z.enum(["draft", "in-progress", "completed", "closed"]),
  version: z.number(),
  expiresAt: z.string().nullable(),
  completed: z.boolean(),
  predecessorId: z.string().nullable(),
  // Any part of this version was made without real AI (staging/local tests).
  simulated: z.boolean(),
  stages: z.object({
    story: z.boolean(),
    style: z.boolean(),
    references: z.boolean(),
  }),
  pages: z.object({ accepted: z.number(), total: z.number() }),
  // R06 revision gates, read from the order's frozen package allowances.
  // `included` is what remains free; `extraCredits` prices each further one
  // (null: none can be bought).
  gates: z.array(
    z.object({
      category: z.enum(["story", "style", "reference", "page"]),
      locked: z.boolean(),
      included: z.number(),
      extraCredits: z.number().nullable(),
    }),
  ),
  // A finished book can start a new paid version (kept as its predecessor).
  newVersion: z.boolean(),
  locks: bookletChangeLocksSchema,
  // Server-computed eligibility; commands still recheck everything.
  actions: z.object({
    running: z.boolean(),
    // A committed step has no Run yet: Resume it (never Continue or revise).
    resume: z.boolean(),
    continue: z.boolean(),
    retry: z.object({ callId: z.string() }).nullable(),
    revisions: z.array(
      z.object({
        category: z.enum(["story", "style", "reference", "page"]),
        unit: z.enum(["request", "subject"]),
        // Style revisions always cover every style sample (server rule).
        allSubjectsRequired: z.boolean(),
        subjects: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            pageRole: z.enum(["cover", "story"]).nullable(),
          }),
        ),
      }),
    ),
  }),
  subjects: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["book", "character", "location", "style-sample", "page"]),
      label: z.string(),
      pageRole: z.enum(["cover", "story"]).nullable(),
      artifacts: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          status: z.enum(["not-started", "in-progress", "selected"]),
          images: z.array(z.object({ assetId: z.string(), url: z.string() })),
        }),
      ),
    }),
  ),
});
export type BookletView = z.infer<typeof bookletViewSchema>;

export const bookletHistoryKinds = ["runs", "versions", "revisions"] as const;
// Owned history pages. Runs link to their Run pages (where decision history
// lives); no provider/native IDs, requests, results or evidence are included.
export const bookletHistorySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("runs"),
    items: z.array(
      z.object({
        runId: z.string(),
        status: z.enum([
          "active",
          "confirming",
          "succeeded",
          "failed",
          "cancelled",
        ]),
        createdAt: z.string().nullable(),
      }),
    ),
    next: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("versions"),
    items: z.array(
      z.object({
        productionId: z.string(),
        state: z.string(),
        current: z.boolean(),
        predecessor: z.boolean(),
        simulated: z.boolean(),
        createdAt: z.string().nullable(),
      }),
    ),
    next: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("revisions"),
    items: z.array(
      z.object({
        revisionId: z.string(),
        ordinal: z.number(),
        selected: z.boolean(),
        current: z.boolean(),
        simulated: z.boolean(),
        createdAt: z.string(),
      }),
    ),
    next: z.string().nullable(),
  }),
]);
export type BookletHistory = z.infer<typeof bookletHistorySchema>;
export type BookletPackageSummary = z.infer<typeof bookletPackageSummarySchema>;
export type BookletPackagePage = z.infer<typeof bookletPackagePageSchema>;
export type BookletRunReference = z.infer<typeof bookletRunReferenceSchema>;
export type BookletRevisionQuote = z.infer<typeof bookletRevisionQuoteSchema>;
export type BookletChangeEffect = z.infer<typeof bookletChangeEffectSchema>;
export type BookletLockStage = (typeof bookletLockStages)[number];
export type BookletRetryResult = z.infer<typeof bookletRetryResultSchema>;
// BOOKLET_START_PENDING when the account already has its maximum of books in
// progress; books waiting for the owner's review count. Retrying soon cannot
// help, so the browser shows its own translated advice for this message.
export const bookletBusyMessage =
  "Several of your books are still in progress. Finish or review one of them, then start this book.";
// Refusals that happen before any charge: the browser may unlock editing.
// Everything else (including BOOKLET_START_PENDING and transport failures)
// keeps the exact request for a same-key retry.
export const bookletEditableErrors: readonly string[] = [
  "INVALID_INPUT",
  "INVALID_CSRF",
  "BOOKLET_CONFLICT",
  "BOOKLET_UNAVAILABLE",
  "BOOKLET_INVALID",
  "CONSUMPTION_CONFLICT",
  "INSUFFICIENT_CREDITS",
  "MODULE_UNAVAILABLE",
  "RATE_LIMITED",
];

// Conversation (checkpoint 10-chat-version). Turns come from the Manager's
// validated human requests; replies from the authentic Run decisions.
export const bookletTurnStatuses = [
  "open", // Awaiting the owner's reply; shown as soon as the Manager asks (#64).
  "sent", // The owner's reply is held or being submitted.
  "confirming", // An uncertain submission awaits the native acknowledgement.
  "answered",
  "stale", // A shown revision changed before a reply.
  "expired",
  "closed", // The Run stopped before a reply.
] as const;
export const bookletConversationSchema = z.object({
  productionId: id,
  title: z.string(),
  idea: z.string(),
  // The book's language tag: agent text is in it, whatever the UI language.
  language: z.string(),
  state: z.enum(["draft", "in-progress", "completed", "closed"]),
  // An attempt is queued or running and no question is open.
  working: z.boolean(),
  activity: z
    .enum([
      "queued",
      "story",
      "art",
      "layout",
      "images",
      "review",
      "retry",
      "working",
      "confirming",
    ])
    .nullable(),
  // The step that runs now and its drafted line (#64, checkpoint 7, S9); null
  // when nothing is dispatched or the operation has no drafted line.
  step: z
    .object({
      stage: z.enum(bookStages).nullable(),
      line: z.enum(stepLines).nullable(),
      index: z.number().int().positive().nullable(),
      total: z.number().int().positive().nullable(),
      // A picture's group, so the storyboard strip knows which pictures it belongs to (K6).
      group: z.enum(storyboardGroups).nullish(),
    })
    .nullable()
    .default(null),
  // Why a stopped book stopped, as one of the drafted messages (S8).
  pause: z.enum(pauseMessages).nullable().default(null),
  // The Manager's own words when it paused on purpose: model text, shown as data.
  // The server caps it at the same length (pauseReasonMax in page-state.ts).
  pauseReason: z.string().max(500).nullable().default(null),
  // The Run only ran out of steps, or crashed, and the server has not yet continued or refused it: the
  // page shows the book carrying on, not a pause (#64, K8).
  autoContinue: z.boolean().default(false),
  // At the book-limit pause: the book can be finished as it is, with its accepted pages
  // (owner decision 2026-12-22). False everywhere else.
  canFinish: z.boolean().default(false),
  // The finished artifacts the creator would recognise, one chat line each.
  finished: z
    .array(
      z.object({
        line: z.enum(doneLines),
        label: z.string().max(160).nullable(),
        index: z.number().int().positive().nullable(),
      }),
    )
    .default([]),
  // The book's pictures by group, for the waiting panel's storyboard strip (#64, K6): whether
  // each is finished and its stored picture. Empty unless the pictures are being made.
  pictures: z
    .array(
      z.object({
        group: z.enum(storyboardGroups),
        tiles: z
          .array(
            z.object({
              done: z.boolean(),
              assetId: z.string().nullable(),
              // The owning production when the picture is inherited from the earlier version.
              source: z.string().nullable().default(null),
            }),
          )
          .max(100),
      }),
    )
    .default([]),
  // The book's picture size, so a picture's place is kept before it loads (row 8).
  canvas: z
    .object({ width: positive, height: positive })
    .nullable()
    .default(null),
  runId: z.string().nullable(),
  completed: z.boolean(),
  // The latest Run finished; its charge is being settled, is settled, or could
  // not be made (#64). Null while it runs, or when no Run has finished.
  charge: z.enum(["confirming", "settled", "failed"]).nullable(),
  // Opaque; the page's long poll waits for it to change (#64).
  stamp: z.string(),
  // Any part of this version was made without real AI (staging/local tests).
  simulated: z.boolean(),
  // The simulated revisions and pictures that the turns below show.
  simulatedParts: z.array(z.string()),
  locks: bookletChangeLocksSchema,
  reader: z
    .object({
      direction: z.enum(["ltr", "rtl"]),
      width: positive,
      height: positive,
      pages: z
        .array(
          z.object({
            assetId: id,
            cover: z.boolean(),
            // The page's picture or its words are simulated.
            simulated: z.boolean(),
            text: z.array(z.string()),
          }),
        )
        .min(1),
    })
    .nullable(),
  // R06 at a question: the scope a change typed at the open turn would revise. Null when
  // the turn shows nothing revisable, so typed text is an ordinary answer.
  change: z
    .object({
      category,
      // soldOut: no included change is left for it and none can be bought.
      subjects: z
        .array(
          z.object({
            id,
            label: z.string(),
            soldOut: z.boolean().default(false),
          }),
        )
        .max(100),
      soldOut: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  // The stages this book can no longer change (R06), so the reply box can say so.
  locked: z.array(lockStage).default([]),
  turns: z.array(
    z.object({
      requestId: z.uuid(),
      createdAt: z.string(),
      status: z.enum(bookletTurnStatuses),
      turn: bookletTurnSchema,
      reply: bookletReplySchema.nullable(),
    }),
  ),
});
export type BookletConversation = z.infer<typeof bookletConversationSchema>;
/**
 * The person cannot move this unfinished book on from its page: its last
 * question expired, or nothing is running, asking or being confirmed.
 */
/** What `conversationPaused`, `autoContinuing` and `libraryStatus` read. */
export type BookletProgress = Pick<
  BookletConversation,
  | "completed"
  | "state"
  | "autoContinue"
  | "turns"
  | "working"
  | "activity"
  | "charge"
>;
/**
 * The server is about to continue a Run that only ran out of steps (#64, K8), and no
 * question waits: the book is working, not paused, on its page and in the library (G22).
 */
export function autoContinuing(c: BookletProgress) {
  const last = c.turns.at(-1);
  return (
    c.autoContinue &&
    c.state === "in-progress" &&
    last?.status !== "expired" &&
    // An open question waits for its answer, whatever ended the Run.
    last?.status !== "open"
  );
}
export function conversationPaused(c: BookletProgress) {
  // A finished book is never paused, unless a change reopened it and stopped (G23).
  if (c.completed && c.state !== "in-progress") return false;
  const last = c.turns.at(-1);
  if (last?.status === "expired") return true;
  if (last?.status === "stale") return false;
  return (
    !c.working &&
    !autoContinuing(c) &&
    c.activity === null &&
    c.charge !== "confirming" &&
    !c.turns.some((t) => t.status === "open" || t.status === "sent")
  );
}
/**
 * The pause the owner's page shows now, or null: `book-conversation.tsx` applies the same
 * rule. `pause` alone is not enough, because the server fills it in for every ended Run.
 */
export function shownPause(
  c: BookletProgress &
    Pick<
      BookletConversation,
      "state" | "pause" | "pauseReason" | "autoContinue"
    >,
): {
  message: PauseMessage | "expired" | "stopped";
  reason: string | null;
} | null {
  // The owner's page shows a charge problem first, also on a finished book.
  if (c.charge === "failed") return { message: "charge-failed", reason: null };
  if (c.charge === "confirming" || c.activity === "confirming") return null;
  if (!conversationPaused(c)) return null;
  if (c.turns.at(-1)?.status === "expired")
    return { message: "expired", reason: null };
  if (c.state !== "in-progress") return { message: "stopped", reason: null };
  // The server is about to continue this book by itself.
  if (c.autoContinue) return null;
  return { message: c.pause ?? "general", reason: c.pauseReason };
}
/**
 * Whether the book page shows its reply box. A paused book shows it only at an expired
 * question, which is answered late there, also when a change reopened a finished book
 * (G23): the notice above says to write the answer below.
 */
export function replyBoxShown(page: {
  completed: boolean;
  paused: boolean;
  expired: boolean;
  /** A question is open, or the book is working. */
  active: boolean;
}) {
  return page.paused ? page.expired : !page.completed || page.active;
}
/**
 * The Library card status (#41 L4): a question waiting for the owner comes
 * first, then a paused book, then work in progress (including a page edit on
 * a finished book), then a finished book.
 */
export type BookletLibraryStatus =
  "needs-answer" | "working" | "ready" | "paused" | "in-progress";
export function libraryStatus(c: BookletProgress): BookletLibraryStatus {
  if (c.turns.some((t) => t.status === "open")) return "needs-answer";
  // An expired question pauses the book even while its job still runs.
  if (conversationPaused(c)) return "paused";
  if (
    c.working ||
    autoContinuing(c) ||
    c.activity !== null ||
    c.charge === "confirming" ||
    c.turns.some((t) => t.status === "sent" || t.status === "confirming")
  )
    return "working";
  return c.completed ? "ready" : "in-progress";
}
/**
 * #325: why a card's book cannot be deleted now: its question waits for the owner's
 * answer, or work is running. Null: nothing known; the server still decides.
 */
export function deleteBlock(
  status: BookletLibraryStatus,
): "question" | "working" | null {
  if (status === "needs-answer") return "question";
  return status === "working" ? "working" : null;
}
export const bookletReplyResultSchema = z.object({
  // "held": kept until the native question exists, then submitted (#64).
  status: z.enum(["held", "submitting", "submitted"]),
});
export type BookletReplyResult = z.infer<typeof bookletReplyResultSchema>;
export const bookletFinishResultSchema = z.object({
  finished: z.literal(true),
});
export type BookletFinishResult = z.infer<typeof bookletFinishResultSchema>;
// The book page's long poll (#64): the new stamp, or null after 25 s unchanged.
// A woken poll also carries the conversation, so the page makes no second request.
export const bookletChangesSchema = z.object({
  stamp: z.string().nullable(),
  conversation: bookletConversationSchema.optional(),
});
