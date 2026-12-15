import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, createCipheriv, randomBytes } from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import type { UserRecord } from "firebase-admin/auth";
import { parseDiagnosticsConfig } from "../../src/lib/config/diagnostics";
import { diagnosticCapabilityNames } from "../../src/lib/contracts/diagnostics";
import { readWallet } from "../../src/lib/server/store/credits";
import {
  appointFirstAdmin,
  changeAccess,
} from "../../src/lib/server/store/access";
import {
  createGrant as issueGeneratedGrant,
  createGrantIndexes,
  listGrants,
  revokeGrant,
} from "../../src/lib/server/diagnostics/grants";
import {
  handleDiagnostics,
  type DiagnosticsDependencies,
} from "../../src/lib/server/diagnostics/handler";
import { registry } from "../../src/lib/server/diagnostics/registry";
import {
  define,
  type CapabilityDefinition,
} from "../../src/lib/server/diagnostics/context";
import {
  readCursor,
  signCursor,
} from "../../src/lib/server/diagnostics/cursor";
import {
  capabilityForRun,
  inspectPrivateContextConfiguration,
  inspectStoredCapability,
} from "../../src/lib/server/runs/capabilities";
import { AppError } from "../../src/lib/auth-policy";
import { z } from "zod";

const user = (overrides: Partial<UserRecord> = {}) =>
  ({
    uid: "operator",
    email: "operator@example.test",
    emailVerified: true,
    disabled: false,
    providerData: [{ providerId: "password" }],
    metadata: { creationTime: new Date(0).toUTCString() },
    tokensValidAfterTime: new Date(0).toUTCString(),
    ...overrides,
  }) as unknown as UserRecord;

const SCOPE = "fixture:local:diagnostics";
const SECRET_MARKERS = [
  "sk_live_SECRETVALUE123",
  "whsec_SECRETVALUE456",
  "capability-token-SECRET",
  "decision-token-SECRET",
  "https://checkout.example/SECRET",
];
const generatedCredentials = new Map<string, string>();
async function createGrant(db: Db, issuer: { uid: string; email?: string }) {
  const grant = await issueGeneratedGrant(db, SCOPE, issuer);
  generatedCredentials.set(grant.id, grant.credential);
  return grant;
}
const credential = (id: string, secret?: Buffer) =>
  secret === undefined
    ? `Bearer ${generatedCredentials.get(id)}`
    : `Bearer ${id}.${secret.toString("base64url")}`;
const post = (
  body: unknown,
  authorization: string | null,
  init: { method?: string; contentType?: string; raw?: BodyInit } = {},
) =>
  new Request("http://localhost/api/diagnostics", {
    method: init.method ?? "POST",
    headers: {
      ...(authorization ? { authorization } : {}),
      "content-type": init.contentType ?? "application/json",
    },
    ...((init.method ?? "POST") === "POST"
      ? { body: init.raw ?? JSON.stringify(body), duplex: "half" }
      : {}),
  } as RequestInit);

async function snapshot(db: Db) {
  const result: Record<string, string> = {};
  for (const { name } of await db.listCollections().toArray()) {
    // Only telemetry and audit collections may change during reads.
    // A grant's lastUsedAt is the one stored value a read updates.
    if (
      ["diagnosticAccess", "auditEvents", "diagnosticAccessGrants"].includes(
        name,
      )
    )
      continue;
    const rows = await db.collection(name).find().sort({ _id: 1 }).toArray();
    result[name] = createHash("sha256")
      .update(JSON.stringify(rows))
      .digest("hex");
  }
  return result;
}

test("diagnostics configuration is opt-in in every environment", () => {
  assert.deepEqual(parseDiagnosticsConfig({}), { enabled: false });
  assert.deepEqual(parseDiagnosticsConfig({ DIAGNOSTICS_ENABLED: "false" }), {
    enabled: false,
  });
  assert.deepEqual(
    parseDiagnosticsConfig({ DIAGNOSTICS_ENABLED: "true", APP_ENV: "local" }),
    { enabled: true, environment: "local" },
  );
  // Production may turn it on; it stays off unless the flag says "true" (#91).
  assert.deepEqual(
    parseDiagnosticsConfig({
      DIAGNOSTICS_ENABLED: "true",
      APP_ENV: "production",
    }),
    { enabled: true, environment: "production" },
  );
  assert.deepEqual(parseDiagnosticsConfig({ APP_ENV: "production" }), {
    enabled: false,
  });
  assert.throws(() => parseDiagnosticsConfig({ DIAGNOSTICS_ENABLED: "yes" }));
});

test("cursors stay with their capability and criteria", () => {
  const scope = { capability: "run.search", criteria: { status: "failed" } };
  const cursor = signCursor(scope, "2026-01-01T00:00:00.000Z", "abc");
  assert.deepEqual(readCursor(scope, cursor), {
    value: "2026-01-01T00:00:00.000Z",
    id: "abc",
  });
  for (const changed of [
    { ...scope, criteria: { status: "succeeded" } },
    { ...scope, capability: "run.get" },
  ])
    assert.throws(() => readCursor(changed, cursor), {
      code: "INVALID_CURSOR",
    });
  for (const bad of ["not-a-cursor", "x".repeat(1025)])
    assert.throws(() => readCursor(scope, bad), { code: "INVALID_CURSOR" });
});

test("private-context checks distinguish every cause without creating capabilities", async () => {
  const base = {
    APP_ORIGIN: "http://localhost:3000",
    MCP_ENABLED: "true",
    MCP_CLIENTS_JSON: JSON.stringify([
      { id: "dify", tokenEnv: "MCP_TOKEN_DIFY", permissions: ["run:read"] },
    ]),
    MCP_TOKEN_DIFY: randomBytes(32).toString("base64url"),
    DIFY_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64),
  };
  const reason = async (
    env: Record<string, string | undefined>,
    ops = ["get_run_context_v1"],
  ) => (await inspectPrivateContextConfiguration(ops, env)).reason;
  assert.equal(await reason(base), null);
  assert.equal(await reason({ ...base, MCP_ENABLED: "false" }), "mcp-disabled");
  assert.equal(
    await reason({ ...base, MCP_CLIENTS_JSON: "not json" }),
    "mcp-configuration-invalid",
  );
  // An explicitly selected but unconfigured client fails MCP validation.
  assert.equal(
    await reason({ ...base, RUN_MCP_CLIENT_ID: "other" }),
    "mcp-configuration-invalid",
  );
  assert.equal(
    await reason({
      ...base,
      MCP_CLIENTS_JSON: base.MCP_CLIENTS_JSON.replace('"dify"', '"other"'),
    }),
    "mcp-client-missing",
  );
  assert.equal(await reason(base, []), "private-tools-missing");
  assert.equal(
    await reason(base, ["save_artifact_draft_v1"]),
    "mcp-permissions-missing",
  );
  assert.equal(
    await reason({ ...base, DIFY_CREDENTIAL_ENCRYPTION_KEY: "xyz" }),
    "encryption-key-invalid",
  );
  assert.equal(
    await reason({ ...base, DIFY_CREDENTIAL_ENCRYPTION_KEY: undefined }),
    "encryption-key-missing",
  );
  const fallback = await inspectPrivateContextConfiguration(
    ["get_run_context_v1"],
    {
      ...base,
      DIFY_CREDENTIAL_ENCRYPTION_KEY: undefined,
      DIFY_MANAGEMENT_KEY: "management",
    },
  );
  assert.equal(fallback.keySource, "management-fallback");
  assert.equal(fallback.reason, null);
});

test("diagnostics: grants, authentication, capabilities and read-only evidence", async (t) => {
  const repl = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1 },
  });
  const client = new MongoClient(repl.getUri());
  const db = client.db("diagnostics");
  let clock = Date.now();
  const now = () => clock;
  const identities = new Map<string, UserRecord>([
    ["operator", user()],
    ["second", user({ uid: "second", email: "second@example.test" })],
    ["member-1", user({ uid: "member-1", email: "member@example.test" })],
  ]);
  const authTime = Math.floor(clock / 1000);
  const previousEnv = { ...process.env };
  try {
    await appointFirstAdmin(db, "operator", "fixture admin");
    await changeAccess(
      db,
      "operator",
      "second",
      { role: "admin", status: "active" },
      "fixture second admin",
    );
    const all = [...diagnosticCapabilityNames];
    const deps = (
      overrides: Partial<DiagnosticsDependencies> = {},
    ): DiagnosticsDependencies => ({
      config: { enabled: true, environment: "local" },
      db: () => db,
      scope: SCOPE,
      identity: {
        getUser: async (uid) => identities.get(uid) ?? null,
        getUserByEmail: async (email) =>
          [...identities.values()].find((u) => u.email === email) ?? null,
      },
      redisPing: async () => {},
      registry,
      now,
      ...overrides,
    });
    const call = async (
      id: string,
      capability: string,
      payload: unknown = {},
      overrides: Partial<DiagnosticsDependencies> = {},
    ) => {
      const response = await handleDiagnostics(
        post({ capability, payload }, credential(id)),
        deps(overrides),
      );
      return {
        status: response.status,
        headers: response.headers,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON bodies are asserted field by field.
        body: (await response.json()) as Record<string, any>,
      };
    };

    await createGrantIndexes(db);
    await t.test(
      "a grant is permanent, full access and replaced by its issuer's next grant",
      async () => {
        const first = await createGrant(db, {
          uid: "operator",
          email: "operator@example.test",
        });
        const secret = first.credential.split(".")[1];
        assert.equal(Buffer.from(secret, "base64url").length, 32);
        const stored = JSON.stringify(
          await db.collection("diagnosticAccessGrants").find().toArray(),
        );
        assert.ok(!stored.includes(secret));
        const audited = await db
          .collection("auditEvents")
          .find({ reason: `grant:${first.id}` })
          .toArray();
        assert.deepEqual(
          audited.map((e) => e.event),
          ["diagnostic-grant-activated"],
        );
        assert.ok(!JSON.stringify(audited).includes(secret));
        // Every capability is permitted, content included.
        const listed = await call(first.id, "capabilities.list");
        assert.equal(listed.status, 200);
        assert.equal(listed.body.data.capabilities.length, all.length);
        assert.notEqual(
          (await call(first.id, "run.content", { id: "x" })).status,
          403,
        );
        // Not tied to time, session, Firebase account or role (#91).
        clock += 10 * 365 * 86400 * 1000;
        identities.set(
          "operator",
          user({
            disabled: true,
            tokensValidAfterTime: new Date(clock).toUTCString(),
          }),
        );
        await readWallet(db, "operator", {
          actor: { uid: "operator", authTime },
        });
        assert.equal((await call(first.id, "runtime.status")).status, 200);
        identities.set("operator", user());
        clock -= 10 * 365 * 86400 * 1000;
        const secondAdmin = await createGrant(db, { uid: "second" });
        await changeAccess(
          db,
          "operator",
          "second",
          { role: "member", status: "suspended" },
          "demote",
        );
        assert.equal(
          (await call(secondAdmin.id, "runtime.status")).status,
          200,
        );
        await changeAccess(
          db,
          "operator",
          "second",
          { role: "admin", status: "active" },
          "restore",
        );
        // The issuer's next grant replaces the first one.
        const replacement = await createGrant(db, { uid: "operator" });
        assert.equal((await call(first.id, "runtime.status")).status, 401);
        assert.equal(
          (await call(replacement.id, "runtime.status")).status,
          200,
        );
        const view = await listGrants(db, SCOPE, "operator");
        assert.deepEqual(view.grants.map((g) => [g.issuerUid, g.mine]).sort(), [
          ["operator", true],
          ["second", false],
        ]);
        assert.ok(view.grants.find((g) => g.mine)?.lastUsedAt);
        assert.ok(!JSON.stringify(view).includes("secretHash"));
        // Any administrator may revoke any grant; revoking twice is not found.
        await revokeGrant(db, SCOPE, "operator", secondAdmin.id);
        assert.equal(
          (await call(secondAdmin.id, "runtime.status")).status,
          401,
        );
        await assert.rejects(
          revokeGrant(db, SCOPE, "operator", secondAdmin.id),
          {
            code: "DIAGNOSTIC_GRANT_NOT_FOUND",
          },
        );
        const revoked = await db.collection("auditEvents").findOne({
          event: "diagnostic-grant-revoked",
          reason: `grant:${secondAdmin.id}`,
        });
        assert.equal(revoked?.actorUid, "operator");
        assert.equal(revoked?.targetUid, "second");
        await revokeGrant(db, SCOPE, "operator", replacement.id);
      },
    );

    await t.test("an unrecorded grant is withdrawn", async () => {
      const failingAudit = {
        collection: (name: string) =>
          name === "auditEvents"
            ? {
                insertOne: async () => {
                  throw new Error("audit down");
                },
              }
            : db.collection(name),
      } as unknown as Db;
      await assert.rejects(
        issueGeneratedGrant(failingAudit, SCOPE, { uid: "operator" }),
        {
          code: "DIAGNOSTICS_STORAGE_UNAVAILABLE",
        },
      );
      assert.equal((await listGrants(db, SCOPE, "operator")).grants.length, 0);
    });

    const grant = await createGrant(db, { uid: "operator" });

    await t.test(
      "transport boundaries: disabled, method, body and schema",
      async () => {
        const disabled = await handleDiagnostics(
          post(
            { capability: "runtime.status", payload: {} },
            credential(grant.id),
          ),
          deps({ config: { enabled: false } }),
        );
        assert.equal(disabled.status, 404);
        const get = await handleDiagnostics(
          post(null, credential(grant.id), { method: "GET" }),
          deps(),
        );
        assert.equal(get.status, 405);
        assert.equal(get.headers.get("allow"), "POST");
        const chunks = new ReadableStream({
          start(controller) {
            for (let i = 0; i < 20; i++)
              controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
            controller.close();
          },
        });
        const large = await handleDiagnostics(
          post(null, credential(grant.id), { raw: chunks }),
          deps(),
        );
        assert.equal(large.status, 413);
        for (const body of [
          { capability: "runtime.status", payload: {}, extra: true },
          { capability: "runtime.status" },
          { capability: "runtime.status", payload: { unexpected: 1 } },
          { capability: "run.search", payload: { status: { $ne: "x" } } },
        ]) {
          const response = await handleDiagnostics(
            post(body, credential(grant.id)),
            deps(),
          );
          assert.equal(response.status, 400, JSON.stringify(body));
        }
        const unknown = await call(grant.id, "collections.drop");
        assert.equal(unknown.body.error.code, "UNKNOWN_CAPABILITY");
      },
    );

    await t.test(
      "authentication rejects wrong secrets, other environments and outages",
      async () => {
        const wrong = await handleDiagnostics(
          post(
            { capability: "runtime.status", payload: {} },
            credential(grant.id, randomBytes(32)),
          ),
          deps(),
        );
        assert.equal(wrong.status, 401);
        assert.equal(
          wrong.headers.get("www-authenticate"),
          'Bearer realm="diagnostics"',
        );
        for (const header of [
          null,
          "Basic abc",
          `Bearer ${grant.id}`,
          credential("a".repeat(22), randomBytes(32)),
          credential(grant.id, randomBytes(24)),
        ]) {
          const response = await handleDiagnostics(
            post({ capability: "runtime.status", payload: {} }, header),
            deps(),
          );
          assert.equal(response.status, 401);
        }
        // Grants belong to one project environment.
        assert.equal(
          (
            await call(
              grant.id,
              "runtime.status",
              {},
              { scope: "fixture:staging:diagnostics" },
            )
          ).status,
          401,
        );
        const closedClient = new MongoClient(repl.getUri());
        await closedClient.close();
        const outage = await call(
          grant.id,
          "runtime.status",
          {},
          {
            db: () => closedClient.db(db.databaseName),
          },
        );
        assert.equal(outage.status, 503);
      },
    );

    // Business fixtures with credential-like values that must never leak.
    const jobId = "a".repeat(64);
    const legacyId = "b".repeat(64);
    const orchestrator = {
      id: "context-demo",
      name: "Context demo",
      description: "",
      order: 0,
      keyEnv: "DIFY_KEY_DEMO",
      enabled: true,
      inputs: [],
      pricing: null,
      privateTools: ["get_run_context_v1"],
      contextInput: true,
      contextInputName: "context",
    };
    const job = (id: string, logicalId: string, extra = {}) => ({
      _id: id,
      uid: "member-1",
      authTime,
      schemaVersion: 1,
      capability: "run",
      capabilityVersion: "1",
      binding: {
        name: "demo",
        revision: "1",
        kind: "workflow",
        mode: "fake",
        fingerprint: "f",
      },
      fingerprint: "f",
      inputs: { prompt: "hello", context: "capability-token-SECRET" },
      source: null,
      credits: 1,
      reservationId: "hold-1",
      status: "failed",
      runId: null,
      taskId: null,
      execution: null,
      lease: null,
      leaseUntil: new Date(clock),
      attempts: 1,
      nextAttemptAt: new Date(clock),
      reviewAfter: new Date(clock + 3600000),
      cancelRequested: false,
      failure: "private-context-unavailable",
      createdAt: new Date(clock - 1000),
      updatedAt: new Date(clock),
      run: {
        logicalId,
        attempt: 1,
        predecessorId: null,
        orchestrator,
        configurationRevision: 1,
        settingsRevision: 1,
        failureCharging: "success-only",
        concurrentPerAccount: 5,
        reconciliationHours: 24,
        retryBaseSeconds: 2,
        retryMaxSeconds: 300,
        pollSeconds: 5,
        imageBytes: 1,
        imagePixels: 1,
      },
      ...extra,
    });
    await db.collection("aiJobs").insertMany([
      job(jobId, "logical-1", {
        failureDetail: {
          reason: "mcp-permissions-missing",
          at: new Date(clock),
        },
      }),
      job(legacyId, "logical-2"),
    ] as never[]);
    await db.collection("runDecisions").insertOne({
      _id: "decision-1",
      uid: "member-1",
      logicalId: "logical-1",
      jobId,
      nodeId: "n",
      title: "Approve",
      token: "decision-token-SECRET",
      status: "submitted",
      createdAt: new Date(clock),
    } as never);
    await db.collection("creditWallets").insertOne({
      _id: "member-1",
      balance: 10,
      reserved: 1,
      debt: 0,
      sequence: 2,
      revision: 2,
      updatedAt: new Date(clock),
    } as never);
    await db.collection("creditLots").insertOne({
      _id: "lot-expired",
      uid: "member-1",
      source: "promotion",
      reference: "r",
      originalCredits: 10,
      reversedCredits: 0,
      remaining: 10,
      reserved: 0,
      expiresAt: new Date(clock - 86400000),
      createdAt: new Date(clock - 2 * 86400000),
    } as never);
    await db.collection("creditReservations").insertOne({
      _id: "hold-1",
      uid: "member-1",
      amount: 1,
      allocations: [],
      status: "active",
      createdAt: new Date(clock - 1000),
      expiresAt: new Date(clock - 500),
    } as never);
    await db.collection("purchaseOrders").insertOne({
      _id: "order-1",
      uid: "member-1",
      provider: "stripe",
      packId: "p",
      label: "Pack",
      credits: 10,
      priceId: "price_1",
      amountMinor: 100,
      currency: "usd",
      origin: "http://localhost:3000",
      status: "paid",
      sessionId: "cs_1",
      checkoutUrl: "https://checkout.example/SECRET",
      granted: true,
      reversed: 0,
      revision: 1,
      leaseToken: "sk_live_SECRETVALUE123",
      createdAt: new Date(clock),
      updatedAt: new Date(clock),
    } as never);
    await db.collection("paymentInbox").insertOne({
      _id: "notice-1",
      provider: "stripe",
      type: "checkout.session.completed",
      objectId: "cs_1",
      status: "done",
      attempts: 1,
      nextAt: new Date(clock),
      createdAt: new Date(clock),
      body: "whsec_SECRETVALUE456",
    } as never);
    await db.collection("artifacts").insertOne({
      id: "artifact-1",
      uid: "member-1",
      title: "Story",
      revision: 1,
      approvedRevision: null,
      assets: [],
      createdAt: new Date(clock),
    } as never);
    await db.collection("artifactRevisions").insertOne({
      _id: "rev-1",
      artifactId: "artifact-1",
      uid: "member-1",
      revision: 1,
      text: "<script>alert(1)</script> saved text",
      contentHash: "h",
      jobId,
      logicalId: "logical-1",
      createdAt: new Date(clock),
    } as never);
    await db.collection("workerHeartbeats").insertOne({
      _id: "ai:instance",
      kind: "ai",
      state: "ok",
      commit: "local",
      updatedAt: new Date(clock),
      checks: {
        observedAt: new Date(clock),
        privateContext: {
          mcp: "enabled",
          clientId: "dify",
          clientConfigured: true,
          missingPermissions: ["run:read", "artifact:write"],
          keySource: "explicit",
          originConfigured: true,
        },
      },
    } as never);

    const contentGrant = await createGrant(db, { uid: "second" });

    await t.test(
      "run.diagnose separates recorded evidence from current checks",
      async () => {
        const recorded = await call(grant.id, "run.diagnose", {
          id: "logical-1",
        });
        assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
        const data = recorded.body.data;
        assert.equal(data.failure.code, "private-context-unavailable");
        assert.equal(data.failure.historical.basis, "recorded");
        assert.equal(data.failure.historical.cause, "mcp-permissions-missing");
        assert.equal(data.privateContext.current.web.source, "web");
        assert.ok(data.privateContext.current.web.observedAt);
        assert.deepEqual(
          data.privateContext.current.workers[0].privateContext
            .missingPermissions,
          ["run:read"],
        );
        assert.equal(data.privateContext.storedCapability.present, false);
        const legacy = await call(grant.id, "run.diagnose", { id: legacyId });
        assert.equal(legacy.body.data.failure.historical.basis, "unrecorded");
        assert.equal(legacy.body.data.failure.historical.cause, null);
        const access = await db
          .collection("diagnosticAccess")
          .findOne({ requestId: recorded.body.requestId });
        assert.equal(access?.capability, "run.diagnose");
        assert.equal(access?.targets[0].accountUid, "member-1");
        assert.ok(
          !JSON.stringify(access).includes(generatedCredentials.get(grant.id)!),
        );
      },
    );

    await t.test(
      "every capability is read-only and never leaks credentials",
      async () => {
        const before = await snapshot(db);
        const payloads: Record<string, unknown> = {
          "reports.search": { kind: "audit" },
          "reports.get": { kind: "audit", id: "missing" },
          "run.search": { failure: "private-context-unavailable" },
          "run.get": { id: "logical-1" },
          "run.events": { id: "logical-1" },
          "run.diagnose": { id: jobId },
          "run.content": { id: jobId },
          "account.search": { email: "member@example.test" },
          "account.get": { uid: "member-1" },
          "credits.get": { uid: "member-1" },
          "credits.ledger": { uid: "member-1" },
          "credits.holds": { uid: "member-1" },
          "payments.search": { uid: "member-1" },
          "payments.get": { id: "order-1" },
          "file.search": { uid: "member-1" },
          "file.get": { id: "missing" },
          "artifact.search": { uid: "member-1" },
          "artifact.get": { id: "artifact-1" },
          "artifact.revisions": { id: "artifact-1" },
          "artifact.content": { id: "artifact-1", revision: 1 },
          "notifications.search": { uid: "member-1" },
          "notifications.get": { id: "missing" },
          "orchestrator.search": {},
          "orchestrator.get": { id: "missing" },
          "persona.search": {},
          "persona.get": { id: "missing" },
          "responsiveness.report": { from: "2026-12-01", to: "2026-12-12" },
          "booklets.inspect": { productionId: "a".repeat(64) },
        };
        for (const name of all) {
          const response = await call(
            contentGrant.id,
            name,
            payloads[name] ?? {},
          );
          assert.ok(
            [200, 404].includes(response.status),
            `${name}: ${response.status} ${JSON.stringify(response.body)}`,
          );
          const text = JSON.stringify(response.body);
          for (const marker of SECRET_MARKERS)
            assert.ok(!text.includes(marker), `${name} leaked ${marker}`);
        }
        assert.deepEqual(await snapshot(db), before);
        // Settings were read without seeding defaults.
        assert.equal(await db.collection("baseSettings").countDocuments(), 0);
        const accessText = JSON.stringify(
          await db.collection("diagnosticAccess").find().toArray(),
        );
        for (const marker of SECRET_MARKERS)
          assert.ok(!accessText.includes(marker));
      },
    );

    await t.test(
      "content is inert data and private context is omitted",
      async () => {
        const content = await call(contentGrant.id, "run.content", {
          id: jobId,
        });
        assert.equal(content.body.data.content.inputs.prompt, "hello");
        assert.equal(content.body.data.content.inputs.context, undefined);
        const artifact = await call(contentGrant.id, "artifact.content", {
          id: "artifact-1",
          revision: 1,
        });
        assert.equal(
          artifact.body.data.text,
          "<script>alert(1)</script> saved text",
        );
        assert.equal(
          artifact.headers.get("content-type"),
          "application/json; charset=utf-8",
        );
        const credits = await call(contentGrant.id, "credits.get", {
          uid: "member-1",
        });
        assert.equal(credits.body.data.lots[0].expiredPendingSettlement, true);
      },
    );

    await t.test(
      "a Run's transitions page and filter past run.get's newest 100",
      async () => {
        const eventsJob = "9".repeat(64);
        await db
          .collection("aiJobs")
          .insertOne(job(eventsJob, "logical-events") as never);
        const base = Date.parse("2026-12-15T08:00:00Z");
        await db.collection("runEvents").insertMany(
          Array.from({ length: 120 }, (_, i) => ({
            _id: `event-${String(i).padStart(3, "0")}`,
            uid: "member-1",
            jobId: eventsJob,
            logicalId: "logical-events",
            timestamp: new Date(base + i * 1000),
            event:
              i % 40 === 39
                ? { type: "decision", nodeId: "human", title: "Question" }
                : {
                    type: "stage",
                    id: `node-${i}`,
                    nodeId: i % 2 ? "decide" : "store",
                    title: "Stage",
                    status: "succeeded",
                    elapsedMs: 10,
                  },
          })) as never[],
        );
        const get = await call(grant.id, "run.get", { id: "logical-events" });
        assert.equal(get.body.data.transitions.length, 100);
        assert.equal(get.body.data.transitionsTruncated, true);
        const seen = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await call(grant.id, "run.events", {
            id: "logical-events",
            order: "oldest",
            ...(cursor ? { cursor } : {}),
          });
          assert.equal(page.status, 200);
          for (const row of page.body.data.rows) seen.add(row.timestamp);
          if (pages === 0)
            assert.equal(
              page.body.data.rows[0].timestamp,
              new Date(base).toISOString(),
            );
          cursor = page.body.data.nextCursor ?? undefined;
          pages++;
        } while (cursor);
        // Every transition once, in five pages of 25.
        assert.equal(seen.size, 120);
        assert.equal(pages, 5);
        const newest = await call(grant.id, "run.events", {
          id: eventsJob,
        });
        assert.equal(
          newest.body.data.rows[0].timestamp,
          new Date(base + 119_000).toISOString(),
        );
        const decisions = await call(grant.id, "run.events", {
          id: "logical-events",
          type: "decision",
        });
        assert.equal(decisions.body.data.rows.length, 3);
        assert.equal(decisions.body.data.rows[0].event.nodeId, "human");
        const window = await call(grant.id, "run.events", {
          id: "logical-events",
          nodeId: "decide",
          from: new Date(base + 10_000).toISOString(),
          to: new Date(base + 19_000).toISOString(),
        });
        assert.deepEqual(
          window.body.data.rows.map(
            (row: { event: { id: string } }) => row.event.id,
          ),
          ["node-19", "node-17", "node-15", "node-13", "node-11"],
        );
        const backwards = await call(grant.id, "run.events", {
          id: "logical-events",
          from: "2026-12-16",
          to: "2026-12-15",
        });
        assert.equal(backwards.body.error.code, "INVALID_INPUT");
      },
    );

    await t.test(
      "runtime records filter by Run, attempt and production, and keep their bodies",
      async () => {
        const runId = "00000000-0000-4000-8000-0000000000aa";
        const attemptId = "f".repeat(64);
        const at = new Date("2026-12-15T09:00:00Z");
        await db.collection("runtimeLogs").insertMany([
          {
            _id: "stream-1",
            timestamp: at,
            event: "ai-stream-attempt",
            severity: "info",
            stream: {
              jobId: attemptId,
              runId,
              attempt: 2,
              reconnect: true,
              end: "run-ended",
              durationMs: 30000,
              events: 400,
              firstEventMs: 120,
              maxNodeLagMs: 40000,
              lastNodeLagMs: 2000,
              skipped: 380,
              observeMs: 900,
            },
          },
          {
            _id: "tool-1",
            timestamp: new Date(at.getTime() + 1000),
            event: "mcp-tool",
            severity: "info",
            runId,
            productionId: "b".repeat(64),
            toolName: "booklet_context_v2",
          },
          {
            _id: "other-1",
            timestamp: new Date(at.getTime() + 2000),
            event: "mcp-tool",
            severity: "info",
            runId: "00000000-0000-4000-8000-0000000000bb",
          },
        ] as never[]);
        const byRun = await call(grant.id, "reports.search", {
          kind: "runtime",
          runId,
        });
        assert.deepEqual(
          byRun.body.data.rows.map((row: { id: string }) => row.id),
          ["tool-1", "stream-1"],
        );
        assert.equal(byRun.body.data.rows[1].stream.skipped, 380);
        assert.equal(byRun.body.data.rows[0].productionId, "b".repeat(64));
        const byAttempt = await call(grant.id, "reports.search", {
          kind: "runtime",
          attemptId,
          from: "2026-12-15T08:59:00Z",
          to: "2026-12-15T09:00:00Z",
        });
        assert.deepEqual(
          byAttempt.body.data.rows.map((row: { id: string }) => row.id),
          ["stream-1"],
        );
        const byProduction = await call(grant.id, "reports.search", {
          kind: "runtime",
          event: "mcp-tool",
          productionId: "b".repeat(64),
        });
        assert.equal(byProduction.body.data.rows.length, 1);
        const wrongKind = await call(grant.id, "reports.search", {
          kind: "audit",
          runId,
        });
        assert.equal(wrongKind.body.error.code, "INVALID_INPUT");
      },
    );

    await t.test("pagination cursors stay with their criteria", async () => {
      await db.collection("aiJobs").insertMany(
        Array.from({ length: 30 }, (_, i) =>
          job(`page-${String(i).padStart(3, "0")}`, `logical-page-${i}`, {
            createdAt: new Date(clock - 100000 + i),
          }),
        ) as never[],
      );
      const first = await call(grant.id, "run.search", {
        accountUid: "member-1",
      });
      assert.equal(first.body.data.rows.length, 25);
      const cursor = first.body.data.nextCursor;
      assert.ok(cursor);
      const second = await call(grant.id, "run.search", {
        accountUid: "member-1",
        cursor,
      });
      assert.equal(second.status, 200);
      assert.ok(second.body.data.rows.length > 0);
      const otherCriteria = await call(grant.id, "run.search", {
        accountUid: "member-2",
        cursor,
      });
      assert.equal(otherCriteria.body.error.code, "INVALID_CURSOR");
      // Every grant reads everything, so a cursor works with any grant.
      const otherGrant = await call(contentGrant.id, "run.search", {
        accountUid: "member-1",
        cursor,
      });
      assert.equal(otherGrant.status, 200);
    });

    await t.test(
      "timeouts, oversized results and audit failure return no data",
      async () => {
        const slow = define({
          description: "slow",
          inputs: {},
          input: z.strictObject({}),
          run: () => new Promise(() => {}),
        });
        const huge = define({
          description: "huge",
          inputs: {},
          input: z.strictObject({}),
          run: async () => ({ text: "x".repeat(600 * 1024) }),
        });
        const testRegistry: Record<string, CapabilityDefinition> = {
          ...registry,
          "runtime.status": slow,
          "workers.status": huge,
        };
        const timeout = await call(
          grant.id,
          "runtime.status",
          {},
          {
            registry: testRegistry,
            deadlineMs: 2000,
          },
        );
        assert.equal(timeout.status, 504);
        const large = await call(
          grant.id,
          "workers.status",
          {},
          {
            registry: testRegistry,
          },
        );
        assert.equal(large.body.error.code, "DIAGNOSTICS_RESPONSE_TOO_LARGE");
        const failingDb = {
          collection: (name: string) =>
            name === "diagnosticAccess"
              ? {
                  insertOne: async () => {
                    throw new Error("audit down");
                  },
                }
              : db.collection(name),
          command: db.command.bind(db),
        } as unknown as Db;
        const audit = await call(
          grant.id,
          "capabilities.list",
          {},
          {
            db: () => failingDb,
          },
        );
        assert.equal(audit.status, 503);
        assert.equal(audit.body.error.code, "DIAGNOSTICS_AUDIT_UNAVAILABLE");
        assert.equal(audit.body.data, undefined);
      },
    );

    await t.test(
      "metadata omits decision answers and content redacts echoed capability tokens",
      async () => {
        const echoId = "e".repeat(64);
        const token = randomBytes(32).toString("base64url");
        await db
          .collection("aiJobs")
          .insertOne(job(echoId, "logical-echo") as never);
        await db.collection("runCapabilities").insertOne({
          _id: createHash("sha256").update(token).digest("hex"),
          jobId: echoId,
        } as never);
        await db.collection("runEvents").insertOne({
          _id: "event-filled",
          uid: "member-1",
          jobId: echoId,
          logicalId: "logical-echo",
          event: {
            type: "decision-filled",
            nodeId: "n",
            action: "approve",
            inputs: { answer: "private answer content" },
          },
          timestamp: new Date(clock),
        } as never);
        await db.collection("runDecisions").insertOne({
          _id: "decision-echo",
          uid: "member-1",
          logicalId: "logical-echo",
          jobId: echoId,
          nodeId: "n",
          title: "Review",
          token: "decision-token-SECRET",
          status: "pending",
          form: { resolved_default_values: { context: `ctx ${token} end` } },
          createdAt: new Date(clock),
        } as never);
        const metadata = await call(grant.id, "run.get", { id: echoId });
        assert.equal(metadata.status, 200);
        assert.ok(
          !JSON.stringify(metadata.body).includes("private answer content"),
        );
        assert.equal(metadata.body.data.transitions[0].event.action, "approve");
        const content = await call(contentGrant.id, "run.content", {
          id: echoId,
        });
        const text = JSON.stringify(content.body);
        assert.ok(!text.includes(token));
        assert.ok(text.includes("ctx [private-context] end"));
      },
    );

    await t.test(
      "Run metadata distinguishes applied saves from missing images without exposing bytes",
      async () => {
        await db.collection("aiJobs").updateOne({ _id: jobId } as never, {
          $set: {
            "run.target": {
              adapter: "artifact",
              version: "1",
              kind: "artifact",
              id: "artifact-1",
              privateField: "DO_NOT_EXPOSE_TARGET",
            },
          },
        });
        await db.collection("resultApplications").insertOne({
          _id: "application-meta",
          uid: "member-1",
          jobId,
          artifactId: "artifact-1",
          status: "applied",
          nextAttemptAt: new Date(clock),
          secret: "DO_NOT_EXPOSE_APPLICATION",
          lease: "DO_NOT_EXPOSE_LEASE",
          failure: {
            code: "ASSET_UNAVAILABLE",
            phase: "apply",
            at: new Date(clock),
            message: "DO_NOT_EXPOSE_FAILURE",
          },
        } as never);
        await db.collection("runAssets").insertMany([
          {
            _id: "owned-image",
            uid: "member-1",
            jobId,
            status: "ready",
            bytes: 123,
            base64: "DO_NOT_EXPOSE_IMAGE_BYTES",
            object: { key: "DO_NOT_EXPOSE_STORAGE" },
          },
          {
            _id: "foreign-image",
            uid: "other-member",
            jobId,
            status: "ready",
            bytes: 123,
          },
        ] as never);
        await db.collection("productAssets").insertOne({
          _id: "owned-product",
          uid: "member-1",
          jobId,
          state: "ready",
          references: ["artifact:artifact-1"],
          base64: "DO_NOT_EXPOSE_PRODUCT_BYTES",
        } as never);
        const before = await snapshot(db);
        const response = await call(grant.id, "run.get", { id: jobId });
        assert.equal(response.status, 200);
        const data = response.body.data;
        assert.equal(data.resultApplications[0].status, "applied");
        assert.deepEqual(data.attempts[0].target, {
          adapter: "artifact",
          version: "1",
          kind: "artifact",
          id: "artifact-1",
        });
        assert.equal(data.resultApplications[0].artifactId, "artifact-1");
        assert.deepEqual(data.resultApplications[0].failure, {
          code: "ASSET_UNAVAILABLE",
          phase: "apply",
          at: new Date(clock).toISOString(),
        });
        assert.deepEqual(data.assets, [
          {
            id: "owned-image",
            attemptId: jobId,
            status: "ready",
            bytes: 123,
            retained: false,
          },
        ]);
        assert.deepEqual(data.productAssets, [
          {
            id: "owned-product",
            attemptId: jobId,
            state: "ready",
            references: ["artifact:artifact-1"],
            referencesTruncated: false,
          },
        ]);
        assert.equal(data.resultMetadataTruncated, false);
        assert.ok(!JSON.stringify(data).includes("DO_NOT_EXPOSE"));
        assert.ok(!JSON.stringify(data).includes("foreign-image"));
        assert.deepEqual(await snapshot(db), before);
        await db.collection("runAssets").insertMany(
          Array.from({ length: 251 }, (_, i) => ({
            _id: `extra-meta-${i}`,
            uid: "member-1",
            jobId,
            status: "staged",
            bytes: 1,
            base64: "DO_NOT_EXPOSE_EXTRA_BYTES",
          })) as never,
        );
        const limited = await call(grant.id, "run.get", { id: jobId });
        assert.equal(limited.status, 200);
        assert.equal(limited.body.data.assets.length, 250);
        assert.equal(limited.body.data.resultMetadataTruncated, true);
        assert.ok(!JSON.stringify(limited.body).includes("DO_NOT_EXPOSE"));
      },
    );

    await t.test(
      "one deadline from request entry bounds authentication",
      async () => {
        const started = Date.now();
        const response = await call(
          grant.id,
          "runtime.status",
          {},
          {
            now: Date.now,
            deadlineMs: 2000,
            db: () =>
              ({
                collection: (name: string) =>
                  name === "diagnosticAccessGrants"
                    ? { findOne: () => new Promise(() => {}) }
                    : db.collection(name),
              }) as unknown as Db,
          },
        );
        assert.equal(response.status, 504);
        assert.equal(response.body.error.code, "DIAGNOSTICS_TIMEOUT");
        assert.ok(Date.now() - started < 2500, "stalled grant lookup");
      },
    );

    await t.test(
      "run.content pages decisions with an explicit continuation",
      async () => {
        const manyId = "d".repeat(64);
        await db
          .collection("aiJobs")
          .insertOne(job(manyId, "logical-many") as never);
        await db.collection("runDecisions").insertMany(
          Array.from({ length: 51 }, (_, i) => ({
            _id: `many-${String(i).padStart(3, "0")}`,
            uid: "member-1",
            logicalId: "logical-many",
            jobId: manyId,
            nodeId: `n${i}`,
            title: `Decision ${i}`,
            status: "submitted",
            // Equal timestamps exercise the _id tie-breaker.
            createdAt: new Date(clock + Math.floor(i / 10)),
          })) as never[],
        );
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await call(contentGrant.id, "run.content", {
            id: manyId,
            ...(cursor ? { cursor } : {}),
          });
          assert.equal(page.status, 200, JSON.stringify(page.body));
          const data = page.body.data;
          seen.push(
            ...data.content.decisions.map((d: { _id: string }) => d._id),
          );
          assert.equal(
            data.decisions.complete,
            data.decisions.nextCursor === null,
          );
          if (pages === 0) assert.equal(data.decisions.complete, false);
          else assert.equal(data.content.inputs, undefined);
          cursor = data.decisions.nextCursor ?? undefined;
          pages++;
        } while (cursor && pages < 5);
        assert.equal(pages, 3);
        assert.equal(seen.length, 51);
        assert.equal(new Set(seen).size, 51);
      },
    );

    await t.test(
      "saved context decryption failure is reported without plaintext",
      async () => {
        process.env.DIFY_CREDENTIAL_ENCRYPTION_KEY = "b".repeat(64);
        process.env.APP_ORIGIN = "http://localhost:3000";
        const token = "capability-token-SECRET";
        // Encrypt with a different origin salt to simulate a changed APP_ORIGIN.
        const { hkdfSync } = await import("node:crypto");
        const key = Buffer.from(
          hkdfSync(
            "sha256",
            Buffer.from("b".repeat(64), "hex"),
            "http://old-origin",
            "unibase:run-capabilities:v1",
            32,
          ),
        );
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from(legacyId));
        const ciphertext = Buffer.concat([
          cipher.update(token),
          cipher.final(),
        ]);
        await db.collection("runCapabilities").insertOne({
          _id: "c".repeat(64),
          jobId: legacyId,
          uid: "member-1",
          clientId: "dify",
          operations: ["get_run_context_v1"],
          expiresAt: new Date(clock + 3600000),
          ciphertext: ciphertext.toString("base64"),
          iv: iv.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
        } as never);
        const check = await inspectStoredCapability(db, legacyId);
        assert.deepEqual(
          {
            present: check.present,
            decryption: check.present && check.decryption,
          },
          { present: true, decryption: "decryption-failed" },
        );
        assert.ok(!JSON.stringify(check).includes(token));
        await assert.rejects(
          capabilityForRun(
            db,
            (await db
              .collection<{ _id: string }>("aiJobs")
              .findOne({ _id: legacyId })) as never,
          ),
          (error: unknown) =>
            error instanceof AppError &&
            error.code === "CAPABILITY_CONFIGURATION" &&
            error.reason === "decryption-failed",
        );
        const response = await call(grant.id, "run.diagnose", { id: legacyId });
        assert.equal(
          response.body.data.privateContext.storedCapability.decryption,
          "decryption-failed",
        );
        assert.ok(!JSON.stringify(response.body).includes(token));
        assert.ok(
          !JSON.stringify(response.body).includes(
            ciphertext.toString("base64"),
          ),
        );
      },
    );
  } finally {
    process.env = previousEnv;
    await client.close();
    await repl.stop();
  }
});
