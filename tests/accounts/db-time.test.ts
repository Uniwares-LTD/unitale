import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { MongoClient, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import {
  readLimit,
  timeLimitReached,
  writeWithin,
} from "../../src/lib/server/db-time";

let server: MongoMemoryServer;
let client: MongoClient;
let db: Db;
before(async () => {
  server = await MongoMemoryServer.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    instance: { args: ["--setParameter", "enableTestCommands=1"] },
  });
  // One connection, so an operation left waiting would block or reach the next one.
  client = await new MongoClient(server.getUri(), { maxPoolSize: 1 }).connect();
  db = client.db("db_time");
  await db
    .collection<{ _id: string }>("items")
    .insertMany([{ _id: "first" }, { _id: "second" }]);
});
after(async () => {
  await client?.close();
  await server?.stop();
});
const slow = (command: string, ms: number) =>
  client.db("admin").command({
    configureFailPoint: "failCommand",
    mode: { times: 1 },
    data: {
      failCommands: [command],
      blockConnection: true,
      blockTimeMS: ms,
    },
  });
const items = () => db.collection<{ _id: string; n?: number }>("items");

test("a slow read stops at its limit and the next read gets its own reply", async () => {
  await slow("find", 1500);
  const started = performance.now();
  await assert.rejects(
    items().findOne({ _id: "first" }, readLimit(200)),
    timeLimitReached,
  );
  assert.ok(performance.now() - started < 1200);
  assert.deepEqual(await items().findOne({ _id: "second" }), {
    _id: "second",
  });
});

test("the limit covers waiting for a connection", async () => {
  await slow("find", 1500);
  const holder = items().findOne({ _id: "first" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const started = performance.now();
  await assert.rejects(
    items().findOne({ _id: "second" }, readLimit(200)),
    timeLimitReached,
  );
  await assert.rejects(
    writeWithin(200, (limit) =>
      items().updateOne({ _id: "second" }, { $set: { n: 1 } }, limit),
    ),
    timeLimitReached,
  );
  assert.ok(performance.now() - started < 1200);
  assert.deepEqual(await holder, { _id: "first" });
});

test("work within its limit returns normally, and other failures are not timeouts", async () => {
  assert.deepEqual(readLimit(undefined), {});
  assert.equal(
    (
      await writeWithin(5000, (limit) =>
        items().insertOne({ _id: "third" }, limit),
      )
    ).insertedId,
    "third",
  );
  await assert.rejects(
    writeWithin(5000, (limit) => items().insertOne({ _id: "third" }, limit)),
    (failure) => !timeLimitReached(failure),
  );
});

test("a stalled database holds only a few abandoned writes, then writes work again", async () => {
  await slow("find", 1500);
  const holder = items().findOne({ _id: "first" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  let started = 0;
  const results = [];
  for (let n = 0; n < 8; n++)
    results.push(
      await writeWithin(50, (limit) => {
        started++;
        return items().updateOne({ _id: "second" }, { $inc: { n: 1 } }, limit);
      }).catch(timeLimitReached),
    );
  assert.deepEqual(results, Array(8).fill(true));
  assert.equal(started, 4);
  await holder;
  // The connection is free again, so the abandoned writes finish and release their places.
  const deadline = performance.now() + 5000;
  while (
    await writeWithin(1000, (limit) =>
      items().updateOne({ _id: "third" }, { $set: { n: 1 } }, limit),
    ).then(() => false, timeLimitReached)
  ) {
    assert.ok(performance.now() < deadline);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});
