import { z } from "zod";
import { bookletSourceV2Schema } from "./contracts-v2";
import { galleryDirector, styleGallery } from "./style-gallery";

// Client-safe booklet conversation contract (version 1). An agent turn is the
// typed presentation of one Manager Human Input request; a reply is the owner's
// typed raw-v1 response to it. Manager chooses which parts appear and in what
// order; the app validates and renders them, and never derives state from them.
const target = bookletSourceV2Schema;
const optionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const label = z.string().trim().min(1).max(160);
const body = (max: number) => z.string().trim().min(1).max(max);
const assetId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const option = z.strictObject({ id: optionId, label });

const prose = z.strictObject({ type: z.literal("prose"), text: body(4000) });
const question = z.strictObject({
  type: z.literal("question"),
  // Names the question when a turn asks several; a reply's item cites it.
  id: optionId.optional(),
  kind: z.enum(["text", "single", "multiple"]),
  prompt: body(500),
  options: z.array(option).max(12),
  // Whether a typed answer is accepted besides (or, for text, instead of) chips.
  freeText: z.boolean(),
});
const overview = z.strictObject({
  type: z.literal("overview"),
  target,
  title: label,
  facts: z
    .array(z.strictObject({ label, value: body(500) }))
    .min(1)
    .max(12),
});
const synopsis = z.strictObject({
  type: z.literal("synopsis"),
  target,
  title: label,
  body: body(6000),
});
const subject = <T extends "character" | "location">(type: T) =>
  z.strictObject({
    type: z.literal(type),
    target,
    name: label,
    description: body(2000),
    assetId: assetId.nullable(),
  });
const styles = z.strictObject({
  type: z.literal("styles"),
  prompt: body(500),
  options: z
    .array(z.strictObject({ id: optionId, label, target, assetId }))
    .min(2)
    .max(6),
});
// Issue 257 (proposal): the Manager sends only the prompt; the app offers its own
// style catalog (style-gallery.ts) plus "let the art director choose".
const gallery = z.strictObject({
  type: z.literal("gallery"),
  prompt: body(500),
});
const image = z.strictObject({
  type: z.literal("image"),
  target,
  assetId,
  alt: body(300),
});
const approval = z.strictObject({
  type: z.literal("approval"),
  target,
  // What is being approved, e.g. "the story outline"; shown with the buttons.
  subject: label,
});
const milestone = z.strictObject({ type: z.literal("milestone"), label });

export const bookletTurnPartSchema = z.discriminatedUnion("type", [
  prose,
  question,
  overview,
  synopsis,
  subject("character"),
  subject("location"),
  styles,
  gallery,
  image,
  approval,
  milestone,
]);
export type BookletTurnPart = z.infer<typeof bookletTurnPartSchema>;
const interactive = new Set(["question", "styles", "gallery", "approval"]);
/** Questions asked together in one turn (owner decision, 2026-12-13). */
export const maxTurnQuestions = 4;
type Question = Extract<BookletTurnPart, { type: "question" }>;
export const turnQuestions = (turn: { parts: BookletTurnPart[] }) =>
  turn.parts.filter((p): p is Question => p.type === "question");
const unique = (values: string[]) => new Set(values).size === values.length;

export const bookletTurnSchema = z
  .strictObject({
    version: z.literal(1),
    parts: z.array(bookletTurnPartSchema).min(1).max(20),
  })
  .superRefine((turn, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    // One reply answers one style choice, gallery or approval, or up to four independent questions.
    const asks = turnQuestions(turn);
    const choices = turn.parts.filter(
      (p) =>
        p.type === "styles" || p.type === "gallery" || p.type === "approval",
    ).length;
    if (
      choices
        ? choices !== 1 || asks.length
        : !asks.length || asks.length > maxTurnQuestions
    )
      issue(
        "A turn needs exactly one style choice or approval, or 1 to 4 questions.",
      );
    else if (
      asks.length > 1 &&
      !(asks.every((q) => q.id) && unique(asks.map((q) => q.id!)))
    )
      issue("Each question in a turn with several needs its own id.");
    if (turn.parts.filter((p) => p.type === "milestone").length > 1)
      issue("A turn has at most one milestone.");
    for (const part of turn.parts) {
      if (part.type === "question") {
        if (!unique(part.options.map((o) => o.id)))
          issue("Question option IDs must be unique.");
        if (
          part.kind === "text" ? part.options.length : part.options.length < 2
        )
          issue("Question options must match its kind.");
        if (part.kind === "text" && !part.freeText)
          issue("A text question accepts typed answers.");
      }
      if (part.type === "styles" && !unique(part.options.map((o) => o.id)))
        issue("Style option IDs must be unique.");
    }
  });
/** The question asked once an item's corrections are used up (#251, decision 3): its id, and
 * the options that keep the version it shows or change it. */
export const correctionsQuestion = {
  id: "corrections",
  keep: "keep",
  change: "change",
};
export type BookletTurn = z.infer<typeof bookletTurnSchema>;

/** The answers a gallery offers, with English labels (server cards, Manager). */
export const galleryOptions = [
  { id: galleryDirector, label: "Let the art director choose" },
  ...styleGallery.map(({ id, label }) => ({ id, label: label.en })),
];

// Every exact revision a turn shows, with the media it shows for it. The server
// binds these to the request targets and to the revisions' retained assets.
export function turnReferences(turn: BookletTurn) {
  return turn.parts.flatMap((part) => {
    switch (part.type) {
      case "overview":
      case "synopsis":
      case "approval":
        return [{ target: part.target, assetId: null }];
      case "character":
      case "location":
        return [{ target: part.target, assetId: part.assetId }];
      case "image":
        return [{ target: part.target, assetId: part.assetId }];
      case "styles":
        return part.options.map((o) => ({
          target: o.target,
          assetId: o.assetId,
        }));
      default:
        return [];
    }
  });
}

const answer = z.strictObject({
  version: z.literal(1),
  kind: z.literal("answer"),
  choices: z.array(optionId).max(12),
  text: z.string().trim().max(2000),
});
export const bookletReplySchema = z.discriminatedUnion("kind", [
  answer,
  // Several questions answered together: one item per question, in turn order.
  z.strictObject({
    version: z.literal(1),
    kind: z.literal("answers"),
    items: z
      .array(z.strictObject({ partId: optionId, reply: answer }))
      .min(2)
      .max(maxTurnQuestions),
  }),
  z.strictObject({ version: z.literal(1), kind: z.literal("approve"), target }),
  // Feedback is never approval: a change request names its target and text.
  z.strictObject({
    version: z.literal(1),
    kind: z.literal("changes"),
    target,
    text: body(2000),
  }),
]);
export type BookletReply = z.infer<typeof bookletReplySchema>;

const sameTarget = (a: z.infer<typeof target>, b: z.infer<typeof target>) =>
  a.artifactId === b.artifactId &&
  a.revisionId === b.revisionId &&
  a.contentHash === b.contentHash;

// Why a reply does not fit its turn. Codes, not copy: the public UI maps them to
// catalog messages and keeps the user's text.
export type ReplyProblem =
  | "unsupported"
  | "approve-or-change"
  | "different-version"
  | "answer-question"
  | "offered-only"
  | "type-answer"
  | "choose-one"
  | "choose-some"
  | "answer-each"
  | "too-long";

/** Whether a reply asks to change what an open turn shows, rather than answer it: text typed
 * instead of the offered choices, or as changes to an approval. A question with no choices
 * is answered in text, and a note beside a choice is its note; words typed at a corrections
 * question say what to change, unless its version is kept (#251). */
export function typedChange(
  interaction: BookletTurn["parts"][number] | null | undefined,
  reply: BookletReply,
) {
  if (reply.kind === "changes") return true;
  if (
    reply.kind !== "answer" ||
    !reply.text.trim() ||
    interaction?.type !== "question"
  )
    return false;
  return interaction.id === correctionsQuestion.id
    ? !reply.choices.includes(correctionsQuestion.keep)
    : !reply.choices.length && interaction.options.length > 0;
}

// A page-edit's text answers the first new turn of its revision Run that takes
// free text. A turn that doesn't (a choice, style or approval) is skipped and
// remembered, so the text waits for one that does instead of being dropped.
export function heldChangeReply(
  held: { text: string; known: Set<string> },
  open: { requestId: string; turn: BookletTurn },
): BookletReply | null {
  if (held.known.has(open.requestId)) return null;
  const reply = { version: 1, kind: "answer", choices: [], text: held.text };
  const checked = checkReply(open.turn, reply);
  if (checked.ok) return checked.reply;
  held.known.add(open.requestId);
  return null;
}

// Validates a reply against the turn it answers.
export function checkReply(
  turn: BookletTurn,
  raw: unknown,
): { ok: true; reply: BookletReply } | { ok: false; reason: ReplyProblem } {
  const parsed = bookletReplySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "unsupported" };
  const reply = parsed.data;
  const asks = turnQuestions(turn);
  if (asks.length > 1) {
    // Every question answered once, in turn order.
    if (reply.kind !== "answers")
      return {
        ok: false,
        reason: reply.kind === "answer" ? "answer-each" : "answer-question",
      };
    if (
      reply.items.length !== asks.length ||
      reply.items.some((item, i) => item.partId !== asks[i].id)
    )
      return { ok: false, reason: "answer-each" };
    for (const [i, item] of reply.items.entries()) {
      const problem = answerProblem(asks[i], item.reply);
      if (problem) return { ok: false, reason: problem };
    }
    // Several long answers can pass the raw response's cap, which the Run would
    // refuse after the reply is held (#64); refuse them here instead.
    if (encodeReply(reply).length > replyTextLimit)
      return { ok: false, reason: "too-long" };
    return { ok: true, reply };
  }
  const part = turn.parts.find(
    (
      p,
    ): p is Extract<
      BookletTurnPart,
      { type: "question" | "styles" | "gallery" | "approval" }
    > => interactive.has(p.type),
  )!;
  if (part.type === "approval") {
    if (reply.kind === "answer" || reply.kind === "answers")
      return { ok: false, reason: "approve-or-change" };
    return sameTarget(reply.target, part.target)
      ? { ok: true, reply }
      : { ok: false, reason: "different-version" };
  }
  if (reply.kind !== "answer") return { ok: false, reason: "answer-question" };
  const problem = answerProblem(part, reply);
  return problem ? { ok: false, reason: problem } : { ok: true, reply };
}

// Why one answer does not fit its question, style choice or gallery, or null.
// A gallery takes one catalog id or the director, or a typed style instead.
export function answerProblem(
  part: Extract<BookletTurnPart, { type: "question" | "styles" | "gallery" }>,
  reply: z.infer<typeof answer>,
): ReplyProblem | null {
  const kind = part.type === "question" ? part.kind : "single";
  const freeText =
    part.type === "question" ? part.freeText : part.type === "gallery";
  const offered = new Set(
    (part.type === "gallery" ? galleryOptions : part.options).map((o) => o.id),
  );
  if (!unique(reply.choices) || reply.choices.some((c) => !offered.has(c)))
    return "offered-only";
  if (reply.text && !freeText) return "offered-only";
  if (kind === "text" && (reply.choices.length || !reply.text))
    return "type-answer";
  // One option at most; a typed note may go with it (the Manager reads both).
  if (
    kind === "single" &&
    (reply.choices.length > 1 || (!reply.choices.length && !reply.text))
  )
    return "choose-one";
  if (kind === "multiple" && !reply.choices.length && !reply.text)
    return "choose-some";
  return null;
}

/** rawResponseTextSchema's cap on the encoded reply (src/lib/contracts/runs.ts). */
export const replyTextLimit = 4000;
// The raw-v1 response text the native Human Input receives.
export function encodeReply(reply: BookletReply) {
  return JSON.stringify(reply);
}

// Fenced block that carries the turn inside the native form content, next to
// the generic `unibase-ui` fallback cards. Exactly one block per form. Decision
// form text comes from the provider: render turns from the validated request
// receipt, and use this only to check that a form carries that same turn.
export const turnFence = "booklet-turn";
export function readTurn(formContent: string): BookletTurn | null {
  const matches = [
    ...formContent.matchAll(/```booklet-turn\n([\s\S]*?)\n```/g),
  ];
  if (matches.length !== 1) return null;
  try {
    const turn = bookletTurnSchema.safeParse(JSON.parse(matches[0][1]));
    return turn.success ? turn.data : null;
  } catch {
    return null;
  }
}
