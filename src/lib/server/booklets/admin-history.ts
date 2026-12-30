import "server-only";
import type { Db } from "mongodb";
import type { shownPause } from "../../../project/booklets/application-contract";
import {
  pauseMessageFor,
  stopKeyOf,
  type PauseMessage,
} from "../../../project/booklets/page-progress";
import {
  bookletReplySchema,
  turnQuestions,
  type BookletReply,
  type BookletTurn,
} from "../../../project/booklets/turn-contract";
import { aiJobs, type AiJob } from "../ai/jobs";
import { redactEvidence } from "../execution/measurements";
import { humanRequestV2Schema } from "./documents-v2";
import { chargeFailures } from "./conversation-state";
import {
  autoContinueShowMs,
  endedEarly,
  outcomeOf,
  usageReasonFromOutcome,
  workflowCrashed,
} from "./page-state";

// The administrator's debug history of one booklet (#228): what the owner typed and
// was shown, each Run, and every recorded failure, oldest first. It only reads records
// that already exist, on the caller's read-only database. Each source has a limit, and
// the page says when one was reached, so a shortened history never looks complete.

export type AdminHistoryKind =
  "owner" | "shown" | "run" | "pause" | "step" | "refusal" | "credits";
export type AdminHistoryEntry = {
  id: string;
  at: string;
  kind: AdminHistoryKind;
  title: string;
  /** Owner, Manager or app text, as stored; bounded and stripped of access strings. */
  detail: string | null;
  /** The pause the owner's page showed; the page adds its current wording. */
  pause: PauseMessage | null;
  /** The Manager's own sentence stood under that pause, in place of the general advice. */
  said: boolean;
  error: boolean;
  ids: { label: string; value: string }[];
};
export type AdminHistory = {
  entries: AdminHistoryEntry[];
  /** Sources with more records than were read; their oldest records are missing. */
  shortened: string[];
};

const sourceLimit = 300;
const detailMax = 4000;
// A Run has ended for the owner in these states, whatever its settlement still does.
const ended = ["succeeded", "failed", "cancelled"];
const endedExecutions = ["succeeded", "failed", "stopped", "partial-succeeded"];
// The worker gave up on these. `unknown` is not one: it is the state between two polls
// of a Run that is still working.
const stuck = ["needs-review", "settlement-blocked"];

const bounded = (safe: string) =>
  safe.length > detailMax ? `${safe.slice(0, detailMax)}…` : safe;
const text = (value: unknown) =>
  typeof value === "string" && value.trim()
    ? bounded(String(redactEvidence(value.trim())))
    : null;
// What the owner typed or read may say "basic" or "bearer" before an ordinary word ("a
// bearer of gifts", "the cupbearer of the king"): only what follows such a pair is checked
// for a credential. An ordinary word has at most 15 letters and hyphens, lower case after
// the first, so a mixed-case, long or numbered token stays hidden. App and provider text
// never gets this exception.
const plainWords =
  /((?:[Bb]asic|[Bb]earer)\s+(?=[A-Za-z][a-z-]{0,14}[.,;:!?]*(?:[\s)"'’”]|$)))/;
const ownerText = (value: unknown) =>
  typeof value === "string" && value.trim()
    ? bounded(
        value
          .trim()
          .split(plainWords)
          .map((part, n) => (n % 2 ? part : String(redactEvidence(part))))
          .join(""),
      )
    : null;
const lines = (...values: (string | null | undefined | false)[]) =>
  text(values.filter(Boolean).join("\n"));
const ids = (values: Record<string, string | null | undefined>) =>
  Object.entries(values).flatMap(([label, value]) =>
    value ? [{ label, value }] : [],
  );

/** A question as the owner read it, in plain lines. */
export function turnText(turn: BookletTurn) {
  return turn.parts
    .map((part) => {
      switch (part.type) {
        case "prose":
          return part.text;
        case "question":
        case "styles":
          return [
            part.prompt,
            ...part.options.map((option) => `• ${option.label}`),
          ].join("\n");
        case "overview":
          return [
            part.title,
            ...part.facts.map((fact) => `${fact.label}: ${fact.value}`),
          ].join("\n");
        case "synopsis":
          return `${part.title}\n${part.body}`;
        case "character":
        case "location":
          return `${part.name}: ${part.description}`;
        case "image":
          return `[Picture] ${part.alt}`;
        case "approval":
          return `[Approve or change] ${part.subject}`;
        case "milestone":
          return part.label;
      }
    })
    .join("\n");
}

/** An answer with the labels the owner chose, not their option IDs. */
export function replyText(turn: BookletTurn, reply: BookletReply): string {
  if (reply.kind === "approve") return "Approved";
  if (reply.kind === "changes") return `Asked for a change: ${reply.text}`;
  const answer = (
    options: { id: string; label: string }[],
    value: { choices: string[]; text: string },
  ) =>
    [
      ...value.choices.map(
        (id) => options.find((option) => option.id === id)?.label ?? id,
      ),
      value.text,
    ]
      .filter(Boolean)
      .join("\n");
  if (reply.kind === "answers")
    return reply.items
      .map((item) => {
        const asked = turnQuestions(turn).find((q) => q.id === item.partId);
        return `${asked?.prompt ?? item.partId}\n${answer(asked?.options ?? [], item.reply)}`;
      })
      .join("\n");
  return answer(
    turn.parts.flatMap((part) =>
      part.type === "question" || part.type === "styles" ? part.options : [],
    ),
    reply,
  );
}

type Receipt = {
  _id: string;
  createdAt: Date;
  key?: string;
  result: {
    humanRequest?: unknown;
    refusal?: { action?: unknown; reason?: unknown } | null;
    outcomes?: { action: string; status: string }[];
    code?: string;
    reason?: string;
  };
  reply?: { response?: unknown; at?: Date };
};
type WorkRow = {
  _id: string;
  callId: string;
  runId: string;
  service: string;
  operation: string;
  targetIds: string[];
  status: string;
  retryOrdinal: number;
  retryable: boolean;
  failureReason?: string;
  dispatchedAt?: Date;
  updatedAt: Date;
  stop?: { stoppedAt: Date; limitSeconds: number };
};

/** `db` must be the read-only view; the caller has already checked the administrator. */
export async function adminBookletHistory(
  db: Db,
  production: {
    _id: string;
    ownerId: string;
    orderId?: string;
    createdAt?: Date;
    brief?: { idea?: string } | null;
  },
  /** The pause the owner's page shows now: it decides for the newest Run. */
  shown: ReturnType<typeof shownPause>,
): Promise<AdminHistory> {
  const { _id: productionId, ownerId } = production;
  const shortened: string[] = [];
  // Newest first, so a shortened history keeps the records around the last failure.
  const capped = <T>(name: string, rows: T[]) => {
    if (rows.length > sourceLimit) shortened.push(name);
    return rows.slice(0, sourceLimit).reverse();
  };
  const page = { sort: { createdAt: -1, _id: -1 } as const };
  const receipts = db.collection<Receipt>("bookletRepositoryWrites");
  const receiptFields = {
    createdAt: 1,
    key: 1,
    reply: 1,
    "result.humanRequest": 1,
    "result.refusal": 1,
    "result.outcomes.action": 1,
    "result.outcomes.status": 1,
    "result.code": 1,
    "result.reason": 1,
  } as const;
  const [asked, stopped, jobs, work, tools, charges] = await Promise.all([
    receipts
      .find(
        {
          ownerId,
          productionId,
          "result.humanRequest.turn": { $type: "object" },
        },
        { ...page, limit: sourceLimit + 1, projection: receiptFields },
      )
      .toArray(),
    receipts
      .find(
        {
          ownerId,
          productionId,
          scope: "exchange-v2:" + productionId,
          $or: [
            { "result.refusal": { $type: "object" } },
            { "result.outcomes.status": "refused" },
            { "result.code": { $type: "string", $nin: ["", "paused"] } },
          ],
        } as never,
        { ...page, limit: sourceLimit + 1, projection: receiptFields },
      )
      .toArray(),
    aiJobs(db)
      .find(
        {
          uid: ownerId,
          "run.target.adapter": "booklet",
          "run.target.id": productionId,
        },
        {
          ...page,
          limit: sourceLimit + 1,
          projection: {
            run: 1,
            runId: 1,
            status: 1,
            failure: 1,
            failureDetail: 1,
            stopReason: 1,
            autoContinue: 1,
            "inputs.late_reply": 1,
            "execution.status": 1,
            "execution.outputs.booklet_result": 1,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      )
      .toArray() as Promise<AiJob[]>,
    db
      .collection<WorkRow>("bookletWork")
      .find(
        { ownerId, productionId },
        {
          sort: { updatedAt: -1, _id: -1 },
          limit: sourceLimit + 1,
          projection: {
            callId: 1,
            runId: 1,
            service: 1,
            operation: 1,
            targetIds: 1,
            status: 1,
            retryOrdinal: 1,
            retryable: 1,
            failureReason: 1,
            dispatchedAt: 1,
            updatedAt: 1,
            stop: 1,
          },
        },
      )
      .toArray(),
    db
      .collection<{
        _id: string;
        timestamp: Date;
        toolName?: string;
        outcome?: string;
        requestId?: string;
        runId?: string;
      }>("runtimeLogs")
      .find(
        {
          productionId,
          event: "mcp-tool",
          // A `late` record repeats a call its timeout already recorded.
          outcome: { $type: "string", $nin: ["succeeded", "late"] },
        },
        { sort: { timestamp: -1 }, limit: sourceLimit + 1 },
      )
      .toArray(),
    production.orderId
      ? db
          .collection<{
            _id: string;
            kind: string;
            amount: number;
            refunded: number;
            ledgerId: string | null;
          }>("consumptionCharges")
          .find({ uid: ownerId, orderId: production.orderId }, { limit: 100 })
          .toArray()
      : [],
  ]);
  const runs = capped("Runs", jobs);
  const runIds = runs.map((job) => job._id);
  const [decisions, stages, ledger, flows] = await Promise.all([
    db
      .collection<{
        _id: string;
        jobId: string;
        createdAt: Date;
        error?: string;
        intent?: { response?: unknown; inputs?: { response?: unknown } };
        form?: { form_content?: string };
      }>("runDecisions")
      .find(
        { uid: ownerId, jobId: { $in: runIds } },
        {
          ...page,
          limit: sourceLimit + 1,
          // Never the decision's token: it can answer for the owner.
          projection: {
            jobId: 1,
            createdAt: 1,
            error: 1,
            "intent.response": 1,
            "intent.inputs.response": 1,
            "form.form_content": 1,
          },
        },
      )
      .toArray(),
    db
      .collection<{
        _id: string;
        jobId: string;
        timestamp: Date;
        event: { type: string; nodeId?: string; title?: string };
      }>("runEvents")
      .find(
        {
          uid: ownerId,
          jobId: { $in: runIds },
          $or: [
            { "event.status": "failed" },
            { "event.type": "decision-expired" },
          ],
        },
        { sort: { timestamp: -1, _id: -1 }, limit: sourceLimit + 1 },
      )
      .toArray(),
    db
      .collection<{ _id: string; timestamp?: Date }>("creditLedger")
      .find(
        {
          uid: ownerId,
          _id: { $in: charges.flatMap((row) => row.ledgerId ?? []) },
        },
        { projection: { timestamp: 1 } },
      )
      .toArray(),
    // A revision inside the package's allowance has no ledger row: its Run has the time.
    db
      .collection<{ _id: string; jobId?: string | null }>(
        "consumptionWorkflows",
      )
      .find(
        {
          _id: { $in: charges.flatMap((row) => (row.ledgerId ? [] : row._id)) },
          uid: ownerId,
        },
        { projection: { jobId: 1 } },
      )
      .toArray(),
  ]);

  const entries: AdminHistoryEntry[] = [];
  const add = (
    id: string,
    at: Date | undefined,
    kind: AdminHistoryKind,
    title: string,
    rest: Partial<Omit<AdminHistoryEntry, "id" | "at" | "kind" | "title">> = {},
  ) => {
    // A record without its time cannot be placed; it is counted, never guessed.
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
      if (!shortened.includes("Records without a time"))
        shortened.push("Records without a time");
      return;
    }
    entries.push({
      id,
      at: at.toISOString(),
      kind,
      title,
      detail: null,
      pause: null,
      said: false,
      error: false,
      ids: [],
      ...rest,
    });
  };
  const runRefs = new Map(
    runs.map((job) => [
      job._id,
      ids({
        Run: job.run?.logicalId,
        Attempt: job._id,
        "Dify run": job.runId,
      }),
    ]),
  );
  const refs = (jobId: string) => runRefs.get(jobId) ?? ids({ Attempt: jobId });

  add("idea", production.createdAt, "owner", "Story idea", {
    detail: ownerText(production.brief?.idea),
    ids: ids({ Book: productionId, Owner: ownerId }),
  });

  for (const row of capped("Questions", asked)) {
    const human = humanRequestV2Schema.safeParse(row.result.humanRequest);
    if (!human.success || !human.data.turn) {
      add(`question:${row._id}`, row.createdAt, "shown", "Question", {
        detail: "This question's record can't be read.",
        error: true,
      });
      continue;
    }
    const { turn, requestId, runId, formContent } = human.data;
    const question = ids({ Question: requestId });
    add(`question:${row._id}`, row.createdAt, "shown", "Question", {
      detail: ownerText(turnText(turn)),
      ids: [...question, ...refs(runId)],
    });
    // The held reply has its own time. An answer without one (made before replies
    // were held, or typed on the Run page) is placed right after its question.
    const native = decisions.find(
      (d) =>
        d.jobId === runId &&
        d.intent !== undefined &&
        d.form?.form_content?.startsWith(formContent),
    );
    const reply = bookletReplySchema.safeParse(
      row.reply?.response ?? native?.intent?.response,
    );
    // An answer kept only as the form's raw text is shown as that text.
    const answered = reply.success
      ? ownerText(replyText(turn, reply.data))
      : ownerText(native?.intent?.inputs?.response);
    if (answered)
      add(
        `reply:${row._id}`,
        row.reply?.at ?? row.createdAt,
        "owner",
        row.reply?.at ? "Answer" : "Answer (its time was not stored)",
        { detail: answered, ids: question },
      );
  }

  for (const row of capped("Refusals and stops", stopped)) {
    const refusal = row.result.refusal;
    const refused = (row.result.outcomes ?? [])
      .filter((outcome) => outcome.status === "refused")
      .map((outcome) => outcome.action);
    const attempt = row.key?.split(":").slice(1).join(":");
    add(
      `refusal:${row._id}`,
      row.createdAt,
      "refusal",
      refusal || refused.length
        ? `App refused: ${String(refusal?.action ?? refused.join(", "))}`
        : `App stopped the Run: ${row.result.code}`,
      {
        detail: lines(
          text(refusal?.reason),
          row.result.reason !== refusal?.reason && text(row.result.reason),
          row.result.code && `Code: ${row.result.code}`,
        ),
        error: true,
        ids: attempt ? refs(attempt) : [],
      },
    );
  }

  let previousStop: string | null = null;
  for (const [index, job] of runs.entries()) {
    const late = ownerText(job.inputs?.late_reply);
    if (late)
      add(
        `late:${job._id}`,
        job.createdAt,
        "owner",
        "Answer sent with Continue, after its question closed",
        { detail: late },
      );
    add(
      `run:${job._id}`,
      job.createdAt,
      "run",
      job.run?.predecessorId || index > 0 ? "Work continued" : "Work started",
      { ids: refs(job._id) },
    );
    const outcome = outcomeOf(job);
    const code = typeof outcome.code === "string" ? outcome.code : null;
    const reason = outcome.reason ?? outcome.message;
    const stopKey = stopKeyOf(code, reason);
    const executed = endedExecutions.includes(job.execution?.status ?? "");
    if (!ended.includes(job.status) && !executed && !stuck.includes(job.status))
      continue;
    const newest = index === runs.length - 1;
    // Between the Run's end and its settlement the job keeps its last poll's failure.
    const settling =
      executed && !ended.includes(job.status) && !stuck.includes(job.status);
    const failure =
      settling && !chargeFailures.includes(job.failure ?? "")
        ? null
        : job.failure;
    // The server carries on a Run that ran out of steps or crashed: the owner saw work,
    // no pause.
    const carriedOn =
      endedEarly(job) &&
      (job.autoContinue?.state === "started" ||
        (job.autoContinue?.state === "due" &&
          Date.now() - job.autoContinue.at.getTime() < autoContinueShowMs));
    // The owner's page says it is confirming, not paused, while the outcome is unknown.
    const unconfirmed = job.status === "needs-review" && !executed;
    // The Run ended well when nothing recorded says otherwise.
    const paused = newest
      ? shown !== null
      : !carriedOn &&
        !unconfirmed &&
        Boolean(code || failure || job.stopReason);
    const stopRow = work.find((row) => row.runId === job._id && row.stop);
    const failed =
      !carriedOn &&
      (Boolean(failure || (job.stopReason && !settling)) ||
        job.status === "failed" ||
        stuck.includes(job.status));
    const pause = () =>
      pauseMessageFor({
        status: job.status,
        failure,
        code,
        usageReason: usageReasonFromOutcome(outcome),
        stopReason: null,
        stopped:
          job.stopReason === "step-limit"
            ? stopRow?.retryable
              ? "retryable"
              : "final"
            : null,
        repeated: stopKey !== null && stopKey === previousStop,
        cause: outcome.cause,
      });
    // The book keeps only its latest stop request, so what an older stopped Run
    // showed is not known and not guessed.
    const quoted = !paused
      ? null
      : newest
        ? // The page's own notice words these two; they are not Run pauses.
          shown!.message === "expired" || shown!.message === "stopped"
          ? null
          : shown!.message
        : code === "stop_requested"
          ? null
          : pause();
    add(
      `end:${job._id}`,
      job.updatedAt,
      paused ? "pause" : "run",
      paused
        ? // A failed charge can also belong to a finished book.
          quoted === "charge-failed"
          ? "The charge did not go through"
          : "Book paused"
        : carriedOn
          ? workflowCrashed(job)
            ? "The workflow crashed and work continues by itself"
            : "Work reached its step limit and continues by itself"
          : unconfirmed
            ? "Work has no confirmed result"
            : `Work ended: ${settling ? job.execution!.status : job.status}`,
      {
        pause: quoted,
        said: quoted === "general" && code === "paused" && !!text(reason),
        detail: lines(
          text(reason),
          code && `Code: ${code}`,
          failure && `Failure: ${failure}`,
          job.failureDetail && `Cause: ${job.failureDetail.reason}`,
          job.stopReason && `Stopped by: ${job.stopReason}`,
          job.autoContinue && `Continues by itself: ${job.autoContinue.state}`,
          `Run status: ${job.status}`,
        ),
        error: paused || failed,
        ids: refs(job._id),
      },
    );
    previousStop = stopKey;
  }

  for (const row of capped("Steps", work)) {
    const bad =
      Boolean(row.failureReason || row.stop) || row.status === "failed";
    add(
      `step:${row._id}`,
      // A failed step is placed when it failed, any other when it was sent.
      bad
        ? (row.stop?.stoppedAt ?? row.updatedAt)
        : (row.dispatchedAt ?? row.updatedAt),
      "step",
      `${row.service}: ${row.operation} (${row.status})`,
      {
        detail: lines(
          Boolean(row.targetIds?.length) &&
            `For: ${(row.targetIds ?? []).join(", ")}`,
          row.retryOrdinal > 0 && `Retry ${row.retryOrdinal}`,
          row.stop && `Stopped at its ${row.stop.limitSeconds} s limit`,
          text(row.failureReason),
        ),
        error: bad,
        ids: [...ids({ Call: row.callId }), ...refs(row.runId)],
      },
    );
  }

  for (const row of capped("Failed tool calls", tools))
    add(
      `tool:${row._id}`,
      row.timestamp,
      "step",
      `Tool call failed: ${row.toolName ?? "unknown tool"}`,
      {
        detail: row.outcome ? `Outcome: ${row.outcome}` : null,
        error: true,
        ids: ids({ Request: row.requestId, "Dify run": row.runId }),
      },
    );

  for (const row of capped("Failed Run stages", stages))
    add(
      `stage:${row._id}`,
      row.timestamp,
      "step",
      row.event.type === "decision-expired"
        ? "Question expired before an answer"
        : `Workflow stage failed: ${row.event.title ?? row.event.nodeId ?? "unknown"}`,
      { error: true, ids: refs(row.jobId) },
    );

  for (const row of capped("Run questions", decisions)) {
    const problem = text(row.error);
    if (problem)
      add(
        `decision:${row._id}`,
        row.createdAt,
        "refusal",
        "An answer could not be delivered",
        { detail: problem, error: true, ids: refs(row.jobId) },
      );
  }

  const times = new Map(ledger.map((row) => [row._id, row.timestamp]));
  const startedBy = new Map(flows.map((row) => [row._id, row.jobId]));
  const revisionTime = (chargeId: string) =>
    runs.find((job) => job._id === startedBy.get(chargeId))?.createdAt;
  for (const row of charges)
    add(
      `charge:${row._id}`,
      row.ledgerId
        ? times.get(row.ledgerId)
        : row.kind === "revision"
          ? revisionTime(row._id)
          : production.createdAt,
      "credits",
      row.ledgerId
        ? `Charged ${row.amount} for this ${row.kind}`
        : row.amount
          ? `Price of this ${row.kind}: ${row.amount}, not charged yet`
          : `Included ${row.kind}, no charge`,
      {
        detail: row.refunded ? `Refunded: ${row.refunded}` : null,
        ids: ids({ Ledger: row.ledgerId }),
      },
    );

  // Same time: a question before its answer, a Run's start before its end.
  const order = entries.map((entry, index) => ({ entry, index }));
  order.sort(
    (a, b) => a.entry.at.localeCompare(b.entry.at) || a.index - b.index,
  );
  return { entries: order.map(({ entry }) => entry), shortened };
}
