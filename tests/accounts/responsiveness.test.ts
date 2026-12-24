import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  acceptRoundReport,
  buildRoundSummary,
  createResponsivenessIndexes,
  recordRound,
  responsivenessMaintenance,
  responsivenessReport,
  rounds,
  typicalAndWorst,
} from "../../src/lib/server/booklets/responsiveness";
import { runtimeRecord } from "../../src/lib/log-policy";
import { bookletRoundReportSchema } from "../../src/project/booklets/responsiveness-contract";
import { bookletsInspect } from "../../src/lib/server/diagnostics/capabilities/booklets";
import type { DiagnosticContext } from "../../src/lib/server/diagnostics/context";

const P = "a".repeat(64);
const OTHER = "b".repeat(64);
const at = (seconds: number) =>
  new Date(Date.UTC(2026, 11, 12, 10, 0, 0) + seconds * 1000);
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const report = (
  n: number,
  durationMs: number,
  reportDelayMs = 0,
  outcome = "turn",
) =>
  bookletRoundReportSchema.parse({
    roundId: uuid(n),
    row: 2,
    action: "reply",
    outcome,
    durationMs,
    reportDelayMs,
  });

test("typical is the median and worst the maximum below 20 samples, else the 95th percentile", () => {
  assert.deepEqual(typicalAndWorst([]), { typicalMs: null, worstMs: null });
  assert.deepEqual(typicalAndWorst([5, 1, 3, 2, 4]), {
    typicalMs: 3,
    worstMs: 5,
  });
  assert.deepEqual(typicalAndWorst([4, 1, 3, 2]), { typicalMs: 3, worstMs: 4 });
  const twenty = Array.from({ length: 20 }, (_, i) => (i + 1) * 100);
  // Nearest rank: the 19th of 20 is the 95th percentile.
  assert.deepEqual(typicalAndWorst(twenty), { typicalMs: 1050, worstMs: 1900 });
  const forty = Array.from({ length: 40 }, (_, i) => 40 - i);
  assert.deepEqual(typicalAndWorst(forty), { typicalMs: 21, worstMs: 38 });
});

test("runtime records keep a tool call's Run, production and turn, and a well-formed daily summary only", () => {
  const runId = "09d3d823-6ff9-41f6-be0a-834e02a59d35";
  const kept = runtimeRecord("mcp-tool", { runId, productionId: P, turn: 3 });
  assert.equal(kept.runId, runId);
  assert.equal(kept.productionId, P);
  assert.equal(kept.turn, 3);
  const dropped = runtimeRecord("mcp-tool", {
    runId: "not a run",
    productionId: "../secret",
    turn: -1,
  });
  assert(
    !("runId" in dropped) &&
      !("productionId" in dropped) &&
      !("turn" in dropped),
  );
  assert(!("productionId" in runtimeRecord("request", { productionId: P })));
  const daily = {
    day: "2026-12-11",
    rows: [
      {
        row: 2,
        startsRun: false,
        cold: false,
        stopped: false,
        rounds: 1,
        typicalMs: 4000,
        worstMs: 4000,
        overTypical: 1,
        overWorstCount: 0,
        overWorst: [],
      },
    ],
    failed: 0,
    capped: false,
  };
  assert.deepEqual(
    runtimeRecord("responsiveness-daily", { daily }).daily,
    daily,
  );
  assert(
    !(
      "daily" in
      runtimeRecord("responsiveness-daily", { daily: { ...daily, text: "x" } })
    ),
  );
  assert(!("daily" in runtimeRecord("mcp-tool", { daily })));
});

test("responsiveness rounds: summary, report, daily record and failures that are ignored", async (t) => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri());
  const db = client.db("responsiveness");
  try {
    await createResponsivenessIndexes(db);
    // A recorded fixture run: a Run started inside the round (t = 96..100 s).
    await db.collection("aiJobs").insertMany([
      {
        _id: "job-1" as never,
        uid: "owner",
        createdAt: at(96.5),
        run: { logicalId: "logical-1", target: { adapter: "booklet", id: P } },
      },
      {
        _id: "job-old" as never,
        uid: "owner",
        createdAt: at(10),
        run: { logicalId: "logical-0", target: { adapter: "booklet", id: P } },
      },
    ]);
    const stage = (
      id: string,
      jobId: string,
      logicalId: string,
      s: number,
      status: string,
    ) => ({
      _id: id as never,
      uid: "owner",
      jobId,
      logicalId,
      timestamp: at(s),
      event: { type: "stage", id, nodeId: "n", title: "Stage", status },
    });
    await db.collection("runEvents").insertMany([
      stage("e1", "job-1", "logical-1", 96.8, "running"),
      stage("e2", "job-1", "logical-1", 97, "succeeded"),
      stage("e3", "job-1", "logical-1", 97.5, "failed"),
      stage("e4", "job-1", "logical-1", 98, "succeeded"),
      stage("e5", "job-1", "logical-1", 101, "succeeded"), // after the round
      stage("e6", "job-x", "logical-x", 97, "succeeded"), // another production's Run
    ]);
    const tool = (s: number, durationMs: number, extra: object = {}) => ({
      _id: `tool-${s}` as never,
      event: "mcp-tool",
      productionId: P,
      timestamp: at(s),
      durationMs,
      ...extra,
    });
    await db.collection("runtimeLogs").insertMany([
      tool(97.2, 500, { turn: 3 }),
      tool(98.5, 700, { turn: 3, phases: { resultWait: 120 } }),
      tool(99, 300, { turn: 4 }),
      tool(95, 900, { turn: 2 }), // before the round
      { ...tool(98, 400), _id: "other" as never, productionId: OTHER },
    ]);
    const reason = (id: string, s: number) => ({
      _id: id as never,
      ownerId: "owner",
      productionId: P,
      documentVersion: 2,
      service: "manager",
      operation: "reason",
      createdAt: at(s),
    });
    await db
      .collection("bookletWork")
      .insertMany([reason("w1", 97.1), reason("w2", 98.6), reason("w0", 90)]);
    await db.collection("bookletProductions").insertOne({
      _id: P as never,
      ownerId: "owner",
      orderId: "order-1",
      lifecycleState: "in-progress",
    });

    await t.test(
      "a summary is built from the recorded fixture run",
      async () => {
        await recordRound(db, {
          uid: "owner",
          productionId: P,
          // Seen at 100 s, reported 0.5 s later: the round is placed by its end.
          report: report(1, 4000, 500),
          release: "r1",
          now: at(100.5),
        });
        const round = (await rounds(db).findOne({ _id: uuid(1) }))!;
        assert.deepEqual(await buildRoundSummary(db, round), {
          startsRun: true,
          cold: true,
          segments: {
            totalMs: 4000,
            runStartMs: 300,
            appMs: 1500,
            deliveryMs: 1000,
            otherMs: 1200,
          },
          decisions: 2,
          exchanges: 3,
          turns: 2,
          nodes: 3,
          fallback: { count: 1, maxMs: 120 },
        });
        // The same round reported again changes nothing; another account cannot take it.
        await recordRound(db, {
          uid: "owner",
          productionId: P,
          report: report(1, 9000),
          release: "r1",
          now: at(101),
        });
        await recordRound(db, {
          uid: "intruder",
          productionId: P,
          report: report(1, 9000),
          release: "r1",
          now: at(101),
        });
        assert.equal(
          (await rounds(db).findOne({ _id: uuid(1) }))!.durationMs,
          4000,
        );
        assert.equal(await rounds(db).countDocuments(), 1);
      },
    );

    await t.test(
      "the worker builds settled rounds and the report groups them by row",
      async () => {
        // A warm round 2 minutes later, without a Run start, over the worst time.
        await recordRound(db, {
          uid: "owner",
          productionId: P,
          report: report(2, 6000),
          release: "r1",
          now: at(220),
        });
        // A round that ended in a stop has no target and is grouped apart.
        await recordRound(db, {
          uid: "owner",
          productionId: P,
          report: report(5, 9000, 0, "stopped"),
          release: "r1",
          now: at(222),
        });
        assert.equal(
          await responsivenessMaintenance(db, at(240), { enabled: false }),
          false,
        );
        assert.equal(
          await rounds(db).countDocuments({ builtAt: { $exists: true } }),
          0,
        );
        // Round 1 is settled; round 2 is not yet: its runtime records may still be landing.
        assert.equal(
          await responsivenessMaintenance(db, at(225), { enabled: true }),
          true,
        );
        assert.equal(
          (await rounds(db).findOne({ _id: uuid(2) }))!.builtAt,
          undefined,
        );
        assert.equal(
          await responsivenessMaintenance(db, at(240), { enabled: true }),
          true,
        );
        const second = (await rounds(db).findOne({ _id: uuid(2) }))!;
        assert.equal(second.summary!.cold, false);
        assert.equal(second.summary!.startsRun, false);
        const result = await responsivenessReport(db, at(0), at(3600));
        assert.equal(result.pending, 0);
        assert.deepEqual(
          result.rows.map((row) => [
            row.row,
            row.startsRun,
            row.cold,
            row.stopped,
            row.rounds,
            row.overTypical,
            row.overWorstCount,
            row.overWorst,
          ]),
          [
            [2, false, false, false, 1, 1, null, null],
            [2, true, true, false, 1, 0, 0, []],
            [2, false, false, true, 1, null, null, null],
          ],
        );
        assert.deepEqual(result.rows[0].target, {
          typicalMs: 5400,
          worstMs: null,
        });
        assert.deepEqual(result.rows[1].target, {
          typicalMs: 4100,
          worstMs: 5000,
        });
        assert.deepEqual(result.fallback, { count: 1, maxMs: 120 });
        assert.deepEqual(
          result.rounds.map((r) => [
            r.roundId,
            r.decisions,
            r.exchanges,
            r.nodes,
          ]),
          [
            [uuid(1), 2, 3, 3],
            [uuid(2), 0, 0, 0],
            [uuid(5), 0, 0, 0],
          ],
        );
        assert(!JSON.stringify(result).includes("Stage"));
      },
    );

    await t.test(
      "the previous day's daily record is written once",
      async () => {
        const nextDay = new Date(Date.UTC(2026, 11, 13, 0, 5));
        await responsivenessMaintenance(db, nextDay, { enabled: true });
        await responsivenessMaintenance(db, nextDay, { enabled: true });
        const daily = await db
          .collection("runtimeLogs")
          .find({ event: "responsiveness-daily", "daily.day": "2026-12-12" })
          .toArray();
        assert.equal(daily.length, 1);
        assert.equal(daily[0]._id, "responsiveness-daily:2026-12-12");
        assert.equal(daily[0].daily.day, "2026-12-12");
        assert.equal(daily[0].daily.rows[0].overTypical, 1);
        assert.equal(daily[0].daily.rows[0].overWorst, null);
        // Days without rounds get no record.
        assert.equal(
          await db.collection("runtimeLogs").countDocuments({
            event: "responsiveness-daily",
            "daily.day": { $ne: "2026-12-12" },
          }),
          0,
        );
      },
    );

    await t.test(
      "a recording failure does not fail the page's request",
      async () => {
        const input = {
          uid: "owner",
          productionId: P,
          report: report(3, 1000),
        };
        assert.equal(
          await acceptRoundReport(db, input, async () => false, "r1"),
          "off",
        );
        assert.equal(
          await acceptRoundReport(
            db,
            { ...input, productionId: OTHER },
            async () => true,
            "r1",
          ),
          "not-owned",
        );
        assert.equal(
          await acceptRoundReport(
            db,
            input,
            async () => {
              throw new Error("settings unavailable");
            },
            "r1",
          ),
          "failed",
        );
        const closed = new MongoClient(repl.getUri());
        await closed.close();
        assert.equal(
          await acceptRoundReport(
            closed.db("responsiveness"),
            input,
            async () => true,
            "r1",
          ),
          "failed",
        );
        assert.equal(await rounds(db).countDocuments({ _id: uuid(3) }), 0);
        assert.equal(
          await acceptRoundReport(db, input, async () => true, "r1"),
          "recorded",
        );
      },
    );

    await t.test(
      "booklets.inspect returns states and counts without content",
      async () => {
        await db.collection("bookletWork").insertOne({
          _id: "w-spec" as never,
          ownerId: "owner",
          productionId: P,
          documentVersion: 2,
          callId: "call-1",
          runId: "job-1",
          category: "paidLlm",
          service: "manuscript",
          operation: "write",
          status: "succeeded",
          resultObservation: { executionId: "exec-1" },
          requestPayload: {
            prompt: "SECRET PROMPT",
            references: [{ nativeFileId: "f1" }, { url: "https://x" }],
          },
          createdAt: at(50),
        });
        await db.collection("aiUsage").insertOne({
          _id: "u1" as never,
          uid: "owner",
          jobId: "job-1",
          scope: "node",
          id: "exec-1",
        });
        const context = {
          db,
          timeoutMS: () => 5000,
          target: () => undefined,
        } as unknown as DiagnosticContext;
        const global = (await bookletsInspect.run(context, {})) as Record<
          string,
          unknown
        >;
        assert.equal(global.enabled, true);
        assert(!("production" in global));
        const full = (await bookletsInspect.run(context, {
          productionId: P,
        })) as {
          production: {
            lifecycleState: string;
            usageRecords: number;
            work: {
              rows: {
                callId: string;
                usageRecord: boolean;
                references: object;
              }[];
            };
          };
        };
        assert.equal(full.production.lifecycleState, "in-progress");
        assert.equal(full.production.usageRecords, 1);
        const row = full.production.work.rows.find(
          (r) => r.callId === "call-1",
        )!;
        assert.equal(row.usageRecord, true);
        assert.deepEqual(row.references, { count: 2, files: 1, locators: 1 });
        assert(!JSON.stringify(full).includes("SECRET PROMPT"));
        assert(!JSON.stringify(full).includes("https://x"));
        // D5: a production without the field runs one check; a stored value other than 1 or 2 is invalid.
        const checks = async () =>
          (
            (await bookletsInspect.run(context, { productionId: P })) as {
              production: { imageChecks: unknown; discardedImages: unknown };
            }
          ).production;
        assert.deepEqual(await checks(), {
          ...(await checks()),
          imageChecks: 1,
          discardedImages: 0,
        });
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: P as never },
            { $set: { imageChecks: 2, discardedImages: 1 } },
          );
        const two = await checks();
        assert.equal(two.imageChecks, 2);
        assert.equal(two.discardedImages, 1);
        await db
          .collection("bookletProductions")
          .updateOne({ _id: P as never }, { $set: { imageChecks: 3 } });
        assert.equal((await checks()).imageChecks, "invalid");
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: P as never },
            { $unset: { imageChecks: "", discardedImages: "" } },
          );
      },
    );
  } finally {
    await client.close();
    await repl.stop();
  }
});
