import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoClient, type Db } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { sha as hash, uuidOf } from "./booklet-test-helpers";
import {
  aiJobs,
  claimAiJob,
  createAiIndexes,
  createAiJob,
  patchAiJob,
  persistAiEvent,
  type AiJob,
} from "../../src/lib/server/ai/jobs";
import { processOneAiJob } from "../../src/lib/server/ai/worker";
import { nodeObservation } from "../../src/lib/server/ai/node-observation";
import type {
  ProviderExecution,
  WorkflowProvider,
} from "../../src/lib/server/ai/types";
import { createCreditIndexes } from "../../src/lib/server/store/credits";
import { bootstrapSettings } from "../../src/lib/server/settings";
import { baseSettingsSchema } from "../../src/lib/contracts/settings";
import {
  bookletNodeObservedV2,
  observeBookletNodeV2,
} from "../../src/lib/server/booklets/observations-v2";
import {
  breakerOpen,
  checkBookletSteps,
  stopSignals,
  stoppedStepReport,
  writeStepRecord,
} from "../../src/lib/server/booklets/step-limits";
import { stoppedRetry } from "../../src/lib/server/booklets/step-retries";
import {
  resetStepMaintenance,
  stepMaintenance,
} from "../../src/lib/server/booklets/abandoned-calls";
import { workV2Schema } from "../../src/lib/server/booklets/documents-v2";
import { workflowFailure } from "../../src/lib/server/ai/provider-errors";
import { bookletPageState } from "../../src/lib/server/booklets/page-state";

// Checkpoint 7 (#64, D19): step limits, the worker's stop, late results, the retry
// cap and breaker, the records, the abandoned-call lookup and the report.

const uid = "owner";
const actor = { uid, authTime: Math.floor(Date.now() / 1000) };
const productionId = "a".repeat(64);
const workflowId = "00000000-0000-4000-8000-000000000003";
const taskId = "00000000-0000-4000-8000-000000000002";
const limits = {
  imageStepSeconds: 300,
  otherStepSeconds: 180,
  stoppedStepRetries: 1,
  stopBreakerPerHour: 5,
  stoppedStepsWarn: 5,
};
const execution = (
  runId: string,
  status: ProviderExecution["status"],
  failure?: string,
): ProviderExecution => ({
  runId,
  workflowId,
  status,
  outputs: null,
  ...(failure ? { failure } : {}),
  usage: {
    scope: "execution",
    id: runId,
    inputTokens: null,
    outputTokens: null,
    totalTokens: 10,
    cost: null,
    elapsedMs: 500,
  },
});
const request = (key: string) => ({
  capability: "booklet",
  capabilityVersion: "1",
  binding: {
    name: "manager",
    revision: "1",
    kind: "workflow" as const,
    mode: "fake" as const,
    fingerprint: "fake-1",
  },
  inputs: {},
  source: null,
  credits: 0,
  run: {
    logicalId: "logical-" + key,
    attempt: 1,
    predecessorId: null,
    orchestrator: {
      id: "manager",
      workflowId,
    } as unknown as NonNullable<AiJob["run"]>["orchestrator"],
    configurationRevision: 1,
    settingsRevision: 1,
    failureCharging: "success-only" as const,
    concurrentPerAccount: 50,
    reconciliationHours: 24,
    retryBaseSeconds: 2,
    retryMaxSeconds: 300,
    pollSeconds: 5,
    imageBytes: 1024,
    imagePixels: 1024,
    target: {
      adapter: "booklet",
      version: "2",
      kind: "booklet-production",
      id: productionId,
    },
  },
});

type Row = ReturnType<typeof workV2Schema.parse>;
function row(jobId: string, callId: string, extra: Partial<Row> = {}): Row {
  const now = new Date();
  return workV2Schema.parse({
    _id: hash(uid + productionId + callId),
    documentVersion: 2,
    ownerId: uid,
    productionId,
    callId,
    runId: jobId,
    actionKey: hash("action-" + (extra.actionKey ?? callId)),
    requestHash: hash("request-" + callId),
    requestPayload: { invocationId: callId, items: [{ itemId: "item-1" }] },
    service: "manuscript",
    operation: "write",
    targetIds: ["story-v2"],
    sources: [],
    category: "paidLlm",
    retryOf: null,
    reviewScope: null,
    correction: null,
    status: "dispatching",
    retryOrdinal: 0,
    correctionRootId: hash("root"),
    retryable: false,
    evidenceIds: [],
    createdAt: now,
    updatedAt: now,
    dispatchedAt: new Date(now.getTime() - 200_000),
    ...extra,
    ...(extra.actionKey ? { actionKey: extra.actionKey } : {}),
  });
}

test("only the Manager's decide nodes and the specialist child nodes are observed", () => {
  const seen = (nodeId: string, nodeType: string | null) =>
    bookletNodeObservedV2({ nodeId, nodeType });
  assert.ok(seen("decide", "llm"));
  assert.ok(seen("decide-strong", "llm"));
  assert.ok(seen("child-story-planner", "tool"));
  assert.ok(seen("child-quality-reviewer", "tool"));
  assert.ok(!seen("child-story-planner", "llm"));
  assert.ok(!seen("decide", "tool"));
  assert.ok(!seen("child-unknown", "tool"));
  assert.ok(!seen("record-stage", "tool"));
  assert.ok(!seen("can-reason", "code"));
  assert.ok(!seen("decide", null));
});

test("booklet step limits", async (t) => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri());
  await client.connect();
  let sequence = 0;
  async function fixture(
    retryPolicy = { paidLlm: 1, paidImage: 0, nonPaid: 0 },
  ) {
    const db = client.db(`steps_${++sequence}`);
    await createCreditIndexes(db);
    await createAiIndexes(db);
    await db.collection("bookletProductions").insertOne({
      _id: productionId as never,
      ownerId: uid,
      retryPolicy,
      creativeConfigSnapshot: {
        executionProfileId: "profile",
        executionProfileRevision: 1,
      },
    });
    return db;
  }
  /** A booklet job that already runs on the provider; claimed when `claim`. */
  async function runningJob(db: Db, key: string, claim = false) {
    const saved = await createAiJob(db, actor, key, request(key));
    const claimed = (await claimAiJob(db))!;
    const runId = uuidOf(saved._id);
    await persistAiEvent(db, claimed, { type: "identity", runId, taskId });
    let current = (await aiJobs(db).findOne({ _id: saved._id }))!;
    current = await patchAiJob(db, current, {
      execution: execution(runId, "running"),
      ...(claim
        ? {}
        : { lease: null, leaseUntil: new Date(0), nextAttemptAt: new Date() }),
    });
    return { job: current, runId };
  }
  const records = (db: Db, event: string) =>
    db.collection("runtimeLogs").find({ event }).toArray();
  const work = (db: Db) => db.collection<Row>("bookletWork");
  async function observe(db: Db, job: AiJob, node: unknown) {
    const session = client.startSession();
    try {
      let result = false;
      await session.withTransaction(async () => {
        result = await observeBookletNodeV2(
          db,
          job,
          nodeObservation(job.runId!, node),
          session,
        );
      });
      return result;
    } finally {
      await session.endSession();
    }
  }

  try {
    await t.test("the five settings have defaults and ranges", () => {
      const runs = bootstrapSettings().runs;
      assert.equal(runs.imageStepSeconds, 300);
      assert.equal(runs.otherStepSeconds, 180);
      assert.equal(runs.stoppedStepRetries, 1);
      assert.equal(runs.stopBreakerPerHour, 5);
      assert.equal(runs.stoppedStepsWarn, 5);
      // Settings saved before the release still load, with the defaults.
      const saved = structuredClone(bootstrapSettings()) as {
        runs: Record<string, unknown>;
      };
      for (const key of Object.keys(limits)) delete saved.runs[key];
      assert.deepEqual(
        Object.fromEntries(
          Object.keys(limits).map((key) => [
            key,
            (baseSettingsSchema.parse(saved).runs as Record<string, unknown>)[
              key
            ],
          ]),
        ),
        limits,
      );
      const parse = (imageStepSeconds: number) =>
        baseSettingsSchema.safeParse({
          ...saved,
          runs: { ...saved.runs, imageStepSeconds },
        }).success;
      assert.deepEqual([0, 59, 60, 1800, 1801, 60.5].map(parse), [
        true,
        false,
        true,
        true,
        false,
        false,
      ]);
    });

    await t.test(
      "a step over its limit is stopped while the stream is silent; its row fails before the stop call returns",
      async () => {
        const db = await fixture();
        const { job, runId } = await runningJob(db, "silent");
        // A start stored by an earlier worker: the timer carries over a restart.
        await work(db).insertOne(
          row(job._id, "call-1", {
            nodeExecutionId: "node-1",
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        let stopped = false;
        let rowAtStop: string | undefined;
        let events = 0;
        const provider: WorkflowProvider = {
          start: async () => {
            throw new Error("Unexpected start");
          },
          // The stream sends nothing until the worker ends it.
          stream: (_runId, _user, _observe, signal) =>
            new Promise((resolve) => {
              signal?.addEventListener("abort", () =>
                resolve({ kind: "unknown", failure: "transport" }),
              );
            }),
          retrieve: async () => ({
            kind: "ok",
            value: execution(runId, stopped ? "stopped" : "running"),
          }),
          stop: async (id) => {
            assert.equal(id, taskId);
            rowAtStop = (await work(db).findOne({ callId: "call-1" }))?.status;
            stopped = true;
            return { kind: "ok", value: undefined };
          },
        };
        const started = Date.now();
        await processOneAiJob(db, {
          provider: () => provider,
          authorize: async () => true,
          validateOutput: () => true,
          observeNode: async (current, node, session) => {
            events++;
            return observeBookletNodeV2(db, current, node, session);
          },
          // Dify records the stopped child node as failed; the trace reports it.
          trace: async () => [
            {
              type: "node-observation",
              node: nodeObservation(runId, {
                id: "node-1",
                node_id: "child-manuscript",
                node_type: "tool",
                status: "failed",
                error: "Aborted: User requested stop",
              }),
            },
          ],
          terminalOutput: async () => "failed",
          checkSteps: (current) => checkBookletSteps(db, current, limits),
        });
        assert.ok(Date.now() - started < 10_000);
        // Only the trace's late record of the stopped node, refused.
        assert.equal(events, 1);
        assert.equal(
          (await records(db, "booklet-late-result-refused")).length,
          1,
        );
        assert.equal(rowAtStop, "failed");
        const settled = (await aiJobs(db).findOne({ _id: job._id }))!;
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.cancelRequested, true);
        assert.equal(settled.stopReason, "step-limit");
        const failed = workV2Schema.parse(
          await work(db).findOne({ callId: "call-1" }),
        );
        assert.equal(failed.status, "failed");
        // First stop, with retries left: retryable at once, without backoff.
        assert.equal(failed.retryable, true);
        assert.ok(failed.retryNotBefore! <= new Date());
        assert.equal(failed.stop?.reason, "step-limit");
        assert.equal(failed.stop?.limitSeconds, 180);
        const [record] = await records(db, "booklet-step-stopped");
        assert.equal(record.step.reason, "step-limit");
        assert.equal(record.step.callId, "call-1");
        assert.equal(record.step.service, "manuscript");
        assert.equal(record.step.operation, "write");
        assert.equal(record.step.nodeExecutionId, "node-1");
        assert.equal(record.step.limitSeconds, 180);
        assert.ok(record.step.secondsRun >= 181);
        assert.ok(record.step.nodeStartedAt);
      },
    );

    await t.test(
      "a stream that ends within a second is still checked: its step over the limit is stopped",
      async () => {
        const db = await fixture();
        const { job, runId } = await runningJob(db, "short");
        await work(db).insertOne(
          row(job._id, "call-1", {
            nodeExecutionId: "node-1",
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        let stopped = false;
        let streamMs = 0;
        const provider: WorkflowProvider = {
          start: async () => {
            throw new Error("Unexpected start");
          },
          // The connection drops at once, before the once-a-second check.
          stream: async () => {
            const began = Date.now();
            await new Promise((resolve) => setTimeout(resolve, 50));
            streamMs = Date.now() - began;
            return { kind: "unknown", failure: "transport" };
          },
          retrieve: async () => ({
            kind: "ok",
            value: execution(runId, stopped ? "stopped" : "running"),
          }),
          stop: async () => {
            stopped = true;
            return { kind: "ok", value: undefined };
          },
        };
        await processOneAiJob(db, {
          provider: () => provider,
          authorize: async () => true,
          validateOutput: () => true,
          observeNode: async (current, node, session) =>
            observeBookletNodeV2(db, current, node, session),
          terminalOutput: async () => "failed",
          checkSteps: (current) => checkBookletSteps(db, current, limits),
        });
        assert.ok(streamMs < 1000);
        assert.equal(stopped, true);
        assert.equal(
          (await work(db).findOne({ callId: "call-1" }))!.status,
          "failed",
        );
        const settled = (await aiJobs(db).findOne({ _id: job._id }))!;
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.stopReason, "step-limit");
      },
    );

    await t.test(
      "a start recorded by one attempt times the step in the next: the timer survives a restart",
      async () => {
        const db = await fixture();
        const { job, runId } = await runningJob(db, "restart");
        await work(db).insertOne(
          row(job._id, "call-1", { dispatchedAt: new Date() }),
        );
        let attempt = 0;
        let stopped = false;
        const provider: WorkflowProvider = {
          start: async () => {
            throw new Error("Unexpected start");
          },
          stream: async (_runId, _user, observe, signal) => {
            if (++attempt === 1) {
              // The first worker sees the node start, then its stream ends.
              await observe({
                type: "node-observation",
                node: nodeObservation(runId, {
                  id: "node-1",
                  node_id: "child-manuscript",
                  node_type: "tool",
                  status: "running",
                  created_at: Math.floor(Date.now() / 1000) - 1,
                }),
              });
              return { kind: "ok", value: execution(runId, "running") };
            }
            return new Promise((resolve) =>
              signal?.addEventListener("abort", () =>
                resolve({ kind: "unknown", failure: "transport" }),
              ),
            );
          },
          retrieve: async () => ({
            kind: "ok",
            value: execution(runId, stopped ? "stopped" : "running"),
          }),
          stop: async () => {
            stopped = true;
            return { kind: "ok", value: undefined };
          },
        };
        const deps = {
          provider: () => provider,
          authorize: async () => true,
          validateOutput: () => true,
          observeNode: (
            current: AiJob,
            node: Parameters<typeof observeBookletNodeV2>[2],
            session: Parameters<typeof observeBookletNodeV2>[3],
          ) => observeBookletNodeV2(db, current, node, session),
          // A test-only limit of 3 s; the settings allow 60 s or more.
          checkSteps: (current: AiJob) =>
            checkBookletSteps(db, current, { ...limits, otherStepSeconds: 3 }),
        };
        await processOneAiJob(db, deps);
        const timed = (await work(db).findOne({ callId: "call-1" }))!;
        assert.equal(timed.status, "dispatching");
        assert.equal(timed.nodeExecutionId, "node-1");
        // The next worker claims the job and stops the step from the stored start.
        await aiJobs(db).updateOne(
          { _id: job._id },
          { $set: { nextAttemptAt: new Date(0) } },
        );
        await processOneAiJob(db, deps);
        assert.equal(attempt, 2);
        assert.equal(
          (await work(db).findOne({ callId: "call-1" }))!.status,
          "failed",
        );
        assert.equal(
          (await aiJobs(db).findOne({ _id: job._id }))!.status,
          "cancelled",
        );
      },
    );

    await t.test(
      "limits read live: 0 turns a limit off, and the picture limit applies to Generate only",
      async () => {
        const db = await fixture({ paidLlm: 1, paidImage: 1, nonPaid: 0 });
        const { job } = await runningJob(db, "live", true);
        const old = new Date(Date.now() - 240_000);
        await work(db).insertMany([
          row(job._id, "prepare", {
            service: "image-executor",
            operation: "prepare",
            category: "nonPaid",
            nodeStartedAt: old,
          }),
          row(job._id, "generate", {
            service: "image-executor",
            operation: "generate",
            category: "paidImage",
            nodeStartedAt: old,
          }),
        ]);
        // 240 s is under the picture limit; Prepare's limit is off.
        assert.equal(
          await checkBookletSteps(db, job, { ...limits, otherStepSeconds: 0 }),
          false,
        );
        assert.equal(
          await checkBookletSteps(db, job, {
            ...limits,
            otherStepSeconds: 0,
            imageStepSeconds: 200,
          }),
          true,
        );
        const generate = (await work(db).findOne({ callId: "generate" }))!;
        assert.equal(generate.status, "failed");
        assert.equal(generate.stop?.limitSeconds, 200);
        // With `paidImage` 1 a stopped picture is retried once.
        assert.equal(generate.retryable, true);
        assert.equal(
          (await work(db).findOne({ callId: "prepare" }))!.status,
          "dispatching",
        );
      },
    );

    await t.test(
      "a failed signal read after the stop still reports the stop, so the worker aborts the stream",
      async () => {
        const db = await fixture();
        const { job } = await runningJob(db, "signals", true);
        await work(db).insertOne(
          row(job._id, "signals", {
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        // The stop record is written; the warning's read of the stop records fails.
        const failing = new Proxy(db, {
          get(target, prop) {
            if (prop === "collection")
              return (name: string) => {
                const collection = target.collection(name);
                if (name !== "runtimeLogs") return collection;
                return new Proxy(collection, {
                  get(inner, key) {
                    if (key === "aggregate")
                      return () => {
                        throw new Error("signal read failed");
                      };
                    const value = Reflect.get(inner, key, inner);
                    return typeof value === "function"
                      ? value.bind(inner)
                      : value;
                  },
                });
              };
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as Db;
        await assert.rejects(
          stopSignals(failing, limits, new Date()),
          /signal read failed/,
        );
        assert.equal(await checkBookletSteps(failing, job, limits), true);
        assert.equal(
          (await work(db).findOne({ callId: "signals" }))!.status,
          "failed",
        );
        assert.equal(
          (await aiJobs(db).findOne({ _id: job._id }))!.stopReason,
          "step-limit",
        );
      },
    );

    await t.test(
      "with paidImage 0 a stopped picture is not retryable, and a second stop of a step is not retried",
      async () => {
        const db = await fixture();
        const first = await runningJob(db, "picture", true);
        await work(db).insertOne(
          row(first.job._id, "picture", {
            service: "image-executor",
            operation: "generate",
            category: "paidImage",
            nodeStartedAt: new Date(Date.now() - 301_000),
          }),
        );
        assert.equal(await checkBookletSteps(db, first.job, limits), true);
        assert.equal(
          (await work(db).findOne({ callId: "picture" }))!.retryable,
          false,
        );
        // A text step: stopped once (retryable), then its retry stopped too.
        const second = await runningJob(db, "text-1", true);
        const actionKey = hash("text-action");
        await work(db).insertOne(
          row(second.job._id, "text-1", {
            actionKey,
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        assert.equal(await checkBookletSteps(db, second.job, limits), true);
        assert.equal(
          (await work(db).findOne({ callId: "text-1" }))!.retryable,
          true,
        );
        const third = await runningJob(db, "text-2", true);
        await work(db).insertOne(
          row(third.job._id, "text-2", {
            actionKey,
            retryOf: "text-1",
            retryOrdinal: 1,
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        // paidLlm allowance 2 would allow another attempt; the stop cap does not.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: productionId as never },
            { $set: { "retryPolicy.paidLlm": 2 } },
          );
        assert.equal(await checkBookletSteps(db, third.job, limits), true);
        const again = (await work(db).findOne({ callId: "text-2" }))!;
        assert.equal(again.status, "failed");
        assert.equal(again.retryable, false);
        // `runs.stoppedStepRetries` 0 turns the retry off.
        const fourth = await runningJob(db, "text-3", true);
        await work(db).insertOne(
          row(fourth.job._id, "text-3", {
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        assert.equal(
          await checkBookletSteps(db, fourth.job, {
            ...limits,
            stoppedStepRetries: 0,
          }),
          true,
        );
        assert.equal(
          (await work(db).findOne({ callId: "text-3" }))!.retryable,
          false,
        );
      },
    );

    await t.test(
      "the book page names the running step, and why a stopped step paused",
      async () => {
        const db = await fixture();
        const production = {
          _id: productionId,
          subjects: [
            {
              id: "p1",
              kind: "page",
              artifacts: [{ id: "image-1", kind: "page-image" }],
            },
            {
              id: "p2",
              kind: "page",
              artifacts: [{ id: "image-2", kind: "page-image" }],
            },
          ],
        };
        const picture = await runningJob(db, "page-picture", true);
        await work(db).insertOne(
          row(picture.job._id, "page-picture", {
            service: "image-executor",
            operation: "generate",
            category: "paidImage",
            targetIds: ["image-2"],
            nodeStartedAt: new Date(Date.now() - 301_000),
          }),
        );
        assert.deepEqual(
          await bookletPageState(db, uid, production, picture.job, true),
          {
            step: {
              stage: "images",
              line: "picture",
              index: 2,
              total: 2,
              group: "page",
            },
            pause: null,
            pauseReason: null,
            service: "image-executor",
            autoContinue: false,
          },
        );
        // paidImage 0: the stopped picture cannot be tried again.
        assert.equal(await checkBookletSteps(db, picture.job, limits), true);
        const stopped = (await aiJobs(db).findOne({ _id: picture.job._id }))!;
        assert.equal(
          (await bookletPageState(db, uid, production, stopped, false)).pause,
          "step-cannot-retry",
        );
        // A text step with its allowance left can be tried again.
        const text = await runningJob(db, "page-text", true);
        await work(db).insertOne(
          row(text.job._id, "page-text", {
            nodeStartedAt: new Date(Date.now() - 181_000),
          }),
        );
        assert.equal(await checkBookletSteps(db, text.job, limits), true);
        const textStopped = (await aiJobs(db).findOne({ _id: text.job._id }))!;
        assert.equal(
          (await bookletPageState(db, uid, production, textStopped, false))
            .pause,
          "step-too-long",
        );
        // The Manager's pause code decides when nothing was stopped.
        const held = {
          ...textStopped,
          stopReason: undefined,
          execution: {
            ...textStopped.execution!,
            outputs: {
              booklet_result: JSON.stringify({
                status: "partial",
                code: "stopped_step_retries_on_hold",
              }),
            },
          },
        } as AiJob;
        assert.equal(
          (await bookletPageState(db, uid, production, held, false)).pause,
          "retries-on-hold",
        );
        // The Manager's own pause shows the general message with its reason.
        const paused = {
          ...held,
          execution: {
            ...held.execution!,
            outputs: {
              booklet_result: JSON.stringify({
                status: "partial",
                code: "paused",
                reason:
                  "  The review found a title mismatch I cannot correct yet. ",
              }),
            },
          },
        } as AiJob;
        const pausedState = await bookletPageState(
          db,
          uid,
          production,
          paused,
          false,
        );
        assert.equal(pausedState.pause, "general");
        assert.equal(
          pausedState.pauseReason,
          "The review found a title mismatch I cannot correct yet.",
        );
        // A cause from the short list shows its translated message in place of the
        // Manager's sentence; an unknown one keeps the sentence (#271, 2026-12-23).
        for (const [cause, pause, said] of [
          ["check_unclear", "check-unclear", false],
          ["made_up", "general", true],
        ] as const) {
          const named = {
            ...held,
            execution: {
              ...held.execution!,
              outputs: {
                booklet_result: JSON.stringify({
                  status: "partial",
                  code: "paused",
                  reason: "My own words.",
                  cause,
                }),
              },
            },
          } as AiJob;
          const state = await bookletPageState(
            db,
            uid,
            production,
            named,
            false,
          );
          assert.equal(state.pause, pause);
          assert.equal(state.pauseReason, said ? "My own words." : null);
        }
        // A confirmed change ended the Run: the page shows the work while the change
        // starts, and the pause with Continue only once it has not started in time.
        const changeEnded = {
          ...held,
          execution: {
            ...held.execution!,
            outputs: {
              booklet_result: JSON.stringify({
                status: "partial",
                code: "stop_requested",
              }),
            },
          },
        } as AiJob;
        const changing = {
          ...production,
          stopRequested: { at: new Date(), reason: "change" as const },
        };
        const starting = await bookletPageState(
          db,
          uid,
          changing,
          changeEnded,
          false,
        );
        assert.equal(starting.pause, "change-starting");
        assert.equal(starting.autoContinue, true);
        const late = await bookletPageState(
          db,
          uid,
          {
            ...production,
            stopRequested: {
              at: new Date(Date.now() - 61_000),
              reason: "change" as const,
            },
          },
          changeEnded,
          false,
        );
        assert.equal(late.pause, "change-starting");
        assert.equal(late.autoContinue, false);
        // An account stop is a pause at once.
        assert.equal(
          (
            await bookletPageState(
              db,
              uid,
              {
                ...production,
                stopRequested: { at: new Date(), reason: "account" },
              },
              changeEnded,
              false,
            )
          ).autoContinue,
          false,
        );
        // P3: a guard stop names its kind; the same stop in the Run before says
        // the step keeps stopping, and the Manager's note is never returned.
        const guarded = await fixture();
        const current = await runningJob(guarded, "current", true);
        const stopWith = (code: string, reason: string) =>
          ({
            ...current.job,
            execution: {
              ...current.job.execution!,
              outputs: {
                booklet_result: JSON.stringify({
                  status: "partial",
                  code,
                  reason,
                }),
              },
            },
          }) as AiJob;
        const refusedNote = (action: string) =>
          `The booklet manager repeated a ${action} request that had just been refused: private note. Continue the booklet to try again.`;
        const newest = current.job.createdAt.getTime();
        const earlier = async (code: string, reason: string, at: number) => {
          const job = await runningJob(guarded, `earlier-${at}-${code}`, true);
          await aiJobs(guarded).updateOne(
            { _id: job.job._id },
            {
              $set: {
                createdAt: new Date(at),
                "execution.outputs": {
                  booklet_result: JSON.stringify({ code, reason }),
                },
              },
            },
          );
        };
        const pauseOf = async (job: AiJob) =>
          bookletPageState(guarded, uid, production, job, false);
        const refusedNow = stopWith("app_refused", refusedNote("begin_work"));
        const single = await pauseOf(refusedNow);
        assert.equal(single.pause, "step-refused");
        assert.equal(single.pauseReason, null);
        // Another action in the Run before: still one refusal of this kind.
        await earlier("app_refused", refusedNote("complete"), newest - 2000);
        assert.equal((await pauseOf(refusedNow)).pause, "step-refused");
        // The same code and action in the Run before: it keeps stopping.
        await earlier("app_refused", refusedNote("begin_work"), newest - 1000);
        const again = await pauseOf(refusedNow);
        assert.equal(again.pause, "keeps-stopping");
        assert.equal(again.pauseReason, null);
        assert.equal(
          (await pauseOf(stopWith("loop_guard", "no progress"))).pause,
          "no-progress",
        );
        assert.equal(
          (await pauseOf(stopWith("retention_failed", "kept nothing"))).pause,
          "picture-not-kept",
        );
        // A charge problem wins the message, and the reason stays hidden.
        const pausedCharge = await bookletPageState(
          db,
          uid,
          production,
          { ...paused, failure: "settlement-failed" } as AiJob,
          false,
        );
        assert.equal(pausedCharge.pause, "charge-failed");
        assert.equal(pausedCharge.pauseReason, null);
        // Other codes never surface their reason.
        assert.equal(
          (await bookletPageState(db, uid, production, held, false))
            .pauseReason,
          null,
        );
        assert.deepEqual(
          await bookletPageState(db, uid, production, null, false),
          {
            step: null,
            pause: null,
            pauseReason: null,
            service: null,
            autoContinue: false,
          },
        );
      },
    );

    await t.test(
      "the page says the book carries on while the server has not decided, until four Runs in a row ended at the step budget",
      async () => {
        const db = await fixture();
        const production = { _id: productionId, subjects: [] };
        const outcome = (code: string) =>
          JSON.stringify({ status: "partial", code, reason: "Out of steps." });
        const make = async (key: string, at: number, code: string) => {
          const made = await runningJob(db, key, true);
          await aiJobs(db).updateOne(
            { _id: made.job._id },
            {
              $set: {
                createdAt: new Date(at),
                "execution.outputs": { booklet_result: outcome(code) },
                // The server's mark, written when the Run settled (#64, K8).
                autoContinue: { state: "due", at: new Date() },
              },
            },
          );
          return (await aiJobs(db).findOne({ _id: made.job._id }))!;
        };
        const base = Date.now() - 100_000;
        const stateOf = (job: AiJob | null) =>
          bookletPageState(db, uid, production, job, false);
        // No job, or a running one: nothing to continue.
        assert.equal((await stateOf(null)).autoContinue, false);
        const first = await make("auto-1", base, "step_budget");
        const one = await stateOf(first);
        assert.equal(one.pause, "run-length");
        assert.equal(one.autoContinue, true);
        const second = await make("auto-2", base + 1000, "step_budget");
        const third = await make("auto-3", base + 2000, "step_budget");
        assert.equal((await stateOf(third)).autoContinue, true);
        // The fourth in a row: the page shows the pause instead.
        const fourth = await make("auto-4", base + 3000, "step_budget");
        assert.equal((await stateOf(fourth)).pause, "run-length");
        assert.equal((await stateOf(fourth)).autoContinue, false);
        // A run of other outcomes before it breaks the count.
        const other = await make("auto-5", base + 4000, "paused");
        assert.equal((await stateOf(other)).autoContinue, false);
        const fifth = await make("auto-6", base + 5000, "step_budget");
        assert.equal((await stateOf(fifth)).autoContinue, true);
        // Once the server started or refused it, or if it never decided, the pause shows.
        for (const mark of [
          { state: "declined" as const, at: new Date() },
          { state: "started" as const, at: new Date() },
          { state: "due" as const, at: new Date(Date.now() - 11 * 60_000) },
        ]) {
          await aiJobs(db).updateOne(
            { _id: fifth._id },
            { $set: { autoContinue: mark } },
          );
          const shown = await stateOf(
            (await aiJobs(db).findOne({ _id: fifth._id }))!,
          );
          assert.equal(shown.pause, "run-length");
          assert.equal(shown.autoContinue, false);
        }
        await aiJobs(db).updateOne(
          { _id: fifth._id },
          { $unset: { autoContinue: "" } },
        );
        assert.equal(
          (await stateOf((await aiJobs(db).findOne({ _id: fifth._id }))!))
            .autoContinue,
          false,
        );
        void second;
      },
    );

    await t.test(
      "a result that landed first, or a creator's cancellation, is never stopped",
      async () => {
        const db = await fixture();
        const landed = await runningJob(db, "landed", true);
        await work(db).insertOne(
          row(landed.job._id, "landed", {
            status: "succeeded",
            nodeStartedAt: new Date(Date.now() - 600_000),
          }),
        );
        assert.equal(await checkBookletSteps(db, landed.job, limits), false);
        const cancelled = await runningJob(db, "cancelled", true);
        await work(db).insertOne(
          row(cancelled.job._id, "cancelled", {
            nodeStartedAt: new Date(Date.now() - 600_000),
          }),
        );
        await aiJobs(db).updateOne(
          { _id: cancelled.job._id },
          { $set: { cancelRequested: true } },
        );
        assert.equal(await checkBookletSteps(db, cancelled.job, limits), false);
        assert.equal(
          (await aiJobs(db).findOne({ _id: cancelled.job._id }))!.stopReason,
          undefined,
        );
        assert.equal(
          (await work(db).findOne({ callId: "cancelled" }))!.status,
          "dispatching",
        );
      },
    );

    await t.test(
      "a child node's start is stored once, replays and old starts are ignored, and an ambiguous start is untimed",
      async () => {
        const db = await fixture();
        const { job } = await runningJob(db, "starts");
        const dispatchedAt = new Date(Date.now() - 10_000);
        await work(db).insertOne(row(job._id, "call-1", { dispatchedAt }));
        const start = (id: string, at: number) => ({
          id,
          node_id: "child-manuscript",
          node_type: "tool",
          status: "running",
          created_at: Math.floor(at / 1000),
        });
        // An old start (a reconnect's replay of an earlier event) is ignored.
        assert.equal(
          await observe(db, job, start("old", dispatchedAt.getTime() - 31_000)),
          false,
        );
        assert.equal(
          (await work(db).findOne({ callId: "call-1" }))!.nodeStartedAt,
          undefined,
        );
        const at = Date.now() - 5_000;
        assert.equal(await observe(db, job, start("node-1", at)), false);
        // A repeat with another time never overwrites the stored start.
        await observe(db, job, start("node-1", at + 4000));
        const stored = (await work(db).findOne({ callId: "call-1" }))!;
        assert.equal(stored.nodeExecutionId, "node-1");
        assert.equal(
          stored.nodeStartedAt!.getTime(),
          Math.floor(at / 1000) * 1000,
        );
        // Two open rows of the service: the step has no timer.
        await work(db).insertOne(row(job._id, "call-2", { dispatchedAt }));
        await work(db).updateOne(
          { callId: "call-1" },
          { $unset: { nodeStartedAt: "", nodeExecutionId: "" } },
        );
        await observe(db, job, start("node-2", Date.now()));
        assert.equal((await records(db, "booklet-step-untimed")).length, 1);
        assert.equal(
          await work(db).countDocuments({ nodeStartedAt: { $exists: true } }),
          0,
        );
      },
    );

    await t.test(
      "late records of a stopped call, failed or succeeded, are refused, logged and change no row",
      async () => {
        const db = await fixture();
        const { job, runId } = await runningJob(db, "late");
        const stoppedAt = new Date();
        const stoppedRow = row(job._id, "call-1", {
          status: "failed",
          retryable: true,
          retryNotBefore: stoppedAt,
          nodeExecutionId: "node-1",
          nodeStartedAt: new Date(stoppedAt.getTime() - 181_000),
          stop: { reason: "step-limit", stoppedAt, limitSeconds: 180 },
        });
        await work(db).insertOne(stoppedRow);
        const before = await work(db).findOne({ callId: "call-1" });
        // Dify marks the stopped node failed at once.
        assert.equal(
          await observe(db, job, {
            id: "node-1",
            node_id: "child-manuscript",
            node_type: "tool",
            status: "failed",
            error: "Aborted: User requested stop",
          }),
          false,
        );
        // Or the child finished in the moment before the stop.
        const result = {
          contractVersion: 2,
          invocationId: "call-1",
          callId: "call-1",
          service: "manuscript",
          operation: "write",
          status: "succeeded",
          items: [{ itemId: "item-1", status: "succeeded" }],
        };
        assert.equal(
          await observe(db, job, {
            id: "node-1",
            node_id: "child-manuscript",
            node_type: "tool",
            status: "succeeded",
            outputs: { json: [{ result: JSON.stringify(result) }] },
            outputs_truncated: false,
          }),
          true,
        );
        assert.deepEqual(await work(db).findOne({ callId: "call-1" }), before);
        const refused = await records(db, "booklet-late-result-refused");
        assert.deepEqual(
          refused.map((r) => [r.step.callId, r.step.outcome]).sort(),
          [
            ["call-1", "failed"],
            ["call-1", "succeeded"],
          ],
        );
        // Settlement still completes: the Run settles as cancelled.
        void runId;
      },
    );

    await t.test(
      "a creator's cancellation and Dify's time limit fail the step as today and write their records",
      async () => {
        const db = await fixture();
        for (const [key, patch] of [
          ["creator", { cancelRequested: true }],
          ["dify", { execution: undefined }],
        ] as const) {
          const { job, runId } = await runningJob(db, key, true);
          await work(db).insertOne(
            row(job._id, key, {
              nodeExecutionId: "node-" + key,
              nodeStartedAt: new Date(Date.now() - 30_000),
            }),
          );
          const current: AiJob =
            key === "creator"
              ? { ...job, ...patch }
              : {
                  ...job,
                  execution: execution(
                    runId,
                    "failed",
                    workflowFailure("Max execution time exceeded: timed out"),
                  ),
                };
          await observe(db, current, {
            id: "node-" + key,
            node_id: "child-manuscript",
            node_type: "tool",
            status: "failed",
            error: "Aborted",
          });
          const failed = (await work(db).findOne({ callId: key }))!;
          assert.equal(failed.status, "failed");
          assert.equal(failed.stop, undefined);
          // Retryable under the existing rule, as today.
          assert.equal(failed.retryable, true);
        }
        const stops = await records(db, "booklet-step-stopped");
        assert.deepEqual(stops.map((r) => r.step.reason).sort(), [
          "creator-cancel",
          "dify-limit",
        ]);
        assert.ok(
          stops.every((r) => r.step.secondsRun >= 29 && !r.step.limitSeconds),
        );
      },
    );

    await t.test(
      "the breaker holds retries of stopped steps at its threshold and resumes below it",
      async () => {
        const db = await fixture();
        const stoppedAt = new Date();
        await work(db).insertOne(
          row("job-a", "first", {
            status: "failed",
            retryable: true,
            stop: { reason: "step-limit", stoppedAt, limitSeconds: 180 },
          }),
        );
        await work(db).insertMany([
          row("job-b", "retry", {
            status: "registered",
            retryOf: "first",
            retryOrdinal: 1,
          }),
          row("job-b", "fresh", { status: "registered" }),
        ]);
        const session = client.startSession();
        try {
          const check = (callId: string, breaker: number) =>
            db
              .collection("baseSettings")
              .updateOne(
                { _id: "base" as never },
                {
                  $set: {
                    settings: {
                      ...bootstrapSettings(),
                      runs: {
                        ...bootstrapSettings().runs,
                        stopBreakerPerHour: breaker,
                      },
                    },
                  },
                },
                { upsert: true },
              )
              .then(() =>
                stoppedRetry(db, db, uid, productionId, callId, session),
              );
          // A first attempt is never held.
          assert.equal(await check("fresh", 1), null);
          // One stop in the last hour reaches a threshold of 1: held.
          assert.ok((await check("retry", 1))?.hold);
          assert.equal(await breakerOpen(db, { stopBreakerPerHour: 1 }), true);
          // Below the threshold (or 0, off) the retry goes, with its record.
          const go = await check("retry", 2);
          assert.ok(go && "record" in go);
          await go.record();
          assert.ok(!(await check("retry", 0))?.hold);
          const [retried] = await records(db, "booklet-step-retried");
          assert.equal(retried.step.callId, "first");
          assert.equal(retried.step.newCallId, "retry");
          assert.equal(retried.step.firstEndKnown, false);
          assert.ok(retried.step.secondsSinceStop >= 0);
          // Stops older than an hour no longer count.
          await work(db).updateOne(
            { callId: "first" },
            { $set: { "stop.stoppedAt": new Date(Date.now() - 3_700_000) } },
          );
          assert.ok(!(await check("retry", 1))?.hold);
        } finally {
          await session.endSession();
        }
        // The breaker's records: one when it opens, one when it closes.
        await work(db).updateOne(
          { callId: "first" },
          { $set: { "stop.stoppedAt": new Date() } },
        );
        await stopSignals(
          db,
          { ...limits, stopBreakerPerHour: 1, stoppedStepsWarn: 0 },
          new Date(),
        );
        await stopSignals(
          db,
          { ...limits, stopBreakerPerHour: 1, stoppedStepsWarn: 0 },
          new Date(),
        );
        await stopSignals(
          db,
          { ...limits, stopBreakerPerHour: 2, stoppedStepsWarn: 0 },
          new Date(),
        );
        const breaker = await db
          .collection("runtimeLogs")
          .find({ event: "booklet-stop-breaker" })
          .sort({ timestamp: 1, _id: 1 })
          .toArray();
        assert.deepEqual(
          breaker.map((r) => [r.step.open, r.step.count, r.severity]),
          [
            [true, 1, "warn"],
            [false, 1, "warn"],
          ],
        );
      },
    );

    await t.test(
      "the warning, a failed record write, the lookup and the report",
      async () => {
        const db = await fixture();
        // Five stops in a day reach the warning, written at most once an hour.
        for (let i = 0; i < 5; i++)
          await writeStepRecord(db, "booklet-step-stopped", {
            reason: i ? "step-limit" : "creator-cancel",
            service: i % 2 ? "image-executor" : "manuscript",
          });
        await stopSignals(db, limits, new Date());
        await stopSignals(db, limits, new Date());
        const high = await records(db, "booklet-stopped-steps-high");
        assert.equal(high.length, 1);
        assert.equal(high[0].severity, "warn");
        assert.equal(high[0].step.count, 5);
        assert.deepEqual(high[0].step.byService, {
          manuscript: 3,
          "image-executor": 2,
        });
        assert.deepEqual(high[0].step.byReason, {
          "creator-cancel": 1,
          "step-limit": 4,
        });
        // A record that cannot be written never fails its caller.
        const offline = new MongoClient("mongodb://127.0.0.1:9/", {
          serverSelectionTimeoutMS: 200,
        });
        await writeStepRecord(offline.db("none"), "booklet-step-stopped", {
          reason: "step-limit",
        });
        await offline.close();

        // The lookup, against a fake console API.
        const appId = randomUUID();
        await db.collection("bookletWorkflowPolicies").insertOne({
          profileId: "profile",
          profileRevision: 1,
          orchestratorId: "manager",
          configurationRevision: 1,
          suite: { children: { manuscript: { appId } } },
        });
        const { job } = await runningJob(db, "lookup");
        const now = new Date();
        const stop = (minutes: number) => ({
          reason: "step-limit" as const,
          stoppedAt: new Date(now.getTime() - minutes * 60_000),
          limitSeconds: 180,
        });
        const started = (minutes: number) =>
          new Date(now.getTime() - minutes * 60_000 - 180_000);
        await work(db).insertMany([
          row(job._id, "ok", {
            status: "failed",
            stop: stop(5),
            nodeStartedAt: started(5),
          }),
          row(job._id, "bad", {
            status: "failed",
            stop: stop(6),
            nodeStartedAt: started(6),
          }),
          row(job._id, "lost", {
            status: "failed",
            stop: stop(70),
            nodeStartedAt: started(70),
          }),
          row(job._id, "slow", {
            status: "failed",
            stop: stop(1),
            nodeStartedAt: started(1),
          }),
          // The retry of "ok" was dispatched right after its stop.
          row(job._id, "ok-retry", {
            retryOf: "ok",
            dispatchedAt: stop(5).stoppedAt,
          }),
        ]);
        const runs = [
          { id: randomUUID(), call: "ok", status: "succeeded", minutes: 5 },
          { id: randomUUID(), call: "bad", status: "failed", minutes: 6 },
          { id: randomUUID(), call: "slow", status: "running", minutes: 1 },
          { id: randomUUID(), call: "other", status: "succeeded", minutes: 2 },
        ];
        const calls: string[] = [];
        const fake = (async (path: string) => {
          calls.push(path);
          if (path.includes("triggered_from=debugging"))
            return { data: [], has_more: false };
          if (path.includes("/workflow-runs?"))
            return {
              data: runs.map((run) => ({
                id: run.id,
                created_at: Math.floor(started(run.minutes).getTime() / 1000),
              })),
              has_more: false,
            };
          const run = runs.find((r) => path.endsWith(r.id))!;
          return {
            id: run.id,
            status: run.status,
            inputs: { request: JSON.stringify({ callId: run.call }) },
            created_at: Math.floor(started(run.minutes).getTime() / 1000),
            finished_at: Math.floor(now.getTime() / 1000),
            elapsed_time: 200.5,
            total_tokens: run.call === "ok" ? 1234 : 0,
          };
        }) as never;
        resetStepMaintenance();
        assert.equal(await stepMaintenance(db, now, limits, fake), true);
        assert.ok(
          calls.every((path) =>
            path.startsWith(`/apps/${appId}/workflow-runs`),
          ),
        );
        const ends = Object.fromEntries(
          (
            await work(db)
              .find({ stop: { $exists: true } })
              .toArray()
          ).map((r) => [r.callId, r.stop?.end]),
        );
        assert.equal(ends.ok?.outcome, "succeeded");
        assert.equal(ends.ok?.tokens, 1234);
        assert.equal(ends.ok?.durationMs, 200_500);
        assert.equal(ends.ok?.endedAfterRetry, true);
        assert.equal(ends.bad?.outcome, "failed");
        assert.equal(ends.lost?.outcome, "not-found");
        // Still running inside its window: looked up again next minute.
        assert.equal(ends.slow, undefined);
        // Throttled to once a minute.
        assert.equal(
          await stepMaintenance(
            db,
            new Date(now.getTime() + 2000),
            limits,
            fake,
          ),
          false,
        );
        const abandoned = await records(db, "booklet-abandoned-call");
        assert.deepEqual(abandoned.map((r) => r.step.outcome).sort(), [
          "failed",
          "not-found",
          "succeeded",
        ]);
        // Without a console connection the lookup waits, then records not-found.
        resetStepMaintenance();
        const failing = (async () => {
          throw new Error("no console");
        }) as never;
        await stepMaintenance(
          db,
          new Date(now.getTime() + 60_000),
          limits,
          failing,
        );
        assert.equal(
          (await work(db).findOne({ callId: "slow" }))!.stop?.end,
          undefined,
        );
        resetStepMaintenance();
        await stepMaintenance(
          db,
          new Date(now.getTime() + 66 * 60_000),
          limits,
          failing,
        );
        assert.equal(
          (await work(db).findOne({ callId: "slow" }))!.stop?.end?.outcome,
          "not-found",
        );

        // The cycle's console budget: each request takes 4 s of a 10 s budget.
        // The first row finishes; the second runs out of time and is left,
        // without a not-found, for the next minute.
        await work(db).insertMany([
          row(job._id, "first", {
            status: "failed",
            stop: stop(4),
            nodeStartedAt: started(4),
          }),
          row(job._id, "second", {
            status: "failed",
            stop: stop(3),
            nodeStartedAt: started(3),
          }),
        ]);
        const timed = [
          { id: randomUUID(), call: "first", status: "succeeded", minutes: 4 },
          { id: randomUUID(), call: "second", status: "succeeded", minutes: 3 },
        ];
        let clock = 0;
        const budgeted: string[] = [];
        const slowConsole = (async (path: string) => {
          clock += 4000;
          budgeted.push(path);
          const call = path.includes("/workflow-runs?")
            ? null
            : timed.find((r) => path.endsWith(r.id))!;
          if (!call)
            return {
              data: timed.map((run) => ({
                id: run.id,
                created_at: Math.floor(started(run.minutes).getTime() / 1000),
              })),
              has_more: false,
            };
          return {
            id: call.id,
            status: call.status,
            inputs: { request: JSON.stringify({ callId: call.call }) },
            finished_at: Math.floor(now.getTime() / 1000),
          };
        }) as never;
        const budget = { budgetMs: 10_000, clock: () => clock };
        resetStepMaintenance();
        await stepMaintenance(db, now, limits, slowConsole, budget);
        assert.equal(
          (await work(db).findOne({ callId: "first" }))!.stop?.end?.outcome,
          "succeeded",
        );
        assert.equal(
          (await work(db).findOne({ callId: "second" }))!.stop?.end,
          undefined,
        );
        // List and detail for the first row, then one list for the second.
        assert.equal(budgeted.length, 3);
        resetStepMaintenance();
        await stepMaintenance(db, now, limits, slowConsole, budget);
        assert.equal(
          (await work(db).findOne({ callId: "second" }))!.stop?.end?.outcome,
          "succeeded",
        );
        await work(db).deleteMany({ callId: { $in: ["first", "second"] } });
        await db.collection("runtimeLogs").deleteMany({
          event: "booklet-abandoned-call",
          "step.callId": { $in: ["first", "second"] },
        });

        // A slow oldest row that is still running uses the whole budget every
        // cycle; the next cycle starts after it, so the row behind it is looked up.
        await work(db).insertMany([
          row(job._id, "hog", {
            status: "failed",
            stop: stop(6),
            nodeStartedAt: started(6),
          }),
          row(job._id, "behind", {
            status: "failed",
            stop: stop(5),
            nodeStartedAt: started(5),
          }),
        ]);
        const queue = [
          { id: randomUUID(), call: "hog", status: "running", minutes: 6 },
          { id: randomUUID(), call: "behind", status: "succeeded", minutes: 5 },
        ];
        const hogConsole = (async (path: string) => {
          clock += 11_000;
          if (path.includes("/workflow-runs?"))
            return {
              data: queue.map((run) => ({
                id: run.id,
                created_at: Math.floor(started(run.minutes).getTime() / 1000),
              })),
              has_more: false,
            };
          const call = queue.find((r) => path.endsWith(r.id))!;
          return {
            id: call.id,
            status: call.status,
            inputs: { request: JSON.stringify({ callId: call.call }) },
            ...(call.status === "running"
              ? {}
              : { finished_at: Math.floor(now.getTime() / 1000) }),
          };
        }) as never;
        resetStepMaintenance();
        await stepMaintenance(db, now, limits, hogConsole, budget);
        assert.equal(
          (await work(db).findOne({ callId: "behind" }))!.stop?.end,
          undefined,
        );
        // Not reset: the throttle is passed by a later time, keeping the start row.
        await stepMaintenance(
          db,
          new Date(now.getTime() + 60_000),
          limits,
          hogConsole,
          budget,
        );
        assert.equal(
          (await work(db).findOne({ callId: "behind" }))!.stop?.end?.outcome,
          "succeeded",
        );
        assert.equal(
          (await work(db).findOne({ callId: "hog" }))!.stop?.end,
          undefined,
        );
        await work(db).deleteMany({ callId: { $in: ["hog", "behind"] } });
        await db.collection("runtimeLogs").deleteMany({
          event: "booklet-abandoned-call",
          "step.callId": { $in: ["hog", "behind"] },
        });

        // The report counts each of them.
        await writeStepRecord(db, "booklet-step-retried", {
          callId: "ok",
          newCallId: "ok-retry",
        });
        const second = row(job._id, "twice", {
          status: "failed",
          actionKey: hash("action-ok"),
          retryOrdinal: 1,
          stop: stop(2),
        });
        await work(db).insertOne(second);
        const report = await stoppedStepReport(
          db,
          new Date(now.getTime() - 3_600_000),
          new Date(Date.now() + 3_600_000),
        );
        assert.deepEqual(report.stopped, [
          { service: "image-executor", reason: "step-limit", count: 2 },
          { service: "manuscript", reason: "creator-cancel", count: 1 },
          { service: "manuscript", reason: "step-limit", count: 2 },
        ]);
        assert.equal(report.retried, 1);
        assert.deepEqual(report.abandoned, [
          { outcome: "failed", count: 1, tokens: 0 },
          { outcome: "not-found", count: 2, tokens: 0 },
          { outcome: "succeeded", count: 1, tokens: 1234 },
        ]);
        assert.deepEqual(report.stoppedTwice, [productionId]);
      },
    );
  } finally {
    await client.close();
    await repl.stop();
  }
});
