import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import { type CommandStartedEvent, type Db, MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import {
  exchangeRead,
  exchangeTransaction,
  policyRowKey,
  readAhead,
} from "../../src/lib/server/booklets/session-db";
import {
  refreshBookletUsageV2,
  usageRefreshed,
} from "../../src/lib/server/booklets/usage-v2";

let server: MongoMemoryReplSet;
let client: MongoClient;
let db: Db;
const sent: string[] = [];
const rows = (name: string) => db.collection<{ _id: string }>(name);
/** What `work` sent, without the transaction's own commands. */
const during = async (work: () => Promise<unknown>) => {
  sent.length = 0;
  await work();
  return sent.filter((name) => name !== "commitTransaction");
};

before(async () => {
  server = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  client = await new MongoClient(server.getUri(), {
    monitorCommands: true,
  }).connect();
  client.on("commandStarted", (event: CommandStartedEvent) =>
    sent.push(event.commandName),
  );
  db = client.db("booklet_session_db");
});
after(async () => {
  await client.close();
  await server.stop();
});
beforeEach(async () => {
  await db.dropDatabase();
  await db.collection("bookletProductions").insertOne({
    _id: "p" as never,
    ownerId: "owner",
    bookletId: "book",
  });
  await db
    .collection("bookletBooks")
    .insertOne({ _id: "book" as never, ownerId: "owner", deletion: null });
  await db.collection("consumptionOrders").insertOne({
    _id: "order" as never,
    value: { ownerId: "owner", state: "started" },
    expiresAt: new Date(Date.now() + 60_000),
    tags: ["a"],
  });
  await db.collection("bookletWork").insertOne({
    ownerId: "owner",
    productionId: "p",
    callId: "call",
    status: "succeeded",
  });
  await db.createCollection("bookletCallOrigins");
  await db.createCollection("bookletRevisions");
});

const ahead = {
  productionId: "p",
  rows: [
    { collection: "consumptionOrders", id: "order" },
    { collection: "bookletCallOrigins", id: "none" },
  ],
  work: { ownerId: "owner", callIds: ["call"] },
};

test("the rows an exchange needs by id arrive in one command, and each read still checks its own filter", async () => {
  const commands = await during(() =>
    exchangeTransaction(db, async (bound) => {
      await readAhead(bound, ahead);
      const one = (name: string, filter: object) =>
        bound.collection(name).findOne(filter as never);
      assert.ok(
        await one("bookletProductions", { _id: "p", ownerId: "owner" }),
      );
      assert.ok(
        await one("bookletBooks", {
          _id: "book",
          ownerId: "owner",
          "deletion.deletedAt": null,
        }),
      );
      assert.ok(
        await one("consumptionOrders", {
          _id: "order",
          "value.ownerId": "owner",
          "value.state": { $in: ["started"] },
        }),
      );
      // Another owner's read of the same row finds nothing.
      assert.equal(
        await one("bookletProductions", { _id: "p", ownerId: "other" }),
        null,
      );
      assert.equal(
        await one("consumptionOrders", {
          _id: "order",
          "value.state": "closed",
        }),
        null,
      );
      assert.equal(await one("bookletCallOrigins", { _id: "none" }), null);
      const work = { ownerId: "owner", productionId: "p", callId: "call" };
      assert.ok(await one("bookletWork", work));
      assert.equal(
        await one("bookletWork", { ...work, status: "failed" }),
        null,
      );
    }),
  );
  assert.deepEqual(commands, ["aggregate"]);
});

test("the Run's registration arrives with them, for its own profile and without its graph", async () => {
  const policy = {
    profileId: "fixture",
    profileRevision: 1,
    orchestratorId: "manager",
    configurationRevision: 3,
  };
  const stored = (more: object) => ({
    ...policy,
    suite: "suite",
    managerGraph: { nodes: ["large"] },
    ...more,
  });
  await db
    .collection("bookletWorkflowPolicies")
    .insertMany([
      stored({ profileRevision: 2, suite: "other" }),
      stored({ orchestratorId: "another", suite: "other" }),
      stored({}),
    ]);
  await rows("bookletProductions").updateOne(
    { _id: "p" },
    {
      $set: {
        creativeConfigSnapshot: {
          executionProfileId: "fixture",
          executionProfileRevision: 1,
        },
      },
    },
  );
  const read = (bound: Db, filter: typeof policy) =>
    exchangeRead(bound, "bookletWorkflowPolicies", policyRowKey(filter), () =>
      bound.collection("bookletWorkflowPolicies").findOne(filter),
    );
  const commands = await during(() =>
    exchangeTransaction(db, async (bound) => {
      await readAhead(bound, {
        ...ahead,
        policy: { orchestratorId: "manager", configurationRevision: 3 },
      });
      const row = await read(bound, policy);
      assert.equal(row!.suite, "suite");
      assert.ok(!("managerGraph" in row!));
      // Another registration is asked of the database.
      const other = await read(bound, { ...policy, profileRevision: 2 });
      assert.equal(other!.suite, "other");
    }),
  );
  assert.deepEqual(commands, ["aggregate", "find"]);
  // None for this Run: nothing is asked again, and nothing is found.
  await exchangeTransaction(db, async (bound) => {
    await readAhead(bound, {
      ...ahead,
      policy: { orchestratorId: "manager", configurationRevision: 4 },
    });
    assert.equal(
      await read(bound, { ...policy, configurationRevision: 4 }),
      null,
    );
  });
});

test("a filter that cannot be checked in the app is asked of the database", async () => {
  const commands = await during(() =>
    exchangeTransaction(db, async (bound) => {
      await readAhead(bound, ahead);
      const orders = bound.collection("consumptionOrders");
      const found = (filter: object) =>
        orders.findOne({ _id: "order", ...filter } as never);
      assert.ok(await found({ expiresAt: { $gt: new Date() } }));
      assert.equal(await found({ expiresAt: { $lt: new Date() } }), null);
      assert.ok(await found({ tags: "a" }));
    }),
  );
  assert.deepEqual(commands, ["aggregate", "find", "find", "find"]);
});

test("a write drops what was remembered of its collection, and a caller cannot change it", async () => {
  await exchangeTransaction(db, async (bound) => {
    await readAhead(bound, ahead);
    const orders = bound.collection("consumptionOrders");
    const read = () => orders.findOne({ _id: "order" as never });
    (await read())!.value.state = "changed by a caller";
    assert.equal((await read())!.value.state, "started");
    await orders.updateOne(
      { _id: "order" as never },
      { $set: { "value.state": "closed" } },
    );
    assert.equal((await read())!.value.state, "closed");
  });
});

test("records an exchange only adds are sent together, and before anything reads them", async () => {
  const commands = await during(() =>
    exchangeTransaction(db, async (bound) => {
      const add = (name: string, id: string) =>
        bound.collection(name).insertOne({ _id: id as never, kind: "new" });
      await add("bookletRevisions", "r1");
      await add("bookletCallOrigins", "o1");
      const listed = await bound
        .collection("bookletRevisions")
        .find({ kind: "new" })
        .sort({ _id: 1 })
        .toArray();
      assert.deepEqual(
        listed.map((row) => String(row._id)),
        ["r1"],
      );
      await add("bookletRevisions", "r2");
      assert.ok(
        await bound
          .collection("bookletRevisions")
          .findOne({ _id: "r2" as never }),
      );
      await add("bookletRevisions", "r3");
      await add("bookletCallOrigins", "o2");
    }),
  );
  assert.deepEqual(commands, [
    "bulkWrite",
    "find",
    "bulkWrite",
    "find",
    "bulkWrite",
  ]);
  assert.equal(await rows("bookletRevisions").countDocuments(), 3);
  assert.equal(await rows("bookletCallOrigins").countDocuments(), 2);
});

test("a loop over records and reads made at the same time see every record added before them", async () => {
  await exchangeTransaction(db, async (bound) => {
    const revisions = bound.collection<{ _id: string }>("bookletRevisions");
    await revisions.insertOne({ _id: "r1" });
    await revisions.insertOne({ _id: "r2" });
    const seen: string[] = [];
    for await (const row of revisions.find().sort({ _id: 1 }).batchSize(1))
      seen.push(row._id);
    assert.deepEqual(seen, ["r1", "r2"]);
    await revisions.insertOne({ _id: "r3" });
    const [all, one] = await Promise.all([
      revisions.find().toArray(),
      revisions.findOne({ _id: "r3" }),
    ]);
    assert.equal(all.length, 3);
    assert.ok(one);
  });
});

test("a failed exchange keeps none of its records, and a duplicate keeps its code", async () => {
  await assert.rejects(
    exchangeTransaction(db, async (bound) => {
      await bound
        .collection("bookletRevisions")
        .insertOne({ _id: "lost" as never });
      throw new Error("refused");
    }),
    /refused/,
  );
  await rows("bookletCallOrigins").insertOne({ _id: "taken" });
  await assert.rejects(
    exchangeTransaction(db, async (bound) => {
      await bound
        .collection("bookletRevisions")
        .insertOne({ _id: "lost" as never });
      await bound
        .collection("bookletCallOrigins")
        .insertOne({ _id: "taken" as never });
    }),
    { code: 11000 },
  );
  assert.equal(await rows("bookletRevisions").countDocuments(), 0);
});

test("two exchanges that add the same record collide, and the second runs again", async () => {
  let attempts = 0;
  await exchangeTransaction(db, async (bound) => {
    attempts++;
    // Opens this attempt's snapshot before the other exchange commits.
    await bound.collection("consumptionOrders").findOne({});
    if (attempts === 1)
      await exchangeTransaction(db, async (other) => {
        await other
          .collection("bookletRevisions")
          .insertOne({ _id: "same" as never, by: "first" });
      });
    const revisions = bound.collection("bookletRevisions");
    if (!(await revisions.findOne({ _id: "same" as never })))
      await revisions.insertOne({ _id: "same" as never, by: "second" });
  });
  assert.equal(attempts, 2);
  assert.deepEqual(await rows("bookletRevisions").find().toArray(), [
    { _id: "same", by: "first" },
  ] as never);
});

test("an exchange waits for its own production's running usage refresh, for a second at most", async () => {
  const slow = (ms: number) =>
    ({
      collection: () => ({
        findOne: () => new Promise((done) => setTimeout(() => done(null), ms)),
      }),
    }) as unknown as Db;
  const waited = async (id: string) => {
    const from = performance.now();
    await usageRefreshed(id);
    return performance.now() - from;
  };
  refreshBookletUsageV2(slow(200), "owner", "p");
  assert.ok((await waited("another")) < 100);
  assert.ok((await waited("p")) > 100);
  assert.ok((await waited("p")) < 100);
  refreshBookletUsageV2(slow(3000), "owner", "p");
  const long = await waited("p");
  assert.ok(long > 900 && long < 2500, String(long));
  // One that hangs is not waited for again.
  assert.ok((await waited("p")) < 100);
});
