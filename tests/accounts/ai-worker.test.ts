import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../../src/lib/auth-policy";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient, type Db } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { uuidOf } from "./booklet-test-helpers";
import {
  aiJobs,
  claimAiJob,
  createAiIndexes,
  createAiJob,
  decisionId,
  patchAiJob,
  persistAiEvent,
  type AiJob,
} from "../../src/lib/server/ai/jobs";
import {
  leaseTiming,
  processOneAiJob,
  type AiWorkerDependencies,
} from "../../src/lib/server/ai/worker";
import {
  createJobWake,
  runJobSlots,
} from "../../src/lib/server/ai/worker-loop";
import { nodeObservation } from "../../src/lib/server/ai/node-observation";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import type {
  ProviderEvent,
  ProviderExecution,
  StreamAttempt,
  WorkflowProvider,
} from "../../src/lib/server/ai/types";

// Checkpoint 2a (#64): concurrent job slots, wake-up, immediate observations and
// forms, the trace pass, the reconnect after a running stream, and shutdown.
const start = new Date("2030-01-01T00:00:00Z");
const actor = { uid: "owner", authTime: Math.floor(Date.now() / 1000) };
const runRequest = {
  capability: "example",
  capabilityVersion: "1",
  binding: {
    name: "example",
    revision: "1",
    kind: "workflow" as const,
    mode: "fake" as const,
    fingerprint: "fake-1",
  },
  inputs: { text: "hello" },
  source: null,
  credits: 5,
  run: {
    logicalId: "logical-1",
    attempt: 1,
    predecessorId: null,
    orchestrator: {} as NonNullable<AiJob["run"]>["orchestrator"],
    configurationRevision: 1,
    settingsRevision: 1,
    failureCharging: "success-only" as const,
    concurrentPerAccount: 5,
    reconciliationHours: 24,
    retryBaseSeconds: 2,
    retryMaxSeconds: 300,
    pollSeconds: 5,
    imageBytes: 1024,
    imagePixels: 1024,
  },
};
const workflowId = "00000000-0000-4000-8000-000000000003";
const taskId = "00000000-0000-4000-8000-000000000002";
const execution = (runId: string, status: ProviderExecution["status"]) => ({
  runId,
  workflowId,
  status,
  outputs: status === "succeeded" ? { text: "done" } : null,
  usage: {
    scope: "execution" as const,
    id: runId,
    inputTokens: null,
    outputTokens: null,
    totalTokens: 10,
    cost: null,
    elapsedMs: 500,
  },
});
const stage = (id: string, status: "running" | "succeeded") =>
  ({
    type: "stage",
    id,
    nodeId: id,
    title: id,
    status,
    elapsedMs: null,
  }) as const;
const observation = (runId: string, id: string) =>
  ({
    type: "node-observation",
    node: nodeObservation(runId, {
      id,
      node_id: id,
      node_type: "tool",
      status: "succeeded",
      outputs: {},
    }),
  }) as const;

test("AI worker: concurrency, wake-up, observations and shutdown", async (t) => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri());
  await client.connect();
  let sequence = 0;
  async function fixture(accounts = [actor.uid]) {
    const db = client.db(`worker_${++sequence}`);
    await createCreditIndexes(db);
    await createAiIndexes(db);
    for (const uid of accounts)
      await grantCredits(
        db,
        uid,
        `fixture-${uid}`,
        { amount: 100, source: "purchase", reference: `fixture-${uid}` },
        { now: start },
      );
    return db;
  }
  /** A job that already runs on the provider, released for the next claim. */
  async function runningJob(db: Db, key: string) {
    const saved = await createAiJob(db, actor, key, runRequest, start);
    const claimed = (await claimAiJob(db, start))!;
    const runId = uuidOf(saved._id);
    await persistAiEvent(
      db,
      claimed,
      { type: "identity", runId, taskId },
      start,
    );
    const current = (await aiJobs(db).findOne({ _id: saved._id }))!;
    await patchAiJob(
      db,
      current,
      {
        execution: execution(runId, "running"),
        lease: null,
        leaseUntil: new Date(0),
        nextAttemptAt: start,
      },
      start,
    );
    return { id: saved._id, runId };
  }
  const base = {
    authorize: async () => true,
    validateOutput: () => true,
    now: () => start,
  };
  try {
    await t.test(
      "stages, questions, forms and the trace pass are written in order without repeats",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(
          db,
          actor,
          "observe",
          runRequest,
          start,
        );
        const runId = uuidOf(saved._id);
        const observedNodes: string[] = [];
        const forms: [string, unknown][] = [];
        const provider: WorkflowProvider = {
          async start(_input, observe) {
            await observe({ type: "identity", runId, taskId });
            await observe({
              type: "execution",
              execution: execution(runId, "running"),
            });
            await observe(stage("draft", "running"));
            await observe(stage("draft", "succeeded"));
            await observe(observation(runId, "recorded"));
            await observe(observation(runId, "truncated"));
            await observe({
              type: "decision",
              nodeId: "question",
              title: "Question",
              token: "form-token",
            });
            await observe(stage("store", "running"));
            return { kind: "ok", value: execution(runId, "succeeded") };
          },
          retrieve: async () => {
            throw new Error("Unexpected retrieve");
          },
          stop: async () => ({ kind: "ok", value: undefined }),
          form: async (token) => ({ token }),
        };
        await processOneAiJob(db, {
          ...base,
          provider: () => provider,
          observeNode: async (_job, node) => {
            observedNodes.push(node.id);
            return node.id === "recorded";
          },
          storeForm: async (_job, id, form) => {
            forms.push([id, form]);
          },
          trace: async () =>
            [
              observation(runId, "recorded"),
              observation(runId, "truncated"),
              stage("store", "succeeded"),
            ] as ProviderEvent[],
          terminalOutput: async () => "succeeded",
        });
        // The trace observes again only the node whose outcome was not recorded.
        assert.deepEqual(observedNodes, ["recorded", "truncated", "truncated"]);
        // The form is stored when its question arrives.
        assert.deepEqual(forms, [
          [
            decisionId(saved._id, "question", "form-token"),
            { token: "form-token" },
          ],
        ]);
        const events = await db
          .collection("runEvents")
          .find({ jobId: saved._id })
          .sort({ timestamp: 1 })
          .toArray();
        // A frozen clock still gives every event its own, later time, so the
        // question stays after the stages written before it.
        for (let i = 1; i < events.length; i++)
          assert.ok(events[i].timestamp > events[i - 1].timestamp);
        assert.deepEqual(
          events.map(
            (e) =>
              `${e.event.type}:${e.event.id ?? e.event.nodeId}:${e.event.status ?? ""}`,
          ),
          [
            "stage:draft:running",
            "stage:draft:succeeded",
            "decision:question:",
            "stage:store:running",
            "stage:store:succeeded",
          ],
        );
        assert.equal(
          (await aiJobs(db).findOne({ _id: saved._id }))?.status,
          "succeeded",
        );
      },
    );

    await t.test(
      "a node the domain does not observe is never passed on, in the stream or the trace pass",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(db, actor, "skip", runRequest, start);
        const runId = uuidOf(saved._id);
        const observedNodes: string[] = [];
        const provider: WorkflowProvider = {
          async start(_input, observe) {
            await observe({ type: "identity", runId, taskId });
            await observe(observation(runId, "kept"));
            await observe(observation(runId, "skipped"));
            return { kind: "ok", value: execution(runId, "succeeded") };
          },
          retrieve: async () => {
            throw new Error("Unexpected retrieve");
          },
          stop: async () => ({ kind: "ok", value: undefined }),
        };
        await processOneAiJob(db, {
          ...base,
          provider: () => provider,
          observesNode: (_job, node) => node.id !== "skipped",
          observeNode: async (_job, node) => {
            observedNodes.push(node.id);
            return true;
          },
          trace: async () =>
            [
              observation(runId, "kept"),
              observation(runId, "skipped"),
            ] as ProviderEvent[],
          terminalOutput: async () => "succeeded",
        });
        assert.deepEqual(observedNodes, ["kept"]);
        assert.equal(
          (await aiJobs(db).findOne({ _id: saved._id }))?.status,
          "succeeded",
        );
      },
    );

    await t.test(
      "a waiting Run polled without a stream still submits a held reply and checks its steps",
      async () => {
        for (const item of [
          { name: "waiting", streams: 0, stops: 0 },
          { name: "held", streams: 1, stops: 0 },
          { name: "limit", streams: 0, stops: 1 },
          { name: "formless", streams: 1, stops: 0 },
        ]) {
          const db = await fixture();
          const { id, runId } = await runningJob(db, item.name);
          await aiJobs(db).updateOne(
            { _id: id },
            { $set: { status: "paused" } },
          );
          const decisions = db.collection<{
            _id: string;
            uid: string;
            logicalId: string;
            jobId: string;
            status: string;
            form?: object;
            updatedAt?: Date;
          }>("runDecisions");
          await decisions.insertOne({
            _id: "question",
            uid: actor.uid,
            logicalId: runRequest.run.logicalId,
            jobId: id,
            status: "pending",
            ...(item.name === "formless" ? {} : { form: {} }),
          });
          const paused = {
            kind: "ok" as const,
            value: execution(runId, "paused"),
          };
          const offered: string[] = [];
          let streams = 0,
            stops = 0,
            reads = 0,
            checks = 0;
          await processOneAiJob(db, {
            ...base,
            provider: () => ({
              start: async () => {
                throw new Error("Unexpected start");
              },
              retrieve: async () => {
                reads++;
                return paused;
              },
              form: async () => ({}),
              stop: async () => {
                stops++;
                return { kind: "ok", value: undefined };
              },
              stream: async () => {
                streams++;
                return paused;
              },
            }),
            storeForm: async () => undefined,
            formStored: async (_job, decision) => {
              offered.push(decision);
              if (item.name === "held")
                await decisions.updateOne(
                  { _id: "question" },
                  { $set: { status: "submitted", updatedAt: start } },
                );
            },
            checkSteps: async () => {
              checks++;
              return item.name === "limit";
            },
          });
          assert.equal(streams, item.streams, item.name);
          assert.equal(stops, item.stops, item.name);
          assert.ok(checks >= 1, item.name);
          // A stopped Run is read again at once.
          assert.equal(reads, 1 + item.stops, item.name);
          assert.deepEqual(
            offered,
            item.name === "formless" ? [] : ["question"],
            item.name,
          );
        }
      },
    );

    await t.test(
      "the first stage is written at once; the next ones wait to be batched (#64 item 5)",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(db, actor, "first", runRequest, start);
        const runId = uuidOf(saved._id);
        const seen: number[] = [];
        const provider: WorkflowProvider = {
          async start(_input, observe) {
            await observe({ type: "identity", runId, taskId });
            await observe(stage("draft", "running"));
            // A second stage arrives while the first is being written.
            await observe(stage("draft", "succeeded"));
            // Well inside the 250 ms batch window.
            for (let i = 0; i < 40 && !seen.length; i++) {
              const count = await db
                .collection("runEvents")
                .countDocuments({ jobId: saved._id, "event.type": "stage" });
              if (count) seen.push(count);
              else await delay(5);
            }
            return { kind: "ok", value: execution(runId, "succeeded") };
          },
          retrieve: async () => {
            throw new Error("Unexpected retrieve");
          },
          stop: async () => ({ kind: "ok", value: undefined }),
        };
        const started = performance.now();
        await processOneAiJob(db, {
          ...base,
          provider: () => provider,
          terminalOutput: async () => "succeeded",
        });
        assert.ok(performance.now() - started < 5000);
        // The first stage was alone when it appeared, so it was not held in a batch.
        assert.deepEqual(seen, [1]);
        assert.equal(
          await db
            .collection("runEvents")
            .countDocuments({ jobId: saved._id, "event.type": "stage" }),
          2,
        );
      },
    );

    await t.test(
      "a failing change stream is logged once with no error message, and the poll still wakes",
      async () => {
        const logged: Record<string, unknown>[] = [];
        const broken = {
          collection: () => ({
            watch: () => {
              throw Object.assign(new Error("mongodb://user:secret@host"), {
                name: "MongoServerError",
                codeName: "CommandNotSupported",
              });
            },
          }),
        } as unknown as Db;
        const stop = new AbortController();
        const wake = createJobWake(broken, stop.signal, 20, (record) =>
          logged.push(record),
        );
        try {
          const started = performance.now();
          await wake.wait();
          assert.ok(performance.now() - started >= 15);
          // Several retries pass; the log stays at one record.
          await delay(150);
        } finally {
          stop.abort();
          await wake.close();
        }
        assert.equal(logged.length, 1);
        assert.deepEqual(
          { ...logged[0], failures: undefined },
          {
            event: "job-wake-stream-failed",
            severity: "warn",
            error: "MongoServerError",
            codeName: "CommandNotSupported",
            failures: undefined,
            fallback: "poll-20ms",
          },
        );
        assert.ok(!JSON.stringify(logged).includes("secret"));
      },
    );

    /** A provider whose one stream reports `end` after a stage and an observation. */
    const ending = (
      runId: string,
      end: StreamAttempt["end"],
      { reconnect = false, sawRunning = false } = {},
    ): WorkflowProvider => ({
      async start(_input, observe, _signal, report) {
        await observe({ type: "identity", runId, taskId });
        await observe(stage("store", "running"));
        await observe(stage("store", "succeeded"));
        await observe(observation(runId, "child"));
        report?.({
          reconnect,
          sawRunning,
          end,
          durationMs: 1,
          events: 4,
          firstEventMs: 0,
          maxNodeLagMs: null,
          lastNodeLagMs: null,
        });
        return { kind: "ok", value: execution(runId, "succeeded") };
      },
      retrieve: async () => {
        throw new Error("Unexpected retrieve");
      },
      stop: async () => ({ kind: "ok", value: undefined }),
    });

    await t.test(
      "a stream that reached the run's end settles first; the trace then adds only missing stage rows",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(db, actor, "settle", runRequest, start);
        const runId = uuidOf(saved._id);
        const order: string[] = [];
        const observedNodes: string[] = [];
        await processOneAiJob(db, {
          ...base,
          provider: () => ending(runId, "finished"),
          observeNode: async (_job, node) => {
            observedNodes.push(node.id);
            return true;
          },
          changed: async () => {
            order.push("changed");
          },
          trace: async (job) => {
            const current = await aiJobs(db).findOne({ _id: job._id });
            order.push(`trace:${current?.status}`);
            return [
              stage("store", "succeeded"),
              stage("loop", "running"),
              stage("loop", "succeeded"),
              observation(runId, "late"),
            ] as ProviderEvent[];
          },
          terminalOutput: async () => "succeeded",
        });
        // Settled before the trace was read; the page heard of it first.
        assert.ok(order.indexOf("changed") < order.indexOf("trace:succeeded"));
        assert.ok(order.includes("trace:succeeded"));
        // Node outcomes after settlement are left alone.
        assert.deepEqual(observedNodes, ["child"]);
        const events = await db
          .collection("runEvents")
          .find({ jobId: saved._id, "event.type": "stage" })
          .sort({ timestamp: 1 })
          .toArray();
        assert.deepEqual(
          events.map((e) => `${e.event.id}:${e.event.status}`),
          [
            "store:running",
            "store:succeeded",
            "loop:running",
            "loop:succeeded",
          ],
        );
        assert.equal(
          (await aiJobs(db).findOne({ _id: saved._id }))?.status,
          "succeeded",
        );
      },
    );

    await t.test(
      "a settlement that fails keeps a bounded reason for diagnostics",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(db, actor, "why", runRequest, start);
        const runId = uuidOf(saved._id);
        await processOneAiJob(db, {
          ...base,
          provider: () => ending(runId, "finished"),
          observeNode: async () => true,
          terminalOutput: async () => {
            throw new AppError("BOOKLET_CONFLICT", "a book's private text");
          },
        });
        const job = (await aiJobs(db).findOne({ _id: saved._id }))!;
        assert.equal(job.failure, "settlement-failed");
        assert.match(job.failureDetail!.reason, /^Error BOOKLET_CONFLICT/);
        assert.ok(!job.failureDetail!.reason.includes("private"));
      },
    );

    await t.test(
      "a later successful attempt clears the earlier attempt's failure",
      async () => {
        // Staging Run 5 (2026-12-15) settled but kept its old failure (#64 F5).
        const db = await fixture();
        const saved = await createAiJob(db, actor, "heal", runRequest, start);
        const runId = uuidOf(saved._id);
        let fail = true;
        const deps = {
          ...base,
          provider: () => ending(runId, "finished"),
          observeNode: async () => true,
          terminalOutput: async () => {
            if (fail) throw new AppError("BOOKLET_CONFLICT", "not yet");
            return "succeeded" as const;
          },
        };
        await processOneAiJob(db, deps);
        const deferred = (await aiJobs(db).findOne({ _id: saved._id }))!;
        assert.equal(deferred.failure, "settlement-failed");
        assert.ok(deferred.failureDetail);
        await aiJobs(db).updateOne(
          { _id: saved._id },
          { $set: { nextAttemptAt: new Date(0) } },
        );
        fail = false;
        await processOneAiJob(db, deps);
        const job = (await aiJobs(db).findOne({ _id: saved._id }))!;
        assert.equal(job.status, "succeeded");
        assert.equal("failure" in job, false);
        assert.equal("failureDetail" in job, false);
      },
    );

    await t.test(
      "a trace that fails after an early settlement leaves the Run as settled",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(
          db,
          actor,
          "trace-x",
          runRequest,
          start,
        );
        const runId = uuidOf(saved._id);
        assert.equal(
          await processOneAiJob(db, {
            ...base,
            provider: () => ending(runId, "finished"),
            observeNode: async () => true,
            trace: async () => {
              throw new Error("Trace unavailable");
            },
            terminalOutput: async () => "succeeded",
          }),
          true,
        );
        assert.equal(
          (await aiJobs(db).findOne({ _id: saved._id }))?.status,
          "succeeded",
        );
      },
    );

    for (const [label, sawRunning, early] of [
      [
        "a reconnect that joined the run while it ran settles first",
        true,
        true,
      ],
      [
        "a reconnect that saw only the ended run traces before it settles",
        false,
        false,
      ],
    ] as const)
      await t.test(label, async () => {
        const db = await fixture();
        const saved = await createAiJob(
          db,
          actor,
          `re-${sawRunning}`,
          runRequest,
          start,
        );
        const runId = uuidOf(saved._id);
        let traced: string | undefined;
        await processOneAiJob(db, {
          ...base,
          provider: () =>
            ending(runId, "finished", { reconnect: true, sawRunning }),
          observeNode: async () => true,
          trace: async (job) => {
            traced = (await aiJobs(db).findOne({ _id: job._id }))?.status;
            return [];
          },
          terminalOutput: async () => "succeeded",
        });
        assert.equal(traced === "succeeded", early);
      });

    await t.test(
      "a stream that ended any other way still traces before it settles",
      async () => {
        const db = await fixture();
        const saved = await createAiJob(
          db,
          actor,
          "trace-1st",
          runRequest,
          start,
        );
        const runId = uuidOf(saved._id);
        const observedNodes: string[] = [];
        let traced: string | undefined;
        await processOneAiJob(db, {
          ...base,
          provider: () => ending(runId, "run-ended"),
          observeNode: async (_job, node) => {
            observedNodes.push(node.id);
            return true;
          },
          trace: async (job) => {
            traced = (await aiJobs(db).findOne({ _id: job._id }))?.status;
            return [observation(runId, "late")] as ProviderEvent[];
          },
          terminalOutput: async () => "succeeded",
        });
        assert.notEqual(traced, "succeeded");
        assert.deepEqual(observedNodes, ["child", "late"]);
        assert.equal(
          (await aiJobs(db).findOne({ _id: saved._id }))?.status,
          "succeeded",
        );
      },
    );

    await t.test(
      "a followed run's replay of what an earlier attempt recorded costs no writes, and each attempt is logged",
      async () => {
        const db = await fixture();
        const { id, runId } = await runningJob(db, "replay");
        // A Run of 350 nodes: a 700-stage snapshot plus one usage record per node.
        const nodes = Array.from({ length: 350 }, (_, i) => `node-${i}`);
        const events = (extra: string[]) =>
          [...nodes, ...extra].flatMap((node, i): ProviderEvent[] => [
            stage(node, "running"),
            stage(node, "succeeded"),
            {
              type: "usage",
              usage: {
                scope: "node",
                id: node,
                inputTokens: null,
                outputTokens: null,
                totalTokens: i,
                cost: null,
                elapsedMs: 100,
              },
            },
          ]);
        const attempt = (
          status: ProviderExecution["status"],
          extra: string[],
        ) =>
          ({
            start: async () => {
              throw new Error("Never POST again");
            },
            retrieve: async () => ({
              kind: "ok",
              value: execution(runId, "running"),
            }),
            async stream(_runId, _user, observe, _signal, options) {
              for (const event of events(extra)) await observe(event);
              options?.report?.({
                reconnect: true,
                sawRunning: true,
                end: status === "running" ? "closed" : "finished",
                durationMs: 1,
                events: 1,
                firstEventMs: 0,
                maxNodeLagMs: null,
                lastNodeLagMs: null,
              } satisfies StreamAttempt);
              return { kind: "ok", value: execution(runId, status) };
            },
            stop: async () => ({ kind: "ok", value: undefined }),
          }) satisfies WorkflowProvider;
        await processOneAiJob(db, {
          ...base,
          provider: () => attempt("running", []),
        });
        const later = new Date(start.getTime() + 60_000);
        const began = performance.now();
        await processOneAiJob(db, {
          ...base,
          now: () => later,
          provider: () => attempt("succeeded", ["late-1", "late-2"]),
        });
        // Acceptance (checkpoint 9 item 1): the end is recorded within 2 s of the
        // finish, after a 700-stage snapshot replay.
        const elapsed = performance.now() - began;
        assert.ok(elapsed < 2000, `settled after ${elapsed.toFixed(0)} ms`);
        assert.equal(
          (await aiJobs(db).findOne({ _id: id }))?.status,
          "succeeded",
        );
        assert.equal(
          await db.collection("runEvents").countDocuments({ jobId: id }),
          704,
        );
        assert.equal(
          await db
            .collection("aiUsage")
            .countDocuments({ jobId: id, scope: "node" }),
          352,
        );
        const records = await db
          .collection("runtimeLogs")
          .find({ event: "ai-stream-attempt" })
          .sort({ timestamp: 1 })
          .toArray();
        assert.equal(records.length, 2);
        assert.equal(records[0].stream.skipped, 0);
        // Every replayed stage and usage was skipped; the two new nodes were written.
        assert.equal(records[1].stream.skipped, 1050);
        assert.equal(records[1].stream.jobId, id);
        assert.equal(records[1].stream.runId, runId);
        assert.equal(records[1].stream.end, "finished");
        assert.ok(records[1].stream.observeMs >= 0);
      },
    );

    await t.test(
      "a held stream renews the job's lease, and ends at once when the lease is lost",
      async () => {
        const timing = { ...leaseTiming };
        leaseTiming.renewMs = 20;
        leaseTiming.checkMs = 10;
        try {
          const db = await fixture();
          const { id, runId } = await runningJob(db, "lease");
          const t0 = performance.now();
          const clock = () =>
            new Date(start.getTime() + (performance.now() - t0));
          let renewed = false;
          let aborted = false;
          const provider: WorkflowProvider = {
            start: async () => {
              throw new Error("Never POST again");
            },
            retrieve: async () => ({
              kind: "ok",
              value: execution(runId, "running"),
            }),
            async stream(_runId, _user, _observe, signal) {
              const first = (await aiJobs(db).findOne({ _id: id }))!.leaseUntil;
              await delay(120);
              renewed =
                (await aiJobs(db).findOne({ _id: id }))!.leaseUntil > first;
              // Another worker takes the job: the next renewal fails.
              await aiJobs(db).updateOne(
                { _id: id },
                { $set: { lease: "someone-else" } },
              );
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 5000);
                const end = () => {
                  aborted = true;
                  clearTimeout(timer);
                  resolve();
                };
                // The watch can act before this listener is added.
                if (signal?.aborted) end();
                else signal?.addEventListener("abort", end);
              });
              return { kind: "unknown", failure: "transport" };
            },
            stop: async () => ({ kind: "ok", value: undefined }),
          };
          // The lost lease leaves the job to its new owner: this worker's write fails.
          await assert.rejects(
            processOneAiJob(db, {
              ...base,
              now: clock,
              provider: () => provider,
            }),
          );
          assert.ok(renewed);
          assert.ok(aborted);
          assert.ok(performance.now() - t0 < 3000);
        } finally {
          Object.assign(leaseTiming, timing);
        }
      },
    );

    await t.test(
      "a cancellation while a stream is held ends the stream, and the next attempt stops the run",
      async () => {
        const timing = { ...leaseTiming };
        leaseTiming.checkMs = 10;
        try {
          const db = await fixture();
          const { id, runId } = await runningJob(db, "cancel");
          const t0 = performance.now();
          const clock = () =>
            new Date(start.getTime() + (performance.now() - t0));
          let aborted = false;
          const stops: string[] = [];
          const provider: WorkflowProvider = {
            start: async () => {
              throw new Error("Never POST again");
            },
            retrieve: async () => ({
              kind: "ok",
              value: execution(runId, stops.length ? "stopped" : "running"),
            }),
            async stream(_runId, _user, _observe, signal) {
              await delay(50);
              // The creator presses Cancel, as the Run service records it.
              await aiJobs(db).updateOne(
                { _id: id },
                { $set: { cancelRequested: true, nextAttemptAt: clock() } },
              );
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 5000);
                const end = () => {
                  aborted = true;
                  clearTimeout(timer);
                  resolve();
                };
                // The watch can act before this listener is added.
                if (signal?.aborted) end();
                else signal?.addEventListener("abort", end);
              });
              return { kind: "unknown", failure: "transport" };
            },
            stop: async (task) => {
              stops.push(task);
              return { kind: "ok", value: undefined };
            },
          };
          await processOneAiJob(db, {
            ...base,
            now: clock,
            provider: () => provider,
          });
          assert.ok(aborted);
          assert.ok(performance.now() - t0 < 3000);
          const deferred = (await aiJobs(db).findOne({ _id: id }))!;
          // Released for the next attempt at once.
          assert.ok(deferred.nextAttemptAt <= clock());
          await processOneAiJob(db, {
            ...base,
            now: clock,
            provider: () => provider,
          });
          assert.deepEqual(stops, [taskId]);
          assert.equal(
            (await aiJobs(db).findOne({ _id: id }))?.status,
            "cancelled",
          );
        } finally {
          Object.assign(leaseTiming, timing);
        }
      },
    );

    await t.test(
      "a cancellation before a new run's identity waits for it, so the run can be stopped",
      async () => {
        const timing = { ...leaseTiming };
        leaseTiming.checkMs = 10;
        try {
          const db = await fixture();
          const saved = await createAiJob(
            db,
            actor,
            "early",
            runRequest,
            start,
          );
          const runId = uuidOf(saved._id);
          let abortedBeforeIdentity = false;
          const provider: WorkflowProvider = {
            async start(_input, observe, signal) {
              await aiJobs(db).updateOne(
                { _id: saved._id },
                { $set: { cancelRequested: true } },
              );
              // Several watch checks pass before Dify names the run.
              await delay(80);
              abortedBeforeIdentity = !!signal?.aborted;
              await observe({ type: "identity", runId, taskId });
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 5000);
                const end = () => {
                  clearTimeout(timer);
                  resolve();
                };
                if (signal?.aborted) end();
                else signal?.addEventListener("abort", end);
              });
              return { kind: "unknown", failure: "transport" };
            },
            retrieve: async () => ({
              kind: "ok",
              value: execution(runId, "running"),
            }),
            stop: async () => ({ kind: "ok", value: undefined }),
          };
          await processOneAiJob(db, { ...base, provider: () => provider });
          assert.equal(abortedBeforeIdentity, false);
          const job = (await aiJobs(db).findOne({ _id: saved._id }))!;
          assert.equal(job.runId, runId);
          assert.equal(job.taskId, taskId);
          assert.notEqual(job.status, "needs-review");
        } finally {
          Object.assign(leaseTiming, timing);
        }
      },
    );

    await t.test(
      "a stream that ends while the run runs is followed again at once, skipping answered forms",
      async () => {
        const db = await fixture();
        const { id, runId } = await runningJob(db, "follow");
        await db
          .collection<{ _id: string } & Record<string, unknown>>("runDecisions")
          .insertOne({
            _id: "answered",
            jobId: id,
            token: "answered-token",
            status: "submitted",
          });
        const seen: boolean[] = [];
        const provider: WorkflowProvider = {
          start: async () => {
            throw new Error("Never POST again");
          },
          retrieve: async () => ({
            kind: "ok",
            value: execution(runId, "running"),
          }),
          async stream(_runId, _user, _observe, _signal, options) {
            seen.push(await options!.answered!("answered-token"));
            seen.push(await options!.answered!("new-token"));
            return { kind: "ok", value: execution(runId, "running") };
          },
          stop: async () => ({ kind: "ok", value: undefined }),
        };
        await processOneAiJob(db, { ...base, provider: () => provider });
        assert.deepEqual(seen, [true, false]);
        const job = (await aiJobs(db).findOne({ _id: id }))!;
        assert.equal(job.status, "running");
        assert.equal(job.lease, null);
        // Not after pollSeconds (5 s). This stream ended at once, so it waits 2 s; one
        // that followed the run longer reconnects within a second of its claim.
        assert.equal(job.nextAttemptAt.getTime(), start.getTime() + 2000);
      },
    );

    await t.test(
      "a stopped run's job releases its lease at once when the worker shuts down",
      async () => {
        const db = await fixture();
        const { id, runId } = await runningJob(db, "shutdown");
        const stop = new AbortController();
        const provider: WorkflowProvider = {
          start: async () => {
            throw new Error("Never POST again");
          },
          retrieve: async () => ({
            kind: "ok",
            value: execution(runId, "running"),
          }),
          stream: (_runId, _user, _observe, signal) =>
            new Promise((resolve) => {
              signal!.addEventListener("abort", () =>
                resolve({ kind: "unknown", failure: "timeout" }),
              );
              setTimeout(() => stop.abort(), 20);
            }),
          stop: async () => ({ kind: "ok", value: undefined }),
        };
        await processOneAiJob(db, {
          ...base,
          provider: () => provider,
          signal: stop.signal,
        });
        const job = (await aiJobs(db).findOne({ _id: id }))!;
        assert.equal(job.lease, null);
        assert.equal(job.leaseUntil.getTime(), 0);
        assert.equal(job.nextAttemptAt.getTime(), start.getTime());
        assert.notEqual(job.status, "needs-review");
        // The next worker claims it at once, and recovery reads; it never posts.
        assert.equal((await claimAiJob(db, start))?._id, id);
      },
    );

    await t.test("a new job wakes an idle slot before the poll", async () => {
      const db = await fixture();
      const stop = new AbortController();
      const wake = createJobWake(db, stop.signal, 10_000);
      try {
        // Lets the change stream open before the job is created.
        await delay(500);
        const started = performance.now();
        const waiting = wake.wait();
        await createAiJob(db, actor, "wake", runRequest, start);
        await waiting;
        assert.ok(performance.now() - started < 5000);
      } finally {
        stop.abort();
        await wake.close();
      }
    });

    await t.test(
      "a wake while a slot looked for work is not missed",
      async () => {
        const db = await fixture();
        const stop = new AbortController();
        const wake = createJobWake(db, stop.signal, 10_000);
        try {
          await delay(500);
          const since = wake.generation();
          await createAiJob(db, actor, "missed-wake", runRequest, start);
          // The change arrives before the slot waits; the wait returns at once.
          for (let i = 0; i < 50 && wake.generation() === since; i++)
            await delay(50);
          const started = performance.now();
          await wake.wait(since);
          assert.ok(performance.now() - started < 100);
        } finally {
          stop.abort();
          await wake.close();
        }
      },
    );

    await t.test(
      "a job deferred a little ahead wakes an idle slot when it comes due",
      async () => {
        const db = await fixture();
        const stop = new AbortController();
        const wake = createJobWake(db, stop.signal, 10_000);
        try {
          const job = await createAiJob(
            db,
            actor,
            "due-wake",
            runRequest,
            start,
          );
          await delay(500);
          // As finish() defers a retry: due 1.5 s from now.
          const due = Date.now() + 1500;
          await aiJobs(db).updateOne(
            { _id: job._id },
            { $set: { nextAttemptAt: new Date(due) } },
          );
          // The change itself wakes the slot once; the next wake is the due time.
          const since = wake.generation();
          for (let i = 0; i < 50 && wake.generation() === since; i++)
            await delay(20);
          await wake.wait();
          const late = Date.now() - due;
          assert.ok(
            late >= -50 && late < 1000,
            "woke " + late + " ms after the due time",
          );
        } finally {
          stop.abort();
          await wake.close();
        }
      },
    );

    await t.test("without a wake the poll still ends the wait", async () => {
      const db = await fixture();
      const stop = new AbortController();
      const wake = createJobWake(db, stop.signal, 100);
      try {
        const started = performance.now();
        await wake.wait();
        assert.ok(performance.now() - started >= 90);
      } finally {
        stop.abort();
        await wake.close();
      }
    });

    await t.test(
      "the same jobs end with identical records at concurrency 1 and 3",
      async () => {
        const accounts = ["owner", "second", "third"];
        async function drain(concurrency: number) {
          const db = await fixture(accounts);
          for (const uid of accounts)
            for (const key of ["a", "b"])
              await createAiJob(
                db,
                { uid, authTime: actor.authTime },
                `equivalence-${key}`,
                {
                  ...runRequest,
                  run: { ...runRequest.run, logicalId: `${uid}-${key}` },
                },
                start,
              );
          let active = 0;
          let most = 0;
          // A clock that moves on every read, as a real one does.
          let tick = 0;
          const deps: AiWorkerDependencies = {
            ...base,
            now: () => new Date(start.getTime() + tick++),
            provider: (job) => ({
              async start(_input, observe) {
                const runId = uuidOf(job._id);
                const logical = job.run!.logicalId;
                active++;
                most = Math.max(most, active);
                try {
                  await observe({
                    type: "identity",
                    runId,
                    taskId: uuidOf(`${job._id}:task`),
                  });
                  await observe(stage("draft", "running"));
                  await observe(stage("draft", "succeeded"));
                  // One job asks a question, one fails.
                  if (logical === "second-b")
                    await observe({
                      type: "decision",
                      nodeId: "question",
                      title: "Question",
                      token: "token",
                    });
                  await delay(40);
                  await observe(stage("store", "running"));
                  await observe(stage("store", "succeeded"));
                  return {
                    kind: "ok",
                    value: execution(
                      runId,
                      logical === "third-b" ? "failed" : "succeeded",
                    ),
                  };
                } finally {
                  active--;
                }
              },
              retrieve: async () => {
                throw new Error("Unexpected retrieve");
              },
              stop: async () => ({ kind: "ok", value: undefined }),
            }),
          };
          let done = false;
          await runJobSlots({
            slots: 3,
            active: () => concurrency,
            work: () => processOneAiJob(db, deps),
            wait: async () => {
              done =
                (await aiJobs(db).countDocuments({
                  status: { $nin: ["succeeded", "failed", "cancelled"] },
                })) === 0;
              if (!done) await delay(10);
            },
            stopping: () => done,
          });
          return { db, most };
        }
        const uuid =
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
        // Times differ between the two drains; the order of each job's events must not.
        const normalize = (value: unknown) =>
          JSON.stringify(value, (key, field) =>
            key === "timestamp" || key.endsWith("At") ? undefined : field,
          ).replace(uuid, "<uuid>");
        async function history(db: Db) {
          const events = await db
            .collection("runEvents")
            .find()
            .sort({ timestamp: 1, _id: 1 })
            .toArray();
          const byRun: Record<string, string[]> = {};
          const last: Record<string, number> = {};
          for (const e of events) {
            // Every Run's events have strictly increasing times.
            const at = (e.timestamp as Date).getTime();
            assert.ok(at > (last[e.logicalId] ?? -Infinity), e.logicalId);
            last[e.logicalId] = at;
            (byRun[e.logicalId] ??= []).push(
              `${e.event.type}:${e.event.id ?? e.event.nodeId}:${e.event.status ?? ""}`,
            );
          }
          return byRun;
        }
        async function records(db: Db) {
          const read = async (name: string, drop: string[] = []) =>
            (await db.collection(name).find().toArray())
              .map((doc) => {
                for (const key of ["lease", ...drop]) delete doc[key];
                return normalize(doc);
              })
              .sort();
          return {
            jobs: await read("aiJobs"),
            usage: await read("aiUsage"),
            events: await read("runEvents"),
            reservations: await read("creditReservations"),
            wallets: await read("creditWallets"),
            // Running balances and sequences follow the order an account's jobs
            // settle in; the entries themselves must match.
            ledger: await read("creditLedger", [
              "sequence",
              "balanceAfter",
              "reservedAfter",
              "debtAfter",
            ]),
          };
        }
        const one = await drain(1);
        const three = await drain(3);
        assert.equal(one.most, 1);
        assert.equal(three.most, 3);
        assert.deepEqual(await records(three.db), await records(one.db));
        const order = await history(one.db);
        assert.deepEqual(await history(three.db), order);
        // Every Run keeps the order its events arrived in.
        for (const uid of accounts)
          for (const key of ["a", "b"]) {
            const logical = `${uid}-${key}`;
            assert.deepEqual(
              order[logical],
              [
                "stage:draft:running",
                "stage:draft:succeeded",
                ...(logical === "second-b" ? ["decision:question:"] : []),
                "stage:store:running",
                "stage:store:succeeded",
              ],
              logical,
            );
          }
        assert.equal(
          await three.db
            .collection("aiJobs")
            .countDocuments({ status: "succeeded" }),
          5,
        );
        assert.equal(
          await three.db
            .collection("aiJobs")
            .countDocuments({ status: "failed" }),
          1,
        );
      },
    );
  } finally {
    await client.close();
    await repl.stop();
  }
});
