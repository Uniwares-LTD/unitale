// What the book page says while a booklet works or after it stops (#64,
// checkpoint 7: S7, S8, S9, D19). Pure, so the mapping is tested without a page.

// ─── Progress lines ──────────────────────────────────────────────────────────

/** A drafted progress line for the step that runs now (Creator wording, S9). */
export const stepLines = [
  "concept",
  "outline",
  "manuscript",
  "style",
  "plan-pictures",
  "picture",
  "check-concept",
  "check-outline",
  "check-manuscript",
  "check-style",
  "check-picture",
] as const;
export type StepLine = (typeof stepLines)[number];
/** The book's stages, in the order the Manager runs them. */
export const bookStages = ["story", "art", "layout", "images"] as const;
export type BookStage = (typeof bookStages)[number];

type Subject = {
  id: string;
  kind: string;
  artifacts: { id: string; kind: string }[];
};

/** A drafted line for an artifact the book has finished (owner decision 2026-12-19). */
export const doneLines = [
  "concept",
  "outline",
  "characters",
  "manuscript",
  "style",
  "sample",
  "layout",
  "character",
  "cover",
  "page",
] as const;
export type DoneLine = (typeof doneLines)[number];
export type FinishedArtifact = {
  line: DoneLine;
  // A character's or place's own name: the creator's or the model's text, shown as data.
  label: string | null;
  // A story page's place among the story pages.
  index: number | null;
};
const bookDone: [string, DoneLine][] = [
  ["concept", "concept"],
  ["outline", "outline"],
  ["roster", "characters"],
  ["manuscript", "manuscript"],
];

/**
 * The artifacts the creator would recognise that are finished (accepted), in the order
 * a book is made: one chat line each. Specifications and descriptions stay unlisted.
 * The style's text is accepted before its sample is drawn and shown, so its line waits
 * until the style is settled: locked by the first character or page picture, or (a new
 * version starts unlocked) with such a picture already kept (#251). `names` holds a
 * subject's current name where it differs from the label it was first given.
 */
export function finishedOf(
  subjects: readonly {
    id: string;
    kind: string;
    label: string;
    pageRole: string | null;
    artifacts: { kind: string; acceptedRevisionId: string | null }[];
  }[],
  {
    styleLocked = false,
    names,
  }: { styleLocked?: boolean; names?: ReadonlyMap<string, string> } = {},
): FinishedArtifact[] {
  const accepted = (subject: (typeof subjects)[number], kind: string) =>
    subject.artifacts.some((a) => a.kind === kind && a.acceptedRevisionId);
  const done: FinishedArtifact[] = [];
  const line = (
    line: DoneLine,
    label: string | null = null,
    index: number | null = null,
  ) => done.push({ line, label, index });
  const book = subjects.filter((s) => s.kind === "book");
  for (const [kind, name] of bookDone)
    if (book.some((s) => accepted(s, kind))) line(name);
  if (
    subjects.some((s) => s.kind === "style-sample" && accepted(s, "reference"))
  )
    line("sample");
  const styled = subjects.some(
    (s) =>
      s.kind !== "style-sample" &&
      (accepted(s, "reference") || accepted(s, "page-image")),
  );
  if ((styleLocked || styled) && book.some((s) => accepted(s, "style")))
    line("style");
  if (book.some((s) => accepted(s, "book-layout"))) line("layout");
  for (const s of subjects)
    if (
      (s.kind === "character" || s.kind === "location") &&
      accepted(s, "reference")
    )
      line("character", names?.get(s.id) ?? s.label);
  const pages = subjects.filter((s) => s.kind === "page");
  for (const s of pages)
    if (s.pageRole === "cover" && accepted(s, "page-image")) line("cover");
  const story = pages.filter((s) => s.pageRole !== "cover");
  story.forEach((s, at) => {
    if (accepted(s, "page-image")) line("page", null, at + 1);
  });
  return done;
}
/** Picture subjects, grouped by the stage whose pictures they are. */
const pictureGroups: Record<string, string[]> = {
  "style-sample": ["style-sample"],
  character: ["character", "location"],
  location: ["character", "location"],
  page: ["page"],
};
/** Where each artifact kind is made; a review shows inside its artifact's stage. */
const stageOfKind: Record<string, BookStage> = {
  concept: "story",
  outline: "story",
  description: "story",
  roster: "story",
  manuscript: "story",
  style: "art",
  "image-spec": "art",
  "book-layout": "layout",
  "page-spec": "layout",
  reference: "images",
  "page-image": "images",
};
const stageOfService: Record<string, BookStage> = {
  "story-planner": "story",
  manuscript: "story",
  "art-director": "art",
  "page-composer": "layout",
  "image-executor": "images",
};
const checkedText: Record<string, StepLine> = {
  concept: "check-concept",
  outline: "check-outline",
  manuscript: "check-manuscript",
  style: "check-style",
};
const pictureKinds = ["image-spec", "reference", "page-image"];

export type BookletStep = {
  stage: BookStage | null;
  line: StepLine | null;
  // For pictures: this picture's place among the current stage's pictures.
  index: number | null;
  total: number | null;
  // For pictures: the group of pictures it belongs to (the storyboard strip's tiles).
  group?: StoryboardGroup | null;
};

/**
 * The step a dispatched work row stands for: its stage, its drafted line, and
 * for pictures "N of M". An operation without a drafted line keeps the stage text.
 */
export function stepOf(
  work: { service: string; operation: string; targetIds: string[] },
  subjects: readonly Subject[],
): BookletStep {
  const target = work.targetIds[0];
  const subject = subjects.find((s) =>
    s.artifacts.some((a) => a.id === target),
  );
  const artifact = subject?.artifacts.find((a) => a.id === target);
  const picture = () => {
    const group = subject ? pictureGroups[subject.kind] : undefined;
    if (!subject || !group) return { index: null, total: null };
    const members = subjects.filter((s) => group.includes(s.kind));
    return {
      group: groupOfSubject[subject.kind] ?? null,
      index: members.findIndex((s) => s.id === subject.id) + 1,
      total: members.length,
    };
  };
  if (work.service === "quality-reviewer") {
    const stage = artifact ? (stageOfKind[artifact.kind] ?? null) : null;
    if (artifact && pictureKinds.includes(artifact.kind)) {
      const place = picture();
      return {
        stage,
        line: place.index ? "check-picture" : null,
        ...place,
      };
    }
    return {
      stage,
      line: artifact ? (checkedText[artifact.kind] ?? null) : null,
      index: null,
      total: null,
    };
  }
  const stage = stageOfService[work.service] ?? null;
  if (work.service === "image-executor") {
    const place = picture();
    return { stage, line: place.index ? "picture" : null, ...place };
  }
  const line: StepLine | null =
    work.service === "story-planner" && work.operation === "concept"
      ? "concept"
      : work.service === "story-planner" && work.operation === "outline"
        ? "outline"
        : work.service === "manuscript" && work.operation === "write"
          ? "manuscript"
          : work.service === "art-director" && work.operation === "style"
            ? "style"
            : (work.service === "art-director" &&
                  work.operation.endsWith("_spec")) ||
                (work.service === "page-composer" &&
                  work.operation === "compose")
              ? "plan-pictures"
              : null;
  return { stage, line, index: null, total: null };
}

// ─── Storyboard strip (#64, K6) ──────────────────────────────────────────────

/** The picture groups of a book: style samples, characters and places, pages. */
export const storyboardGroups = ["style-sample", "character", "page"] as const;
export type StoryboardGroup = (typeof storyboardGroups)[number];
/**
 * One picture of a group as the page data carries it: whether it is accepted, its stored
 * picture, and the production that owns that picture when it is inherited from the
 * version this one was made from (null when this production owns it).
 */
export type StoryboardPicture = {
  done: boolean;
  assetId: string | null;
  source: string | null;
};
export type StoryboardPictures = {
  group: StoryboardGroup;
  tiles: StoryboardPicture[];
}[];
const groupOfSubject: Record<string, StoryboardGroup> = {
  "style-sample": "style-sample",
  character: "character",
  location: "character",
  page: "page",
};

/**
 * The picture subjects of a book, grouped like `stepOf` groups them and in its order,
 * each with whether its picture is accepted and which stored picture that is.
 * `pictureOf` maps an accepted revision to its first picture.
 */
export function picturesOf(
  subjects: readonly {
    kind: string;
    artifacts: { kind: string; acceptedRevisionId: string | null }[];
  }[],
  pictureOf: (
    revisionId: string,
  ) => { assetId: string; source: string | null } | null,
): StoryboardPictures {
  const pictures: StoryboardPictures = [];
  for (const group of storyboardGroups) {
    const tiles = subjects
      .filter((s) => groupOfSubject[s.kind] === group)
      .map((s) => {
        const revision = s.artifacts.find(
          (a) =>
            (a.kind === "reference" || a.kind === "page-image") &&
            a.acceptedRevisionId,
        )?.acceptedRevisionId;
        const found = revision ? pictureOf(revision) : null;
        return {
          done: !!revision,
          assetId: found?.assetId ?? null,
          source: found?.source ?? null,
        };
      });
    if (tiles.length) pictures.push({ group, tiles });
  }
  return pictures;
}

export type StoryboardTile = {
  state: "done" | "current" | "pending";
  /** A finished picture's, also kept under the tile that is being redrawn. */
  assetId: string | null;
  source: string | null;
};
export type Storyboard = {
  tiles: StoryboardTile[];
  /** Finished pictures; one being redrawn is not counted. */
  done: number;
  /** Null when the stage's picture count is not known: only the picture being drawn shows. */
  total: number | null;
  /** The tile being drawn, 1-based; null when none is. */
  current: number | null;
};

/**
 * The strip of pictures for the stage being made, from data the page already has and
 * nothing invented. Null for stages without pictures (story, text) and while no
 * picture is being drawn or checked and the images stage has not started.
 */
export function storyboardOf(
  pictures: StoryboardPictures,
  step: BookletStep | null,
  activity: string | null,
): Storyboard | null {
  const drawing = step?.line === "picture" || step?.line === "check-picture";
  if (!drawing && activity !== "images") return null;
  // The step names its group; between steps the first group with unfinished pictures.
  const group = drawing
    ? pictures.find((g) => g.group === step.group)
    : (pictures.find((g) => g.tiles.some((t) => !t.done)) ?? pictures.at(-1));
  if (!group || (drawing && step.total && group.tiles.length !== step.total)) {
    // Nothing known about the stage's pictures: its total, if the step names one,
    // else only the picture being drawn.
    if (!drawing) return null;
    const total = step.total;
    const current = step.index ?? 1;
    const tiles: StoryboardTile[] = total
      ? Array.from({ length: total }, (_, i) => ({
          state:
            i + 1 === current ? ("current" as const) : ("pending" as const),
          assetId: null,
          source: null,
        }))
      : [{ state: "current", assetId: null, source: null }];
    return { tiles, done: 0, total, current };
  }
  // A picture being drawn again (a revision, a correction) is current though its old
  // one is accepted; that old picture stays until the new one replaces it.
  const place = drawing
    ? (step.index ?? group.tiles.findIndex((t) => !t.done) + 1) || null
    : null;
  const current = place && place <= group.tiles.length ? place : null;
  const tiles = group.tiles.map((tile, i): StoryboardTile => ({
    state: i + 1 === current ? "current" : tile.done ? "done" : "pending",
    assetId: tile.done ? tile.assetId : null,
    source: tile.done ? tile.source : null,
  }));
  return {
    tiles,
    done: tiles.filter((t) => t.state === "done").length,
    total: tiles.length,
    current,
  };
}

/** The stage indicator never moves back within a Run (S7). */
export function forwardStage(
  previous: { runId: string | null; stage: number } | null,
  runId: string | null,
  stage: number,
) {
  if (stage < 0) return previous?.runId === runId ? previous.stage : stage;
  return previous?.runId === runId ? Math.max(previous.stage, stage) : stage;
}

/** After this long without a visible change the page says the step takes longer. */
export const LONG_WAIT_MS = 20_000;

// ─── Pause and failure messages ──────────────────────────────────────────────

/**
 * The drafted pause and failure messages (S8). Each says what stopped, that the
 * work so far is saved, whether anything was charged, and one next action.
 */
export const pauseMessages = [
  "step-too-long",
  "step-cannot-retry",
  "retries-on-hold",
  "book-limit",
  "provider-error",
  "charge-failed",
  // P3 (#64): what kind of stop the app's guard made, in plain words.
  "step-refused",
  "no-progress",
  "picture-not-kept",
  "keeps-stopping",
  // K1 (#64): a stop the account, a cancellation or a typed change made, and AI modes off.
  "account-stopped",
  "run-cancelled",
  "change-starting",
  "ai-unavailable",
  // #251: a cause that passes by itself, and a book that only ran out of steps.
  "service-busy",
  "run-length",
  // #271 (2026-12-23): the causes the Manager may name when it pauses (`pauseCauses`).
  "check-unclear",
  "missing-details",
  "cannot-change",
  "not-possible-here",
  "general",
] as const;
export type PauseMessage = (typeof pauseMessages)[number];

/** Job `failure` values the AI worker sets (`src/lib/server/ai/worker.ts`). */
export const workerFailures = [
  "acceptance-unknown",
  "decision-outcome-unconfirmed",
  "invalid-output",
  "partial-success",
  "persona-completion-unavailable",
  "private-context-unavailable",
  "reconciliation-deadline",
  "reference-unavailable",
  "reference-upload-quota",
  "reference-upload-rejected",
  "reference-upload-uncertain",
  "reservation-closed",
  "responder-usage-unavailable",
  "settlement-failed",
  "usage-unavailable",
] as const;
/** Provider failures (`ProviderFailure` in `src/lib/server/ai/types.ts`). */
export const providerFailures = [
  "authentication",
  "invalid-request",
  "rate-limit",
  "unavailable",
  "invalid-response",
  "timeout",
  "transport",
] as const;
/**
 * Provider failures that pass by themselves: waiting a little is the way on (#251).
 * `unavailable` and `transport` are not here: Dify also reports a fault inside the
 * workflow as `unavailable`, so "too busy" could name the wrong cause.
 */
const passingFailures: readonly string[] = [
  "rate-limit",
  "timeout",
] satisfies (typeof providerFailures)[number][];
/**
 * The short list a Manager's pause may name as its `cause` (#271, decision of 2026-12-23),
 * each with the translated message the page shows for it. A pause without a known cause
 * keeps the Manager's own sentence.
 */
export const pauseCauses = {
  check_unclear: "check-unclear",
  missing_details: "missing-details",
  cannot_change: "cannot-change",
  not_possible_here: "not-possible-here",
  not_available: "ai-unavailable",
} as const satisfies Record<string, PauseMessage>;
/** A cause from the list, or null: the value is model output. */
export function pauseCauseOf(value: unknown) {
  return typeof value === "string" && Object.hasOwn(pauseCauses, value)
    ? (value as keyof typeof pauseCauses)
    : null;
}
/** Job statuses. */
export const jobStatuses = [
  "queued",
  "dispatching",
  "running",
  "paused",
  "unknown",
  "needs-review",
  "settlement-blocked",
  "succeeded",
  "failed",
  "cancelled",
] as const;
/** The booklet context's usage reasons behind a `usage_gate` pause. */
export const usageReasons = [
  "ai_modes_unavailable",
  "manager_turn_bound_reached",
  "production_usage_bound_reached",
] as const;
/** Pause codes of the exchange, its checks and the Manager's finish. */
export const pauseCodes = [
  "paused",
  "loop_guard",
  "usage_gate",
  "app_refused",
  "invalid_request",
  // P3: a finished picture could not be kept (exchange-v2 emits it when the store refuses a finished picture).
  "retention_failed",
  "stale_fence",
  "changed_exchange",
  "reply_too_large",
  "image_request",
  "app_error",
  "human_response",
  "step_budget",
  "child_failed",
  "uncertain",
  "stopped_step_retries_on_hold",
  // D23: a suspension or a cancellation stopped the Run at its next exchange.
  "stop_requested",
] as const;
/** Job failures that mean the charge for a finished step could not be made. */
const chargeFailures: readonly string[] = [
  "decision-outcome-unconfirmed",
  "reconciliation-deadline",
  "usage-unavailable",
  "reservation-closed",
  "settlement-blocked",
  "settlement-failed",
];
const providerErrors: readonly string[] = [
  ...providerFailures,
  ...workerFailures.filter((value) => !chargeFailures.includes(value)),
];

/** The guard stops the page names in plain words (P3, #64). */
export const guardStopCodes = [
  "app_refused",
  "invalid_request",
  "loop_guard",
  "retention_failed",
] as const;

/**
 * A guard stop's identity: its code and, when its reason names one, the refused
 * action ("... repeated a begin_work request ...", "... the same X request ...",
 * "... manager's X requests were refused ..."). Stops without an action (an unreadable
 * exchange, no progress, a picture not kept) are identified by their code alone.
 * The reason text is read only to find that action and is never shown.
 */
export function stopKeyOf(code: unknown, text: unknown): string | null {
  if (typeof code !== "string" || !guardStopCodes.some((c) => c === code))
    return null;
  const action =
    typeof text === "string"
      ? /\b(?:repeated an?|refused the same|manager's) ([a-z][a-z_-]*) requests?\b/.exec(
          text,
        )?.[1]
      : undefined;
  return `${code}:${action ?? ""}`;
}

/** The message for a stopped book: from its last Run's finish and the exchange's reason. */
export function pauseMessageFor(input: {
  status?: string | null;
  failure?: string | null;
  code?: string | null;
  usageReason?: string | null;
  // Why a `stop_requested` pause was flagged (the production's `stopRequested.reason`).
  stopReason?: "account" | "run" | "change" | null;
  // A step the worker stopped at its limit: whether it can be tried again.
  stopped?: "retryable" | "final" | null;
  // The previous Run stopped the same way (same `stopKeyOf`): the step keeps stopping.
  repeated?: boolean;
  // The book has used all its text calls (its usage totals): a pause the Manager chose
  // then is the book's limit, as Continue would only pause again (staging 2026-12-22).
  textSpent?: boolean;
  // The cause a Manager's own pause named (`pauseCauses`); anything else is ignored.
  cause?: unknown;
}): PauseMessage {
  if (input.stopped === "retryable") return "step-too-long";
  if (input.stopped === "final") return "step-cannot-retry";
  if (chargeFailures.includes(input.failure ?? "")) return "charge-failed";
  if (input.status === "settlement-blocked") return "charge-failed";
  if (input.code === "stopped_step_retries_on_hold") return "retries-on-hold";
  // K1 (#64, C1): the flag outlives the Run until Continue, a revision or a page edit clears
  // it, so a flag that is gone means the book can simply continue.
  if (input.code === "stop_requested") {
    if (input.stopReason === "account") return "account-stopped";
    if (input.stopReason === "run") return "run-cancelled";
    if (input.stopReason === "change") return "change-starting";
    return "general";
  }
  // C2: set in Administration (AI modes), not by the creator; Continue works once it changes.
  if (
    input.code === "usage_gate" &&
    input.usageReason === "ai_modes_unavailable"
  )
    return "ai-unavailable";
  if (
    input.code === "usage_gate" &&
    (input.usageReason === "production_usage_bound_reached" ||
      input.usageReason === "manager_turn_bound_reached")
  )
    return "book-limit";
  if (input.code === "paused" && input.textSpent) return "book-limit";
  // The Manager's own stop at its turn budget is a pause to continue, though the
  // worker records its partial outcome as failed (#64, owner decision 2026-12-15).
  if (input.code === "step_budget") return "run-length";
  // The app's own guard stopped a Manager that kept sending refused or idle requests:
  // nothing failed, so it reads as a pause to continue (#64, r2-after-1).
  // It names the kind of stop; a second identical stop in a row says it keeps stopping.
  if (guardStopCodes.some((code) => code === input.code)) {
    if (input.repeated) return "keeps-stopping";
    if (input.code === "loop_guard") return "no-progress";
    if (input.code === "retention_failed") return "picture-not-kept";
    return "step-refused";
  }
  // A pause the Manager chose itself: its cause's message (#271, 2026-12-23), or the
  // general one with the Manager's sentence while no known cause is sent.
  if (input.code === "paused") {
    const cause = pauseCauseOf(input.cause);
    return cause ? pauseCauses[cause] : "general";
  }
  if (input.code === "child_failed") return "provider-error";
  if (passingFailures.includes(input.failure ?? "")) return "service-busy";
  if (input.status === "failed" || providerErrors.includes(input.failure ?? ""))
    return "provider-error";
  return "general";
}

/** The usage reason a `usage_gate` pause names in its text, if any. */
export function usageReasonOf(text: unknown) {
  if (typeof text !== "string") return null;
  return usageReasons.find((reason) => text.includes(reason)) ?? null;
}
