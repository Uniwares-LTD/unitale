import assert from "node:assert/strict";
import { test } from "node:test";
import {
  memoryPartStore,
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
