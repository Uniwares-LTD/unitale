import "server-only";
import type { ClientSession, Db } from "mongodb";
import type { CreditActor } from "../store/credit-types";
import { fingerprint } from "../foundation/canonical";
import {
  startConsumption,
  continueConsumption,
  finishConsumptionWorkflow,
  quoteRevision,
  startRevision,
  getConsumptionOrder,
} from "../commerce/orders";
import { bookletContext, bookletConflict } from "./context";
import { changeAllowance } from "./change-allowance";
import { redoneItems } from "./change-scope";
import { id } from "./documents";
import {
  revisionRequestSchema,
  validateBookletRevisionScope,
  type RevisionRequest,
} from "./lifecycle";

// Financial/lifecycle facts only. Manager owns creative acceptance and next actions.
// Existing commerce journals supply charge/continuation idempotency and verified
// termination. No provider dispatch or second scheduler lives in this service.
/**
 * The checkpoint a Run the creator starts begins from: its loop and refusal counts reset,
 * as after a Manager pause, and a refusal that ended the last Run marked as possibly
 * stale. A Run the app ended (a stop, a changed step, a usage gate) kept them, and the
 * next Run paused on the old refusal without trying anything (staging 2026-12-21). It
 * stays a refusal, so the newest finished work still stands in for a refused save.
 */
function freshRun<T>(checkpoint: T): T {
  if (
    checkpoint === null ||
    typeof checkpoint !== "object" ||
    Array.isArray(checkpoint)
  )
    return checkpoint;
  const c = checkpoint as Record<string, unknown>;
  const refusals = Array.isArray(c.refusals) && c.refusals.length > 0;
  if (!c.idle && !refusals && !refusedLast(c.lastResult)) return checkpoint;
  return {
    ...c,
    ...(c.idle ? { idle: 0 } : {}),
    ...(refusals ? { refusals: [] } : {}),
    ...(refusedLast(c.lastResult)
      ? {
          lastResult: {
            refused: true,
            action: String((c.lastResult as { action?: unknown }).action ?? ""),
            note: "Act on the current context: the creator restarted the book, so the refusal before may no longer hold.",
          },
        }
      : {}),
  } as T;
}

/** Whether a checkpoint's last result is an app refusal. */
function refusedLast(result: unknown) {
  return (
    result !== null &&
    typeof result === "object" &&
    (result as { refused?: unknown }).refused === true
  );
}

export function bookletLifecycleV2(
  db: Db,
  actor: CreditActor,
  now = () => new Date(),
) {
  const c = bookletContext(db, actor, now);
  const owned = (productionId: string) =>
    c.transaction((session) => c.owned(id.parse(productionId), session, 2));
  async function releasePrevious(
    productionId: string,
    orderId: string,
    requestedWorkflowId: string,
  ) {
    // Exact repeats belong to the existing commerce journal. They must never
    // release a newer flow, including an unbound or still-running successor.
    if (
      await db.collection("consumptionWorkflows").findOne({
        _id: requestedWorkflowId as never,
        uid: actor.uid,
        orderId,
      })
    )
      return;
    const order = await getConsumptionOrder(db, actor, orderId);
    if (order.value.targetId !== productionId)
      throw bookletConflict("Run target mismatch.");
    if (order.activeWorkflow && order.activeWorkflow !== requestedWorkflowId)
      // Existing service rechecks terminal job evidence atomically. Unknown or
      // unbound predecessors remain busy; no provider call or new queue is used.
      await finishConsumptionWorkflow(db, actor, orderId, order.activeWorkflow);
  }
  // #41: in the paying transaction, only the book's latest version (or one
  // whose newer version is still an unpaid draft) may start a page edit.
  // Writing the book makes an overlapping new-version start conflict.
  async function latestVersion(
    live: { _id: string; bookletId: string },
    session: ClientSession,
  ) {
    const books = db.collection<{
      _id: string;
      currentProductionId: string | null;
    }>("bookletBooks");
    const book = await books.findOne(
      { _id: live.bookletId, ownerId: actor.uid, "deletion.deletedAt": null },
      { session, projection: { currentProductionId: 1 } },
    );
    let latest = book?.currentProductionId === live._id;
    if (book?.currentProductionId && !latest) {
      const current = await db
        .collection<{ lifecycleState: string; sourceProductionId?: string }>(
          "bookletProductions",
        )
        .findOne(
          { _id: book.currentProductionId as never, ownerId: actor.uid },
          { session, projection: { lifecycleState: 1, sourceProductionId: 1 } },
        );
      latest =
        current?.lifecycleState === "draft" &&
        current.sourceProductionId === live._id;
    }
    if (!book || !latest)
      throw bookletConflict("Only the latest finished version can be edited.");
    await books.updateOne(
      { _id: live.bookletId, ownerId: actor.uid },
      { $set: { updatedAt: now() } },
      { session },
    );
  }
  return {
    async start(productionId: string) {
      const p = await owned(productionId);
      return startConsumption(
        db,
        actor,
        p.orderId,
        "booklet-initial",
        async (session, order) => {
          const live = await c.owned(productionId, session, 2);
          if (live.lifecycleState !== "draft")
            throw bookletConflict("Production already started.");
          // #41: a new version never starts while a page edit on its source runs.
          if (live.sourceProductionId) {
            const source = await db
              .collection<{ lifecycleState: string }>("bookletProductions")
              .findOne(
                { _id: live.sourceProductionId as never, ownerId: actor.uid },
                { session, projection: { lifecycleState: 1 } },
              );
            if (source?.lifecycleState !== "completed")
              throw bookletConflict(
                "Wait until the work in progress on this book finishes.",
              );
            // Write the book, as a page edit's start does, so the two
            // transactions conflict instead of both committing.
            await db
              .collection<{ _id: string }>("bookletBooks")
              .updateOne(
                { _id: live.bookletId, ownerId: actor.uid },
                { $set: { updatedAt: now() } },
                { session },
              );
          }
          live.lifecycleState = "in-progress";
          live.expiresAt =
            order.value.terms.entitlementDays === null
              ? null
              : new Date(
                  now().getTime() +
                    order.value.terms.entitlementDays * 86400000,
                );
          // D23: this paying transaction checked the account; a new Run starts unflagged.
          delete live.stopRequested;
          await c.save(live, live.version, session);
        },
      );
    },
    async continue(
      productionId: string,
      requestId: string,
      lateReply?: { requestId: string; text: string },
      options: { refuseStopped?: boolean } = {},
    ) {
      id.parse(requestId);
      const p = await owned(productionId);
      const flowId = fingerprint([p.orderId, "continue", requestId]);
      await releasePrevious(productionId, p.orderId, flowId);
      return continueConsumption(
        db,
        actor,
        p.orderId,
        requestId,
        fingerprint([productionId, requestId]),
        async (session) => {
          const live = await c.owned(productionId, session, 2);
          await c.entitled(live, session);
          if (
            live.lifecycleState !== "in-progress" ||
            (live.expiresAt && live.expiresAt <= now())
          )
            throw bookletConflict("Only unfinished production can continue.");
          // The server's own continuation never clears a stop flagged since it looked.
          if (options.refuseStopped && live.stopRequested)
            throw bookletConflict("The booklet was stopped.");
          // The new Run counts its limits from the records first: the saved totals (D21)
          // may be older than the last Run's end, and would pause it once more.
          delete live.usage;
          // Saved with the flow, so a resume after a refused start keeps it.
          if (lateReply) live.pendingLateReply = { flowId, ...lateReply };
          else delete live.pendingLateReply;
          // D23: this paying transaction checked the account; a new Run starts unflagged.
          delete live.stopRequested;
          // A Continue answers the pause: its reason described the book then, and a stale
          // one kept the Manager pausing on a gate that had opened (#64, P7 real journey 2).
          const checkpoint = live.checkpoint;
          if (
            checkpoint !== null &&
            typeof checkpoint === "object" &&
            !Array.isArray(checkpoint) &&
            (checkpoint.pending as { action?: unknown } | null | undefined)
              ?.action === "pause"
          )
            live.checkpoint = { ...checkpoint, pending: null };
          // A new Run counts its own loop and refusals, as after a Manager pause: a Run
          // the app ended (a stop, a changed step, a usage gate) kept them, and one more
          // refusal after Continue ended the next Run at once.
          // Only the creator's Continue: the server's own continuation keeps them, so a
          // loop it resumes still reaches its limit.
          if (!options.refuseStopped)
            live.checkpoint = freshRun(live.checkpoint);
          await c.save(live, live.version, session);
        },
      );
    },
    async finishRun(productionId: string, workflowId: string) {
      const p = await owned(productionId);
      return finishConsumptionWorkflow(db, actor, p.orderId, workflowId);
    },
    async quoteRevision(productionId: string, raw: RevisionRequest) {
      const value = revisionRequestSchema.parse(raw);
      const p = await c.transaction(async (session) => {
        const p = await c.owned(productionId, session, 2);
        await c.entitled(p, session);
        validateBookletRevisionScope(p, value);
        return p;
      });
      const { expectedVersion, ...request } = value;
      return quoteRevision(db, actor, p.orderId, {
        ...request,
        inputHash: fingerprint([request.inputHash, expectedVersion]),
      });
    },
    async startRevision(
      productionId: string,
      raw: RevisionRequest,
      quoteHash: string,
      credits: number,
      /** The open question the creator typed this change at, when there is one. */
      questionRequestId?: string,
    ) {
      const value = revisionRequestSchema.parse(raw);
      const p = await owned(productionId);
      await releasePrevious(
        productionId,
        p.orderId,
        fingerprint([p.orderId, "revision", value.requestId]),
      );
      const { expectedVersion, ...request } = value;
      return startRevision(
        db,
        actor,
        p.orderId,
        {
          ...request,
          inputHash: fingerprint([request.inputHash, expectedVersion]),
        },
        quoteHash,
        credits,
        async (session) => {
          const live = await c.owned(productionId, session, 2);
          await c.entitled(live, session);
          validateBookletRevisionScope(live, value);
          await latestVersion(live, session);
          const previous =
            live.openRevisionChargeIds ??
            (live.revisionChargeId ? [live.revisionChargeId] : []);
          live.revisionChargeId = fingerprint([
            live.orderId,
            "revision",
            request.requestId,
          ]);
          // R06: before the book is assembled, an earlier change not yet shown again stays
          // open beside this one, so its remaining work is not refused; a finished book's
          // change replaces the scope.
          live.openRevisionChargeIds = [
            ...(live.currentManifestRevisionId === null
              ? previous.filter((id) => id !== live.revisionChargeId)
              : []),
            live.revisionChargeId,
          ].slice(-8);
          // #309: the change brings its own calls, for the work it redoes in the book as it
          // stands now. A repeated start never gets here: its flow is already saved.
          live.changeAllowances = [
            ...(live.changeAllowances ?? []),
            changeAllowance(
              live.revisionChargeId,
              await redoneItems(db, actor.uid, live, value, session),
            ),
          ];
          live.lifecycleState = "in-progress";
          // D23: this paying transaction checked the account; a new Run starts unflagged.
          delete live.stopRequested;
          // The creator started this Run: it counts its own loop and refusals.
          live.checkpoint = freshRun(live.checkpoint);
          // A change typed at a question is recorded with that question, as data the Manager
          // reads (what the app started, never a decision about what to do): the new Run
          // starts with it, and the next question replaces it.
          const asked = (live.checkpoint as Record<string, unknown> | null)
            ?.humanInteraction as Record<string, unknown> | undefined;
          if (
            questionRequestId &&
            asked &&
            typeof asked === "object" &&
            asked.requestId === questionRequestId
          )
            live.checkpoint = {
              ...(live.checkpoint as Record<string, unknown>),
              humanInteraction: {
                ...asked,
                change: {
                  category: value.category,
                  subjects: [...value.subjects],
                },
              },
            };
          await c.save(live, live.version, session);
        },
      );
    },
  };
}
