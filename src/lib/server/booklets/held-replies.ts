import "server-only";

import { z } from "zod";
import type { Db } from "mongodb";
import type { AiJob } from "../ai/jobs";
import { jobTarget } from "../domains";
import {
  decisionView,
  submitAuthorizedDecision,
  type Decision,
} from "../runs/service";
import { humanRequestV2Schema } from "./documents-v2";

/** The native Human Input appends this placeholder to the retained form body. */
export const formPlaceholder = "\n{{#$output.response#}}";

/**
 * The question a native form shows, from its first card's ID
 * (`request-<requestId>`, written by `requestHuman`), or null.
 */
export function requestIdOfForm(content: string): string | null {
  const block = /^```unibase-ui\n([\s\S]*?)\n```/.exec(content)?.[1];
  if (!block) return null;
  try {
    const id = (JSON.parse(block) as { cards?: { id?: unknown }[] }).cards?.[0]
      ?.id;
    return typeof id === "string" && id.startsWith("request-")
      ? id.slice("request-".length)
      : null;
  } catch {
    return null;
  }
}

/**
 * The one rule that binds a native decision to a Manager question (#64): the
 * same Run, the question's ID on the form's first card, and the exact form the
 * question asked for, as `human_response` matches it.
 */
export function matchesRequest(
  decision: Pick<Decision, "jobId" | "form">,
  human: { runId: string; requestId: string; formContent: string },
) {
  const content = decision.form?.form_content;
  return (
    decision.jobId === human.runId &&
    content === human.formContent + formPlaceholder &&
    requestIdOfForm(content) === human.requestId
  );
}

/**
 * A reply the owner sent, kept on the question's receipt beside `result`, so it
 * can be submitted as soon as the native question exists (#64). `response` and
 * `key` are passed to the submission unchanged, so both submitters agree.
 */
export const heldReplySchema = z.strictObject({
  key: z.string().uuid(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  response: z.json(),
  authTime: z.number().int().nonnegative(),
  at: z.date(),
});
export type HeldReply = z.infer<typeof heldReplySchema>;

type Receipt = {
  _id: string;
  ownerId: string;
  scope: string;
  result: { humanRequest?: unknown };
  reply?: unknown;
};

/**
 * The worker's hook after a question's decision row and form are written: a
 * reply already held for that question is submitted now. Errors are swallowed;
 * a second submission gets the idempotent return or `DECISION_CONFLICT`, and
 * both mean the reply is in.
 */
export async function submitHeldReply(db: Db, job: AiJob, decisionId: string) {
  try {
    const target = jobTarget(job);
    if (target?.kind !== "booklet-production") return;
    const decisions = db.collection<Decision>("runDecisions");
    let decision = await decisions.findOne({
      _id: decisionId,
      uid: job.uid,
      jobId: job._id,
    });
    if (
      !decision ||
      decision.nodeId !== "human" ||
      decision.status !== "pending" ||
      decision.applicationWait
    )
      return;
    // The worker could not store the form: fetch it, the way a reply does.
    if (!decision.form) {
      await decisionView(decision, job, db);
      decision = await decisions.findOne({ _id: decisionId });
      if (!decision?.form) return;
    }
    const requestId = requestIdOfForm(decision.form.form_content);
    if (!requestId) return;
    const receipt = await db
      .collection<Receipt>("bookletRepositoryWrites")
      .findOne({
        ownerId: job.uid,
        scope: "production-v2:" + target.id,
        "result.humanRequest.requestId": requestId,
        reply: { $exists: true },
      });
    const human = humanRequestV2Schema.safeParse(receipt?.result.humanRequest);
    const reply = heldReplySchema.safeParse(receipt?.reply);
    if (
      !human.success ||
      !reply.success ||
      !matchesRequest(decision, human.data)
    )
      return;
    await submitAuthorizedDecision(
      db,
      { uid: job.uid, auth_time: reply.data.authTime },
      job,
      decision,
      {
        key: reply.data.key,
        action: "continue",
        response: reply.data.response,
      },
      { type: "user" },
    );
  } catch {
    // Already submitted by the server, or no longer open: nothing to do.
  }
}
