import "server-only";
import type { Db, Document } from "mongodb";
import { runtimeRecord } from "../../log-policy";
import { writeRuntimeRecord } from "../store/runtime";
import { stoppedStepReport } from "./step-limits";
import {
  roundTarget,
  type BookletRoundReport,
} from "../../../project/booklets/responsiveness-contract";
import { readLimit } from "../db-time";

/**
 * Responsiveness rounds (#64): one timing summary per booklet round, built by the
 * worker after the round from records the app already keeps. Off the reply path:
 * every write here is advisory, and a failure is logged and ignored. Holds
 * identifiers, counts and durations only; never written as run stage events or
 * usage records, which count against a booklet's limits.
 */
export type RoundSummary = {
  startsRun: boolean;
  // The first round after a release change or 10 idle minutes (reported apart).
  cold: boolean;
  segments: {
    totalMs: number;
    // A Run created in the round: its creation to its first recorded run event.
    runStartMs: number | null;
    // Booklet tool time inside the app (sum of the round's mcp-tool records).
    appMs: number;
    // The round's last recorded app or run event to the page's report.
    deliveryMs: number | null;
    // The rest: Dify nodes, Manager model time and transport.
    otherMs: number;
  };
  decisions: number;
  exchanges: number;
  turns: number;
  nodes: number;
  fallback: { count: number; maxMs: number | null };
};
export type ResponsivenessRound = {
  _id: string;
  uid: string;
  productionId: string;
  row: number;
  action: BookletRoundReport["action"];
  outcome: BookletRoundReport["outcome"];
  durationMs: number;
  release: string;
  receivedAt: Date;
  // When the result became visible, on the server's clock: the report's arrival
  // less the page's own delay in sending it. Absent on rounds recorded before it.
  endedAt?: Date;
  // TTL field: rounds are kept for 30 days.
  createdAt: Date;
  builtAt?: Date;
  summary?: RoundSummary | null;
};

export const rounds = (db: Db) =>
  db.collection<ResponsivenessRound>("responsivenessRounds");

const IDLE_MS = 10 * 60_000;
// Runtime records are written after their response; wait for them to land.
const SETTLE_MS = 15_000;

export async function createResponsivenessIndexes(db: Db) {
  await rounds(db).createIndex(
    { createdAt: 1 },
    { expireAfterSeconds: 30 * 86400, name: "responsiveness_rounds_30_days" },
  );
  await rounds(db).createIndex(
    { builtAt: 1, receivedAt: 1 },
    { name: "responsiveness_rounds_pending" },
  );
  await rounds(db).createIndex(
    { receivedAt: 1 },
    { name: "responsiveness_rounds_received" },
  );
  // A round reads one production's tool calls in its time window.
  await db.collection("runtimeLogs").createIndex(
    { productionId: 1, timestamp: 1 },
    {
      name: "runtime_production_time",
      partialFilterExpression: { productionId: { $exists: true } },
    },
  );
}

/** Stores the page's report of one round; a repeat of the same round is ignored. */
export async function recordRound(
  db: Db,
  input: {
    uid: string;
    productionId: string;
    report: BookletRoundReport;
    release: string;
    now: Date;
  },
) {
  try {
    await rounds(db).updateOne(
      { _id: input.report.roundId, uid: input.uid },
      {
        $setOnInsert: {
          productionId: input.productionId,
          row: input.report.row,
          action: input.report.action,
          outcome: input.report.outcome,
          durationMs: input.report.durationMs,
          release: input.release,
          receivedAt: input.now,
          endedAt: new Date(input.now.getTime() - input.report.reportDelayMs),
          createdAt: input.now,
        },
      },
      { upsert: true },
    );
  } catch (error) {
    // Another account's round with the same ID: keep the first.
    if ((error as { code?: number }).code !== 11000) throw error;
  }
}

/**
 * The rounds route's work: records an owned production's round while recording is
 * on. Never throws: a failure to record is logged and ignored, so the page's report
 * is always answered the same way.
 */
export async function acceptRoundReport(
  db: Db,
  input: { uid: string; productionId: string; report: BookletRoundReport },
  readEnabled: () => Promise<boolean>,
  release: string,
  now = new Date(),
) {
  try {
    if (!(await readEnabled())) return "off" as const;
    const owned = await db
      .collection<{ _id: string }>("bookletProductions")
      .findOne(
        { _id: input.productionId, ownerId: input.uid },
        { projection: { _id: 1 } },
      );
    if (!owned) return "not-owned" as const;
    await recordRound(db, { ...input, release, now });
    return "recorded" as const;
  } catch {
    console.warn(
      JSON.stringify({
        event: "responsiveness-round-unrecorded",
        severity: "warn",
      }),
    );
    return "failed" as const;
  }
}

/** Builds one round's summary from the run events, tool records and work rows. */
export async function buildRoundSummary(
  db: Db,
  round: ResponsivenessRound,
): Promise<RoundSummary> {
  // The remaining skew is the report's one-way network time, ahead of `end`.
  const end = round.endedAt ?? round.receivedAt;
  const start = new Date(end.getTime() - round.durationMs);
  const window = { $gte: start, $lte: end };
  const jobs = await db
    .collection<{
      _id: string;
      createdAt: Date;
      run?: { logicalId?: string };
    }>("aiJobs")
    .find(
      {
        uid: round.uid,
        "run.target.adapter": "booklet",
        "run.target.id": round.productionId,
        createdAt: { $lte: end },
      },
      { projection: { createdAt: 1, "run.logicalId": 1 } },
    )
    .toArray();
  const logicalIds = [
    ...new Set(jobs.flatMap((job) => job.run?.logicalId ?? [])),
  ];
  const [events, tools, decisions, previous] = await Promise.all([
    db
      .collection<{
        jobId: string;
        timestamp: Date;
        event: { type?: string; status?: string };
      }>("runEvents")
      .find(
        {
          uid: round.uid,
          logicalId: { $in: logicalIds },
          timestamp: window,
        },
        {
          projection: {
            jobId: 1,
            timestamp: 1,
            "event.type": 1,
            "event.status": 1,
          },
        },
      )
      .sort({ timestamp: 1 })
      .limit(10_000)
      .toArray(),
    db
      .collection<{
        timestamp: Date;
        durationMs?: number;
        turn?: number;
        phases?: { resultWait?: number };
      }>("runtimeLogs")
      .find(
        {
          productionId: round.productionId,
          event: "mcp-tool",
          // A timed-out call's "late" record repeats it with its full timings (#64 R2).
          outcome: { $ne: "late" },
          timestamp: window,
        },
        {
          projection: {
            timestamp: 1,
            durationMs: 1,
            turn: 1,
            "phases.resultWait": 1,
          },
        },
      )
      .limit(10_000)
      .toArray(),
    db.collection("bookletWork").countDocuments({
      ownerId: round.uid,
      productionId: round.productionId,
      documentVersion: 2,
      service: "manager",
      operation: "reason",
      createdAt: window,
    }),
    // Cold is global: the first round of any account after a release or idle time.
    rounds(db).findOne(
      { _id: { $ne: round._id }, receivedAt: { $lt: round.receivedAt } },
      { sort: { receivedAt: -1 }, projection: { receivedAt: 1, release: 1 } },
    ),
  ]);
  const startedJob = jobs
    .filter((job) => job.createdAt >= start)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
  const firstEvent = startedJob
    ? events.find((event) => event.jobId === startedJob._id)
    : undefined;
  const runStartMs =
    startedJob && firstEvent
      ? Math.max(
          0,
          firstEvent.timestamp.getTime() - startedJob.createdAt.getTime(),
        )
      : null;
  const appMs = Math.round(
    tools.reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0),
  );
  const last = Math.max(
    events.at(-1)?.timestamp.getTime() ?? -Infinity,
    ...tools.map((tool) => tool.timestamp.getTime()),
  );
  const deliveryMs = Number.isFinite(last)
    ? Math.max(0, end.getTime() - last)
    : null;
  const waits = tools.flatMap((tool) =>
    typeof tool.phases?.resultWait === "number" ? [tool.phases.resultWait] : [],
  );
  return {
    startsRun: !!startedJob,
    cold:
      !previous ||
      previous.release !== round.release ||
      start.getTime() - previous.receivedAt.getTime() > IDLE_MS,
    segments: {
      totalMs: round.durationMs,
      runStartMs,
      appMs,
      deliveryMs,
      otherMs: Math.max(
        0,
        round.durationMs - appMs - (runStartMs ?? 0) - (deliveryMs ?? 0),
      ),
    },
    decisions,
    exchanges: tools.length,
    turns: new Set(tools.flatMap((tool) => tool.turn ?? [])).size,
    nodes: events.filter(
      (event) =>
        event.event?.type === "stage" && event.event.status !== "running",
    ).length,
    fallback: {
      count: waits.length,
      maxMs: waits.length ? Math.round(Math.max(...waits)) : null,
    },
  };
}

/** Median and worst (95th percentile; the maximum below 20 samples), nearest rank. */
export function typicalAndWorst(values: readonly number[]) {
  if (!values.length) return { typicalMs: null, worstMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const typicalMs =
    sorted.length % 2
      ? sorted[middle]
      : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
  const worstMs =
    sorted.length < 20
      ? sorted.at(-1)!
      : sorted[Math.ceil(0.95 * sorted.length) - 1];
  return { typicalMs, worstMs };
}

const MAX_LISTED = 500;
const MAX_READ = 5000;
// Round IDs listed per group over the worst time; the count is always complete.
export const MAX_OVER_WORST = 100;
/** The report by row for rounds received in [from, to). Rounds that start a Run,
 * cold rounds and rounds that ended in a stop are grouped apart; each group gives its
 * median, worst and the rounds over the typical target and over the worst time. A
 * stopped round has no target. */
export async function responsivenessReport(
  db: Db,
  from: Date,
  to: Date,
  timeoutMS?: number,
) {
  const range = { $gte: from, $lt: to };
  const [built, pending, failed, stops] = await Promise.all([
    rounds(db)
      .find(
        { receivedAt: range, summary: { $type: "object" } },
        {
          ...readLimit(timeoutMS),
          sort: { receivedAt: 1 },
          limit: MAX_READ + 1,
        },
      )
      .toArray(),
    rounds(db).countDocuments(
      { receivedAt: range, builtAt: { $exists: false } },
      readLimit(timeoutMS),
    ),
    rounds(db).countDocuments(
      { receivedAt: range, summary: null, builtAt: { $exists: true } },
      readLimit(timeoutMS),
    ),
    // Steps the worker or a cancellation stopped (#64, checkpoint 7).
    stoppedStepReport(db, from, to, timeoutMS),
  ]);
  // Past the read limit the figures cover only the earliest rounds; `capped` says so.
  const capped = built.length > MAX_READ;
  if (capped) built.length = MAX_READ;
  const groups = new Map<string, ResponsivenessRound[]>();
  for (const round of built) {
    const s = round.summary!;
    const key = `${round.row}|${s.startsRun}|${s.cold}|${round.outcome === "stopped"}`;
    groups.set(key, [...(groups.get(key) ?? []), round]);
  }
  const rows = [...groups.values()].map((members) => {
    const { row } = members[0];
    const { startsRun, cold } = members[0].summary!;
    const stopped = members[0].outcome === "stopped";
    const target = stopped ? null : roundTarget(row, startsRun);
    const totals = members.map((r) => r.durationMs);
    const worstMs = target?.worstMs ?? null;
    const over =
      worstMs === null
        ? null
        : members.filter((r) => r.durationMs > worstMs).map((r) => r._id);
    return {
      row,
      startsRun,
      cold,
      stopped,
      rounds: members.length,
      ...typicalAndWorst(totals),
      target,
      overTypical: target
        ? totals.filter((ms) => ms > target.typicalMs).length
        : null,
      overWorstCount: over ? over.length : null,
      overWorst: over ? over.slice(0, MAX_OVER_WORST) : null,
    };
  });
  rows.sort(
    (a, b) =>
      a.row - b.row ||
      Number(a.stopped) - Number(b.stopped) ||
      Number(a.startsRun) - Number(b.startsRun) ||
      Number(a.cold) - Number(b.cold),
  );
  const waits = built.flatMap((r) =>
    r.summary!.fallback.maxMs === null ? [] : [r.summary!.fallback.maxMs],
  );
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    rows,
    fallback: {
      count: built.reduce((sum, r) => sum + r.summary!.fallback.count, 0),
      maxMs: waits.length ? Math.max(...waits) : null,
    },
    pending,
    failed,
    capped,
    stops,
    truncated: built.length > MAX_LISTED,
    rounds: built.slice(-MAX_LISTED).map((r) => ({
      roundId: r._id,
      productionId: r.productionId,
      row: r.row,
      action: r.action,
      outcome: r.outcome,
      receivedAt: r.receivedAt.toISOString(),
      ...r.summary!,
    })),
  };
}

const day = (date: Date) => date.toISOString().slice(0, 10);
// Days this process has reported or found reported; another process keeps its own set,
// and the record's fixed ID keeps a day from being written twice. Then when a failed
// daily part may be tried again.
const dailyDone = new Set<string>();
let dailyRetryAt = 0;
const DAILY_DAYS = 3;

/**
 * Worker maintenance: builds settled rounds, then writes each of the last three UTC
 * days' `responsiveness-daily` runtime record once all its rounds are built. With
 * recording off it does neither. Returns whether it did work.
 */
export async function responsivenessMaintenance(
  db: Db,
  now: Date,
  options: { enabled: boolean },
) {
  if (!options.enabled) return false;
  let worked = false;
  const due = await rounds(db)
    .find(
      {
        builtAt: { $exists: false },
        receivedAt: { $lte: new Date(now.getTime() - SETTLE_MS) },
      },
      { sort: { receivedAt: 1 }, limit: 20 },
    )
    .toArray();
  for (const round of due) {
    let summary: RoundSummary | null = null;
    try {
      summary = await buildRoundSummary(db, round);
    } catch {
      // A round that cannot be built is kept as failed, never retried forever.
      console.warn(
        JSON.stringify({
          event: "responsiveness-round-failed",
          severity: "warn",
        }),
      );
    }
    await rounds(db).updateOne(
      { _id: round._id, builtAt: { $exists: false } },
      { $set: { builtAt: now, summary } },
    );
    worked = true;
  }
  if (now.getTime() < dailyRetryAt) return worked;
  try {
    return (await writeDailyRecords(db, now)) || worked;
  } catch (error) {
    // Any failure in the daily part waits 10 minutes before it is tried again.
    dailyRetryAt = now.getTime() + 600_000;
    throw error;
  }
}

async function writeDailyRecords(db: Db, now: Date) {
  let worked = false;
  const today = new Date(`${day(now)}T00:00:00.000Z`);
  for (let back = DAILY_DAYS; back >= 1; back--) {
    const from = new Date(today.getTime() - back * 86_400_000);
    const to = new Date(from.getTime() + 86_400_000);
    const id = `responsiveness-daily:${day(from)}`;
    const memo = `${db.databaseName}:${id}`;
    if (dailyDone.has(memo)) continue;
    if (
      await db.collection<Document>("runtimeLogs").findOne({ _id: id as never })
    ) {
      dailyDone.add(memo);
      continue;
    }
    // Waits for the day's last rounds to be built before reporting it.
    if (
      await rounds(db).countDocuments({
        receivedAt: { $gte: from, $lt: to },
        builtAt: { $exists: false },
      })
    )
      continue;
    const started = performance.now();
    const report = await responsivenessReport(db, from, to);
    // A day without rounds or stopped steps has nothing to report.
    if (
      !report.rows.length &&
      !report.failed &&
      !report.stops.stopped.length &&
      !report.stops.abandoned.length
    ) {
      dailyDone.add(memo);
      continue;
    }
    const record = runtimeRecord("responsiveness-daily", {
      status: 200,
      durationMs: performance.now() - started,
      requestId: crypto.randomUUID(),
      daily: {
        day: day(from),
        rows: report.rows.map((row) => ({
          row: row.row,
          startsRun: row.startsRun,
          cold: row.cold,
          stopped: row.stopped,
          rounds: row.rounds,
          typicalMs: row.typicalMs,
          worstMs: row.worstMs,
          overTypical: row.overTypical,
          overWorstCount: row.overWorstCount,
          overWorst: row.overWorst,
        })),
        failed: report.failed,
        capped: report.capped,
        stops: report.stops,
      },
    });
    try {
      await writeRuntimeRecord(db, record, 2000, id);
      console.log(JSON.stringify(record));
      worked = true;
    } catch (error) {
      // Another worker wrote it first.
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    dailyDone.add(memo);
  }
  return worked;
}
