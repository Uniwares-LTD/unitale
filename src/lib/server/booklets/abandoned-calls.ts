import "server-only";
import type { Db } from "mongodb";
import { z } from "zod";
import type { StepLimits } from "../../contracts/settings";
import { difyJson } from "../runs/dify-console-client";
import { aiJobs } from "../ai/jobs";
import { fingerprint } from "../foundation/canonical";
import { workV2Schema, type WorkV2 } from "./documents-v2";
import { stopSignals, writeStepRecord } from "./step-limits";

// The abandoned-call lookup (#64, checkpoint 7). Neither Dify nor the app can stop
// a specialist call the worker stopped, so it may run on and be paid for by the
// platform. Once a minute the worker looks it up through the console API: it lists
// the specialist app's runs started near the node's start, reads each one's detail
// and matches the call's `callId` inside `inputs.request`.

/** How long after the node start the lookup keeps looking. */
export const LOOKUP_WINDOW_MS = 65 * 60_000;
/** Runs this long before the node start are not the call. */
const EARLY_MS = 60_000;
const PAGE = 20;
const MAX_PAGES = 5;
const BATCH = 10;
/**
 * A cycle's console requests stop after this long; the rows left wait a minute.
 * The cycle's first row always finishes, so the oldest stop is never starved.
 */
export const LOOKUP_BUDGET_MS = 10_000;

/** The cycle's budget ran out before the lookup finished. */
class OutOfTime extends Error {}
type Budget = { deadline: number | null; clock: () => number };

const listSchema = z.object({
  data: z
    .array(
      z
        .object({ id: z.uuid(), created_at: z.number().nonnegative() })
        .passthrough(),
    )
    .max(100),
  has_more: z.boolean().optional(),
});
const detailSchema = z
  .object({
    id: z.uuid(),
    status: z.string(),
    inputs: z.unknown(),
    created_at: z.number().nonnegative().nullish(),
    finished_at: z.number().nonnegative().nullish(),
    elapsed_time: z.number().nonnegative().nullish(),
    total_tokens: z.number().int().nonnegative().nullish(),
  })
  .passthrough();
type Detail = z.infer<typeof detailSchema>;

function callIdOf(inputs: unknown) {
  try {
    const value = typeof inputs === "string" ? JSON.parse(inputs) : inputs;
    const request = (value as { request?: unknown } | null)?.request;
    const parsed = typeof request === "string" ? JSON.parse(request) : request;
    const callId = (parsed as { callId?: unknown } | null)?.callId;
    return typeof callId === "string" ? callId : null;
  } catch {
    return null;
  }
}

/** The specialist's Dify app, from the Manager registration's policy suite. */
async function childAppId(db: Db, row: WorkV2) {
  const [job, production] = await Promise.all([
    aiJobs(db).findOne(
      { _id: row.runId, uid: row.ownerId },
      { projection: { run: 1 } },
    ),
    db
      .collection<{
        _id: string;
        creativeConfigSnapshot?: {
          executionProfileId?: string;
          executionProfileRevision?: number;
        };
      }>("bookletProductions")
      .findOne({ _id: row.productionId, ownerId: row.ownerId } as never, {
        projection: { creativeConfigSnapshot: 1 },
      }),
  ]);
  if (!job?.run || !production?.creativeConfigSnapshot) return null;
  const policy = await db
    .collection<{ suite?: { children?: Record<string, { appId?: unknown }> } }>(
      "bookletWorkflowPolicies",
    )
    .findOne(
      {
        profileId: production.creativeConfigSnapshot.executionProfileId,
        profileRevision:
          production.creativeConfigSnapshot.executionProfileRevision,
        orchestratorId: job.run.orchestrator.id,
        configurationRevision: job.run.configurationRevision,
      },
      { projection: { suite: 1 } },
    );
  return (
    z.uuid().safeParse(policy?.suite?.children?.[row.service]?.appId).data ??
    null
  );
}

/** Lists the app's runs from newest to the node start minus a minute. */
async function findCall(
  send: typeof difyJson,
  appId: string,
  callId: string,
  startedAt: Date,
  budget: Budget,
): Promise<Detail | null> {
  const request: typeof difyJson = (path, options) => {
    if (budget.deadline !== null && budget.clock() >= budget.deadline)
      throw new OutOfTime();
    return send(path, options);
  };
  const oldest = (startedAt.getTime() - EARLY_MS) / 1000;
  // A child inherits its parent's trigger type: a published Run is `app-run`.
  for (const trigger of ["app-run", "debugging"]) {
    let lastId: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = listSchema.parse(
        await request(
          `/apps/${appId}/workflow-runs?limit=${PAGE}&triggered_from=${trigger}${lastId ? `&last_id=${lastId}` : ""}`,
          { management: true },
        ),
      );
      let older = false;
      for (const run of list.data) {
        if (run.created_at < oldest) {
          older = true;
          continue;
        }
        const detail = detailSchema.parse(
          await request(`/apps/${appId}/workflow-runs/${run.id}`, {
            management: true,
          }),
        );
        if (callIdOf(detail.inputs) === callId) return detail;
      }
      if (older || !list.data.length || list.has_more === false) break;
      lastId = list.data.at(-1)!.id;
    }
  }
  return null;
}

const ended = (status: string) =>
  ["succeeded", "failed", "stopped", "partial-succeeded"].includes(status);

/** Records how one stopped step's first call ended, or that it was not found. */
async function lookUp(
  db: Db,
  row: WorkV2,
  now: Date,
  request: typeof difyJson,
  budget: Budget,
): Promise<"out-of-time" | void> {
  const stop = row.stop!;
  const startedAt = row.nodeStartedAt ?? stop.stoppedAt;
  const expired = now.getTime() >= startedAt.getTime() + LOOKUP_WINDOW_MS;
  let detail: Detail | null = null;
  let appId: string | null = null;
  try {
    appId = await childAppId(db, row);
    if (appId)
      detail = await findCall(request, appId, row.callId, startedAt, budget);
  } catch (error) {
    // Out of time: the lookup was not finished, so nothing is known yet.
    if (error instanceof OutOfTime) return "out-of-time";
    // No console connection or an unreadable reply: try again next minute.
    if (!expired) return;
  }
  // Still running inside the window, or not seen yet: look again next minute.
  if (!expired && appId && (!detail || !ended(detail.status))) return;
  const retry = await db.collection<WorkV2>("bookletWork").findOne(
    {
      ownerId: row.ownerId,
      productionId: row.productionId,
      retryOf: row.callId,
    },
    { projection: { dispatchedAt: 1 } },
  );
  const finishedAt =
    detail?.finished_at === null || detail?.finished_at === undefined
      ? null
      : detail.finished_at * 1000;
  const outcome: NonNullable<WorkV2["stop"]>["end"] = {
    at: now,
    outcome: !detail
      ? "not-found"
      : detail.status === "succeeded" || detail.status === "partial-succeeded"
        ? "succeeded"
        : detail.status === "failed"
          ? "failed"
          : detail.status === "stopped"
            ? "stopped"
            : "running",
    childRunId: detail?.id ?? null,
    durationMs:
      detail?.elapsed_time === null || detail?.elapsed_time === undefined
        ? null
        : Math.round(detail.elapsed_time * 1000),
    tokens: detail?.total_tokens ?? null,
    endedAfterRetry:
      finishedAt === null || !retry?.dispatchedAt
        ? null
        : finishedAt > retry.dispatchedAt.getTime(),
  };
  const updated = await db.collection<WorkV2>("bookletWork").updateOne(
    {
      _id: row._id,
      ownerId: row.ownerId,
      productionId: row.productionId,
      "stop.end": { $exists: false },
    },
    { $set: { "stop.end": outcome } },
  );
  if (!updated.modifiedCount) return;
  await writeStepRecord(
    db,
    "booklet-abandoned-call",
    {
      runId: row.runId,
      productionId: row.productionId,
      callId: row.callId,
      service: row.service,
      operation: row.operation,
      outcome: outcome.outcome,
      ...(outcome.childRunId ? { childRunId: outcome.childRunId } : {}),
      ...(outcome.durationMs === null
        ? {}
        : { durationMs: outcome.durationMs }),
      ...(outcome.tokens === null ? {} : { tokens: outcome.tokens }),
      ...(outcome.endedAfterRetry === null
        ? {}
        : { endedAfterRetry: outcome.endedAfterRetry }),
    },
    fingerprint([row._id, "abandoned-call"]),
  );
}

// When this process last looked, per database; the lookup throttles itself.
const lastLookup = new Map<string, number>();
// The row the next cycle starts with, after a cycle the budget cut short.
const nextStart = new Map<string, unknown>();
export const LOOKUP_EVERY_MS = 60_000;

/**
 * Worker maintenance (every 2 s): once a minute, looks up stopped steps whose
 * first call has no known end, and checks the stop warnings and the breaker.
 * The lookups share a `LOOKUP_BUDGET_MS` budget per cycle. Independent of
 * `runs.responsivenessRecording`. Returns whether it did work.
 */
export async function stepMaintenance(
  db: Db,
  now: Date,
  limits: StepLimits,
  request: typeof difyJson = difyJson,
  { budgetMs = LOOKUP_BUDGET_MS, clock = Date.now } = {},
) {
  const key = db.databaseName;
  if (now.getTime() - (lastLookup.get(key) ?? 0) < LOOKUP_EVERY_MS)
    return false;
  lastLookup.set(key, now.getTime());
  const rows = await db
    .collection<WorkV2>("bookletWork")
    .find(
      {
        status: "failed",
        "stop.reason": "step-limit",
        "stop.end": { $exists: false },
      },
      { sort: { "stop.stoppedAt": 1 }, limit: BATCH },
    )
    .toArray();
  // The first row of a cycle is exempt from the budget, so each cycle makes
  // progress; a cycle cut short starts the next one where it stopped, so one slow
  // row cannot hold the rest back for the whole lookup window.
  // By the row, not its place: rows resolved since then shift the batch.
  const start = Math.max(
    rows.findIndex((row) => row._id === nextStart.get(key)),
    0,
  );
  const order = [...rows.slice(start), ...rows.slice(0, start)];
  const deadline = clock() + budgetMs;
  nextStart.delete(key);
  for (const [index, raw] of order.entries()) {
    const cut = () => nextStart.set(key, raw._id);
    if (index && clock() >= deadline) {
      cut();
      break;
    }
    const budget = { deadline: index ? deadline : null, clock };
    const result = await lookUp(
      db,
      workV2Schema.parse(raw),
      now,
      request,
      budget,
    );
    if (result === "out-of-time") {
      cut();
      break;
    }
  }
  await stopSignals(db, limits, now);
  return rows.length > 0;
}

/** Tests: forget when the lookup last ran. */
export function resetStepMaintenance() {
  lastLookup.clear();
  nextStart.clear();
}
