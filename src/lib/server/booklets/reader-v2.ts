import "server-only";

/**
 * Who the book is for (ADR 0002, D22 as amended for #455). A new book starts no paid work
 * until the creator has given the child's age or a clear description, or has answered the
 * question about it. The Manager asks and judges the words; the app only checks that they are
 * the creator's own, keeps them as `checkpoint.reader` and gives them to the specialists in
 * place of the brief's "Not stated".
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- The checkpoint is untyped JSON.
type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The brief's audience when the start collected none. */
export const audienceNotStated = "Not stated";
/** The ID of the question that asks for it. */
export const readerQuestionId = "reader";
const readerMax = 120;

export type Reader = {
  /** An `answer` settles it whatever it says, so it may give no age at all. */
  from: "idea" | "answer";
  text: string;
  requestId?: string;
};

/** The reader an answer to the question gives, or null when it answers something else. */
export function readerAnswered(
  interaction: unknown,
  response: unknown,
): Reader | null {
  if (!isObj(interaction)) return null;
  let reply = response;
  if (typeof reply === "string")
    try {
      reply = JSON.parse(reply);
    } catch {
      return null;
    }
  if (!isObj(reply)) return null;
  const questions: unknown[] = Array.isArray(interaction.questions)
    ? interaction.questions.filter(isObj)
    : [interaction.part];
  const replies: unknown[] =
    reply.kind === "answers" && Array.isArray(reply.items)
      ? reply.items.map((item) => (isObj(item) ? item.reply : null))
      : [reply];
  for (const [i, part] of questions.entries()) {
    const given = replies[i];
    if (
      !isObj(part) ||
      part.type !== "question" ||
      part.id !== readerQuestionId ||
      !isObj(given)
    )
      continue;
    const options: Obj[] = Array.isArray(part.options)
      ? part.options.filter(isObj)
      : [];
    const chosen = (Array.isArray(given.choices) ? given.choices : []).map(
      (id) => String(options.find((o) => o.id === id)?.label ?? id),
    );
    const typed = typeof given.text === "string" ? given.text.trim() : "";
    const text = [...chosen, typed].filter(Boolean).join("; ");
    if (!text) continue;
    return {
      from: "answer",
      text: text.slice(0, readerMax),
      requestId: String(interaction.requestId ?? ""),
    };
  }
  return null;
}

/** One spelling for the forms a keyboard or a model writes the same words in. */
function plain(text: string) {
  return text
    .normalize("NFKC")
    .replace(/[\u200c\u200b]/g, " ")
    .replace(/[\p{Cf}\p{Mn}\u0640]/gu, "")
    .replace(/[\u064a\u0649]/g, "\u06cc")
    .replace(/\u0643/g, "\u06a9")
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/\p{Pd}/gu, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether `words` stand in `text` as whole words. */
function holds(text: unknown, words: string) {
  if (typeof text !== "string") return false;
  const within = plain(text);
  const letter = /[\p{L}\p{N}]/u;
  for (
    let at = within.indexOf(words);
    at >= 0;
    at = within.indexOf(words, at + 1)
  )
    if (
      !letter.test(within[at - 1] ?? "") &&
      !letter.test(within[at + words.length] ?? "")
    )
      return true;
  return false;
}

/** Whether this is a new book that has not said who it is for: nothing is made or started,
 * it follows no earlier version, and its brief states no audience. */
export function readerNeeded(
  production: unknown,
  checkpoint: unknown,
  work: unknown,
) {
  if (!isObj(production) || !isObj(production.brief)) return false;
  return (
    production.brief.audience === audienceNotStated &&
    !production.sourceProductionId &&
    !(isObj(checkpoint) && isObj(checkpoint.reader)) &&
    !(Array.isArray(work) && work.length) &&
    !(Array.isArray(production.subjects) ? production.subjects : []).some(
      (subject: Obj) =>
        (subject.artifacts ?? []).some((a: Obj) => !!a.currentRevisionId),
    )
  );
}

const ask =
  'even if told not to ask, ask one question alone: id "reader", kind "single", freeText true, options 2 to 4, 5 to 7, 8 to 10 (ids a, b, c), no way to decline; its prompt asks the age and says why: it decides the story\'s words, length and gentleness.';
/** The refusal while nothing says who the book is for. The Manager learns the rule only here:
 * in its prompt the rule made other decisions worse (paid replay 2026-12-31). The guard keeps
 * 500 characters of it. */
export const readerMissingRefusal =
  'Say how old the child is before any work. If the idea or an answer gives the age or clearly describes them ("my toddler"; not "for kids", an adult or a character), send only this action again plus "reader":"<those exact words, untranslated>". Else, ' +
  ask;
export const readerWordsRefusal =
  'Copy "reader" word for word from the idea or an answer, untranslated, at most ' +
  readerMax +
  " characters: what you sent is not there. If neither says how old the child is, then, " +
  ask;

/** The words a service action names the reader with, and the action without them. The Manager
 * sometimes puts them in the item's input instead of beside it (paid replay 2026-12-31). */
export function takeReader(args: Obj): { words: unknown; args: Obj } {
  const { reader, ...rest } = args;
  let words: unknown = reader;
  if (!Array.isArray(args.items)) return { words, args: rest };
  const items = args.items.map((item: unknown) => {
    if (!isObj(item)) return item;
    const { reader: beside, ...own } = item;
    words ??= beside;
    if (!isObj(own.input) || !("reader" in own.input)) return own;
    const { reader: within, ...input } = own.input;
    words ??= within;
    return { ...own, input };
  });
  return { words, args: { ...rest, items } };
}

/** The reader the Manager's first step names, or why it is refused. */
export function readerNamed(
  words: unknown,
  production: unknown,
  checkpoint: unknown,
): Reader | string {
  if (typeof words !== "string" || !plain(words)) return readerMissingRefusal;
  const said = words.trim();
  const answered: Obj[] =
    isObj(checkpoint) && Array.isArray(checkpoint.answered)
      ? checkpoint.answered.filter(isObj)
      : [];
  const own = [
    isObj(production) && isObj(production.brief) ? production.brief.idea : null,
    ...answered.flatMap((r) => [
      r.text,
      ...(Array.isArray(r.labels) ? r.labels : []),
    ]),
  ];
  if (said.length > readerMax || !own.some((text) => holds(text, plain(said))))
    return readerWordsRefusal;
  return { from: "idea", text: said };
}

/** The brief with the creator's words as its audience, once they are known. */
export function briefWithReader(brief: Obj, checkpoint: unknown): Obj {
  const reader = isObj(checkpoint) ? checkpoint.reader : null;
  if (
    !isObj(reader) ||
    typeof reader.text !== "string" ||
    brief.audience !== audienceNotStated
  )
    return brief;
  return {
    ...brief,
    audience:
      reader.from === "answer"
        ? `Asked how old the child is, the creator answered: ${JSON.stringify(reader.text)}. Where that gives no age, write for ages 4 to 8.`
        : reader.text,
  };
}
