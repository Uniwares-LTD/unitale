import assert from "node:assert/strict";
import { test } from "node:test";
import {
  memoryPartStore,
  partStore,
  partTtlSeconds,
  redisPartStore,
} from "../../src/lib/server/booklets/mcp-transfers";

test("memory part store expires parts after the TTL and deletes on request", async () => {
  let now = 1000;
  const store = memoryPartStore(() => now);
  await store.set("a", Buffer.from("one"), 10);
  await store.set("b", Buffer.from("two"), 10);
  assert.equal((await store.get("a"))?.toString(), "one");
  await store.del(["b"]);
  assert.equal(await store.get("b"), null);
  now += 10_000;
  assert.equal(await store.get("a"), null);
});

test("redis part store writes base64 with an expiry and reads bytes back", async () => {
  const calls: unknown[][] = [];
  const data = new Map<string, string>();
  const store = redisPartStore(async () => ({
    async set(k: string, v: string, o: { EX: number }) {
      calls.push([k, v, o]);
      data.set(k, v);
    },
    async get(k: string) {
      return data.get(k) ?? null;
    },
    async del(keys: string[]) {
      for (const k of keys) data.delete(k);
      calls.push(["del", keys]);
    },
  }));
  const bytes = Buffer.from([0, 255, 7, 8]);
  await store.set("k", bytes, partTtlSeconds);
  assert.deepEqual(calls[0], ["k", bytes.toString("base64"), { EX: 7200 }]);
  assert.deepEqual(await store.get("k"), bytes);
  assert.equal(await store.get("missing"), null);
  await store.del(["k"]);
  assert.equal(await store.get("k"), null);
});

test("redis part store failures become a retryable refusal", async () => {
  const store = redisPartStore(async () => {
    throw new Error("down");
  });
  await assert.rejects(
    store.get("k"),
    /Transfer storage is unavailable; retry/,
  );
});

test("a deployed environment without Redis names transfer storage, not rate limits", () => {
  const keep = { env: process.env.APP_ENV, url: process.env.REDIS_URL };
  process.env.APP_ENV = "staging";
  delete process.env.REDIS_URL;
  try {
    assert.throws(
      () => partStore(),
      (error: Error) =>
        /Transfer storage is unavailable/.test(error.message) &&
        !/rate/i.test(error.message),
    );
  } finally {
    for (const [name, value] of [
      ["APP_ENV", keep.env],
      ["REDIS_URL", keep.url],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
});

test("redis part store deletes at most 512 keys per command and ignores an empty list", async () => {
  const commands: number[] = [];
  const store = redisPartStore(async () => ({
    async set() {},
    async get() {
      return null;
    },
    async del(keys: string[]) {
      commands.push(keys.length);
    },
  }));
  await store.del([]);
  assert.deepEqual(commands, []);
  await store.del(Array.from({ length: 1300 }, (_, i) => `k${i}`));
  assert.deepEqual(commands, [512, 512, 276]);
});

test("a failing redis delete is a retryable refusal", async () => {
  const store = redisPartStore(async () => ({
    async set() {},
    async get() {
      return null;
    },
    async del() {
      throw new Error("down");
    },
  }));
  await assert.rejects(
    store.del(["k"]),
    /Transfer storage is unavailable; retry/,
  );
});
