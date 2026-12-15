import assert from "node:assert/strict";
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
} from "../../src/lib/server/ai/jobs";
import { nodeObservation } from "../../src/lib/server/ai/node-observation";
import { createCreditIndexes } from "../../src/lib/server/store/credits";
import { observeBookletNodeV2 } from "../../src/lib/server/booklets/observations-v2";
import { workV2Schema } from "../../src/lib/server/booklets/documents-v2";

// Staging Run 5 (#64): the Manager names its calls itself ("call-concept-01"), so two
// books of one account can share a call ID. Their evidence must not conflict.

const uid = "owner";
const workflowId = "00000000-0000-4000-8000-000000000003";
const callId = "call-concept-01";
const childRequest = {
  callId,
  contractVersion: 2,
  invocationId: "invoke-concept-01",
  items: [{ itemId: "concept-1", targetId: "book", input: { idea: "A fox" } }],
  operation: "concept",
  service: "story-planner",
};
const childResult = {
  contractVersion: 2,
  invocationId: "invoke-concept-01",
  callId,
  service: "story-planner",
  operation: "concept",
  status: "succeeded",
  items: [
    {
      itemId: "concept-1",
      status: "succeeded",
      proposals: [
        { kind: "concept", subjectId: "book", content: { title: "T" } },
      ],
    },
  ],
};

function request(key: string, productionId: string) {
  return {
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
      orchestrator: { id: "manager", workflowId } as never,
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
  };
}

/** A running booklet job with one dispatched story-planner call under `callId`. */
async function book(db: Db, key: string, productionId: string) {
  await db.collection("bookletProductions").insertOne({
    _id: productionId as never,
    ownerId: uid,
    retryPolicy: { paidLlm: 1, paidImage: 0, nonPaid: 0 },
    creativeConfigSnapshot: {
      executionProfileId: "profile",
      executionProfileRevision: 1,
    },
  });
  const saved = await createAiJob(
    db,
    { uid, authTime: Math.floor(Date.now() / 1000) },
    key,
    request(key, productionId),
  );
  const claimed = (await claimAiJob(db))!;
  const runId = uuidOf(saved._id);
  await persistAiEvent(db, claimed, {
    type: "identity",
    runId,
    taskId: "00000000-0000-4000-8000-000000000002",
  });
  const current = (await aiJobs(db).findOne({ _id: saved._id }))!;
  const job = await patchAiJob(db, current, {
    execution: {
      runId,
      workflowId,
      status: "running",
      outputs: null,
      usage: null,
    } as never,
  });
  const now = new Date();
  await db.collection("bookletWork").insertOne(
    workV2Schema.parse({
      _id: hash(uid + productionId + callId),
      documentVersion: 2,
      ownerId: uid,
      productionId,
      callId,
      runId: job._id,
      actionKey: hash("action-" + productionId),
      requestHash: hash("request-" + productionId),
      requestPayload: childRequest,
      service: "story-planner",
      operation: "concept",
      targetIds: ["book"],
      sources: [],
      category: "paidLlm",
      retryOf: null,
      reviewScope: null,
      correction: null,
      status: "dispatching",
      retryOrdinal: 0,
      correctionRootId: hash("root-" + productionId),
      retryable: false,
      evidenceIds: [],
      createdAt: now,
      updatedAt: now,
      dispatchedAt: now,
    }) as never,
  );
  return { job, runId, productionId };
}

test("two books whose specialist calls share an ID both record their results", async () => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri());
  await client.connect();
  try {
    const db = client.db("evidence_scope");
    await createCreditIndexes(db);
    await createAiIndexes(db);
    for (const [key, productionId] of [
      ["first", "a".repeat(64)],
      ["second", "b".repeat(64)],
    ]) {
      const { job, runId } = await book(db, key, productionId);
      const node = nodeObservation(runId, {
        id:
          "00000000-0000-4000-8000-0000000000" +
          (key === "first" ? "01" : "02"),
        node_id: "child-story-planner",
        node_type: "tool",
        status: "succeeded",
        outputs: { json: [{ result: JSON.stringify(childResult) }] },
        outputs_truncated: false,
      });
      assert.equal(
        await persistAiEvent(
          db,
          job,
          { type: "node-observation", node },
          new Date(),
          (current, observed, session) =>
            observeBookletNodeV2(db, current, observed, session),
        ),
        true,
        key,
      );
      const row = await db
        .collection("bookletWork")
        .findOne({ productionId, callId });
      assert.equal(row?.status, "succeeded", key);
    }
  } finally {
    await client.close();
    await repl.stop();
  }
});
