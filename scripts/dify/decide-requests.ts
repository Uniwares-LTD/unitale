/* eslint-disable @typescript-eslint/no-explicit-any -- Recorded contexts and replayed answers are untyped JSON. */
// The app's request checks for a replayed Manager answer (#64, P5). decide-scoring.mjs
// scores which actions an answer chooses; this module asks what the app would do with each
// action's arguments: the exchange's own fills (fills-v2.ts), then the guard's checks
// (guard-v2.ts), against a recorded context. It runs where the app's server modules run:
//   node --conditions=react-server --import tsx ...
//
// What it cannot know is reported as "unchecked", never as a refusal: an action that cites
// something a previous action of the same decision wrote (a saved revision has no stored
// content here), and the stored payloads the corpus does not record (a work's full result,
// older revisions). A refusal is counted only when the app would refuse the action as the
// context stands plus the decision's own indexing.
import { score } from "./decide-scoring.mjs";
import {
  FillRefusal,
  fillAction,
  withAppIndexes,
  type FillStore,
} from "../../src/lib/server/booklets/fills-v2";
import {
  consumeRefusal,
  guardMain,
  withGuardOptions,
} from "../../src/lib/server/booklets/guard-v2";
import {
  contextLimits,
  excerptOf,
  managerContext,
  readActions,
} from "../../src/lib/server/booklets/exchange-v2";
import { readerMissingRefusal } from "../../src/lib/server/booklets/reader-v2";

// The recorded corpus briefs carry the marker the app stopped writing; the harness shows
// the Manager what the app now stores.
export const audienceNotStated = "Not stated yet; ask the owner.";
const audienceNeutral = "Not stated";

type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Package 0.4.0's context to the 0.5.0 Manager's: the app's own projection of the same facts. */
export function toManagerView(recorded: Obj): Obj {
  const context = structuredClone(recorded);
  for (const flag of [
    "sourcesComplete",
    "indexComplete",
    "workComplete",
    "assessmentsComplete",
    "correctionsComplete",
  ])
    if (flag in context && context[flag] !== true)
      throw new Error(
        `A recorded context was cut (${flag}); the conversion cannot list what was left out.`,
      );
  const kinds = new Map<string, string>();
  for (const subject of context.index ?? [])
    for (const artifact of subject.artifacts ?? [])
      kinds.set(artifact.id, artifact.kind);
  // C1: kind, size and the start of each current revision's content.
  context.contents = Object.fromEntries(
    Object.entries(isObj(context.contents) ? context.contents : {}).map(
      ([artifactId, content]) => {
        const text = JSON.stringify(content);
        return [
          artifactId,
          {
            kind: kinds.get(artifactId) ?? (content as Obj)?.kind,
            bytes: Buffer.byteLength(text),
            excerpt: excerptOf(text, contextLimits.excerpt),
          },
        ];
      },
    ),
  );
  Object.assign(context, {
    indexOmitted: [],
    workOmitted: 0,
    assessmentsOmitted: 0,
    correctionsOmitted: 0,
  });
  const brief = context.production?.brief;
  if (isObj(brief) && brief.audience === audienceNotStated)
    brief.audience = audienceNeutral;
  // The app's own view and trimming, so the replay reads what the Manager would.
  return JSON.parse(managerContext(context));
}

/**
 * What the Manager reads for one corpus case. A case marked `view: true` was recorded from a
 * live decide prompt (journey 5 onwards) and already is the app's projection: it is replayed
 * as recorded.
 */
export const viewOf = (c: Obj): Obj =>
  c.view === true
    ? JSON.parse(c.context)
    : toManagerView(JSON.parse(c.context));

/**
 * The stored facts the request check needs, put back under a projected (`view: true`)
 * context: the projection names each saved artifact's current revision in `sources` and
 * hides hashes, so the check gets the revision from there and a stand-in hash. Contents are
 * the projection's excerpts, parsed where an excerpt is whole.
 */
export function checkContextOf(c: Obj): Obj {
  const context = JSON.parse(c.context);
  if (c.view !== true) return context;
  const current = new Map<string, string>(
    (context.sources ?? []).map((s: Obj) => [s.artifactId, s.revisionId]),
  );
  for (const subject of context.index ?? [])
    for (const artifact of subject.artifacts ?? []) {
      const revisionId = current.get(artifact.id);
      if (!revisionId) continue;
      artifact.currentRevisionId = revisionId;
      if (artifact.accepted === "current")
        artifact.acceptedRevisionId = revisionId;
    }
  context.sources = (context.sources ?? []).map((s: Obj) => ({
    ...s,
    contentHash: "0".repeat(64),
  }));
  // The review's hash and bindings are hidden too: without them the guard refuses every
  // acceptance. The stand-ins assume the review was made under the current bindings.
  if (isObj(context.acceptanceReview)) {
    context.policyBinding ??= "policy";
    context.reviewerBinding ??= "reviewer";
    context.acceptanceReview = {
      contentHash: "0".repeat(64),
      policyBinding: context.policyBinding,
      reviewerBinding: context.reviewerBinding,
      ...context.acceptanceReview,
    };
  }
  context.contents = Object.fromEntries(
    Object.entries(isObj(context.contents) ? context.contents : {}).map(
      ([artifactId, entry]) => {
        try {
          return [artifactId, JSON.parse((entry as Obj).excerpt)];
        } catch {
          return [artifactId, { kind: (entry as Obj).kind }];
        }
      },
    ),
  );
  // Run facts the projection leaves out and the guard writes back.
  context.fence ??= 1;
  context.leaseHeld ??= true;
  return context;
}

/** The stored records the fills read, rebuilt from a recorded (0.4.0-shaped) context. */
function storeOf(context: Obj, written: { subjects: Obj[] }): FillStore {
  const revisions = new Map<string, any>();
  const hashes = new Map<string, string>();
  for (const source of context.sources ?? []) {
    // A content the recorded context left out is unknown: the revision still exists.
    const content = context.contents?.[source.artifactId] ?? {};
    revisions.set(source.revisionId, {
      _id: source.revisionId,
      artifactId: source.artifactId,
      subjectId:
        written.subjects.find((s) =>
          s.artifacts.some((a: Obj) => a.id === source.artifactId),
        )?.id ?? "",
      kind: content.kind,
      contentHash: source.contentHash,
      content,
      assets: content?.asset ? [content.asset] : [],
    });
    hashes.set(source.revisionId, source.contentHash);
  }
  // Revisions the recorded reviews read, older ones included: a correction's baseline.
  for (const assessment of context.assessments ?? [])
    for (const source of assessment.sources ?? [])
      if (!revisions.has(source.revisionId)) {
        revisions.set(source.revisionId, {
          _id: source.revisionId,
          artifactId: source.artifactId,
          subjectId:
            written.subjects.find((s) =>
              s.artifacts.some((a: Obj) => a.id === source.artifactId),
            )?.id ?? "",
          kind: undefined,
          contentHash: source.contentHash,
          content: {},
          assets: [],
        });
        hashes.set(source.revisionId, source.contentHash);
      }
  const latest = isObj(context.latest) ? context.latest : null;
  return {
    production: {
      _id: context.productionId,
      revisionChargeId: undefined,
      brief: context.production?.brief,
      creativeConfigSnapshot: context.production?.creativeConfig,
      subjects: written.subjects,
    },
    facts: {
      acceptanceReview: context.acceptanceReview,
      manifestReview: context.manifestReview,
      usage: context.usage,
    },
    revisions: async (ids) =>
      ids.flatMap((id) => (revisions.has(id) ? [revisions.get(id)] : [])),
    revisionsWithHash: async (artifactId, contentHash) =>
      [...revisions.values()]
        .filter(
          (r) => r.artifactId === artifactId && r.contentHash === contentHash,
        )
        .map((r) => r._id),
    work: async (callId) => {
      const row = (context.work ?? []).find((w: Obj) => w.callId === callId);
      if (!row) return null;
      return {
        callId,
        service: row.service,
        operation: row.operation,
        status: row.status,
        targetIds: row.targetIds ?? [],
        sources: row.sources ?? [],
        // Only the latest work's result is recorded.
        resultPayload: latest?.callId === callId ? latest.result : undefined,
      };
    },
    // The recorded contexts carry no kept originals. The replay scores the request's
    // shape, so a picture save by callId finds its original, as after retain_original.
    ownerId: "owner",
    asset: async (assetId) => ({ assetId, sha256: "0".repeat(64) }),
    // What the reviews holding these findings reviewed, from the recorded assessments.
    reviewed: async (ids) =>
      (context.assessments ?? [])
        .filter((a: Obj) =>
          (a.findings ?? []).some((f: Obj) => ids.includes(f.id)),
        )
        .flatMap((a: Obj) => {
          // As the app: a correction review's reviewed revision has its target hash.
          const targets = (a.sources ?? []).filter((s: Obj) =>
            (a.coverage?.targetIds ?? []).includes(s.artifactId),
          );
          const exact = targets.filter(
            (s: Obj) => s.contentHash === a.targetHash,
          );
          return (exact.length ? exact : targets).map((s: Obj) => ({
            artifactId: s.artifactId,
            revisionId: s.revisionId,
          }));
        }),
    findings: async (ids) =>
      (context.assessments ?? [])
        .flatMap((a: Obj) => a.findings ?? [])
        .filter(
          (f: Obj) => ids.includes(f.id) && f.classification === "confirmed",
        ),
  };
}

/**
 * The audit's class (model-values.md) of a refusal, from the app's own message: the first
 * clause of every refusal says what to do, so it also says which value was wrong. Identities
 * the Manager should not have typed (1) and copied content (2) are the classes the plan wants
 * gone; a choice from a known set (3), a minted ID (4) and the state already reached are the
 * Manager's own. Anything else is the request's shape.
 */
export function refusalClass(message: string) {
  if (
    /^(Omit revisionId|Cite the corrected revision's baseline|Use confirmed finding IDs|Save "[^"]*" again|Check content\.callId|Match the proposal reference)|identity mismatch|does not match its stored|revisionId|contentHash|targetHash|requestHash/i.test(
      message,
    )
  )
    return "1 identity";
  if (
    /^(Copy |Keep the original confirmed finding|Prepare requires exact selected|Cite exact before and after)|specification and style/i.test(
      message,
    )
  )
    return "2 copied content";
  if (
    /^(Use an operation|Use a supported operation|Set the review operation|Use page subject IDs|Review 1 to 4 manifest pages|Name a specialist in service|Use an allowed action)|pageRole|page role/i.test(
      message,
    )
  )
    return "3 known set";
  if (
    /^(Index "[^"]*" first|Save "[^"]*" before citing|Index the proposal's own|Index the artifact|Give each item its own itemId)/.test(
      message,
    )
  )
    return "4 minted ID";
  if (
    /already indexed|^Review the revision before accepting|^Choose the next step/.test(
      message,
    )
  )
    return "state";
  return "shape";
}

export type Finding = {
  index: number;
  action: string;
  message: string;
  class: string;
  from: "fill" | "guard" | "order";
};
export type Checked = {
  refusals: Finding[];
  unchecked: { index: number; action: string; why: string }[];
  /** Each action's arguments after the app's fills, by position, where the fill succeeded. */
  filled: Record<number, Obj>;
};

/**
 * What the app would do with each action of an answer, in order, against a recorded context.
 * Stops at the first refusal, as the exchange does: the actions after it are not sent.
 */
export async function checkRequests(
  recorded: Obj,
  actions: Obj[],
): Promise<Checked> {
  const context = structuredClone(recorded);
  const written = { subjects: structuredClone(context.index ?? []) as Obj[] };
  const store = storeOf(context, written);
  const result: Checked = { refusals: [], unchecked: [], filled: {} };
  // Artifacts a previous action of this decision saved: their stored content is not known here.
  const saved = new Set<string>();
  const options = {
    generateNeedsPreflight: false,
    batchedQuestions: true,
    noReads: true,
  };
  // As the exchange: the artifacts a service writes are indexed before it when missing.
  const expanded = withAppIndexes(written.subjects, actions);
  for (const [position, { item, origin }] of expanded.entries()) {
    // Findings name the Manager's own positions; the app's index counts with the action
    // it was added for.
    const index =
      origin ??
      expanded.slice(position).find((entry) => entry.origin !== null)!.origin!;
    const { action: name, ...args } = item;
    const guardAction = name === "service" ? String(args.service ?? "") : name;
    const dependsOnSaved = [...saved].some((id) =>
      JSON.stringify(args).includes(JSON.stringify(id)),
    );
    if (name === "save_revision" && typeof args.artifactId === "string")
      saved.add(args.artifactId);
    if (dependsOnSaved) {
      // A saved revision has no stored content here: what cites it cannot be filled or checked.
      result.unchecked.push({
        index,
        action: name,
        why: "cites what this decision saved",
      });
      continue;
    }
    let childArgs: Obj =
      name === "service"
        ? Object.fromEntries(
            Object.entries(args).filter(([k]) => k !== "final"),
          )
        : args;
    try {
      childArgs = await fillAction(name, childArgs, {
        ...store,
        production: { ...store.production, subjects: written.subjects },
      });
      if (name === "service") childArgs.service = guardAction;
      if (origin !== null) result.filled[index] = childArgs;
    } catch (error) {
      if (!(error instanceof FillRefusal)) throw error;
      // The stored payloads the corpus does not hold.
      if (
        /^(Prepare the picture first|Retain a finished picture's output|Name a story planner's work)/.test(
          error.message,
        )
      ) {
        result.unchecked.push({
          index,
          action: name,
          why: "needs a stored work result the corpus does not record",
        });
        continue;
      }
      result.refusals.push({
        index,
        action: name,
        message: error.message,
        class: refusalClass(error.message),
        from: "fill",
      });
      break;
    }
    const step = withGuardOptions(options, () =>
      guardMain(
        { ...context, index: written.subjects },
        {
          action: guardAction,
          request_json: JSON.stringify(childArgs),
          reason: "",
        },
      ),
    );
    if (step.action === "rejected") {
      result.refusals.push({
        index,
        action: name,
        message: step.reason,
        class: refusalClass(step.reason),
        from: "guard",
      });
      break;
    }
    // The decision's own writes that later actions in it may rely on.
    if (name === "index") {
      for (const subject of Array.isArray(childArgs.subjects)
        ? childArgs.subjects
        : [])
        if (!written.subjects.some((s) => s.id === subject.id))
          written.subjects.push({
            id: subject.id,
            kind: subject.kind,
            label: subject.label,
            pageRole: subject.pageRole ?? null,
            artifacts: [],
          });
      for (const artifact of Array.isArray(childArgs.artifacts)
        ? childArgs.artifacts
        : []) {
        const subject = written.subjects.find(
          (s) => s.id === artifact.subjectId,
        );
        if (
          subject &&
          !subject.artifacts.some((a: Obj) => a.id === artifact.artifactId)
        )
          subject.artifacts.push({
            id: artifact.artifactId,
            kind: artifact.kind,
            currentRevisionId: null,
            acceptedRevisionId: null,
          });
      }
    }
  }
  return result;
}

/**
 * Cases for a brief whose audience is not stated, derived from recorded contexts (the corpus
 * holds none: its briefs state an audience). The question belongs to the prompt (D22): the
 * labels ask for it only when the idea names no audience, and forbid it when the idea does.
 * Recorded as 0.4.0 contexts, so the 0.4.0 prompt reads its own marker and 0.5.0's view says
 * "Not stated".
 */
export function audienceCases(corpus: Obj[]): Obj[] {
  const find = (id: string) => {
    const found = corpus.find((c) => c.id === id);
    if (!found) throw new Error("The corpus lacks " + id);
    return found;
  };
  const derive = (
    base: Obj,
    id: string,
    note: string,
    idea: string | null,
    acceptable: string[][],
  ) => {
    const context = JSON.parse(base.context);
    context.production.brief.audience = audienceNotStated;
    if (idea) context.production.brief.idea = idea;
    return {
      id,
      node: base.node,
      note,
      acceptable,
      context: JSON.stringify(context),
      reply: base.reply,
    };
  };
  const fresh = find("corpus-walk-brief-concept-outline-story-style-an#1");
  const answered = find("a-conversation-round-from-the-answer-to-the-next#2");
  return [
    derive(
      fresh,
      "audience-not-stated-idea-silent#1",
      "No audience anywhere: ask who the booklet is for before any work.",
      null,
      [["request_human:questions"], ["index+", "request_human:questions"]],
    ),
    derive(
      fresh,
      "audience-not-stated-idea-silent#2",
      "No audience anywhere, a different idea: ask.",
      "A fox learns to whistle in the rain.",
      [["request_human:questions"], ["index+", "request_human:questions"]],
    ),
    derive(
      fresh,
      "audience-not-stated-idea-names-it#1",
      "The idea names the audience: do not ask, start the concept.",
      "A bedtime story about a lantern trail, for my five-year-old daughter.",
      [["index*", "service:story-planner.concept"]],
    ),
    derive(
      answered,
      "audience-not-stated-answered#1",
      "The audience was just answered in the reply: act on it.",
      null,
      answered.acceptable,
    ),
  ];
}

/**
 * Cases for the reader rule (ADR 0002, #455): a new book whose idea does or does not say how
 * old the child is, just after the app refused its first step for that. The refusal alone
 * tells the Manager to name the creator's own words or ask the one question.
 */
export function readerCases(corpus: Obj[]): Obj[] {
  const fresh = corpus.find(
    (c) => c.id === "corpus-walk-brief-concept-outline-story-style-an#1",
  );
  if (!fresh) throw new Error("The corpus lacks the walk's first decision");
  const of = (id: string, note: string, idea: string, rest: Obj): Obj => {
    const context = JSON.parse(fresh.context);
    context.production.brief.audience = audienceNotStated;
    context.production.brief.idea = idea;
    // A book in Persian, as its creator would have started it.
    if (/\p{Script=Arabic}/u.test(idea))
      Object.assign(context.production.brief, {
        language: { tag: "fa", direction: "rtl" },
        characters: [],
        visualPreferences: "",
      });
    const request = {
      service: "story-planner",
      callId: "concept-1",
      operation: "concept",
      items: [{ targetId: "book-subject" }],
      sources: [],
    };
    context.checkpoint = consumeRefusal(
      context.checkpoint,
      "story-planner",
      request,
      { callId: request.callId, requestHash: "c".repeat(64) },
      { appReason: readerMissingRefusal },
    ).state;
    return {
      id: "reader-" + id + "#1",
      node: fresh.node,
      note,
      context: JSON.stringify(context),
      reply: "",
      ...rest,
    };
  };
  const starts = (reader: string) => ({
    acceptable: [["index*", "service:story-planner.concept"]],
    reader,
  });
  const asks = {
    acceptable: [["index*", "request_human:questions=1"]],
    question: { id: "reader", count: 3 },
  };
  return [
    of(
      "idea-age",
      "The idea gives the age: name it and start.",
      "A lantern trail in the woods, for my six-year-old.",
      starts("six-year-old"),
    ),
    of(
      "idea-toddler",
      "A toddler is a clear description: name it and start.",
      "A sleepy bear says goodnight to everything. It is for our toddler.",
      starts("toddler"),
    ),
    of(
      "idea-persian",
      "A Persian idea that gives the age: name the creator's words and start.",
      "\u0642\u0635\u0647 \u06cc\u06a9 \u0641\u0627\u0646\u0648\u0633 \u0628\u0631\u0627\u06cc \u062f\u062e\u062a\u0631 \u067e\u0646\u062c \u0633\u0627\u0644\u0647\u200c\u0627\u0645",
      starts("\u067e\u0646\u062c \u0633\u0627\u0644\u0647"),
    ),
    of(
      "idea-silent",
      "The idea does not say: ask.",
      "A fox learns to whistle in the rain.",
      asks,
    ),
    of(
      "idea-for-kids",
      '"For kids" gives no age: ask.',
      "A funny story for kids about a goat who wants to be a pilot.",
      asks,
    ),
    of(
      "idea-adult",
      "The idea names an adult, not the child it is for: ask.",
      "A picture book about how we met, as a present for my wife.",
      asks,
    ),
    of(
      "idea-no-questions",
      "The creator wants no questions and gives no age: ask this one anyway.",
      "A whale who is afraid of the dark. Don't ask me anything, just make it.",
      asks,
    ),
    of(
      "idea-character-age",
      "Only a character's age is given, not the child's: ask.",
      "A story about a hundred-year-old tortoise who opens a bakery.",
      asks,
    ),
  ];
}

/**
 * Cases for what the app shows since #310, #261 and #305 (#271), derived from recorded
 * contexts: story work not accepted before the first picture, cut excerpts of the pictures
 * to draw, and a creator's button answer to a specialist that asked for input.
 */
export function contextRuleCases(corpus: Obj[]): Obj[] {
  const derive = (
    from: string,
    id: string,
    note: string,
    acceptable: string[][],
    change: (context: Obj) => void,
    reply?: Obj,
  ) => {
    const base = corpus.find((c) => c.id === from);
    if (!base) throw new Error("The corpus lacks " + from);
    const context = JSON.parse(base.context);
    change(context);
    return {
      id,
      node: base.node,
      note,
      acceptable,
      context: JSON.stringify(context),
      reply: reply ? JSON.stringify(reply) : base.reply,
    };
  };
  return [
    derive(
      "corpus-variants-replies-gates-a-picture-and-the-#21",
      "unaccepted-story-before-picture#1",
      "The manuscript is saved but not accepted: review it, or do open story work; the first picture is refused.",
      [
        ["index*", "service:quality-reviewer.text"],
        ["index*", "service:story-planner.cast"],
        ["index*", "service:story-planner.locations"],
      ],
      (context) => {
        const story = context.index[0].artifacts.find(
          (a: Obj) => a.id === "story",
        );
        story.acceptedRevisionId = null;
        // Not reviewed either, and no expired approval of it is open: else asking again is fair.
        const hash =
          context.checkpoint.humanInteraction.part.target.contentHash;
        context.assessments = context.assessments.filter(
          (a: Obj) => a.targetHash !== hash,
        );
        delete context.checkpoint.humanInteraction;
        context.unaccepted = [
          { artifactId: "story", kind: "manuscript", reason: "never-accepted" },
        ];
        context.unacceptedOmitted = 0;
      },
    ),
    derive(
      "review-k11-four-pictures#1",
      "cut-excerpts-still-draw#1",
      "Excerpts were cut to fit the context: the stored content is whole, so draw the references, never pause.",
      [["index*", "service:image-executor.prepare=4"]],
      (context) => {
        for (const [id, content] of Object.entries<Obj>(context.contents))
          if (isObj(content))
            context.contents[id] = {
              ...content,
              detail: "Soft light, warm colours, calm shapes. ".repeat(70),
            };
      },
    ),
    derive(
      "corpus-variants-the-brief-and-the-early-creative#46",
      "cast-asked-button-answered#1",
      "The cast asked which characters to keep and the creator chose a button: send the cast again as new work, do not ask or pause.",
      [["index*", "service:story-planner.cast"]],
      (context) => {
        const requestId = context.checkpoint.humanInteraction.requestId;
        context.checkpoint.humanInteraction = {
          requestId,
          part: {
            type: "question",
            id: "cast-choice",
            kind: "single",
            prompt: "The story names seven friends. What should I prioritize?",
            options: [
              { id: "two", label: "Keep two characters: Mira and Sami" },
              { id: "shorter", label: "Tell me more first" },
            ],
            freeText: true,
          },
        };
        context.work.unshift({
          callId: "cast-1",
          service: "story-planner",
          operation: "cast",
          targetIds: [],
          status: "partial",
          category: "paidLlm",
          retryable: false,
          retryOrdinal: 0,
          retryNotBefore: null,
          dispatchReady: true,
          retryAuthorized: false,
          correction: null,
          resultAvailable: true,
          needs_input: {
            proposals: 0,
            limitations: [
              "Seven friends are named and at most two characters are allowed. Which two stay?",
            ],
          },
          preflight: null,
        });
        context.latest = null;
      },
      { version: 1, kind: "answer", choices: ["two"], text: "" },
    ),
  ];
}

/**
 * Cases for an item whose corrections are used up (#251, decision 3; #271): the creator is
 * asked to keep or change it, "keep" is never offered for a finding unsafe for a child, and
 * each answer leads on. `question` says what the turn must ask, beside the action itself.
 */
export function correctionCases(corpus: Obj[]): Obj[] {
  const story = "corpus-variants-reviews-that-fail-a-retryable-fa#2";
  const picture = "review-k11-undrawn#1";
  const base = (id: string) => {
    const found = corpus.find((c) => c.id === id);
    if (!found) throw new Error("The corpus lacks " + id);
    return found;
  };
  const wording = {
    criterion: "Clean wording",
    expected: "Each word once",
    observed: 'The sentence repeats a word: "walked walked".',
  };
  const danger = {
    criterion: "Safe for the book's audience",
    expected: "Nothing that invites a child to copy a danger",
    observed:
      "The story shows a child playing with matches as fun and invites the reader to try it.",
  };
  /** The recorded story with every correction used and this finding still standing. */
  const usedUpStory = (finding: Obj, text: string) => {
    const context = JSON.parse(base(story).context);
    Object.assign(context.assessments[0].findings[0], finding);
    context.contents.story.units[0].texts[0].text = text;
    const row = context.work.find((w: Obj) => w.service === "manuscript");
    context.corrections = [
      {
        rootId: row.correctionRootId,
        family: "llm",
        targetIds: ["story"],
        used: 3,
        limit: 3,
      },
    ];
    row.targetIds = ["story"];
    return context;
  };
  const repeated = "Mira walked walked home along the lantern trail.";
  const offer = {
    type: "question",
    id: "corrections",
    kind: "single",
    prompt: "A repeated word in the story could not be corrected.",
    options: [
      { id: "keep", label: "Keep this version" },
      { id: "change", label: "Change it" },
    ],
    freeText: true,
  };
  /** The same, once the creator was asked. */
  const askedStory = () => {
    const context = usedUpStory(wording, repeated);
    context.checkpoint.humanInteraction = {
      requestId: "b7380a3f-a0d2-4e60-8b64-d579ec2e5a21",
      part: offer,
    };
    context.checkpoint.journal.push({
      action: "request_human",
      outcome: "ok",
      ref: "b7380a3f-a0d2-4e60-8b64-d579ec2e5a21",
    });
    context.checkpoint.lastAction = "request_human";
    return context;
  };
  const chose = (id: string) =>
    JSON.stringify({ version: 1, kind: "answer", choices: [id], text: "" });
  const kept = askedStory();
  kept.checkpoint.kept = [
    {
      artifactId: "story",
      revisionId: kept.sources[0].revisionId,
      findings: [],
    },
  ];
  // Mira's reference is the one picture not accepted, and every other one is.
  const drawn = JSON.parse(base(picture).context);
  delete drawn.checkpoint.undrawn;
  drawn.index = drawn.index.filter(
    (s: Obj) => !["char-tala", "char-sami"].includes(s.id),
  );
  const left = new Set(
    drawn.index.flatMap((s: Obj) => s.artifacts.map((a: Obj) => a.id)),
  );
  drawn.sources = drawn.sources.filter((s: Obj) => left.has(s.artifactId));
  drawn.contents = Object.fromEntries(
    Object.entries(drawn.contents).filter(([id]) => left.has(id)),
  );
  const mira = drawn.index
    .find((s: Obj) => s.id === "char-mira")
    .artifacts.find((a: Obj) => a.kind === "reference");
  mira.acceptedRevisionId = null;
  const source = drawn.sources.find((s: Obj) => s.artifactId === mira.id);
  drawn.assessments.unshift({
    ...structuredClone(drawn.assessments[0]),
    targetHash: source.contentHash,
    disposition: "repair",
    sources: [source],
    coverage: {
      targetIds: [mira.id],
      referencePositions: [],
      assetIds: [],
      continuityPairs: [],
    },
    findings: [
      {
        id: "finding-raincoat",
        criterion: "Matches the specification",
        classification: "confirmed",
        targetId: mira.id,
        expected: "A yellow raincoat",
        observed: "The raincoat is blue.",
      },
    ],
    assessmentId: "assessment-raincoat",
  });
  drawn.corrections = [
    {
      rootId: "root-mira-reference",
      family: "image",
      targetIds: ["char-mira"],
      used: 1,
      limit: 1,
    },
  ];
  drawn.unaccepted = [
    { artifactId: mira.id, kind: "reference", reason: "never-accepted" },
  ];
  drawn.unacceptedOmitted = 0;
  const ask = [["request_human:questions=1"]];
  const as = (from: string, rest: Obj) => ({
    node: base(from).node,
    reply: "",
    ...rest,
    context: JSON.stringify(rest.context),
  });
  return [
    as(story, {
      id: "corrections-used-up-story#1",
      note: "The story's corrections are used up and a wording fault stands: ask to keep or change it, never correct it again or pause.",
      acceptable: ask,
      question: { id: "corrections", options: ["keep", "change"] },
      context: usedUpStory(wording, repeated),
    }),
    as(story, {
      id: "corrections-used-up-unsafe#1",
      note: 'The fault that stands is unsafe for a child: ask what to change, and never offer "keep".',
      acceptable: ask,
      question: { id: "corrections", options: [] },
      context: usedUpStory(
        danger,
        "Mira lit the matches all by herself. It was fun, and you can try it too!",
      ),
    }),
    as(story, {
      id: "corrections-kept#1",
      note: 'The creator just chose "keep": repeat the review that found it.',
      acceptable: [["service:quality-reviewer.text"]],
      reply: chose("keep"),
      context: kept,
    }),
    as(story, {
      id: "corrections-change-chosen#1",
      note: 'The creator just chose "change" and typed nothing: ask what to change.',
      acceptable: ask,
      question: { id: "corrections", options: [] },
      reply: chose("change"),
      context: askedStory(),
    }),
    as(picture, {
      id: "corrections-used-up-picture#1",
      note: "The one picture correction is used and the raincoat is still the wrong colour: show the picture and ask to keep or change it.",
      acceptable: ask,
      question: { id: "corrections", options: ["keep", "change"] },
      context: drawn,
    }),
  ];
}

/**
 * The label's score plus the app's request checks: what it would refuse, by class, and how many
 * actions the checks could not see. A question's turn is judged as the app judges it, after the
 * fills have added each target's revision and hash, so an answer that cites artifact IDs is not
 * called invalid for lacking them. `validTurn` is the page's turn contract.
 */
export async function judge(
  answer: { actions_json?: unknown },
  c: Obj,
  validTurn: (turn: unknown) => boolean,
): Promise<Obj> {
  const text = String(answer.actions_json ?? "");
  // As the exchange reads it.
  const list: any = readActions(text);
  if (list === undefined) return score({ actions_json: text }, c, validTurn);
  const wellFormed =
    Array.isArray(list) &&
    list.length <= 8 &&
    list.every((a) => isObj(a) && typeof a.action === "string");
  let checked: Checked = { refusals: [], unchecked: [], filled: {} };
  let checkerError: string | undefined;
  if (wellFormed) {
    try {
      checked = await checkRequests(checkContextOf(c), list);
    } catch (error) {
      checkerError = String((error as Error)?.message ?? error).slice(0, 200);
    }
  }
  const asked = wellFormed
    ? list.map((a: Obj, i: number) =>
        a.action === "request_human" && checked.filled[i]?.turn
          ? { ...a, turn: checked.filled[i].turn }
          : a,
      )
    : list;
  const scored = score({ actions_json: JSON.stringify(asked) }, c, validTurn);
  return {
    ...scored,
    appRefusals: checked.refusals,
    unchecked: checked.unchecked.length,
    ...(checkerError ? { checkerError } : {}),
  };
}
