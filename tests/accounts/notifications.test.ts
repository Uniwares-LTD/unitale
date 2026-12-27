import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  enqueueNotification,
  processOneNotification,
  notificationPage,
  notificationText,
  saveNotificationPreferences,
  markNotificationsRead,
  notificationDestination,
  pruneNotifications,
} from "../../src/lib/server/notifications";
import { grantCredits } from "../../src/lib/server/store/credits";
import { readSettings } from "../../src/lib/server/settings";
import {
  aiJobs,
  claimAiJob,
  createAiJob,
  decisionNotificationEvents,
  fingerprint,
  persistAiEvent,
} from "../../src/lib/server/ai/jobs";
import {
  submitAuthorizedDecision,
  type Decision,
} from "../../src/lib/server/runs/service";
test("notification intents roll back, deduplicate, recover leases and preserve owned preferences and retention", async () => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri()),
    db = client.db("notifications");
  const session = client.startSession();
  try {
    await assert.rejects(
      grantCredits(
        db,
        "owner",
        "purchase-rollback",
        { amount: 10, source: "purchase", reference: "rollback" },
        {
          persist: async () => {
            throw new Error("rollback");
          },
        },
      ),
    );
    assert.equal(await db.collection("notificationOutbox").countDocuments(), 0);
    await grantCredits(db, "owner", "purchase", {
      amount: 10,
      source: "purchase",
      reference: "purchase",
    });
    await grantCredits(db, "owner", "purchase", {
      amount: 10,
      source: "purchase",
      reference: "purchase",
    });
    assert.equal(await db.collection("notificationOutbox").countDocuments(), 1);
    await db
      .collection("notificationOutbox")
      .updateMany({}, { $set: { lease: "interrupted", nextAt: new Date(0) } });
    await Promise.all([processOneNotification(db), processOneNotification(db)]);
    let page = await notificationPage(db, "owner");
    assert.equal(page.unread, 1);
    assert.equal(page.rows.length, 1);
    assert.equal((await notificationPage(db, "other")).unread, 0);
    await assert.rejects(
      notificationDestination(db, "other", page.rows[0].id),
      { code: "NOT_FOUND" },
    );
    assert.equal(
      await notificationDestination(db, "owner", page.rows[0].id),
      "/credits",
    );
    await markNotificationsRead(db, "other", [page.rows[0].id]);
    assert.equal((await notificationPage(db, "owner")).unread, 1);
    await markNotificationsRead(db, "owner");
    assert.equal((await notificationPage(db, "owner")).unread, 0);
    await saveNotificationPreferences(db, "owner", {
      runs: false,
      credits: true,
      account: true,
    });
    await session.withTransaction(() =>
      enqueueNotification(
        db,
        "owner",
        "decision",
        "run-decision",
        { runId: "a".repeat(64) },
        session,
      ),
    );
    await processOneNotification(db);
    assert.equal((await notificationPage(db, "owner")).rows.length, 1);
    await session.withTransaction(() =>
      enqueueNotification(
        db,
        "owner",
        "account",
        "account-access",
        { role: "admin", status: "active" },
        session,
      ),
    );
    await processOneNotification(db);
    page = await notificationPage(db, "owner");
    assert.equal(page.rows.length, 2);
    await db
      .collection("notifications")
      .updateMany({}, { $set: { expiresAt: new Date(0) } });
    await db
      .collection("notificationOutbox")
      .updateMany({}, { $set: { expiresAt: new Date(0) } });
    await pruneNotifications(db);
    assert.equal(await db.collection("notifications").countDocuments(), 0);
    await session.withTransaction(() =>
      enqueueNotification(
        db,
        "owner",
        "account",
        "account-access",
        { role: "admin", status: "active" },
        session,
      ),
    );
    assert.equal(await processOneNotification(db), false);
    assert.equal(
      await db
        .collection("notificationOutbox")
        .countDocuments({ uid: { $exists: true } }),
      0,
    );
  } finally {
    await session.endSession();
    await client.close();
    await repl.stop();
  }
});

test("notification text resolves at read time without changing stored template data", () => {
  const params = { status: "succeeded" as const };
  assert.match(notificationText("run-final", params, "en"), /finished/);
  assert.notEqual(
    notificationText("run-final", params, "en"),
    notificationText("run-final", params, "ar"),
  );
  assert.deepEqual(params, { status: "succeeded" });
});

test("answering a question clears its notification and leaves open questions unread", async () => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri()),
    db = client.db("answered");
  const actor = { uid: "owner", authTime: Math.floor(Date.now() / 1000) };
  const drain = async () => {
    while (await processOneNotification(db));
  };
  try {
    const { settings } = await readSettings(db);
    // Each run asks one question through the worker's real event path.
    const ask = async (asksPerson = true) => {
      const key = randomUUID(),
        logicalId = fingerprint([actor.uid, key]);
      await createAiJob(db, actor, key, {
        capability: "orchestrator",
        capabilityVersion: "1",
        inputs: { prompt: "decision" },
        binding: {
          name: "fixture",
          revision: "1",
          kind: "workflow",
          mode: "fake",
          fingerprint: "fixture",
        },
        source: null,
        credits: 0,
        pricing: { mode: "fixed", credits: 0 },
        run: {
          ...settings.runs,
          logicalId,
          attempt: 1,
          predecessorId: null,
          orchestrator: {
            id: "fixture",
            name: "Fixture",
            description: "",
            order: 0,
            keyEnv: "DIFY_KEY_FIXTURE",
            enabled: true,
            inputs: [],
            pricing: null,
            recovery: null,
          },
          configurationRevision: 1,
          settingsRevision: 0,
        },
      });
      if (!asksPerson)
        await aiJobs(db).updateOne(
          { _id: logicalId },
          { $set: { "run.answerer": { id: "persona" } as never } },
        );
      const job = await claimAiJob(db, new Date());
      assert.ok(job);
      await persistAiEvent(db, job, {
        type: "identity",
        runId: randomUUID(),
        taskId: randomUUID(),
      });
      await persistAiEvent(db, job, {
        type: "decision",
        nodeId: "choice",
        title: "Choose",
        token: job._id,
      });
      const decision = await db
        .collection<Decision>("runDecisions")
        .findOne({ jobId: job._id });
      assert.ok(decision);
      return { logicalId, job, decision };
    };
    const unreadRuns = async () =>
      (await notificationPage(db, actor.uid)).rows
        .filter((row) => !row.read)
        .map((row) => row.params.runId)
        .sort();

    const answered = await ask(),
      open = await ask();
    // The same question also asked again after automatic answering failed.
    const session = client.startSession();
    await session.withTransaction(() =>
      enqueueNotification(
        db,
        actor.uid,
        decisionNotificationEvents(answered.decision).fallback,
        "run-decision",
        { runId: answered.logicalId },
        session,
      ),
    );
    await session.endSession();
    await drain();
    assert.deepEqual(
      await unreadRuns(),
      [answered.logicalId, answered.logicalId, open.logicalId].sort(),
    );

    // Answered in the app.
    await db.collection<Decision>("runDecisions").updateOne(
      { _id: answered.decision._id },
      {
        $set: {
          form: {
            form_content: "Choose a direction.",
            inputs: [],
            user_actions: [{ id: "continue", title: "Continue" }],
            resolved_default_values: {},
          },
        },
      },
    );
    const job = await aiJobs(db).findOne({ _id: answered.job._id });
    assert.ok(job);
    assert.deepEqual(
      await submitAuthorizedDecision(
        db,
        { uid: actor.uid, auth_time: actor.authTime },
        job,
        answered.decision,
        { key: randomUUID(), action: "continue", answers: {} },
        { type: "user" },
      ),
      { status: "submitted" },
    );
    assert.deepEqual(await unreadRuns(), [open.logicalId]);

    // Answered at the provider before the notification was delivered.
    const early = await ask();
    await persistAiEvent(db, early.job, {
      type: "decision-filled",
      nodeId: "choice",
      action: "continue",
      inputs: {},
    });
    await drain();
    assert.deepEqual(await unreadRuns(), [open.logicalId]);
    assert.equal(
      await db
        .collection("notificationOutbox")
        .countDocuments({ state: "pending" }),
      0,
    );

    // Answered automatically, so never asked about; then the person takes over and a
    // reconnect repeats the answered question.
    const automatic = await ask(false);
    assert.deepEqual(await unreadRuns(), [open.logicalId]);
    await persistAiEvent(db, automatic.job, {
      type: "decision-filled",
      nodeId: "choice",
      action: "continue",
      inputs: {},
    });
    await aiJobs(db).updateOne(
      { _id: automatic.job._id },
      { $set: { "run.takenOver": true } },
    );
    await persistAiEvent(db, automatic.job, {
      type: "decision",
      nodeId: "choice",
      title: "Choose",
      token: automatic.job._id,
    });
    await drain();
    assert.deepEqual(await unreadRuns(), [open.logicalId]);
  } finally {
    await client.close();
    await repl.stop();
  }
});
