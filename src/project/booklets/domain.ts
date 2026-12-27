import "server-only";
import type { DomainAdapter } from "../../lib/server/domains";
import {
  bookletContext,
  bookletConflict,
} from "../../lib/server/booklets/context";
import { validateBookletApproval } from "../../lib/server/booklets/lifecycle";
import {
  bookletNodeObservedV2,
  observeBookletNodeV2,
} from "../../lib/server/booklets/observations-v2";
import { resumeBookletRetryV2 } from "../../lib/server/booklets/retry-v2";
import { signalBooklet } from "../../lib/server/booklets/signals";
import { checkBookletSteps } from "../../lib/server/booklets/step-limits";
import {
  continueSettled,
  markAutoContinue,
} from "../../lib/server/booklets/auto-continue";

export const bookletDomain: DomainAdapter = {
  id: "booklet",
  version: "1",
  kind: "booklet-production",
  // The picker route is supplied with the T21 creator UI. No production
  // orchestrator is registered until T20 and no endpoint is installed here.
  picker: { label: "Booklet production", path: "/api/booklets" },
  async own(db, uid, id, session) {
    await bookletContext(db, { uid, authTime: 0 }).owned(id, session);
  },
  async admit(db, uid, id, session) {
    await this.own(db, uid, id, session);
    throw bookletConflict(
      "Start from booklet admission so its paid entitlement is bound to the Run.",
    );
  },
  async apply(db, intent, session) {
    // A terminal orchestrator Run does not itself approve or complete a book.
    await this.own(db, intent.uid, intent.target.id, session);
  },
  approval: validateBookletApproval,
};

// V2 retains product-only financial admission. Manager selects creative acceptance;
// applying a terminal Run never completes a booklet or applies a v1 approval gate.
export const bookletDomainV2: DomainAdapter = {
  id: "booklet",
  version: "2",
  kind: "booklet-production",
  picker: bookletDomain.picker,
  observeNode: observeBookletNodeV2,
  observesNode: bookletNodeObservedV2,
  applicationWaitNodes: ["retry-wait"],
  resumePaused: resumeBookletRetryV2,
  // A specialist call past its limit is stopped (#64, checkpoint 7, D19).
  checkSteps: (db, job, limits) => checkBookletSteps(db, job, limits),
  // A reply sent before its question's decision row existed (#64).
  async formStored(db, job, decisionId) {
    const { submitHeldReply } =
      await import("../../lib/server/booklets/held-replies");
    await submitHeldReply(db, job, decisionId);
  },
  // The book page's long poll wakes on this (#64, commitment 8).
  async changed(db, job) {
    if (job.run?.target?.kind === "booklet-production")
      await signalBooklet(db, job.run.target.id);
  },
  // A Run that ended at its step budget, or crashed, carries on without the creator (#64, K8).
  settling: (db, job, result, session) =>
    markAutoContinue(db, job, result, session),
  settled: (db, job) => continueSettled(db, job),
  async own(db, uid, id, session) {
    await bookletContext(db, { uid, authTime: 0 }).owned(id, session, 2);
  },
  async admit(db, uid, id, session) {
    await this.own(db, uid, id, session);
    throw bookletConflict(
      "Start from booklet admission so its paid entitlement is bound to the Run.",
    );
  },
  async apply(db, intent, session) {
    await this.own(db, intent.uid, intent.target.id, session);
  },
};
