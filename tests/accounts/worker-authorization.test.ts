import assert from "node:assert/strict";
import test from "node:test";
import { adminAuth } from "../../src/lib/server/firebase";
import {
  accountCheckTtlMs,
  authorizeWorkerAccount,
  clearWorkerAccountCache,
} from "../../src/lib/server/worker-authorization";

test("Run account checks cache Firebase per account, fail closed when slow, and never cache a missing account", async (t) => {
  const oldEnv = { ...process.env };
  Object.assign(process.env, { APP_ENV: "local", AUTH_MODE: "emulator" });
  t.after(() => {
    process.env = oldEnv;
    clearWorkerAccountCache();
  });
  let user: Record<string, unknown> | "missing" | "slow" = {
    disabled: false,
    emailVerified: true,
    tokensValidAfterTime: new Date(1000_000).toUTCString(),
  };
  const getUser = t.mock.method(adminAuth(), "getUser", async () => {
    if (user === "missing")
      throw Object.assign(new Error("no"), { code: "auth/user-not-found" });
    if (user === "slow") return new Promise(() => {});
    return user;
  });
  clearWorkerAccountCache();
  const now = 5_000_000;
  assert.equal(
    await authorizeWorkerAccount("u1", 2000, {
      now,
      maxAgeMs: accountCheckTtlMs,
    }),
    true,
  );
  // Signed out everywhere after this Run's authorization: refused, from the same lookup.
  assert.equal(
    await authorizeWorkerAccount("u1", 999, {
      now,
      maxAgeMs: accountCheckTtlMs,
    }),
    false,
  );
  assert.equal(getUser.mock.callCount(), 1);
  // A change in Firebase applies once the cached state expires.
  user = { disabled: true, emailVerified: true };
  assert.equal(
    await authorizeWorkerAccount("u1", 2000, {
      now: now + accountCheckTtlMs - 1,
      maxAgeMs: accountCheckTtlMs,
    }),
    true,
  );
  assert.equal(
    await authorizeWorkerAccount("u1", 2000, {
      now: now + accountCheckTtlMs,
      maxAgeMs: accountCheckTtlMs,
    }),
    false,
  );
  assert.equal(getUser.mock.callCount(), 2);
  // A slow lookup fails closed within the timeout.
  user = "slow";
  const started = Date.now();
  await assert.rejects(
    authorizeWorkerAccount("u2", 2000, {
      now,
      timeoutMs: 50,
      maxAgeMs: accountCheckTtlMs,
    }),
    /timed out/,
  );
  assert.ok(Date.now() - started < 2000);
  // A missing account is refused and looked up again next time.
  user = "missing";
  assert.equal(
    await authorizeWorkerAccount("u3", 2000, {
      now,
      maxAgeMs: accountCheckTtlMs,
    }),
    false,
  );
  assert.equal(
    await authorizeWorkerAccount("u3", 2000, {
      now,
      maxAgeMs: accountCheckTtlMs,
    }),
    false,
  );
  assert.equal(getUser.mock.callCount(), 5);
  // Without maxAgeMs the lookup is fresh, as job admission and automatic answers need.
  user = { disabled: false, emailVerified: true };
  assert.equal(await authorizeWorkerAccount("u1", 2000, { now }), true);
  user = { disabled: true, emailVerified: true };
  assert.equal(await authorizeWorkerAccount("u1", 2000, { now }), false);
  assert.equal(getUser.mock.callCount(), 7);
  // A fresh lookup that fails refuses rather than serving the cached state.
  user = "slow";
  await assert.rejects(
    authorizeWorkerAccount("u1", 2000, { now, timeoutMs: 20 }),
    /timed out/,
  );
});

test("Run account checks report the time of each Firebase lookup, and none for a cached answer (#64)", async (t) => {
  const oldEnv = { ...process.env };
  Object.assign(process.env, { APP_ENV: "local", AUTH_MODE: "emulator" });
  t.after(() => {
    process.env = oldEnv;
    clearWorkerAccountCache();
  });
  const getUser = t.mock.method(adminAuth(), "getUser", async () => ({
    disabled: false,
    emailVerified: true,
    tokensValidAfterTime: new Date(1000_000).toUTCString(),
  }));
  clearWorkerAccountCache();
  const looked: number[] = [];
  const options = {
    now: 5_000_000,
    maxAgeMs: accountCheckTtlMs,
    onLookup: (ms: number) => looked.push(ms),
  };
  assert.equal(await authorizeWorkerAccount("u-timed", 2000, options), true);
  assert.equal(await authorizeWorkerAccount("u-timed", 2000, options), true);
  assert.equal(getUser.mock.callCount(), 1);
  assert.equal(looked.length, 1);
  assert.ok(looked[0] >= 0 && Number.isFinite(looked[0]));
});
