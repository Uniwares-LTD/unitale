import "server-only";
import { canonical, fingerprint } from "../foundation/canonical";
import { correctionsQuestion } from "../../../project/booklets/turn-contract";

/**
 * The exchange's guard, `carried` and `consume` steps (#64), first ported from Manager
 * revision 29's code nodes. The app's own since the one-package work (2026-12-17): the
 * frozen Python is no longer compared, and the exchange completes each request
 * (`fills-v2.ts`) before these checks run.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type J = any;
type Obj = Record<string, J>;

export const guardActions = [
  "read_document",
  "index",
  "begin_work",
  "retain_original",
  "save_revision",
  "request_human",
  "record_assessment",
  "reconcile_work",
  "record_acceptance",
  "complete",
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "image-executor",
  "quality-reviewer",
  "wait",
  "pause",
] as const;
export const guardServices = [
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "image-executor",
  "quality-reviewer",
] as const;
const SERVICES: readonly string[] = guardServices;
const ACTIONS: readonly string[] = guardActions;

/** A model mistake: nothing is sent, and the model reads the note next turn. */
export class GuardReject extends Error {}
/** The Run stops with a readable reason. */
export class GuardPause extends Error {
  constructor(
    readonly reason: string,
    readonly code: string,
  ) {
    super(reason);
  }
}
/** Revision 29 failed its node here (a Python ValueError). */
export class GuardInvalid extends Error {}

const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);
/** Python's `dict.get(key, default)`: the default only when the key is absent. */
function get(o: unknown, key: string, fallback: J = null): J {
  if (!isObj(o))
    throw new TypeError("'" + typeName(o) + "' object has no attribute 'get'");
  return Object.hasOwn(o, key) ? o[key] : fallback;
}
function typeName(v: unknown) {
  return v === null || v === undefined
    ? "NoneType"
    : Array.isArray(v)
      ? "list"
      : typeof v === "string"
        ? "str"
        : typeof v === "boolean"
          ? "bool"
          : typeof v === "number"
            ? Number.isInteger(v)
              ? "int"
              : "float"
            : "dict";
}
/** Python truthiness. */
function truthy(v: unknown) {
  if (v === null || v === undefined || v === false || v === 0 || v === "")
    return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return true;
}
/** Python `str()` of a JSON value. */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  return JSON.stringify(v);
}
/** Python slicing counts code points, not UTF-16 units. */
export const pySlice = (s: string, n: number) =>
  Array.from(s).slice(0, n).join("");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
/** Python's `json.dumps(value, ensure_ascii=False)`, with its spaced separators. */
export function pyDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(pyDumps).join(", ") + "]";
  return (
    "{" +
    Object.entries(v as Obj)
      .map(([k, x]) => JSON.stringify(k) + ": " + pyDumps(x))
      .join(", ") +
    "}"
  );
}
const digest = (v: unknown) => fingerprint(v);
const isInt = (v: unknown) => typeof v === "number" && Number.isInteger(v);
const sortedKeys = (o: Obj) =>
  Object.keys(o).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
function iterable(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return Array.from(v);
  if (isObj(v)) return Object.keys(v);
  throw new TypeError("'" + typeName(v) + "' object is not iterable");
}
/** `JSON.parse` that also rejects lone surrogates, as Python's UTF-8 encoding does. */
function storable(s: string) {
  return s.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "?",
  );
}

function tuples(rows: unknown) {
  if (
    !Array.isArray(rows) ||
    !rows.every(
      (s) =>
        isObj(s) &&
        ["artifactId", "revisionId", "contentHash"].every(
          (k) => typeof s[k] === "string",
        ),
    )
  )
    throw new GuardReject(
      "Cite sources as artifact IDs or {artifactId} objects: sources has another shape.",
    );
  return rows.map((s: Obj) => ({
    artifactId: s.artifactId,
    revisionId: s.revisionId,
    contentHash: s.contentHash,
  }));
}

export type GuardStep = {
  action: string;
  request: Obj;
  checkpoint: { expectedVersion: J; fence: J; state: Obj };
  paid: boolean;
  dispatchChild: boolean;
  dispatch: Obj;
  sources: Obj;
  reason: string;
  waitForm: string;
  code: string;
};

function emit(
  c: Obj,
  action: string,
  request: Obj,
  paid: boolean,
  requestHash: string,
  reason: string,
  waitForm = "",
  code = "",
): GuardStep {
  const pendingRequest =
    action === "begin_work" && get(request, "action") === "register"
      ? request.childRequest
      : request;
  const items = get(pendingRequest, "items", []);
  if (
    !Array.isArray(items) ||
    !items.every((i) => isObj(i) && typeof i.itemId === "string")
  )
    throw new GuardReject(
      "Send items as a list of objects: items has another shape.",
    );
  const pending = {
    action,
    callId: get(pendingRequest, "callId"),
    invocationId: get(pendingRequest, "invocationId"),
    requestHash,
    reason,
    sources: tuples(get(pendingRequest, "sources", [])),
    itemIds: items.map((i: Obj) => i.itemId),
    mutationKey: get(request, "mutationKey"),
  };
  const checkpoint = {
    expectedVersion: c.checkpointVersion,
    fence: c.fence,
    state: { ...c.checkpoint, pending },
  };
  if (bytes(canonical(checkpoint)) > 65536) {
    if (action === "pause" || action === "rejected")
      throw new GuardInvalid("Checkpoint capacity exceeded");
    throw new GuardReject(
      "Cite fewer sources or items in one request: it does not fit the 64 KiB checkpoint.",
    );
  }
  const references = get(request, "references", []);
  return {
    action,
    request,
    checkpoint,
    paid,
    dispatchChild: SERVICES.includes(action),
    dispatch: {
      action: "dispatch",
      callId: get(request, "callId"),
      requestHash,
      fence: c.fence,
      aiModeProtocol: 1,
    },
    sources: {
      sources: tuples(get(request, "sources", [])),
      references: Array.isArray(references) ? references : [],
    },
    reason,
    waitForm,
    code,
  };
}

function fresh(context: Obj): Obj {
  const c = structuredClone(context);
  if (!isObj(c.checkpoint)) c.checkpoint = {};
  return c;
}
/** Where a refused correction leads: the creator decides, so it is no failed guess. Eight
 * of them unasked, not three, stop a Manager that keeps sending them (#251). */
const askAboutItem = "Ask the creator what to do with this item";
const settledByAsking = (x: J) =>
  isObj(x) && pyStr(get(x, "note", "")).includes(askAboutItem);
function refusedCount(c: Obj, action: string) {
  const count = (rows: J[]) =>
    rows.reduce(
      (sum: number, x: J) =>
        sum +
        (isObj(x) && x.action === action ? (get(x, "count", 0) as number) : 0),
      0,
    );
  const rows = (c.checkpoint.refusals || []) as J[];
  const unasked = count(rows.filter(settledByAsking));
  return (
    count(rows.filter((x) => !settledByAsking(x))) +
    (unasked >= 8 ? unasked : 0)
  );
}

/** Why a Run that saved nothing for eight steps stops. */
export function noProgress(state: Obj) {
  return (
    "The booklet manager made no progress in " +
    pyStr(state.idle) +
    " steps (last: " +
    ((state.journal || []) as J[])
      .filter(isObj)
      .slice(-4)
      .map((x: Obj) => pyStr(get(x, "action")) + " " + pyStr(get(x, "outcome")))
      .join(", ") +
    "). Continue the booklet to try again."
  );
}

/** The Run is ending: a continued Run may read, retry and count again. */
export function guardPaused(context: Obj, reason: string, code: string) {
  const c = fresh(context);
  const state = c.checkpoint;
  const previous = state.lastResult || {};
  if (previous.unchanged === true)
    state.lastResult = { ...previous, unchanged: false };
  if (truthy(state.refusals)) state.refusals = [];
  if (truthy(state.idle)) state.idle = 0;
  return emit(c, "pause", {}, false, digest({}), reason, "", code);
}

export type GuardDecision = { action?: J; request_json?: J; reason?: J } | null;

/** The guard node's `main`: a step to run, a rejected step, a pause, or a thrown GuardInvalid. */
export function guardMain(
  context: Obj,
  decision: GuardDecision,
  carry = "",
  carried: GuardDecision = null,
): GuardStep {
  if (carry && carried !== null) decision = carried;
  let d: Obj = isObj(decision) ? decision : {};
  if (!isObj(d)) d = {};
  let reason = typeof d.reason === "string" ? d.reason : "";
  reason = storable(reason);
  try {
    try {
      return plan(fresh(context), d, reason, carry);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError)
        throw new GuardReject(
          "Check every field against its documented shape: the request is malformed (" +
            error.name +
            ": " +
            pySlice(error.message, 120) +
            ").",
        );
      throw error;
    }
  } catch (error) {
    if (error instanceof GuardPause)
      return guardPaused(context, error.reason, error.code);
    if (!(error instanceof GuardReject)) throw error;
    return guardRefused(context, d, error.message);
  }
}

/** A refused step: noted for the next turn, or a pause when it repeats or is the third. */
export function guardRefused(context: Obj, d: Obj, message: string): GuardStep {
  const note = pySlice(message, 600);
  const c = fresh(context);
  const action = typeof d.action === "string" ? d.action : "unknown";
  const requestHash = digest([
    "rejected",
    action,
    typeof d.request_json === "string" ? storable(d.request_json) : "",
  ]);
  const last = c.checkpoint.lastResult || {};
  if (
    last.refused === true &&
    last.action === action &&
    last.requestHash === requestHash
  )
    return guardPaused(
      context,
      "The booklet manager repeated a " +
        action +
        " request that had just been refused: " +
        note +
        " Continue the booklet to try again.",
      "app_refused",
    );
  if (refusedCount(c, action) >= 2)
    return guardPaused(
      context,
      "The booklet manager's " +
        action +
        " requests were refused three times; the last reason: " +
        note +
        " Continue the booklet to try again.",
      "app_refused",
    );
  return emit(c, "rejected", { action }, false, requestHash, note);
}

function hasPrivate(v: unknown): boolean {
  if (isObj(v))
    return Object.entries(v).some(
      ([k, x]) =>
        ["runContext", "credentials", "authorization"].includes(k) ||
        hasPrivate(x),
    );
  return Array.isArray(v) && v.some(hasPrivate);
}

/** Options the exchange sets; revision 29 behaves as with the defaults. */
export type GuardOptions = {
  /** D5: Generate no longer needs a passing review of its prepared request. */
  generateNeedsPreflight?: boolean;
  /** Owner decision 2026-12-13: a turn may ask 1 to 4 questions instead of one interaction. */
  batchedQuestions?: boolean;
  /** Package 0.4.0 has no read actions, so a refusal does not tell it to read. */
  noReads?: boolean;
};
let options: GuardOptions = {};
export function withGuardOptions<T>(value: GuardOptions, run: () => T): T {
  const before = options;
  options = value;
  try {
    return run();
  } finally {
    options = before;
  }
}

function plan(c: Obj, d: Obj, reason: string, carry: string): GuardStep {
  const state = c.checkpoint;
  let action: string = d.action;
  if (!ACTIONS.includes(action))
    throw new GuardReject(
      "Use an allowed action: this one is not one of them.",
    );
  const raw = d.request_json;
  let request: J;
  try {
    request = typeof raw === "string" && raw.trim() ? JSON.parse(raw) : null;
  } catch {
    request = null;
  }
  if ((action === "pause" || action === "wait") && !isObj(request))
    request = {};
  if (!isObj(request))
    throw new GuardReject(
      "Send this action's arguments as one JSON object: they are not one.",
    );
  if (hasPrivate(request))
    throw new GuardInvalid("Model cannot supply private bindings");
  if (action === "pause")
    throw new GuardPause(
      reason ||
        "The booklet manager paused without giving a reason. Continue the booklet to carry on.",
      "paused",
    );
  const previous = state.lastResult || {};
  if (isInt(state.idle) && state.idle >= 8)
    // Eight turns of reads and refusals with nothing saved: stop paying to loop (#64, run 1afb2236).
    throw new GuardPause(noProgress(state), "loop_guard");
  if (
    action === "read_document" &&
    previous.unchanged === true &&
    previous.kind === get(request, "kind") &&
    get(previous, "id") === get(request, "id") &&
    !truthy(get(request, "cursor")) &&
    canonical(get(previous, "path", [])) === "[]" &&
    get(previous, "offset", 0) === 0
  )
    // A third identical read: pause with a readable reason instead of looping (#64, run 68a9db9e).
    throw new GuardPause(
      "The booklet manager kept re-reading an unchanged " +
        pyStr(get(previous, "kind")) +
        " document instead of choosing its next step. Continue the booklet to try again.",
      "loop_guard",
    );
  if (
    SERVICES.includes(action) &&
    !(action === "image-executor" && get(request, "operation") === "prepare")
  ) {
    const usage = c.usage || {};
    const image = action === "image-executor";
    const allowed = image
      ? get(usage, "canDispatchImage", get(usage, "canDispatch"))
      : get(usage, "canDispatch");
    if (!truthy(allowed)) {
      // A picture's own gate has its own reason while text work is still allowed.
      const why = truthy(get(usage, "reason"))
        ? usage.reason
        : image
          ? get(usage, "imageReason")
          : null;
      // Manager turns outlive the specialist budget (#64): pause rather than fail the Run.
      throw new GuardPause(
        "The app cannot run " +
          action +
          " work for this booklet now" +
          (truthy(why) ? " (" + pyStr(why) + ")" : "") +
          ": its " +
          (image ? "image" : "text") +
          " calls, spending, limits or AI mode do not allow it. Continue the booklet once that changes.",
        "usage_gate",
      );
    }
  }
  if (
    action === "index" &&
    c.indexComplete === true &&
    Array.isArray(c.index)
  ) {
    const known = new Map<J, Set<J>>();
    for (const s of c.index)
      if (isObj(s))
        known.set(
          get(s, "id"),
          new Set((get(s, "artifacts") || []).map((a: Obj) => get(a, "id"))),
        );
    const subjects = get(request, "subjects") || [];
    const artifacts = get(request, "artifacts") || [];
    if (
      (truthy(subjects) || truthy(artifacts)) &&
      iterable(subjects).every((s) => isObj(s) && known.has(get(s, "id"))) &&
      iterable(artifacts).every(
        (a) =>
          isObj(a) &&
          (known.get(get(a, "subjectId")) ?? new Set()).has(
            get(a, "artifactId"),
          ),
      )
    )
      throw new GuardReject(
        "Choose the next step instead: everything in this index request is already indexed (context.index).",
      );
  }
  let isCarried = false;
  if (SERVICES.includes(action) && typeof carry === "string" && carry.trim())
    isCarried = get(JSON.parse(carry), "callId") === get(request, "callId");
  const work: Obj | null = SERVICES.includes(action)
    ? ((c.work as Obj[]).find(
        (w) => get(w, "callId") === get(request, "callId"),
      ) ?? null)
    : null;
  if (SERVICES.includes(action) && !work) {
    // New specialist work is registered by the workflow, not the model: the app
    // completes source content and computes the hash; the next turn dispatches it.
    const registration =
      (Object.hasOwn(request, "registration") ? request.registration : null) ||
      {};
    delete request.registration;
    let targets = isObj(registration) ? get(registration, "targets") : null;
    if (action === "quality-reviewer" && !truthy(targets)) {
      // A review is registered for exactly the artifacts it inspects.
      const found = new Set<string>();
      for (const i of iterable(get(request, "items", [])))
        for (const t of iterable(get(get(i, "input") || {}, "targetIds", [])))
          if (typeof t === "string") found.add(t);
      targets = [...found].sort();
    }
    if (!Array.isArray(targets) || !targets.length)
      throw new GuardReject(
        "Name the target artifacts in registration.targets: none were given or derived.",
      );
    request = {
      action: "register",
      childRequest: request,
      targets,
      fence: c.fence,
      ...Object.fromEntries(
        ["retryOf", "correction"]
          .filter((k) => truthy(get(registration, k)))
          .map((k) => [k, registration[k]]),
      ),
    };
    action = "begin_work";
  } else if (SERVICES.includes(action) && !isCarried) {
    // The model chose work that already exists. Only registered, undispatched work can run:
    // recall the app-completed request instead of trusting a copy; the next turn dispatches it.
    if (
      get(work, "status") !== "registered" ||
      ![null, action].includes(get(work, "service"))
    )
      throw new GuardReject(
        "Use a new callId for new work: " +
          JSON.stringify(pyStr(get(request, "callId"))) +
          " already exists with status " +
          pyStr(get(work, "status")) +
          ". Retry failed retryable work with registration.retryOf, or " +
          (options.noReads
            ? "reconcile_work."
            : "reconcile_work/read its document."),
      );
    let exact = false;
    if (
      iterable(get(request, "sources", [])).every(
        (s) => isObj(s) && Object.hasOwn(s, "content"),
      )
    ) {
      const probe: Obj = Object.fromEntries(
        Object.entries(request).filter(([k]) => k !== "registration"),
      );
      probe.references = iterable(get(probe, "references", [])).map((ref) =>
        Object.fromEntries(
          Object.entries(ref as Obj).filter(
            ([k]) => k !== "nativeFileId" && k !== "url",
          ),
        ),
      );
      exact = digest(probe) === get(work, "requestHash");
    }
    if (exact) delete request.registration;
    else {
      if (!Object.hasOwn(request, "callId")) throw new TypeError("'callId'");
      request = { action: "recall", callId: request.callId, fence: c.fence };
      action = "begin_work";
    }
  } else if (SERVICES.includes(action)) delete request.registration;
  for (const name of [...new Set([action, d.action])]) {
    if (refusedCount(c, name) >= 3) {
      // Refused three times with different arguments: guessing further only pays to loop (#64, run d8649a28).
      const notes = (state.refusals || [])
        .filter((x: J) => isObj(x) && x.action === name)
        .map((x: Obj) => pyStr(get(x, "note", "")));
      throw new GuardPause(
        "The booklet manager's " +
          name +
          " requests were refused three times; the last reason: " +
          pySlice(notes.length ? notes[notes.length - 1] : "", 600) +
          " Continue the booklet to try again.",
        "app_refused",
      );
    }
  }
  if (action === "begin_work" && get(request, "action") === "register")
    // The app derives the hash from the completed payload; a model value is never trusted.
    delete request.requestHash;
  if (action === "request_human") {
    const turn = get(request, "turn");
    const parts = isObj(turn) ? get(turn, "parts") : null;
    const count = (types: string[]) =>
      Array.isArray(parts)
        ? parts.filter(
            (part: Obj) => isObj(part) && types.includes(get(part, "type")),
          ).length
        : 0;
    const questions = count(["question"]),
      choices = count(["styles", "gallery", "approval"]);
    const fits = options.batchedQuestions
      ? (choices === 1 && questions === 0) ||
        (choices === 0 && questions >= 1 && questions <= 4)
      : questions + choices === 1;
    if (
      !Array.isArray(parts) ||
      !isInt(get(turn, "version")) ||
      typeof turn.version === "boolean" ||
      turn.version !== 1 ||
      !parts.every(isObj) ||
      !fits
    )
      // `gallery` is accepted but not named here until the Manager's package offers it:
      // a refusal must not teach a live Manager to send it.
      throw new GuardReject(
        options.batchedQuestions
          ? "Send turn {version:1, parts:[...]}: with exactly one styles or approval part, or 1 to 4 question parts."
          : "Send turn {version:1, parts:[...]}: with exactly one question, styles or approval part.",
      );
    if (
      canonical(get(request, "presentation")) !==
      canonical({ version: 1, cards: [] })
    )
      throw new GuardReject(
        'Omit request_human.presentation, or send {"version":1,"cards":[]}: the app derives the cards.',
      );
    const corrections = parts.some(
      (part: J) =>
        get(part, "type") === "question" &&
        get(part, "id") === correctionsQuestion.id,
    );
    if (
      corrections &&
      parts.filter((part: J) => get(part, "type") === "question").length > 1
    )
      throw new GuardReject(
        'Ask the "corrections" question alone in its turn: its answer decides what happens to the one item it shows.',
      );
    // A "keep" that names no single version would be lost, and asked again for ever.
    if (
      parts.some((part: Obj) => {
        const offered = keepOffer(part, request);
        return offered !== null && !offered.keepOffer;
      })
    )
      throw new GuardReject(
        'Send the item in the turn, with exactly one version as its target: "keep" keeps the version shown.',
      );
    // It stays open: a change that could not be made, another item, or a finding that
    // stands after "keep" asks it again, even in the same words. Only a keep the Manager
    // has not acted on yet refuses it (#251).
    if (
      (!corrections || keptShown(state.kept, request)) &&
      repeatsAnswered(state.humanInteraction, request)
    )
      throw new GuardReject(repeatedQuestionRefusal);
    const earlier = corrections
      ? null
      : repeatsEarlierAnswer(state.answered, state.humanInteraction, request);
    if (earlier) throw new GuardReject(earlierAnswerRefusal(earlier));
    const sameId = corrections
      ? null
      : repeatsAnsweredId(state.answered, state.humanInteraction, request);
    if (sameId) throw new GuardReject(answeredIdRefusal(sameId));
    // D22 amendment (#453): once the creator picks "Make the rest without asking me"
    // ("finish") at a checkpoint, refuse later story/style/characters checkpoints and
    // multi-sample "styles" parts until a later creator change clears it.
    // Still allows "corrections" and brief questions.
    const skipped = corrections
      ? null
      : checkpointAfterFinish(state.answered, request, state.finish);
    if (skipped) throw new GuardReject(finishCheckpointRefusal(skipped));
  }
  if (action === "begin_work" && get(request, "action") === "register") {
    const child = get(request, "childRequest");
    if (
      !isObj(child) ||
      get(child, "contractVersion") !== 2 ||
      !SERVICES.includes(get(child, "service"))
    )
      throw new GuardReject(
        "Name a known specialist in service: the child request is incomplete.",
      );
  }
  const trustedPass = (row: Obj) =>
    get(row, "disposition") === "pass" &&
    get(row, "complete") === true &&
    get(row, "policyBinding") === c.policyBinding &&
    get(row, "reviewerBinding") === c.reviewerBinding;
  const passed = (mode: string, targetHash: J, rows: Obj[]) =>
    rows.some(
      (a) =>
        get(a, "mode") === mode &&
        get(a, "targetHash") === targetHash &&
        trustedPass(a),
    );
  const wholeBookPass = (revisionId: J) => {
    const review = c.manifestReview || {};
    const required = get(review, "required", {});
    const covered = get(review, "covered", {});
    return (
      get(review, "manifestRevisionId") === revisionId &&
      get(review, "policyBinding") === c.policyBinding &&
      get(review, "reviewerBinding") === c.reviewerBinding &&
      get(required, "pages", 0) > 0 &&
      ["pages", "originals", "comparisons"].every(
        (k) => get(covered, k, -1) === get(required, k),
      )
    );
  };
  let paid: boolean;
  let requestHash: string;
  if (SERVICES.includes(action)) {
    if (
      get(request, "service") !== action ||
      get(request, "contractVersion") !== 2
    )
      throw new GuardReject(
        "Keep service equal to the chosen specialist: the request names another, or another contractVersion.",
      );
    for (const source of iterable(get(request, "sources", []))) {
      if (!isObj(source))
        throw new TypeError("list indices must be integers or slices, not str");
      if (!Object.hasOwn(source, "content")) throw new TypeError("'content'");
      if (digest(source.content) !== source.contentHash)
        throw new GuardInvalid("Modified source content");
    }
    paid = !(
      action === "image-executor" && get(request, "operation") === "prepare"
    );
    // Transient transport handles do not change meaningful request identity.
    const meaningful: Obj = { ...request };
    meaningful.references = iterable(get(request, "references", [])).map(
      (ref) =>
        Object.fromEntries(
          Object.entries(ref as Obj).filter(
            ([k]) => k !== "nativeFileId" && k !== "url",
          ),
        ),
    );
    requestHash = digest(meaningful);
    if (
      get(work, "status") !== "registered" ||
      get(work, "requestHash") !== requestHash
    ) {
      if (isCarried)
        throw new GuardInvalid(
          "Unregistered/changed/already dispatched or unknown work; reconcile before replay",
        );
      throw new GuardReject(
        "Run reconcile_work {callId} before any replay: work " +
          JSON.stringify(pyStr(get(request, "callId"))) +
          " is unregistered, changed, already dispatched or unknown." +
          (options.noReads ? "" : " Or read its document."),
      );
    }
    if (get(work, "dispatchReady") === false)
      throw new GuardReject(
        "Use wait {callId} until retryNotBefore: the retry's backoff is pending; keep this call.",
      );
    if (truthy(c.cancelled) || truthy(c.leaseHeld))
      throw new GuardReject(
        "Pause: the booklet is cancelled or another holder has the lease.",
      );
    if (paid) {
      const allowed =
        action === "image-executor"
          ? get(c.usage, "canDispatchImage", get(c.usage, "canDispatch"))
          : get(c.usage, "canDispatch");
      if (!truthy(allowed))
        throw new GuardReject(
          "Pause: paid work cannot run now (calls, spending, limits or AI mode).",
        );
      const correction = get(work, "correction");
      if (truthy(correction)) {
        const chain = (c.corrections as Obj[]).find(
          (x) =>
            get(x, "rootId") === get(correction, "rootId") &&
            get(x, "family") === get(correction, "family"),
        );
        const defaultLimit = correction.family === "image" ? 1 : 3;
        if (
          !chain ||
          (chain.used >= Math.min(chain.limit, defaultLimit) &&
            !(get(work, "retryOrdinal", 0) > 0))
        )
          throw new GuardReject(
            "Ask the creator what to do with this item: its correction allowance is used up; do not correct it again.",
          );
        // Registration already verified confirmed findings against immutable baselines.
        // The bounded assessment preview is not an authorization list.
      }
    }
    if (
      action === "image-executor" &&
      get(request, "operation") === "generate"
    ) {
      for (const item of request.items) {
        const prepared = item.input.prepared;
        if (
          !truthy(get(prepared, "callId")) ||
          prepared.callId === get(request, "callId")
        )
          throw new GuardReject(
            "Give Generate its own callId: it reuses its preparation's.",
          );
        if (options.generateNeedsPreflight !== false) {
          const body = Object.fromEntries(
            Object.entries(prepared as Obj).filter(
              ([k]) => k !== "requestHash",
            ),
          );
          if (!Object.hasOwn(prepared, "requestHash"))
            throw new TypeError("'requestHash'");
          if (
            digest(body) !== prepared.requestHash ||
            !passed("image_request", prepared.requestHash, [
              get(work, "preflight") || {},
            ])
          )
            throw new GuardReject(
              "Review the prepared request first: Generate needs a passing image_request review of it.",
            );
        }
      }
    }
  } else {
    paid = false;
    requestHash = digest(
      Object.fromEntries(
        Object.entries(request).filter(([k]) => k !== "fence"),
      ),
    );
  }
  if (action === "record_acceptance") {
    const manifest = c.manifestReview || {};
    const modes = truthy(get(request, "assetIds"))
      ? ["image", "correction"]
      : ["text", "specification", "correction"];
    const review = c.acceptanceReview || {};
    let accepted: boolean;
    if (get(manifest, "manifestRevisionId") === get(request, "revisionId"))
      accepted =
        wholeBookPass(get(request, "revisionId")) &&
        get(manifest, "manifestHash") === get(request, "contentHash");
    else {
      // Evaluated in order and only as far as needed, as Python's `and` is.
      const subset = () => {
        const reviewTargets = new Set(iterable(get(review, "targetIds", [])));
        return iterable(request.targetIds).every((t) => reviewTargets.has(t));
      };
      const sameAssets = () => {
        const assetIds = new Set(iterable(get(request, "assetIds", [])));
        const reviewAssets = new Set(iterable(get(review, "assetIds", [])));
        return (
          assetIds.size === reviewAssets.size &&
          [...assetIds].every((a) => reviewAssets.has(a))
        );
      };
      accepted =
        trustedPass(review) &&
        modes.includes(get(review, "mode")) &&
        get(review, "revisionId") === get(request, "revisionId") &&
        get(review, "contentHash") === get(request, "contentHash") &&
        truthy(get(request, "targetIds")) &&
        subset() &&
        sameAssets();
    }
    if (!accepted)
      throw new GuardReject(
        options.noReads
          ? "Review the revision before accepting it: context.acceptanceReview shows no complete pass for it. It appears once that revision's review is recorded."
          : 'Review the revision before accepting it: context.acceptanceReview shows no complete pass for it. It appears on the turn after you record that revision\'s assessment or read that revision (read_document {kind:"revision",id}).',
      );
  }
  if (
    action === "complete" &&
    !wholeBookPass(get(request, "manifestRevisionId"))
  )
    throw new GuardReject(
      "Review every page of the current manifest first: context.manifestReview must cover every page, original and comparison before complete.",
    );
  const again = (state.refusals || []).find(
    (x: J) => isObj(x) && x.action === action && x.requestHash === requestHash,
  );
  if (again && get(again, "count", 0) >= 2)
    // Refused twice already, with reads in between: pause instead of paying to loop (#64, run b05be7a0).
    throw new GuardPause(
      "The app refused the same " +
        action +
        " request " +
        pyStr(again.count) +
        " times: " +
        pySlice(pyStr(get(again, "note", "")), 600) +
        " Continue the booklet to try again.",
      "app_refused",
    );
  const last = state.lastResult || {};
  if (
    last.refused === true &&
    last.action === action &&
    last.requestHash === requestHash &&
    canonical(get(last, "requestKeys", sortedKeys(request))) ===
      canonical(sortedKeys(request))
  )
    // The same request straight after its refusal: stop instead of failing the Run.
    throw new GuardPause(
      "The booklet manager repeated a " +
        action +
        " request that had just been refused: " +
        pySlice(pyStr(get(last, "note", "")), 600) +
        " Continue the booklet to try again.",
      "app_refused",
    );
  let waitForm = "";
  if (action === "wait") {
    const waited = (c.work as Obj[]).find(
      (w) => get(w, "callId") === get(request, "callId"),
    );
    if (
      canonical(sortedKeys(request)) !== canonical(["callId"]) ||
      !waited ||
      get(waited, "status") !== "registered" ||
      !truthy(get(waited, "retryNotBefore"))
    )
      throw new GuardReject(
        "Pause instead of wait: wait needs {callId} of a registered retry with a stored retryNotBefore.",
      );
    waitForm =
      "Booklet retry wait " + digest(["booklet-retry-wait", request.callId]);
    if (previous.unchanged === true)
      state.lastResult = { ...previous, unchanged: false };
    if (truthy(state.refusals)) state.refusals = [];
  }
  return emit(c, action, request, paid, requestHash, reason, waitForm);
}

/** The `carried` node: dispatch registered work without another reasoning call. */
export function carriedDecision(
  carry: string,
  context: Obj,
  options: GuardOptions = {},
) {
  const child = JSON.parse(carry);
  const c = context;
  const work =
    (c.work as Obj[]).find((w) => get(w, "callId") === get(child, "callId")) ??
    null;
  if (
    work &&
    get(work, "status") === "registered" &&
    get(work, "dispatchReady") === false &&
    truthy(get(work, "retryNotBefore"))
  )
    return {
      action: "wait",
      request_json: JSON.stringify({ callId: child.callId }),
      reason: "Wait for the registered retry's backoff before dispatch.",
    };
  // Pause, rather than fail the Run, when a dispatch gate guard enforces is closed now.
  const pause = (why: string) => ({
    action: "pause",
    request_json: "{}",
    reason:
      "Registered " +
      pyStr(child.service) +
      " work " +
      pyStr(child.callId) +
      " is not dispatched yet: " +
      why,
  });
  const image = child.service === "image-executor";
  if (!(image && get(child, "operation") === "prepare")) {
    const usage = c.usage || {};
    if (
      !truthy(
        image
          ? get(usage, "canDispatchImage", get(usage, "canDispatch"))
          : get(usage, "canDispatch"),
      )
    )
      return pause("paid dispatch is currently blocked.");
    // A correction past its allowance goes on to the guard, whose refusal says to ask the
    // creator: a pause here met every Continue again (#251, decision 3).
  }
  const preflight = get(work || {}, "preflight") || {};
  if (
    options.generateNeedsPreflight !== false &&
    image &&
    get(child, "operation") === "generate" &&
    !(
      get(preflight, "disposition") === "pass" &&
      get(preflight, "complete") === true
    )
  )
    return pause("Generate needs an exact independent preflight pass first.");
  return {
    action: child.service,
    request_json: carry,
    reason: "Dispatch the work registered in the previous turn, unchanged.",
  };
}

const IDLE = ["read_document", "reconcile_work", "sources"];
/** `consume`'s small durable memory: later results replace lastResult, so keep what the model still needs. */
function remember(
  state: Obj,
  before: Obj,
  action: string,
  outcome: string,
  ref: J,
  note = "",
) {
  const journal = (before.journal || []).filter(isObj).slice(-11);
  const refText = pySlice(pyStrOrEmpty(ref), 120);
  state.journal = [
    ...journal,
    {
      action,
      outcome,
      ref: refText,
      ...(note ? { note: pySlice(note, 160) } : {}),
    },
  ];
  const idle = isInt(before.idle) ? before.idle : 0;
  // Writes are progress. A first read of a document or of one of its pages is neither progress nor a loop.
  const first =
    action === "read_document" &&
    outcome === "ok" &&
    !journal.some((x: Obj) => x.action === action && x.ref === refText);
  state.idle =
    outcome === "ok" && !IDLE.includes(action) ? 0 : first ? idle : idle + 1;
  const earlier = before.lastResult;
  if (
    before.lastAction === "read_document" &&
    isObj(earlier) &&
    earlier.refused !== true
  ) {
    const now = state.lastResult || {};
    if (!(
      action === "read_document" &&
      outcome === "ok" &&
      now.kind === earlier.kind &&
      now.id === earlier.id
    )) {
      // A different result is replacing a document the model read: keep that document.
      let kept: Obj = Object.fromEntries(
        Object.entries(earlier).filter(
          ([k]) => k !== "unchanged" && k !== "note",
        ),
      );
      if (bytes(pyDumps(kept)) > 24576)
        kept = {
          kind: get(earlier, "kind"),
          id: get(earlier, "id"),
          documentHash: get(earlier, "documentHash"),
          tooLarge: true,
        };
      state.lastRead = kept;
    }
  }
  if (action === "save_revision" && outcome === "ok") delete state.lastRead;
  return state;
}
function pyStrOrEmpty(v: J) {
  return v === null || v === undefined || v === "" ? "" : pyStr(v);
}
function fitted(expected: J, fence: J, state: Obj) {
  const checkpoint = { expectedVersion: expected, fence, state };
  for (const key of ["lastRead", "journal"]) {
    if (bytes(pyDumps(checkpoint)) <= 65536) break;
    delete state[key];
  }
  return checkpoint;
}

/** `consume` for a refused step: the workflow's own rejection or an app refusal. */
export function consumeRefusal(
  checkpoint: Obj,
  action: string,
  request: Obj,
  pending: Obj,
  refusal: { rejected: string } | { appReason: string } | { recall: true },
) {
  const before = isObj(checkpoint) ? checkpoint : {};
  // What to do comes first, so it survives the journal's 160-character note (P1a).
  const again =
    " Correct that and send it again, or pause; never repeat it unchanged.";
  let note: string;
  if ("rejected" in refusal)
    note =
      "Refused " +
      action +
      ": " +
      pySlice(refusal.rejected || "the request is invalid.", 600) +
      again;
  else if ("recall" in refusal)
    note =
      "Refused " +
      action +
      ": reconcile_work {callId:" +
      JSON.stringify(pyStr(get(request, "callId"))) +
      "} first; its registered work could not be recalled for dispatch.";
  else if (refusal.appReason)
    note = "Refused " + action + ": " + pySlice(refusal.appReason, 500) + again;
  else
    note =
      "Refused " +
      action +
      ": check each argument's shape, IDs and capacity; the app gave no reason." +
      again;
  // Remember refusals across read-only turns: lastResult alone is replaced by the next read.
  const prior = (before.refusals || []).filter(isObj);
  const hit = prior.find(
    (x: Obj) =>
      x.action === action && x.requestHash === get(pending, "requestHash"),
  );
  // Used-up corrections are never dropped, so nothing hides the eighth (#251). The list
  // stays short: the guard pauses an action at its eighth, and a pause empties it.
  const rest = prior.filter((x: Obj) => x !== hit);
  const refusals = [
    ...rest.filter((x: Obj) => !settledByAsking(x)).slice(-7),
    ...rest.filter(settledByAsking),
    {
      action,
      requestHash: get(pending, "requestHash"),
      count: (hit ? get(hit, "count", 0) : 0) + 1,
      note,
    },
  ];
  const state = {
    ...before,
    lastAction: action,
    lastResult: {
      refused: true,
      action,
      requestHash: get(pending, "requestHash"),
      requestKeys: sortedKeys(request),
      note,
    },
    pending: null,
    refusals,
  };
  const ref =
    get(pending, "callId") || get(request, "artifactId") || get(request, "id");
  return { state: remember(state, before, action, "refused", ref, note), note };
}

/** `consume` for a step that succeeded, with the result it saved. */
export function consumeSuccess(
  checkpoint: Obj,
  action: string,
  request: Obj,
  result: Obj,
  saved: Obj,
) {
  const before = isObj(checkpoint) ? checkpoint : {};
  const state: Obj = {
    ...before,
    lastAction: action,
    lastResult: saved,
    pending: null,
  };
  // A success ends that action's refusal history, reads included; other actions' refusals stay.
  state.refusals = (state.refusals || []).filter(
    (x: J) => isObj(x) && x.action !== action,
  );
  if (!state.refusals.length) delete state.refusals;
  if (action === "request_human") {
    // Keep the small interaction available while later reads replace lastResult.
    const interaction =
      (get(get(request, "turn") || {}, "parts", []) as Obj[]).find((part) =>
        ["question", "styles", "gallery", "approval"].includes(
          get(part, "type"),
        ),
      ) ?? null;
    // Questions asked together: the first stays `part`, as revision 29 keeps it; all are listed.
    const questions = (
      get(get(request, "turn") || {}, "parts", []) as Obj[]
    ).filter((part) => get(part, "type") === "question");
    const turnHash = turnHashOf(request);
    state.humanInteraction = interaction
      ? {
          requestId: result.requestId,
          part: interaction,
          ...(turnHash ? { turnHash, shownHash: shownHashOf(request) } : {}),
          ...(questions.length > 1 ? { questions } : {}),
          ...keepOffer(interaction, request),
        }
      : null;
    if (
      get(interaction, "id") === correctionsQuestion.id &&
      Array.isArray(state.refusals)
    )
      state.refusals = state.refusals.filter((x: J) => !settledByAsking(x));
    // Asked again, an earlier "keep" of what it shows ends: only the new answer counts, so
    // a version the creator now wants changed is never excused by the old one (#251).
    if (
      get(interaction, "id") === correctionsQuestion.id &&
      Array.isArray(state.kept)
    )
      state.kept = state.kept.filter((k: J) => !keptShown([k], request));
  }
  const r = request;
  const ref =
    get(r, "callId") ||
    get(get(r, "childRequest") || {}, "callId") ||
    get(result, "revisionId") ||
    get(r, "revisionId") ||
    get(r, "artifactId") ||
    get(result, "requestId") ||
    [
      ...Object.keys(get(result, "subjects") || {}),
      ...Object.keys(get(result, "artifacts") || {}),
    ].join(",");
  return remember(state, before, action, "ok", ref);
}

/** Whether a question shows a version the creator already chose to keep. */
function keptShown(kept: unknown, request: Obj) {
  const shown = (get(get(request, "turn") || {}, "parts", []) as Obj[]).map(
    (part) => get(get(part, "target") || {}, "revisionId"),
  );
  return (
    Array.isArray(kept) &&
    kept.some((k: J) => isObj(k) && shown.includes(k.revisionId))
  );
}

/** The one version a corrections question shows. One that shows none, or several, offers
 * nothing to keep: the app never guesses which version the creator meant. Null when it
 * is no offer to keep. */
function keepOffer(
  part: Obj,
  request: Obj,
): { keepOffer?: { artifactId: string; revisionId: string } } | null {
  if (
    part.type !== "question" ||
    part.id !== correctionsQuestion.id ||
    !(get(part, "options") || []).some(
      (option: J) => get(option, "id") === correctionsQuestion.keep,
    )
  )
    return null;
  const shown = new Map(
    (get(get(request, "turn") || {}, "parts", []) as Obj[])
      .map((p) => get(p, "target"))
      .filter(
        (t: J) =>
          isObj(t) &&
          typeof t.artifactId === "string" &&
          typeof t.revisionId === "string",
      )
      .map((t: J) => [t.revisionId as string, t.artifactId as string]),
  );
  if (shown.size !== 1) return {};
  const [[revisionId, artifactId]] = [...shown];
  return { keepOffer: { artifactId, revisionId } };
}

export const repeatedQuestionRefusal =
  "The creator has just answered this question (their answer is in this decision). Do not ask it again: act on the answer.";

/** A reply that answered with a choice or typed text, for each question (not an approval,
 * a styles pick, an empty answer or an unreadable reply). */
export function plainlyAnswered(response: unknown) {
  let reply: J = response;
  if (typeof reply === "string")
    try {
      reply = JSON.parse(reply);
    } catch {
      return false;
    }
  const plain = (r: J) =>
    isObj(r) &&
    r.kind === "answer" &&
    ((Array.isArray(r.choices) && r.choices.length > 0) ||
      (typeof r.text === "string" && r.text.trim() !== ""));
  return isObj(reply) && reply.kind === "answers"
    ? Array.isArray(reply.items) &&
        reply.items.length > 0 &&
        reply.items.every((item: J) => isObj(item) && plain(item.reply))
    : plain(reply);
}

/**
 * The identity of what a turn shows and asks, after the app filled it: its parts as sent,
 * with each shown target's revision. The question's `presentationHash` cannot serve: its
 * form names the request ID, so no two asks share it.
 */
export function turnHashOf(request: unknown) {
  const turn = get(request, "turn");
  return isObj(turn) && Array.isArray(turn.parts)
    ? fingerprint(turn.parts)
    : null;
}

/** The identity of the work a turn shows: its filled targets' revisions, sorted (an
 * empty list for a turn that shows nothing). */
export function shownHashOf(request: unknown) {
  const turn = get(request, "turn");
  const parts: J[] = isObj(turn) && Array.isArray(turn.parts) ? turn.parts : [];
  const revisions: string[] = [];
  for (const part of parts) {
    if (!isObj(part)) continue;
    const holders = [
      part,
      ...(Array.isArray(part.options) ? part.options : []),
    ];
    for (const holder of holders)
      if (
        isObj(holder) &&
        isObj(holder.target) &&
        typeof holder.target.revisionId === "string"
      )
        revisions.push(holder.target.revisionId);
  }
  return fingerprint(revisions.sort());
}

/**
 * Whether a `request_human` shows and asks exactly what an answered question showed and
 * asked (journey 5: the story checkpoint asked again after style work). The answered
 * list keeps the turn's hash only for a plain answer; a change the app started at the
 * question is not compared. D22: the same exact turn only, never a choice of question.
 */
export function repeatsEarlierAnswer(
  answered: unknown,
  interaction: unknown,
  request: unknown,
): Obj | null {
  const hash = turnHashOf(request);
  if (!hash || !Array.isArray(answered)) return null;
  const changed =
    isObj(interaction) && interaction.change !== undefined
      ? interaction.requestId
      : undefined;
  const hits = answered.filter(
    (r: J) => isObj(r) && r.turnHash === hash && r.requestId !== changed,
  );
  return hits.length ? hits[hits.length - 1] : null;
}

/**
 * Whether a `request_human` asks again, under the same question id and showing the same
 * work, a question the creator answered by choosing options that it still offers (a paid
 * replay of the revised prompt re-asked the story checkpoint, reworded, after acting on
 * it). Only plain answers with chosen options are compared (an entry with `shownHash`, no
 * started change); typed text never blocks, and changed work is asked again. D22: identity
 * only; it never decides what is asked, and a new id or changed work passes.
 */
export function repeatsAnsweredId(
  answered: unknown,
  interaction: unknown,
  request: unknown,
): { id: string; choices: string[] } | null {
  if (!Array.isArray(answered)) return null;
  const turn = get(request, "turn");
  const parts: J[] = isObj(turn) && Array.isArray(turn.parts) ? turn.parts : [];
  if (
    parts.some(
      (part) =>
        isObj(part) && ["styles", "gallery", "approval"].includes(part.type),
    )
  )
    return null;
  const changed =
    isObj(interaction) && interaction.change !== undefined
      ? interaction.requestId
      : undefined;
  const shown = shownHashOf(request);
  for (const part of parts) {
    if (!isObj(part) || part.type !== "question") continue;
    if (typeof part.id !== "string" || !part.id) continue;
    const offered = new Set(
      (Array.isArray(part.options) ? part.options : [])
        .map((o: J) => (isObj(o) ? o.id : null))
        .filter((id: J) => typeof id === "string"),
    );
    const hit = answered
      .filter(
        (r: J) =>
          isObj(r) &&
          r.id === part.id &&
          typeof r.turnHash === "string" &&
          r.shownHash === shown &&
          r.requestId !== changed &&
          Array.isArray(r.choices) &&
          r.choices.length > 0 &&
          r.choices.every((c: J) => offered.has(c)),
      )
      .at(-1);
    if (hit) return { id: part.id, choices: hit.choices };
  }
  return null;
}

export function answeredIdRefusal(hit: { id: string; choices: string[] }) {
  return (
    'The creator already answered question "' +
    hit.id +
    '" (answer: ' +
    hit.choices.join(", ") +
    "). Nothing it shows has changed: do not ask it again; carry on from that answer."
  );
}

const checkpointIds = new Set(["story", "style", "characters"]);

/**
 * Whether a `request_human` asks a story/style/characters checkpoint or multi-sample
 * `styles` choice after the creator picked "finish" ("Make the rest without asking me").
 * Cleared whenever a later creator change starts (`finish === null`, or a later `change: true`
 * entry in `answered`). Never blocks "corrections" or missing-fact brief questions.
 */
export function checkpointAfterFinish(
  answered: unknown,
  request: unknown,
  finish?: unknown,
): { id: string; from: string } | null {
  let from: string | null = null;
  if (finish === null) {
    return null;
  } else if (
    isObj(finish) &&
    typeof finish.from === "string" &&
    checkpointIds.has(finish.from)
  ) {
    from = finish.from;
  } else if (Array.isArray(answered)) {
    // Walk newest-to-oldest so a later creator change cancels an earlier "finish".
    for (let i = answered.length - 1; i >= 0; i--) {
      const r = answered[i] as J;
      if (!isObj(r)) continue;
      if (r.change === true) return null;
      if (
        typeof r.id === "string" &&
        checkpointIds.has(r.id) &&
        Array.isArray(r.choices) &&
        r.choices.includes("finish")
      ) {
        from = r.id;
        break;
      }
    }
  }
  if (!from) return null;
  const turn = get(request, "turn");
  const parts: J[] = isObj(turn) && Array.isArray(turn.parts) ? turn.parts : [];
  for (const part of parts) {
    if (!isObj(part)) continue;
    if (
      part.type === "question" &&
      typeof part.id === "string" &&
      checkpointIds.has(part.id)
    )
      return { id: part.id, from };
    if (part.type === "styles") return { id: "styles", from };
  }
  return null;
}

export function finishCheckpointRefusal(hit: { id: string; from: string }) {
  return (
    'Continue without asking the "' +
    hit.id +
    '" checkpoint: the creator chose "Make the rest without asking me" (finish) at "' +
    hit.from +
    '". Ask only for missing facts or used-up corrections.'
  );
}

export function earlierAnswerRefusal(entry: Obj) {
  const choices = Array.isArray(entry.choices) ? entry.choices : [];
  return (
    "The creator already answered this exact question (answer: " +
    (choices.length ? choices.join(", ") : "typed text") +
    "). Nothing it shows has changed: do not ask it again; carry on from that answer."
  );
}

/**
 * Whether a `request_human` asks again, unchanged, the question the creator has just
 * answered (staging journey 5, 2026-12-20). It holds only while that answer is recorded
 * and not yet acted on, was a plain answer with a choice or text, and started no change.
 * "Unchanged" is the same questions: each by its id (or, without one, its exact prompt),
 * with the same kind and the same option ids in order; wording and other parts are ignored.
 * D22: this enforces the package's own "never repeat a question" against an identical
 * repeat only; it never decides what is asked and lets any different question through.
 */
export function repeatsAnswered(interaction: unknown, request: unknown) {
  if (!isObj(interaction) || interaction.acted === true) return false;
  if (interaction.change !== undefined) return false;
  if (!plainlyAnswered(interaction.response)) return false;
  const asked: J[] = Array.isArray(interaction.questions)
    ? interaction.questions
    : [interaction.part];
  const turn = get(request, "turn");
  const parts: J[] = isObj(turn) && Array.isArray(turn.parts) ? turn.parts : [];
  // A styles, gallery or approval turn is a different interaction: never compared.
  if (
    parts.some(
      (part) =>
        isObj(part) && ["styles", "gallery", "approval"].includes(part.type),
    )
  )
    return false;
  const keys = (questions: J[]) => {
    const out: string[] = [];
    for (const q of questions) {
      if (!isObj(q) || q.type !== "question" || !Array.isArray(q.options))
        return null;
      const options = q.options.map((o: J) => (isObj(o) ? o.id : null));
      if (options.some((id: J) => typeof id !== "string")) return null;
      const identity =
        typeof q.id === "string" && q.id
          ? ["id", q.id]
          : typeof q.prompt === "string" && q.prompt
            ? ["prompt", q.prompt]
            : null;
      if (!identity) return null;
      out.push(JSON.stringify([...identity, q.kind, options]));
    }
    return out.sort();
  };
  const before = keys(asked);
  const now = keys(parts.filter((part) => get(part, "type") === "question"));
  return (
    before !== null &&
    now !== null &&
    before.length > 0 &&
    JSON.stringify(before) === JSON.stringify(now)
  );
}

/** `consume`'s bound: drop the read copy, then the journal, before failing. */
export function fitCheckpoint(expected: number, fence: number, state: Obj) {
  const checkpoint = fitted(expected, fence, state);
  if (bytes(pyDumps(checkpoint)) > 65536)
    throw new GuardInvalid(
      "Retain oversized result through trusted observation/transfer before checkpoint; do not truncate",
    );
  return checkpoint.state;
}
