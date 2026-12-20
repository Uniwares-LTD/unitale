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
  ["style", "style"],
  ["book-layout", "layout"],
];

/**
 * The artifacts the creator would recognise that are finished (accepted), in the order
 * a book is made: one chat line each. Specifications and descriptions stay unlisted.
 */
export function finishedOf(
  subjects: readonly {
    id: string;
    kind: string;
    label: string;
    pageRole: string | null;
    artifacts: { kind: string; acceptedRevisionId: string | null }[];
  }[],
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
  for (const [kind, name] of bookDone.slice(0, 5))
    if (book.some((s) => accepted(s, kind))) line(name);
  if (
    subjects.some((s) => s.kind === "style-sample" && accepted(s, "reference"))
  )
    line("sample");
  if (book.some((s) => accepted(s, "book-layout"))) line("layout");
  for (const s of subjects)
    if (
      (s.kind === "character" || s.kind === "location") &&
      accepted(s, "reference")
    )
      line("character", s.label);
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
  // The Manager's own stop at its turn budget is a pause to continue, though the
  // worker records its partial outcome as failed (#64, owner decision 2026-12-15).
  if (input.code === "step_budget") return "general";
  // The app's own guard stopped a Manager that kept sending refused or idle requests:
  // nothing failed, so it reads as a pause to continue (#64, r2-after-1).
  // It names the kind of stop; a second identical stop in a row says it keeps stopping.
  if (guardStopCodes.some((code) => code === input.code)) {
    if (input.repeated) return "keeps-stopping";
    if (input.code === "loop_guard") return "no-progress";
    if (input.code === "retention_failed") return "picture-not-kept";
    return "step-refused";
  }
  // A pause the Manager chose itself, with its reason (owner decision 2026-12-15).
  if (input.code === "paused") return "general";
  if (input.code === "child_failed") return "provider-error";
  if (input.status === "failed" || providerErrors.includes(input.failure ?? ""))
    return "provider-error";
  return "general";
}

/** The usage reason a `usage_gate` pause names in its text, if any. */
export function usageReasonOf(text: unknown) {
  if (typeof text !== "string") return null;
  return usageReasons.find((reason) => text.includes(reason)) ?? null;
}
