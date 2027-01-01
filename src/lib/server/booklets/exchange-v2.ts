import "server-only";
import { z, ZodError } from "zod";
import type { ClientSession, Db } from "mongodb";
import { AppError } from "../../auth-policy";
import type { AiJob } from "../ai/jobs";
import type { RegisteredTool, ToolContext } from "../mcp/tools";
import { refusalReason } from "../mcp/refusal";
import { canonical, fingerprint } from "../foundation/canonical";
import { bookletContext, bookletConflict } from "./context";
import {
  bookletRepositoryV2,
  correctionRootOf,
  finishedWork,
} from "./repository-v2";
import { originId } from "./call-origins";
import { aiModesId } from "./ai-modes";
import { signalBooklet } from "./signals";
import {
  readerAnswered,
  readerNamed,
  readerNeeded,
  takeReader,
} from "./reader-v2";
import {
  exchangeCallDb,
  exchangeProduction,
  exchangeTransaction,
  readAhead,
  readImmutable,
  readImmutables,
  readOriginals,
} from "./session-db";
import {
  FillRefusal,
  chosenLabels,
  creatorKeeps,
  reviewFacts,
  fillAction,
  withAppIndexes,
  type FillStore,
} from "./fills-v2";
import { readBookletDocumentV2 } from "./read-v2";
import { bookletMedia, lostPicture, pictureRefusals } from "./media";
import { bookletReferencesV2Schema } from "./work-v2";
import { reconcileBookletWorkV2 } from "./reconcile-v2";
import { readManagerModel, type ManagerModel } from "./manager-model";
import { correctionsQuestion } from "../../../project/booklets/turn-contract";
import {
  pauseCauseOf,
  usageReasons,
} from "../../../project/booklets/page-progress";
import { refreshBookletUsageV2, usageRefreshed } from "./usage-v2";
import { dbMeter } from "../mongo";
import { id } from "./documents";
import {
  askedForInputAbout,
  leftOutOfWhole,
  namedBeyondRevision,
  newSubjects,
  onlyAskedForInput,
  type AssessmentV2,
  type RevisionV2,
  type WorkV2,
} from "./documents-v2";
import {
  GuardInvalid,
  carriedDecision,
  consumeRefusal,
  consumeSuccess,
  fitCheckpoint,
  guardMain as guardMainR29,
  guardPaused,
  guardRefused,
  noProgress,
  guardServices,
  plainlyAnswered,
  withGuardOptions,
  type GuardStep,
} from "./guard-v2";
import type { Scope } from "./mcp-tools-v2";
import { managerView } from "./manager-view-v2";
import { stoppedRetry } from "./step-retries";

/** Revision 29's checks with the exchange's changes: D5, Generate needs no preflight; and up to
 * four questions in one turn (owner decision, 2026-12-13). */
const guardMain = (...args: Parameters<typeof guardMainR29>) =>
  withGuardOptions(
    { generateNeedsPreflight: false, batchedQuestions: true, noReads: true },
    () => guardMainR29(...args),
  );

/* eslint-disable @typescript-eslint/no-explicit-any -- The checkpoint and facts are untyped JSON, as the Manager reads them. */
type Obj = Record<string, any>;
export type BookletEffectsV2 = Record<
  string,
  (request: unknown, s: Scope) => Promise<unknown>
>;

const count = z.number().int().nonnegative().safe();
/** Exchange actions (S4): app actions, then at most one Dify-side step, last. */
export const exchangeActions = [
  "save_revision",
  "index",
  "request_human",
  "record_acceptance",
  "complete",
  "service",
  "reconcile_work",
  "wait",
  "pause",
] as const;
const difySteps: readonly string[] = [
  "service",
  "request_human",
  "wait",
  "pause",
];
const factActions: readonly string[] = [
  "service",
  "wait",
  "record_acceptance",
  "complete",
];
// The app retains and saves every picture itself (K11): retain_original is no Manager action.
const earlyActions: readonly string[] = ["reconcile_work"];
const textKinds: readonly string[] = [
  "concept",
  "outline",
  "description",
  "roster",
  "manuscript",
];
/**
 * K11: names a Manager may still send that the app no longer performs. Each is refused on
 * its own with what to do instead; the other actions of the decision still run.
 */
export const legacyActions = {
  retain_original:
    "The app retains every picture itself: send the same prepare again for a lost picture.",
} as const;
const action = z
  .object({
    action: z.enum([
      ...exchangeActions,
      ...(Object.keys(legacyActions) as (keyof typeof legacyActions)[]),
    ]),
  })
  .catchall(z.json());
const exchangeRequest = z.strictObject({
  decision: z
    .strictObject({
      actions: z.array(action).min(1).max(8),
      reason: z.string().max(4000).default(""),
    })
    .optional(),
  childResult: z.strictObject({ callId: id }).optional(),
  // The answer itself is read from the app's record; a sent response is ignored.
  humanResponse: z
    .strictObject({ requestId: id, response: z.json().optional() })
    .optional(),
  expectedVersion: count.optional(),
  fence: count.optional(),
  /** The picture lanes the Manager package has; one without them draws one by one (K12). */
  lanes: z.number().int().min(1).max(5).optional(),
  /** The exchange after an `again` reply, which goes on with queued pictures (K12). */
  again: z.literal(true).optional(),
  /** A lane's read of its own request and originals, after a `lanes-<n>` reply (K12). */
  lane: z.number().int().min(1).max(5).optional(),
});
/** A decision the graph sent as its own parameter, unreadable: refused, not paused. */
export type ExchangeRequest = z.infer<typeof exchangeRequest> & {
  unreadable?: string;
  /** The open question a Run's first exchange takes an answer to; not part of the request's hash. */
  inferredAnswer?: string;
  /** The result a Run's first exchange took up from the Run before; not part of the request's hash. */
  takenUp?: boolean;
};
const decisionActions = exchangeRequest.shape.decision.unwrap().shape.actions;

const outcome = z.strictObject({
  action: z.string(),
  status: z.enum(["ok", "refused", "skipped"]),
  result: z.json().optional(),
});
/** Top-level keys are Dify variables; none is named text, files or json. */
export const exchangeReply = z.strictObject({
  next: z.string(),
  model: z.enum(["fast", "strong"]),
  version: count.nullable(),
  fence: count.nullable(),
  outcomes: z.array(outcome),
  refusal: z
    .strictObject({ action: z.string(), reason: z.string() })
    .nullable(),
  context: z.string(),
  request: z.string(),
  form: z.string(),
  waitForm: z.string(),
  reason: z.string(),
  code: z.string(),
  /** The next exchange's request, authored here: the graph stores it and sends it back. */
  carry: z.string(),
  /** The Run's outcome when the loop ends (pause or finish), as revision 29 wrote it. */
  result: z.string(),
  /** What the creator is shown for that outcome (`creatorView`), formatted here (item 7). */
  view: z.string(),
});
export type ExchangeReply = z.infer<typeof exchangeReply>;
type Stored = Omit<
  ExchangeReply,
  "context" | "model" | "carry" | "result" | "view"
>;

/** How the exchange waits for a dispatched call's result (see the plan's "result wait"). */
export const exchangeResultWait = {
  ms: 7000,
  pollMs: 200,
  readbackAfterMs: 300,
  secondReadbackAfterMs: 3500,
  readbackTimeoutMs: 20000,
  /** How long an exchange after a question waits for the page to record the answer. */
  answerMs: 3000,
  readback: reconcileBookletWorkV2 as (
    ...args: Parameters<typeof reconcileBookletWorkV2>
  ) => Promise<unknown>,
};

/** Bytes of `value` as it travels: JSON inside the reply's `context` string. */
function escapedBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
}

/** Bounds on the document facts a decision's context carries, in bytes of JSON. */
export const documentBytes = { contents: 48 * 1024, latest: 32 * 1024 };

/** C1: what the Manager's decision context holds, in bytes of JSON before escaping. */
export const contextLimits = {
  total: 24 * 1024,
  excerpt: 1024,
  cutExcerpt: 256,
};

/** The first `max` bytes of `text`, cut on a UTF-8 character boundary. */
export function excerptOf(text: string, max: number) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let end = max;
  // A continuation byte (10xxxxxx) at the cut means the character began before it.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Inside a turn, "decide" means a decision follows; the reply names the node (commitment 6). */
const decides = "decide";
function managerModel(
  setting: ManagerModel,
  refused: boolean,
): { next: "decide" | "decide-strong"; model: ManagerModel } {
  // A refused decision goes to the strong model once.
  const model = refused ? "strong" : setting;
  return { next: model === "fast" ? "decide" : "decide-strong", model };
}

/** K11 review F2: the chain's legs in one call, carried across its levels. */
export type ChainLegs = {
  longest: number;
  lastStart: number | null;
  stop: boolean;
  /** K12: the lanes' pictures this call stored, or why one could not be kept. */
  stored?: Map<string, string | null>;
};
/**
 * The chain's time budget for one level of a call: `leg` records a chain start, `over`
 * says whether the next start would end past `exchangeBudget.ms`, judged by the longest
 * leg so far. `legs` is shared by the call's levels, so a level begins with what the
 * levels before it measured (K11 review F2).
 */
export function chainClock(
  began: number,
  legs: ChainLegs,
  now: () => number = () => performance.now(),
) {
  return {
    leg() {
      const at = now();
      if (legs.lastStart !== null)
        legs.longest = Math.max(legs.longest, at - legs.lastStart);
      legs.lastStart = at;
    },
    over: () => now() - began + legs.longest >= exchangeBudget.ms,
  };
}

class ActionRefused extends Error {
  constructor(
    readonly index: number,
    readonly reason: string,
    readonly action: string,
  ) {
    super(reason);
  }
}
/** The chain index of a step that follows a specialist's result, not a Manager action. */
const chained = -1;
/** K11: refusal indexes of queued pictures count down from here, one per picture started. */
const queuedIndex = -100;
/** Bound on the steps one exchange runs along a chain (review, picture). */
const chainSteps = 12;
/**
 * How long one exchange goes on along a chain before it replies with what is done (#64 R1).
 * The MCP timeout (10 s on staging) answers Dify without stopping the work, so the chain
 * starts a step only when it should end by `ms`, judged by the longest leg between two
 * chain starts so far (a Fake leg runs nested inside the one before it); the Manager's next
 * turn carries on. A picture's Generate is never skipped: its Prepare is already consumed.
 */
export const exchangeBudget = { ms: 7000 };
/**
 * K11: pictures one prepare decision draws, one after another: each is its own Prepare,
 * Generate, save and review, and the next starts once the one before is accepted. The
 * queue keeps one shared copy of the prepare's other arguments and each waiting item,
 * at most `bytes` in all, inside the 64 KiB checkpoint.
 */
export const pictureQueue = { items: 4, bytes: 16 * 1024 };
/**
 * K12: picture steps drawn or checked side by side, each in its own lane of the Manager
 * (`child-<service>-<lane>`). `extraNodes` is what one Run may spend on lanes beyond an
 * ordinary loop turn, so the loop stays under Dify's 500 node executions: a round of n
 * lanes runs 4 + 4n nodes, a turn 7. A round starts only while a full one still fits
 * (four full rounds a Run); past it, pictures go one by one.
 */
export const pictureLanes = { count: 5, extraNodes: 68 };
const laneExtra = (lanes: number) => 4 * lanes - 3;
/** Pictures one decision may send: a full round for a Manager with lanes (K12). */
const queueItems = (lanes: number | undefined) =>
  lanes ? pictureLanes.count : pictureQueue.items;
/** A step running in a lane: `open` until the exchange after its round takes the results. */
type Lane = {
  lane: number;
  open: boolean;
  pending: Obj;
  /** Its picture was not stored at the first try; it is tried once more. */
  tried?: true;
  /** Its picture could not be stored in this Run; the next Run tries again. */
  kept?: true;
};
const lanesOf = (state: unknown): Lane[] =>
  isObj(state) && isObj(state.lanes) && Array.isArray(state.lanes.items)
    ? (state.lanes.items as Lane[])
    : [];
/** The step a call answers: the Manager's one pending step, or a lane's (K12). */
function openStep(checkpoint: unknown, callId: string): Obj | null {
  if (!isObj(checkpoint)) return null;
  if (isObj(checkpoint.pending) && checkpoint.pending.callId === callId)
    return checkpoint.pending;
  return (
    lanesOf(checkpoint).find((item) => item.pending.callId === callId)
      ?.pending ?? null
  );
}
/** D15: pictures discarded per booklet, after which it uses one check. */
export const discardCap = 2;
/**
 * K9: texts or specifications one review call takes, and the bytes of their contents and
 * shared sources it allows, under the child request's 256 KiB capacity (work-v2.ts).
 */
export const reviewBatch = { items: 4, bytes: 224 * 1024 };
/** The item of a two-check review that checks the picture's request, or null (D5). */
function requestCheck(row: WorkV2): string | null {
  const request = row.requestPayload as Obj | undefined;
  if (
    row.operation !== "image" ||
    request?.constraints?.checks !== 2 ||
    !Array.isArray(request.items)
  )
    return null;
  const item = (request.items as Obj[]).find(
    (entry) => isObj(entry.input) && isObj(entry.input.prepared),
  );
  return typeof item?.itemId === "string" ? item.itemId : null;
}
/** A review request that asks for the checks only the app sets (D5, D15); `checks: 1` is
 * today's path. Revision 29's image reviews carry `prepared` too, so that alone is not a
 * request check. */
export function asksTwoChecks(request: unknown): boolean {
  return (
    isObj(request) &&
    request.service === "quality-reviewer" &&
    isObj(request.constraints) &&
    "checks" in request.constraints &&
    request.constraints.checks !== 1
  );
}
/** The refusal of a review that asks for the app's request check (D15), from either tool. */
export const twoChecksRefusal =
  "Send the review without constraints.checks: only the app asks for a picture's request check.";
class ProductionMoved extends Error {}
/** A dispatch whose reply would be over the limit: the exchange rolls back, so nothing is dispatched. */
class ReplyTooLarge extends Error {}

/** What an ask reply carries to the next exchange: the question it asked, and the fence. */
function askCarry(checkpoint: Obj, fence: number | null | undefined) {
  return JSON.stringify({
    humanResponse: {
      requestId: String(
        checkpoint.humanInteraction?.requestId ??
          checkpoint.lastResult?.document?.id ??
          "",
      ),
    },
    fence: fence ?? undefined,
  });
}
/** An image block's bytes in the result: base64, plus its framing. */
const pictureBytes = (bytes: number) => 4 * Math.ceil(bytes / 3) + 64;
/** Why a reply with these images does not fit the call's limits, or null when it does. */
function overLimit(
  reply: ExchangeReply,
  pictures: number,
  context: ToolContext,
  extraText = 0,
): string | null {
  const limit = context.limits?.toolResultBytes;
  if (!limit) return null;
  const text = Buffer.byteLength(JSON.stringify(reply)) + extraText;
  // The response carries the structured content twice, plus about 1 KiB of protocol.
  const response = context.limits?.responseBytes ?? Infinity;
  if (text + pictures <= limit && 2 * text + pictures + 1024 <= response)
    return null;
  return (
    "This booklet step's reply (" +
    (text + pictures) +
    " bytes) exceeds the MCP tool result or response limit (" +
    limit +
    " and " +
    response +
    " bytes). Raise the limits in Administration, then continue the booklet."
  );
}

const empty = {
  context: "",
  request: "",
  form: "",
  waitForm: "",
  reason: "",
  code: "",
  carry: "",
  result: "",
  view: "",
};
/** Revision 29's `pause` node outcome. */
const pauseResult = (reason: string, code: string, cause?: unknown) =>
  JSON.stringify({
    status: "partial",
    reason,
    code: code || "paused",
    message: reason.slice(0, 600),
    // The cause the Manager named, as data, for the book page's message (#271).
    ...(pauseCauseOf(cause) ? { cause } : {}),
  });
function pauseReply(
  reason: string,
  code: string,
  version: number | null,
  fence: number | null,
): ExchangeReply {
  return {
    next: "pause",
    model: "strong",
    version,
    fence,
    outcomes: [],
    refusal: null,
    ...empty,
    reason,
    code,
    result: pauseResult(reason, code),
    view: creatorView(pauseResult(reason, code)),
  };
}

/** The creator's fixed text for an outcome whose details stay private (revision 29's finish). */
const fixedOutcomeText: Record<string, string> = {
  step_budget:
    "Paused to stay within this run's step limit; everything so far is saved. Continue the booklet to carry on.",
  usage_gate:
    "The booklet cannot run more work right now: its usage, limits, AI mode or a cancellation do not allow it. Check its status before continuing.",
  child_failed:
    "A specialist step failed before returning a result. Continue the booklet: it will check that step, then retry or report it.",
  uncertain:
    "A step did not confirm, so the booklet stopped safely. Continue the booklet to check its current state and carry on.",
};
/** A usage reason the book page has a message for, or undefined. */
const usageReasonName = (reason: unknown) =>
  usageReasons.find((known) => known === reason);
const wordedCodes = ["paused", "loop_guard", "app_refused", "usage_gate"];

/**
 * The Run's creator-facing outcome, as the Manager graph's `finish` node built it (#64,
 * item 7): the graph now outputs it as sent. `done` is false when the loop ran out of steps.
 */
export function creatorView(bookletResult: string, done = true): string {
  let value = JSON.parse(bookletResult) as Record<string, unknown>;
  if (!isObj(value)) throw new TypeError("Expected a booklet outcome object");
  if (!done)
    value = {
      status: "partial",
      reason: "action_bound_reached",
      code: "step_budget",
    };
  const status = value.status;
  const outcome =
    done && status === "complete"
      ? "success"
      : status === "invalid_input" || status === "failed"
        ? "failed"
        : "partial";
  let text = {
    success: "Booklet completed.",
    failed: "Booklet could not be completed.",
    partial:
      "Booklet execution is incomplete. Check its current status before continuing.",
  }[outcome];
  let code = value.code;
  if (
    outcome === "partial" &&
    value.reason === "activation_or_usage_or_cancellation_gate"
  )
    code = "usage_gate";
  const message = typeof value.message === "string" ? value.message.trim() : "";
  if (outcome === "partial" && wordedCodes.includes(String(code)) && message)
    // Only a reason a workflow node wrote for the creator is shown; other details stay private.
    // The usage reason a guard pause names is for the page's own message, not the creator.
    text =
      "Booklet paused: " +
      usageReasons
        .reduce(
          (shown, reason) => shown.replace(" (" + reason + ")", ""),
          message,
        )
        .slice(0, 600);
  else if (
    outcome === "partial" &&
    typeof code === "string" &&
    code in fixedOutcomeText
  )
    text = fixedOutcomeText[code];
  return JSON.stringify({
    version: 1,
    outcome,
    text,
    cards: [],
    images: [],
    checkpoint: null,
    failure: outcome === "failed" ? "booklet_" + String(status) : null,
  });
}
const isRefusal = (error: unknown) =>
  error instanceof ZodError ||
  (error instanceof AppError &&
    error.status >= 400 &&
    error.status < 500 &&
    !["FORBIDDEN", "RUN_ACCESS_DENIED"].includes(error.code));

export function bookletExchangeToolV2(deps: {
  getDb: () => Db;
  effects: BookletEffectsV2;
  readScope: (
    db: Db,
    authorized: AiJob,
    secret: string,
    context: ToolContext,
    session: ClientSession,
  ) => Promise<Scope>;
  input: z.ZodObject;
  workFact: (row: WorkV2 & { resultAvailable: boolean }) => Obj;
}): RegisteredTool {
  const { effects } = deps;
  const images = new WeakMap<
    object,
    { data: Uint8Array; mimeType: string }[]
  >();
  return {
    name: "booklet_exchange_v2",
    description:
      "Run one Manager turn: check and apply the decision's ordered actions in one transaction, take a specialist's result or a creator's answer, and reply with what the workflow does next and the context for the next decision.",
    permission: "extension:booklets:write",
    write: true,
    signalsAtCommit: true,
    runContext: true,
    stopFlag: true,
    input: deps.input,
    output: exchangeReply,
    images: (result) => images.get(result) ?? [],
    async run(raw, context) {
      let reply: ExchangeReply;
      let attached: { data: Uint8Array; mimeType: string }[] = [];
      try {
        ({ reply, images: attached } = await exchange(raw, context));
      } catch (error) {
        // Dify does not see MCP errors: an unexpected failure rolls back and pauses.
        // Only the error class and code: messages can hold stored values.
        if (!(error instanceof ReplyTooLarge))
          console.error("booklet exchange failed", {
            name: error instanceof Error ? error.name : typeof error,
            code: (error as { code?: unknown } | null)?.code ?? null,
          });
        const reason =
          error instanceof AppError || error instanceof ZodError
            ? refusalReason(error, raw)
            : "";
        // The rollback left the fence where it was; the reply carries it (commitment 1).
        const target = context.ownedRun?.run?.target;
        const current = target
          ? await deps
              .getDb()
              .collection("bookletProductions")
              .findOne(
                { _id: target.id as never, ownerId: context.ownedRun!.uid },
                { projection: { version: 1, fenceCounter: 1 } },
              )
              .catch(() => null)
          : null;
        reply = pauseReply(
          error instanceof ReplyTooLarge
            ? error.message
            : "The app could not complete this booklet step" +
                (reason ? ": " + reason : ".") +
                " Continue the booklet to try again.",
          error instanceof ReplyTooLarge ? "reply_too_large" : "app_error",
          typeof current?.version === "number" ? current.version : null,
          typeof current?.fenceCounter === "number"
            ? current.fenceCounter
            : null,
        );
      }
      // D21 (#64 R3): after the reply, read the usage totals again from the records and
      // keep them on the production for the next exchange; off this call's meter.
      const owned = context.ownedRun;
      if (owned?.run?.target?.adapter === "booklet")
        dbMeter.exit(() =>
          refreshBookletUsageV2(deps.getDb(), owned.uid, owned.run!.target!.id),
        );
      const sized = fit(reply, attached, context);
      if (sized !== reply) attached = [];
      images.set(sized, attached);
      return sized;
    },
  };

  /** Keep the reply and its images inside the tool result limit, or pause saying why. */
  function fit(
    reply: ExchangeReply,
    attached: { data: Uint8Array }[],
    context: ToolContext,
  ): ExchangeReply {
    const over = overLimit(
      reply,
      attached.reduce(
        (sum, image) => sum + pictureBytes(image.data.byteLength),
        0,
      ),
      context,
    );
    return over
      ? pauseReply(over, "reply_too_large", reply.version, reply.fence)
      : reply;
  }

  /** `prior`: the outcomes of the chain's earlier steps, which this step's reply lists first. */
  async function exchange(
    raw: Record<string, unknown>,
    context: ToolContext,
    depth = 0,
    prior: Stored["outcomes"] = [],
    began = performance.now(),
    // K11 review F2: the chain's legs are measured across the levels of one call.
    legs: ChainLegs = { longest: 0, lastStart: null, stop: false },
  ): Promise<{
    reply: ExchangeReply;
    images: { data: Uint8Array; mimeType: string }[];
  }> {
    const value = deps.input.parse(raw) as {
      runContext: string;
      request: string;
      decision?: string;
      reason?: string;
      executionReady?: string;
    };
    const authorized = context.ownedRun;
    if (!authorized?.run?.target)
      throw bookletConflict(
        "Pause: the exchange needs the Run the handler authorized.",
      );
    const secret = value.runContext;
    if (
      value.request.includes(secret) ||
      value.decision?.includes(secret) ||
      value.reason?.includes(secret)
    )
      return {
        reply: pauseReply(
          "Private Run context cannot enter the request payload.",
          "invalid_request",
          null,
          null,
        ),
        images: [],
      };
    const parsed = exchangeRequest.safeParse(safeJson(value.request));
    if (!parsed.success)
      return {
        reply: pauseReply(
          "The booklet manager sent an exchange the app cannot read (" +
            refusalReason(parsed.error, raw) +
            "). Continue the booklet to try again.",
          "invalid_request",
          null,
          null,
        ),
        images: [],
      };
    const request: ExchangeRequest = parsed.data;
    if (value.decision) {
      // Package 0.4.0 sends the decide node's actions_json beside the app-authored carry.
      if (request.decision)
        return {
          reply: pauseReply(
            "The booklet manager sent two decisions in one exchange. Continue the booklet to try again.",
            "invalid_request",
            null,
            null,
          ),
          images: [],
        };
      const actions = decisionActions.safeParse(readActions(value.decision));
      if (actions.success)
        request.decision = {
          actions: actions.data,
          reason: value.reason ?? "",
        };
      else
        request.unreadable =
          'Send actions_json as a JSON list of 1 to 8 actions, each with an "action" name: it is not one (' +
          refusalReason(actions.error, raw) +
          ").";
    }
    // Marked, so work for this call outside its transaction skips the wallet (D23).
    const db = exchangeCallDb(deps.getDb());
    // Read beside the rest; only the reply needs it.
    const setting = readManagerModel(db);
    setting.catch(() => undefined);
    const actor = { uid: authorized.uid, authTime: authorized.authTime };
    const productionId = authorized.run.target.id;
    const outside = (production: Obj): Scope => ({
      db,
      job: authorized,
      production: production as never,
      actor,
      signal: context.signal,
      secret,
      phase: context.phase ?? (() => undefined),
      note: context.note ?? (() => undefined),
      parallel: true,
    });
    const readProduction = () =>
      db
        .collection("bookletProductions")
        .findOne({ _id: productionId as never, ownerId: actor.uid });
    if (request.lane !== undefined) {
      // K12: a lane reads its own request and originals; nothing is written.
      const production = (await readProduction()) as Obj | null;
      const own = lanesOf(production?.checkpoint).find(
        (item) => item.open && item.lane === request.lane,
      );
      const row = own
        ? await db.collection<WorkV2>("bookletWork").findOne(
            { ownerId: actor.uid, productionId, callId: own.pending.callId },
            {
              projection: {
                requestPayload: 1,
                requestHash: 1,
                status: 1,
                runId: 1,
              },
            },
          )
        : null;
      if (
        !production ||
        !own ||
        production.stopRequested ||
        row?.runId !== authorized._id ||
        row?.status !== "dispatching" ||
        row.requestHash !== own.pending.requestHash
      )
        return {
          reply: pauseReply(
            "This picture step is no longer waiting to run.",
            "invalid_request",
            production?.version ?? null,
            production?.fenceCounter ?? null,
          ),
          images: [],
        };
      return finish(
        {
          next: "child:" + own.pending.action,
          version: production.version,
          fence: production.fenceCounter,
          outcomes: [],
          refusal: null,
          request: JSON.stringify(row.requestPayload),
          form: "",
          waitForm: "",
          reason: "",
          code: "",
        },
        production,
        outside,
        context,
        await setting,
        value.executionReady,
        new Map(),
        undefined,
      );
    }

    // Reads before the transaction opens: the result wait, the creator's answer and the
    // guard's facts, as revision 29's context node read them at the start of a turn.
    // The production as read here, while nothing has waited or written since.
    let unchanged: Obj | null = null;
    /** Why a final picture's original could not be kept, when the store refused it. */
    let retentionFailure: string | null = null;
    /** The originals stored in this exchange, attached to its reply without a read-back. */
    const retained: NonNullable<Scope["retained"]> = new Map();
    // A Run's first exchange takes up the result the Run before it left: its loop ended
    // (the step limit, a stop) after a specialist answered and before the exchange that
    // stores the answer. Without this a finished picture waited for the Manager to ask,
    // and its download link expired meanwhile (2026-12-19: a paid page picture was lost).
    if (
      request.fence === undefined &&
      !request.humanResponse &&
      !request.childResult &&
      !request.decision &&
      !request.unreadable
    ) {
      const checkpoint = (await readProduction())?.checkpoint;
      const left = checkpoint?.pending;
      // K12: the lanes of the Run before. One that never finished is shown to the Manager
      // as a step without a result and stays in its lane.
      const lanes = lanesOf(checkpoint);
      if (lanes.length && !isObj(left)) {
        request.childResult = { callId: String(lanes[0].pending.callId) };
        request.takenUp = true;
      } else if (
        isObj(left) &&
        typeof left.callId === "string" &&
        (guardServices as readonly string[]).includes(String(left.action))
      ) {
        const row = await db.collection<WorkV2>("bookletWork").findOne(
          {
            ownerId: actor.uid,
            productionId,
            callId: left.callId,
            status: { $in: ["succeeded", "partial", "failed"] },
            resultPayload: { $exists: true },
          },
          // The result itself is read by the chain; only its identity is checked here.
          { projection: { requestHash: 1 } },
        );
        if (row && row.requestHash === left.requestHash) {
          request.childResult = { callId: left.callId };
          request.takenUp = true;
        }
      }
      // The newest work is a picture that was drawn and never stored (the Run before ended
      // or paused first): store it now, while its link may still work. A link that has
      // expired records the work as failed and pauses, so Continue grants the redraw.
      if (!request.childResult) {
        const production = await readProduction();
        const newest = production
          ? await db.collection<WorkV2>("bookletWork").findOne(
              {
                ownerId: actor.uid,
                productionId,
                service: { $ne: "manager" },
              },
              {
                sort: { updatedAt: -1 },
                projection: {
                  callId: 1,
                  service: 1,
                  operation: 1,
                  status: 1,
                  resultPayload: 1,
                },
              },
            )
          : null;
        const output =
          newest?.service === "image-executor" &&
          newest.operation === "generate" &&
          ["succeeded", "partial"].includes(newest.status)
            ? z
                .object({
                  items: z
                    .array(
                      z.object({
                        outputs: z.array(z.object({ outputKey: id })).min(1),
                      }),
                    )
                    .length(1),
                })
                .safeParse(newest.resultPayload)
            : null;
        if (production && newest && output?.success) {
          const outputKey = output.data.items[0].outputs[0].outputKey;
          const lost = await effects
            .retain_original(
              {
                callId: newest.callId,
                outputKey,
                fence: production.fenceCounter,
              },
              { ...outside(production as Obj), retainOnly: true, retained },
            )
            .then(
              () => null,
              (error) =>
                error instanceof AppError &&
                error.message.startsWith(lostPicture.opening)
                  ? error
                  : null,
            );
          if (lost)
            return {
              reply: pauseReply(
                "A finished picture could not be kept: its download link expired before it was stored. Continue the booklet to draw it once more.",
                "retention_failed",
                null,
                null,
              ),
              images: [],
            };
        }
      }
    }
    if (request.childResult) {
      const started = await readProduction();
      if (!started) throw bookletConflict("Pause: the booklet is unavailable.");
      // K12: the lanes' results are waited for and their originals stored side by side,
      // once per call; each result is then taken in by its own transaction.
      const others =
        depth === 0 &&
        lanesOf(started.checkpoint).some(
          (item) => item.pending.callId === request.childResult!.callId,
        )
          ? lanesOf(started.checkpoint).map((item) =>
              String(item.pending.callId),
            )
          : [];
      if (others.length) {
        if (!request.takenUp)
          await Promise.all(
            others.map((callId) =>
              waitForResult(db, actor, started as Obj, callId, context),
            ),
          );
        const keeping = (legs.stored = new Map<string, string | null>());
        const retaining = performance.now();
        await Promise.all(
          others.map(async (callId) => {
            const { failure } = await retainPicture(
              db,
              actor,
              started as Obj,
              callId,
              outside,
              retained,
            );
            keeping.set(callId, failure);
          }),
        );
        context.phase?.("retain", performance.now() - retaining);
      }
      const waited =
        // The lanes were waited for once, together; a chained level does not wait again.
        others.length || legs.stored?.has(request.childResult.callId)
          ? others.length > 0
          : await waitForResult(
              db,
              actor,
              started as Obj,
              request.childResult.callId,
              context,
            );
      // A final picture's original is stored before the transaction: storage is not transactional.
      const retaining = performance.now();
      const stored = legs.stored?.has(request.childResult.callId)
        ? {
            retained: true,
            failure: legs.stored.get(request.childResult.callId) ?? null,
          }
        : await retainPicture(
            db,
            actor,
            started as Obj,
            request.childResult.callId,
            outside,
            retained,
          ).finally(() =>
            context.phase?.("retain", performance.now() - retaining),
          );
      retentionFailure = stored.failure;
      if (!waited && !stored.retained) unchanged = started as Obj;
    }
    const readAnswer = async (requestId: string) =>
      answerOf(
        await readBookletDocumentV2(db, actor, productionId, {
          kind: "human_response",
          id: requestId,
        }).catch((error) => {
          if (error instanceof AppError && error.status === 404) return null;
          throw error;
        }),
      );
    // A Run's first exchange takes an answer to the last question that arrived without the
    // Run: text typed on Continue after it expired (revision 29's Manager read it itself).
    if (
      request.fence === undefined &&
      !request.humanResponse &&
      !request.childResult &&
      !request.decision
    ) {
      const open = (await readProduction())?.checkpoint?.humanInteraction;
      if (
        isObj(open) &&
        typeof open.requestId === "string" &&
        open.response === undefined
      )
        request.inferredAnswer = open.requestId;
    }
    const asked = request.humanResponse?.requestId ?? request.inferredAnswer;
    let answer = asked ? await readAnswer(asked) : null;
    // The page records its submission just after Dify accepts it, while Dify already resumes.
    for (
      const started = performance.now();
      request.humanResponse &&
      answer?.status !== "submitted" &&
      performance.now() - started < exchangeResultWait.answerMs &&
      !context.signal.aborted;
    ) {
      await new Promise((resolve) =>
        setTimeout(resolve, exchangeResultWait.pollMs),
      );
      answer = await readAnswer(request.humanResponse.requestId);
    }
    // Network work runs before the transaction: provider readback and original download.
    const early = new Map<
      number,
      { result?: unknown; error?: unknown; args?: Obj }
    >();
    let facts: Obj | null = null;
    // A question's reply carries the context for the decision after the answer: the
    // Manager's Ask branch runs human → model → decide with no exchange between them
    // (stage 2a, 2026-12-15). Its size is read here, before the save, so a question too
    // large to send still rolls back (question k, option chosen 2026-12-15).
    let askBytes: number | null = null;
    // The escaped size of that context's `contents`, so the transaction can add what the
    // decision's own saves change before it asks (#64 F3).
    let askContents = 0;
    // A rerun of this level (after a refusal or a moved production) measures its legs
    // from where the level began, not from the aborted attempt's last start.
    const legsAtEntry = { ...legs };
    // One level per queued picture (K11) or per lane's result (K12).
    const lastLevel =
      queueItems(request.lanes) + (legs.stored ? pictureLanes.count : 0);
    for (let attempt = 0; ; attempt++) {
      // A retry after another write measures the question again, from the new state.
      if (attempt > 0) askBytes = null;
      const continued = (stored: Stored) => stored.next === "continue";
      const actions = request.decision?.actions ?? [];
      // Only these actions' checks read facts beyond the production itself (commitment 5);
      // a child result can chain into a reviewer and an acceptance, which read them too.
      const needsFacts =
        Boolean(request.childResult || request.again) ||
        actions.some((item) => factActions.includes(item.action));
      const needsEarly =
        early.size === 0 &&
        actions.some((item) => earlyActions.includes(item.action));
      const before =
        needsFacts || needsEarly
          ? (attempt === 0 && unchanged) ||
            ((await readProduction()) as Obj | null)
          : null;
      if ((needsFacts || needsEarly) && !before)
        throw bookletConflict("Pause: the booklet is unavailable.");
      facts = needsFacts
        ? ((await effects.context(
            { aiModeProtocol: 1 },
            {
              ...outside(before!),
              // The checks never read the review list. A question's size check does: it
              // reuses these facts as the Manager's text.
              skipReviews: !actions.some(
                (item) => item.action === "request_human",
              ),
            },
          )) as Obj)
        : null;
      if (
        askBytes === null &&
        actions.some((item) => item.action === "request_human")
      ) {
        const current = before ?? ((await readProduction()) as Obj | null);
        if (!current)
          throw bookletConflict("Pause: the booklet is unavailable.");
        // The facts just read are of the same production; they are not read again (#64 F4).
        const text = await decisionContext(
          current,
          outside,
          before && facts ? facts : undefined,
        );
        askBytes = Buffer.byteLength(JSON.stringify(text));
        askContents = escapedBytes(
          (JSON.parse(text) as { contents?: unknown }).contents ?? {},
        );
      }
      if (request.decision && needsEarly && before)
        for (const [index, item] of request.decision.actions.entries()) {
          if (item.action !== "reconcile_work") continue;
          const { action: name, ...given } = item;
          const effect = effects[name];
          // The arguments are completed once, here; the transaction reuses them.
          const filled = await fillAction(
            name,
            given,
            fillStore(db, actor.uid, before, null),
          ).then(
            (args) => ({ args }),
            (error) => {
              if (error instanceof FillRefusal) return { error };
              throw error;
            },
          );
          if ("error" in filled) {
            early.set(index, { error: filled.error, args: given });
            continue;
          }
          const args = filled.args;
          early.set(index, {
            args,
            ...(await effect(args, {
              ...outside(before),
              retainOnly: true,
              retained,
            }).then(
              (result) => ({ result }),
              (error) => ({ error }),
            )),
          });
        }
      try {
        let refusedAt: {
          index: number;
          reason: string;
          action: string;
        } | null = null;
        for (;;) {
          try {
            const later: (() => Promise<void>)[] = [];
            Object.assign(legs, legsAtEntry);
            const transactionStarted = performance.now();
            const { stored, production } = await transaction(
              request,
              facts,
              early,
              answer,
              refusedAt,
              attempt,
              authorized,
              secret,
              context,
              later,
              {
                prior,
                setting,
                askBytes: askBytes ?? 0,
                askContents,
                began,
                retentionFailure,
                // K11: the last level a queue of pictures may continue on.
                lastLevel: depth >= lastLevel,
                depth,
                legs,
              },
              // A refused or moved attempt is timed too.
            ).finally(() =>
              context.phase?.(
                "transaction",
                performance.now() - transactionStarted,
              ),
            );
            // Records of the committed exchange, off the reply path (#64, checkpoint 7).
            for (const write of later) void write().catch(() => undefined);
            // The book page wakes at the commit, not after the reply is built (#64 R2 item 6).
            void signalBooklet(db, production._id as string);
            // One more level per picture a decision queued (K11), each inside the budget.
            if (continued(stored) && depth < 1 + lastLevel && !legs.stop) {
              // Fake finished a picture at dispatch; store its original, then go on along the chain.
              const callId = stored.request;
              // The chained exchange carries no decision: this one's was applied above.
              const carry = { ...raw };
              delete carry.decision;
              delete carry.reason;
              const next = await exchange(
                {
                  ...carry,
                  request: JSON.stringify({
                    childResult: { callId },
                    fence: stored.fence,
                    ...(request.lanes ? { lanes: request.lanes } : {}),
                  }),
                },
                context,
                depth + 1,
                [...prior, ...stored.outcomes],
                began,
                legs,
              );
              // The reply lists both steps' outcomes; a resend replays both receipts.
              return {
                ...next,
                reply: {
                  ...next.reply,
                  outcomes: [...stored.outcomes, ...next.reply.outcomes],
                },
              };
            }
            // "finish" includes the context sections it reads (suite, facts, ...).
            const finishing = performance.now();
            return await finish(
              continued(stored)
                ? { ...stored, next: decides, request: "" }
                : stored,
              production,
              outside,
              context,
              await setting,
              value.executionReady,
              retained,
              request.lanes,
            ).finally(() =>
              context.phase?.("finish", performance.now() - finishing),
            );
          } catch (error) {
            if (!(error instanceof ActionRefused) || refusedAt) throw error;
            // No savepoints: abort, then commit the actions before it with the refusal (D13).
            refusedAt = {
              index: error.index,
              reason: error.reason,
              action: error.action,
            };
          }
        }
      } catch (error) {
        if (error instanceof ProductionMoved && attempt < 2) continue;
        throw error;
      }
    }
  }

  async function transaction(
    request: ExchangeRequest,
    facts: Obj | null,
    early: Map<number, { result?: unknown; error?: unknown; args?: Obj }>,
    answer: Obj | null,
    refusedAt: { index: number; reason: string; action: string } | null,
    attempt: number,
    authorized: AiJob,
    secret: string,
    context: ToolContext,
    later: (() => Promise<void>)[] = [],
    sizing: {
      prior: Stored["outcomes"];
      setting: Promise<ManagerModel>;
      askBytes?: number;
      askContents?: number;
      /** When the exchange began, for the chain's time budget. */
      began?: number;
      /** The store refused the final picture's original before this transaction. */
      retentionFailure?: string | null;
      /** K11: a "continue" from this level is answered by the Manager, not followed. */
      lastLevel?: boolean;
      /** How many levels this call has continued. */
      depth?: number;
      /** The chain's legs so far in this call, across its levels. */
      legs?: ChainLegs;
    } = { prior: [], setting: Promise.resolve("fast") },
  ): Promise<{ stored: Stored; production: Obj }> {
    const db = exchangeCallDb(deps.getDb());
    const actor = { uid: authorized.uid, authTime: authorized.authTime };
    // Step timers (#64 R2): where an exchange's time goes on staging.
    const timed = async <T>(
      name: Parameters<NonNullable<ToolContext["phase"]>>[0],
      work: () => Promise<T>,
    ) => {
      const started = performance.now();
      try {
        return await work();
      } finally {
        context.phase?.(name, performance.now() - started);
      }
    };
    // The exchange's one transaction is not the wallet's: no exchange action moves
    // credits (#64 R2, item 3a). The next real wallet operation still runs the
    // first-use upserts, the expired hold and lot sweep and the wallet write-back.
    await usageRefreshed(authorized.run!.target!.id);
    return exchangeTransaction(db, async (bound, session) => {
      context.phase?.("transactions", 1);
      later.length = 0;
      const productionId = authorized.run!.target!.id;
      const key = fingerprint([
        actor.uid,
        "exchange-v2",
        productionId,
        authorized._id,
        request.fence ?? "first",
      ]);
      const answered = request.childResult?.callId;
      // What every exchange reads by id, in one trip instead of one each.
      await readAhead(bound, {
        productionId,
        rows: [
          { collection: "bookletRepositoryWrites", id: key },
          { collection: "aiJobs", id: authorized._id },
          { collection: "bookletSettings", id: aiModesId },
          ...(authorized.consumption
            ? [
                {
                  collection: "consumptionOrders",
                  id: authorized.consumption.orderId,
                },
                {
                  collection: "consumptionWorkflows",
                  id: authorized.consumption.workflowId,
                },
              ]
            : []),
          ...(answered
            ? [
                {
                  collection: "bookletCallOrigins",
                  id: originId({
                    ownerId: actor.uid,
                    productionId,
                    callId: answered,
                  }),
                },
              ]
            : []),
        ],
        work: { ownerId: actor.uid, callIds: answered ? [answered] : [] },
        policy: {
          orchestratorId: authorized.run!.orchestrator.id,
          configurationRevision: authorized.run!.configurationRevision,
        },
      });
      const s = await deps.readScope(
        bound,
        authorized,
        secret,
        context,
        session,
      );
      const p = s.production;
      const receipts = bound.collection<{
        _id: string;
        ownerId: string;
        productionId: string;
        inputHash: string;
        result: Stored;
      }>("bookletRepositoryWrites");
      // A first exchange resent after the left result arrived is the same request.
      const inputHash = fingerprint(
        omit(request, [
          "inferredAnswer",
          "takenUp",
          ...(request.takenUp ? (["childResult"] as const) : []),
        ]),
      );
      const prior = await receipts.findOne({ _id: key });
      const done = (result: Stored) => {
        // closeExchange closes the production its saves staged, and the transaction writes
        // it at its end; none is left unwritten.
        if (exchangeProduction(bound).staged())
          throw new Error("A booklet exchange left its production unwritten.");
        return {
          stored: result,
          production: exchangeProduction(bound).get(p._id) ?? s.production,
        };
      };
      // D23 (#64 R3): no turn checks the account. A suspension or a cancellation sets
      // this flag on the production in its own transaction; one racing this exchange
      // conflicts on the production write and the retry reads it here. Checked before
      // a resend's stored reply, so a stopped Run takes no further step.
      if (p.stopRequested)
        return done(
          stored(
            pauseReply(
              p.stopRequested.reason === "account"
                ? "This account can't continue the booklet right now."
                : p.stopRequested.reason === "change"
                  ? "This booklet stopped for a change its creator asked for. Continue the booklet to carry on."
                  : "This booklet was stopped. Continue the booklet to carry on.",
              "stop_requested",
              p.version,
              p.fenceCounter,
            ),
          ),
        );
      if (prior) {
        if (prior.inputHash === inputHash) return done(prior.result);
        return done(
          stored(
            pauseReply(
              "This booklet step was already sent with different content. Continue the booklet to try again.",
              "changed_exchange",
              p.version,
              p.fenceCounter,
            ),
          ),
        );
      }
      if (request.fence !== undefined && request.fence !== p.fenceCounter)
        return done(
          stored(
            pauseReply(
              "The booklet changed since the manager's previous step. Continue the booklet to carry on.",
              "stale_fence",
              p.version,
              p.fenceCounter,
            ),
          ),
        );
      if (facts && facts.version !== p.version) {
        if (attempt < 2) throw new ProductionMoved();
        throw bookletConflict(
          "Retry the step: the booklet kept changing during it.",
        );
      }
      const fence = p.fenceCounter;
      let state: Obj = isObj(p.checkpoint) ? structuredClone(p.checkpoint) : {};
      const c: Obj = facts ? structuredClone(facts) : productionFacts(s);
      const outcomes: Stored["outcomes"] = [];
      let refusal: Stored["refusal"] = null;
      let reply: Partial<Stored> = { next: decides };
      // Set by every write, so a later fill in the same decision reads what it saved.
      let stale = false;
      const refresh = () =>
        timed("refresh", async () => {
          s.production = await bookletContext(bound, actor).owned(
            p._id,
            session,
            2,
          );
          stale = false;
        });
      // The creator's answer arrives with the decision made on it, and is stored only when this
      // exchange closes: requests are filled from the state that has it, or a specialist sent
      // again after its question misses the answer and is refused as a repeat (#251).
      const answeredProduction = (): Obj => ({
        ...(s.production as Obj),
        checkpoint: state,
      });
      const effectPhases: Record<
        string,
        Parameters<NonNullable<ToolContext["phase"]>>[0]
      > = {
        save_revision: "save",
        record_assessment: "assess",
        record_acceptance: "accept",
        request_human: "ask",
      };
      const run = async (name: string, args: Obj, index: number) => {
        stale = true;
        const phase =
          name === "begin_work"
            ? args.action === "dispatch"
              ? "dispatch"
              : "begin"
            : (effectPhases[name] ?? "effects");
        try {
          return (await timed(phase, () =>
            effects[name]({ ...args, fence }, s),
          )) as Obj;
        } catch (error) {
          if (isRefusal(error))
            throw new ActionRefused(index, refusalReason(error, args), name);
          throw error;
        }
      };
      let steps = 0;
      /** Queued pictures started in this transaction, for their own refusal index. */
      let pictureStarts = 0;
      const began = sizing.began ?? performance.now();
      /** The longest leg between two chain starts so far (in this call, across its
       * levels), as the estimate of the next one. */
      const legs = sizing.legs ?? { longest: 0, lastStart: null, stop: false };
      /** Past the budget, the chain starts no new step; what is done is replied. */
      const { leg, over: overBudget } = chainClock(began, legs);
      /** Pictures this exchange discarded (D15), counted in its closing write. */
      let discarded = 0;

      // A specialist's result, as the worker recorded it from the Run's events (R10).
      // K12: the round that ran is over: its lanes now hold results to take in.
      if (!sizing.depth && isObj(state.lanes))
        state.lanes = {
          // A pause the Run before never replied is over: this Run goes on.
          ...(request.fence === undefined
            ? omit(state.lanes, ["held"])
            : state.lanes),
          // The next Run tries again to store what the one before could not.
          items: lanesOf(state).map((item) =>
            omit(
              { ...item, open: false },
              request.fence === undefined ? ["kept", "tried"] : [],
            ),
          ),
        };
      /** The lane whose result this exchange takes in. */
      const taken = request.childResult
        ? lanesOf(state).find(
            (item) => item.pending.callId === request.childResult!.callId,
          )
        : undefined;
      if (request.childResult) {
        const pending = taken?.pending ?? state.pending;
        if (taken)
          state.lanes = {
            ...state.lanes,
            items: lanesOf(state).filter((item) => item !== taken),
          };
        const row = await bound.collection<WorkV2>("bookletWork").findOne({
          ownerId: actor.uid,
          productionId: p._id,
          callId: request.childResult.callId,
        });
        if (
          isObj(pending) &&
          pending.callId === request.childResult.callId &&
          row &&
          guardServices.includes(pending.action)
        ) {
          const available =
            row.resultPayload !== undefined &&
            ["succeeded", "partial", "failed"].includes(row.status) &&
            row.requestHash === pending.requestHash;
          const saved = {
            document: { kind: "work", id: row.callId },
            requestHash: row.requestHash,
            status: row.status,
            ...(available ? {} : { resultAvailable: false }),
          };
          state = consumeSuccess(
            state,
            pending.action,
            { callId: row.callId },
            {},
            saved,
          );
          outcomes.push({ action: "childResult", status: "ok", result: saved });
          // K12: only accepted pictures start the queued ones after them.
          if (taken && !["succeeded", "partial"].includes(row.status))
            state = endPictures(state, s.production.subjects);
          // One without a result yet stays in its lane: a later Run takes it in, unless the
          // Manager reconciles it first.
          if (taken && !["succeeded", "partial", "failed"].includes(row.status))
            giveBack({ ...taken, open: false, kept: true });
          // The picture was drawn but lost before it was stored (its link expired), and
          // its work is now failed: pause with the cause, so Continue grants the redraw.
          if (row.status === "failed" && sizing.retentionFailure)
            reply = {
              next: "pause",
              reason:
                "A finished picture could not be kept: " +
                sizing.retentionFailure +
                " Continue the booklet to draw it once more.",
              code: "retention_failed",
            };
          // A review's result is always recorded: the exchange has no record_assessment action.
          if (
            available &&
            (pending.final === true ||
              isObj(pending.review) ||
              pending.action === "quality-reviewer")
          ) {
            if (refusedAt?.index === chained) {
              ({ state, refusal } = refuse(
                state,
                refusedAt.action,
                { callId: row.callId },
                null,
                { appReason: refusedAt.reason },
              ));
              outcomes.push({ action: refusedAt.action, status: "refused" });
            } else await afterResult(row, pending, chained);
          }
        } else outcomes.push({ action: "childResult", status: "skipped" });
      }
      // What complete reviews of a version confirmed, newest first: the reviewer of a kept
      // version is told, so an unsafe problem already found is named to it again. A
      // whole-book review names the page, not its picture, so both ids count.
      const confirmedFindings = async (kept: Obj) => {
        const subject = (s.production as unknown as Obj).subjects.find(
          (entry: Obj) =>
            (entry.artifacts ?? []).some((a: Obj) => a.id === kept.artifactId),
        );
        const ids = [kept.artifactId, subject?.id];
        const rows = await bound
          .collection<AssessmentV2>("bookletAssessments")
          .find({
            ownerId: actor.uid,
            productionId: p._id,
            complete: true,
            "assessment.disposition": "repair",
            "assessment.sources.revisionId": kept.revisionId,
          })
          .sort({ createdAt: -1, _id: -1 })
          .limit(6)
          .toArray();
        const found = rows
          .flatMap((row) => row.assessment.findings)
          .filter(
            (finding) =>
              finding.classification === "confirmed" &&
              ids.includes(finding.targetId),
          )
          .map(({ criterion, observed }) => ({
            criterion: criterion.slice(0, 80),
            observed: observed.slice(0, 240),
          }));
        return [
          ...new Map(found.map((f) => [JSON.stringify(f), f])).values(),
        ].slice(0, keptFindings);
      };
      // A creator's answer, read from the app's authenticated record, not the request body.
      const asked = request.humanResponse?.requestId ?? request.inferredAnswer;
      if (
        asked &&
        isObj(state.humanInteraction) &&
        state.humanInteraction.requestId === asked &&
        answer?.status === "submitted"
      ) {
        state.humanInteraction = {
          ...state.humanInteraction,
          response: answer.response,
          ...(answer.late ? { late: true } : {}),
        };
        state.answered = recordAnswers(
          state.answered,
          state.humanInteraction,
          answer.response,
        );
        // Carry out the creator's own "finish" command across the whole book until they
        // start a later change (D22 amendment, #453).
        const nextFinish = updatedFinishChoice(
          state.finish,
          state.humanInteraction,
          answer.response,
        );
        if (nextFinish !== undefined) state.finish = nextFinish;
        // Who the book is for, asked before any paid work (ADR 0002, #455).
        const reader = readerAnswered(state.humanInteraction, answer.response);
        if (reader && !isObj(state.reader)) state.reader = reader;
        const keep = keptOffer(state.humanInteraction);
        if (keep)
          state.kept = boundedKept([
            ...creatorKeeps(answeredProduction()).filter(
              (k) => k.artifactId !== keep.artifactId,
            ),
            { ...keep, findings: await confirmedFindings(keep) },
          ]);
        outcomes.push({ action: "humanResponse", status: "ok" });
      }
      // A decision made on an answer the app has not recorded is not applied (hostile or lost reply).
      const unread =
        request.unreadable ??
        (request.humanResponse &&
        request.decision &&
        outcomes.at(-1)?.action !== "humanResponse"
          ? "Ask the question again or pause: no answer to it is recorded, so this decision was not applied."
          : null);
      if (unread)
        ({ state, refusal } = refuse(state, "decision", {}, null, {
          rejected: unread,
        }));

      // K11: a queue of pictures belongs to the Run and the decision that sent it. Another
      // Run (after a pause, a stop or a limit) or a new decision ends it; the Manager's
      // context shows what was left undrawn.
      if (
        isObj(state.pictures) &&
        (state.pictures.runId !== authorized._id || request.decision)
      )
        state = endPictures(state, s.production.subjects);

      // The artifacts a service writes are indexed before it when index lacks them (P5).
      const expanded = withAppIndexes(
        (p.subjects ?? []) as Obj[],
        (request.decision?.actions ?? []) as Obj[],
      );
      const actions = expanded.map((entry) => entry.item) as NonNullable<
        typeof request.decision
      >["actions"];
      const reason = request.decision?.reason ?? "";
      for (const [index, item] of actions.entries()) {
        // The Manager's own position, which the reads before the transaction keyed.
        const origin = expanded[index].origin;
        const { action: name, ...args } = item;
        const guardAction =
          name === "service" ? String(args.service ?? "") : name;
        // A cast or locations is not final because its new subjects are indexed first. Made
        // again it mostly has none, and what it left out can only be kept by the app (#251).
        const final =
          name === "service" &&
          (args.final === true ||
            (args.intent === "revise" &&
              ["cast", "locations"].includes(String(args.operation))));
        let childArgs = name === "service" ? omit(args, ["final"]) : args;
        if (refusal || reply.next !== decides) {
          outcomes.push({ action: name, status: "skipped" });
          continue;
        }
        if (name in legacyActions) {
          // Noted for the Manager like any refusal, but the decision's other actions run.
          ({ state } = refuse(state, name, args, null, {
            rejected: legacyActions[name as keyof typeof legacyActions],
          }));
          outcomes.push({
            action: name,
            status: "refused",
            result: {
              reason: legacyActions[name as keyof typeof legacyActions],
            },
          });
          continue;
        }
        if (difySteps.includes(name) && index < actions.length - 1) {
          // S4: a specialist, question, wait or pause ends the decision; the actions before it stand.
          ({ state, refusal } = refuse(state, name, args, null, {
            rejected:
              "Put the specialist, question, wait or pause last: another action follows it.",
          }));
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (
          name === "service" &&
          !(guardServices as readonly string[]).includes(guardAction)
        ) {
          ({ state, refusal } = refuse(state, name, args, null, {
            rejected:
              "Name a specialist in service: one of " +
              guardServices.join(", ") +
              ".",
          }));
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (guardAction === "quality-reviewer" && asksTwoChecks(childArgs)) {
          // D15: only the app asks for two image checks, so a discard is always the one it counts.
          ({ state, refusal } = refuse(state, name, args, null, {
            rejected: twoChecksRefusal,
          }));
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        // A picture named by an artifact ID is known by its subject from here on: under the
        // artifact's ID it never left the undrawn list (#455).
        if (
          guardAction === "image-executor" &&
          childArgs.operation === "prepare" &&
          Array.isArray(childArgs.items)
        ) {
          if (stale) await refresh();
          childArgs = bySubject(childArgs, s.production.subjects);
          // One with a saved picture is not undrawn, whatever becomes of this request.
          if (!drawsAgain(childArgs))
            state = withoutUndrawn(
              state,
              (childArgs.items as unknown[])
                .flatMap((item) => pictureTargets({ items: [item] }))
                .filter((id) => pictureSaved(s.production.subjects, id)),
            );
        }
        // K11: a prepare of several pictures draws its first item now; the others wait in
        // the checkpoint, in order, each under its own callId, and start one by one as the
        // one before is accepted. Each is a Prepare of one item and one target.
        if (
          guardAction === "image-executor" &&
          childArgs.operation === "prepare" &&
          Array.isArray(childArgs.items) &&
          childArgs.items.length > 1
        ) {
          const split = splitPictures(childArgs, queueItems(request.lanes));
          if (typeof split === "string") {
            ({ state, refusal } = refuse(state, name, args, null, {
              rejected: split,
            }));
            outcomes.push({ action: name, status: "refused" });
            continue;
          }
          childArgs = split.first;
          state = withoutUndrawn(
            {
              ...state,
              pictures: {
                runId: authorized._id,
                current: pictureTargets(split.first),
                drawn: false,
                shared: split.shared,
                queue: split.rest,
              },
            },
            [split.first, ...split.rest].flatMap(pictureTargets),
          );
        }
        // Only the targets drawn now leave the undrawn list, once the step has passed the
        // fill and the guard; the others stay listed (K11 review F5).
        const drawsNow =
          guardAction === "image-executor" &&
          childArgs.operation === "prepare" &&
          !isObj(state.pictures)
            ? pictureTargets(childArgs)
            : [];
        // The app completes what the Manager cites from the stored records (P1a).
        // What it cannot fill is refused as the guard refuses: noted, or a pause on a repeat.
        let unfilled: string | null = null;
        const sent = JSON.stringify(childArgs);
        const { words: readerWords, args: withoutReader } =
          takeReader(childArgs);
        if (name === "service") childArgs = withoutReader;
        try {
          // No paid work before the creator has said who the book is for (ADR 0002, #455).
          if (name === "service" && readerNeeded(s.production, state, c.work)) {
            const reader = readerNamed(readerWords, s.production, state);
            if (typeof reader === "string") throw new FillRefusal(reader);
            state = { ...state, reader };
          }
          const prepared = origin === null ? undefined : early.get(origin);
          if (prepared?.error instanceof FillRefusal) throw prepared.error;
          if (!prepared && stale) await refresh();
          childArgs =
            prepared?.args ??
            (await timed("fill", () =>
              fillAction(
                name,
                childArgs,
                fillStore(bound, actor.uid, answeredProduction(), c),
              ),
            ));
          if (name === "service") childArgs.service = guardAction;
        } catch (error) {
          if (!(error instanceof FillRefusal)) throw error;
          unfilled = error.message;
        }
        if (
          guardAction === "image-executor" &&
          childArgs.operation === "prepare" &&
          unfilled === null &&
          refusedAt?.index !== index
        ) {
          // A drawn picture lost before it was stored is drawn again from its own
          // preparation: the Manager can send only a Prepare, which would repeat the
          // one that succeeded, so the app retries the failed Generate itself.
          const lost = await lostGenerate(childArgs);
          if (lost) {
            outcomes.push({
              action: name,
              status: "ok",
              result: { retryOf: lost.failed.callId },
            });
            await generate(lost.prepare, index, lost.failed);
            continue;
          }
        }
        if (refusedAt?.index === index) {
          const planned = guardPending(
            c,
            state,
            guardAction,
            childArgs,
            reason,
          );
          ({ state, refusal } = refuse(
            state,
            planned?.action ?? guardAction,
            planned?.request ?? childArgs,
            planned?.pending ?? null,
            { appReason: refusedAt.reason },
          ));
          if (
            guardAction === "image-executor" &&
            childArgs.operation === "prepare" &&
            finishedWork.test(refusedAt.reason)
          )
            state = notUndrawn(state, pictureTargets(childArgs));
          refusal = { action: name, reason: refusal!.reason };
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        c.checkpoint = state;
        let step: GuardStep;
        try {
          step =
            unfilled === null
              ? guardMain(c, {
                  action: guardAction,
                  request_json: JSON.stringify(childArgs),
                  reason,
                })
              : guardRefused(
                  c,
                  { action: guardAction, request_json: sent, reason },
                  unfilled,
                );
        } catch (error) {
          if (
            !(error instanceof GuardInvalid) &&
            !(error instanceof SyntaxError)
          )
            throw error;
          reply = {
            ...pauseReply(
              "The booklet manager sent a request the app cannot accept (" +
                error.message +
                "). Continue the booklet to try again.",
              "invalid_request",
              null,
              null,
            ),
          };
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (step.action === "rejected") {
          ({ state, refusal } = refuse(
            state,
            String(step.request.action),
            step.request,
            step.checkpoint.state.pending,
            { rejected: step.reason },
          ));
          refusal = { action: name, reason: refusal!.reason };
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (step.action === "pause") {
          state = step.checkpoint.state;
          reply = { next: "pause", reason: step.reason, code: step.code };
          // Kept in the outcome, so a repeated exchange answers with the same cause.
          const cause = name === "pause" ? pauseCauseOf(args.cause) : null;
          outcomes.push({
            action: name,
            status: "ok",
            ...(cause ? { result: { cause } } : {}),
          });
          continue;
        }
        if (step.action === "wait") {
          state = { ...step.checkpoint.state };
          reply = { next: "wait", waitForm: step.waitForm };
          outcomes.push({ action: name, status: "ok" });
          continue;
        }
        if (name === "reconcile_work") {
          const done = early.get(origin!)!;
          if (done.error !== undefined) {
            if (!isRefusal(done.error)) throw done.error;
            ({ state, refusal } = refuse(
              state,
              name,
              args,
              step.checkpoint.state.pending,
              { appReason: refusalReason(done.error, args) },
            ));
            outcomes.push({ action: name, status: "refused" });
            continue;
          }
          const result = done.result as Obj;
          state = consumeSuccess(state, name, args, result, result);
          // K12: a kept lane whose result is here now is taken in as any other.
          if (result.resultAvailable === true && isObj(state.lanes))
            state.lanes = {
              ...state.lanes,
              items: lanesOf(state).map((item) =>
                item.pending.callId === result.callId
                  ? omit(item, ["kept", "tried"])
                  : item,
              ),
            };
          outcomes.push({
            action: name,
            status: "ok",
            result: result as never,
          });
          continue;
        }
        if (name === "service") {
          if (drawsNow.length) state = withoutUndrawn(state, drawsNow);
          await service(step, final, index);
          continue;
        }
        await refresh();
        const result = await run(name, step.request, index);
        const saved =
          name === "request_human"
            ? {
                document: { kind: "human_response", id: result.requestId },
                presentationHash: result.presentationHash,
              }
            : result;
        state = consumeSuccess(state, name, step.request, result, saved);
        outcomes.push({
          action: name,
          status: "ok",
          result: (name === "request_human" ? saved : result) as never,
        });
        if (name === "index") {
          await refresh();
          c.index = s.production.subjects.map((subject) => ({
            id: subject.id,
            artifacts: subject.artifacts.map((artifact) => ({
              id: artifact.id,
            })),
          }));
          c.indexComplete = true;
        }
        if (name === "request_human")
          reply = { next: "ask", form: String(result.formContent) };
        if (name === "complete") reply = { next: "finish" };
      }

      // A decision the app applied has acted on the creator's answer: from here the answer
      // is history (real journey 4: it was given as the reason for nine later decisions).
      if (
        request.decision &&
        !refusal &&
        isObj(state.humanInteraction) &&
        state.humanInteraction.response !== undefined &&
        state.humanInteraction.acted !== true
      )
        state = {
          ...state,
          humanInteraction: { ...state.humanInteraction, acted: true },
        };

      // The guard stops eight steps that saved nothing, but a decision refused before it is
      // reached (one the app cannot read) never met that stop and was asked again (#271).
      if (
        (request.decision || request.unreadable) &&
        reply.next === decides &&
        Number(state.idle) > 8
      ) {
        const code = "loop_guard";
        const step = guardPaused(
          { ...c, checkpoint: state },
          noProgress(state),
          code,
        );
        state = step.checkpoint.state;
        refusal = null;
        reply = { next: "pause", reason: step.reason, code };
      }

      /** Register new work, recall registered work, then dispatch it, as the carried node did. */
      async function service(
        first: GuardStep,
        final: boolean,
        index: number,
        extra: Obj = {},
        label = "service",
      ): Promise<boolean> {
        let child: Obj;
        if (first.action === "begin_work") {
          await refresh();
          const registered = await run("begin_work", first.request, index);
          state = consumeSuccess(
            state,
            "begin_work",
            first.request,
            registered,
            omit(registered, ["childRequest"]),
          );
          child = registered.childRequest;
          const row = await bound.collection<WorkV2>("bookletWork").findOne({
            ownerId: actor.uid,
            productionId: p._id,
            callId: child.callId,
          });
          if (row) {
            const fact = deps.workFact({
              ...row,
              resultAvailable: row.resultPayload !== undefined,
            });
            c.work = [
              fact,
              ...(c.work ?? []).filter((w: Obj) => w.callId !== fact.callId),
            ];
            // The facts were read before this correction was registered: its chain's
            // allowance is read now, or the guard finds none and pauses (#64, P7 real
            // journey 2: a first correction paused as "exhausted").
            if (row.correction && row.correctionRootId) {
              const chain = await bookletRepositoryV2(
                bound,
                actor,
              ).getCorrection(p._id, row.correctionRootId);
              c.corrections = [
                chain,
                ...((c.corrections as Obj[] | undefined) ?? []).filter(
                  (x) => x.rootId !== chain.rootId,
                ),
              ];
            }
          }
          c.checkpoint = state;
          const decision = carriedDecision(JSON.stringify(child), c, {
            generateNeedsPreflight: false,
          });
          const step = guardMain(c, decision, JSON.stringify(child), decision);
          if (step.action === "rejected") {
            ({ state, refusal } = refuse(
              state,
              String(step.request.action),
              step.request,
              step.checkpoint.state.pending,
              { rejected: step.reason },
            ));
            refusal = { action: label, reason: refusal!.reason };
            outcomes.push({ action: label, status: "refused" });
            return false;
          }
          if (step.action === "pause") {
            state = step.checkpoint.state;
            reply = { next: "pause", reason: step.reason, code: step.code };
            outcomes.push({ action: label, status: "ok" });
            return false;
          }
          if (step.action === "wait") {
            state = { ...step.checkpoint.state };
            reply = { next: "wait", waitForm: step.waitForm };
            outcomes.push({ action: label, status: "ok" });
            return false;
          }
          first = step;
        }
        // K11: once a queued picture's Generate is registered it is drawn: the app keeps,
        // saves, reviews or recovers it, and it is never listed as undrawn.
        if (
          isObj(state.pictures) &&
          first.request.operation === "generate" &&
          Array.isArray(state.pictures.current)
        )
          state = { ...state, pictures: { ...state.pictures, drawn: true } };
        // The retry of a step the worker stopped waits while the breaker is open
        // (#64, checkpoint 7). The registered work stays, for a later recall.
        const retry = await stoppedRetry(
          db,
          bound,
          actor.uid,
          p._id,
          String(first.request.callId),
          session,
        );
        if (retry?.hold) {
          reply = {
            next: "pause",
            reason: retry.hold,
            code: "stopped_step_retries_on_hold",
          };
          outcomes.push({ action: label, status: "ok" });
          return false;
        }
        if (retry && "record" in retry) later.push(retry.record);
        // One paid authorization per call: registered → dispatching (S5).
        await refresh();
        const dispatched = await run(
          "begin_work",
          {
            action: "dispatch",
            callId: first.request.callId,
            requestHash: first.dispatch.requestHash,
            aiModeProtocol: 1,
          },
          index,
        );
        const pending = {
          ...first.checkpoint.state.pending,
          ...(final ? { final: true } : {}),
          ...extra,
        };
        if (dispatched.simulated === true || dispatched.appResult === true) {
          // The app finished this step at dispatch (Fake, or a picture's Prepare it computed itself, #64);
          // the exchange goes on in the same call.
          const saved = {
            document: { kind: "work", id: first.request.callId },
            requestHash: dispatched.requestHash,
            status: dispatched.status,
            ...(dispatched.simulated === true
              ? { simulated: true }
              : { appResult: true }),
          };
          state = consumeSuccess(
            state,
            first.action,
            first.request,
            dispatched,
            saved,
          );
          outcomes.push({ action: label, status: "ok", result: saved });
          const row = await workRow(first.request.callId);
          if (
            row &&
            (final || isObj(extra.review) || row.service === "quality-reviewer")
          )
            await afterResult(row, pending, index);
          return true;
        }
        const lane = freeLane(first.request);
        if (lane) {
          await park(lane, pending, first.request);
        } else {
          state = { ...state, pending };
          reply = {
            next: "child:" + first.action,
            request: JSON.stringify(first.request),
          };
        }
        outcomes.push({
          action: label,
          status: "ok",
          result: { callId: dispatched.callId, status: dispatched.status },
        });
        return true;
      }

      /**
       * K12: the lane a dispatched step runs in, or null to run it alone. A decision of
       * several pictures opens the lanes; every step after a lane's result uses them too.
       */
      function freeLane(child: Obj): number | null {
        if (
          !request.lanes ||
          !["image-executor", "quality-reviewer"].includes(child.service) ||
          (!taken &&
            !request.again &&
            !lanesOf(state).some((item) => !item.kept) &&
            !(child.operation === "generate" && queuedPictures()))
        )
          return null;
        // Room for a full round is checked before its first lane, so a round once begun
        // never leaves a step to run alone beside lanes the Manager would then not run.
        const open = lanesOf(state).filter((item) => item.open).length;
        return open < laneCount() &&
          (open > 0 ||
            laneNodes() + laneExtra(laneCount()) <= pictureLanes.extraNodes)
          ? open + 1
          : null;
      }
      function laneCount() {
        return Math.min(request.lanes ?? 0, pictureLanes.count);
      }
      /** The node executions this Run's earlier lane rounds spent beyond a turn's. */
      function laneNodes() {
        return isObj(state.laneUse) && state.laneUse.runId === authorized._id
          ? Number(state.laneUse.nodes)
          : 0;
      }
      function queuedPictures() {
        return isObj(state.pictures) && Array.isArray(state.pictures.queue)
          ? state.pictures.queue.length
          : 0;
      }
      async function park(lane: number, pending: Obj, child: Obj) {
        // Each lane's reply is checked before the commit, as a single step's is.
        const over = childTooLarge(
          "child:" + pending.action,
          JSON.stringify(child),
          fence + 1,
        );
        if (over) throw new ReplyTooLarge(over);
        // The lane is on the work row: Dify's start and failure events name only a node.
        await bound
          .collection<WorkV2>("bookletWork")
          .updateOne(
            { ownerId: actor.uid, productionId: p._id, callId: child.callId },
            { $set: { lane } },
          );
        state = {
          ...state,
          pending: null,
          lanes: {
            ...(isObj(state.lanes) ? state.lanes : {}),
            items: [...lanesOf(state), { lane, open: true, pending }],
          },
        };
      }
      /** Put a finished step whose picture is not stored back in its lane. */
      function giveBack(lane: Lane) {
        state = {
          ...state,
          pending: null,
          lanes: { ...state.lanes, items: [...lanesOf(state), lane] },
        };
      }

      /**
       * K12: what follows while lanes are in use: start the queued pictures that fit, take
       * in the next finished lane, run the round just dispatched, or go on alone. A pause
       * or a wait is held until every lane's paid result is in; a refusal is in the
       * checkpoint already, for the Manager's next decision.
       */
      async function followLanes() {
        // A step the Run before ran alone and never finished: the Manager sees it first,
        // as it would without lanes. The lanes keep their results until then.
        if (
          !taken &&
          !refusal &&
          reply.next === decides &&
          isObj(state.pending) &&
          (guardServices as readonly string[]).includes(
            String(state.pending.action),
          )
        )
          return;
        for (;;) {
          if (["pause", "wait"].includes(String(reply.next)) || refusal) {
            // Nothing new is started after a stop; what was not drawn is listed.
            state = endPictures(state, s.production.subjects);
            if (reply.next !== decides)
              state.lanes = {
                ...state.lanes,
                held: state.lanes.held ?? { reply, pending: state.pending },
              };
            // Later results must not hide it: the Manager reads it with its next decision.
            if (refusal)
              state.lanes = {
                ...state.lanes,
                refused: state.lanes.refused ?? {
                  refusal,
                  lastResult: state.lastResult ?? null,
                },
              };
            state = { ...state, pending: null };
            reply = { next: decides };
            refusal = null;
          }
          if (
            reply.next !== decides ||
            !queuedPictures() ||
            // A Manager without lanes that finishes another's draws one by one.
            lanesOf(state).filter((item) => !item.kept).length >=
              Math.max(1, laneCount())
          )
            break;
          // An exchange that took in no result starts one picture whatever the time, so
          // going round `again` always gets further.
          const first =
            !taken &&
            !sizing.depth &&
            !lanesOf(state).some((item) => !item.kept);
          const before = queuedPictures();
          if (overBudget() && !first) break;
          await nextPicture(first);
          if (queuedPictures() === before) break;
        }
        // A step that runs alone (no lane was free): the lanes wait for its result.
        if (reply.next !== decides) return;
        const open = lanesOf(state).filter((item) => item.open);
        const left = lanesOf(state).filter((item) => !item.open && !item.kept);
        // A round that is full runs before more results are taken in.
        const full = open.length >= Math.max(1, laneCount());
        if (left.length && !full && !sizing.lastLevel && !overBudget())
          reply = { next: "continue", request: await nextLane(left) };
        else if (open.length) {
          state.laneUse = {
            runId: authorized._id,
            nodes: laneNodes() + laneExtra(open.length),
          };
          reply = { next: "lanes-" + open.length };
        } else if ((left.length || queuedPictures()) && request.lanes)
          reply = { next: "again" };
        else if (!left.length) {
          const { held, refused } = state.lanes;
          const kept = lanesOf(state);
          state = { ...state };
          delete state.lanes;
          if (kept.length) state.lanes = { items: kept };
          if (isObj(held)) {
            reply = held.reply;
            state.pending = held.pending;
          }
          if (isObj(refused)) {
            refusal = refused.refusal;
            state.lastResult = refused.lastResult;
          }
        }
      }
      /** The lane to take in next: passing results first, so what the Manager must act on
       * is the checkpoint's last result. */
      async function nextLane(left: Lane[]) {
        const ids = left.map((item) => String(item.pending.callId));
        if (ids.length === 1) return ids[0];
        const rows = await bound
          .collection<WorkV2>("bookletWork")
          .find(
            { ownerId: actor.uid, productionId: p._id, callId: { $in: ids } },
            { projection: { callId: 1, status: 1, resultPayload: 1 } },
          )
          .toArray();
        const good = (callId: string) => {
          const row = rows.find((entry) => entry.callId === callId);
          return (
            row?.status === "succeeded" &&
            !/"disposition":"(?!pass")/.test(JSON.stringify(row.resultPayload))
          );
        };
        return ids.find(good) ?? ids[0];
      }
      /** Why a child's reply with its originals would be over the call's limits, or null. */
      function childTooLarge(next: string, text: string, fence: number) {
        const references = bookletReferencesV2Schema.safeParse(
          (safeJson(text) as Obj | undefined)?.references ?? [],
        );
        return overLimit(
          {
            ...pauseReply("", "", p.version, fence),
            next,
            request: text,
            result: "",
            view: "",
            carry: childCarry(text, fence),
          },
          references.success
            ? references.data.reduce(
                (sum, ref) => sum + pictureBytes(ref.bytes),
                0,
              )
            : 0,
          context,
        );
      }

      async function workRow(callId: string) {
        return bound
          .collection<WorkV2>("bookletWork")
          .findOne({ ownerId: actor.uid, productionId: p._id, callId });
      }

      /**
       * Commitment 2 (S3, D14): a final result is saved and reviewed, and a passing review
       * is accepted, without another decision. A picture's Prepare goes on to its Generate.
       */
      async function afterResult(row: WorkV2, info: Obj, index: number) {
        if (
          ++steps > chainSteps ||
          !["succeeded", "partial"].includes(row.status)
        )
          return;
        if (isObj(info.review)) return reviewed(row, info.review, index);
        // A review the Manager sent: record it; the Manager decides on acceptance.
        if (row.service === "quality-reviewer")
          return reviewed(row, null, index);
        if (row.service === "image-executor" && row.operation === "prepare")
          return generate(row, index);
        // A specialist that only asked for input made nothing to save; its childResult
        // outcome hands the request to the Manager, not a refused save (#64, P7 real journey 1).
        if (onlyAskedForInput(row.resultPayload)) return;
        // Saving one part beside one the checks refused changes the next request, so a repeat
        // was never seen as one and was paid for again and again: the Manager decides (#251).
        // Only here: elsewhere the good parts are saved, as before.
        if (
          ["cast", "locations"].includes(row.operation) &&
          namedBeyondRevision(row.resultPayload)
        )
          return;
        // A new character or place is indexed before its cast is saved, or the roster naming
        // it is refused. The Manager does that for the first cast; for one made again it is
        // told to revise the roster first, so the app does (#251).
        const added = newSubjects(row, s.production.subjects);
        const addedTargets: string[] = [];
        if (added.size) {
          const kind = row.operation === "cast" ? "character" : "location";
          const known = s.production.subjects.filter((x) => x.kind === kind);
          const limit =
            p.creativeConfigSnapshot[
              kind === "character" ? "maxCharacters" : "maxLocations"
            ];
          if (
            known.length + added.size > limit ||
            !known.some((x) =>
              x.artifacts.some(
                (a) => a.kind === "description" && a.currentRevisionId,
              ),
            )
          )
            return;
          const artifacts = [...added.keys()].map((subjectId) => ({
            subjectId,
            artifactId: subjectId.slice(0, 116) + "-description",
            kind: "description",
          }));
          await run(
            "index",
            {
              subjects: [...added].map(([id, label]) => ({
                id,
                kind,
                label,
                pageRole: null,
              })),
              artifacts,
            },
            index,
          );
          addedTargets.push(...artifacts.map((a) => a.artifactId));
          await refresh();
        }
        const revisions: Obj[] = [];
        if (row.service === "image-executor") {
          const output = z
            .object({
              items: z
                .array(
                  z.object({ outputs: z.array(z.object({ outputKey: id })) }),
                )
                .length(1),
            })
            .safeParse(row.resultPayload);
          const first = output.success
            ? output.data.items[0].outputs[0]
            : undefined;
          const assetId =
            first &&
            fingerprint([actor.uid, p._id, row.callId, first.outputKey, null]);
          const asset = assetId
            ? await bound.collection("bookletAssets").findOne({
                _id: assetId as never,
                ownerId: actor.uid,
                productionId: p._id,
                state: "ready",
                originalAssetId: null,
              })
            : null;
          if (!asset && sizing.retentionFailure) {
            // The store refused the picture itself: pause with the cause, and leave the
            // next Run to the Manager. Trying the same picture again would refuse again.
            reply = {
              next: "pause",
              reason:
                "A finished picture could not be kept: " +
                sizing.retentionFailure +
                " Continue the booklet to try again.",
              code: "retention_failed",
            };
            return;
          }
          if (!asset && taken) {
            // K12: one more try in this Run, then the next Run's.
            if (taken.tried)
              reply = {
                next: "pause",
                reason:
                  "A finished picture could not be kept. Continue the booklet to try again.",
                code: "retention_failed",
              };
            legs.stored?.delete(row.callId);
            giveBack({
              ...taken,
              open: false,
              ...(taken.tried ? { kept: true } : { tried: true }),
            });
            return;
          }
          if (!asset) {
            // Its original is not stored yet: end this transaction and store it first.
            state = {
              ...state,
              pending: {
                action: "image-executor",
                callId: row.callId,
                requestHash: row.requestHash,
                invocationId: null,
                final: true,
              },
            };
            reply = { next: "continue", request: row.callId };
            return;
          }
          // K12: the Manager saved this late picture itself; it has its review or its own
          // decision already, and a second review would be paid again.
          if (
            taken &&
            (await bound.collection("bookletRevisions").findOne(
              {
                ownerId: actor.uid,
                productionId: p._id,
                "provenance.operationId": row.callId,
              },
              { projection: { _id: 1 } },
            ))
          )
            return;
          const target = row.targetIds[0];
          await refresh();
          const kind = artifactOf(target)?.kind;
          const identity = {
            assetId: String(asset._id),
            sha256: String(asset.sha256),
          };
          const saved = await run(
            "save_revision",
            {
              artifactId: target,
              content: { kind, asset: identity },
              assets: [identity],
              sources: row.sources,
              evidence: row.evidenceIds,
              mutationKey: fingerprint([
                "exchange-picture",
                row.callId,
                first!.outputKey,
              ]),
            },
            index,
          );
          state = consumeSuccess(
            state,
            "save_revision",
            { artifactId: target },
            saved,
            saved,
          );
          outcomes.push({
            action: "chain:save_revision",
            status: "ok",
            result: saved as never,
          });
          // The exact request this picture was drawn from, for a second check (D5).
          const prepared = (row.requestPayload as Obj | undefined)?.items?.[0]
            ?.input?.prepared;
          revisions.push({
            ...saved,
            artifactId: target,
            ...(isObj(prepared) ? { prepared } : {}),
          });
        } else
          for (const target of [...row.targetIds, ...addedTargets]) {
            await refresh();
            if (!artifactOf(target)) continue;
            // Its own item asked for input or failed, and made nothing: there is nothing to
            // save for it, and a refused save would undo its siblings' (#251). Any other
            // save that is refused, of an item that succeeded, is still reported.
            const owner = s.production.subjects.find((subject) =>
              subject.artifacts.some((artifact) => artifact.id === target),
            );
            if (
              owner &&
              askedForInputAbout(row, [owner.id], { orFailed: true })
            )
              continue;
            // Never described yet and left out: there is nothing to save or to keep.
            if (
              owner &&
              owner.kind !== "book" &&
              !artifactOf(target)?.currentRevisionId &&
              leftOutOfWhole(row, owner.id)
            )
              continue;
            const saved = await run(
              "save_revision",
              { artifactId: target, content: { callId: row.callId } },
              index,
            );
            state = consumeSuccess(
              state,
              "save_revision",
              { artifactId: target },
              saved,
              saved,
            );
            outcomes.push({
              action: "chain:save_revision",
              status: "ok",
              result: saved as never,
            });
            revisions.push({ ...saved, artifactId: target });
          }
        if (revisions.length) await review(revisions, index);
      }
      function artifactOf(artifactId: string) {
        for (const subject of s.production.subjects)
          for (const artifact of subject.artifacts)
            if (artifact.id === artifactId) return artifact;
        return undefined;
      }
      /** The Generate whose picture was lost for this Prepare's one target, and its Prepare. */
      async function lostGenerate(args: Obj) {
        const registration = isObj(args.registration) ? args.registration : {};
        // The registered targets, as the app completed them.
        const targets: unknown[] = Array.isArray(registration.targets)
          ? registration.targets
          : [];
        if (targets.length !== 1 || typeof targets[0] !== "string") return null;
        const rows = await bound
          .collection<WorkV2>("bookletWork")
          .find({
            ownerId: actor.uid,
            productionId: p._id,
            service: "image-executor",
            targetIds: targets,
          })
          .sort({ updatedAt: -1 })
          .toArray();
        // The newest picture work for the target: a later Prepare or Generate stands.
        const failed = rows[0];
        if (
          failed?.operation !== "generate" ||
          failed.status !== "failed" ||
          failed.failureReason !== lostPicture.reason
        )
          return null;
        let root = failed;
        for (let hop = 0; root.retryOf && hop < rows.length; hop++) {
          const before = rows.find((row) => row.callId === root.retryOf);
          if (!before) return null;
          root = before;
        }
        const prepare = rows.find(
          (row) =>
            row.operation === "prepare" &&
            row.status === "succeeded" &&
            fingerprint(["exchange-generate", row.callId]) === root.callId,
        );
        if (!prepare) return null;
        // Only the same task is the lost picture's: a revision or correction the Manager
        // sends now is new work, registered as any other. Changed sources of the same
        // task still draw the paid, lost preparation again.
        const before = isObj(prepare.requestPayload)
          ? (prepare.requestPayload as Obj)
          : {};
        const task = (request: Obj, correction: unknown) =>
          canonical([
            request.intent ?? null,
            (Array.isArray(request.items) ? request.items : [])
              .filter(isObj)
              .map((item: Obj) => item.feedback ?? null),
            isObj(correction) ? (correction.findingIds ?? null) : null,
          ]);
        return task(args, registration.correction) ===
          task(before, prepare.correction)
          ? { failed, prepare }
          : null;
      }

      /** A Prepare's final request goes on to its Generate under its own callId. */
      async function generate(
        prepare: WorkV2,
        index: number,
        retryOf?: WorkV2,
      ) {
        const result = z
          .object({
            items: z
              .array(z.object({ prepared: z.record(z.string(), z.json()) }))
              .length(1),
          })
          .safeParse(prepare.resultPayload);
        const asked = z
          .record(z.string(), z.json())
          .safeParse(prepare.requestPayload);
        if (!result.success || !asked.success) return;
        const request = asked.data as Obj;
        // A revise keeps its item's target, baseline and feedback: the Generate is the same
        // revision, and its work check requires them (P7 real journey 3).
        const first: Obj = request.items?.[0] ?? {};
        // Only a revise: a create Generate keeps the request identity it always had.
        const kept = Object.fromEntries(
          (request.intent === "revise"
            ? ["targetId", "targetIds", "baseline", "feedback"]
            : []
          )
            .filter((key) => first[key] !== undefined)
            .map((key) => [key, first[key]]),
        );
        const child = {
          ...request,
          // A retry is new work of the same action: its own call, naming the one it retries.
          invocationId: retryOf
            ? fingerprint([
                "exchange-generate-retry-invocation",
                retryOf.callId,
              ])
            : fingerprint(["exchange-generate-invocation", prepare.callId]),
          callId: retryOf
            ? fingerprint(["exchange-generate-retry", retryOf.callId])
            : fingerprint(["exchange-generate", prepare.callId]),
          operation: "generate",
          items: [
            {
              itemId: first.itemId ?? "item-1",
              ...kept,
              input: { prepared: result.data.items[0].prepared },
            },
          ],
        };
        // A corrected preparation's Generate is the same correction (real journey 2).
        await start(
          child,
          prepare.targetIds,
          { final: true },
          index,
          // Its task is the Generate's: the root names that operation, as registration checks.
          {
            ...(retryOf ? { retryOf: retryOf.callId } : {}),
            ...(prepare.correction
              ? {
                  correction: {
                    rootId: correctionRootOf(
                      s.production._id,
                      {
                        service: "image-executor",
                        operation: "generate",
                        targetIds: prepare.targetIds,
                      },
                      s.production.revisionChargeId ?? "platform",
                    ),
                    family: prepare.correction.family,
                    findingIds: prepare.correction.findingIds,
                  },
                }
              : {}),
          },
        );
      }
      /**
       * Review saved revisions: a picture alone, or up to `reviewBatch.items` texts or
       * specifications of one operation in one call, one item per revision (K9). The
       * others wait in the review's queue.
       */
      async function review(queue: Obj[], index: number) {
        const [next, ...rest] = queue;
        const revision = await bookletRepositoryV2(bound, actor).getRevision(
          p._id,
          next.revisionId,
        );
        const image =
          revision.kind === "reference" || revision.kind === "page-image";
        const operationOf = (kind: string) =>
          textKinds.includes(kind) ? "text" : "specification";
        const operation = image ? "image" : operationOf(revision.kind);
        // A text or specification without pictures is reviewed with the queued versions of
        // the same operation, in queue order (K9); any other version is reviewed alone.
        if (!image && !revision.assets.length) {
          const wanted = rest
            .filter((entry) => {
              const kind = artifactOf(String(entry.artifactId))?.kind;
              return (
                kind !== undefined &&
                kind !== "reference" &&
                kind !== "page-image" &&
                operationOf(kind) === operation
              );
            })
            .slice(0, reviewBatch.items - 1);
          let batch: RevisionV2[] = [revision];
          if (wanted.length) {
            // One command for the batch's versions and one for what they cite; each is
            // then read from the exchange's memo, by the registration's source check too.
            const rows = await readImmutables<RevisionV2>(
              bound,
              "bookletRevisions",
              actor.uid,
              wanted.map((entry) => String(entry.revisionId)),
            );
            for (const entry of wanted) {
              const row = rows.find(
                (row) =>
                  row._id === entry.revisionId &&
                  row.productionId === p._id &&
                  row.artifactId === entry.artifactId &&
                  !row.assets.length,
              );
              if (row) batch.push(row);
            }
            const cited =
              batch.length > 1
                ? await readImmutables<RevisionV2>(
                    bound,
                    "bookletRevisions",
                    actor.uid,
                    [
                      ...new Set(
                        sharedSources(batch).map((source) => source.revisionId),
                      ),
                    ],
                  )
                : [];
            // A request over the child's capacity gives its last version back to the queue.
            const bytes = (versions: RevisionV2[]) =>
              Buffer.byteLength(
                JSON.stringify([
                  versions.map((v) => v.content),
                  sharedSources(versions).map(
                    (source) =>
                      cited.find((row) => row._id === source.revisionId)
                        ?.content ?? null,
                  ),
                ]),
              );
            while (batch.length > 1 && bytes(batch) > reviewBatch.bytes)
              batch = batch.slice(0, -1);
          }
          const taken = new Set(batch.map((v) => v._id));
          return reviewTexts(
            batch,
            operation,
            rest.filter((entry) => !taken.has(String(entry.revisionId))),
            index,
          );
        }
        // A picture is judged beside the reference pictures it was made from: its cited
        // character and location references follow its own originals (real journey 2: the
        // cover review was inconclusive without them). Only its own originals are reviewed.
        // A corrected picture cites its own earlier version as the finding's baseline; an
        // image review judges only this version, so the baseline is left to the correction
        // review (its originals would otherwise be selected but never reviewed).
        const sources = revision.sources.filter(
          (source) =>
            source.revisionId !== revision._id &&
            !(image && source.artifactId === revision.artifactId),
        );
        const cited = image ? sources.map((source) => source.revisionId) : [];
        // Sequential: `bound` is one transaction session, which takes one operation at a time.
        const attempt = (await earlierReviews([revision.contentHash])) + 1;
        // The save just before read these versions: they are not read again.
        const referenceRevisions = (
          await readImmutables<RevisionV2>(
            bound,
            "bookletRevisions",
            actor.uid,
            cited,
          )
        ).filter((row) => row.kind === "reference");
        const own = revision.assets.map((asset) => asset.assetId);
        const beside = cited
          .flatMap(
            (id) =>
              referenceRevisions
                .find((row) => row._id === id)
                ?.assets.map((asset) => asset.assetId) ?? [],
          )
          .filter((assetId, i, all) => all.indexOf(assetId) === i)
          .filter((assetId) => !own.includes(assetId));
        const rows =
          own.length || beside.length
            ? await bound
                .collection<{ _id: string; bytes: number; sha256: string }>(
                  "bookletAssets",
                )
                .find(
                  { _id: { $in: [...own, ...beside] }, ownerId: actor.uid },
                  { projection: { bytes: 1, sha256: 1 } },
                )
                .toArray()
            : [];
        const reference = (assetId: string) => {
          const row = rows.find((r) => r._id === assetId);
          return row
            ? {
                assetId,
                sha256: String(row.sha256),
                bytes: Number(row.bytes),
              }
            : null;
        };
        const reviewed = own.map(reference).filter((r) => r !== null);
        const references: Obj[] = [
          ...reviewed,
          ...beside.map(reference).filter((r) => r !== null),
        ];
        const scope = {
          targetIds: [revision.artifactId],
          targetHash: revision.contentHash,
          referencePositions: reviewed.map((_, position) => position),
          continuityPairs: [],
        };
        // D5, D15: with two checks, and fewer than two pictures discarded, the same call also
        // checks the picture's exact request. Both items are image assessments of this version;
        // the request item carries `prepared`, so its assessment carries the request's hash.
        const two =
          image &&
          isObj(next.prepared) &&
          s.production.imageChecks === 2 &&
          s.production.discardedImages + discarded < discardCap;
        const child = {
          contractVersion: 2,
          invocationId: fingerprint([
            "exchange-review-invocation",
            revision._id,
            attempt,
          ]),
          callId: fingerprint(["exchange-review", revision._id, attempt]),
          service: "quality-reviewer",
          operation,
          intent: "create",
          items: [
            { itemId: "review", input: scope },
            ...(two
              ? [
                  {
                    itemId: "request",
                    input: { ...scope, prepared: next.prepared },
                  },
                ]
              : []),
          ],
          sources: [
            {
              artifactId: revision.artifactId,
              revisionId: revision._id,
              contentHash: revision.contentHash,
            },
            ...sources,
          ],
          references,
          // A repeat review of the same version carries the attempt marker (commitment 2);
          // `checks` tells the reviewer to run its two branches.
          constraints: {
            ...reviewFacts(s.production as Obj),
            ...(attempt > 1 ? { attempt } : {}),
            ...(two ? { checks: 2 } : {}),
          },
        };
        await start(
          child,
          [revision.artifactId],
          {
            review: {
              revisionId: revision._id,
              contentHash: revision.contentHash,
              artifactId: revision.artifactId,
              assetIds: revision.assets.map((asset) => asset.assetId),
              queue: rest,
            },
          },
          index,
        );
      }
      /** The sources a batch cites beside its own versions: each once, in order. */
      function sharedSources(versions: RevisionV2[]) {
        const own = new Set(versions.map((v) => v._id));
        // An earlier version with the same content as a reviewed one (a correction's
        // baseline it left unchanged) would make that version's target ambiguous.
        const same = new Set(
          versions.map((v) => canonical([v.artifactId, v.contentHash])),
        );
        const seen = new Set<string>();
        return versions
          .flatMap((v) => v.sources)
          .filter((source) => {
            const key = canonical([
              source.artifactId,
              source.revisionId,
              source.contentHash,
            ]);
            if (
              own.has(source.revisionId) ||
              same.has(canonical([source.artifactId, source.contentHash])) ||
              seen.has(key)
            )
              return false;
            seen.add(key);
            return true;
          });
      }
      /**
       * The most earlier reviews of any one of these versions, in one read: a single review
       * keeps its scope's hash, and a batch names each version in its request's items (K9).
       * A batch's attempt is that of its most reviewed version, counted per version.
       */
      async function earlierReviews(hashes: string[]) {
        const rows = await bound
          .collection("bookletWork")
          .find(
            {
              ownerId: actor.uid,
              productionId: p._id,
              service: "quality-reviewer",
              $or: [
                { "reviewScope.targetHash": { $in: hashes } },
                { "requestPayload.items.input.targetHash": { $in: hashes } },
              ],
            },
            {
              projection: {
                "reviewScope.targetHash": 1,
                "requestPayload.items.input.targetHash": 1,
              },
            },
          )
          .toArray();
        const counts = hashes.map(
          (hash) =>
            rows.filter((row) => {
              const items = (row.requestPayload as Obj | undefined)?.items;
              return (
                (row.reviewScope as Obj | undefined)?.targetHash === hash ||
                (Array.isArray(items) &&
                  items.some(
                    (item) => isObj(item) && item.input?.targetHash === hash,
                  ))
              );
            }).length,
        );
        return Math.max(0, ...counts);
      }
      /** One review call for one to four texts or specifications, one item per version (K9). */
      async function reviewTexts(
        batch: RevisionV2[],
        operation: string,
        queue: Obj[],
        index: number,
      ) {
        const attempt =
          (await earlierReviews(batch.map((v) => v.contentHash))) + 1;
        const single = batch.length === 1;
        // One item keeps the identity a single review always had, so a retry finds its work.
        const ids = batch.map((v) => v._id);
        const items = batch.map((v, n) => ({
          itemId: single ? "review" : "review-" + (n + 1),
          input: {
            targetIds: [v.artifactId],
            targetHash: v.contentHash,
            referencePositions: [],
            continuityPairs: [],
          },
        }));
        const child = {
          contractVersion: 2,
          invocationId: fingerprint([
            "exchange-review-invocation",
            ...ids,
            attempt,
          ]),
          callId: fingerprint(["exchange-review", ...ids, attempt]),
          service: "quality-reviewer",
          operation,
          intent: "create",
          items,
          // Each version first, then what they cite, each once.
          sources: [
            ...batch.map((v) => ({
              artifactId: v.artifactId,
              revisionId: v._id,
              contentHash: v.contentHash,
            })),
            ...sharedSources(batch),
          ],
          references: [],
          // A repeat review of a version carries the attempt marker (commitment 2).
          constraints: {
            ...reviewFacts(s.production as Obj),
            ...(attempt > 1 ? { attempt } : {}),
          },
        };
        await start(
          child,
          batch.map((v) => v.artifactId),
          {
            review: {
              items: batch.map((v, n) => ({
                itemId: items[n].itemId,
                revisionId: v._id,
                contentHash: v.contentHash,
                artifactId: v.artifactId,
                assetIds: v.assets.map((asset) => asset.assetId),
              })),
              queue,
            },
          },
          index,
        );
      }
      /**
       * A review's result: record each assessment, and accept a version on a complete pass.
       * In a batch (K9) each item is its own version: each passing one is accepted, and the
       * queue goes on only when all passed.
       */
      async function reviewed(row: WorkV2, info: Obj | null, index: number) {
        // Parsed as leniently as before two checks: proposals are read only for a two-check review.
        const items = z
          .object({
            items: z.array(
              z.object({
                itemId: id,
                status: z.string(),
                proposals: z.unknown(),
              }),
            ),
          })
          .safeParse(row.resultPayload);
        const asked = requestCheck(row);
        /** The disposition of an item's only proposal, when it has exactly one. */
        const verdict = (item: { proposals: unknown }) =>
          Array.isArray(item.proposals) &&
          item.proposals.length === 1 &&
          isObj(item.proposals[0]) &&
          isObj(item.proposals[0].content)
            ? item.proposals[0].content.disposition
            : undefined;
        // Two checks pass only together: when either fails or is inconclusive, neither passing
        // check is recorded (the repository refuses it too), so the version never shows a pass.
        const together =
          items.success &&
          items.data.items.every(
            (item) => item.status === "succeeded" && verdict(item) === "pass",
          );
        let passed =
          items.success &&
          (asked
            ? together
            : items.data.items.some((item) => item.status === "succeeded"));
        // The request check is recorded first: when it discards the picture, the picture's own
        // assessment is not recorded, so a discarded version can never show a passing review.
        const ordered = items.success
          ? [...items.data.items].sort(
              (a, b) => Number(b.itemId === asked) - Number(a.itemId === asked),
            )
          : [];
        let discard = false;
        /** Each recorded item's complete pass, by itemId. */
        const passes = new Map<string, boolean>();
        for (const item of ordered) {
          if (item.status !== "succeeded" || discard) continue;
          if (asked && !together && verdict(item) === "pass") continue;
          const recorded = await run(
            "record_assessment",
            { callId: row.callId, itemId: item.itemId },
            index,
          );
          state = consumeSuccess(
            state,
            "record_assessment",
            { callId: row.callId },
            recorded,
            recorded,
          );
          outcomes.push({
            action: "chain:record_assessment",
            status: "ok",
            result: recorded as never,
          });
          const assessment = await readImmutable<AssessmentV2>(
            bound,
            "bookletAssessments",
            actor.uid,
            recorded.assessmentId as string,
          );
          const pass =
            assessment?.assessment?.disposition === "pass" &&
            assessment.complete === true;
          passes.set(item.itemId, pass);
          if (!pass) passed = false;
          // D15: a request check that asks for repair discards the picture, at most twice a booklet.
          // `two` sends the request check only below the cap, so this test holds for every request
          // check sent; it is repeated so a repair is never counted past the cap.
          if (
            item.itemId === asked &&
            assessment?.assessment?.disposition === "repair" &&
            s.production.discardedImages + discarded < discardCap
          )
            discard = true;
        }
        if (discard) {
          discarded++;
          outcomes.push({
            action: "chain:discard_image",
            status: "ok",
            result: { callId: row.callId },
          });
        }
        // K12: a picture that is not accepted stops the queued ones, not the other lanes.
        if (taken && !passed) state = endPictures(state, s.production.subjects);
        if (!info) return;
        const accept = async (version: Obj) => {
          const accepted = await run(
            "record_acceptance",
            {
              revisionId: version.revisionId,
              contentHash: version.contentHash,
              targetIds: [version.artifactId],
              assetIds: version.assetIds,
            },
            index,
          );
          state = consumeSuccess(
            state,
            "record_acceptance",
            { revisionId: version.revisionId },
            accepted,
            accepted,
          );
          // An accepted picture is drawn, however it was drawn (#455).
          state = withoutUndrawn(
            state,
            s.production.subjects
              .filter((subject) =>
                subject.artifacts.some(
                  (a) =>
                    a.id === version.artifactId &&
                    pictureKinds.includes(a.kind),
                ),
              )
              .map((subject) => subject.id),
          );
          outcomes.push({
            action: "chain:record_acceptance",
            status: "ok",
            result: accepted as never,
          });
        };
        if (Array.isArray(info.items)) {
          // A batch: an item that failed, was inconclusive or returned nothing leaves its
          // version, and the queue after it, to the Manager with the review in its context.
          for (const version of info.items.filter(isObj))
            if (passes.get(String(version.itemId)) === true)
              await accept(version);
            else passed = false;
        } else {
          // A failed or inconclusive review goes back to the Manager with the review in its context.
          if (!passed) return;
          await accept(info);
        }
        if (passed && Array.isArray(info.queue) && info.queue.length)
          await review(info.queue, index);
        // K11: an accepted picture starts the next one its decision queued.
        if (passed && row.operation === "image" && isObj(state.pictures)) {
          state = {
            ...state,
            pictures: { ...state.pictures, current: null, drawn: false },
          };
          // With lanes, the end of this exchange fills every free one.
          if (queuedPictures() && !isObj(state.lanes)) await nextPicture();
        }
      }
      /**
       * K11: the next picture of a prepare decision, through the same fill and checks as the
       * Manager's own prepare. A refusal, a pause or the time budget ends the queue, and
       * the Manager's context shows the pictures left undrawn.
       */
      /** `first`: the exchange has done nothing else yet, so time does not stop it (K12). */
      async function nextPicture(first = false) {
        if (refusal || reply.next !== decides) return;
        const waiting = state.pictures;
        // A queue belongs to the Run whose decision sent it: a result taken up by a later
        // Run (after a stop, a limit or a creator's change) starts no further picture.
        if ((state.pictures as Obj).runId !== authorized._id) {
          state = endPictures(state, s.production.subjects);
          return;
        }
        // Each queued picture runs under its own index, the same on a rerun: when the
        // app refuses its registration or dispatch, only that picture is refused, and the
        // result and acceptance of the one before it stand (K11 review F1).
        const index = queuedIndex - ++pictureStarts;
        const [entry, ...rest] = (state.pictures as Obj).queue as Obj[];
        const args = queuedPicture((state.pictures as Obj).shared, entry);
        state = {
          ...state,
          pictures: {
            ...(state.pictures as Obj),
            current: pictureTargets(args),
            drawn: false,
            queue: rest,
          },
        };
        if (refusedAt?.index === index) {
          ({ state, refusal } = refuse(state, "service", args, null, {
            appReason: refusedAt.reason,
          }));
          if (finishedWork.test(refusedAt.reason))
            state = notUndrawn(state, pictureTargets(args));
          refusal = { action: "chain:image-executor", reason: refusal!.reason };
          outcomes.push({ action: "chain:image-executor", status: "refused" });
          return;
        }
        // A queued picture is a chain start too: its leg counts before the budget check.
        leg();
        if (overBudget() && !first) {
          // K12: with lanes the picture goes back and waits for the next exchange.
          if (isObj(state.lanes)) {
            state = { ...state, pictures: waiting };
            return;
          }
          outcomes.push({
            action: "chain:image-executor",
            status: "skipped",
            result: {
              reason: "exchange time budget",
              targetIds: [args, ...rest].flatMap(pictureTargets),
            },
          });
          state = endPictures(state, s.production.subjects);
          return;
        }
        if (stale) await refresh();
        let filled: Obj;
        try {
          filled = await timed("fill", () =>
            fillAction(
              "service",
              { ...args },
              fillStore(bound, actor.uid, answeredProduction(), c),
            ),
          );
        } catch (error) {
          if (!(error instanceof FillRefusal)) throw error;
          ({ state, refusal } = refuse(state, "service", args, null, {
            appReason: error.message,
          }));
          refusal = { action: "chain:image-executor", reason: refusal!.reason };
          outcomes.push({ action: "chain:image-executor", status: "refused" });
          return;
        }
        filled.service = "image-executor";
        const lost = await lostGenerate(filled);
        if (lost) {
          outcomes.push({
            action: "chain:image-executor",
            status: "ok",
            result: { retryOf: lost.failed.callId },
          });
          await generate(lost.prepare, index, lost.failed);
          return;
        }
        context.phase?.("chainSteps", 1);
        c.checkpoint = state;
        const step = guardMain(c, {
          action: "image-executor",
          request_json: JSON.stringify(filled),
          reason: "Draw the next picture of the decision.",
        });
        if (step.action === "rejected") {
          ({ state, refusal } = refuse(
            state,
            String(step.request.action),
            step.request,
            step.checkpoint.state.pending,
            { rejected: step.reason },
          ));
          refusal = { action: "chain:image-executor", reason: refusal!.reason };
          outcomes.push({ action: "chain:image-executor", status: "refused" });
          return;
        }
        if (step.action === "pause") {
          state = step.checkpoint.state;
          reply = { next: "pause", reason: step.reason, code: step.code };
          outcomes.push({ action: "chain:image-executor", status: "ok" });
          return;
        }
        if (step.action === "wait") {
          state = { ...step.checkpoint.state };
          reply = { next: "wait", waitForm: step.waitForm };
          outcomes.push({ action: "chain:image-executor", status: "ok" });
          return;
        }
        await service(step, true, index, {}, "chain:image-executor");
      }
      /** Register and dispatch app-built work through the same checks as a Manager's service action. */
      async function start(
        child: Obj,
        targets: string[],
        extra: Obj,
        index: number,
        registration: Obj = {},
      ) {
        if (refusal || reply.next !== decides) return;
        context.phase?.("chainSteps", 1);
        leg();
        // A lane's result is taken in only inside the budget, and its check goes with it.
        if (child.operation !== "generate" && !taken && overBudget()) {
          // Saved versions wait for the Manager, which asks for their review next turn;
          // the outcome names every version this review and its queue would have covered.
          const queued =
            isObj(extra.review) && Array.isArray(extra.review.queue)
              ? extra.review.queue
                  .filter(isObj)
                  .map((next) => String(next.artifactId))
              : [];
          outcomes.push({
            action: "chain:" + child.service,
            status: "skipped",
            result: {
              reason: "exchange time budget",
              targetIds: [...targets, ...queued],
            },
          });
          return;
        }
        c.checkpoint = state;
        const step = guardMain(c, {
          action: String(child.service),
          request_json: JSON.stringify({
            ...child,
            registration: { ...registration, targets },
          }),
          reason: "Continue the chain after the previous result.",
        });
        if (step.action === "rejected") {
          ({ state, refusal } = refuse(
            state,
            String(step.request.action),
            step.request,
            step.checkpoint.state.pending,
            { rejected: step.reason },
          ));
          outcomes.push({
            action: "chain:" + child.service,
            status: "refused",
          });
          return;
        }
        if (step.action === "pause") {
          state = step.checkpoint.state;
          reply = { next: "pause", reason: step.reason, code: step.code };
          return;
        }
        await service(
          step,
          extra.final === true,
          index,
          omit(extra, ["final"]),
          "chain:" + child.service,
        );
      }

      if (isObj(state.lanes)) await followLanes();
      // K11: a queue goes on only along its own chain: a reply to the Manager, a pause,
      // a refusal, the last level of continuing or the time budget ends it, and the
      // context shows the pictures left undrawn. A "continue" past the budget is not
      // followed in this call (K11 review F2): the next exchange stores the original.
      // A picture outside a queue keeps its one continue, as before K11.
      legs.stop =
        reply.next === "continue" &&
        (sizing.lastLevel === true ||
          (isObj(state.pictures) && !isObj(state.lanes) && overBudget()));
      if (
        isObj(state.pictures) &&
        (refusal !== null ||
          !(
            (reply.next ?? decides).startsWith("child:") ||
            (reply.next ?? decides).startsWith("lanes-") ||
            reply.next === "again" ||
            (reply.next === "continue" && !legs.stop)
          ) ||
          (!state.pictures.current &&
            !(
              Array.isArray(state.pictures.queue) && state.pictures.queue.length
            )))
      )
        state = endPictures(state, s.production.subjects);
      state = fitCheckpoint(p.checkpointVersion, fence, state);
      const closed = await timed("close", () =>
        bookletRepositoryV2(bound, actor, undefined, {
          atomicMutations: true,
        }).closeExchange(p._id, {
          fence,
          expectedCheckpointVersion: s.production.checkpointVersion,
          state,
          ...(discarded ? { discarded } : {}),
        }),
      );
      const result: Stored = {
        next: reply.next ?? decides,
        version: closed.version,
        fence: closed.fence ?? fence + 1,
        // Plain JSON only: an undefined field would fail the reply schema outside the catch.
        outcomes: JSON.parse(JSON.stringify(outcomes)),
        refusal,
        request: reply.request ?? "",
        form: reply.form ?? "",
        waitForm: reply.waitForm ?? "",
        reason: reply.reason ?? "",
        code: reply.code ?? "",
      };
      if (result.next.startsWith("child:") || result.next === "ask") {
        // A dispatch's or a question's reply is known before the commit, a dispatch's
        // originals by their stored bytes. One over the limit rolls back: no paid call is
        // left waiting for a child the Manager never runs, no question shows that cannot
        // be answered, and the step can be sent again after Continue.
        const references =
          result.next === "ask"
            ? null
            : bookletReferencesV2Schema.safeParse(
                (safeJson(result.request) as Obj | undefined)?.references ?? [],
              );
        const pictures = references?.success
          ? references.data.reduce(
              (sum, ref) => sum + pictureBytes(ref.bytes),
              0,
            )
          : 0;
        // The reply as finish sends it, after the chain's earlier outcomes.
        const over = overLimit(
          {
            ...result,
            outcomes: [...sizing.prior, ...result.outcomes],
            model: managerModel(await sizing.setting, result.refusal !== null)
              .model,
            context: "",
            result: "",
            view: "",
            carry:
              result.next === "ask"
                ? askCarry(state, result.fence)
                : childCarry(result.request, result.fence),
          },
          pictures,
          context,
          // The question's context, read before the save, plus its turn, which the
          // checkpoint gains with this save (the form is about its size), plus a margin.
          result.next === "ask"
            ? (sizing.askBytes ?? 0) +
                (await savedContentsGrowth()) +
                Buffer.byteLength(JSON.stringify(result.form)) +
                1024
            : 0,
        );
        if (over) throw new ReplyTooLarge(over);
      }
      /** What this decision's own saves added to the question's `contents`, read in
       * this transaction, which sees them. Only a question decided with other actions
       * can have saved anything (#64 F3: `[save_revision, request_human]`). */
      async function savedContentsGrowth() {
        const others = (request.decision?.actions ?? []).some(
          (item) => !["request_human", "pause"].includes(item.action),
        );
        if (!others) return 0;
        const now = (await bound
          .collection("bookletProductions")
          .findOne({ _id: p._id as never, ownerId: p.ownerId })) as Obj | null;
        if (!now) return 0;
        const { contents } = managerView({
          contents: boundContents(
            currentArtifacts(now),
            await currentRevisions(bound, now),
          ).contents,
        });
        return Math.max(0, escapedBytes(contents) - (sizing.askContents ?? 0));
      }
      await receipts.insertOne({
        _id: key,
        ownerId: actor.uid,
        productionId: p._id,
        inputHash,
        result,
        scope: "exchange-v2:" + p._id,
        key: String(request.fence ?? "first") + ":" + authorized._id,
        createdAt: new Date(),
      } as never);
      return done(result);
    });
  }

  function contextText(facts: Obj, documents: Obj) {
    return managerContext({ ...facts, ...documents });
  }

  /** The context a decision reads: the shared facts and the production's documents. */
  async function decisionContext(
    production: Obj,
    outside: (production: Obj) => Scope,
    known?: Obj,
  ) {
    const [facts, documents] = await Promise.all([
      known ??
        (deps.effects.context(
          { aiModeProtocol: 1 },
          outside(production),
        ) as Promise<Obj>),
      documentFacts(outside(production).db, production),
    ]);
    return contextText(facts, documents);
  }

  /** After the commit: the context for a decision and the next child's originals. */
  async function finish(
    stored: Stored,
    production: Obj,
    outside: (production: Obj) => Scope,
    context: ToolContext,
    setting: ManagerModel,
    executionReady: string | undefined,
    retained: NonNullable<Scope["retained"]>,
    /** K12: the Manager's lanes, which every next exchange is told of. */
    lanes: number | undefined,
  ) {
    const model = managerModel(setting, stored.refusal !== null);
    const decide = stored.next === decides;
    let reply: ExchangeReply = {
      ...stored,
      ...(decide ? { next: model.next } : {}),
      model: model.model,
      context: "",
      carry: "",
      result: "",
      view: "",
    };
    let attached: { data: Uint8Array; mimeType: string }[] = [];
    // A decision reads the context, and so does the decision after a question's answer.
    if (reply.next === "ask")
      reply = {
        ...reply,
        context: await decisionContext(production, outside, undefined),
      };
    if (decide) {
      const [facts, documents] = await Promise.all([
        deps.effects.context(
          { aiModeProtocol: 1 },
          outside(production),
        ) as Promise<Obj>,
        documentFacts(outside(production).db, production),
      ]);
      // The facts node's gate: reason only while activation, usage, cancellation and the lease allow it.
      // Package 0.4.0 passes its execution_ready variable; a direct call without it is not gated by it.
      const canReason = facts.usage?.canReason ?? facts.usage?.canDispatch;
      const completed = facts.state === "completed";
      if (
        decide &&
        (completed ||
          !canReason ||
          facts.cancelled ||
          facts.leaseHeld ||
          (executionReady !== undefined && executionReady !== "true"))
      )
        reply = {
          ...reply,
          next: "pause",
          code: completed ? "completed" : "usage_gate",
          reason: completed
            ? "The booklet is complete."
            : "The booklet manager cannot take another step now: its calls, spending, limits, AI mode or cancellation do not allow it. Continue the booklet once that changes.",
          // Revision 29's facts node: report a committed completion, or the gate.
          result: JSON.stringify(
            completed
              ? {
                  status: "complete",
                  lastAction: "complete",
                  checkpointVersion: facts.checkpointVersion,
                }
              : {
                  status: "partial",
                  reason: "activation_or_usage_or_cancellation_gate",
                  checkpointVersion: facts.checkpointVersion,
                  // The usage reason as data, for the book page's message (K1): a
                  // gate the usage itself closed names it; other gates add nothing.
                  ...(!canReason && usageReasonName(facts.usage?.reason)
                    ? {
                        code: "usage_gate",
                        usageReason: usageReasonName(facts.usage?.reason),
                      }
                    : {}),
                },
          ),
        };
      else
        reply = {
          ...reply,
          context: contextText(facts, documents),
        };
    }
    // What the next exchange is sent, after the branch the reply names; nothing when the loop ends.
    const fence = reply.fence ?? undefined;
    const checkpoint = isObj(production.checkpoint)
      ? production.checkpoint
      : {};
    if (reply.next === "pause")
      reply.result ||= pauseResult(
        reply.reason,
        reply.code,
        (
          stored.outcomes.find((o) => o.action === "pause")?.result as
            Obj | undefined
        )?.cause,
      );
    else if (reply.next === "finish")
      reply.result = JSON.stringify({
        status: "complete",
        lastAction: "complete",
        checkpointVersion: production.checkpointVersion,
      });
    if (reply.next === "pause" || reply.next === "finish")
      reply.view = creatorView(reply.result);
    else if (reply.next.startsWith("child:"))
      reply.carry = childCarry(reply.request, fence);
    else if (reply.next === "ask") reply.carry = askCarry(checkpoint, fence);
    else if (reply.next.startsWith("lanes-") || reply.next === "again") {
      const [first] = lanesOf(checkpoint).filter((item) => !item.kept);
      reply.carry = JSON.stringify({
        ...(first
          ? { childResult: { callId: String(first.pending.callId) } }
          : {}),
        ...(reply.next === "again" ? { again: true } : {}),
        fence,
      });
    } else reply.carry = JSON.stringify({ fence });
    if (lanes)
      reply.carry = JSON.stringify({
        ...JSON.parse(reply.carry || "{}"),
        lanes,
      });
    if (reply.next.startsWith("child:") && reply.request) {
      const child = JSON.parse(reply.request) as Obj;
      const references = bookletReferencesV2Schema.safeParse(
        child.references ?? [],
      );
      if (references.success && references.data.length) {
        const media = bookletMedia(
          exchangeCallDb(deps.getDb()),
          outside(production).actor,
          {
            documentVersion: 2,
            maxBytes: 8 * 1024 * 1024,
          },
        );
        // Outside the exchange transaction, so the originals are read side by side; each
        // read keeps its own access check and recheck, and the order is the request's.
        context.signal.throwIfAborted();
        // An original this exchange just stored is attached from memory (its bytes were
        // hashed when stored); the others are read, each with its own access check.
        const originals = await Promise.all(
          references.data.map((ref) => {
            const kept = retained.get(ref.assetId);
            return kept
              ? {
                  bytes: kept.data,
                  asset: {
                    originalAssetId: undefined,
                    sha256: kept.sha256,
                    bytes: kept.bytes,
                    mime: kept.mime,
                  },
                }
              : media.read(String(production._id), ref.assetId);
          }),
        );
        context.signal.throwIfAborted();
        for (const [index, ref] of references.data.entries()) {
          const original = originals[index];
          if (
            original.asset.originalAssetId ||
            original.asset.sha256 !== ref.sha256 ||
            original.asset.bytes !== ref.bytes
          )
            throw bookletConflict(
              "Retain the original again: its stored identity differs from the request's.",
            );
          attached.push({
            data: original.bytes,
            mimeType: original.asset.mime,
          });
        }
      }
    }
    if (JSON.stringify(reply).includes(outside({}).secret)) {
      reply = pauseReply(
        "Private Run context cannot be returned.",
        "invalid_request",
        reply.version,
        reply.fence,
      );
      attached = [];
    }
    return { reply, images: attached };
  }

  /**
   * What revision 29's Manager read with read_document, which has no exchange action: the
   * brief and configuration, each artifact's current content, the latest work result, the
   * latest picture request's settings and a new paid version's predecessor index
   * (plan, checkpoint 3: "the context carries their facts"). At most four reads, outside the
   * transaction and in parallel, each only when it has something to find; contents past the bound are named, not sent.
   */
  /** The production's artifacts that have a current revision. */
  function currentArtifacts(production: Obj) {
    return (Array.isArray(production.subjects) ? production.subjects : [])
      .flatMap(
        (subject: Obj) =>
          (Array.isArray(subject.artifacts) ? subject.artifacts : []) as Obj[],
      )
      .filter((artifact) => typeof artifact.currentRevisionId === "string");
  }
  /** The current revisions' contents, by revision ID: one read, safe in a session. */
  async function currentRevisions(db: Db, production: Obj) {
    const current = currentArtifacts(production);
    const rows = current.length
      ? await db
          .collection("bookletRevisions")
          .find(
            {
              ownerId: production.ownerId,
              productionId: production._id,
              documentVersion: 2,
              _id: { $in: current.map((a) => a.currentRevisionId) as never[] },
            },
            { projection: { _id: 1, content: 1, "provenance.operationId": 1 } },
          )
          .toArray()
      : [];
    const byId = new Map(rows.map((row) => [String(row._id), row.content]));
    // The work each current revision was saved from: its proposal need not be sent again.
    return Object.assign(byId, {
      origins: new Set(
        rows.map((row) => String(row.provenance?.operationId ?? "")),
      ),
    });
  }
  async function documentFacts(db: Db, production: Obj) {
    const artifacts = (
      Array.isArray(production.subjects) ? production.subjects : []
    ).flatMap(
      (subject: Obj) =>
        (Array.isArray(subject.artifacts) ? subject.artifacts : []) as Obj[],
    );
    const last =
      isObj(production.checkpoint) && isObj(production.checkpoint.lastResult)
        ? production.checkpoint.lastResult
        : {};
    const work =
      isObj(last.document) &&
      last.document.kind === "work" &&
      typeof last.document.id === "string"
        ? last.document.id
        : null;
    const owner = {
      ownerId: production.ownerId,
      productionId: production._id,
      documentVersion: 2 as const,
    };
    const sourceId =
      typeof production.sourceProductionId === "string"
        ? production.sourceProductionId
        : null;
    // A refusal replaces the checkpoint's last result, which held the work the Manager
    // was saving. The newest finished work stands in, so the Manager can correct the
    // refused step and save it (stage 2a, 2026-12-16: a cast proposal was lost this way).
    const afterRefusal = !work && last.refused === true;
    const [byId, latest, source, picture] = await Promise.all([
      currentRevisions(db, production),
      work || afterRefusal
        ? db.collection<WorkV2>("bookletWork").findOne(
            work
              ? { ...owner, callId: work }
              : {
                  ...owner,
                  // Manager reasoning rows are never saved work. Skip quality-reviewer
                  // unless record_assessment itself was refused: reviews live in
                  // bookletAssessments (not bookletRevisions), so saved below cannot detect
                  // them and they showed up as misleading standIns after unrelated refusals (#271).
                  service: {
                    $nin: ["record_assessment", "record_acceptance"].includes(
                      String(last.action ?? ""),
                    )
                      ? ["manager"]
                      : ["manager", "quality-reviewer"],
                  },
                  status: "succeeded",
                  resultPayload: { $exists: true },
                },
            {
              ...(work ? {} : { sort: { createdAt: -1 } }),
              projection: {
                callId: 1,
                service: 1,
                operation: 1,
                status: 1,
                resultPayload: 1,
              },
            },
          )
        : null,
      // A new paid version reuses its predecessor's revisions by their IDs.
      sourceId
        ? db
            .collection("bookletProductions")
            .findOne(
              { _id: sourceId as never, ownerId: production.ownerId },
              { projection: { subjects: 1 } },
            )
        : null,
      // The latest picture request's settings, which a correction or the next picture repeats;
      // read only once a picture is indexed.
      !artifacts.some(
        (artifact) =>
          artifact.kind === "reference" || artifact.kind === "page-image",
      )
        ? null
        : db.collection<WorkV2>("bookletWork").findOne(
            { ...owner, service: "image-executor", operation: "prepare" },
            {
              sort: { createdAt: -1 },
              projection: { "requestPayload.items.input.settings": 1 },
            },
          ),
    ]);
    const { contents, omitted } = boundContents(
      currentArtifacts(production),
      byId,
    );
    // C1: a proposal already saved as a current revision is not sent again; its status and
    // reference stay.
    const saved = !!latest && byId.origins.has(String(latest.callId));
    const result = saved
      ? {
          callId: latest!.callId,
          service: latest!.service,
          operation: latest!.operation,
          status: latest!.status,
          saved: true,
        }
      : latest &&
          Buffer.byteLength(JSON.stringify(latest.resultPayload ?? null)) <=
            documentBytes.latest
        ? {
            callId: latest.callId,
            service: latest.service,
            operation: latest.operation,
            status: latest.status,
            result: latest.resultPayload ?? null,
          }
        : latest
          ? {
              callId: latest.callId,
              service: latest.service,
              operation: latest.operation,
              status: latest.status,
              result: null,
              resultOmitted: true,
            }
          : null;
    // After a refusal, keep the newest finished work as standIn only when it still has
    // an unsaved proposal (e.g. a cast step whose save_revision was refused). An unrelated
    // already-saved result confuses the Manager into repeating the refused request (#271).
    const latestView =
      result && afterRefusal
        ? saved
          ? null
          : { ...result, standIn: true }
        : result;
    return {
      production: {
        brief: production.brief ?? null,
        creativeConfig: production.creativeConfigSnapshot ?? null,
        sourceProductionId: sourceId,
        ...(source ? { sourceSubjects: source.subjects ?? [] } : {}),
      },
      contents,
      contentsOmitted: omitted,
      latest: latestView,
      imageSettings:
        (
          picture?.requestPayload as
            { items?: { input?: { settings?: unknown } }[] } | undefined
        )?.items?.[0]?.input?.settings ?? null,
    };
  }

  /** Store a final picture's first original before the transaction that saves it. */
  async function retainPicture(
    db: Db,
    actor: { uid: string; authTime: number },
    production: Obj,
    callId: string,
    outside: (production: Obj) => Scope,
    retained: NonNullable<Scope["retained"]>,
  ): Promise<{ retained: boolean; failure: string | null }> {
    const none = { retained: false, failure: null };
    const pending = openStep(production.checkpoint, callId);
    if (
      !pending ||
      pending.action !== "image-executor" ||
      pending.final !== true
    )
      return none;
    const row = await db.collection<WorkV2>("bookletWork").findOne(
      { ownerId: actor.uid, productionId: production._id, callId },
      // The request is large and unused here: only the generate result is read.
      { projection: { operation: 1, status: 1, resultPayload: 1 } },
    );
    if (
      !row ||
      row.operation !== "generate" ||
      !["succeeded", "partial"].includes(row.status)
    )
      return none;
    const output = z
      .object({
        items: z
          .array(z.object({ outputs: z.array(z.object({ outputKey: id })) }))
          .length(1),
      })
      .safeParse(row.resultPayload);
    const first = output.success ? output.data.items[0].outputs[0] : undefined;
    if (!first) return none;
    // A transient failure leaves the original missing, and the chain tries once more. The
    // store's refusal (a picture in another size or format than requested) is kept: the step
    // pauses with that cause rather than send the Manager to pay for another (P1a).
    let failure: string | null = null;
    await effects
      .retain_original(
        { callId, outputKey: first.outputKey, fence: production.fenceCounter },
        { ...outside(production), retainOnly: true, retained },
      )
      .catch((error) => {
        // Only the store's refusal of the picture itself (its frames, size or format);
        // a failed download or a stale fence is retried.
        if (
          error instanceof AppError &&
          error.code === "BOOKLET_CONFLICT" &&
          [...pictureRefusals, lostPicture.opening].some((opening) =>
            error.message.startsWith(opening),
          )
        )
          failure = refusalReason(error, {});
      });
    return { retained: true, failure };
  }

  /**
   * Wait for the worker to record a dispatched call's result; read the provider if it is
   * slow. True when it had to wait.
   */
  async function waitForResult(
    db: Db,
    actor: { uid: string; authTime: number },
    production: Obj,
    callId: string,
    context: ToolContext,
  ): Promise<boolean> {
    const pending = openStep(production.checkpoint, callId);
    if (!pending) return false;
    const read = () =>
      db.collection<WorkV2>("bookletWork").findOne(
        { ownerId: actor.uid, productionId: production._id, callId },
        // Polled every pollMs: only the status, service and result are looked at.
        { projection: { status: 1, service: 1, resultPayload: 1 } },
      );
    let row = await read();
    const waiting = () =>
      row?.status === "dispatching" &&
      row.resultPayload === undefined &&
      pending.action === row.service;
    const started = performance.now();
    let readbacks = 0;
    let reading = false;
    const waited = waiting();
    while (
      waiting() &&
      !context.signal.aborted &&
      performance.now() - started < exchangeResultWait.ms
    ) {
      const due = [
        exchangeResultWait.readbackAfterMs,
        exchangeResultWait.secondReadbackAfterMs,
      ][readbacks];
      if (!reading && due !== undefined && performance.now() - started >= due) {
        readbacks += 1;
        reading = true;
        // Not awaited: a slow provider must not hide a result the worker records meanwhile.
        void exchangeResultWait
          .readback(
            db,
            actor,
            String(production._id),
            callId,
            AbortSignal.timeout(exchangeResultWait.readbackTimeoutMs),
          )
          .catch(() => undefined)
          .finally(() => {
            reading = false;
          });
      }
      await new Promise((resolve) =>
        setTimeout(resolve, exchangeResultWait.pollMs),
      );
      row = await read();
    }
    context.signal.throwIfAborted();
    if (performance.now() - started > exchangeResultWait.pollMs)
      context.phase?.("resultWait", performance.now() - started);
    return waited;
  }
}

/** The picture kinds, drawn from their subject's specification. */
const pictureKinds: readonly string[] = ["reference", "page-image"];

/**
 * Contents up to `documentBytes.contents`, in artifact order; the rest are named. A picture
 * carries its asset ID in a field of its own instead of an excerpt, so no limit here or in
 * `managerContext` drops it: the Manager needs it to show the picture (#251).
 */
export function boundContents(artifacts: Obj[], byId: Map<string, unknown>) {
  const contents: Obj = {};
  const omitted: string[] = [];
  let bytes = 0;
  for (const artifact of artifacts) {
    const content = byId.get(String(artifact.currentRevisionId));
    if (content === undefined) continue;
    // C1: kind, revision, size and the start; the app fills what the excerpt hides.
    const text = JSON.stringify(content);
    const assetId = pictureKinds.includes(artifact.kind)
      ? (content as Obj).asset?.assetId
      : undefined;
    const entry = {
      kind: artifact.kind,
      revisionId: artifact.currentRevisionId,
      bytes: Buffer.byteLength(text),
      ...(assetId
        ? { assetId }
        : { excerpt: excerptOf(text, contextLimits.excerpt) }),
    };
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (!assetId && bytes + size > documentBytes.contents)
      omitted.push(String(artifact.id));
    else {
      bytes += size;
      contents[String(artifact.id)] = entry;
    }
  }
  return { contents, omitted };
}

/**
 * #251: the order in which excerpts are cut, least needed first. Needed: the artifacts of a
 * subject whose picture is still to draw or accept (its description and specification), of
 * a subject named in the checkpoint's `undrawn` or `pending`, and any artifact saved but not
 * accepted as current. Those keep their excerpt longest, later subjects cut first (pictures
 * are drawn in index order). Settled artifacts are cut first, oldest first.
 */
export function excerptCutOrder(view: Obj): string[] {
  const contents = isObj(view.contents) ? view.contents : {};
  const index: Obj[] = Array.isArray(view.index) ? view.index : [];
  const named = JSON.stringify([
    view.checkpoint?.undrawn ?? null,
    view.checkpoint?.pending ?? null,
  ]);
  const needed = new Set<string>();
  for (const subject of index) {
    const artifacts: Obj[] = Array.isArray(subject.artifacts)
      ? subject.artifacts
      : [];
    const hasPicture = artifacts.some((a) => pictureKinds.includes(a.kind));
    const pictureOpen =
      artifacts.some(
        (a) => a.kind === "image-spec" || a.kind === "page-spec",
      ) &&
      (!hasPicture ||
        artifacts.some(
          (a) => pictureKinds.includes(a.kind) && a.accepted !== "current",
        ));
    const open =
      pictureOpen ||
      [subject.id, ...artifacts.map((a) => a.id)].some((id) =>
        named.includes(JSON.stringify(String(id))),
      );
    for (const artifact of artifacts)
      if (open || (artifact.saved && artifact.accepted !== "current"))
        needed.add(String(artifact.id));
  }
  const ordered = [
    ...index.flatMap((subject) =>
      (Array.isArray(subject.artifacts) ? subject.artifacts : []).map(
        (a: Obj) => String(a.id),
      ),
    ),
    ...Object.keys(contents),
  ].filter((id, at, all) => id in contents && all.indexOf(id) === at);
  return [
    ...ordered.filter((id) => !needed.has(id)),
    ...ordered.filter((id) => needed.has(id)).reverse(),
  ];
}

/**
 * The context text: the Manager's view of the facts and documents (manager-view-v2.ts),
 * under `contextLimits.total` bytes (before
 * escaping): over it, excerpts are cut to 256 bytes one at a time in `excerptCutOrder`
 * until it fits (#251: a cut excerpt of the pictures about to be drawn paused Book B), then
 * dropped, then an unsaved `latest.result` is named instead of sent. A cut is made only
 * when it saves more than listing it costs, and a context that cutting every excerpt
 * would fit is never dropped. `excerptsCut` names the artifacts whose excerpt was cut or
 * dropped (when the list fits), and `contextHint` is one fixed sentence about it. The
 * facts the guard needs (usage, state, fences, brief, configuration, indexes) and the
 * pictures' asset IDs are never trimmed, so a context still over the cap after every step
 * carries `contextOverCap`.
 */
export function managerContext(input: Obj) {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let context: Obj = managerView(input);
  if (size(context) <= contextLimits.total) return JSON.stringify(context);
  const trimmed: string[] = [];
  const contents = context.contents as Obj;
  const map = (change: (entry: Obj) => Obj) =>
    Object.fromEntries(
      Object.entries(contents).map(([key, entry]) => [
        key,
        change(entry as Obj),
      ]),
    );
  // Each step keeps the ones before it.
  const again = (next: Obj, note: string) => {
    if (!trimmed.includes(note)) trimmed.push(note);
    context = { ...context, ...next, contextTrimmed: trimmed };
  };
  const fits = (value: Obj) => size(value) <= contextLimits.total;
  // The IDs are listed once; the hint is one fixed sentence (#251 review: a hint that
  // repeats the IDs spends the budget it protects).
  const listed = (value: Obj, ids: string[]) =>
    ids.length
      ? {
          ...value,
          excerptsCut: ids,
          contextHint:
            "To fit the context, the excerpts of the artifacts in excerptsCut were cut " +
            "or dropped. Their stored content is whole: name them by ID and the app " +
            "fills their current revisions into the action.",
        }
      : value;
  const plain = (value: Obj) => {
    const { excerptsCut: _ids, contextHint: _hint, ...rest } = value;
    void _ids;
    void _hint;
    return rest;
  };
  // A picture has no excerpt to cut, only its asset ID.
  const cutEntry = (entry: Obj) =>
    "excerpt" in entry
      ? {
          ...entry,
          excerpt: excerptOf(String(entry.excerpt), contextLimits.cutExcerpt),
        }
      : entry;
  // One excerpt at a time, least needed first, each only when it saves more than its
  // listing costs.
  const cut: string[] = [];
  for (const id of excerptCutOrder(context)) {
    if (fits(context)) break;
    const entry = context.contents[id] as Obj;
    const shorter = cutEntry(entry);
    if (shorter.excerpt === entry.excerpt) continue;
    const next = listed(
      {
        ...context,
        contents: { ...context.contents, [id]: shorter },
        contextTrimmed: [...trimmed, "excerpts-cut"].filter(
          (note, at, all) => all.indexOf(note) === at,
        ),
      },
      [...cut, id],
    );
    // The first cut also adds the hint and the list: that cost is paid once, so it is not
    // held against this one excerpt.
    const { contents: _next, ...frame } = next;
    void _next;
    const before = cut.length
      ? context
      : { ...frame, excerptsCut: [], contents: context.contents };
    if (size(next) >= size(before)) continue;
    cut.push(id);
    if (!trimmed.includes("excerpts-cut")) trimmed.push("excerpts-cut");
    context = { ...next, contextTrimmed: trimmed };
  }
  // Never worse than cutting every excerpt: that, listed if the list fits, before any drop.
  if (!fits(context)) {
    const all = Object.keys(contents).filter(
      (id) =>
        cutEntry(contents[id] as Obj).excerpt !== (contents[id] as Obj).excerpt,
    );
    if (!trimmed.includes("excerpts-cut")) trimmed.push("excerpts-cut");
    const every = {
      ...plain(context),
      contents: map(cutEntry),
      contextTrimmed: trimmed,
    };
    context = fits(listed(every, all)) ? listed(every, all) : every;
  }
  if (!fits(context)) {
    again(
      {
        contents: map((entry) =>
          Object.fromEntries(
            Object.entries(entry).filter(([key]) => key !== "excerpt"),
          ),
        ),
      },
      "excerpts-dropped",
    );
    const dropped = plain(context);
    const ids = Object.keys(contents).filter(
      (id) => String((contents[id] as Obj).excerpt ?? "") !== "",
    );
    context = fits(listed(dropped, ids)) ? listed(dropped, ids) : dropped;
  }
  const latest = context.latest as Obj | null;
  if (size(context) > contextLimits.total && latest && latest.result)
    again(
      { latest: { ...latest, result: null, resultOmitted: true } },
      "latest-result-omitted",
    );
  // The facts alone can pass the cap; say so rather than trim what the guard needs.
  if (size(context) > contextLimits.total) context.contextOverCap = true;
  return JSON.stringify(context);
}

/** The stored records the fills read, through `db` (the transaction's, inside one). */
function fillStore(
  db: Db,
  ownerId: string,
  production: Obj,
  facts: Obj | null,
): FillStore {
  const owner = {
    ownerId,
    productionId: production._id,
    documentVersion: 2 as const,
  };
  // The assessments holding some findings, read once for the findings and what they reviewed.
  const holding = new Map<string, Promise<AssessmentV2[]>>();
  const assessmentsWith = (ids: string[]) => {
    const key = JSON.stringify([...ids].sort());
    let rows = holding.get(key);
    if (!rows) {
      rows = db
        .collection<AssessmentV2>("bookletAssessments")
        .find(
          {
            ownerId,
            productionId: production._id,
            "assessment.findings": {
              $elemMatch: { id: { $in: ids }, classification: "confirmed" },
            },
          },
          {
            projection: {
              "assessment.findings": 1,
              "assessment.sources": 1,
              "assessment.coverage.targetIds": 1,
              "assessment.targetHash": 1,
            },
            sort: { createdAt: -1 },
          },
        )
        .toArray();
      holding.set(key, rows);
    }
    return rows;
  };
  return {
    production,
    facts,
    revisions: async (ids) =>
      (
        await readImmutables<Obj & { _id: string; ownerId: string }>(
          db,
          "bookletRevisions",
          ownerId,
          ids,
        )
      ).filter((row) => row.productionId === production._id) as never,
    revisionsWithHash: async (artifactId, contentHash) =>
      (
        await db
          .collection("bookletRevisions")
          .find(
            { ...owner, artifactId, contentHash },
            { projection: { _id: 1 }, limit: 2 },
          )
          .toArray()
      ).map((row) => String(row._id)),
    work: (callId) =>
      db.collection<WorkV2>("bookletWork").findOne(
        { ...owner, callId },
        {
          projection: {
            callId: 1,
            service: 1,
            operation: 1,
            status: 1,
            targetIds: 1,
            sources: 1,
            evidenceIds: 1,
            requestPayload: 1,
            resultPayload: 1,
          },
        },
      ) as never,
    // Since the last one that succeeded: a fresh one that failed is sent afresh again.
    escaped: async (operation) => {
      const recent = await db
        .collection<WorkV2>("bookletWork")
        .find(
          {
            ...owner,
            service: "story-planner",
            operation,
            status: { $in: ["succeeded", "partial", "failed"] },
          },
          { projection: { status: 1, resultPayload: 1 } },
        )
        .sort({ createdAt: -1 })
        .limit(8)
        .toArray();
      const made = recent.findIndex((row) => row.status === "succeeded");
      return (made < 0 ? recent : recent.slice(0, made)).some((row) =>
        namedBeyondRevision(row.resultPayload),
      );
    },
    ownerId,
    asset: async (assetId) => {
      const row = await db.collection("bookletAssets").findOne(
        {
          _id: assetId as never,
          ownerId,
          productionId: production._id,
          state: "ready",
          originalAssetId: null,
        },
        { projection: { _id: 1, sha256: 1 } },
      );
      return row
        ? { assetId: String(row._id), sha256: String(row.sha256) }
        : null;
    },
    // Owned ready originals by the rule the registration reads them by (any of the owner's
    // productions; it then checks this production's attachment), in one read that the
    // registration reuses (K10 review F3, F7).
    sizes: async (assetIds) =>
      new Map(
        [...(await readOriginals(db, ownerId, assetIds))]
          .filter(([, row]) => typeof row?.bytes === "number")
          .map(([id, row]) => [id, row!.bytes as number]),
      ),
    findings: async (ids) => {
      const found: Obj[] = [];
      for (const row of await assessmentsWith(ids))
        for (const finding of row.assessment.findings)
          if (
            ids.includes(finding.id) &&
            finding.classification === "confirmed" &&
            !found.some((f) => f.id === finding.id)
          )
            found.push(finding);
      return found;
    },
    // Newest review first. A correction review's sources hold its baseline too: what it
    // reviewed is the source with its target hash. Subject-scoped reviews (including
    // whole_book) name the parent subject id in coverage.targetIds (guards.ts:68-80).
    reviewed: async (ids) =>
      (await assessmentsWith(ids)).flatMap((row) => {
        const covered = row.assessment.coverage?.targetIds ?? [];
        const subjects = Array.isArray(production.subjects)
          ? (production.subjects as {
              id: string;
              artifacts?: { id: string }[];
            }[])
          : [];
        const targets = row.assessment.sources.filter(
          (source) =>
            covered.includes(source.artifactId) ||
            subjects.some(
              (subject) =>
                covered.includes(subject.id) &&
                (subject.artifacts ?? []).some(
                  (artifact) => artifact.id === source.artifactId,
                ),
            ),
        );
        const exact = targets.filter(
          (source) => source.contentHash === row.assessment.targetHash,
        );
        return (exact.length ? exact : targets).map(
          ({ artifactId, revisionId }) => ({ artifactId, revisionId }),
        );
      }),
  };
}

/**
 * The facts the guard reads for the other actions, from the production alone: the same
 * values the context tool gives for them.
 */
function productionFacts(s: Scope): Obj {
  const p = s.production;
  return {
    productionId: p._id,
    version: p.version,
    state: p.lifecycleState,
    checkpointVersion: p.checkpointVersion,
    checkpoint: p.checkpoint ?? {},
    fence: p.fenceCounter,
    leaseHeld: !!p.mutationLease && p.mutationLease.expiresAt > new Date(),
    cancelled: s.job.cancelRequested,
    index: p.subjects.map((subject) => ({
      id: subject.id,
      artifacts: subject.artifacts.map((artifact) => ({ id: artifact.id })),
    })),
    indexComplete: true,
    sources: [],
    work: [],
    assessments: [],
    corrections: [],
    usage: {},
  };
}
/** The next request after a dispatch: the child's result, under the reply's fence. */
function childCarry(request: string, fence: number | null | undefined) {
  return JSON.stringify({
    childResult: {
      callId: String((safeJson(request) as Obj | undefined)?.callId ?? ""),
    },
    fence: fence ?? undefined,
  });
}
type PictureSubjects = {
  id: string;
  artifacts: { id: string; kind: string; currentRevisionId?: string | null }[];
}[];
/** The subjects a queued picture names. */
function pictureTargets(args: Obj): string[] {
  const item =
    Array.isArray(args.items) && isObj(args.items[0]) ? args.items[0] : {};
  return Array.isArray(item.targetIds)
    ? item.targetIds.map(String)
    : typeof item.targetId === "string"
      ? [item.targetId]
      : [];
}

/** A prepare's arguments with each target its subject's ID where it names an artifact. */
function bySubject(args: Obj, subjects: PictureSubjects): Obj {
  const known = (id: unknown) =>
    subjects.some((subject) => subject.id === id)
      ? id
      : (subjects.find((subject) => subject.artifacts.some((a) => a.id === id))
          ?.id ?? id);
  return {
    ...args,
    items: (args.items as unknown[]).map((item) =>
      isObj(item)
        ? {
            ...item,
            ...(item.targetId === undefined
              ? {}
              : { targetId: known(item.targetId) }),
            ...(Array.isArray(item.targetIds)
              ? { targetIds: [...new Set(item.targetIds.map(known))] }
              : {}),
          }
        : item,
    ),
  };
}

/** K11: the undrawn list without the targets a prepare draws now. */
function withoutUndrawn(state: Obj, targets: string[]) {
  if (!Array.isArray(state.undrawn)) return state;
  const left = state.undrawn.filter((t) => !targets.includes(String(t)));
  const next: Obj = { ...state };
  if (left.length) next.undrawn = left;
  else delete next.undrawn;
  return next;
}

/** Whether a prepare asks for a picture to be made again: a change or a correction. */
function drawsAgain(args: Obj) {
  return (
    args.intent === "revise" ||
    (isObj(args.registration) && isObj(args.registration.correction))
  );
}

/** Whether the subject has a saved picture, accepted or not. */
function pictureSaved(subjects: PictureSubjects, id: string) {
  return subjects.some(
    (subject) =>
      subject.id === id &&
      subject.artifacts.some(
        (a) => pictureKinds.includes(a.kind) && !!a.currentRevisionId,
      ),
  );
}

/** A picture refused because it is already made and accepted is not undrawn: listed, the
 * prompt has the Manager send it again, to be refused again until the book pauses (#455). */
function notUndrawn(state: Obj, targets: string[]) {
  const next = withoutUndrawn(state, targets);
  return isObj(next.pictures)
    ? { ...next, pictures: { ...next.pictures, current: null } }
    : next;
}

/**
 * K11: end a picture queue. The picture being drawn, unless it was accepted, and the
 * queued ones are shown to the Manager as `checkpoint.undrawn`. One that has a saved
 * picture is listed only when it was sent to be made again (#455).
 */
function endPictures(state: Obj, subjects: PictureSubjects) {
  const pictures = isObj(state.pictures) ? state.pictures : {};
  const queue = Array.isArray(pictures.queue) ? pictures.queue : [];
  const next: Obj = { ...state };
  delete next.pictures;
  const again = isObj(pictures.shared) && drawsAgain(pictures.shared);
  const targets = [
    // A drawn picture (its Generate registered) is the app's to keep, save, review or
    // recover: only one never drawn, or refused before its Generate, is listed.
    ...(Array.isArray(pictures.current) && pictures.drawn !== true
      ? pictures.current.map(String)
      : []),
    ...queue.filter(isObj).flatMap(pictureTargets),
  ].filter((id) => again || !pictureSaved(subjects, id));
  // Pictures an earlier queue left undrawn, and not sent again, stay listed first.
  const earlier = Array.isArray(state.undrawn) ? state.undrawn.map(String) : [];
  const all = [...new Set([...earlier, ...targets])];
  if (all.length) next.undrawn = all;
  return next;
}

/**
 * K11: a prepare of several pictures as its first picture and the others, in order.
 * Each item names one subject and becomes a Prepare of its own under `callId.<n>`.
 */
function splitPictures(
  args: Obj,
  most: number,
): { first: Obj; shared: Obj; rest: Obj[] } | string {
  const items = (args.items as unknown[]).filter(isObj);
  if (items.length !== (args.items as unknown[]).length)
    return "Send each picture in prepare items as an object: one of them is not.";
  if (items.length > most)
    return (
      "Send at most " +
      most +
      " pictures in one prepare: send the rest in a later decision."
    );
  const targets = items.map((item) =>
    pictureTargets({ items: [item] }).join(","),
  );
  if (targets.some((t) => !t || t.includes(",")))
    return "Name one subject in each prepare item (targetId): one picture per item.";
  if (new Set(targets).size !== targets.length)
    return "Name each subject once in a prepare: one picture per subject.";
  const callId = typeof args.callId === "string" ? args.callId : "prepare";
  const registration = isObj(args.registration) ? args.registration : null;
  const given =
    registration &&
    Array.isArray(registration.targets) &&
    registration.targets.length === items.length
      ? registration.targets
      : null;
  // One shared copy of the other arguments; each queued entry is its item, callId and target.
  const shared: Obj = omit(args, ["items", "callId"]);
  if (registration) {
    shared.registration = { ...registration };
    delete (shared.registration as Obj).targets;
  }
  const entry = (item: Obj, n: number): Obj => ({
    callId:
      n > 0 ? (callId.slice(0, 120) + "." + (n + 1)).slice(0, 128) : callId,
    items: [item],
    ...(given ? { targets: [given[n]] } : {}),
  });
  const rest = items.slice(1).map((item, n) => entry(item, n + 1));
  if (Buffer.byteLength(JSON.stringify({ shared, rest })) > pictureQueue.bytes)
    return (
      "Send fewer or shorter pictures in this prepare: the ones waiting may hold at most " +
      pictureQueue.bytes / 1024 +
      " KiB. Send the first now and the rest in a later decision."
    );
  return {
    first: queuedPicture(shared, entry(items[0], 0)),
    shared,
    rest,
  };
}

/** K11: a queued picture's prepare arguments, from the shared copy and its own entry. */
function queuedPicture(shared: unknown, entry: Obj): Obj {
  const base = isObj(shared) ? shared : {};
  const own: Obj = { ...base, callId: entry.callId, items: entry.items };
  if (isObj(base.registration)) {
    own.registration = { ...base.registration };
    if (Array.isArray(entry.targets)) own.registration.targets = entry.targets;
  }
  return own;
}

/**
 * The Manager's action list. A list that lacks only its last bracket is read as if it had it
 * (2 of 97 answers in the paid replay of 2026-12-31): text cut anywhere else still fails.
 */
export function readActions(text: string): unknown {
  return safeJson(text) ?? safeJson(text + "]");
}

function stored(reply: ExchangeReply): Stored {
  return omit(reply, ["context", "model"]) as Stored;
}
function refuse(
  state: Obj,
  action: string,
  request: Obj,
  pending: Obj | null,
  refusal: { rejected: string } | { appReason: string },
) {
  const { state: next, note } = consumeRefusal(
    state,
    action,
    request,
    pending ?? {},
    refusal,
  );
  return { state: next, refusal: { action, reason: note } };
}
/** What the guard sent for an action the app then refused: its action (`begin_work` for a
 * service), its request and its pending step, as revision 29's `consume` records them. */
function guardPending(
  c: Obj,
  state: Obj,
  name: string,
  args: Obj,
  reason: string,
) {
  try {
    const step = guardMain(
      { ...c, checkpoint: state },
      { action: name, request_json: JSON.stringify(args), reason },
    );
    if (["rejected", "pause", "wait"].includes(step.action)) return null;
    return {
      action: step.action,
      request: step.request,
      pending: step.checkpoint.state.pending as Obj,
    };
  } catch {
    return null;
  }
}
/** Findings named for each kept version, and the kept versions' size as JSON (UTF-8): the
 * checkpoint holds 64 KiB, and the oldest choice goes first. */
const keptFindings = 6;
const keptBytesMax = 12 * 1024;
export function boundedKept<T>(kept: T[]): T[] {
  const list = [...kept];
  while (
    list.length > 1 &&
    Buffer.byteLength(JSON.stringify(list)) > keptBytesMax
  )
    list.shift();
  return list;
}
/** The version an answered corrections question offered to keep, when the creator chose so
 * and typed nothing: "keep it, but..." is no plain choice. */
export function keptOffer(interaction: Obj): Obj | null {
  const reply =
    typeof interaction.response === "string"
      ? safeJson(interaction.response)
      : interaction.response;
  return isObj(interaction.keepOffer) &&
    interaction.change === undefined &&
    isObj(reply) &&
    reply.kind === "answer" &&
    Array.isArray(reply.choices) &&
    reply.choices.length === 1 &&
    reply.choices[0] === correctionsQuestion.keep &&
    !(typeof reply.text === "string" && reply.text.trim())
    ? {
        artifactId: interaction.keepOffer.artifactId,
        revisionId: interaction.keepOffer.revisionId,
      }
    : null;
}
/** The answers the checkpoint keeps (the latest few), so a later question does not erase them. */
export const answeredLimit = 6;
/** Maximum pinned change-starting answers and max characters per pinned text (prevents 64 KiB overflow). */
export const pinnedChangeLimit = 6;
/** All kept answers together; past it the oldest go first, changes included. */
export const answeredTotalLimit = 18;
/** Their size as JSON (UTF-8), so long Persian answers leave the Manager's 24 KiB context room
 * for the work itself. The newest `answeredLimit` always stay. */
export const answeredBytesMax = 14 * 1024;
export const pinnedChangeTextMax = 500;
export type AnsweredRecord = {
  requestId: string;
  prompt: string;
  choices: string[];
  /** The chosen options' labels, for a question's choices: what the creator read and chose. */
  labels?: string[];
  text: string;
  /** The question part's own ID, when it has one (journey 5: which checkpoint was answered). */
  id?: string;
  /** The answered turn's hash (`turnHashOf`), for a plain answer only; the guard's, hidden
   * from the Manager's view. */
  turnHash?: string;
  /** The shown work's hash (`shownHashOf`), kept beside `turnHash`; also hidden. */
  shownHash?: string;
  /** True for an answer that started a creator change; kept past `answeredLimit`, with every answer after it. */
  change?: boolean;
};
export function updatedFinishChoice(
  current: unknown,
  interaction: Obj,
  response: unknown,
): { from: string; requestId: string } | null | undefined {
  const requestId = String(interaction.requestId ?? "");
  if (!requestId) return undefined;
  // A creator-started change re-opens checkpoints, so clear any earlier "finish".
  if (interaction.change !== undefined) return null;
  const reply = typeof response === "string" ? safeJson(response) : response;
  if (!isObj(reply)) return undefined;
  const checkpointIds = new Set(["story", "style", "characters"]);
  const questions = Array.isArray(interaction.questions)
    ? interaction.questions.filter(isObj)
    : [interaction.part];
  const pairs: [unknown, unknown][] =
    reply.kind === "answers" && Array.isArray(reply.items)
      ? reply.items.map((item, i) => [
          questions[i],
          isObj(item) ? item.reply : null,
        ])
      : [[interaction.part, reply]];
  for (const [part, r] of pairs) {
    if (
      isObj(part) &&
      part.type === "question" &&
      typeof part.id === "string" &&
      checkpointIds.has(part.id) &&
      isObj(r) &&
      Array.isArray(r.choices) &&
      r.choices.includes("finish")
    )
      return { from: part.id, requestId };
  }
  return undefined;
}
/**
 * Appends a question's answers to the checkpoint's list, one record per question: its prompt
 * (or an approval's subject) cut to 160 characters, the chosen IDs and their labels (cut to
 * 160), the typed text cut to 200 (or `pinnedChangeTextMax` = 500 for an answer that started
 * a creator change, marked `change: true`; the last `pinnedChangeLimit` = 6 stay, together with
 * every answer given after them, up to `answeredTotalLimit` and `answeredBytesMax` in all), and the question's ID. The app only records what
 * the creator answered; what it means is the Manager's to read. An answer already recorded
 * for this request is not recorded again.
 */
export function recordAnswers(
  earlier: unknown,
  interaction: Obj,
  response: unknown,
): AnsweredRecord[] {
  const list = (Array.isArray(earlier) ? earlier : []).filter(
    (r): r is AnsweredRecord => isObj(r) && typeof r.requestId === "string",
  );
  const requestId = String(interaction.requestId ?? "");
  if (!requestId || list.some((r) => r.requestId === requestId)) return list;
  const reply = typeof response === "string" ? safeJson(response) : response;
  if (!isObj(reply)) return list;
  const cut = (v: unknown, n: number) =>
    typeof v === "string" ? v.slice(0, n) : "";
  // Only a plain answer that started no change marks its turn as answered as shown.
  const repeatable =
    typeof interaction.turnHash === "string" &&
    interaction.change === undefined &&
    plainlyAnswered(reply);
  const isChange = interaction.change !== undefined;
  const shown = (part: unknown) =>
    isObj(part) ? cut(part.prompt ?? part.subject, 160) : "";
  const entry = (part: unknown, r: unknown): AnsweredRecord | null => {
    if (!isObj(r)) return null;
    const choices =
      r.kind === "approve"
        ? ["approve"]
        : r.kind === "changes"
          ? ["changes"]
          : Array.isArray(r.choices)
            ? r.choices.map((c) => cut(c, 64)).slice(0, 12)
            : [];
    const id =
      isObj(part) && typeof part.id === "string" ? cut(part.id, 64) : "";
    return {
      requestId,
      prompt: shown(part),
      choices,
      ...(isObj(part) && part.type === "question" && choices.length
        ? { labels: chosenLabels(part, choices).map((v) => cut(v, 160)) }
        : {}),
      text: isChange ? cut(r.text, pinnedChangeTextMax) : cut(r.text, 200),
      ...(isChange ? { change: true } : {}),
      ...(id ? { id } : {}),
      ...(repeatable
        ? {
            turnHash: interaction.turnHash as string,
            ...(typeof interaction.shownHash === "string"
              ? { shownHash: interaction.shownHash }
              : {}),
          }
        : {}),
    };
  };
  const questions = Array.isArray(interaction.questions)
    ? interaction.questions.filter(isObj)
    : [interaction.part];
  const added =
    reply.kind === "answers" && Array.isArray(reply.items)
      ? reply.items.map((item, i) =>
          entry(questions[i], isObj(item) ? item.reply : null),
        )
      : [entry(interaction.part, reply)];
  const combined = [
    ...list,
    ...added.filter((r): r is AnsweredRecord => r !== null),
  ];
  // The latest answer wins for the specialists, so a change never outlives an answer given
  // after it: both stay, or the older one goes first (#251). The total keeps the checkpoint
  // bounded even with long Persian replies.
  const pinned = combined
    .filter((r) => r.change === true)
    .slice(-pinnedChangeLimit);
  const recent = combined
    .filter((r) => r.change !== true)
    .slice(-answeredLimit);
  const oldest = pinned.length ? combined.indexOf(pinned[0]) : combined.length;
  const keep = new Set([...pinned, ...recent]);
  const kept = combined
    .filter((r, i) => keep.has(r) || (r.change !== true && i > oldest))
    .slice(-answeredTotalLimit);
  while (
    kept.length > answeredLimit &&
    Buffer.byteLength(JSON.stringify(kept)) > answeredBytesMax
  )
    kept.shift();
  return kept;
}
/** The status and response of a human_response read, whether whole or in sections. */
function answerOf(read: unknown): Obj | null {
  if (!isObj(read)) return null;
  if (read.type === "value" && isObj(read.value)) return read.value;
  if (read.type === "object" && Array.isArray(read.sections))
    return Object.fromEntries(
      read.sections
        .filter((s: Obj) => isObj(s) && s.complete === true)
        .map((s: Obj) => [s.key, s.value]),
    );
  return null;
}
function omit<T extends Obj>(value: T, keys: string[]) {
  return Object.fromEntries(
    Object.entries(value).filter(([k]) => !keys.includes(k)),
  ) as T;
}
function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
