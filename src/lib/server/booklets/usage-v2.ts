import "server-only";
import type { Db, ClientSession, Decimal128 } from "mongodb";
import { z } from "zod";
import type { AiJob, AiUsage } from "../ai/jobs";
import { productionV2Schema, type ProductionV2 } from "./documents-v2";
import { bookletConflict } from "./context";
import { exchangeSession } from "./session-db";

// Native Dify decimals have at most 18 fractional digits. Keep money arithmetic
// exact; these are reported subtotals, not a guarantee of provider spending.
const scale = BigInt(10) ** BigInt(18);
function decimal(value: bigint) {
  const fraction = (value % scale)
    .toString()
    .padStart(18, "0")
    .replace(/0+$/, "");
  return (value / scale).toString() + (fraction ? "." + fraction : "");
}

// A Decimal128 total in units of 10^-18, truncated. Read in the app because a
// server-side $toLong would throw for totals at or above 2^63 (#109 review).
// Totals cannot reach Decimal128's range, but one that did stays over any ceiling.
function scaled(value: Decimal128) {
  const parts = /^(\d+)(?:\.(\d+))?(?:E([+-]?\d+))?$/i.exec(value.toString());
  if (!parts) return BigInt(10) ** BigInt(6200);
  const exponent = Number(parts[3] ?? 0) - (parts[2]?.length ?? 0) + 18;
  const digits = BigInt(parts[1] + (parts[2] ?? ""));
  return exponent >= 0
    ? digits * BigInt(10) ** BigInt(exponent)
    : digits / BigInt(10) ** BigInt(-exponent);
}

// Inside one booklet exchange transaction (#64) each fold below is read once and
// reused. Sound because (1) the transaction reads one snapshot (readConcern
// "snapshot", store/credits.ts), so other writers' records stay invisible to it;
// (2) no booklet exchange code writes aiJobs, aiUsage or runEvents: Runs, events and
// usage are written by the AI worker in its own sessions; and (3) the cache belongs
// to the exchange's session view, which each transaction attempt makes anew, so a
// retried attempt never sees an aborted attempt's values. Only the raw totals are
// kept; each call compares them with its production's limits again.
const exchangeMemos = new WeakMap<Db, Map<string, Promise<unknown>>>();
function remember<T>(
  db: Db,
  session: ClientSession | undefined,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const bound = exchangeSession(db);
  // Only on an exchange's session view, never on a shared database handle.
  if (!bound || (session && session !== bound)) return read();
  let memo = exchangeMemos.get(db);
  if (!memo) exchangeMemos.set(db, (memo = new Map()));
  const known = memo.get(key) as Promise<T> | undefined;
  if (known) return known;
  const pending = read();
  memo.set(key, pending);
  pending.catch(() => memo.delete(key));
  return pending;
}

type OwnedJob = { _id: string; run?: { logicalId?: string } };
/** The production's own booklet Runs, which both folds below count. Read once
 * and passed to both, they need one read instead of two. */
export function bookletRunJobsV2(
  db: Db,
  production: ProductionV2,
  session?: ClientSession,
): Promise<OwnedJob[]> {
  return remember(
    db,
    session,
    "jobs\0" + production.ownerId + "\0" + production._id,
    () =>
      db
        .collection<AiJob>("aiJobs")
        .find(
          {
            uid: production.ownerId,
            "run.target.adapter": "booklet",
            "run.target.version": "2",
            "run.target.id": production._id,
          },
          { session, projection: { _id: 1, "run.logicalId": 1 } },
        )
        .toArray() as Promise<OwnedJob[]>,
  );
}

export async function bookletNativeCostsV2(
  db: Db,
  production: ProductionV2,
  session?: ClientSession,
  ownedJobs?: Promise<OwnedJob[]>,
) {
  const currency =
    production.creativeConfigSnapshot.execution.spendingCeiling.currency;
  const { subtotal, unknownNativeRecords, otherCurrencyRecords } =
    await remember(
      db,
      session,
      "costs\0" + production.ownerId + "\0" + production._id + "\0" + currency,
      () => nativeSubtotal(db, production, currency, session, ownedJobs),
    );
  return costsView(
    production,
    subtotal,
    unknownNativeRecords,
    otherCurrencyRecords,
  );
}

function costsView(
  production: ProductionV2,
  subtotal: bigint,
  unknownNativeRecords: number,
  otherCurrencyRecords: number,
) {
  const currency =
    production.creativeConfigSnapshot.execution.spendingCeiling.currency;
  const digits = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
  }).resolvedOptions().maximumFractionDigits;
  if (digits === undefined || digits > 18)
    throw bookletConflict("Unsupported currency precision.");
  const ceiling =
    BigInt(
      production.creativeConfigSnapshot.execution.spendingCeiling.amountMinor,
    ) *
    (scale / BigInt(10) ** BigInt(digits));
  return {
    currency,
    reportedSubtotal: decimal(subtotal),
    unknownNativeRecords,
    otherCurrencyRecords,
    overCeiling: subtotal >= ceiling,
    coverage: "native-run-reports" as const,
    // Nested providers/SDK retries can be absent even when every row has a price.
    complete: false,
  };
}

async function nativeSubtotal(
  db: Db,
  production: ProductionV2,
  currency: string,
  session: ClientSession | undefined,
  ownedJobs: Promise<OwnedJob[]> | undefined,
) {
  const jobs = await (ownedJobs ?? bookletRunJobsV2(db, production, session));
  // Summed in MongoDB as Decimal128 (34 significant digits), one row per job
  // and scope: reading every usage row into the app took 1.7 s on staging
  // (#64, fd2738ea). Exact for any total below 10^16 with 18 decimal places; a
  // larger total would round, an accepted drift. A job's several execution
  // summaries resolve to their maximum. The pattern ends with \z: MongoDB's $
  // also matches before a final newline, which $toDecimal cannot parse.
  const valid = {
    $and: [
      { $eq: [{ $type: "$cost.amount" }, "string"] },
      {
        $regexMatch: {
          input: "$cost.amount",
          regex: String.raw`^(0|[1-9]\d*)(\.\d{1,18})?\z`,
        },
      },
    ],
  };
  const counted = { $and: [valid, { $eq: ["$cost.currency", currency] }] };
  const rows = await db
    .collection<AiUsage>("aiUsage")
    .aggregate<{
      _id: { jobId: string; scope: "node" | "execution" };
      unknown: number;
      otherCurrency: number;
      value: Decimal128 | null;
    }>(
      [
        {
          $match: {
            uid: production.ownerId,
            jobId: { $in: jobs.map((job) => job._id) },
            scope: { $in: ["node", "execution"] },
          },
        },
        {
          $project: {
            _id: 0,
            jobId: 1,
            scope: 1,
            unknown: { $cond: [valid, 0, 1] },
            otherCurrency: {
              $cond: [
                { $and: [valid, { $ne: ["$cost.currency", currency] }] },
                1,
                0,
              ],
            },
            amount: { $cond: [counted, { $toDecimal: "$cost.amount" }, null] },
          },
        },
        {
          $group: {
            _id: { jobId: "$jobId", scope: "$scope" },
            unknown: { $sum: "$unknown" },
            otherCurrency: { $sum: "$otherCurrency" },
            sum: { $sum: "$amount" },
            max: { $max: "$amount" },
            priced: { $sum: { $cond: [{ $eq: ["$amount", null] }, 0, 1] } },
          },
        },
        {
          $project: {
            unknown: 1,
            otherCurrency: 1,
            value: {
              $cond: [
                { $eq: ["$priced", 0] },
                null,
                {
                  $cond: [{ $eq: ["$_id.scope", "execution"] }, "$max", "$sum"],
                },
              ],
            },
          },
        },
      ],
      { session },
    )
    .toArray();
  const totals = new Map<string, { summary: bigint | null; nodes: bigint }>();
  let unknownNativeRecords = 0,
    otherCurrencyRecords = 0;
  for (const row of rows) {
    unknownNativeRecords += row.unknown;
    otherCurrencyRecords += row.otherCurrency;
    const current = totals.get(row._id.jobId) ?? {
      summary: null,
      nodes: BigInt(0),
    };
    totals.set(row._id.jobId, current);
    if (row.value === null) continue;
    const value = scaled(row.value);
    if (row._id.scope === "execution") current.summary = value;
    else current.nodes = value;
  }
  let subtotal = BigInt(0);
  for (const total of totals.values())
    subtotal +=
      total.summary !== null && total.summary > total.nodes
        ? total.summary
        : total.nodes;
  return { subtotal, unknownNativeRecords, otherCurrencyRecords };
}

/** App attempt facts, independent of context preview size. Provider-internal
 * attempts and unregistered native reasoning are not inferred from these rows.
 * Manager reasoning rows stay paidLlm records but count as managerTurns, apart
 * from the specialist text calls that maxTextCalls bounds. */
export async function bookletWorkUsageV2(
  db: Db,
  production: ProductionV2,
  session?: ClientSession,
) {
  const rows = await db
    .collection("bookletWork")
    .aggregate<{
      _id: "paidLlm" | "paidImage" | "nonPaid" | "managerTurns";
      attempts: number;
      unresolved: number;
      active: number;
    }>(
      [
        {
          $match: {
            ownerId: production.ownerId,
            productionId: production._id,
            documentVersion: 2,
            status: { $ne: "registered" },
          },
        },
        {
          $group: {
            _id: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$service", "manager"] },
                    { $eq: ["$operation", "reason"] },
                  ],
                },
                "managerTurns",
                "$category",
              ],
            },
            attempts: { $sum: 1 },
            unresolved: {
              $sum: { $cond: [{ $eq: ["$status", "unknown"] }, 1, 0] },
            },
            active: {
              $sum: { $cond: [{ $eq: ["$status", "dispatching"] }, 1, 0] },
            },
          },
        },
      ],
      { session },
    )
    .toArray();
  const totals = {
    paidLlm: 0,
    paidImage: 0,
    nonPaid: 0,
    managerTurns: 0,
    unresolved: 0,
    active: 0,
  };
  for (const row of rows) {
    const category = z
      .enum(["paidLlm", "paidImage", "nonPaid", "managerTurns"])
      .parse(row._id);
    totals[category] = z
      .number()
      .int()
      .nonnegative()
      .safe()
      .parse(row.attempts);
    totals.unresolved += row.unresolved;
    totals.active += row.active;
  }
  return totals;
}

/** Reported native bounds across owned continuation Runs. Observations are
 * asynchronous: these are dispatch safeguards, not a provider cancellation SLA. */
export async function bookletRunBoundsV2(
  db: Db,
  production: ProductionV2,
  session?: ClientSession,
  // Reports the stage-event read alone, so its share of the bounds time is measurable (#64).
  timed?: (ms: number) => void,
  ownedJobs?: Promise<OwnedJob[]>,
) {
  const { steps, reportedElapsedMs } = await remember(
    db,
    session,
    "bounds\0" + production.ownerId + "\0" + production._id,
    () => reportedBounds(db, production, session, timed, ownedJobs),
  );
  return boundsView(production, steps, reportedElapsedMs);
}

function boundsView(
  production: ProductionV2,
  steps: number,
  reportedElapsedMs: number | null,
) {
  const limits = production.creativeConfigSnapshot.execution;
  return {
    steps,
    reportedElapsedMs,
    overLimit:
      steps >= limits.maxWorkflowSteps ||
      (reportedElapsedMs !== null &&
        reportedElapsedMs >= limits.maxElapsedSeconds * 1000),
    complete: false,
  };
}

async function reportedBounds(
  db: Db,
  production: ProductionV2,
  session: ClientSession | undefined,
  timed: ((ms: number) => void) | undefined,
  ownedJobs: Promise<OwnedJob[]> | undefined,
) {
  const jobs = await (ownedJobs ?? bookletRunJobsV2(db, production, session));
  const owned = {
    uid: production.ownerId,
    jobId: { $in: jobs.map((job) => job._id) },
  };
  // The logical IDs select the existing {uid, logicalId} index. Without them this
  // read examined every event the owner ever had, and the Manager's context call
  // passed its 10-second tool limit (#64, staging run ff8c0300).
  const logicalIds = jobs.flatMap((job) =>
    job.run?.logicalId ? [job.run.logicalId] : [],
  );
  // Folded in MongoDB: reading every stage event and usage row into the app
  // took over 6 seconds on staging once a book had thousands (#64, fd2738ea).
  // A step is a unique (job, native node) from stage events or node usage; an
  // invalid elapsed time still counts the step but adds no time.
  const valid = (field: string) => ({
    // JS numbers only, as before: Decimal128 and large Long values add no time.
    $cond: [
      {
        $and: [
          { $in: [{ $type: field }, ["double", "int", "long"]] },
          { $gte: [field, 0] },
          { $lt: [field, Infinity] },
        ],
      },
      field,
      null,
    ],
  });
  // One row per job (and usage scope) carrying its distinct node IDs; $unionWith
  // would join both reads but is not allowed inside the dispatch transaction.
  type Folded = {
    _id: { jobId: string; scope?: string };
    ids: unknown[];
    elapsedMs: number | null;
  };
  const fold = (
    id: string,
    elapsed: string,
    extra: Record<string, string> = {},
  ) => [
    // A missing ID groups as null, so it still counts as one step.
    {
      $group: {
        _id: { jobId: "$jobId", ...extra, id: { $ifNull: [id, null] } },
        elapsedMs: { $max: valid(elapsed) },
      },
    },
    {
      $group: {
        _id: {
          jobId: "$_id.jobId",
          ...Object.fromEntries(
            Object.keys(extra).map((key) => [key, `$_id.${key}`]),
          ),
        },
        ids: { $push: "$_id.id" },
        elapsedMs: { $max: "$elapsedMs" },
      },
    },
  ];
  // Sequential: a transaction session must not run operations in parallel.
  const eventsStarted = performance.now();
  const events = await db
    .collection("runEvents")
    .aggregate<Folded>(
      [
        {
          $match: {
            ...owned,
            logicalId: { $in: logicalIds },
            "event.type": "stage",
          },
        },
        ...fold("$event.id", "$event.elapsedMs"),
      ],
      { session },
    )
    .toArray();
  timed?.(performance.now() - eventsStarted);
  const usage = await db
    .collection("aiUsage")
    .aggregate<Folded>(
      [
        { $match: { ...owned, scope: { $in: ["node", "execution"] } } },
        ...fold("$id", "$elapsedMs", { scope: "$scope" }),
      ],
      { session },
    )
    .toArray();
  const number = (value: unknown) =>
    value === null || value === undefined ? null : Number(value);
  const larger = (a: number | null, b: number | null) =>
    a === null ? b : b === null ? a : Math.max(a, b);
  const stagesByJob = new Map<string, Set<string>>();
  const elapsedByJob = new Map<
    string,
    { nodes: number | null; summary: number | null }
  >();
  for (const row of [...events, ...usage]) {
    const current = elapsedByJob.get(row._id.jobId) ?? {
      nodes: null,
      summary: null,
    };
    elapsedByJob.set(row._id.jobId, current);
    if (row._id.scope === "execution") {
      current.summary = larger(current.summary, number(row.elapsedMs));
      continue;
    }
    // Container/tool durations can include nested nodes, and a loop's also the time
    // the book waited for the creator. A node maximum stands in only until the
    // execution's own duration, which leaves that waiting out, becomes available.
    current.nodes = larger(current.nodes, number(row.elapsedMs));
    const stages = stagesByJob.get(row._id.jobId) ?? new Set<string>();
    for (const id of row.ids) stages.add(JSON.stringify(id ?? null));
    stagesByJob.set(row._id.jobId, stages);
  }
  let steps = 0;
  for (const stages of stagesByJob.values()) steps += stages.size;
  let reportedElapsedMs: number | null = null;
  for (const value of elapsedByJob.values())
    if (value.nodes !== null || value.summary !== null)
      reportedElapsedMs =
        (reportedElapsedMs ?? 0) + (value.summary ?? value.nodes ?? 0);
  return { steps, reportedElapsedMs };
}

// D21 (#64 R3): the totals kept on the production, so an exchange checks its limits
// without aggregating the usage records. See `ProductionV2["usage"]`.
type UsageCounters = NonNullable<ProductionV2["usage"]>;

/** Every usage total, read exactly from the records. */
export async function bookletUsageTotalsV2(
  db: Db,
  production: ProductionV2,
  session?: ClientSession,
): Promise<Omit<UsageCounters, "readAt">> {
  const jobs = bookletRunJobsV2(db, production, session);
  jobs.catch(() => undefined);
  // Sequential: a transaction session must not run operations in parallel.
  const work = await bookletWorkUsageV2(db, production, session);
  const costs = await bookletNativeCostsV2(db, production, session, jobs);
  const bounds = await bookletRunBoundsV2(
    db,
    production,
    session,
    undefined,
    jobs,
  );
  return {
    textCalls: work.paidLlm,
    imageCalls: work.paidImage,
    nonPaidCalls: work.nonPaid,
    managerTurns: work.managerTurns,
    unresolved: work.unresolved,
    active: work.active,
    steps: bounds.steps,
    elapsedMs: bounds.reportedElapsedMs,
    cost: {
      subtotal: costs.reportedSubtotal,
      unknownRecords: costs.unknownNativeRecords,
      otherCurrencyRecords: costs.otherCurrencyRecords,
    },
  };
}

/**
 * The work attempts, costs and bounds as the aggregates above return them, from the
 * production's counters; null when it has none yet (D21).
 */
export function bookletUsageFromCountersV2(production: ProductionV2) {
  const usage = production.usage;
  if (!usage) return null;
  const [whole, fraction = ""] = usage.cost.subtotal.split(".");
  const subtotal = BigInt(whole) * scale + BigInt(fraction.padEnd(18, "0"));
  return {
    workAttempts: {
      paidLlm: usage.textCalls,
      paidImage: usage.imageCalls,
      nonPaid: usage.nonPaidCalls,
      managerTurns: usage.managerTurns,
      unresolved: usage.unresolved,
      active: usage.active,
    },
    costs: costsView(
      production,
      subtotal,
      usage.cost.unknownRecords,
      usage.cost.otherCurrencyRecords,
    ),
    execution: boundsView(production, usage.steps, usage.elapsedMs),
  };
}

/**
 * Counts one dispatched work row in the production's counters, in the dispatch's
 * write. Open work (`active`, `unresolved`) moves as the worker and the chain record
 * outcomes, so the read after the exchange keeps it, not this count.
 */
export function countDispatchV2(
  production: ProductionV2,
  row: { service: string; operation: string; category: string },
) {
  const usage = production.usage;
  if (!usage) return;
  if (row.service === "manager" && row.operation === "reason")
    usage.managerTurns++;
  else if (row.category === "paidLlm") usage.textCalls++;
  else if (row.category === "paidImage") usage.imageCalls++;
  else usage.nonPaidCalls++;
}

const refreshComment = "booklet-usage-refresh";
const refreshes = new Set<Promise<void>>();
/** Commands of the refresh below carry `comment`; `settled` waits for those started. */
export const bookletUsageRefresh = {
  comment: refreshComment,
  async settled() {
    while (refreshes.size) await Promise.all([...refreshes]);
  },
};

// Adds the refresh's comment to the options of the reads and the write it sends.
const optionIndex: Record<string, number> = {
  find: 1,
  findOne: 1,
  aggregate: 1,
  updateOne: 2,
};
function commented(db: Db): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property !== "collection")
        return typeof value === "function" ? value.bind(target) : value;
      return (name: string) => {
        const collection = target.collection(name);
        return new Proxy(collection, {
          get(inner, key, innerReceiver) {
            const method = Reflect.get(inner, key, innerReceiver);
            if (typeof method !== "function") return method;
            const at = optionIndex[String(key)];
            if (at === undefined) return method.bind(inner);
            return (...args: unknown[]) => {
              const options = (args[at] ?? {}) as object;
              args[at] = { ...options, comment: refreshComment };
              return method.apply(inner, args);
            };
          },
        });
      };
    },
  });
}

type UsageTotals = Omit<NonNullable<ProductionV2["usage"]>, "readAt">;

/**
 * Stores totals read at `readAt` from the records (D21): all of them if `production`'s
 * version is still current; otherwise only those no dispatch changes. Either write
 * applies only over an older read. Returns which write applied.
 */
export async function storeUsageTotalsV2(
  db: Db,
  production: Pick<ProductionV2, "_id" | "ownerId" | "version">,
  totals: UsageTotals,
  readAt: Date,
): Promise<"all" | "records" | "none"> {
  const productions = db.collection<ProductionV2>("bookletProductions");
  const key = { _id: production._id, ownerId: production.ownerId };
  // Neither write replaces totals from a newer read: two refreshes can see one version.
  const older = {
    $or: [{ usage: { $exists: false } }, { "usage.readAt": { $lt: readAt } }],
  };
  const exact = await productions.updateOne(
    { ...key, version: production.version, ...older },
    { $set: { usage: { ...totals, readAt } } },
  );
  if (exact.matchedCount) return "all";
  const records = await productions.updateOne(
    { ...key, "usage.readAt": { $lt: readAt } },
    {
      $set: {
        "usage.unresolved": totals.unresolved,
        "usage.active": totals.active,
        "usage.steps": totals.steps,
        "usage.elapsedMs": totals.elapsedMs,
        "usage.cost": totals.cost,
        "usage.readAt": readAt,
      },
    },
  );
  return records.matchedCount ? "records" : "none";
}

/**
 * Reads the production's usage totals exactly from the records and stores them on it,
 * after an exchange has replied (D21). It writes all of them only if the production's
 * version is still the one read, so a dispatch's count is never lost; it leaves the
 * version as it is. When a later exchange moved the version first, it still writes the
 * totals no dispatch changes (open work, steps, elapsed time, cost), unless a newer
 * read already did (`readAt`), so quick exchanges cannot keep them stale. A failure is
 * logged and otherwise ignored: the counters stay until the next refresh.
 */
export function refreshBookletUsageV2(
  source: Db,
  ownerId: string,
  productionId: string,
) {
  const db = commented(source);
  const productions = db.collection<ProductionV2>("bookletProductions");
  const work = (async () => {
    const row = await productions.findOne({
      _id: productionId,
      ownerId,
      documentVersion: 2,
    });
    if (!row) return;
    const production = productionV2Schema.parse(row);
    const readAt = new Date();
    const totals = await bookletUsageTotalsV2(db, production);
    await storeUsageTotalsV2(db, production, totals, readAt);
  })().catch((error: unknown) => {
    // Only the error class and code: messages can hold stored values.
    console.error("booklet usage refresh failed", {
      name: error instanceof Error ? error.name : typeof error,
      code: (error as { code?: unknown } | null)?.code ?? null,
    });
  });
  refreshes.add(work);
  const before = running.get(productionId);
  const both = before ? Promise.all([before, work]) : work;
  running.set(productionId, both);
  void work.finally(() => refreshes.delete(work));
  void both.finally(() => {
    if (running.get(productionId) === both) running.delete(productionId);
  });
}

/** The refreshes still running in this process, by production. */
const running = new Map<string, Promise<unknown>>();
/** No longer than a transaction run twice would cost. */
const refreshWaitMs = 1000;
/**
 * Waits for the production's running refresh. Its write lands on the row an exchange's
 * transaction replaces: when they overlap, the database refuses the transaction at its
 * last write and all of it runs again.
 */
export async function usageRefreshed(productionId: string) {
  const work = running.get(productionId);
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise((resolve) => {
      timer = setTimeout(() => {
        // One that hangs is waited for once, not by every later exchange.
        if (running.get(productionId) === work) running.delete(productionId);
        resolve(undefined);
      }, refreshWaitMs);
    }),
  ]);
  clearTimeout(timer);
}
