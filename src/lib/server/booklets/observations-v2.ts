import "server-only";
import { BSON, type ClientSession, type Db } from "mongodb";
import { z } from "zod";
import type { AiJob } from "../ai/jobs";
import type { ProviderNodeObservation } from "../ai/types";
import { providerRefusal } from "../ai/provider-errors";
import { fingerprint } from "../foundation/canonical";
import { redactEvidence, retainEvidence } from "../execution/measurements";
import { bootstrapSettings } from "../settings";
import { baseSettingsSchema } from "../../contracts/settings";
import { workV2Schema, type WorkV2 } from "./documents-v2";
import { bookletConflict } from "./context";
import { laneOf, laneRows } from "./lanes-v2";
import {
  otherStopReason,
  recordChildStart,
  refuseLateResult,
  stopRecord,
  writeStepRecord,
} from "./step-limits";

const services = [
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "image-executor",
  "quality-reviewer",
] as const;
const resultSchema = z
  .object({
    contractVersion: z.literal(2),
    invocationId: z.string(),
    callId: z.string(),
    service: z.enum(services),
    operation: z.string(),
    status: z.enum([
      "succeeded",
      "partial",
      "failed",
      "needs_input",
      "unknown",
    ]),
    items: z
      .array(
        z
          .object({
            itemId: z.string(),
            status: z.enum([
              "succeeded",
              "partial",
              "failed",
              "needs_input",
              "unknown",
            ]),
          })
          .catchall(z.json()),
      )
      .min(1),
  })
  .catchall(z.json());

function unpack(outputs: ProviderNodeObservation["outputs"]) {
  let value: unknown = outputs?.json ?? outputs?.result;
  if (Array.isArray(value)) {
    if (value.length !== 1) return null;
    value = value[0];
  }
  if (typeof value === "object" && value !== null && "result" in value)
    value = value.result;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return resultSchema.safeParse(value);
}

/** The Manager's decision nodes; the reason row keeps which one ran (commitment 6). */
export const managerDecideNodes: readonly string[] = [
  "decide",
  "decide-strong",
];

/**
 * The evidence operation of a work row's attempt (#64). Evidence operations are keyed
 * by account, but a call ID is the Manager's own and unique only in its production, so
 * two books, or two Runs of one row, could share it and conflict. The row's ID (account,
 * production and call) and the Run's job ID make it unique.
 */
export const workEvidenceOperation = (row: { _id: string }, runId: string) =>
  fingerprint(["booklet-work-evidence", row._id, runId]);

/**
 * The nodes `observeBookletNodeV2` can record anything for: the Manager's decide
 * nodes and the specialist `child-*` tool nodes. Every other node it accepts as
 * recorded without a write, so the worker skips them without a transaction (#64,
 * checkpoint 9 item 1).
 */
export function bookletNodeObservedV2(node: {
  nodeId: string;
  nodeType?: string | null;
}) {
  return node.nodeType === "llm"
    ? managerDecideNodes.includes(node.nodeId)
    : node.nodeType === "tool" &&
        services.some(
          (service) => laneOf(node.nodeId).node === `child-${service}`,
        );
}

/** Called only by the native worker observation hook, in its fenced transaction.
 * Retention is independent of current dispatch/entitlement, so late bytes can survive
 * cancellation. It cannot publish revisions, grant retries, or invoke a provider. */
export async function observeBookletNodeV2(
  db: Db,
  job: AiJob,
  node: ProviderNodeObservation,
  session: ClientSession,
  expectedCallId?: string,
): Promise<boolean> {
  if (!session.inTransaction())
    throw new Error("Observation requires the worker transaction.");
  const target = job.run?.target;
  if (
    target?.adapter !== "booklet" ||
    target.version !== "2" ||
    !job.run?.orchestrator.workflowId ||
    node.runId !== job.runId ||
    job.execution?.workflowId !== job.run.orchestrator.workflowId
  )
    return false;
  // Package 0.4.0 has a fast `decide` and a strong `decide-strong`; revision 29 only `decide`.
  if (node.nodeType === "llm" && managerDecideNodes.includes(node.nodeId)) {
    if (!["succeeded", "failed", "exception"].includes(node.status))
      return false;
    const identity = {
      runId: node.runId,
      nodeId: node.nodeId,
      executionId: node.id,
      retryIndex: node.retryIndex,
      iterationId: node.iterationId,
      loopId: node.loopId,
    };
    const callId = fingerprint([
      job._id,
      "manager-reason",
      node.runId,
      node.id,
      node.retryIndex ?? 0,
    ]);
    // A refused call made nothing: a known failure, so it never holds the book (#251).
    const refusal =
      node.status === "succeeded" ? null : providerRefusal(node.error);
    const records = db.collection<WorkV2>("bookletWork");
    const existing = await records.findOne(
      { ownerId: job.uid, productionId: target.id, callId },
      { session },
    );
    const settles =
      node.status === "succeeded"
        ? existing?.status === "unknown" ||
          (existing?.status === "succeeded" &&
            existing.resultPayload === undefined)
        : existing?.status === "unknown" && refusal !== null;
    if (existing && !settles) return true;
    let evidenceId = fingerprint([
      job._id,
      callId,
      "native-trace",
      node.status,
    ]);
    const settings = await db
      .collection<{ _id: string; settings: unknown }>("baseSettings")
      .findOne({ _id: "base" }, { session });
    const retentionDays = baseSettingsSchema.parse(
      settings?.settings ?? bootstrapSettings(),
    ).execution.rawLogRetentionDays;
    let outputsRetained =
      node.outputsTruncated === false &&
      node.outputs !== null &&
      Buffer.byteLength(JSON.stringify(node.outputs)) <= 1024 * 1024;
    const timestamp = new Date();
    const row = workV2Schema.parse({
      _id: fingerprint([job.uid, target.id, callId]),
      documentVersion: 2,
      ownerId: job.uid,
      productionId: target.id,
      callId,
      runId: job._id,
      actionKey:
        existing?.actionKey ??
        fingerprint([target.id, "observed-manager-reason", identity]),
      // No prompt input is available on this observation boundary. This hash
      // identifies metadata-only work and must not be reported as a prompt hash.
      requestHash: existing?.requestHash ?? fingerprint(identity),
      service: "manager",
      operation: "reason",
      category: "paidLlm",
      targetIds: [],
      sources: [],
      retryOf: null,
      reviewScope: null,
      correction: null,
      correctionRootId: fingerprint([target.id, "manager-reason", job._id]),
      retryOrdinal: 0,
      retryable: false,
      status:
        node.status === "succeeded"
          ? "succeeded"
          : refusal
            ? "failed"
            : "unknown",
      ...(refusal ? { failureReason: refusal } : {}),
      resultObservation: identity,
      ...(outputsRetained ? { resultPayload: node.outputs } : {}),
      evidenceIds: [...new Set([...(existing?.evidenceIds ?? []), evidenceId])],
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
    if (BSON.calculateObjectSize(row) > 4 * 1024 * 1024) {
      delete row.resultPayload;
      outputsRetained = false;
    }
    if (existing?.status === "succeeded" && !outputsRetained) return false;
    evidenceId = fingerprint([
      job._id,
      callId,
      "native-trace",
      node.status,
      outputsRetained,
      ...(refusal ? ["refused"] : []),
    ]);
    row.evidenceIds = [
      ...new Set([...(existing?.evidenceIds ?? []), evidenceId]),
    ];
    await retainEvidence(
      db,
      job.uid,
      {
        id: evidenceId,
        runId: job._id,
        operationId: callId,
        kind: "trace",
        retentionDays,
        payload: {
          ...identity,
          status: node.status,
          error: node.error,
          executionMetadata: node.executionMetadata,
          outputsRetained,
          requestObserved: false,
        },
      },
      session,
    );
    await records.replaceOne({ _id: row._id }, row, { session, upsert: true });
    // Observations must not move production fences/versions and race with a
    // Manager checkpoint. History cursors bind the inventory count separately.
    // A success whose outputs were not retained may still get them from the trace.
    return node.status !== "succeeded" || outputsRetained;
  }
  // Other nodes carry no outcome to record.
  if (node.nodeType !== "tool") return true;
  const service = services.find(
    (service) => laneOf(node.nodeId).node === `child-${service}`,
  );
  if (!service) return true;
  // A specialist step started: its work row gets the start time for its limit.
  // Never an outcome, so the node's finish is still observed (#64, checkpoint 7).
  if (node.status === "running") {
    await recordChildStart(
      db,
      job,
      target.id,
      service,
      node,
      session,
      expectedCallId,
    );
    return false;
  }
  if (node.status === "failed" || node.status === "exception") {
    // The worker stopped this step: its late record changes nothing.
    if (await refuseLateResult(db, job, target.id, node, session)) return false;
    await recordChildFailure(
      db,
      job,
      target.id,
      service,
      node,
      session,
      expectedCallId,
    );
    // The trace observes a failure again; recording it twice changes nothing.
    return false;
  }
  // A truncated/missing output is never evidence that an action failed safely.
  if (node.outputsTruncated !== false || node.status !== "succeeded")
    return false;
  const parsed = unpack(node.outputs);
  // Complete outputs that are not a child result never become one.
  if (!parsed?.success || parsed.data.service !== service) return true;
  const result = parsed.data;
  if (expectedCallId && result.callId !== expectedCallId) return false;
  const records = db.collection<WorkV2>("bookletWork");
  const raw = await records.findOne(
    {
      ownerId: job.uid,
      productionId: target.id,
      runId: job._id,
      callId: result.callId,
      service,
      operation: result.operation,
    },
    { session },
  );
  if (!raw) return false;
  const row = workV2Schema.parse(raw);
  // A result under a stopped call's ID is never used (#64, checkpoint 7).
  if (row.stop) {
    await refuseLateResult(db, job, target.id, node, session, row);
    return true;
  }
  const request = z
    .object({
      invocationId: z.string(),
      items: z.array(z.object({ itemId: z.string() })),
    })
    .safeParse(row.requestPayload);
  if (
    !request.success ||
    request.data.invocationId !== result.invocationId ||
    result.items.length !== request.data.items.length ||
    new Set(result.items.map((item) => item.itemId)).size !==
      result.items.length ||
    result.items.some(
      (item) =>
        !request.data.items.some((expected) => expected.itemId === item.itemId),
    )
  )
    return true;
  const states = result.items.map((item) => item.status);
  const status = states.every((s) => s === "succeeded")
    ? "succeeded"
    : states.includes("succeeded") || states.includes("partial")
      ? "partial"
      : states.every((s) => s === "failed")
        ? "failed"
        : states.includes("unknown")
          ? "unknown"
          : "needs_input";
  if (result.status !== status) return true;
  if (
    row.resultPayload !== undefined &&
    fingerprint(row.resultPayload) === fingerprint(result)
  )
    return true;
  if (!["dispatching", "unknown"].includes(row.status))
    throw bookletConflict(
      "A different outcome is already retained for this work.",
    );
  const identity = {
    runId: node.runId,
    nodeId: node.nodeId,
    executionId: node.id,
    retryIndex: node.retryIndex,
    iterationId: node.iterationId,
    loopId: node.loopId,
  };
  const evidenceId = fingerprint([job._id, identity, result]);
  // Validate size before any writes. Raw creative bodies do not pass through the
  // diagnostic redactor; the separate trace is deliberately redacted.
  const outcome = workV2Schema.parse({
    ...row,
    resultPayload: result,
    resultObservation: identity,
    status: status === "needs_input" ? "partial" : status,
    ...(status === "failed"
      ? await failedOutcome(db, job, row, returnedReason(result.items), session)
      : { retryable: false }),
    evidenceIds: [...new Set([...row.evidenceIds, evidenceId])],
    updatedAt: new Date(),
  });
  if (BSON.calculateObjectSize(outcome) > 4 * 1024 * 1024)
    throw bookletConflict("Retained work exceeds its storage limit.");
  // readSettings may seed outside the caller's transaction. Read the configuration
  // in this session instead, with the same local bootstrap default and no side write.
  const settings = await db
    .collection<{ _id: string; settings: unknown }>("baseSettings")
    .findOne({ _id: "base" }, { session });
  const retentionDays = baseSettingsSchema.parse(
    settings?.settings ?? bootstrapSettings(),
  ).execution.rawLogRetentionDays;
  await retainEvidence(
    db,
    job.uid,
    {
      id: evidenceId,
      runId: job._id,
      operationId: workEvidenceOperation(row, job._id),
      kind: "trace",
      retentionDays,
      payload: {
        ...identity,
        status: node.status,
        error: node.error,
        executionMetadata: node.executionMetadata,
      },
    },
    session,
  );
  await records.replaceOne(
    {
      _id: row._id,
      ownerId: job.uid,
      productionId: target.id,
      status: row.status,
    },
    outcome,
    { session },
  );
  return true;
}

/** A safe one-line reason: the last meaningful error line, without links or long
 * tokens, so no signed URL or credential reaches the Manager. */
export function boundedFailureReason(error: string | null | undefined) {
  const line = (error ?? "")
    .split(/\r?\n/)
    .map((text) => text.trim())
    .filter((text) => text && !/^error: exit status/i.test(text))
    .at(-1);
  return String(
    redactEvidence(line ?? "The specialist step ended without a result."),
  )
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link]")
    .replace(
      /([\w-]*(?:token|key|secret|passw(?:or)?d|signature|sig|authorization)\w*)["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
      "$1=[redacted]",
    )
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

function returnedReason(items: { [key: string]: unknown }[]) {
  const limitations = items.flatMap((item) =>
    Array.isArray(item.limitations) ? item.limitations : [],
  );
  const first = limitations.find((value) => typeof value === "string");
  return boundedFailureReason(
    typeof first === "string"
      ? first
      : "The specialist returned a failed result.",
  );
}

/** Confirmed failures follow recordWorkOutcome's rule: retryable only while the
 * existing retry policy has an attempt left, with the same backoff. App admission
 * (registerWork) still enforces the allowance; this grants nothing by itself. */
export async function failedOutcome(
  db: Db,
  job: AiJob,
  row: WorkV2,
  failureReason: string,
  session: ClientSession,
) {
  const production = await db
    .collection<{ _id: string; retryPolicy?: Record<string, number> }>(
      "bookletProductions",
    )
    .findOne({ _id: row.productionId, ownerId: row.ownerId } as never, {
      session,
      projection: { retryPolicy: 1 },
    });
  const allowance = production?.retryPolicy?.[row.category] ?? 0;
  const retryable = row.service !== "manager" && row.retryOrdinal < allowance;
  const maximum = (job.run?.retryMaxSeconds ?? 60) * 1000;
  const delay = Math.min(
    maximum,
    (job.run?.retryBaseSeconds ?? 2) *
      1000 *
      2 ** Math.min(row.retryOrdinal, 30),
  );
  return {
    retryable,
    failureReason,
    ...(retryable ? { retryNotBefore: new Date(Date.now() + delay) } : {}),
  };
}

/** A specialist step that ended failed or with an exception produced no result.
 * Record the dispatched work as failed so reconciliation ends and the Manager can
 * read why (#64: staging run d8649a28 left its outline work dispatching). */
async function recordChildFailure(
  db: Db,
  job: AiJob,
  productionId: string,
  service: (typeof services)[number],
  node: ProviderNodeObservation,
  session: ClientSession,
  expectedCallId?: string,
) {
  const records = db.collection<WorkV2>("bookletWork");
  // The failed step carries no call identity. The Manager dispatches one step at a
  // time, or one per lane (K12), so only an unambiguous unresolved row of this service,
  // lane and Run is its work.
  const open = await records
    .find(
      {
        ownerId: job.uid,
        productionId,
        runId: job._id,
        service,
        ...laneRows(node.nodeId),
        status: { $in: ["dispatching", "unknown"] },
        ...(expectedCallId ? { callId: expectedCallId } : {}),
      },
      { session },
    )
    .limit(2)
    .toArray();
  if (open.length !== 1) return;
  const row = workV2Schema.parse(open[0]);
  if (row.resultPayload !== undefined) return;
  // Reconciliation replays the whole trace, so an earlier failed step of this
  // service reaches every later row. A step already recorded on another row is
  // not this work's outcome (#112 review).
  if (
    await records.findOne(
      {
        ownerId: job.uid,
        productionId,
        runId: job._id,
        _id: { $ne: open[0]._id },
        "resultObservation.executionId": node.id,
      },
      { session, projection: { _id: 1 } },
    )
  )
    return;
  const identity = {
    runId: node.runId,
    nodeId: node.nodeId,
    executionId: node.id,
    retryIndex: node.retryIndex,
    iterationId: node.iterationId,
    loopId: node.loopId,
  };
  const evidenceId = fingerprint([job._id, identity, "child-failed"]);
  const outcome = workV2Schema.parse({
    ...row,
    status: "failed",
    resultObservation: identity,
    ...(await failedOutcome(
      db,
      job,
      row,
      boundedFailureReason(node.error),
      session,
    )),
    evidenceIds: [...new Set([...row.evidenceIds, evidenceId])],
    updatedAt: new Date(),
  });
  const settings = await db
    .collection<{ _id: string; settings: unknown }>("baseSettings")
    .findOne({ _id: "base" }, { session });
  await retainEvidence(
    db,
    job.uid,
    {
      id: evidenceId,
      runId: job._id,
      operationId: workEvidenceOperation(row, job._id),
      kind: "trace",
      retentionDays: baseSettingsSchema.parse(
        settings?.settings ?? bootstrapSettings(),
      ).execution.rawLogRetentionDays,
      payload: {
        ...identity,
        status: node.status,
        error: node.error,
        executionMetadata: node.executionMetadata,
      },
    },
    session,
  );
  await records.replaceOne(
    { _id: row._id, ownerId: job.uid, productionId, status: row.status },
    outcome,
    { session },
  );
  // A creator's cancellation or Dify's own time limit stopped a running step: it
  // stays an ordinary failure, with a record for detection (#64, checkpoint 7).
  const reason = otherStopReason(job);
  if (reason)
    await writeStepRecord(
      db,
      "booklet-step-stopped",
      stopRecord(row, reason, new Date()),
      fingerprint([row._id, "stopped", reason]),
    );
}
