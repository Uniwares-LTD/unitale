import "server-only";
import { z, ZodError } from "zod";
import type { ClientSession, Db } from "mongodb";
import { AppError } from "../../auth-policy";
import type { AiJob } from "../ai/jobs";
import type { RegisteredTool, ToolContext } from "../mcp/tools";
import { refusalReason } from "../mcp/refusal";
import { fingerprint } from "../foundation/canonical";
import { bookletContext, bookletConflict } from "./context";
import { bookletRepositoryV2 } from "./repository-v2";
import { exchangeProduction, sessionDb } from "./session-db";
import { readBookletDocumentV2 } from "./read-v2";
import { bookletMedia } from "./media";
import { bookletReferencesV2Schema } from "./work-v2";
import { reconcileBookletWorkV2 } from "./reconcile-v2";
import { id } from "./documents";
import type { WorkV2 } from "./documents-v2";
import {
  GuardInvalid,
  carriedDecision,
  consumeRefusal,
  consumeSuccess,
  fitCheckpoint,
  guardMain,
  guardServices,
  type GuardStep,
} from "./guard-v2";
import type { Scope } from "./mcp-tools-v2";

/* eslint-disable @typescript-eslint/no-explicit-any -- The checkpoint and facts are untyped JSON, as the Manager reads them. */
type Obj = Record<string, any>;
export type BookletEffectsV2 = Record<string, (request: unknown, s: Scope) => Promise<unknown>>;

const count = z.number().int().nonnegative().safe();
/** Exchange actions (S4): app actions, then at most one Dify-side step, last. */
export const exchangeActions = [
  "save_revision", "index", "request_human", "record_acceptance", "complete",
  "service", "retain_original", "reconcile_work", "wait", "pause",
] as const;
const difySteps: readonly string[] = ["service", "request_human", "wait", "pause"];
const factActions: readonly string[] = ["service", "wait", "record_acceptance", "complete"];
const earlyActions: readonly string[] = ["retain_original", "reconcile_work"];
const action = z.object({ action: z.enum(exchangeActions) }).catchall(z.json());
const exchangeRequest = z.strictObject({
  decision: z
    .strictObject({ actions: z.array(action).min(1).max(8), reason: z.string().max(4000).default("") })
    .optional(),
  childResult: z.strictObject({ callId: id }).optional(),
  humanResponse: z.strictObject({ requestId: id, response: z.json() }).optional(),
  expectedVersion: count.optional(),
  fence: count.optional(),
});
export type ExchangeRequest = z.infer<typeof exchangeRequest>;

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
  refusal: z.strictObject({ action: z.string(), reason: z.string() }).nullable(),
  context: z.string(),
  request: z.string(),
  form: z.string(),
  waitForm: z.string(),
  reason: z.string(),
  code: z.string(),
});
export type ExchangeReply = z.infer<typeof exchangeReply>;
type Stored = Omit<ExchangeReply, "context" | "model">;

/** How the exchange waits for a dispatched call's result (see the plan's "result wait"). */
export const exchangeResultWait = {
  ms: 7000,
  pollMs: 200,
  readbackAfterMs: 300,
  secondReadbackAfterMs: 3500,
  readbackTimeoutMs: 20000,
  readback: reconcileBookletWorkV2 as (...args: Parameters<typeof reconcileBookletWorkV2>) => Promise<unknown>,
};

/** Until checkpoint 4 adds the setting, every decision uses the strong model (plan, "The model setting"). */
function managerModel(): { next: "decide" | "decide-strong"; model: "fast" | "strong" } {
  return { next: "decide", model: "strong" };
}

class ActionRefused extends Error {
  constructor(readonly index: number, readonly reason: string) {
    super(reason);
  }
}
class ProductionMoved extends Error {}

const empty = { context: "", request: "", form: "", waitForm: "", reason: "", code: "" };
function pauseReply(reason: string, code: string, version: number | null, fence: number | null): ExchangeReply {
  return { next: "pause", model: managerModel().model, version, fence, outcomes: [], refusal: null, ...empty, reason, code };
}
const isRefusal = (error: unknown) =>
  error instanceof ZodError || (error instanceof AppError && error.status >= 400 && error.status < 500 &&
    !["FORBIDDEN", "RUN_ACCESS_DENIED"].includes(error.code));

export function bookletExchangeToolV2(deps: {
  getDb: () => Db;
  effects: BookletEffectsV2;
  readScope: (db: Db, authorized: AiJob, secret: string, context: ToolContext, session: ClientSession) => Promise<Scope>;
  input: z.ZodObject;
  workFact: (row: WorkV2 & { resultAvailable: boolean }) => Obj;
}): RegisteredTool {
  const { effects } = deps;
  const images = new WeakMap<object, { data: Uint8Array; mimeType: string }[]>();
  return {
    name: "booklet_exchange_v2",
    description:
      "Run one Manager turn: check and apply the decision's ordered actions in one transaction, take a specialist's result or a creator's answer, and reply with what the workflow does next and the context for the next decision.",
    permission: "extension:booklets:write",
    write: true,
    runContext: true,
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
        console.error("booklet exchange failed", {
          name: error instanceof Error ? error.name : typeof error,
          code: (error as { code?: unknown } | null)?.code ?? null,
        });
        const reason = error instanceof AppError || error instanceof ZodError ? refusalReason(error, raw) : "";
        reply = pauseReply("The app could not complete this booklet step" + (reason ? ": " + reason : ".") +
          " Continue the booklet to try again.", "app_error", null, null);
      }
      const sized = fit(reply, attached, context);
      if (sized !== reply) attached = [];
      images.set(sized, attached);
      return sized;
    },
  };

  /** Keep the reply and its images inside the tool result limit, or pause saying why. */
  function fit(reply: ExchangeReply, attached: { data: Uint8Array }[], context: ToolContext): ExchangeReply {
    const limit = context.limits?.toolResultBytes;
    if (!limit) return reply;
    const text = Buffer.byteLength(JSON.stringify(reply));
    const pictures = attached.reduce((sum, image) => sum + 4 * Math.ceil(image.data.byteLength / 3) + 64, 0);
    if (text + pictures <= limit) return reply;
    return pauseReply(
      "This booklet step's reply (" + (text + pictures) + " bytes) exceeds the MCP tool result limit of " + limit +
        " bytes. Raise the limit in Administration, then continue the booklet.",
      "reply_too_large", reply.version, reply.fence,
    );
  }

  async function exchange(raw: Record<string, unknown>, context: ToolContext) {
    const value = deps.input.parse(raw) as { runContext: string; request: string };
    const authorized = context.ownedRun;
    if (!authorized?.run?.target) throw bookletConflict("The exchange needs the Run the handler authorized.");
    const secret = value.runContext;
    if (value.request.includes(secret))
      return { reply: pauseReply("Private Run context cannot enter the request payload.", "invalid_request", null, null), images: [] };
    const parsed = exchangeRequest.safeParse(safeJson(value.request));
    if (!parsed.success)
      return { reply: pauseReply("The booklet manager sent an exchange the app cannot read (" +
        refusalReason(parsed.error, raw) + "). Continue the booklet to try again.", "invalid_request", null, null), images: [] };
    const request = parsed.data;
    const db = deps.getDb();
    const actor = { uid: authorized.uid, authTime: authorized.authTime };
    const productionId = authorized.run.target.id;
    const outside = (production: Obj): Scope => ({
      db, job: authorized, production: production as never, actor, signal: context.signal, secret,
      phase: context.phase ?? (() => undefined), note: context.note ?? (() => undefined), parallel: true,
    });
    const readProduction = () =>
      db.collection("bookletProductions").findOne({ _id: productionId as never, ownerId: actor.uid });

    // Reads before the transaction opens: the result wait, the creator's answer and the
    // guard's facts, as revision 29's context node read them at the start of a turn.
    if (request.childResult) {
      const started = await readProduction();
      if (!started) throw bookletConflict("The booklet is unavailable.");
      await waitForResult(db, actor, started as Obj, request.childResult.callId, context);
    }
    const answer = request.humanResponse
      ? answerOf(await readBookletDocumentV2(db, actor, productionId, { kind: "human_response", id: request.humanResponse.requestId })
        .catch(() => null))
      : null;
    // Network work runs before the transaction: provider readback and original download.
    const early = new Map<number, { result?: unknown; error?: unknown }>();
    let facts: Obj | null = null;
    for (let attempt = 0; ; attempt++) {
      const actions = request.decision?.actions ?? [];
      // Only these actions' checks read facts beyond the production itself (commitment 5).
      const needsFacts = actions.some((item) => factActions.includes(item.action));
      const needsEarly = early.size === 0 && actions.some((item) => earlyActions.includes(item.action));
      const before = needsFacts || needsEarly ? ((await readProduction()) as Obj | null) : null;
      if ((needsFacts || needsEarly) && !before) throw bookletConflict("The booklet is unavailable.");
      facts = needsFacts ? ((await effects.context({ aiModeProtocol: 1 }, outside(before!))) as Obj) : null;
      if (request.decision && needsEarly && before)
        for (const [index, item] of request.decision.actions.entries()) {
          if (item.action !== "retain_original" && item.action !== "reconcile_work") continue;
          const { action: name, ...args } = item;
          const effect = effects[name];
          early.set(index, await effect(name === "retain_original" ? { ...args, fence: before.fenceCounter } : args, outside(before))
            .then((result) => ({ result }), (error) => ({ error })));
        }
      try {
        let refusedAt: { index: number; reason: string } | null = null;
        for (;;) {
          try {
            const { stored, production } = await transaction(request, facts, early, answer, refusedAt, attempt, authorized, secret, context);
            return await finish(stored, production, outside, context);
          } catch (error) {
            if (!(error instanceof ActionRefused) || refusedAt) throw error;
            // No savepoints: abort, then commit the actions before it with the refusal (D13).
            refusedAt = { index: error.index, reason: error.reason };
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
    early: Map<number, { result?: unknown; error?: unknown }>,
    answer: Obj | null,
    refusedAt: { index: number; reason: string } | null,
    attempt: number,
    authorized: AiJob,
    secret: string,
    context: ToolContext,
  ): Promise<{ stored: Stored; production: Obj }> {
    const db = deps.getDb();
    const actor = { uid: authorized.uid, authTime: authorized.authTime };
    return bookletContext(db, actor).transaction(async (session) => {
      const bound = sessionDb(db, session);
      const s = await deps.readScope(bound, authorized, secret, context, session);
      const p = s.production;
      const receipts = bound.collection<{ _id: string; ownerId: string; productionId: string; inputHash: string; result: Stored }>(
        "bookletRepositoryWrites");
      const key = fingerprint([actor.uid, "exchange-v2", p._id, authorized._id, request.fence ?? "first"]);
      const inputHash = fingerprint(request);
      const prior = await receipts.findOne({ _id: key });
      const done = (result: Stored) => ({ stored: result, production: exchangeProduction(bound).get(p._id) ?? s.production });
      if (prior) {
        if (prior.inputHash === inputHash) return done(prior.result);
        return done(stored(pauseReply("This booklet step was already sent with different content. Continue the booklet to try again.",
          "changed_exchange", p.version, p.fenceCounter)));
      }
      if (request.fence !== undefined && request.fence !== p.fenceCounter)
        return done(stored(pauseReply("The booklet changed since the manager's previous step. Continue the booklet to carry on.",
          "stale_fence", p.version, p.fenceCounter)));
      if (facts && facts.version !== p.version) {
        if (attempt < 2) throw new ProductionMoved();
        throw bookletConflict("The booklet kept changing during this step.");
      }
      const fence = p.fenceCounter;
      let state: Obj = isObj(p.checkpoint) ? structuredClone(p.checkpoint) : {};
      const c: Obj = facts ? structuredClone(facts) : productionFacts(s);
      const outcomes: Stored["outcomes"] = [];
      let refusal: Stored["refusal"] = null;
      let reply: Partial<Stored> = { next: managerModel().next };
      const refresh = async () => {
        s.production = await bookletContext(bound, actor).owned(p._id, session, 2);
      };
      const run = async (name: string, args: Obj, index: number) => {
        try {
          return (await effects[name]({ ...args, fence }, s)) as Obj;
        } catch (error) {
          if (isRefusal(error)) throw new ActionRefused(index, refusalReason(error, args));
          throw error;
        }
      };

      // A specialist's result, as the worker recorded it from the Run's events (R10).
      if (request.childResult) {
        const pending = state.pending;
        const row = await bound.collection<WorkV2>("bookletWork").findOne({
          ownerId: actor.uid, productionId: p._id, callId: request.childResult.callId,
        });
        if (isObj(pending) && pending.callId === request.childResult.callId && row && guardServices.includes(pending.action)) {
          const available = row.resultPayload !== undefined && ["succeeded", "partial", "failed"].includes(row.status) &&
            row.requestHash === pending.requestHash;
          const saved = { document: { kind: "work", id: row.callId }, requestHash: row.requestHash, status: row.status,
            ...(available ? {} : { resultAvailable: false }) };
          state = consumeSuccess(state, pending.action, { callId: row.callId }, {}, saved);
          outcomes.push({ action: "childResult", status: "ok", result: saved });
        } else outcomes.push({ action: "childResult", status: "skipped" });
      }
      // A creator's answer, read from the app's authenticated record, not the request body.
      if (request.humanResponse && isObj(state.humanInteraction) &&
        state.humanInteraction.requestId === request.humanResponse.requestId && answer?.status === "submitted") {
        state.humanInteraction = { ...state.humanInteraction, response: answer.response };
        outcomes.push({ action: "humanResponse", status: "ok" });
      }

      const actions = request.decision?.actions ?? [];
      const reason = request.decision?.reason ?? "";
      const lastStep = actions.findIndex((item) => difySteps.includes(item.action));
      for (const [index, item] of actions.entries()) {
        const { action: name, ...args } = item;
        const guardAction = name === "service" ? String(args.service ?? "") : name;
        const final = name === "service" && args.final === true;
        const childArgs = name === "service" ? omit(args, ["final"]) : args;
        if (refusal || reply.next !== managerModel().next) {
          outcomes.push({ action: name, status: "skipped" });
          continue;
        }
        if (lastStep !== -1 && index > lastStep) {
          // S4: a specialist, question, wait or pause ends the decision.
          ({ state, refusal } = refuse(state, name, args, null, {
            rejected: "A specialist, question, wait or pause must be the decision's last action.",
          }));
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (refusedAt?.index === index) {
          ({ state, refusal } = refuse(state, guardAction, childArgs, guardPending(c, state, guardAction, childArgs, reason),
            { appReason: refusedAt.reason }));
          refusal = { action: name, reason: refusal!.reason };
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        c.checkpoint = state;
        let step: GuardStep;
        try {
          step = guardMain(c, { action: guardAction, request_json: JSON.stringify(childArgs), reason });
        } catch (error) {
          if (!(error instanceof GuardInvalid) && !(error instanceof SyntaxError)) throw error;
          reply = { ...pauseReply("The booklet manager sent a request the app cannot accept (" + error.message +
            "). Continue the booklet to try again.", "invalid_request", null, null) };
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (step.action === "rejected") {
          ({ state, refusal } = refuse(state, guardAction, childArgs, step.checkpoint.state.pending, { rejected: step.reason }));
          refusal = { action: name, reason: refusal!.reason };
          outcomes.push({ action: name, status: "refused" });
          continue;
        }
        if (step.action === "pause") {
          state = step.checkpoint.state;
          reply = { next: "pause", reason: step.reason, code: step.code };
          outcomes.push({ action: name, status: "ok" });
          continue;
        }
        if (step.action === "wait") {
          state = { ...step.checkpoint.state };
          reply = { next: "wait", waitForm: step.waitForm };
          outcomes.push({ action: name, status: "ok" });
          continue;
        }
        if (name === "retain_original" || name === "reconcile_work") {
          const done = early.get(index)!;
          if (done.error !== undefined) {
            if (!isRefusal(done.error)) throw done.error;
            ({ state, refusal } = refuse(state, name, args, step.checkpoint.state.pending,
              { appReason: refusalReason(done.error, args) }));
            outcomes.push({ action: name, status: "refused" });
            continue;
          }
          const result = done.result as Obj;
          state = consumeSuccess(state, name, args, result, result);
          outcomes.push({ action: name, status: "ok", result: result as never });
          continue;
        }
        if (name === "service") {
          await service(step, final, index);
          continue;
        }
        await refresh();
        const result = await run(name, step.request, index);
        const saved = name === "request_human"
          ? { document: { kind: "human_response", id: result.requestId }, presentationHash: result.presentationHash }
          : result;
        state = consumeSuccess(state, name, step.request, result, saved);
        outcomes.push({ action: name, status: "ok", result: (name === "request_human" ? saved : result) as never });
        if (name === "index") {
          await refresh();
          c.index = s.production.subjects.map((subject) => ({ id: subject.id,
            artifacts: subject.artifacts.map((artifact) => ({ id: artifact.id })) }));
          c.indexComplete = true;
        }
        if (name === "request_human") reply = { next: "ask", form: String(result.formContent) };
        if (name === "complete") reply = { next: "finish" };
      }

      /** Register new work, recall registered work, then dispatch it, as the carried node did. */
      async function service(first: GuardStep, final: boolean, index: number): Promise<boolean> {
        let child: Obj;
        if (first.action === "begin_work") {
          await refresh();
          const registered = await run("begin_work", first.request, index);
          state = consumeSuccess(state, "begin_work", first.request, registered, omit(registered, ["childRequest"]));
          child = registered.childRequest;
          const row = await bound.collection<WorkV2>("bookletWork").findOne({
            ownerId: actor.uid, productionId: p._id, callId: child.callId,
          });
          if (row) {
            const fact = deps.workFact({ ...row, resultAvailable: row.resultPayload !== undefined });
            c.work = [fact, ...(c.work ?? []).filter((w: Obj) => w.callId !== fact.callId)];
          }
          c.checkpoint = state;
          const decision = carriedDecision(JSON.stringify(child), c, { generateNeedsPreflight: false });
          const step = guardMain(c, decision, JSON.stringify(child), decision);
          if (step.action === "rejected") {
            ({ state, refusal } = refuse(state, String(decision.action), child, step.checkpoint.state.pending, { rejected: step.reason }));
            refusal = { action: "service", reason: refusal!.reason };
            outcomes.push({ action: "service", status: "refused" });
            return false;
          }
          if (step.action === "pause") {
            state = step.checkpoint.state;
            reply = { next: "pause", reason: step.reason, code: step.code };
            outcomes.push({ action: "service", status: "ok" });
            return false;
          }
          if (step.action === "wait") {
            state = { ...step.checkpoint.state };
            reply = { next: "wait", waitForm: step.waitForm };
            outcomes.push({ action: "service", status: "ok" });
            return false;
          }
          first = step;
        }
        // One paid authorization per call: registered → dispatching (S5).
        await refresh();
        const dispatched = await run("begin_work", {
          action: "dispatch", callId: first.request.callId, requestHash: first.dispatch.requestHash, aiModeProtocol: 1,
        }, index);
        const pending = { ...first.checkpoint.state.pending, ...(final ? { final: true } : {}) };
        if (dispatched.simulated === true) {
          // Fake: the app finished this step at dispatch; the exchange goes on in the same call.
          const saved = { document: { kind: "work", id: first.request.callId }, requestHash: dispatched.requestHash,
            status: dispatched.status, simulated: true };
          state = consumeSuccess(state, first.action, first.request, dispatched, saved);
          outcomes.push({ action: "service", status: "ok", result: saved });
          return true;
        }
        state = { ...state, pending };
        reply = { next: "child:" + first.action, request: JSON.stringify(first.request) };
        outcomes.push({ action: "service", status: "ok", result: { callId: dispatched.callId, status: dispatched.status } });
        return true;
      }

      state = fitCheckpoint(p.checkpointVersion, fence, state);
      const closed = await bookletRepositoryV2(bound, actor, undefined, { atomicMutations: true })
        .closeExchange(p._id, { fence, expectedCheckpointVersion: s.production.checkpointVersion, state });
      const result: Stored = {
        next: reply.next ?? managerModel().next, version: closed.version, fence: closed.fence ?? fence + 1,
        outcomes, refusal, request: reply.request ?? "", form: reply.form ?? "", waitForm: reply.waitForm ?? "",
        reason: reply.reason ?? "", code: reply.code ?? "",
      };
      await receipts.insertOne({ _id: key, ownerId: actor.uid, productionId: p._id, inputHash, result,
        scope: "exchange-v2:" + p._id, key: String(request.fence ?? "first") + ":" + authorized._id, createdAt: new Date() } as never);
      return done(result);
    });
  }

  /** After the commit: the context for a decision and the next child's originals. */
  async function finish(
    stored: Stored,
    production: Obj,
    outside: (production: Obj) => Scope,
    context: ToolContext,
  ) {
    const model = managerModel();
    let reply: ExchangeReply = { ...stored, model: model.model, context: "" };
    let attached: { data: Uint8Array; mimeType: string }[] = [];
    if (reply.next === "decide" || reply.next === "decide-strong" || reply.next === "ask") {
      const facts = (await deps.effects.context({ aiModeProtocol: 1 }, outside(production))) as Obj;
      // The facts node's gate: reason only while usage, cancellation and the lease allow it.
      const canReason = facts.usage?.canReason ?? facts.usage?.canDispatch;
      if (reply.next !== "ask" && (facts.state === "completed" || !canReason || facts.cancelled || facts.leaseHeld))
        reply = { ...reply, next: "pause", code: facts.state === "completed" ? "completed" : "usage_gate",
          reason: facts.state === "completed" ? "The booklet is complete."
            : "The booklet manager cannot take another step now: its calls, spending, limits, AI mode or cancellation do not allow it. Continue the booklet once that changes." };
      else reply = { ...reply, context: JSON.stringify(facts) };
    }
    if (reply.next.startsWith("child:") && reply.request) {
      const child = JSON.parse(reply.request) as Obj;
      const references = bookletReferencesV2Schema.safeParse(child.references ?? []);
      if (references.success && references.data.length) {
        const media = bookletMedia(deps.getDb(), outside(production).actor, { documentVersion: 2, maxBytes: 8 * 1024 * 1024 });
        for (const ref of references.data) {
          context.signal.throwIfAborted();
          const original = await media.read(String(production._id), ref.assetId);
          if (original.asset.originalAssetId || original.asset.sha256 !== ref.sha256 || original.asset.bytes !== ref.bytes)
            throw bookletConflict("Source must match its exact retained original identity.");
          attached.push({ data: original.bytes, mimeType: original.asset.mime });
        }
      }
    }
    if (JSON.stringify(reply).includes(outside({}).secret)) {
      reply = pauseReply("Private Run context cannot be returned.", "invalid_request", reply.version, reply.fence);
      attached = [];
    }
    return { reply, images: attached };
  }

  /** Wait for the worker to record a dispatched call's result; read the provider if it is slow. */
  async function waitForResult(db: Db, actor: { uid: string; authTime: number }, production: Obj, callId: string, context: ToolContext) {
    const pending = isObj(production.checkpoint) ? production.checkpoint.pending : null;
    if (!isObj(pending) || pending.callId !== callId) return;
    const read = () => db.collection<WorkV2>("bookletWork").findOne({ ownerId: actor.uid, productionId: production._id, callId });
    let row = await read();
    const waiting = () => row?.status === "dispatching" && row.resultPayload === undefined && pending.action === row.service;
    const started = performance.now();
    let readbacks = 0;
    let reading = false;
    while (waiting() && !context.signal.aborted && performance.now() - started < exchangeResultWait.ms) {
      const due = [exchangeResultWait.readbackAfterMs, exchangeResultWait.secondReadbackAfterMs][readbacks];
      if (!reading && due !== undefined && performance.now() - started >= due) {
        readbacks += 1;
        reading = true;
        // Not awaited: a slow provider must not hide a result the worker records meanwhile.
        void exchangeResultWait
          .readback(db, actor, String(production._id), callId, AbortSignal.timeout(exchangeResultWait.readbackTimeoutMs))
          .catch(() => undefined)
          .finally(() => {
            reading = false;
          });
      }
      await new Promise((resolve) => setTimeout(resolve, exchangeResultWait.pollMs));
      row = await read();
    }
    context.signal.throwIfAborted();
    if (performance.now() - started > exchangeResultWait.pollMs) context.phase?.("resultWait", performance.now() - started);
  }
}

/**
 * The facts the guard reads for the other actions, from the production alone: the same
 * values the context tool gives for them.
 */
function productionFacts(s: Scope): Obj {
  const p = s.production;
  return {
    productionId: p._id, version: p.version, state: p.lifecycleState, checkpointVersion: p.checkpointVersion,
    checkpoint: p.checkpoint ?? {}, fence: p.fenceCounter,
    leaseHeld: !!p.mutationLease && p.mutationLease.expiresAt > new Date(), cancelled: s.job.cancelRequested,
    index: p.subjects.map((subject) => ({ id: subject.id, artifacts: subject.artifacts.map((artifact) => ({ id: artifact.id })) })),
    indexComplete: true, sources: [], work: [], assessments: [], corrections: [], usage: {},
  };
}
function stored(reply: ExchangeReply): Stored {
  return omit(reply, ["context", "model"]) as Stored;
}
function refuse(state: Obj, action: string, request: Obj, pending: Obj | null,
  refusal: { rejected: string } | { appReason: string }) {
  const { state: next, note } = consumeRefusal(state, action, request, pending ?? {}, refusal);
  return { state: next, refusal: { action, reason: note } };
}
/** The pending step the guard would have saved before an app refusal, for its request hash. */
function guardPending(c: Obj, state: Obj, name: string, args: Obj, reason: string) {
  try {
    const step = guardMain({ ...c, checkpoint: state }, { action: name, request_json: JSON.stringify(args), reason });
    return step.checkpoint.state.pending as Obj;
  } catch {
    return null;
  }
}
/** The status and response of a human_response read, whether whole or in sections. */
function answerOf(read: unknown): Obj | null {
  if (!isObj(read)) return null;
  if (read.type === "value" && isObj(read.value)) return read.value;
  if (read.type === "object" && Array.isArray(read.sections))
    return Object.fromEntries(read.sections.filter((s: Obj) => isObj(s) && s.complete === true).map((s: Obj) => [s.key, s.value]));
  return null;
}
function omit<T extends Obj>(value: T, keys: string[]) {
  return Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k))) as T;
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
