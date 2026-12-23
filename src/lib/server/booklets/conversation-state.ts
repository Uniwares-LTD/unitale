import "server-only";

import type { AiJob } from "../ai/jobs";
import type { Decision } from "../runs/service";
import type { BookletConversation } from "../../../project/booklets/application-contract";
import {
  checkReply,
  type BookletReply,
} from "../../../project/booklets/turn-contract";
import type { z } from "zod";
import type { humanRequestV2Schema } from "./documents-v2";
import { matchesRequest, type HeldReply } from "./held-replies";
import { confirmedHumanResponse } from "./read-v2";

export const activeStatuses: string[] = [
  "queued",
  "dispatching",
  "running",
  "paused",
];
// A Run's execution ended; the job keeps its status until settlement (#64).
const terminalExecutions = [
  "succeeded",
  "failed",
  "stopped",
  "partial-succeeded",
];
// Job failures that mean the charge for the finished step could not be made.
export const chargeFailures = [
  "decision-outcome-unconfirmed",
  "reconciliation-deadline",
  "usage-unavailable",
  "reservation-closed",
  "settlement-blocked",
  "settlement-failed",
];

export type AskedQuestion = {
  human: z.infer<typeof humanRequestV2Schema>;
  createdAt: Date;
  // The owner's reply, held on the question's receipt until it is submitted.
  reply: HeldReply | null;
};

type Turn = BookletConversation["turns"][number];

/**
 * The turns, `working`, `charge` and the coarse activity of one booklet, from
 * the reads the book page and the library share (#64). Pure: the same reads
 * give the same answer on both pages.
 */
export function conversationState(input: {
  production: {
    subjects: {
      artifacts: { id: string; currentRevisionId: string | null }[];
    }[];
  };
  asked: AskedQuestion[];
  decisions: Decision[];
  statusOf: Map<string, string>;
  latest: Pick<
    AiJob,
    "_id" | "status" | "failure" | "execution" | "applicationWait"
  > | null;
  late: Map<string, string>;
  now: number;
}) {
  const { production, asked, decisions, statusOf, latest, late, now } = input;
  const terminal =
    !!latest?.execution && terminalExecutions.includes(latest.execution.status);
  const turns: Turn[] = asked.map(({ human, createdAt, reply: held }) => {
    const matches = decisions.filter((d) => matchesRequest(d, human));
    const decision = matches.length === 1 ? matches[0] : undefined;
    const response = confirmedHumanResponse(decision);
    const checked =
      response.status === "submitted"
        ? checkReply(human.turn!, response.response)
        : null;
    const lateText = late.get(human.requestId);
    // Text typed after expiry (on Continue) is this question's answer.
    const answered = checked?.ok
      ? checked.reply
      : lateText !== undefined
        ? {
            version: 1 as const,
            kind: "answer" as const,
            choices: [],
            text: lateText,
          }
        : null;
    // A Run whose execution ended answers nothing more, though it may still
    // be settling.
    const active =
      activeStatuses.includes(statusOf.get(human.runId) ?? "") &&
      !(terminal && latest?._id === human.runId);
    let status: Turn["status"];
    if (answered) status = "answered";
    else if (isStale(production, human.targets)) status = "stale";
    else if (!decision)
      // The question shows from its record as soon as it is asked (S2).
      // Ambiguous native matches are never answerable here.
      status = matches.length || !active ? "closed" : held ? "sent" : "open";
    else if (
      decision.status === "expired" ||
      (decision.form?.expiration_time ?? Infinity) * 1000 < now
    )
      // While a later Run works, as after a change on a finished book, the question
      // it left behind takes no answer: the book is working, not paused at it (G23).
      status =
        latest &&
        latest._id !== human.runId &&
        activeStatuses.includes(latest.status) &&
        !terminal
          ? "closed"
          : "expired";
    else if (latest?._id === human.runId && decision.status === "unknown")
      status = "confirming";
    else if (latest?._id === human.runId && decision.status === "submitting")
      status = "sent";
    else
      status =
        decision.status === "pending" && active
          ? held
            ? "sent"
            : "open"
          : "closed";
    // A sent reply shows at once, from the held reply or the submission.
    const sent =
      status === "sent"
        ? checkReply(
            human.turn!,
            held?.response ?? decision?.intent?.response ?? null,
          )
        : null;
    return {
      requestId: human.requestId,
      createdAt: createdAt.toISOString(),
      status,
      turn: human.turn!,
      reply: answered ?? (sent?.ok ? (sent.reply as BookletReply) : null),
    };
  });
  let charge: BookletConversation["charge"] = null;
  if (terminal && latest) {
    if (chargeFailures.includes(latest.failure ?? "")) charge = "failed";
    else if (["succeeded", "failed", "cancelled"].includes(latest.status))
      charge = "settled";
    // `unknown`: the worker settles it again, as after Continue on a finished book.
    else if ([...activeStatuses, "unknown"].includes(latest.status))
      charge = "confirming";
  }
  const confirming = turns.some((t) => t.status === "confirming");
  // A finished Run shows its result before settlement (row 6, S1).
  const working =
    !!latest &&
    activeStatuses.includes(latest.status) &&
    !terminal &&
    !confirming &&
    !turns.some((t) => t.status === "open");
  let activity: "confirming" | "retry" | "queued" | "work" | null = null;
  if (charge === "failed") activity = null;
  else if (
    confirming ||
    (latest &&
      ["unknown", "needs-review", "settlement-blocked"].includes(latest.status))
  )
    activity = "confirming";
  else if (working && latest) {
    if (latest.applicationWait) activity = "retry";
    else if (latest.status === "queued") activity = "queued";
    else activity = "work";
  }
  return { turns, working, charge, activity };
}

export function isStale(
  p: {
    subjects: {
      artifacts: { id: string; currentRevisionId: string | null }[];
    }[];
  },
  targets: { artifactId: string; revisionId: string }[],
) {
  return targets.some(
    (t) =>
      !p.subjects.some((s) =>
        s.artifacts.some(
          (a) => a.id === t.artifactId && a.currentRevisionId === t.revisionId,
        ),
      ),
  );
}
