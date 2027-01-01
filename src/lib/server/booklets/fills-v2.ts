import "server-only";
import { fingerprint } from "../foundation/canonical";
import { bookletOperationsV2 } from "./work-v2";
import { correctionRootOf } from "./repository-v2";
import { briefWithReader } from "./reader-v2";
import { acceptNext, madeFromOlder } from "./staleness-v2";

/**
 * What the exchange fills in before the guard checks a Manager action (#64, one-package
 * plan P1a). The rule: the model is never the source of a value the system already
 * knows. The Manager names artifacts, subjects and work by their IDs; the app fills in
 * revisions, hashes, item and target identities, copied contents and the purchased
 * settings, and replaces a supplied copy with the stored value. Each refusal starts with
 * what to do, within 100 characters.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;
type Obj = Record<string, J>;

/** A value the app cannot fill: the Manager reads the message and corrects the action. */
export class FillRefusal extends Error {}

export type FillRevision = {
  _id: string;
  artifactId: string;
  subjectId: string;
  kind: string;
  contentHash: string;
  content: Obj;
  assets: { assetId: string; sha256: string }[];
  sources?: { artifactId: string; revisionId: string }[];
};
export type FillWork = {
  callId: string;
  service: string;
  operation: string;
  status: string;
  targetIds: string[];
  sources: { artifactId: string; revisionId: string; contentHash: string }[];
  evidenceIds?: string[];
  requestPayload?: unknown;
  resultPayload?: unknown;
};
/** The stored records the fills read; the exchange binds them to its transaction. */
export type FillStore = {
  /** The production as it stands now: subjects, purchase and brief. */
  production: Obj;
  /** The guard's facts (acceptanceReview, manifestReview, usage), when read. */
  facts: Obj | null;
  /** Revisions of this production by ID, in one read. */
  revisions(ids: string[]): Promise<FillRevision[]>;
  /** IDs of this production's revisions of an artifact with a content hash. */
  revisionsWithHash(artifactId: string, contentHash: string): Promise<string[]>;
  work(callId: string): Promise<FillWork | null>;
  /** Confirmed findings with these IDs, from this production's assessments. */
  findings(ids: string[]): Promise<Obj[]>;
  /** What the reviews holding these findings reviewed, newest review first. */
  reviewed(
    ids: string[],
  ): Promise<{ artifactId: string; revisionId: string }[]>;
  /** The owner the production's records are keyed by. */
  ownerId: string;
  /** A ready original picture of this production by its asset ID. */
  asset(assetId: string): Promise<{ assetId: string; sha256: string } | null>;
  /**
   * Bytes of this production's ready originals by asset ID, in one read (K10). Without it
   * the registration's 8 MiB trim is the only bound.
   */
  sizes?(assetIds: string[]): Promise<Map<string, number>>;
  /** Whether a cast or locations was refused for naming a new subject, and none made since. */
  escaped?(operation: string): Promise<boolean>;
};
/** K10: the originals a picture is drawn beside travel in one transfer of at most this. */
export const referenceBytes = 8 * 1024 * 1024;
/** The image executor takes at most this many reference pictures in one call. */
export const referenceCount = 16;

export const defaultImageModel = "gpt-image-2.5-sunburst";
/** K10: reference pictures a page is drawn beside, at most. */
export const pageReferenceLimit = 4;

/** The subjects of one kind whose name or ID stands as whole words in a specification's own
 * text or keys. Accents and Arabic vowel marks are ignored, and an Arabic name may carry
 * joined words ("ونور", and Nour; "للقمر", to the moon). */
function subjectsNamed(
  spec: unknown,
  candidates: { subject: Obj; description?: Obj }[],
  kind: "character" | "location",
) {
  const plain = (value: string) =>
    value.normalize("NFKD").replace(/\p{M}/gu, "");
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (value && typeof value === "object")
      for (const [key, inner] of Object.entries(value))
        if (key !== "kind" && key !== "pageId") {
          texts.push(key);
          collect(inner);
        }
  };
  collect(spec);
  const text = plain(texts.join("\n"));
  return candidates
    .filter(
      ({ subject, description }) =>
        subject.kind === kind &&
        [subject.id, subject.label, description?.name].some((name) => {
          if (typeof name !== "string" || !plain(name).trim()) return false;
          const words = plain(name)
            .trim()
            .replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")
            .replace(/\s+/g, "\\s+")
            .replace(/^ال/, "(?:ال|لل)");
          return new RegExp(
            `(?<![\\p{L}\\p{N}])[وف]?[بلك]?${words}(?![\\p{L}\\p{N}])`,
            "iu",
          ).test(text);
        }),
    )
    .map(({ subject }) => subject.id as string);
}
const imageModels = [
  "gpt-image-2",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-sunburst-2026-09-08",
];
const reviewModes = [
  "text",
  "specification",
  "image_request",
  "image",
  "whole_book",
  "correction",
];
const textKinds = [
  "concept",
  "outline",
  "description",
  "roster",
  "manuscript",
  "style",
];
const specKinds = ["image-spec", "book-layout", "page-spec"];
const imageKinds = ["reference", "page-image"];

const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const quote = (v: unknown) => JSON.stringify(String(v)).slice(0, 80);
const short = (v: unknown) => quote(v).slice(1, -1);

/** The words the creator chose: each option's label, since its ID ("two") means nothing to
 * a specialist (#251, staging 2026-12-22). An ID the question does not offer stays an ID. */
export function chosenLabels(part: unknown, choices: unknown): string[] {
  const options =
    isObj(part) && Array.isArray(part.options)
      ? part.options.filter(isObj)
      : [];
  return (Array.isArray(choices) ? choices : []).map((id) =>
    String(options.find((o) => o.id === id)?.label ?? id),
  );
}

/** The creator's answers to the latest questions, each with its question's prompt. An approval
 * or a style choice adds only the words typed at it, as earlierAnswers does once a newer
 * question replaces it: else an older answer outweighs the change just asked for (#271).
 * [] when unanswered. */
function creatorAnswers(
  asked: unknown,
): { question: string; answer: string }[] {
  if (!isObj(asked)) return [];
  let reply: unknown = asked.response;
  if (typeof reply === "string")
    try {
      reply = JSON.parse(reply);
    } catch {
      return [];
    }
  if (!isObj(reply)) return [];
  const words = (part: Obj, r: unknown) =>
    isObj(r)
      ? [
          ...chosenLabels(part, r.choices),
          ...(typeof r.text === "string" && r.text.trim() ? [r.text] : []),
        ]
          .join("; ")
          .slice(0, 2000)
      : "";
  const questions = (
    Array.isArray(asked.questions) ? asked.questions : [asked.part]
  ).filter(
    (part): part is Obj =>
      isObj(part) &&
      part.type === "question" &&
      typeof part.prompt === "string",
  );
  const part = asked.part;
  if (!questions.length && isObj(part)) {
    const about = part.prompt ?? part.subject;
    return typeof about === "string" &&
      typeof reply.text === "string" &&
      reply.text.trim()
      ? [{ question: about, answer: reply.text.slice(0, 2000) }]
      : [];
  }
  const replies =
    reply.kind === "answers" && Array.isArray(reply.items)
      ? reply.items.map((item) => (isObj(item) ? item.reply : null))
      : [reply];
  return questions
    .map((part, i) => ({
      question: part.prompt as string,
      answer: words(part, replies[i]),
    }))
    .filter((pair) => pair.answer);
}

/** What the creator chose and typed at earlier questions (the checkpoint's answered list,
 * cut to 160 for prompts/labels, 200 for plain replies, and 500 for pinned change replies):
 * the latest question replaces humanInteraction, so a clarification answered before an
 * approval reached no later specialist (staging 2026-12-21). An entry kept without labels
 * gives only its typed words. Oldest first. */
function earlierAnswers(
  answered: unknown,
  asked: unknown,
): { question: string; answer: string }[] {
  const latest = isObj(asked) ? asked.requestId : undefined;
  return (Array.isArray(answered) ? answered : [])
    .filter(
      (r): r is Obj =>
        isObj(r) && r.requestId !== latest && typeof r.prompt === "string",
    )
    .map((r) => ({
      question: r.prompt as string,
      answer: [...(Array.isArray(r.labels) ? r.labels : []), r.text]
        .filter((v) => typeof v === "string" && v.trim())
        .join("; "),
    }))
    .filter((pair) => pair.answer);
}

/** The subjects and artifacts of the production, by ID. */
function indexOf(production: Obj) {
  const subjects = new Map<string, Obj>();
  const artifacts = new Map<string, { artifact: Obj; subject: Obj }>();
  for (const subject of Array.isArray(production.subjects)
    ? production.subjects
    : []) {
    if (!isObj(subject)) continue;
    subjects.set(subject.id, subject);
    for (const artifact of Array.isArray(subject.artifacts)
      ? subject.artifacts
      : [])
      if (isObj(artifact)) artifacts.set(artifact.id, { artifact, subject });
  }
  return { subjects, artifacts };
}

/**
 * A decision's actions with the artifacts each service writes indexed just before it, when
 * index does not list them (P5 replay, 2026-12-17: the 0.5.0 Manager left that index out in
 * 17 of 62 decisions). The app names them after their subject and kind. Only for a subject
 * that exists (a new character's or place's IDs come from its proposal) and only when the
 * Manager registered no targets; an artifact an earlier action of the decision indexes is
 * listed. A whole-book review reads the page list, so a book without a saved one gets it
 * indexed and saved first (#271: six new books on staging lost a turn to that refusal).
 * `origin` is the position in the Manager's decision, null for the app's actions.
 */
export function withAppIndexes(
  subjects: Obj[],
  actions: Obj[],
): { item: Obj; origin: number | null }[] {
  const listed = new Set<string>();
  const ids = new Set<string>();
  for (const subject of subjects)
    for (const artifact of Array.isArray(subject?.artifacts)
      ? subject.artifacts
      : []) {
      listed.add(subject.id + "\u0000" + artifact.kind);
      ids.add(artifact.id);
    }
  const out: { item: Obj; origin: number | null }[] = [];
  actions.forEach((item, origin) => {
    if (isObj(item) && item.action === "index" && Array.isArray(item.artifacts))
      for (const artifact of item.artifacts)
        if (isObj(artifact)) {
          listed.add(artifact.subjectId + "\u0000" + artifact.kind);
          ids.add(String(artifact.artifactId));
        }
    const table: Obj | undefined =
      isObj(item) && item.action === "service"
        ? ((bookletOperationsV2 as Obj)[String(item.service)] as Obj)?.[
            String(item.operation)
          ]
        : undefined;
    const registered =
      isObj(item?.registration) &&
      Array.isArray(item.registration.targets) &&
      item.registration.targets.length > 0;
    if (table && !registered && Array.isArray(item.items)) {
      const kinds = Object.keys(table);
      const missing: Obj[] = [];
      for (const entry of item.items) {
        // The subjects an item names: targetId, targetIds or a composition's pageIds.
        let named: unknown[] = !isObj(entry)
          ? []
          : entry.targetId !== undefined
            ? [entry.targetId]
            : Array.isArray(entry.targetIds)
              ? entry.targetIds
              : isObj(entry.input) && Array.isArray(entry.input.pageIds)
                ? entry.input.pageIds
                : [];
        if (!named.length && kinds.length === 1) {
          const only = subjects.filter((s) => s?.kind === kinds[0]);
          if (only.length === 1) named = [only[0].id];
        }
        for (const subjectId of named) {
          const subject = subjects.find((s) => s?.id === subjectId);
          if (!subject) continue;
          for (const kind of (table[subject.kind] ?? []) as string[]) {
            if (listed.has(subject.id + "\u0000" + kind)) continue;
            let artifactId = `${subject.id}-${kind}`;
            for (let n = 2; ids.has(artifactId); n++)
              artifactId = `${subject.id}-${kind}-${n}`;
            missing.push({ subjectId: subject.id, artifactId, kind });
            listed.add(subject.id + "\u0000" + kind);
            ids.add(artifactId);
          }
        }
      }
      if (missing.length)
        out.push({
          item: { action: "index", subjects: [], artifacts: missing },
          origin: null,
        });
    }
    const book = subjects.find((s) => s?.kind === "book");
    if (
      item?.action === "service" &&
      item.service === "quality-reviewer" &&
      item.operation === "whole_book" &&
      book
    ) {
      const kind = "book-manifest";
      const own = (Array.isArray(book.artifacts) ? book.artifacts : []).find(
        (a: Obj) => a.kind === kind,
      );
      const before = out.map((entry) => entry.item).filter(isObj);
      const indexed = before
        .flatMap((i) =>
          i.action === "index" && Array.isArray(i.artifacts) ? i.artifacts : [],
        )
        .find((a) => isObj(a) && a.subjectId === book.id && a.kind === kind);
      const artifactId = own?.id ?? indexed?.artifactId ?? kind;
      const saved =
        own?.currentRevisionId ||
        before.some(
          (i) => i.action === "save_revision" && i.artifactId === artifactId,
        );
      if (!saved && !own && !indexed && !ids.has(artifactId)) {
        listed.add(book.id + "\u0000" + kind);
        ids.add(artifactId);
        out.push({
          item: {
            action: "index",
            subjects: [],
            artifacts: [{ subjectId: book.id, artifactId, kind }],
          },
          origin: null,
        });
      }
      if (!saved)
        out.push({
          item: { action: "save_revision", artifactId, content: { kind } },
          origin: null,
        });
    }
    out.push({ item, origin });
  });
  return out;
}

/** Each action's arguments, completed from stored records. */
export async function fillAction(
  action: string,
  raw: Obj,
  store: FillStore,
): Promise<Obj> {
  const args: Obj = structuredClone(raw);
  // The app adds each write's fence; a fence in an action never reaches a child request.
  delete args.fence;
  try {
    const fill = new Filler(store);
    if (action === "service") return await fill.service(args);
    if (action === "request_human") return await fill.requestHuman(args);
    if (action === "record_acceptance") return await fill.acceptance(args);
    if (action === "complete") return await fill.complete(args);
    if (action === "retain_original") return await fill.retain(args);
    if (action === "save_revision") return await fill.save(args);
    if (action === "index") return await fill.index(args);
  } catch (error) {
    // A field of the wrong shape is the Manager's to correct, as the guard treats it.
    if (error instanceof TypeError || error instanceof RangeError) {
      // Logged once by class and action, so a fault in the fills themselves stays visible.
      console.warn(
        JSON.stringify({
          event: "booklet-fill-shape",
          severity: "warn",
          action,
          error: error.name,
        }),
      );
      throw new FillRefusal(
        `Check every field of ${action} against its documented shape: ${error.message}.`,
      );
    }
    throw error;
  }
  return args;
}

/**
 * The brief and the creator's answers, which the creative specialists develop the book
 * from and the reviewer judges it against (staging 2026-12-21, run d6c185b9: a review
 * without them confirmed the creator's own clarification as a defect, and the Manager
 * paused). Also sent with the reviews the app starts itself.
 */
export function creatorFacts(production: Obj): Obj {
  const checkpoint = production.checkpoint;
  if (!isObj(production.brief)) return {};
  const brief = briefWithReader(production.brief, checkpoint);
  const answers = [
    ...earlierAnswers(checkpoint?.answered, checkpoint?.humanInteraction),
    ...creatorAnswers(checkpoint?.humanInteraction),
  ];
  return {
    brief: Object.fromEntries(
      [
        "idea",
        "audience",
        "language",
        "characters",
        "locations",
        "visualPreferences",
      ]
        .filter((name) => brief[name] !== undefined)
        .map((name) => [name, brief[name]]),
    ),
    ...(answers.length ? { creatorAnswers: answers } : {}),
  };
}

/**
 * The accepted manuscript revision when the story stage is locked and that accepted
 * revision is still current (#251, Book C). Null when unlocked or not accepted.
 */
export function lockedManuscript(
  production: Obj,
): { artifactId: string; revisionId: string } | null {
  if (!production.stageLocks?.story) return null;
  const manuscript = (
    Array.isArray(production.subjects) ? production.subjects : []
  )
    .flatMap((s: Obj) => (Array.isArray(s?.artifacts) ? s.artifacts : []))
    .find((a: Obj) => a?.kind === "manuscript");
  if (
    typeof manuscript?.id === "string" &&
    typeof manuscript.acceptedRevisionId === "string" &&
    manuscript.acceptedRevisionId === manuscript.currentRevisionId
  )
    return {
      artifactId: manuscript.id,
      revisionId: manuscript.acceptedRevisionId,
    };
  return null;
}

export type KeptVersion = {
  artifactId: string;
  revisionId: string;
  /** The confirmed findings the creator kept it with. */
  findings: { criterion: string; observed: string }[];
};

/**
 * The versions the creator chose to keep once their corrections were used up, while each
 * is still current (#251, decision 3). A newer version ends its predecessor's choice.
 */
export function creatorKeeps(production: Obj): KeptVersion[] {
  const kept = production.checkpoint?.kept;
  if (!Array.isArray(kept)) return [];
  const current = new Map(
    (Array.isArray(production.subjects) ? production.subjects : [])
      .flatMap((s: Obj) => (Array.isArray(s?.artifacts) ? s.artifacts : []))
      .map((a: Obj) => [a?.id, a?.currentRevisionId]),
  );
  return kept.filter(
    (k) => isObj(k) && current.get(k.artifactId) === k.revisionId,
  ) as KeptVersion[];
}

/**
 * Whether a revision was made from the locked manuscript: it cites that revision, or it is
 * a page's plan that cites the current layout, which holds the manuscript's words. Pages
 * composed before the app added the manuscript itself (2026-12-25) cite the layout alone, so
 * one stopped over locked wording was never offered its review (#251, run d4eb6285).
 */
export function madeFromLocked(
  production: Obj,
  locked: { artifactId: string; revisionId: string },
  revision: {
    kind?: unknown;
    sources?: { artifactId: string; revisionId: string }[];
  },
): boolean {
  const cites = (artifactId: unknown, revisionId: unknown) =>
    (revision.sources ?? []).some(
      (source) =>
        source.artifactId === artifactId && source.revisionId === revisionId,
    );
  if (cites(locked.artifactId, locked.revisionId)) return true;
  return (
    revision.kind === "page-spec" &&
    (Array.isArray(production.subjects) ? production.subjects : [])
      .flatMap((s: Obj) => (Array.isArray(s?.artifacts) ? s.artifacts : []))
      .some(
        (a: Obj) =>
          a?.kind === "book-layout" && cites(a.id, a.currentRevisionId),
      )
  );
}

/**
 * Facts the reviewer judges against: `creatorFacts` plus `lockedText` when the story
 * stage is locked over an accepted current manuscript (#251, Book C) and `creatorKeeps`
 * for the versions the creator kept. Creative specialists keep `creatorFacts` alone.
 */
export function reviewFacts(production: Obj): Obj {
  const locked = lockedManuscript(production);
  const kept = creatorKeeps(production);
  return {
    ...creatorFacts(production),
    ...(locked ? { lockedText: locked } : {}),
    ...(kept.length ? { creatorKeeps: kept } : {}),
  };
}

class Filler {
  private readonly subjects: Map<string, Obj>;
  private readonly artifacts: Map<string, { artifact: Obj; subject: Obj }>;
  private readonly read = new Map<string, FillRevision>();
  constructor(private readonly store: FillStore) {
    ({ subjects: this.subjects, artifacts: this.artifacts } = indexOf(
      store.production,
    ));
  }

  /** Read every revision these IDs name that is not read yet, in one command. */
  private async load(ids: (string | null | undefined)[]) {
    const wanted = [
      ...new Set(
        ids.filter(
          (v): v is string => typeof v === "string" && !this.read.has(v),
        ),
      ),
    ];
    if (wanted.length)
      for (const row of await this.store.revisions(wanted))
        this.read.set(row._id, row);
  }

  private artifact(artifactId: string, where: string) {
    const found = this.artifacts.get(artifactId);
    if (!found)
      throw new FillRefusal(
        `Index ${quote(artifactId)} first, or cite an indexed artifact: ${where} is not in the index.`,
      );
    return found;
  }

  private current(artifactId: string, where: string) {
    const { artifact } = this.artifact(artifactId, where);
    if (typeof artifact.currentRevisionId !== "string")
      throw new FillRefusal(
        `Save ${quote(artifactId)} before citing it: ${where} has no saved revision yet.`,
      );
    return artifact.currentRevisionId as string;
  }

  /**
   * Citations as stored identities. Each entry names an artifact (a string or
   * {artifactId}) and cites its current revision, or an older one by revisionId. A
   * supplied hash or content is replaced by the stored one.
   */
  private async cite(entries: unknown, where: string) {
    if (entries === undefined || entries === null) return [];
    if (!Array.isArray(entries))
      throw new FillRefusal(
        `Send ${where} as a list of artifact IDs or {artifactId} objects.`,
      );
    const wanted = entries.map((entry, position) => {
      const at = `${where}.${position}`;
      const artifactId =
        typeof entry === "string"
          ? entry
          : isObj(entry)
            ? entry.artifactId
            : undefined;
      if (typeof artifactId !== "string")
        throw new FillRefusal(
          `Name the artifact in ${at}: give its artifactId.`,
        );
      const given =
        isObj(entry) && typeof entry.revisionId === "string"
          ? entry.revisionId
          : null;
      const hash =
        isObj(entry) && typeof entry.contentHash === "string"
          ? entry.contentHash
          : null;
      return {
        artifactId,
        at,
        given,
        hash,
        current: given ? null : this.current(artifactId, at),
      };
    });
    await this.load(wanted.flatMap((w) => [w.given, w.current]));
    const tuples: {
      artifactId: string;
      revisionId: string;
      contentHash: string;
    }[] = [];
    for (const w of wanted) {
      let revision = this.read.get((w.given ?? w.current)!);
      if (w.given && (!revision || revision.artifactId !== w.artifactId)) {
        // A mistyped revisionId (r2-after-1): the artifact and its hash may still name one revision.
        const matches = w.hash
          ? await this.store.revisionsWithHash(w.artifactId, w.hash)
          : [];
        if (matches.length === 1) {
          await this.load(matches);
          revision = this.read.get(matches[0]);
        } else {
          const { artifact } = this.artifact(w.artifactId, w.at);
          throw new FillRefusal(
            `Omit revisionId in ${w.at} to cite the current revision: ${quote(w.given)} is not a revision of ${quote(w.artifactId)}` +
              (typeof artifact.currentRevisionId === "string"
                ? ` (current: ${quote(artifact.currentRevisionId)}).`
                : "."),
          );
        }
      }
      if (!revision)
        throw new FillRefusal(
          `Save ${quote(w.artifactId)} again: its revision in ${w.at} is unavailable.`,
        );
      const tuple = {
        artifactId: revision.artifactId,
        revisionId: revision._id,
        contentHash: revision.contentHash,
      };
      if (!tuples.some((t) => t.revisionId === tuple.revisionId))
        tuples.push(tuple);
    }
    return tuples;
  }

  private revision(revisionId: string) {
    return this.read.get(revisionId)!;
  }

  private creatorFacts(args: Obj) {
    Object.assign(args.constraints, creatorFacts(this.store.production));
  }

  async service(args: Obj): Promise<Obj> {
    const service = String(args.service ?? "");
    const review = service === "quality-reviewer";
    const registration: Obj = isObj(args.registration)
      ? { ...args.registration }
      : {};
    delete registration.fence;
    args.contractVersion = 2;
    args.intent ??= "create";
    args.references ??= [];
    args.constraints = isObj(args.constraints) ? args.constraints : {};
    if (!Array.isArray(args.items)) args.items = [{}];
    if (!args.items.every(isObj))
      throw new FillRefusal(
        "Send each item in service.items as an object: one of them is not.",
      );
    args.items = args.items.map((item: Obj) => ({ ...item }));
    // A registration sent inside an item belongs to the action: the app moves it, with the
    // action's own taking precedence (staging 2026-12-22, run c23fb00c: a page correction
    // with its registration in the item was refused and, resent, paused the book). With
    // several items, the first to name a key gives it.
    for (const item of args.items as Obj[])
      if (isObj(item.registration)) {
        for (const [key, value] of Object.entries(item.registration))
          if (key !== "fence") registration[key] ??= value;
        delete item.registration;
      }
    // The call ID is the Manager's own handle; the invocation is derived from it, so a
    // resent request hashes the same.
    if (typeof args.callId === "string")
      args.invocationId = "inv-" + args.callId.slice(0, 124);
    if (review) {
      await this.review(args, registration);
      delete args.constraints.lockedText;
      delete args.constraints.creatorKeeps;
      Object.assign(args.constraints, reviewFacts(this.store.production));
    } else {
      await this.creative(args, registration);
      // A changed story may need a new character or place, which the planner's checks refuse
      // in a revision ("Revision escaped target", four times in staging run 3bf40527). The
      // next try is a cast made afresh, which may name one; it still reads the current
      // descriptions and the feedback, and keeps the existing IDs (#251).
      if (
        args.intent === "revise" &&
        service === "story-planner" &&
        ["cast", "locations"].includes(String(args.operation)) &&
        !isObj(registration.correction) &&
        (await this.store.escaped?.(String(args.operation)))
      ) {
        args.intent = "create";
        // A cast made afresh returns one roster for each item, so it is one item.
        const items = args.items as Obj[];
        const all = [
          ...new Set([
            ...[...this.subjects.values()]
              .filter((s) => s.kind === "book")
              .map((s) => s.id),
            ...items.flatMap((item) => item.targetIds ?? [item.targetId]),
          ]),
        ].filter((id) => typeof id === "string");
        const namedBy = (item: Obj): string[] =>
          (item.targetIds ?? [item.targetId]).filter(
            (id: unknown) => typeof id === "string",
          );
        const isBook = (id: string) => this.subjects.get(id)?.kind === "book";
        // A change asked only of some subjects would now look like the whole book's, and
        // leaving one out would keep its old description (review of #393). One that names
        // the book, or every subject on the roster, is a story change, which may leave a
        // subject as it is.
        const kind = args.operation === "cast" ? "character" : "location";
        const known = [...this.subjects.values()].filter(
          (s) => s.kind === kind,
        );
        const asked = items.flatMap(namedBy);
        const rosterId = [...this.artifacts.values()].find(
          (a) => a.artifact.kind === "roster",
        )?.artifact.currentRevisionId;
        await this.load([rosterId]);
        const roster = rosterId && this.read.get(rosterId)?.content;
        if (
          asked.length &&
          !asked.some(isBook) &&
          known.some(
            (s) =>
              !asked.includes(s.id) &&
              (!roster || roster.subjectIds.includes(s.id)),
          )
        )
          args.constraints.mustDescribe = [...new Set(asked)];
        // Several items' feedback says which subject each part is about.
        const feedback = [
          ...new Set(
            items
              .filter((item) => item.feedback)
              .map((item) => {
                const ids = namedBy(item);
                return items.length > 1 && ids.length && !ids.some(isBook)
                  ? `${ids.join(", ")}: ${item.feedback}`
                  : item.feedback;
              }),
          ),
        ].join(" ");
        args.items = [
          {
            input: Object.assign({}, ...items.map((item) => item.input)),
            targetIds: all,
            ...(feedback ? { feedback } : {}),
          },
        ];
        // A full cast takes no new one: the newcomer replaces one under its ID.
        if (
          known.length >=
          this.store.production.creativeConfigSnapshot[
            kind === "character" ? "maxCharacters" : "maxLocations"
          ]
        )
          for (const item of args.items as Obj[])
            item.feedback =
              `${item.feedback ?? ""} The book holds no more than these: ${known
                .map((s) => s.id)
                .join(
                  ", ",
                )}. Add no new ID. Describe a new ${kind} under the ID of the one it replaces.`.trim();
      }
    }
    // Stable item IDs from each item's subject and operation, unless the Manager named one.
    const used = new Set<string>();
    args.items.forEach((item: Obj, position: number) => {
      if (!isObj(item)) return;
      if (typeof item.itemId !== "string") {
        const subject =
          item.targetId ??
          (Array.isArray(item.targetIds) && item.targetIds.length === 1
            ? item.targetIds[0]
            : null) ??
          (isObj(item.input) &&
          Array.isArray(item.input.targetIds) &&
          item.input.targetIds.length === 1
            ? item.input.targetIds[0]
            : null);
        let itemId =
          (typeof subject === "string" ? subject : "item") +
          "." +
          String(args.operation ?? "work");
        if (used.has(itemId)) itemId += "." + (position + 1);
        item.itemId = itemId.slice(0, 128);
      }
      used.add(item.itemId);
    });
    if (!review) await this.retrySources(args, registration);
    args.registration = registration;
    return args;
  }

  /**
   * A retry of the same request reads what the failed call read. The Manager is never shown
   * that call's sources, and another list makes it other work, refused for a failure that
   * returned a result (#251). A source changed since, or a new answer, is left as it was sent.
   */
  private async retrySources(args: Obj, registration: Obj) {
    if (
      typeof registration.retryOf !== "string" ||
      isObj(registration.correction) ||
      args.service === "image-executor"
    )
      return;
    const failed = await this.store.work(registration.retryOf);
    const before = failed?.requestPayload;
    if (
      failed?.status !== "failed" ||
      failed.resultPayload === undefined ||
      !isObj(before)
    )
      return;
    const request = (of: Obj) =>
      fingerprint([
        of.service,
        of.operation,
        of.intent,
        (of.items as Obj[]).map((item) => ({ ...item, itemId: null })),
        of.constraints?.creatorAnswers ?? null,
      ]);
    if (
      request(before) === request(args) &&
      failed.sources.every(
        (source) =>
          this.artifacts.get(source.artifactId)?.artifact.currentRevisionId ===
          source.revisionId,
      )
    )
      args.sources = failed.sources;
  }

  /** Creative work: targets, sources and inputs from the subjects the items name. */
  private async creative(args: Obj, registration: Obj) {
    // Only the app says what the creator answered: a changed answer lets failed work be
    // tried again (failedBeforeAnswers), so the Manager's own version is dropped.
    delete args.constraints.creatorAnswers;
    delete args.constraints.mustDescribe;
    const service = String(args.service);
    const operation = String(args.operation ?? "");
    const table = (bookletOperationsV2 as Obj)[service] as Obj | undefined;
    const responsibilities: Obj | undefined = table?.[operation];
    if (!responsibilities)
      throw new FillRefusal(
        `Use an operation of ${short(service)}: ${Object.keys(table ?? {}).join(", ") || "none"} (not ${quote(operation)}).`,
      );
    // An item that names no subject takes the operation's one subject (the book's work).
    const kinds = Object.keys(responsibilities);
    const only =
      kinds.length === 1
        ? [...this.subjects.values()].filter((s) => s.kind === kinds[0])
        : [];
    // An item may name an artifact where its subject belongs: the app knows the subject
    // (run c23fb00c: a compose naming "page-3-page-spec" was refused for want of a target).
    const subjectOf = new Map<string, string>();
    for (const subject of this.subjects.values())
      for (const artifact of subject.artifacts ?? [])
        subjectOf.set(artifact.id, subject.id);
    const asSubject = (id: unknown) =>
      typeof id === "string" && !this.subjects.has(id) && subjectOf.has(id)
        ? subjectOf.get(id)!
        : id;
    for (const item of args.items as Obj[]) {
      if (!isObj(item)) continue;
      if (item.targetId !== undefined) item.targetId = asSubject(item.targetId);
      if (Array.isArray(item.targetIds))
        item.targetIds = [...new Set(item.targetIds.map(asSubject))];
      if (
        item.targetId === undefined &&
        item.targetIds === undefined &&
        only.length === 1
      )
        item.targetId = only[0].id;
      item.input = isObj(item.input) ? item.input : {};
    }
    const named = (item: Obj): string[] =>
      Array.isArray(item.targetIds)
        ? item.targetIds
        : typeof item.targetId === "string"
          ? [item.targetId]
          : [];
    if (
      args.intent === "revise" &&
      service === "story-planner" &&
      ["cast", "locations"].includes(operation)
    )
      await this.reviseRoster(
        args.items as Obj[],
        named,
        operation === "cast" ? "character" : "location",
        registration,
      );
    if (service === "image-executor" && operation === "generate") {
      // Generate draws exactly what its preparation retained: named by the preparation's callId.
      const item = (args.items as Obj[])[0];
      const reference = isObj(item?.input?.prepared)
        ? item.input.prepared.callId
        : (item?.input?.prepared ?? item?.input?.preparedCallId);
      if (typeof reference === "string") {
        const work = await this.store.work(reference);
        const prepared = isObj(work?.resultPayload)
          ? (work!.resultPayload as Obj).items?.[0]?.prepared
          : undefined;
        if (
          !work ||
          work.service !== "image-executor" ||
          work.operation !== "prepare" ||
          work.status !== "succeeded" ||
          !isObj(prepared)
        )
          throw new FillRefusal(
            `Prepare the picture first: ${quote(reference)} is not a finished image preparation.`,
          );
        item.input = { ...item.input, prepared };
        delete item.input.preparedCallId;
        args.sources = prepared.sources;
        args.references = prepared.references;
        if (
          !Array.isArray(registration.targets) ||
          !registration.targets.length
        )
          registration.targets = work.targetIds;
        return;
      }
    }
    if (!Array.isArray(registration.targets) || !registration.targets.length) {
      // A correction of a character or place sent for the book is that subject's own.
      const fixing = isObj(registration.correction)
        ? registration.correction.findingIds
        : null;
      if (
        ["cast", "locations"].includes(operation) &&
        Array.isArray(fixing) &&
        fixing.length
      ) {
        const found = (await this.store.findings(fixing)).map(
          (f) => f.targetId,
        );
        const ids = [...this.subjects.values()]
          .filter((s) =>
            (s.artifacts ?? []).some((a: Obj) => found.includes(a.id)),
          )
          .map((s) => s.id as string);
        if (
          ids.length === 1 &&
          this.subjects.get(ids[0])?.kind !== "book" &&
          (args.items as Obj[]).length === 1 &&
          this.subjects.get(named((args.items as Obj[])[0])[0])?.kind === "book"
        ) {
          const item = (args.items as Obj[])[0];
          delete item.targetIds;
          item.targetId = ids[0];
        }
      }
      const targets: string[] = [];
      for (const item of args.items as Obj[])
        for (const subjectId of named(item)) {
          const subject = this.subjects.get(subjectId);
          // A new character or place proposed by cast or locations is not indexed yet.
          if (!subject) continue;
          for (const artifact of subject.artifacts ?? [])
            if (
              (responsibilities[subject.kind] ?? []).includes(artifact.kind) &&
              !targets.includes(artifact.id)
            )
              targets.push(artifact.id);
        }
      // Cast and locations write the book's roster as well as the new subjects. A correction
      // writes it only for a finding on it: every target of a correction needs its own.
      if (["cast", "locations"].includes(operation)) {
        const ids = isObj(registration.correction)
          ? registration.correction.findingIds
          : null;
        const found =
          Array.isArray(ids) && ids.length
            ? (await this.store.findings(ids)).map((f) => f.targetId)
            : null;
        for (const subject of this.subjects.values())
          if (subject.kind === "book")
            for (const { id, kind } of subject.artifacts ?? []) {
              if (kind !== "roster") continue;
              const at = targets.indexOf(id);
              if (!found || found.includes(id)) {
                if (at < 0) targets.push(id);
              } else if (at >= 0 && targets.length > 1) targets.splice(at, 1);
            }
      }
      if (!targets.length)
        throw new FillRefusal(
          `Index the artifact ${operation} writes, then name its subject: no target (${Object.entries(
            responsibilities,
          )
            .map(([k, v]) => k + " " + (v as string[]).join("/"))
            .join(", ")}).`,
        );
      registration.targets = targets;
    }
    // A correction's task identity: the Manager names the findings, the app derives the rest
    // (the repository's own correctionRootOf, which checks it at registration).
    if (isObj(registration.correction)) {
      const production = this.store.production;
      registration.correction = {
        ...registration.correction,
        family:
          registration.correction.family ??
          (service === "image-executor" ? "image" : "llm"),
        rootId: correctionRootOf(
          production._id,
          {
            service: service as never,
            operation,
            targetIds: registration.targets as string[],
          },
          production.revisionChargeId ?? "platform",
        ),
      };
    }
    // Constraints: the purchase wins; a maximum takes the smaller value.
    const pack = this.store.production.creativeConfigSnapshot ?? {};
    const direction = this.store.production.brief?.language?.direction;
    const fixed: Obj = {
      "page-composer:paginate": {
        canvas: pack.canvas
          ? { width: pack.canvas.width, height: pack.canvas.height }
          : undefined,
        direction,
        storyPages: pack.storyPages,
        includeCover: pack.includeCover,
      },
    };
    // The concept and the outline plan who and where the book is about, so they are told
    // the limits too, or they promise more than the cast may hold (#251, staging 2026-12-22).
    const roster = {
      maxCharacters: pack.maxCharacters,
      maxLocations: pack.maxLocations,
    };
    const maxima: Obj = {
      "story-planner:concept": roster,
      "story-planner:outline": roster,
      "story-planner:cast": { maxCharacters: pack.maxCharacters },
      "story-planner:locations": { maxLocations: pack.maxLocations },
      "page-composer:paginate": { maxPanelsPerPage: pack.maxPanelsPerPage },
    };
    const key = service + ":" + operation;
    for (const [name, value] of Object.entries(fixed[key] ?? {}))
      if (value !== undefined) args.constraints[name] = value;
    for (const [name, value] of Object.entries(maxima[key] ?? {}))
      if (typeof value === "number")
        args.constraints[name] =
          typeof args.constraints[name] === "number"
            ? Math.min(args.constraints[name], value)
            : value;
    // The creative specialists develop the book from its brief, so the app sends it:
    // the model never copies it (#64, P7 real journey 1: a concept with no brief came
    // back needs_input). The creator's answers to the latest questions travel with it, so
    // an answer, delegation included, reaches the work that follows.
    if (["story-planner", "manuscript", "art-director"].includes(service))
      this.creatorFacts(args);
    // A page is composed from descriptions an answer may have overtaken, and its reviewer is
    // given the answers: the composer is given them too (#251 audit item 5).
    if (service === "page-composer" && operation === "compose") {
      const { creatorAnswers } = creatorFacts(this.store.production);
      if (creatorAnswers) args.constraints.creatorAnswers = creatorAnswers;
    }
    const cited: unknown[] = Array.isArray(args.sources)
      ? [...args.sources]
      : [];
    const citesArtifact = (artifactId: string) =>
      cited.some(
        (s) =>
          (typeof s === "string" ? s : isObj(s) ? s.artifactId : null) ===
          artifactId,
      );
    const book = [...this.subjects.values()].find((s) => s.kind === "book");
    const bookArtifact = (kind: string) =>
      (book?.artifacts ?? []).find(
        (a: Obj) => a.kind === kind && typeof a.currentRevisionId === "string",
      );
    // Each derivation names the source it reads, adding it when the Manager left it out.
    const ensure = (artifact: Obj | undefined) => {
      if (
        artifact &&
        typeof artifact.currentRevisionId === "string" &&
        !citesArtifact(artifact.id)
      )
        cited.push(artifact.id);
    };
    if (service === "page-composer" && operation === "compose") {
      const manuscript = bookArtifact("manuscript");
      const layout = bookArtifact("book-layout");
      await this.load(
        [
          manuscript?.currentRevisionId,
          layout?.currentRevisionId,
          ...[...this.subjects.values()]
            .filter((s) => s.kind === "character" || s.kind === "location")
            .map(
              (s) =>
                (s.artifacts ?? []).find((a: Obj) => a.kind === "description")
                  ?.currentRevisionId,
            ),
        ].filter((id): id is string => typeof id === "string"),
      );
      const layoutContent =
        typeof layout?.currentRevisionId === "string"
          ? this.read.get(layout.currentRevisionId)?.content
          : undefined;
      const msContent =
        typeof manuscript?.currentRevisionId === "string"
          ? this.read.get(manuscript.currentRevisionId)?.content
          : undefined;
      for (const item of args.items as Obj[]) {
        const pageIds = Array.isArray(item.input.pageIds)
          ? item.input.pageIds
          : named(item);
        const pages = [...this.subjects.values()]
          .filter((s) => s.kind === "page")
          .map((s) => s.id);
        const unknown = pageIds.filter(
          (id: unknown) => !pages.includes(id as string),
        );
        if (!pageIds.length || unknown.length)
          throw new FillRefusal(
            `Use page subject IDs in compose pageIds (${pages.slice(0, 8).join(", ") || "none indexed"}): ${unknown.map(quote).join(", ") || "none given"}.`,
          );
        item.input.pageIds = pageIds;
        ensure(layout);
        ensure(bookArtifact("style"));
        ensure(manuscript);
        // Attach descriptions of subjects referenced by the requested pages' lettering.
        const layoutPages = Array.isArray(layoutContent?.pages)
          ? layoutContent.pages.filter((p: Obj) => pageIds.includes(p?.id))
          : [];
        const spans = layoutPages.flatMap((p: Obj) =>
          (Array.isArray(p?.panels) ? p.panels : []).flatMap((panel: Obj) =>
            Array.isArray(panel?.lettering) ? panel.lettering : [],
          ),
        );
        const textIds = new Set(
          spans
            .map((span: Obj) => span?.textId)
            .filter((id: unknown): id is string => typeof id === "string"),
        );
        const units = Array.isArray(msContent?.units)
          ? msContent.units.filter(
              (unit: Obj) =>
                Array.isArray(unit?.texts) &&
                unit.texts.some((t: Obj) => textIds.has(t?.id)),
            )
          : [];
        const subjectIds = new Set<string>([
          ...spans
            .map((s: Obj) => s?.speaker)
            .filter((v: unknown): v is string => typeof v === "string"),
          ...units.flatMap((u: Obj) =>
            Array.isArray(u?.subjects)
              ? u.subjects.filter(
                  (v: unknown): v is string => typeof v === "string",
                )
              : [],
          ),
        ]);
        for (const subjectId of subjectIds)
          ensure(
            (this.subjects.get(subjectId)?.artifacts ?? []).find(
              (a: Obj) => a.kind === "description",
            ),
          );
      }
    }
    // Pagination plans the book's indexed page subjects, cover first, each with its role. The
    // indexed subjects replace a supplied list (as for the other stored values); a book with
    // no page subject indexed yet leaves the item as the Manager sent it.
    if (service === "page-composer" && operation === "paginate") {
      ensure(bookArtifact("manuscript"));
      const pages = [...this.subjects.values()]
        .filter(
          (s) =>
            s.kind === "page" &&
            (s.pageRole === "cover" || s.pageRole === "story"),
        )
        .map((s, index) => ({ s, index }))
        .sort(
          (x, y) =>
            Number(x.s.pageRole !== "cover") -
              Number(y.s.pageRole !== "cover") || x.index - y.index,
        )
        .map(({ s }) => ({ id: s.id as string, role: s.pageRole as string }));
      if (pages.length)
        for (const item of args.items as Obj[]) item.input.pages = pages;
    }
    // Missing upstream sources left to the Manager (#251 audit item 8).
    if (service === "story-planner" && operation === "outline")
      ensure(bookArtifact("concept"));
    if (
      (service === "story-planner" &&
        ["cast", "locations"].includes(operation)) ||
      (service === "art-director" && operation === "style")
    ) {
      ensure(bookArtifact("concept"));
      ensure(bookArtifact("outline"));
    }
    if (
      service === "art-director" &&
      ["sample_spec", "character_spec", "location_spec"].includes(operation)
    )
      ensure(bookArtifact("style"));
    if (service === "art-director" && operation === "sample_spec") {
      // Ensure current, non-stale active character descriptions (e.g. species = dog) reach
      // sample_spec so the style sample does not misrender a pet or character without them.
      const rosterId = bookArtifact("roster")?.currentRevisionId;
      const descIds = [...this.subjects.values()]
        .filter((s) => s.kind === "character")
        .map(
          (s) =>
            (s.artifacts ?? []).find(
              (a: Obj) =>
                a.kind === "description" &&
                typeof a.currentRevisionId === "string",
            )?.currentRevisionId as string | undefined,
        )
        .filter((id): id is string => typeof id === "string");
      await this.load([rosterId, ...descIds]);
      const roster =
        typeof rosterId === "string"
          ? this.read.get(rosterId)?.content
          : undefined;
      for (const subject of this.subjects.values()) {
        if (subject.kind !== "character") continue;
        if (
          isObj(roster) &&
          Array.isArray(roster.subjectIds) &&
          !roster.subjectIds.includes(subject.id)
        )
          continue;
        const desc = (subject.artifacts ?? []).find(
          (a: Obj) =>
            a.kind === "description" && typeof a.currentRevisionId === "string",
        );
        const row =
          desc && typeof desc.currentRevisionId === "string"
            ? this.read.get(desc.currentRevisionId)
            : undefined;
        if (
          row &&
          madeFromOlder(this.store.production as never, row).length > 0
        )
          continue;
        ensure(desc);
      }
    }
    // Bug A (#251): manuscript:write strips description artifacts from sources (citing
    // descriptions would create a mutual madeFromOlder cycle with reconcile_*). Pass
    // all characters/locations (with label, name, and current description unless stale) in
    // item.input.existingSubjects instead.
    if (service === "manuscript" && operation === "write") {
      const castSubjects = [...this.subjects.values()].filter(
        (s) => s.kind === "character" || s.kind === "location",
      );
      const descIds = new Set(
        castSubjects.flatMap((s) =>
          (s.artifacts ?? [])
            .filter((a: Obj) => a.kind === "description")
            .map((a: Obj) => a.id as string),
        ),
      );
      for (let i = cited.length - 1; i >= 0; i--) {
        const entry = cited[i];
        const artId =
          typeof entry === "string"
            ? entry
            : isObj(entry)
              ? entry.artifactId
              : null;
        if (typeof artId === "string" && descIds.has(artId)) cited.splice(i, 1);
      }
      const rosterId = bookArtifact("roster")?.currentRevisionId;
      await this.load([
        rosterId,
        ...castSubjects.map(
          (s) =>
            (s.artifacts ?? []).find((a: Obj) => a.kind === "description")
              ?.currentRevisionId,
        ),
      ]);
      const roster = rosterId && this.read.get(rosterId)?.content;
      // One with an accepted description that the roster leaves out was taken out by an
      // earlier change: the writer names all it is given, so it would come back (#251).
      const removed = (s: Obj) =>
        roster?.subjectIds?.includes(s.id) === false &&
        (s.artifacts ?? []).some(
          (a: Obj) => a.kind === "description" && a.acceptedRevisionId,
        );
      const inBook = castSubjects.filter((s) => !removed(s));
      const existing = inBook.map((subject) => {
        const desc = (subject.artifacts ?? []).find(
          (a: Obj) => a.kind === "description",
        );
        const row =
          typeof desc?.currentRevisionId === "string"
            ? this.read.get(desc.currentRevisionId)
            : undefined;
        const stale =
          row !== undefined &&
          madeFromOlder(this.store.production as never, row).length > 0;
        const base: Obj = {
          id: subject.id as string,
          kind: subject.kind as string,
          label: subject.label ?? null,
        };
        if (isObj(row?.content)) {
          // A rename changes the description, never the label: the name is sent even when
          // the description is stale, and in place of the label, or the writer would go
          // back to the first name (#251).
          if (typeof row.content.name === "string")
            base.label = base.name = row.content.name;
          if (!stale) base.description = row.content;
        }
        return base;
      });
      if (existing.length)
        for (const item of args.items as Obj[])
          item.input = { ...item.input, existingSubjects: existing };
    }
    // Reconcile always reads the manuscript (#251 audit item 3). The subject's own
    // description is added after the correction block below so a correction keeps the
    // exact revision its confirmed finding was recorded on.
    if (
      service === "manuscript" &&
      ["reconcile_characters", "reconcile_locations"].includes(operation)
    )
      ensure(bookArtifact("manuscript"));
    // After a story change the outline comes first, then the cast, then the manuscript
    // (reviseAll). Later work still made from older work is left out: citing it had the
    // dispatch ask for that work first, against reviseNext (#251 audit item 4).
    if (
      service === "story-planner" &&
      ["outline", "cast", "locations"].includes(operation)
    ) {
      const later =
        operation === "outline"
          ? ["roster", "description", "manuscript"]
          : ["manuscript"];
      for (const artifact of [...this.subjects.values()].flatMap(
        (s) => (s.artifacts ?? []) as Obj[],
      )) {
        if (!later.includes(artifact.kind) || !citesArtifact(artifact.id))
          continue;
        await this.load([artifact.currentRevisionId]);
        const row = this.read.get(artifact.currentRevisionId);
        if (row && madeFromOlder(this.store.production as never, row).length)
          for (let i = cited.length - 1; i >= 0; i--) {
            const entry = cited[i];
            if ((isObj(entry) ? entry.artifactId : entry) === artifact.id)
              cited.splice(i, 1);
          }
      }
    }
    // A cast or locations made again is given the subjects the book already has, so they
    // keep their IDs (staging 2026-12-21, run e9826d88: a cast remade from the concept and
    // outline alone proposed new IDs, indexing them exceeded the capacity, and the Manager
    // paused). They travel as input, not as a cited roster: the one roster holds both kinds,
    // and a cited revision would refuse the second of a cast and locations saved in turn.
    if (
      service === "story-planner" &&
      ["cast", "locations"].includes(operation)
    ) {
      const kind = operation === "cast" ? "character" : "location";
      const existing = [...this.subjects.values()]
        .filter((s) => s.kind === kind)
        .map((s) => {
          const base: Obj = { id: s.id as string, label: s.label ?? null };
          if (args.intent === "revise") {
            const description = (s.artifacts ?? []).find(
              (a: Obj) => a.kind === "description",
            );
            const row =
              typeof description?.currentRevisionId === "string"
                ? this.read.get(description.currentRevisionId)
                : undefined;
            if (row?.content) base.description = row.content;
          }
          return base;
        });
      if (existing.length)
        for (const item of args.items as Obj[])
          item.input = { ...item.input, existingSubjects: existing };
    }
    if (
      service === "art-director" &&
      ["character_spec", "location_spec"].includes(operation)
    )
      for (const item of args.items as Obj[]) {
        const subject = this.subjects.get(named(item)[0]);
        const description = (subject?.artifacts ?? []).find(
          (a: Obj) => a.kind === "description",
        );
        if (!description || typeof description.currentRevisionId !== "string")
          throw new FillRefusal(
            `Save the description of ${quote(named(item)[0])} first: ${operation} reads it.`,
          );
        ensure(description);
        if (typeof item.input.descriptionRevisionId !== "string")
          item.input.descriptionRevisionId = description.currentRevisionId;
      }
    if (service === "image-executor" && operation === "prepare") {
      const item = (args.items as Obj[])[0];
      const subject = item ? this.subjects.get(named(item)[0]) : undefined;
      if (subject) {
        item.input.imageKind = subject.kind;
        // A picture is drawn from its own specification alone. A prepare of several pictures
        // cites one for each, and every split picture kept them all: which one it draws was
        // then unknown and it was refused (#251, staging run 108df0e9).
        const others = new Set(
          [...this.subjects.values()]
            .filter((s) => s.id !== subject.id)
            .flatMap((s) => s.artifacts ?? [])
            .filter(
              (a: Obj) => a.kind === "image-spec" || a.kind === "page-spec",
            )
            .map((a: Obj) => a.id),
        );
        for (let i = cited.length - 1; i >= 0; i--) {
          const entry = cited[i];
          if (others.has(isObj(entry) ? entry.artifactId : entry))
            cited.splice(i, 1);
        }
        ensure(
          (subject.artifacts ?? []).find(
            (a: Obj) => a.kind === "image-spec" || a.kind === "page-spec",
          ),
        );
        ensure(bookArtifact("style"));
        if (subject.kind === "page") {
          ensure(bookArtifact("book-layout"));
          await this.pageReferences(
            args,
            cited,
            ensure,
            await this.loadPage(subject, bookArtifact),
            subject.pageRole === "cover",
          );
        }
      }
    }
    if (args.intent === "revise")
      for (const item of args.items as Obj[]) {
        if (item.baseline !== undefined) continue;
        const subject = this.subjects.get(named(item)[0]);
        const artifact = (subject?.artifacts ?? []).find((a: Obj) =>
          (registration.targets as string[]).includes(a.id),
        );
        if (artifact && typeof artifact.currentRevisionId === "string")
          item.baseline = artifact.currentRevisionId;
        // Nothing saved to revise (a first draft that came back needs_input, for one):
        // say so, instead of the generic "baseline missing" refusal the Manager reworded
        // and repeated until it paused (staging 2026-12-21).
        else if (artifact)
          throw new FillRefusal(
            `Send ${quote(artifact.id)} as new work without intent "revise": it has no saved revision to revise. The app adds the creator's answers to the request.`,
          );
      }
    // Work made from an older version of other work says so when the Manager gave no
    // feedback: the app knows why it is revised (staging 2026-12-21, run f54f096f: a style
    // revision without feedback was refused and the Manager paused).
    if (args.intent === "revise") {
      const unexplained = (args.items as Obj[]).filter(
        (item) =>
          typeof item.baseline === "string" &&
          (!item.feedback ||
            (typeof item.feedback === "string" && !item.feedback.trim())),
      );
      await this.load(unexplained.map((item) => item.baseline));
      for (const item of unexplained) {
        const row = this.read.get(item.baseline);
        const older = row
          ? madeFromOlder(this.store.production as never, row)
          : [];
        if (older.length)
          item.feedback = `Bring it up to date: it was made from ${older
            .map((id) => `an earlier ${id}`)
            .join(
              " and ",
            )}. Follow the current sources; keep what they still support.`;
      }
    }
    // A correction cites the revision its findings were confirmed on: the review that
    // holds them names it, so the Manager never has to (P7 real journey 3: a picture's
    // correction without its baseline was refused twice and paused).
    const correcting = isObj(registration.correction)
      ? registration.correction.findingIds
      : undefined;
    if (Array.isArray(correcting) && correcting.length) {
      // Targets may name a subject: its artifacts are the ones corrected.
      const corrected = new Set(
        (registration.targets as string[]).flatMap((target) => [
          target,
          ...(this.subjects.get(target)?.artifacts ?? []).map(
            (a: Obj) => a.id as string,
          ),
        ]),
      );
      const seen = new Set<string>();
      for (const r of await this.store.reviewed(correcting))
        if (
          !seen.has(r.artifactId) &&
          corrected.has(r.artifactId) &&
          !citesArtifact(r.artifactId)
        ) {
          seen.add(r.artifactId);
          cited.push({ artifactId: r.artifactId, revisionId: r.revisionId });
        }
    }
    // Add each reconcile target's current description only if neither the Manager nor a
    // correction's confirmed finding already cited a revision of it.
    if (
      service === "manuscript" &&
      ["reconcile_characters", "reconcile_locations"].includes(operation)
    )
      for (const item of args.items as Obj[])
        for (const id of named(item)) {
          const subject = this.subjects.get(id);
          ensure(
            (subject?.artifacts ?? []).find(
              (a: Obj) => a.kind === "description",
            ),
          );
        }
    // A revision reads what it revises: the baseline travels as a source (staging
    // 2026-12-21, run bd58ed86: the style revision cited only the story, and the
    // art-director answered needs_input without the style it revises). It comes after a
    // correction's, which cites the revision its findings were confirmed on.
    const baselines = (args.intent === "revise" ? (args.items as Obj[]) : [])
      .map((item) => item.baseline)
      .filter((id): id is string => typeof id === "string");
    await this.load(baselines);
    for (const id of baselines) {
      const row = this.read.get(id);
      if (row && !citesArtifact(row.artifactId))
        cited.push({ artifactId: row.artifactId, revisionId: id });
    }
    args.sources = await this.cite(cited, "sources");
    if (service === "image-executor" && operation === "prepare")
      this.prepare(args);
  }

  /**
   * A cast or locations revised through the book also targets the subjects it already has:
   * the planner returns their descriptions, and its pack refuses a subject the item does not
   * name (#251, staging run 3bf40527: "Revision escaped target" four times). A subject the
   * registration or dispatch would refuse stays out, so it cannot refuse the whole revision:
   * one with no description indexed, one a correction has no finding on, or one the story
   * lock holds (guardCreativeTargets: accepted at its current revision, #309).
   */
  private async reviseRoster(
    allItems: Obj[],
    named: (item: Obj) => string[],
    kind: string,
    registration: Obj,
  ) {
    const items = allItems.filter((item) =>
      named(item).some((id) => this.subjects.get(id)?.kind === "book"),
    );
    if (!items.length) return;
    const siblingNamed = new Set(
      allItems
        .filter((item) => !items.includes(item))
        .flatMap((item) => named(item)),
    );
    let existing = [...this.subjects.values()].flatMap((subject) => {
      const description = (subject.artifacts ?? []).find(
        (a: Obj) => a.kind === "description",
      );
      return subject.kind === kind &&
        description &&
        !siblingNamed.has(subject.id as string)
        ? [{ id: subject.id as string, description: description as Obj }]
        : [];
    });
    if (isObj(registration.correction)) {
      const ids = registration.correction.findingIds;
      const found = new Set(
        (Array.isArray(ids) && ids.length
          ? await this.store.findings(ids)
          : []
        ).map((finding) => finding.targetId),
      );
      existing = existing.filter(
        (s) => found.has(s.id) || found.has(s.description.id),
      );
    }
    await this.load(existing.map((s) => s.description.currentRevisionId));
    if (this.store.production.stageLocks?.story)
      existing = existing.filter(({ description }) => {
        const row = this.read.get(description.currentRevisionId);
        return (
          row &&
          description.currentRevisionId !== description.acceptedRevisionId
        );
      });
    if (!existing.length) return;
    for (const item of items)
      item.targetIds = [
        ...new Set([...named(item), ...existing.map((s) => s.id)]),
      ];
    // Targets the Manager registered itself are not derived below: they must cover the
    // added subjects too, or registration and saving refuse them.
    if (Array.isArray(registration.targets) && registration.targets.length)
      registration.targets = [
        ...new Set([
          ...registration.targets,
          ...existing.map((s) => s.description.id),
        ]),
      ];
  }

  /** A picture's settings are the purchased ones; a page's lettering and canvas are its specification's. */
  private prepare(args: Obj) {
    const item = (args.items as Obj[])[0];
    if (!item) return;
    const pack = this.store.production.creativeConfigSnapshot ?? {};
    const contents = (args.sources as { revisionId: string }[]).map(
      (s) => this.revision(s.revisionId).content,
    );
    const given: Obj = isObj(item.input.settings) ? item.input.settings : {};
    const settings: Obj = {
      ...given,
      mode: (args.references as unknown[]).length ? "edit" : "generate",
      model: imageModels.includes(given.model)
        ? given.model
        : defaultImageModel,
      count: Math.max(
        1,
        Math.min(
          Number.isInteger(given.count) ? given.count : 1,
          this.imagesLeft(),
        ),
      ),
      quality: typeof given.quality === "string" ? given.quality : "high",
      background:
        typeof given.background === "string" ? given.background : "opaque",
    };
    if (pack.canvas) {
      settings.canvas = {
        width: pack.canvas.width,
        height: pack.canvas.height,
      };
      settings.format = String(pack.canvas.mime ?? "image/png").slice(
        "image/".length,
      );
    }
    if (item.input.imageKind === "page") {
      const spec = contents.find((c) => c.kind === "page-spec");
      const layout = contents.find((c) => c.kind === "book-layout");
      if (layout) settings.canvas = layout.canvas;
      if (spec)
        item.input.lettering = (spec.panels ?? []).flatMap(
          (panel: Obj) => panel.lettering ?? [],
        );
    } else delete item.input.lettering;
    item.input.settings = settings;
  }

  /**
   * K10: read, in one command, what a page's preparation reads: its specification, the
   * manuscript, the style, the layout and every character and location reference's
   * current revision. The sources read later are then already read.
   */
  private async loadPage(
    page: Obj,
    bookArtifact: (kind: string) => Obj | undefined,
  ) {
    const current = (a: Obj | undefined) =>
      typeof a?.currentRevisionId === "string"
        ? (a.currentRevisionId as string)
        : undefined;
    const spec = ((page.artifacts ?? []) as Obj[]).find(
      (a) => a.kind === "page-spec",
    );
    const manuscript = bookArtifact("manuscript");
    const candidates = this.referenceArtifacts();
    await this.load([
      current(spec),
      current(manuscript),
      current(bookArtifact("style")),
      current(bookArtifact("book-layout")),
      ...candidates.map((c) => current(c.artifact)),
      ...candidates.map((c) =>
        current(
          (c.subject.artifacts ?? []).find(
            (a: Obj) => a.kind === "description",
          ),
        ),
      ),
    ]);
    const content = (a: Obj | undefined) => {
      const revisionId = current(a);
      return revisionId ? this.read.get(revisionId)?.content : undefined;
    };
    return {
      spec: content(spec),
      manuscript: content(manuscript),
      candidates: candidates.map((c) => ({
        ...c,
        description: content(
          (c.subject.artifacts ?? []).find(
            (a: Obj) => a.kind === "description",
          ),
        ),
      })),
    };
  }

  /**
   * K10: a page is drawn beside the reference pictures of the subjects it shows. They are,
   * in this order and each once: the references the Manager cited, the speakers of the
   * page's lettering, on a cover the characters its specification names, the subjects of
   * the manuscript units its lettering comes from, on a story page the characters its
   * specification names (ranked after unit subjects so they cannot displace them under
   * `pageReferenceLimit`), and the places its specification names. A cover prints only a
   * title and credits, and a wordless story page has no lettering, so spec-name matching
   * lets both carry references (#251). The app adds its own only while the total stays at
   * most `pageReferenceLimit`. Each reference is cited as a source, so the picture's
   * review sees it beside the page, and its original is added to `references`, which makes
   * the drawing an edit of them. A subject without a stored reference adds nothing.
   */
  private async pageReferences(
    args: Obj,
    cited: unknown[],
    ensure: (artifact: Obj | undefined) => void,
    read: {
      spec?: Obj;
      manuscript?: Obj;
      candidates: { subject: Obj; artifact: Obj; description?: Obj }[];
    },
    cover: boolean,
  ) {
    const strings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string")
        : [];
    const objects = (value: unknown): Obj[] =>
      Array.isArray(value) ? value.filter(isObj) : [];
    const spans = objects(read.spec?.panels).flatMap((panel) =>
      objects(panel.lettering),
    );
    const textIds = new Set(spans.map((span) => span.textId));
    const units = objects(read.manuscript?.units).filter((unit) =>
      objects(unit.texts).some((text) => textIds.has(text.id)),
    );
    const named = cited
      .map((entry) =>
        typeof entry === "string"
          ? entry
          : isObj(entry) && typeof entry.artifactId === "string"
            ? entry.artifactId
            : null,
      )
      .map((artifactId) =>
        artifactId === null ? undefined : this.artifacts.get(artifactId),
      )
      .filter((found) => found?.artifact.kind === "reference")
      .map((found) => found!.subject.id as string);
    // On story pages, text-unit subjects rank ahead of spec-name matches so a casual
    // mention cannot displace someone actually in the lettering under the 4-ref cap.
    const subjects = [
      ...named,
      ...strings(spans.map((span) => span.speaker)),
      ...(cover ? subjectsNamed(read.spec, read.candidates, "character") : []),
      ...units.flatMap((unit) => strings(unit.subjects)),
      ...(!cover ? subjectsNamed(read.spec, read.candidates, "character") : []),
      ...subjectsNamed(read.spec, read.candidates, "location"),
    ].filter((subjectId, i, all) => all.indexOf(subjectId) === i);
    const references: Obj[] = Array.isArray(args.references)
      ? [...args.references]
      : [];
    // The Manager's own: the references it sent and those of the artifacts it cited.
    const candidates: { artifact: Obj; ref: Obj; own: boolean }[] = [];
    for (const subjectId of subjects) {
      const found = read.candidates.find((c) => c.subject.id === subjectId);
      const original = found
        ? this.read.get(found.artifact.currentRevisionId)?.assets[0]
        : undefined;
      if (!found || !original) continue;
      if (
        references.some((r) => r.assetId === original.assetId) ||
        candidates.some((c) => c.ref.assetId === original.assetId)
      )
        continue;
      candidates.push({
        artifact: found.artifact,
        ref: { assetId: original.assetId, sha256: original.sha256 },
        own: named.includes(subjectId),
      });
    }
    // Sized in one read, the app adds a reference only while all of them fit the
    // transfer; one left out is not cited either. The Manager's own are never left out.
    const ids = [
      ...references.map((r) => String(r.assetId)),
      ...candidates.map((c) => String(c.ref.assetId)),
    ];
    const sizes =
      this.store.sizes && ids.length ? await this.store.sizes(ids) : null;
    const size = (ref: Obj) => sizes?.get(String(ref.assetId)) ?? 0;
    let total = references.reduce((sum, ref) => sum + size(ref), 0);
    for (const c of candidates.filter((c) => c.own)) total += size(c.ref);
    if (total > referenceBytes)
      throw new FillRefusal(
        "Send fewer reference pictures for this page: the ones you cited exceed the 8 MiB a picture is drawn beside.",
      );
    // The Manager's own are exempt from the app's limit; the app adds its own only while
    // the total stays at most `pageReferenceLimit` (K10 review F4).
    const own = references.length + candidates.filter((c) => c.own).length;
    if (own > referenceCount)
      throw new FillRefusal(
        `Send at most ${referenceCount} reference pictures for this page: you cited ${own}.`,
      );
    for (const c of candidates) {
      if (!c.own) {
        if (references.length >= pageReferenceLimit) continue;
        if (total + size(c.ref) > referenceBytes) continue;
        total += size(c.ref);
      }
      ensure(c.artifact);
      references.push(c.ref);
    }
    args.references = references;
  }

  /** How many pictures the purchase still allows, at least one. */
  private imagesLeft() {
    const limit =
      this.store.production.creativeConfigSnapshot?.execution?.maxImageCalls;
    const used = this.store.facts?.usage?.workAttempts?.paidImage;
    return typeof limit === "number" && typeof used === "number"
      ? Math.max(1, limit - used)
      : 1;
  }

  /**
   * The review's sources with the page specification each reviewed picture was drawn from:
   * the reviewer matches a finding that names a panel or text to its picture by it, and
   * must never do so by another page's (#251).
   */
  private async ownPages(args: Obj, targets: string[]) {
    const sources = args.sources as Obj[];
    const pictures = sources.filter(
      (s) =>
        targets.includes(s.artifactId) &&
        this.artifacts.get(s.artifactId)?.artifact.kind === "page-image",
    );
    const pages = pictures
      .flatMap((s) => this.read.get(s.revisionId)?.sources ?? [])
      .filter((source) => {
        const page = this.artifacts.get(source.artifactId)?.artifact;
        return (
          page?.kind === "page-spec" &&
          page.currentRevisionId === source.revisionId &&
          !sources.some((s) => s.artifactId === source.artifactId)
        );
      });
    return pages.length
      ? [...sources, ...(await this.cite(pages, "sources"))]
      : sources;
  }

  /** A review: its targets, sources, hash, originals and positions from what it reviews. */
  private async review(args: Obj, registration: Obj) {
    for (const item of args.items as Obj[])
      if (isObj(item)) item.input = isObj(item.input) ? item.input : {};
    const items = args.items as Obj[];
    // A whole-book window names its pages only (the prompt's whole_book example).
    const targetsOf = (item: Obj): string[] =>
      Array.isArray(item.input.targetIds)
        ? item.input.targetIds
        : Array.isArray(item.input.pageIds)
          ? item.input.pageIds
          : Array.isArray(registration.targets)
            ? registration.targets
            : typeof item.targetId === "string"
              ? [item.targetId]
              : [];
    for (const item of items) item.input.targetIds = targetsOf(item);
    const all = [
      ...new Set(items.flatMap((item) => item.input.targetIds as string[])),
    ];
    if (!all.length)
      throw new FillRefusal(
        "Name what to review in items[].input.targetIds: the artifact IDs.",
      );
    // The kind of what is reviewed decides the review's mode, unless the Manager chose one.
    const operation = String(args.operation ?? "");
    if (!reviewModes.includes(operation)) {
      const kinds = new Set(
        all.map(
          (id) =>
            this.artifacts.get(id)?.artifact.kind ??
            this.subjects.get(id)?.kind,
        ),
      );
      const mode = [...kinds].every((k) => textKinds.includes(k))
        ? "text"
        : [...kinds].every((k) => specKinds.includes(k))
          ? "specification"
          : [...kinds].every((k) => imageKinds.includes(k))
            ? "image"
            : [...kinds].every((k) => k === "book-manifest")
              ? "whole_book"
              : null;
      if (!mode)
        throw new FillRefusal(
          `Set the review operation: one of ${reviewModes.join(", ")} (not ${quote(operation)}).`,
        );
      args.operation = mode;
    }
    if (args.operation === "whole_book")
      return this.wholeBook(args, registration);
    // What is reviewed comes first in the sources, then what it was made from.
    const cited: unknown[] = Array.isArray(args.sources)
      ? [...args.sources]
      : [];
    const citedIds = cited.map((s) =>
      typeof s === "string" ? s : isObj(s) ? s.artifactId : null,
    );
    // A picture's request check reviews the prepared request: its picture has no revision yet.
    const request = args.operation === "image_request";
    const missing = request
      ? []
      : all.filter((id) => this.artifacts.has(id) && !citedIds.includes(id));
    args.sources = await this.cite([...missing, ...cited], "sources");
    if (args.operation === "image")
      args.sources = await this.ownPages(args, all);
    // #251, Book C: when the story lock holds an accepted current manuscript and a
    // reviewed target was made from it, include that exact revision in sources (even if the
    // Manager also cited the target itself, named it by subject ID, or passed an older
    // manuscript revision) so the reviewer's lockedText rule sees the words it compares.
    const locked = request ? null : lockedManuscript(this.store.production);
    if (locked) {
      const resolved = args.sources as {
        artifactId: string;
        revisionId: string;
        contentHash: string;
      }[];
      const hasLockedRev = resolved.some(
        (s) =>
          s.artifactId === locked.artifactId &&
          s.revisionId === locked.revisionId,
      );
      if (!hasLockedRev) {
        const targetRevIds = resolved
          .filter(
            (s) =>
              all.includes(s.artifactId) ||
              all.includes(this.artifacts.get(s.artifactId)?.subject.id),
          )
          .map((s) => s.revisionId);
        await this.load(targetRevIds);
        const fromLocked = targetRevIds.some((revId) =>
          madeFromLocked(
            this.store.production,
            locked,
            this.read.get(revId) ?? {},
          ),
        );
        if (fromLocked) {
          const [lockedTuple] = (await this.cite([locked], "sources")) as {
            artifactId: string;
            revisionId: string;
            contentHash: string;
          }[];
          // Avoid duplicate artifactId when the Manager cited an older manuscript revision.
          args.sources = [
            ...resolved.filter((s) => s.artifactId !== locked.artifactId),
            lockedTuple,
          ];
        }
      }
    }
    const sources = args.sources as {
      artifactId: string;
      revisionId: string;
      contentHash: string;
    }[];
    registration.targets = all;
    const references: Obj[] =
      Array.isArray(args.references) && args.references.length
        ? args.references
        : [];
    // A correction adds its baseline's originals to the same list.
    args.references = references;
    for (const item of items) {
      const targets: string[] = item.input.targetIds;
      const selected = sources.filter(
        (s) =>
          targets.includes(s.artifactId) ||
          targets.includes(this.artifacts.get(s.artifactId)?.subject.id),
      );
      if (request) {
        if (
          isObj(item.input.prepared) &&
          typeof item.input.prepared.requestHash === "string"
        )
          item.input.targetHash = item.input.prepared.requestHash;
      } else if (selected.length)
        item.input.targetHash =
          selected.length === 1
            ? selected[0].contentHash
            : fingerprint(selected);
      const image = ["image", "correction"].includes(args.operation);
      if (image) {
        // Exactly the reviewed revisions' originals, in order; supplied positions are replaced.
        const assets = selected.flatMap(
          (s) => this.revision(s.revisionId).assets,
        );
        for (const asset of assets)
          if (!references.some((r) => r.assetId === asset.assetId))
            references.push({ assetId: asset.assetId, sha256: asset.sha256 });
        item.input.referencePositions = assets.map((asset) =>
          references.findIndex((r) => r.assetId === asset.assetId),
        );
        // The cited character and location references follow, so the picture is judged
        // beside them; they are not reviewed (real journey 2).
        if (args.operation === "image")
          for (const source of sources) {
            if (selected.some((s) => s.revisionId === source.revisionId))
              continue;
            const cited = this.revision(source.revisionId);
            if (cited?.kind !== "reference") continue;
            for (const asset of cited.assets)
              if (!references.some((r) => r.assetId === asset.assetId))
                references.push({
                  assetId: asset.assetId,
                  sha256: asset.sha256,
                });
          }
      } else item.input.referencePositions ??= [];
      item.input.continuityPairs ??= [];
      if (args.operation === "correction")
        await this.correction(args, item, selected, registration);
    }
    args.references = references;
  }

  /** A correction review compares the corrected revision with its baseline on the original findings. */
  private async correction(
    args: Obj,
    item: Obj,
    selected: { revisionId: string }[],
    registration: Obj,
  ) {
    if (item.input.after === undefined && selected.length === 1)
      item.input.after = this.revision(selected[0].revisionId).content;
    const findingIds: string[] = Array.isArray(item.input.findingIds)
      ? item.input.findingIds
      : Array.isArray(registration.correction?.findingIds)
        ? registration.correction.findingIds
        : [];
    if (item.input.before === undefined) {
      let baselineId =
        typeof item.input.baselineRevisionId === "string"
          ? item.input.baselineRevisionId
          : typeof item.baseline === "string"
            ? item.baseline
            : null;
      // The baseline is the revision the review that found these findings reviewed: the
      // Manager names the findings, never the revision (P5 review, N9).
      if (!baselineId && findingIds.length && selected.length === 1) {
        const after = this.revision(selected[0].revisionId);
        // Finding IDs are unique within one review only: the newest review holding
        // them is the one the Manager means, as for the findings themselves.
        const reviewed = await this.store.reviewed(findingIds);
        const before = reviewed.find(
          (r) =>
            r.artifactId === after.artifactId && r.revisionId !== after._id,
        );
        if (!before)
          throw new FillRefusal(
            reviewed.some((r) => r.revisionId === after._id)
              ? `The findings are on ${quote(after.artifactId)}'s current revision: correct it first (its specialist's revise work with registration.correction), then review the correction.`
              : `Name the findings the review of ${quote(after.artifactId)}'s earlier revision confirmed: none of ${findingIds.map(quote).join(", ")} is one.`,
          );
        baselineId = before.revisionId;
      }
      if (baselineId) {
        await this.load([baselineId]);
        const baseline = this.read.get(baselineId);
        if (!baseline)
          throw new FillRefusal(
            `Cite the corrected revision's baseline by revisionId: ${quote(baselineId)} is unknown.`,
          );
        item.input.before = baseline.content;
        const tuple = {
          artifactId: baseline.artifactId,
          revisionId: baseline._id,
          contentHash: baseline.contentHash,
        };
        if (
          !(args.sources as Obj[]).some(
            (s) => s.revisionId === tuple.revisionId,
          )
        )
          args.sources.push(tuple);
        // A picture's correction compares both originals: the baseline's come first.
        if (baseline.assets.length && item.input.referencePositions?.length) {
          const references = args.references as Obj[];
          for (const asset of baseline.assets)
            if (!references.some((r) => r.assetId === asset.assetId))
              references.push({ assetId: asset.assetId, sha256: asset.sha256 });
          item.input.referencePositions = [
            ...baseline.assets.map((asset) =>
              references.findIndex((r) => r.assetId === asset.assetId),
            ),
            ...item.input.referencePositions,
          ];
          item.input.visual = true;
        }
        delete item.input.baselineRevisionId;
      }
    }
    if (item.input.findings === undefined) {
      const ids = findingIds;
      if (ids.length) {
        const findings = await this.store.findings(ids);
        const unknown = ids.filter(
          (id: string) => !findings.some((f) => f.id === id),
        );
        if (unknown.length)
          throw new FillRefusal(
            `Use confirmed finding IDs from the review: ${unknown.map(quote).join(", ")} not found.`,
          );
        item.input.findings = ids.map((id: string) =>
          findings.find((f) => f.id === id),
        );
        delete item.input.findingIds;
      }
    }
  }

  /** A whole-book window: the manifest, its pages' pictures and originals. */
  private async wholeBook(args: Obj, registration: Obj) {
    const book = [...this.subjects.values()].find((s) => s.kind === "book");
    const manifest = (book?.artifacts ?? []).find(
      (a: Obj) => a.kind === "book-manifest",
    );
    if (!manifest)
      throw new FillRefusal(
        "Index and save the book manifest first: a whole-book review reads it.",
      );
    const waiting = this.store.facts?.acceptanceReview?.revisionId;
    const passed = [...this.artifacts.values()].find(
      ({ artifact }) =>
        waiting &&
        artifact.kind !== "book-manifest" &&
        artifact.currentRevisionId === waiting &&
        artifact.acceptedRevisionId !== waiting,
    );
    const next = acceptNext(
      manifest,
      this.store.facts?.manifestReview,
      [...this.artifacts.values()]
        .filter(
          ({ artifact }) =>
            typeof artifact.currentRevisionId === "string" &&
            artifact.currentRevisionId !== artifact.acceptedRevisionId,
        )
        .map(({ artifact }) => ({
          artifactId: artifact.id,
          kind: artifact.kind,
        })),
    );
    if (next)
      throw new FillRefusal(
        passed
          ? `Record_acceptance of ${passed.artifact.id} next: its review already passed (acceptanceReview). Do not review it or the page list again.`
          : next,
      );
    const manifestId = this.current(manifest.id, "the book manifest");
    await this.load([manifestId]);
    const content = this.revision(manifestId).content;
    const pages: Obj[] = Array.isArray(content.pages) ? content.pages : [];
    const pageImages: string[] = [];
    const references: Obj[] = [];
    for (const item of args.items as Obj[]) {
      const pageIds: string[] = Array.isArray(item.input.pageIds)
        ? item.input.pageIds
        : (item.input.targetIds as string[]).filter((id) =>
            pages.some((p) => p.pageId === id),
          );
      const unknown = pageIds.filter(
        (id) => !pages.some((p) => p.pageId === id),
      );
      if (!pageIds.length || pageIds.length > 4 || unknown.length)
        throw new FillRefusal(
          `Review 1 to 4 manifest pages per window (${pages
            .slice(0, 8)
            .map((p) => p.pageId)
            .join(
              ", ",
            )}): ${unknown.map(quote).join(", ") || pageIds.length + " given"}.`,
        );
      item.input.pageIds = pageIds;
      item.input.targetIds = pageIds;
      for (const pageId of pageIds) {
        const image = (this.subjects.get(pageId)?.artifacts ?? []).find(
          (a: Obj) => a.kind === "page-image",
        );
        if (image && !pageImages.includes(image.id)) pageImages.push(image.id);
      }
      const shown = new Set(pageIds);
      item.input.continuityPairs ??= (
        Array.isArray(content.continuityPairs) ? content.continuityPairs : []
      ).filter((pair: unknown) => {
        const named =
          JSON.stringify(pair)
            .match(/"[^"]*"/g)
            ?.map((s) => JSON.parse(s))
            .filter((s) => pages.some((p) => p.pageId === s)) ?? [];
        return named.length > 0 && named.every((s) => shown.has(s));
      });
    }
    // The pages are judged beside the book's character and location reference pictures,
    // which the app knows (P7 real journey 3: whole-book reviews were inconclusive
    // without them, and the Manager could not attach them).
    const referencePictures = this.referenceArtifacts().map(
      (r) => r.artifact.id as string,
    );
    const cited: unknown[] = Array.isArray(args.sources) ? args.sources : [];
    args.sources = await this.cite(
      [
        manifest.id,
        ...pageImages,
        ...referencePictures.filter(
          (id) =>
            !cited.some((s) => s === id || (isObj(s) && s.artifactId === id)),
        ),
        ...cited.filter(
          (s) =>
            s !== manifest.id && !(isObj(s) && s.artifactId === manifest.id),
        ),
      ],
      "sources",
    );
    const manifestHash = this.revision(manifestId).contentHash;
    for (const item of args.items as Obj[]) {
      item.input.targetHash = manifestHash;
      const assets = (item.input.pageIds as string[]).map(
        (id) => pages.find((p) => p.pageId === id)!.assetId,
      );
      for (const assetId of assets)
        if (!references.some((r) => r.assetId === assetId)) {
          const holder = (args.sources as Obj[])
            .map((s) => this.revision(s.revisionId))
            .find((r) => r.assets.some((a) => a.assetId === assetId));
          const asset = holder?.assets.find((a) => a.assetId === assetId);
          if (asset) references.push({ assetId, sha256: asset.sha256 });
        }
      item.input.referencePositions = assets.map((assetId) =>
        references.findIndex((r) => r.assetId === assetId),
      );
    }
    // A continuity pair's reference original is always attached: the reviewer compares it.
    // A manifest saved before the app resolved pairs may name an artifact instead, or a
    // reference may have changed since; the Manager saves the manifest again.
    for (const item of args.items as Obj[])
      for (const pair of Array.isArray(item.input.continuityPairs)
        ? (item.input.continuityPairs as unknown[])
        : []) {
        const assetId = isObj(pair) ? pair.referenceAssetId : undefined;
        if (
          typeof assetId !== "string" ||
          references.some((r) => r.assetId === assetId)
        )
          continue;
        const asset = (args.sources as Obj[])
          .map((s) => this.revision(s.revisionId))
          .filter((r) => r.kind === "reference")
          .flatMap((r) => r.assets)
          .find((a) => a.assetId === assetId);
        if (!asset)
          throw new FillRefusal(
            `Save the book manifest again, its continuityPairs naming references: the pair for ${quote(
              isObj(pair) ? pair.pageId : undefined,
            )} names ${quote(assetId)}, which is not a current reference original.`,
          );
        references.push({ assetId, sha256: asset.sha256 });
      }
    // Other reference pictures follow; only the pages are reviewed. One picture per
    // reference, at most four, so a large cast stays within the reply's size.
    let attached = 0;
    for (const source of args.sources as Obj[]) {
      const row = this.revision(source.revisionId);
      const asset = row?.kind === "reference" ? row.assets[0] : undefined;
      if (!asset || attached >= 4) continue;
      if (!references.some((r) => r.assetId === asset.assetId)) {
        references.push({ assetId: asset.assetId, sha256: asset.sha256 });
        attached++;
      }
    }
    args.references = references;
    registration.targets = [
      ...new Set((args.items as Obj[]).flatMap((item) => item.input.pageIds)),
    ];
  }

  /** A question's targets: the current revisions its parts name. */
  async requestHuman(args: Obj): Promise<Obj> {
    args.responseContract ??= { mode: "raw-v1" };
    args.presentation ??= { version: 1, cards: [] };
    const parts: Obj[] =
      isObj(args.turn) && Array.isArray(args.turn.parts) ? args.turn.parts : [];
    const named: unknown[] = [];
    const nameOf = (target: unknown) =>
      typeof target === "string"
        ? target
        : isObj(target)
          ? target.artifactId
          : undefined;
    for (const part of parts) {
      if (!isObj(part)) continue;
      // A text question has no choices and takes typed answers: the app knows both, so a
      // question that leaves them out is completed, not refused (staging 2026-12-21, run
      // bd58ed86: a text question without options was refused and the Manager paused).
      if (part.type === "question" && part.kind === "text") {
        part.options ??= [];
        part.freeText ??= true;
      }
      if (part.target !== undefined) named.push(part.target);
      if (Array.isArray(part.options))
        for (const option of part.options)
          if (isObj(option) && option.target !== undefined)
            named.push(option.target);
    }
    for (const target of Array.isArray(args.targets) ? args.targets : [])
      named.push(target);
    const unique: unknown[] = [];
    for (const target of named) {
      const key =
        nameOf(target) + "@" + (isObj(target) ? (target.revisionId ?? "") : "");
      if (
        !unique.some(
          (u) =>
            nameOf(u) + "@" + (isObj(u) ? (u.revisionId ?? "") : "") === key,
        )
      )
        unique.push(target);
    }
    const tuples = await this.cite(unique, "targets");
    const tupleOf = (target: unknown) => {
      const artifactId = nameOf(target);
      const revisionId =
        isObj(target) && typeof target.revisionId === "string"
          ? target.revisionId
          : null;
      return (
        tuples.find(
          (t) =>
            t.artifactId === artifactId &&
            (!revisionId || t.revisionId === revisionId),
        ) ?? tuples.find((t) => t.artifactId === artifactId)
      );
    };
    const withAsset = (holder: Obj) => {
      const tuple = tupleOf(holder.target);
      if (!tuple) return;
      holder.target = tuple;
      if (holder.assetId === undefined && "assetId" in holder === false) {
        const assets = this.revision(tuple.revisionId).assets;
        if (
          assets.length === 1 &&
          ["image", "styles"].includes(String(holder.type ?? "styles"))
        )
          holder.assetId = assets[0].assetId;
      }
    };
    for (const part of parts) {
      if (!isObj(part)) continue;
      if (part.target !== undefined) withAsset(part);
      if (Array.isArray(part.options))
        for (const option of part.options)
          if (isObj(option) && option.target !== undefined) withAsset(option);
    }
    // A part that shows a stored text takes it from its target, never from the Manager's
    // copy (P1b): a character or place from its description, a synopsis from the concept.
    const text = (value: unknown, max: number) =>
      typeof value === "string" && value.trim()
        ? value.trim().slice(0, max)
        : null;
    for (const part of parts) {
      if (!isObj(part) || !isObj(part.target)) continue;
      const content = this.read.get(part.target.revisionId)?.content;
      if (!isObj(content)) continue;
      if (
        (part.type === "character" || part.type === "location") &&
        content.kind === "description"
      ) {
        part.name = text(content.name, 160) ?? part.name;
        part.description = text(content.description, 2000) ?? part.description;
      }
      if (part.type === "synopsis" && content.kind === "concept") {
        part.title = text(content.title, 160) ?? part.title;
        part.body = text(content.premise, 6000) ?? part.body;
      }
    }
    // On a "characters" checkpoint that shows pictures, auto-add any active character's
    // missing current reference picture (up to the 20-part turn limit) instead of refusing,
    // so a redrawn character (accepted or current) is never omitted from creator approval.
    const asksCharacters = parts.some(
      (part) =>
        isObj(part) && part.type === "question" && part.id === "characters",
    );
    const imageParts = parts.filter(
      (part) => isObj(part) && part.type === "image",
    );
    if (asksCharacters && imageParts.length > 0 && parts.length < 20) {
      const book = [...this.subjects.values()].find((s) => s.kind === "book");
      const rosterId = (book?.artifacts ?? []).find(
        (a: Obj) =>
          a.kind === "roster" && typeof a.currentRevisionId === "string",
      )?.currentRevisionId;
      const refs: { subject: Obj; artifact: Obj; revisionId: string }[] = [];
      for (const subject of this.subjects.values()) {
        if (subject.kind !== "character") continue;
        for (const artifact of subject.artifacts ?? []) {
          if (artifact.kind !== "reference") continue;
          const revisionId =
            typeof artifact.currentRevisionId === "string"
              ? artifact.currentRevisionId
              : typeof artifact.acceptedRevisionId === "string"
                ? artifact.acceptedRevisionId
                : null;
          if (revisionId) refs.push({ subject, artifact, revisionId });
        }
      }
      await this.load([
        ...(typeof rosterId === "string" ? [rosterId] : []),
        ...refs.map((r) => r.revisionId),
      ]);
      const roster =
        typeof rosterId === "string"
          ? this.read.get(rosterId)?.content
          : undefined;
      const shown = new Set<string>();
      for (const part of imageParts) {
        if (isObj(part.target) && typeof part.target.artifactId === "string")
          shown.add(part.target.artifactId);
      }
      const added: Obj[] = [];
      for (const { subject, artifact, revisionId } of refs) {
        if (parts.length + added.length >= 20) break;
        if (
          isObj(roster) &&
          Array.isArray(roster.subjectIds) &&
          !roster.subjectIds.includes(subject.id)
        )
          continue;
        if (shown.has(String(artifact.id))) continue;
        const row = this.read.get(revisionId);
        if (!row || !Array.isArray(row.assets) || row.assets.length !== 1)
          continue;
        const target = {
          artifactId: String(artifact.id),
          revisionId: String(row._id),
          contentHash: String(row.contentHash),
        };
        added.push({
          type: "image",
          target,
          assetId: String(row.assets[0].assetId),
          alt: String(subject.label ?? subject.id).slice(0, 300),
        });
        if (
          !tuples.some(
            (t) =>
              t.artifactId === target.artifactId &&
              t.revisionId === target.revisionId,
          )
        )
          tuples.push(target);
        shown.add(target.artifactId);
      }
      if (added.length > 0) {
        const qAt = parts.findIndex(
          (part) =>
            isObj(part) && part.type === "question" && part.id === "characters",
        );
        parts.splice(qAt >= 0 ? qAt : parts.length, 0, ...added);
      }
    }
    args.targets = tuples;
    return args;
  }

  /** An acceptance names the revision its passing review names. */
  async acceptance(args: Obj): Promise<Obj> {
    const review = this.store.facts?.acceptanceReview;
    const named = typeof args.artifactId === "string" ? args.artifactId : null;
    // The manifest is accepted on its whole-book review, whatever acceptanceReview
    // names (#64, P7 journey 1).
    if (
      !isObj(review) ||
      review.mode === "whole_book" ||
      (named !== null &&
        this.artifacts.get(named)?.artifact.kind === "book-manifest")
    )
      return this.manifestAcceptance(args);
    if (
      named &&
      this.artifacts.get(named)?.artifact.currentRevisionId !==
        review.revisionId &&
      args.revisionId === undefined
    )
      throw new FillRefusal(
        `Review ${quote(named)} before accepting it: the passing review is of ${quote(review.revisionId)}.`,
      );
    delete args.artifactId;
    args.revisionId ??= review.revisionId;
    if (args.revisionId === review.revisionId) {
      args.contentHash = review.contentHash;
      args.targetIds ??= review.targetIds;
      args.assetIds ??= review.assetIds;
    }
    return args;
  }

  /**
   * The book manifest is accepted on its whole-book review, not an acceptanceReview: the
   * Manager names the manifest artifact and the app takes the revision and hash the
   * review covers, the manifest's own artifact as target and its page originals.
   */
  private async manifestAcceptance(args: Obj): Promise<Obj> {
    const review = this.store.facts?.manifestReview;
    const manifest = isObj(review)
      ? [...this.artifacts.values()].find(
          ({ artifact }) =>
            artifact.kind === "book-manifest" &&
            artifact.currentRevisionId === review.manifestRevisionId &&
            (args.artifactId === undefined || args.artifactId === artifact.id),
        )
      : undefined;
    if (!isObj(review) || !manifest) return args;
    await this.load([review.manifestRevisionId]);
    const row = this.revision(review.manifestRevisionId);
    delete args.artifactId;
    args.revisionId ??= review.manifestRevisionId;
    if (args.revisionId === review.manifestRevisionId) {
      args.contentHash = review.manifestHash;
      args.targetIds ??= [manifest.artifact.id];
      args.assetIds ??= row.assets.map((asset) => asset.assetId);
    }
    return args;
  }

  /** Completion names the current manifest, and only once its whole-book review covers it. */
  async complete(args: Obj): Promise<Obj> {
    const review = this.store.facts?.manifestReview;
    const book = [...this.subjects.values()].find((s) => s.kind === "book");
    const manifest = (book?.artifacts ?? []).find(
      (a: Obj) => a.kind === "book-manifest",
    );
    const current = manifest?.currentRevisionId;
    args.manifestRevisionId ??= isObj(review)
      ? review.manifestRevisionId
      : current;
    if (typeof current === "string" && args.manifestRevisionId !== current)
      throw new FillRefusal(
        `Complete the current manifest ${quote(current)}: ${quote(args.manifestRevisionId)} is an older revision.`,
      );
    return args;
  }

  /** A picture with one output is retained without naming its output key. */
  async retain(args: Obj): Promise<Obj> {
    if (typeof args.callId !== "string" || args.outputKey !== undefined)
      return args;
    const work = await this.store.work(args.callId);
    const outputs = isObj(work?.resultPayload)
      ? (work!.resultPayload as Obj).items?.[0]?.outputs
      : undefined;
    if (!work || !Array.isArray(outputs))
      throw new FillRefusal(
        `Retain a finished picture's output: ${quote(args.callId)} has no outputs.`,
      );
    if (outputs.length !== 1)
      throw new FillRefusal(
        `Name the outputKey: ${quote(args.callId)} has ${outputs.length} outputs (${outputs
          .slice(0, 4)
          .map((o: Obj) => quote(o.outputKey))
          .join(", ")}).`,
      );
    args.outputKey = outputs[0].outputKey;
    return args;
  }

  /** A saved original's mutation key is derived from what it saves; a manifest cites its pages' pictures. */
  async save(args: Obj): Promise<Obj> {
    if (isObj(args.content) && args.content.kind === "book-manifest")
      await this.manifest(args);
    if (
      isObj(args.content) &&
      typeof args.content.callId === "string" &&
      !("kind" in args.content)
    ) {
      const work = await this.store.work(args.content.callId);
      if (work?.service === "image-executor" && work.operation === "generate")
        return this.savePicture(args, work);
    }
    if (
      isObj(args.content) &&
      typeof args.content.callId !== "string" &&
      args.mutationKey === undefined
    )
      args.mutationKey =
        "save-" +
        fingerprint([
          "save-revision",
          args.artifactId ?? null,
          args.content,
          args.revalidatedFrom ?? null,
        ]).slice(0, 48);
    return args;
  }

  /**
   * A Generate's picture, saved by its callId: the same save the exchange makes after
   * keeping the original, with its sources, evidence and key from the work (P1b).
   */
  private async savePicture(args: Obj, work: FillWork) {
    const callId = work.callId;
    const first = isObj(work.resultPayload)
      ? (work.resultPayload as Obj).items?.[0]?.outputs?.[0]
      : undefined;
    if (
      !["succeeded", "partial"].includes(work.status) ||
      typeof first?.outputKey !== "string"
    )
      throw new FillRefusal(
        `Wait for the picture before saving it: ${quote(callId)} has no finished output.`,
      );
    const asset = await this.store.asset(
      fingerprint([
        this.store.ownerId,
        this.store.production._id,
        callId,
        first.outputKey,
        null,
      ]),
    );
    if (!asset)
      throw new FillRefusal(
        `Retain the original first: retain_original {callId: ${quote(callId)}}.`,
      );
    const artifactId =
      typeof args.artifactId === "string" ? args.artifactId : work.targetIds[0];
    const artifact = this.artifacts.get(artifactId)?.artifact;
    if (!artifact || !work.targetIds.includes(artifactId))
      throw new FillRefusal(
        `Save the picture to its target: ${work.targetIds.map(quote).join(", ")} (not ${quote(artifactId)}).`,
      );
    return {
      ...args,
      artifactId,
      content: { kind: artifact.kind, asset },
      assets: [asset],
      sources: work.sources,
      evidence: work.evidenceIds ?? [],
      mutationKey: fingerprint(["exchange-picture", callId, first.outputKey]),
    };
  }

  /**
   * A book manifest binds the page pictures it lists: their artifacts are its sources,
   * their originals its assets and each page's assetId, so the Manager names the pages.
   */
  private async manifest(args: Obj) {
    if (args.content.pages !== undefined && !Array.isArray(args.content.pages))
      throw new FillRefusal(
        "Leave content.pages out, or send a list of {pageId}: the app lists the page subjects in reading order.",
      );
    // The pages are the production's page subjects in reading order, so the Manager need
    // not list them: the book layout's order when one is saved, else the cover first.
    if (!Array.isArray(args.content.pages)) {
      const pageSubjects = [...this.subjects.values()].filter(
        (s) => s.kind === "page",
      );
      const book = [...this.subjects.values()].find((s) => s.kind === "book");
      const layout = (book?.artifacts ?? []).find(
        (a: Obj) => a.kind === "book-layout",
      );
      const layoutRevision = layout?.currentRevisionId ?? null;
      let order: string[] = [];
      if (typeof layoutRevision === "string") {
        await this.load([layoutRevision]);
        const laid = this.read.get(layoutRevision)?.content;
        if (isObj(laid) && Array.isArray(laid.pages))
          order = laid.pages
            .map((page: Obj) => page?.id)
            .filter((id: unknown): id is string => typeof id === "string");
      }
      const rank = (s: Obj) => {
        const at = order.indexOf(s.id);
        return at === -1 ? order.length : at;
      };
      const first = (s: Obj) => (s.pageRole === "cover" ? 0 : 1);
      args.content.pages = pageSubjects
        .map((s, index) => ({ s, index }))
        .sort(
          (x, y) =>
            first(x.s) - first(y.s) ||
            rank(x.s) - rank(y.s) ||
            x.index - y.index,
        )
        .map(({ s }) => ({ pageId: s.id }));
    }
    args.content.continuityPairs ??= [];
    const pages: Obj[] = args.content.pages;
    const pictureOf = (page: Obj) => {
      const subject = this.subjects.get(String(page?.pageId));
      const picture = (subject?.artifacts ?? []).find(
        (a: Obj) => a.kind === "page-image",
      );
      if (!picture)
        throw new FillRefusal(
          `Index and save the picture of page ${quote(page?.pageId)} first: the manifest lists it.`,
        );
      return picture.id as string;
    };
    const pictures = pages.map(pictureOf);
    if (args.sources === undefined) args.sources = pictures;
    args.sources = await this.cite(args.sources, "sources");
    const cited = args.sources as { artifactId: string; revisionId: string }[];
    // Each page's assetId is its picture's original, whoever named the sources: the
    // Manager names the page only, and a page whose picture is not cited is refused.
    pages.forEach((page, index) => {
      const source = cited.find((c) => c.artifactId === pictures[index]);
      if (!source)
        throw new FillRefusal(
          `Cite the picture of page ${quote(page?.pageId)} (${quote(pictures[index])}) in the manifest's sources, or leave sources out.`,
        );
      const original = this.revision(source.revisionId).assets[0];
      if (isObj(page) && page.assetId === undefined && original)
        page.assetId = original.assetId;
    });
    args.content.continuityPairs = await this.continuityPairs(
      args.content.continuityPairs,
      pages,
    );
    if (args.assets === undefined)
      args.assets = cited.flatMap(
        (source) => this.revision(source.revisionId).assets,
      );
    args.evidence ??= [];
  }

  /** The production's character and location reference artifacts with a saved revision. */
  private referenceArtifacts() {
    return [...this.subjects.values()]
      .filter((s) => s.kind === "character" || s.kind === "location")
      .flatMap((subject) =>
        ((subject.artifacts ?? []) as Obj[])
          .filter(
            (a) =>
              a.kind === "reference" && typeof a.currentRevisionId === "string",
          )
          .map((artifact) => ({ subject, artifact })),
      );
  }

  /**
   * A manifest's continuity pairs compare a page with a character or location reference.
   * The Manager names the reference (its artifact or subject ID, in referenceId or
   * referenceAssetId) and the app stores that reference's current original (P7 real
   * journey 3: artifact IDs saved as referenceAssetId matched no attached picture, so
   * every whole-book review was inconclusive).
   */
  private async continuityPairs(given: unknown, pages: Obj[]) {
    if (!Array.isArray(given))
      throw new FillRefusal(
        'Send content.continuityPairs as a list of {"pageId","referenceId"}, or leave it out.',
      );
    const references = this.referenceArtifacts();
    await this.load(references.map((r) => r.artifact.currentRevisionId));
    const listed = references.map((r) => quote(r.artifact.id)).join(", ");
    const resolved: Obj[] = [];
    given.forEach((pair, index) => {
      const at = `content.continuityPairs.${index}`;
      if (!isObj(pair) || !pages.some((p) => p.pageId === pair.pageId))
        throw new FillRefusal(
          `Name a manifest page in ${at}.pageId: ${pages
            .slice(0, 8)
            .map((p) => quote(p.pageId))
            .join(", ")}.`,
        );
      const named = [pair.referenceId, pair.referenceAssetId].filter(
        (v): v is string => typeof v === "string",
      );
      const match = references.find(({ subject, artifact }) =>
        named.some(
          (n) =>
            n === artifact.id ||
            n === subject.id ||
            this.revision(artifact.currentRevisionId).assets.some(
              (a) => a.assetId === n,
            ),
        ),
      );
      const original = match
        ? this.revision(match.artifact.currentRevisionId).assets[0]
        : undefined;
      if (!original)
        throw new FillRefusal(
          references.length
            ? `Name a character or location reference in ${at}.referenceId: ${listed}, or leave the pair out.`
            : `Leave ${at} out: the book has no saved character or location reference to compare with.`,
        );
      if (
        !resolved.some(
          (r) =>
            r.pageId === pair.pageId && r.referenceAssetId === original.assetId,
        )
      )
        resolved.push({
          pageId: pair.pageId,
          referenceAssetId: original.assetId,
        });
    });
    return resolved;
  }

  /** Indexing a story planner's proposals uses the subject IDs the proposals use. */
  async index(args: Obj): Promise<Obj> {
    // An index of artifacts alone may leave out its subjects, and the reverse (#64, P7
    // journey 1: three refusals for a missing "subjects").
    args.subjects ??= [];
    args.artifacts ??= [];
    if (typeof args.callId !== "string") return args;
    const callId = args.callId;
    delete args.callId;
    const work = await this.store.work(callId);
    if (!work || work.service !== "story-planner")
      throw new FillRefusal(
        `Name a story planner's work in index callId: ${quote(callId)} is not one.`,
      );
    const proposed = new Set<string>();
    for (const item of isObj(work.resultPayload) &&
    Array.isArray((work.resultPayload as Obj).items)
      ? (work.resultPayload as Obj).items
      : [])
      for (const proposal of Array.isArray(item?.proposals)
        ? item.proposals
        : [])
        if (
          isObj(proposal) &&
          typeof proposal.subjectId === "string" &&
          proposal.kind === "description"
        )
          proposed.add(proposal.subjectId);
    for (const subject of Array.isArray(args.subjects) ? args.subjects : [])
      if (
        isObj(subject) &&
        ["character", "location"].includes(subject.kind) &&
        !this.subjects.has(subject.id) &&
        !proposed.has(subject.id)
      )
        throw new FillRefusal(
          `Index the proposal's own subject ID (${[...proposed].slice(0, 8).join(", ") || "none"}), not ${quote(subject.id)}.`,
        );
    return args;
  }
}
