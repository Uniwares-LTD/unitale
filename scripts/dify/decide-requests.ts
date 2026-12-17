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
import {
  FillRefusal,
  fillAction,
  type FillStore,
} from "../../src/lib/server/booklets/fills-v2";
import {
  guardMain,
  withGuardOptions,
} from "../../src/lib/server/booklets/guard-v2";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";
import {
  contextLimits,
  excerptOf,
} from "../../src/lib/server/booklets/exchange-v2";
import {
  audienceNotStated,
  audienceNeutral,
} from "../../src/project/booklets/application-contract";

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
    sourcesOmitted: [],
    workOmitted: 0,
    assessmentsOmitted: 0,
    correctionsOmitted: 0,
  });
  const brief = context.production?.brief;
  if (isObj(brief) && brief.audience === audienceNotStated)
    brief.audience = audienceNeutral;
  return managerView(context);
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
  const latest = isObj(context.latest) ? context.latest : null;
  return {
    production: {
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
    findings: async (ids) =>
      (context.assessments ?? [])
        .flatMap((a: Obj) => a.findings ?? [])
        .filter(
          (f: Obj) => ids.includes(f.id) && f.classification === "confirmed",
        ),
  };
}

/** The classes of the audit (model-values.md) a refusal message belongs to; a heuristic on its words. */
export function refusalClass(message: string) {
  if (
    /revisionId|contentHash|callId|itemId|assetId|identity|position|hash|Index "|Save "|is not in the index|no saved revision/i.test(
      message,
    )
  )
    return "1 identity";
  if (
    /specification|style|baseline|before|after|quote|copy|content/i.test(
      message,
    )
  )
    return "2 copied content";
  if (
    /operation|pageRole|page role|kind|one of|choices|role|speaker|service/i.test(
      message,
    )
  )
    return "3 known set";
  if (/subject|artifact|already|index/i.test(message)) return "state";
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
  const result: Checked = { refusals: [], unchecked: [] };
  // Artifacts a previous action of this decision saved: their stored content is not known here.
  const saved = new Set<string>();
  const options = {
    generateNeedsPreflight: false,
    batchedQuestions: true,
    noReads: true,
  };
  for (const [index, item] of actions.entries()) {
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
