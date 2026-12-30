import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { validateBookletSuiteV2 } from "../../src/lib/server/booklets/suite-v2";
import { inspectDifyWorkflow } from "../../src/lib/server/runs/dify-capabilities";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Binary } from "mongodb";
import sharp from "sharp";
import { readTurn } from "../../src/project/booklets/turn-contract";
import { bookletApplication } from "../../src/lib/server/booklets/application";
import { sha, suiteFixture } from "./booklet-test-helpers";
import { withPictureLanes } from "./booklet-picture-lanes";

/** A part store that records reads and can refuse deletes, to prove parts are released after use. */
function spyPartStore() {
  const inner = memoryPartStore();
  const keys = new Set<string>();
  const spy = { gets: 0, failDelete: false };
  const store: PartStore = {
    async set(key, data, ttl) {
      keys.add(key);
      await inner.set(key, data, ttl);
    },
    async get(key) {
      spy.gets++;
      return inner.get(key);
    },
    async del(list) {
      if (spy.failDelete) throw new Error("delete refused");
      for (const k of list) keys.delete(k);
      await inner.del(list);
    },
  };
  return { store, spy, keys };
}

test("the Manager registers with no browser inputs, as booklet Runs send none", () => {
  const { graph } = suiteFixture();
  const inspected = inspectDifyWorkflow(graph, "raw-v1");
  assert.deepEqual(inspected.inputs, []);
  assert.deepEqual(inspected.legacyInputs, []);
  assert.equal(inspected.contextInputName, "context");
});
test("the Manager cannot choose a lease step; writes carry their own fence", () => {
  const { graph } = suiteFixture();
  const node = (id: string) =>
    graph.nodes.find((n) => n.id === id)!.data as {
      prompt_template: { text: string }[];
    };
  // Package 0.4.0: the app's exchange actions are the prompt's list; neither offers a lease.
  const prompt = node("decide").prompt_template[0].text;
  const actions = prompt.match(/^Allowed actions: (.*)$/m)![1].split(", ");
  assert.ok(actions.includes("request_human") && !actions.includes("lease"));
  assert.doesNotMatch(prompt, /Reacquire short leases|\blease\b \{/);
  // Revision 29's guard, still registered until the switch, refuses one too.
  const rev29 = parseYaml(
    readFileSync("tests/booklet-compat/fixtures/manager-rev29.yaml", "utf8"),
  ).workflow.graph.nodes.find((n: { id: string }) => n.id === "guard").data;
  assert.match(rev29.code, /^ACTIONS = \[(?![^\]]*"lease")[^\]]*\]$/m);
  refused(
    () =>
      runNativeCode("manager", "guard", {
        context: "{}",
        decision: {
          action: "lease",
          request_json: JSON.stringify({ action: "acquire", fence: 0 }),
          reason: "test",
        },
      }),
    /Unsupported (Manager )?action/,
  );
});
test("v2 booklet server modules check Manager jobs through isLiveManagerJob", () => {
  // A job filter admitting only running/paused refuses every Run during the worker's
  // between-stream "unknown" window (staging #21, PR #53).
  const dir = "src/lib/server/booklets";
  const files = readdirSync(dir).filter((name) => /-v2\.ts$/.test(name));
  assert.ok(
    files.includes("mcp-tools-v2.ts") && files.includes("repository-v2.ts"),
  );
  for (const name of files) {
    const source = readFileSync(resolve(dir, name), "utf8");
    assert.doesNotMatch(
      source,
      /status:\s*\{\s*\$in:\s*\[\s*"running",\s*"paused"\s*\]\s*\}/,
      name,
    );
    assert.doesNotMatch(
      source,
      /\[\s*"running",\s*"paused"\s*\]\.includes\(\s*job\.status\s*\)/,
      name,
    );
  }
});
test("suite bindings match the actual Manager child-tool nodes", () => {
  const { suite, workflowId, graph } = suiteFixture();
  assert.deepEqual(validateBookletSuiteV2(suite, { workflowId, graph }), suite);
  assert.throws(
    () => validateBookletSuiteV2(suite, { workflowId: randomUUID(), graph }),
    /another Manager/,
  );
  const foreign = structuredClone(suite);
  foreign.children["quality-reviewer"].providerId = "foreign-tool";
  assert.throws(
    () => validateBookletSuiteV2(foreign, { workflowId, graph }),
    /workflow-tool binding/,
  );
  const missing = structuredClone(suite);
  delete missing.children["image-executor"];
  assert.throws(() => validateBookletSuiteV2(missing, { workflowId, graph }));
  const duplicate = structuredClone(graph);
  duplicate.nodes.push(
    duplicate.nodes.find((node) => node.id === "child-manuscript")!,
  );
  assert.throws(
    () => validateBookletSuiteV2(suite, { workflowId, graph: duplicate }),
    /workflow-tool binding/,
  );
  // K12: a picture lane runs the same specialist as the step alone; another is refused.
  const lanes = withPictureLanes(graph as never);
  assert.deepEqual(
    validateBookletSuiteV2(suite, { workflowId, graph: lanes }),
    suite,
  );
  lanes.nodes.find(
    (node) => node.id === "child-image-executor-3",
  )!.data.provider_id = "foreign-tool";
  assert.throws(
    () => validateBookletSuiteV2(suite, { workflowId, graph: lanes }),
    /picture lane differs/,
  );
  const missingProvider = {
    ...suite,
    providerPackages: suite.providerPackages.slice(0, 1),
  };
  assert.throws(() =>
    validateBookletSuiteV2(missingProvider, { workflowId, graph }),
  );
  const ambiguousProvider = {
    ...suite,
    providerPackages: [...suite.providerPackages, suite.providerPackages[0]],
  };
  assert.throws(
    () => validateBookletSuiteV2(ambiguousProvider, { workflowId, graph }),
    /unambiguous/,
  );
  const collapsed = structuredClone(suite);
  collapsed.children["quality-reviewer"].workflowId =
    collapsed.children.manuscript.workflowId;
  assert.throws(
    () => validateBookletSuiteV2(collapsed, { workflowId, graph }),
    /workflow-tool binding/,
  );
});
import { database } from "../../src/lib/server/mongo";
import { adminAuth } from "../../src/lib/server/firebase";
import { clearWorkerAccountCache } from "../../src/lib/server/worker-authorization";
import { handleMcp } from "../../src/lib/server/mcp/handler";
import { parseMcpConfig } from "../../src/lib/config/mcp";
import {
  mcpLimitsSchema,
  type McpLimits,
} from "../../src/lib/contracts/mcp-limits";
import { bookletMcpTools } from "../../src/lib/server/booklets/mcp-tools";
import {
  bookletMcpToolsV2,
  briefResultWait,
} from "../../src/lib/server/booklets/mcp-tools-v2";
import {
  bookletTransfers,
  memoryPartStore,
  setTransferPartStore,
  type PartStore,
} from "../../src/lib/server/booklets/mcp-transfers";
import { observeBookletNodeV2 } from "../../src/lib/server/booklets/observations-v2";
import { reconcileBookletWorkV2 } from "../../src/lib/server/booklets/reconcile-v2";
import { sessionDb } from "../../src/lib/server/booklets/session-db";
import { bookletRepositoryV2 } from "../../src/lib/server/booklets/repository-v2";
import { bookletRepository } from "../../src/lib/server/booklets/repository";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";
import { bookletLifecycleV2 } from "../../src/lib/server/booklets/lifecycle-v2";
import { enqueueBookletRun } from "../../src/lib/server/booklets/runs";
import { createConsumptionIndexes } from "../../src/lib/server/commerce/orders";
import { orchestratorSchema, parseUiForm } from "../../src/lib/contracts/runs";
import { extensionProductTypes } from "../../src/lib/server/extensions";
import { validateDefinition } from "../../src/lib/server/commerce/catalogs";
import { resumeBookletRetryV2 } from "../../src/lib/server/booklets/retry-v2";
import { bookletDomainV2 } from "../../src/project/booklets/domain";
import {
  bookletMedia,
  type BookletAsset,
} from "../../src/lib/server/booklets/media";
import { persistAiEvent, type AiJob } from "../../src/lib/server/ai/jobs";
import { processOneAiJob } from "../../src/lib/server/ai/worker";
import { createDifyWorkflow } from "../../src/lib/server/ai/dify";
import { parseDifyConfig } from "../../src/lib/config/dify";
import {
  submitAuthorizedDecision,
  type Decision,
} from "../../src/lib/server/runs/service";
import {
  productionV2Schema,
  revisionV2Schema,
  type ProductionV2,
  assessmentDocumentV2Schema,
} from "../../src/lib/server/booklets/documents-v2";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import {
  productionDocumentSchema,
  bookDocumentSchema,
} from "../../src/lib/server/booklets/documents";
import { privateToolPermissions } from "../../src/lib/server/mcp/private-catalog";
import {
  readEvidence,
  retainEvidence,
  recordMeasurement,
} from "../../src/lib/server/execution/measurements";
import example from "../../docs/features/booklet-generation/model-document-example.json";

// The Manager guard refuses either by failing its node or by emitting a `rejected` step with the reason.
function refused(run: () => unknown, expected: RegExp) {
  let out: unknown;
  try {
    out = run();
  } catch (error) {
    assert.match(String(error), expected);
    return;
  }
  assert.equal((out as { action?: string }).action, "rejected");
  assert.match(JSON.stringify(out), expected);
}

const serviceToken = "s".repeat(43),
  runToken = "r".repeat(43);
// Isolated actual Code functions, not a Dify execution engine.
function runNativeCode(
  role: string,
  id: string,
  args: Record<string, unknown>,
) {
  const python =
    process.env.BOOKLET_PYTHON ??
    (existsSync("output/tooling/python312/python.exe")
      ? resolve("output/tooling/python312/python.exe")
      : "python3");
  // Revision 29's code nodes run from the frozen fixture; 0.4.0 removes them (#64).
  const graph = parseYaml(
    readFileSync(
      role === "manager"
        ? "tests/booklet-compat/fixtures/manager-rev29.yaml"
        : "docs/features/booklet-generation/workflow-package/" +
            role +
            "/workflow.yaml",
      "utf8",
    ),
  ).workflow.graph;
  const executed = spawnSync(
    python,
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(v['code'],s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({
        code: graph.nodes.find(
          (node: { id: string; data: Record<string, unknown> }) =>
            node.id === id,
        )!.data.code,
        args,
      }),
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  assert.equal(executed.status, 0, executed.stderr || String(executed.error));
  return JSON.parse(executed.stdout);
}

test("every Manager MCP node names a catalog tool", () => {
  const { graph } = suiteFixture();
  const catalog = new Set(bookletMcpToolsV2.map((t) => t.name));
  const used = graph.nodes
    .filter((n) => n.data.type === "tool" && n.data.provider_type === "mcp")
    .map((n) => String(n.data.tool_name));
  assert.ok(used.length > 0);
  assert.deepEqual(
    used.filter((name) => !catalog.has(name)),
    [],
  );
});
test("booklet catalog registration validates package fields and honors module admission", () => {
  const fields = Object.fromEntries(
    Object.entries(
      example.collections.bookletProductions[0].creativeConfigSnapshot,
    ).filter(([key]) => !["id", "revision"].includes(key)),
  );
  const definition = {
    kind: "consumption",
    fields,
    terms: {
      identity: { id: "booklet-fixture", revision: 1, schemaVersion: 1 },
      productType: "booklet",
      productSchemaVersion: 1,
      credits: 50,
      allowances: [],
      entitlementDays: null,
    },
  };
  const types = extensionProductTypes([bookletsServerExtension], () => true);
  assert.deepEqual(validateDefinition(definition, types).kind, "consumption");
  assert.throws(() =>
    validateDefinition(
      { ...definition, fields: { ...fields, maxPanelsPerPage: 0 } },
      types,
    ),
  );
  assert.throws(
    () =>
      validateDefinition(
        definition,
        extensionProductTypes([bookletsServerExtension], () => false),
      ),
    /Product type version/,
  );
});

test("booklet MCP uses real transport, capabilities and repository transactions", async (t) => {
  const mongo = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1, ip: "127.0.0.1", storageEngine: "wiredTiger" },
  });
  const oldEnv = { ...process.env };
  Object.assign(process.env, {
    APP_ENV: "local",
    APP_ORIGIN: "http://localhost:3000",
    AUTH_MODE: "emulator",
    MONGODB_URI: mongo.getUri(),
    MONGODB_DATABASE: "booklet_mcp_test",
  });
  const auth = adminAuth();
  const getUser = t.mock.method(auth, "getUser", async () => ({
    disabled: false,
    emailVerified: true,
    tokensValidAfterTime: "1970-01-01",
  }));
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const db = database();
  // These cases cover real dispatch; save Real/Real explicitly.
  await db.collection("bookletSettings").insertOne({
    _id: "ai-modes" as never,
    text: "real",
    image: "real",
    updatedAt: new Date(),
  });
  const config = parseMcpConfig(
    {
      MCP_ENABLED: "true",
      MCP_TOKEN_FIXTURE: serviceToken,
      MCP_CLIENTS_JSON: JSON.stringify([
        {
          id: "fixture",
          tokenEnv: "MCP_TOKEN_FIXTURE",
          permissions: ["extension:booklets:read", "extension:booklets:write"],
        },
      ]),
    },
    "http://localhost:3000",
  );
  const logs: unknown[] = [];
  const options = {
    config,
    appName: "Fixture",
    log(event: unknown) {
      logs.push(event);
    },
  };
  const rawCall = async (
    method: string,
    params: unknown,
    credential = serviceToken,
    limits?: McpLimits,
  ) =>
    handleMcp(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      { ...options, limits },
    );
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    context = runToken,
  ) => {
    const response = await rawCall("tools/call", {
      name: `booklet_${name}_v1`,
      arguments: { ...args, runContext: context },
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent.result;
  };
  const denied = async (name: string, args: Record<string, unknown> = {}) =>
    assert.equal((await call(name, args)).isError, true);
  let key = 0;
  const p = () =>
    db.collection("bookletProductions").findOne({ _id: "production" as never });
  const mutation = async () => ({
    key: `write-${++key}`,
    expectedVersion: (await p())!.version,
    fence: 1,
  });
  const upload = async (
    bytes: Buffer,
    kind: "image" | "revision" | "evidence",
  ) => {
    const opened = await ok("transfer", {
      action: {
        type: "open",
        key: `transfer-${++key}`,
        kind,
        bytes: bytes.length,
        sha256: sha(bytes),
      },
    });
    for (
      let offset = 0, index = 0;
      offset < bytes.length;
      offset += opened.chunkBytes, index++
    )
      await ok("transfer", {
        action: {
          type: "part",
          transferId: opened.transferId,
          index,
          data: bytes
            .subarray(offset, offset + opened.chunkBytes)
            .toString("base64"),
        },
      });
    return opened.transferId as string;
  };
  try {
    await createCreditIndexes(db);
    await grantCredits(db, "owner", "fixture", {
      amount: 100,
      source: "purchase",
      reference: "fixture",
    });
    await bookletsServerExtension.indexes!(db);
    const migration = bookletsServerExtension.migrations!.find(
      (m) => m.id === "booklets:0003-mcp",
    )!;
    await migration.run(db);
    await migration.run(db);
    const source = example.collections.bookletProductions[0];
    const cfg = {
      ...source.creativeConfigSnapshot,
      canvas: { width: 8, height: 8, mime: "image/png" },
    };
    const now = new Date();
    await db.collection("bookletBooks").insertOne(
      bookDocumentSchema.parse({
        ...example.collections.bookletBooks[0],
        _id: "book",
        ownerId: "owner",
        currentProductionId: "production",
        createdAt: now,
        updatedAt: now,
      }) as never,
    );
    await db.collection("bookletProductions").insertOne(
      productionDocumentSchema.parse({
        ...source,
        _id: "production",
        ownerId: "owner",
        bookletId: "book",
        orderId: "order",
        subjects: [],
        lifecycleState: "in-progress",
        version: 1,
        mutationLease: null,
        fenceCounter: 0,
        createdAt: now,
        updatedAt: now,
        creativeConfigSnapshot: cfg,
      }) as never,
    );
    await db.collection("consumptionOrders").insertOne({
      _id: "order" as never,
      activeWorkflow: "flow",
      value: {
        schemaVersion: 1,
        id: "order",
        ownerId: "owner",
        targetId: "production",
        idempotencyKey: "order",
        inputHash: "a".repeat(64),
        state: "started",
        chargedCredits: 50,
        refundedCredits: 0,
        chargeLedgerId: "ledger",
        startedAt: now.toISOString(),
        expiresAt: null,
        createdAt: now.toISOString(),
        terms: {
          identity: { id: cfg.id, revision: cfg.revision, schemaVersion: 1 },
          productType: "booklet",
          productSchemaVersion: 1,
          credits: 50,
          allowances: [],
          entitlementDays: null,
        },
      },
    });
    await db.collection("aiJobs").insertOne({
      _id: "run" as never,
      uid: "owner",
      authTime: 1,
      cancelRequested: false,
      status: "running",
      consumption: { orderId: "order", workflowId: "flow" },
      run: {
        logicalId: "logical",
        configurationRevision: 1,
        orchestrator: { id: "booklet" },
        target: { adapter: "booklet", id: "production" },
      },
    });
    await db.collection("runCapabilities").insertOne({
      _id: sha(runToken) as never,
      uid: "owner",
      jobId: "run",
      clientId: "fixture",
      operations: bookletMcpTools.map((t) => t.name),
      expiresAt: new Date(Date.now() + 300000),
    });

    await t.test(
      "one credential discovers the private versioned catalog; foreign, terminal and forged contexts fail",
      async () => {
        const listed = await (await rawCall("tools/list", {})).json();
        assert.deepEqual(
          listed.result.tools.map((x: { name: string }) => x.name).sort(),
          [...bookletMcpTools, ...bookletMcpToolsV2].map((t) => t.name).sort(),
        );
        assert.ok(bookletMcpTools.length <= 20);
        for (const tool of [...bookletMcpTools, ...bookletMcpToolsV2])
          assert.equal(privateToolPermissions[tool.name], tool.permission);
        assert.equal((await rawCall("tools/list", {}, "wrong")).status, 401);
        assert.equal((await call("context", {}, "x".repeat(43))).isError, true);
        assert.equal((await ok("context")).productionId, "production");
        await denied("context", { productionId: "foreign", ownerId: "other" });
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { ownerId: "other" } },
          );
        await denied("context");
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { ownerId: "owner" } },
          );
        await db
          .collection("aiJobs")
          .updateOne({ _id: "run" as never }, { $set: { status: "failed" } });
        await denied("context");
        await db
          .collection("aiJobs")
          .updateOne({ _id: "run" as never }, { $set: { status: "running" } });
        const lease = await ok("lease", {
          action: "acquire",
          key: "lease",
          expectedVersion: 1,
        });
        assert.equal(lease.fence, 1);
      },
    );
    let revisionId: string;
    await t.test(
      "chunked revisions save once, reject changed keys and require actual human decisions",
      async () => {
        await ok("index", {
          mutation: await mutation(),
          entry: {
            type: "subject",
            subject: {
              id: "book-subject",
              kind: "book",
              label: "Book",
              pageRole: null,
            },
          },
        });
        await ok("index", {
          mutation: await mutation(),
          entry: {
            type: "artifact",
            subjectId: "book-subject",
            artifactId: "story",
            kind: "manuscript",
          },
        });
        const bytes = Buffer.from(
          JSON.stringify({
            kind: "manuscript",
            units: [
              {
                id: "unit",
                prose: "A lantern shines.",
                characterIds: [],
                locationIds: [],
              },
            ],
          }),
        );
        const held = spyPartStore();
        setTransferPartStore(held.store);
        const transferId = await upload(bytes, "revision");
        assert.ok(held.keys.size > 0);
        const args = {
          mutation: await mutation(),
          transferId,
          artifactId: "story",
          operationId: "story-op",
          sources: [],
          assets: [],
          evidenceIds: [],
        };
        const saved = await ok("save_revision", args);
        revisionId = saved.revisionId;
        // The parts are removed once used; the identical resend reads nothing.
        assert.equal(held.keys.size, 0);
        const readsBefore = held.spy.gets;
        assert.deepEqual(await ok("save_revision", args), saved);
        assert.equal(held.spy.gets, readsBefore);
        // Another use of the consumed transfer asks for the parts again, at no new budget.
        const budgetBytes = async () =>
          (await db.collection("bookletMcpTransferBudgets").findOne({}))!.bytes;
        const charged = await budgetBytes();
        await denied("save_revision", { ...args, operationId: "changed" });
        assert.match(
          (await call("save_revision", { ...args, operationId: "changed" }))
            .content[0].text,
          /expired or are missing/,
        );
        const resend = async () => {
          for (let offset = 0, index = 0; offset < bytes.length; index++) {
            const end = offset + 8192;
            await ok("transfer", {
              action: {
                type: "part",
                transferId,
                index,
                data: bytes.subarray(offset, end).toString("base64"),
              },
            });
            offset = end;
          }
        };
        await resend();
        assert.equal(await budgetBytes(), charged);
        assert.ok(held.keys.size > 0);
        // With the parts back, a changed call is still refused by the save itself.
        await denied("save_revision", { ...args, operationId: "changed" });
        // Without the marker the same call still gives the same answer.
        const unmark = () =>
          db
            .collection("bookletMcpTransfers")
            .updateOne(
              { _id: transferId as never },
              { $unset: { completed: "" } },
            );
        await unmark();
        assert.deepEqual(await ok("save_revision", args), saved);
        assert.equal(held.keys.size, 0);
        // A store that refuses deletes does not fail a use that is already saved.
        await resend();
        await unmark();
        held.spy.failDelete = true;
        assert.deepEqual(await ok("save_revision", args), saved);
        assert.ok(held.keys.size > 0);
        held.spy.failDelete = false;
        assert.deepEqual(await ok("save_revision", args), saved);
        assert.equal(held.keys.size, 0);
        // A part row is dated with its transfer, so it never outlives it.
        const transferRow = await db
          .collection("bookletMcpTransfers")
          .findOne({ _id: transferId as never });
        for (const part of await db
          .collection("bookletMcpTransferParts")
          .find({ transferId })
          .toArray())
          assert.deepEqual(part.createdAt, transferRow!.createdAt);
        // Two identical calls racing the marker both end with the saved answer: one may
        // find the parts already released and ask to retry, never a different result.
        await resend();
        await unmark();
        const racing = await Promise.all([
          call("save_revision", args),
          call("save_revision", args),
        ]);
        assert.ok(racing.some((r) => r.isError !== true));
        for (const r of racing)
          if (r.isError !== true)
            assert.deepEqual(r.structuredContent.result, saved);
        assert.deepEqual(await ok("save_revision", args), saved);
        assert.equal(held.keys.size, 0);
        assert.equal(
          await db.collection("bookletMcpTransfers").countDocuments({
            _id: transferId as never,
            completed: { $exists: true },
          }),
          1,
        );
        // Writes of an unfinished transaction roll back: parts are not released under
        // it, and the retry finds neither marker nor missing parts.
        const actor = { uid: "owner", authTime: 1 };
        const probe = await upload(Buffer.from("probe bytes"), "revision");
        const before = held.keys.size;
        assert.ok(before > 0);
        const session = db.client.startSession();
        session.startTransaction();
        try {
          const inside = bookletTransfers(
            sessionDb(db, session),
            actor,
            "production",
          );
          const { row } = await inside.begin(probe, "h");
          await inside.read(probe, "revision", AbortSignal.timeout(5000), row);
          await inside.finish(row, "h", { ok: true });
          assert.equal(held.keys.size, before);
          await session.abortTransaction();
        } finally {
          await session.endSession();
        }
        assert.equal(held.keys.size, before);
        const outside = bookletTransfers(db, actor, "production");
        assert.equal((await outside.begin(probe, "h")).done, undefined);
        // The stored result equals the first answer: no undefined keys, Dates kept.
        const first = await outside.consume(
          probe,
          "revision",
          AbortSignal.timeout(5000),
          "h2",
          async () => ({
            a: 1,
            fence: undefined,
            at: new Date(0),
            nested: { version: undefined, n: 2 },
          }),
        );
        assert.equal("fence" in first, false);
        assert.equal(held.keys.size, 0);
        const replay = (await outside.begin(probe, "h2")).done;
        assert.deepEqual(replay?.result, first);
        // Another input hash (another Run or request) is not answered from the marker.
        assert.equal((await outside.begin(probe, "other-run")).done, undefined);
        setTransferPartStore(undefined);
        assert.equal(
          await db.collection("bookletRevisions").countDocuments(),
          1,
        );
        const row = await db
          .collection("bookletRevisions")
          .findOne({ _id: revisionId as never });
        const review = await ok("request_review", {
          mutation: await mutation(),
          targets: [
            { artifactId: "story", revisionId, sha256: row!.contentHash },
          ],
        });
        await denied("apply_decision", {
          mutation: await mutation(),
          requestId: review.requestId,
          decisionId: "fabricated",
        });
        const form = (
          await call("read_document", {
            kind: "review-form",
            recordId: review.requestId,
            offset: 0,
          })
        ).structuredContent;
        const parsed = JSON.parse(Buffer.from(form.data, "base64").toString());
        await db.collection("runDecisions").insertOne({
          _id: "decision" as never,
          uid: "owner",
          jobId: "run",
          status: "submitted",
          answerSource: { type: "user" },
          approval: review.approval,
          confirmedAction: "approve",
          form: { form_content: parsed.formContent },
        });
        await ok("apply_decision", {
          mutation: await mutation(),
          requestId: review.requestId,
          decisionId: "decision",
        });
        await denied("complete", {
          mutation: await mutation(),
          manifestRevisionId: revisionId,
        });
      },
    );
    await t.test(
      "large documents use hash-bound chunks and interrupted uploads reject partial or changed bytes",
      async () => {
        const bytes = Buffer.from(
          JSON.stringify({ message: "large diagnostic ".repeat(3000) }),
        );
        const heldEvidence = spyPartStore();
        setTransferPartStore(heldEvidence.store);
        const opened = await ok("transfer", {
          action: {
            type: "open",
            key: "large",
            kind: "evidence",
            bytes: bytes.length,
            sha256: sha(bytes),
          },
        });
        await denied("record_evidence", {
          transferId: opened.transferId,
          evidenceId: "large",
          operationId: "text-op",
          kind: "trace",
        });
        for (let i = 0; i < opened.parts; i++) {
          const action = {
            type: "part",
            transferId: opened.transferId,
            index: i,
            data: bytes.subarray(i * 8192, (i + 1) * 8192).toString("base64"),
          };
          await ok("transfer", { action });
          await ok("transfer", { action });
        }
        await denied("transfer", {
          action: {
            type: "part",
            transferId: opened.transferId,
            index: 0,
            data: Buffer.alloc(8192).toString("base64"),
          },
        });
        const receipt = await ok("record_evidence", {
          transferId: opened.transferId,
          evidenceId: "large",
          operationId: "text-op",
          kind: "trace",
        });
        assert.deepEqual(
          await ok("record_evidence", {
            transferId: opened.transferId,
            evidenceId: "large",
            operationId: "text-op",
            kind: "trace",
          }),
          receipt,
        );
        await denied("record_evidence", {
          transferId: opened.transferId,
          evidenceId: "changed",
          operationId: "text-op",
          kind: "trace",
        });
        // Evidence parts leave the store through the shared release.
        assert.equal(heldEvidence.keys.size, 0);
        setTransferPartStore(undefined);
        assert.equal(
          await db.collection("bookletMcpTransferParts").countDocuments({
            transferId: opened.transferId,
            data: { $exists: true },
          }),
          0,
        );
        await ok("transfer", {
          action: {
            type: "part",
            transferId: opened.transferId,
            index: 0,
            data: bytes.subarray(0, 8192).toString("base64"),
          },
        });
        let offset = 0;
        const chunks: Buffer[] = [];
        let digest: string | undefined;
        do {
          const part = (
            await call("read_document", {
              kind: "evidence",
              recordId: "large",
              offset,
              ...(digest ? { sha256: digest } : {}),
            })
          ).structuredContent;
          assert.ok(part.data.length <= 10924);
          chunks.push(Buffer.from(part.data, "base64"));
          digest = part.sha256;
          offset = part.nextOffset;
        } while (offset !== null);
        assert.deepEqual(
          JSON.parse(Buffer.concat(chunks).toString()),
          JSON.parse(bytes.toString()),
        );
        assert.ok(receipt.sha256);
        await denied("read_document", {
          kind: "evidence",
          recordId: "large",
          offset: 8192,
          sha256: "0".repeat(64),
        });
      },
    );
    await t.test(
      "original retention requires generation and evidence cannot forge provider or quality authority",
      async () => {
        const bytes = await sharp({
          create: { width: 8, height: 8, channels: 3, background: "red" },
        })
          .png()
          .toBuffer();
        const transferId = await upload(bytes, "image");
        await denied("retain_original", {
          transferId,
          operationId: "missing",
          outputKey: "original",
          mime: "image/png",
        });
        assert.equal(await db.collection("bookletAssets").countDocuments(), 0);
        await denied("record_evidence", {
          transferId,
          evidenceId: "forged",
          operationId: "op",
          kind: "provider-receipt",
        });
        const ev = await upload(
          Buffer.from(
            JSON.stringify({
              productionId: "foreign",
              authorization: "secret",
              privateContext: "must-be-redacted",
            }),
          ),
          "evidence",
        );
        await ok("record_evidence", {
          transferId: ev,
          evidenceId: "diag",
          operationId: "diag-op",
          kind: "trace",
        });
        assert.ok(
          !JSON.stringify(await readEvidence(db, "owner", "diag")).includes(
            runToken,
          ),
        );
        await denied("record_quality", {
          evidenceId: "diag",
          measurementId: "fabricated",
        });
        assert.equal(
          await db.collection("bookletQualityReviews").countDocuments(),
          0,
        );
        assert.equal(
          await db.collection("executionMeasurements").countDocuments(),
          0,
        );
        assert.ok(!JSON.stringify(logs).includes(runToken));
        assert.ok(!JSON.stringify(logs).includes(serviceToken));
        // A capability split across adjacent chunks must never enter raw staging.
        const leaked = Buffer.from("x".repeat(8180) + runToken);
        const staging = await ok("transfer", {
          action: {
            type: "open",
            key: "private-rejected",
            kind: "evidence",
            bytes: leaked.length,
            sha256: sha(leaked),
          },
        });
        await ok("transfer", {
          action: {
            type: "part",
            transferId: staging.transferId,
            index: 0,
            data: leaked.subarray(0, 8192).toString("base64"),
          },
        });
        await denied("transfer", {
          action: {
            type: "part",
            transferId: staging.transferId,
            index: 1,
            data: leaked.subarray(8192).toString("base64"),
          },
        });
      },
    );
    await t.test(
      "generation, original attachment and measured quality use the registered tools",
      async () => {
        const save = async (
          artifactId: string,
          content: unknown,
          operationId: string,
          sources: unknown[] = [],
          assets: unknown[] = [],
        ) => {
          const transferId = await upload(
            Buffer.from(JSON.stringify(content)),
            "revision",
          );
          const result = await ok("save_revision", {
            mutation: await mutation(),
            transferId,
            artifactId,
            operationId,
            sources,
            assets,
            evidenceIds: [],
          });
          return (await db
            .collection("bookletRevisions")
            .findOne({ _id: result.revisionId as never }))!;
        };
        const identity = (row: {
          _id: unknown;
          artifactId: string;
          contentHash: string;
        }) => ({
          artifactId: row.artifactId,
          revisionId: row._id,
          sha256: row.contentHash,
        });
        const approve = async (row: Parameters<typeof identity>[0]) => {
          const review = await ok("request_review", {
            mutation: await mutation(),
            targets: [identity(row)],
          });
          const form = (
            await call("read_document", {
              kind: "review-form",
              recordId: review.requestId,
              offset: 0,
            })
          ).structuredContent;
          const decisionId = `decision-${++key}`;
          await db.collection("runDecisions").insertOne({
            _id: decisionId as never,
            uid: "owner",
            jobId: "run",
            status: "submitted",
            answerSource: { type: "user" },
            approval: review.approval,
            confirmedAction: "approve",
            form: {
              form_content: JSON.parse(
                Buffer.from(form.data, "base64").toString(),
              ).formContent,
            },
          });
          return ok("apply_decision", {
            mutation: await mutation(),
            requestId: review.requestId,
            decisionId,
          });
        };
        await ok("index", {
          mutation: await mutation(),
          entry: {
            type: "artifact",
            subjectId: "book-subject",
            artifactId: "style",
            kind: "style",
          },
        });
        const style = await save(
          "style",
          {
            kind: "style",
            direction: "Watercolor",
            palette: ["red"],
            typography: "Readable",
            continuity: [],
          },
          "style-op",
        );
        await approve(style as never);
        await ok("index", {
          mutation: await mutation(),
          entry: {
            type: "subject",
            subject: {
              id: "style-sample",
              kind: "style-sample",
              label: "Style",
              pageRole: null,
            },
          },
        });
        await ok("index", {
          mutation: await mutation(),
          entry: {
            type: "artifact",
            subjectId: "style-sample",
            artifactId: "reference",
            kind: "reference",
          },
        });
        const story = (await db
          .collection("bookletRevisions")
          .findOne({ _id: revisionId as never }))!;
        const sources = [identity(story as never), identity(style as never)];
        const admission = {
          mutation: await mutation(),
          operationId: "image-op",
          artifactId: "reference",
          sources,
        };
        assert.deepEqual(
          await ok("begin_generation", admission),
          await ok("begin_generation", admission),
        );
        assert.deepEqual(
          JSON.parse(
            Buffer.from(
              (
                await call("sources", {
                  kind: "generation",
                  recordId: "image-op",
                })
              ).structuredContent.data,
              "base64",
            ).toString(),
          ),
          [],
        );
        const bytes = await sharp({
          create: { width: 8, height: 8, channels: 3, background: "red" },
        })
          .png()
          .toBuffer();
        const held = spyPartStore();
        setTransferPartStore(held.store);
        const transferId = await upload(bytes, "image");
        assert.ok(held.keys.size > 0);
        const args = {
          transferId,
          operationId: "image-op",
          outputKey: "original",
          mime: "image/png",
        };
        const asset = await ok("retain_original", args);
        assert.equal(held.keys.size, 0);
        const readsBefore = held.spy.gets;
        assert.deepEqual(await ok("retain_original", args), asset);
        assert.equal(held.spy.gets, readsBefore);
        setTransferPartStore(undefined);
        const ref = { assetId: asset.id, sha256: asset.sha256 };
        const image = await save(
          "reference",
          {
            kind: "reference",
            description: "Style",
            requiredFeatures: [],
            asset: ref,
          },
          "image-op",
          sources,
          [ref],
        );
        assert.deepEqual(
          Buffer.from(
            (
              await call("read_document", {
                kind: "asset",
                recordId: asset.id,
                offset: 0,
              })
            ).structuredContent.data,
            "base64",
          ),
          bytes,
        );
        const inputs = JSON.parse(
          Buffer.from(
            (
              await call("sources", {
                kind: "reviewer",
                recordId: image._id,
              })
            ).structuredContent.data,
            "base64",
          ).toString(),
        );
        assert.equal(inputs.original.id, asset.id);
        const policy = {
          id: "visual",
          revision: 1,
          publicationId: "reviewer-published",
        };
        const review = {
          schemaVersion: 1,
          id: "review",
          productionId: "production",
          operationId: "review-op",
          target: identity(image as never),
          asset: ref,
          sources,
          policy,
          disposition: "pass",
          findings: [],
          evidenceIds: ["review-output"],
          createdAt: new Date().toISOString(),
        };
        const out = await retainEvidence(db, "owner", {
          id: "review-output",
          operationId: "review-op",
          runId: "logical",
          kind: "output",
          payload: review,
        });
        const input = await retainEvidence(db, "owner", {
          id: "review-input",
          operationId: "review-op",
          runId: "logical",
          kind: "input",
          payload: { target: review.target, asset: ref, sources },
        });
        await recordMeasurement(db, "owner", {
          schemaVersion: 1,
          id: "review-measurement",
          operationId: "review-op",
          runId: "logical",
          provider: "fake",
          model: "visual",
          requestId: "observed",
          workflowRunId: "observed",
          publicationId: policy.publicationId,
          parentMeasurementId: null,
          scope: "call",
          authority: "adapter",
          usage: { inputTokens: null, outputTokens: null, additional: [] },
          reportedCost: null,
          estimatedCost: null,
          queuedAt: null,
          startedAt: null,
          completedAt: null,
          elapsedMs: null,
          providerDurationMs: null,
          outcome: "succeeded",
          evidence: [input, out],
        });
        await denied("record_quality", {
          evidenceId: "review-output",
          measurementId: "review-measurement",
        });
        await db.collection("bookletWorkflowPolicies").insertOne({
          profileId: cfg.executionProfileId,
          profileRevision: cfg.executionProfileRevision,
          orchestratorId: "booklet",
          configurationRevision: 1,
          reviewer: policy,
        });
        assert.equal(
          (
            await ok("record_quality", {
              evidenceId: "review-output",
              measurementId: "review-measurement",
            })
          ).disposition,
          "pass",
        );
        await approve(image as never);
        await denied("reconcile_generation", {
          operationId: "image-op",
          measurementId: "review-measurement",
        });
      },
    );
    await t.test(
      "concurrent transfer reservations obey the finite production budget",
      async () => {
        const p = await db
          .collection("bookletProductions")
          .findOne({ _id: "production" as never });
        const limits = p!.creativeConfigSnapshot.execution;
        const budget =
          limits.maxImageCalls * 64 * 1024 * 1024 +
          limits.maxTextCalls * 4 * 1024 * 1024;
        await db
          .collection("bookletMcpTransferBudgets")
          .updateOne(
            { productionId: "production" },
            { $set: { bytes: budget - 1 } },
          );
        const replies = await Promise.all(
          ["limit-a", "limit-b"].map((key) =>
            call("transfer", {
              action: {
                type: "open",
                key,
                kind: "revision",
                bytes: 1,
                sha256: sha("x"),
              },
            }),
          ),
        );
        assert.equal(replies.filter((r) => !r.isError).length, 1);
        assert.equal(
          (await db
            .collection("bookletMcpTransferBudgets")
            .findOne({ productionId: "production" }))!.bytes,
          budget,
        );
        await denied("transfer", {
          action: {
            type: "open",
            key: "large-evidence",
            kind: "evidence",
            bytes: 1024 * 1024 + 1,
            sha256: sha("x"),
          },
        });
      },
    );
    await t.test(
      "v2 tools preserve native Run scope, atomic receipts and complete typed reads",
      async (t) => {
        const v2Token = "v".repeat(43);
        const stored = await p();
        const production = productionV2Schema.parse({
          ...stored,
          _id: "production-v2",
          documentVersion: 2,
          orderId: "order-v2",
          lifecycleState: "in-progress",
          revisionChargeId: null,
          stageLocks: { story: null, style: null, references: null },
          version: 1,
          fenceCounter: 0,
          mutationLease: null,
          expiresAt: null,
          creationHash: fingerprint("v2-fixture"),
          imageChecks: 1,
          discardedImages: 0,
          checkpointVersion: 0,
          checkpoint: null,
          retryPolicy: { paidLlm: 2, paidImage: 0, nonPaid: 3 },
          subjects: [
            {
              id: "book-subject",
              kind: "book",
              label: "Book",
              pageRole: null,
              artifacts: [
                {
                  id: "story-v2",
                  kind: "manuscript",
                  currentRevisionId: null,
                  acceptedRevisionId: null,
                },
              ],
            },
          ],
        });
        await db
          .collection("bookletProductions")
          .insertOne(production as never);
        const order = await db
          .collection("consumptionOrders")
          .findOne({ _id: "order" as never });
        await db.collection("consumptionOrders").insertOne({
          ...order!,
          _id: "order-v2" as never,
          activeWorkflow: "flow-v2",
          value: {
            ...order!.value,
            id: "order-v2",
            targetId: production._id,
            state: "started",
            expiresAt: null,
          },
        });
        await db.collection("consumptionWorkflows").insertOne({
          _id: "flow-v2" as never,
          orderId: "order-v2",
          uid: "owner",
          state: "active",
          jobId: "run-v2",
        });
        await db.collection("aiJobs").insertOne({
          _id: "run-v2" as never,
          uid: "owner",
          authTime: 1,
          status: "running",
          cancelRequested: false,
          runId: "native-v2",
          execution: { status: "running" },
          consumption: { orderId: "order-v2", workflowId: "flow-v2" },
          run: {
            logicalId: "logical-v2",
            configurationRevision: 1,
            orchestrator: { id: "booklet-v2", responseMode: "raw-v1" },
            target: {
              adapter: "booklet",
              version: "2",
              kind: "booklet-production",
              id: production._id,
            },
          },
        });
        await db.collection("runCapabilities").insertOne({
          _id: sha(v2Token) as never,
          uid: "owner",
          jobId: "run-v2",
          clientId: "fixture",
          operations: bookletMcpToolsV2.map((tool) => tool.name),
          expiresAt: new Date(Date.now() + 300000),
        });
        const invoke = async (
          name: string,
          request: unknown,
          token = v2Token,
          limits = mcpLimitsSchema.parse({
            requestBytes: 2 * 1024 * 1024,
            toolResultBytes: 256 * 1024,
            responseBytes: 1024 * 1024,
          }),
        ) => {
          const response = await rawCall(
            "tools/call",
            {
              name: "booklet_" + name + "_v2",
              arguments: {
                runContext: token,
                request:
                  typeof request === "string"
                    ? request
                    : JSON.stringify(request),
              },
            },
            serviceToken,
            limits,
          );
          assert.equal(response.status, 200);
          return (await response.json()).result;
        };
        const successful = async (name: string, request: unknown) => {
          const response = await invoke(name, request);
          assert.notEqual(response.isError, true, JSON.stringify(response));
          assert.ok(!JSON.stringify(response).includes(v2Token));
          return response.structuredContent.result;
        };
        const checkpoint = {
          expectedVersion: 0,
          fence: 0,
          state: { pending: { callId: "call-v2" } },
        };
        assert.equal(
          (await invoke("checkpoint", checkpoint, runToken)).isError,
          true,
        );
        assert.equal(
          (await invoke("checkpoint", "invalid JSON")).isError,
          true,
        );
        assert.equal(
          (await invoke("checkpoint", { ...checkpoint, ownerId: "other" }))
            .isError,
          true,
        );
        const saved = await successful("checkpoint", checkpoint);
        assert.equal(saved.checkpointVersion, 1);
        assert.equal(saved.fence, 1);
        assert.deepEqual(await successful("checkpoint", checkpoint), saved);
        const savedCheckpoint = await successful("read_document", {
          kind: "checkpoint",
          id: production._id,
        });
        assert.equal(savedCheckpoint.complete, true);
        assert.deepEqual(savedCheckpoint.value, {
          checkpointVersion: 1,
          state: checkpoint.state,
        });
        assert.equal(
          (
            await invoke("read_document", {
              kind: "checkpoint",
              id: "foreign-production",
            })
          ).isError,
          true,
        );
        const childRequest = {
          contractVersion: 2,
          invocationId: "invocation-v2",
          callId: "call-v2",
          service: "manuscript",
          operation: "write",
          intent: "create",
          items: [
            {
              itemId: "item-v2",
              targetId: "book-subject",
              input: { instruction: "Write the story." },
            },
          ],
          sources: [],
          references: [],
          constraints: {},
        };
        const registration = {
          action: "register",
          fence: saved.fence,
          childRequest,
          targets: ["story-v2"],
          requestHash: fingerprint(childRequest),
        };
        const leakedRequest = {
          ...childRequest,
          items: [
            {
              ...childRequest.items[0],
              input: {
                instruction: "A literal private capability: " + v2Token,
              },
            },
          ],
        };
        const rejectedSecret = await invoke("begin_work", {
          ...registration,
          childRequest: leakedRequest,
          requestHash: fingerprint(leakedRequest),
        });
        assert.equal(rejectedSecret.isError, true);
        assert.ok(!JSON.stringify(rejectedSecret).includes(v2Token));
        // Refusals name their fixed reason, so the Manager can correct a request (#64).
        assert.match(
          JSON.stringify(rejectedSecret),
          /Request ID: [^"]+\. Reason: [A-Z]/,
        );
        const guessed = await invoke("index", {
          subjects: [{ localKey: "ryan", kind: "character", name: "Ryan" }],
          artifacts: [],
          fence: saved.fence,
        });
        assert.equal(guessed.isError, true);
        assert.match(JSON.stringify(guessed), /Reason: subjects\.0/);
        // Staging Run 6b: work for an artifact the Manager never indexed says to index it.
        const unindexed = await invoke("begin_work", {
          ...registration,
          targets: ["story-outline-v2"],
        });
        assert.equal(unindexed.isError, true);
        assert.match(
          JSON.stringify(unindexed),
          /Index that artifact first, then send the work: a registration target is not in the production index/,
        );
        const registered = await successful("begin_work", registration);
        assert.deepEqual(registered, {
          callId: "call-v2",
          requestHash: registration.requestHash,
          status: "registered",
          fence: 2,
          // The completed request the Manager dispatches next.
          childRequest,
        });
        assert.deepEqual(
          await successful("begin_work", registration),
          registered,
        );
        // A Manager that lost the completed request recalls it read-only; the fence does not move.
        assert.deepEqual(
          await successful("begin_work", {
            action: "recall",
            callId: "call-v2",
            fence: 2,
          }),
          registered,
        );
        assert.equal(
          (
            await invoke("begin_work", {
              action: "recall",
              callId: "unknown-call",
              fence: 2,
            })
          ).isError,
          true,
        );
        assert.deepEqual(await successful("checkpoint", checkpoint), saved);
        assert.equal(
          await db
            .collection("bookletWork")
            .countDocuments({ productionId: production._id }),
          1,
        );
        assert.equal(
          (await db
            .collection("bookletProductions")
            .findOne({ _id: production._id as never }))!.mutationLease,
          null,
        );
        assert.equal(
          (
            await invoke("begin_work", {
              action: "dispatch",
              callId: "call-v2",
              requestHash: registration.requestHash,
              fence: 2,
            })
          ).isError,
          true,
        );
        assert.equal(
          (
            await invoke("checkpoint", {
              expectedVersion: 1,
              fence: 0,
              state: null,
            })
          ).isError,
          true,
        );
        const work = await successful("read_document", {
          kind: "work",
          id: "call-v2",
        });
        assert.equal(work.type, "value");
        assert.equal(work.complete, true);
        assert.equal(work.value.callId, "call-v2");
        assert.deepEqual(work.value.requestPayload, childRequest);
        assert.equal(work.value.ownerId, undefined);
        const productionRead = await successful("read_document", {
          kind: "production",
          id: production._id,
        });
        assert.equal(productionRead.complete, true);
        assert.deepEqual(productionRead.value.brief, production.brief);
        assert.equal(productionRead.value.productionId, production._id);
        for (const field of [
          "ownerId",
          "orderId",
          "mutationLease",
          "checkpoint",
          "creationHash",
        ])
          assert.equal(productionRead.value[field], undefined);
        assert.equal(
          (
            await invoke("read_document", {
              kind: "production",
              id: "foreign-production",
            })
          ).isError,
          true,
        );
        assert.equal((await invoke("context", {})).isError, true);
        const configured = suiteFixture();
        await db.collection("aiJobs").updateOne(
          { _id: "run-v2" as never },
          {
            $set: {
              "run.orchestrator.workflowId": configured.workflowId,
            },
          },
        );
        const bindingRow = {
          profileId: production.creativeConfigSnapshot.executionProfileId,
          profileRevision:
            production.creativeConfigSnapshot.executionProfileRevision,
          orchestratorId: "booklet-v2",
          configurationRevision: 1,
          suite: configured.suite,
          managerGraph: configured.graph,
          reviewer: {
            id: "review-policy-v2",
            revision: 1,
            publicationId:
              configured.suite.children["quality-reviewer"].workflowId,
          },
        };
        await db.collection("bookletWorkflowPolicies").insertOne(bindingRow);
        await assert.rejects(
          db.collection("bookletWorkflowPolicies").insertOne({
            ...bindingRow,
            _id: "duplicate-booklet-policy" as never,
          }),
          /E11000/,
        ); // The existing unique index prevents ambiguous policy selection.
        clearWorkerAccountCache();
        const accountChecks = getUser.mock.callCount();
        const facts = await successful("context", {});
        // Indexed identities stay visible after lastResult changes (#64).
        const indexed = await db
          .collection("bookletProductions")
          .findOne({ _id: production._id as never });
        assert.equal(facts.indexComplete, true);
        assert.deepEqual(
          facts.index.map((subject: { id: string }) => subject.id),
          indexed!.subjects.map((subject: { id: string }) => subject.id),
        );
        assert.deepEqual(Object.keys(facts.index[0]).sort(), [
          "artifacts",
          "id",
          "kind",
          "label",
          "pageRole",
        ]);
        // The handler's authorization is reused, and the account lookup is cached (#64).
        assert.equal(getUser.mock.callCount() - accountChecks, 1);
        await successful("context", {});
        assert.equal(getUser.mock.callCount() - accountChecks, 1);
        // Each context section reports its time, so a timed-out call shows the section still running.
        const phaseNames: string[] = [];
        const noted: { productionId?: string; turn?: number }[] = [];
        const contextTool = bookletMcpToolsV2.find(
          (tool) => tool.name === "booklet_context_v2",
        )!;
        await contextTool.run(
          { runContext: v2Token, request: "{}" },
          {
            clientId: "fixture",
            appName: "fixture",
            requestId: "phase-check",
            signal: new AbortController().signal,
            phase: (name, ms) => {
              assert.ok(ms >= 0);
              phaseNames.push(name);
            },
            note: (fields) => {
              noted.push(fields);
            },
          },
        );
        // The call's runtime record names its production and Manager turn (#64).
        assert.deepEqual(noted, [
          { productionId: production._id },
          { turn: 0 },
        ]);
        // scopeRead, suiteRead and boundsEvents are parts of scope, suite and bounds,
        // recorded first.
        assert.deepEqual(phaseNames, [
          "scopeRead",
          "scope",
          "suiteRead",
          "suite",
          "facts",
          "preflight",
          "corrections",
          "review",
          "usage",
          "costs",
          "boundsEvents",
          "bounds",
        ]);
        assert.equal(facts.productionId, production._id);
        assert.equal(facts.fence, registered.fence);
        assert.equal(facts.usage.canDispatch, true);
        assert.equal(facts.usage.workAttempts.paidLlm, 0);
        // The Manager's own reasoning rows never crowd specialist work out of the bounded facts.
        const specialist = await db
          .collection("bookletWork")
          .findOne({ productionId: production._id, callId: "call-v2" });
        const managerRow = {
          ...specialist!,
          _id: "manager-turn-row" as never,
          callId: "manager-turn",
          actionKey: "manager-turn-action",
          service: "manager",
          operation: "reason",
          createdAt: new Date(),
        };
        await db.collection("bookletWork").insertOne(managerRow);
        assert.deepEqual(
          (await successful("context", {})).work.map(
            (w: { callId: string }) => w.callId,
          ),
          ["call-v2"],
        );
        await db
          .collection("bookletWork")
          .deleteOne({ _id: "manager-turn-row" as never });
        await t.test(
          "native cost facts preserve unknowns and never add a Run summary to its nodes",
          async () => {
            const native = (
              id: string,
              scope: "node" | "execution",
              price: string | null,
              currency = "USD",
            ) => ({
              _id: fingerprint(["cost-fixture", id]) as never,
              uid: "owner",
              jobId: "run-v2",
              runId: "native-v2",
              id,
              scope,
              inputTokens: null,
              outputTokens: null,
              totalTokens: null,
              cost:
                price === null
                  ? null
                  : { amount: price, currency, source: "provider" },
              elapsedMs: null,
              provider: "fake",
              capability: "workflow",
              timestamp: new Date(),
            });
            const rows = [
              native("node-a", "node", "0.1"),
              native("node-b", "node", "0.2"),
              native("unknown", "node", null),
            ];
            await db.collection("aiUsage").insertMany(rows);
            let costs = (await successful("context", {})).usage.costs;
            assert.equal(costs.reportedSubtotal, "0.3");
            assert.equal(costs.unknownNativeRecords, 1);
            assert.equal(costs.complete, false);
            const summary = native("summary", "execution", "0.25");
            await db.collection("aiUsage").insertOne(summary);
            costs = (await successful("context", {})).usage.costs;
            assert.equal(costs.reportedSubtotal, "0.3");
            await db
              .collection("aiUsage")
              .updateOne(
                { _id: summary._id },
                { $set: { "cost.amount": "0.5" } },
              );
            assert.equal(
              (await successful("context", {})).usage.costs.reportedSubtotal,
              "0.5",
            );
            await db.collection("aiUsage").updateOne(
              { _id: summary._id },
              {
                $set: {
                  "cost.amount": String(
                    production.creativeConfigSnapshot.execution.spendingCeiling
                      .amountMinor,
                  ),
                },
              },
            );
            assert.equal(
              (await successful("context", {})).usage.costs.overCeiling,
              true,
            );
            assert.equal(
              (await successful("context", {})).usage.canDispatch,
              false,
            );
            const limited = await successful("context", {});
            assert.equal(
              (
                await invoke("begin_work", {
                  action: "dispatch",
                  callId: "call-v2",
                  requestHash: registration.requestHash,
                  fence: limited.fence,
                })
              ).isError,
              true,
            );
            assert.equal(
              (await db
                .collection("bookletWork")
                .findOne({ productionId: production._id, callId: "call-v2" }))!
                .status,
              "registered",
            );
            const foreign = {
              ...native("foreign", "execution", "999999999"),
              uid: "foreign-owner",
            };
            const other = native("other-currency", "node", "1", "EUR");
            await db.collection("aiUsage").insertMany([foreign, other]);
            await db.collection("aiUsage").deleteOne({ _id: summary._id });
            costs = (await successful("context", {})).usage.costs;
            assert.equal(costs.reportedSubtotal, "0.3");
            assert.equal(costs.otherCurrencyRecords, 1);
            const parent = await db
              .collection("aiJobs")
              .findOne({ _id: "run-v2" as never });
            const continuationId = "cost-continuation",
              unrelatedId = "cost-other-production";
            await db.collection("aiJobs").insertMany([
              {
                ...parent!,
                _id: continuationId as never,
                runId: "native-cost-continuation",
                status: "succeeded",
              },
              {
                ...parent!,
                _id: unrelatedId as never,
                run: {
                  ...parent!.run,
                  target: { ...parent!.run.target, id: "other-production" },
                },
              },
            ]);
            const continued = {
              ...native("continued", "execution", "0.4"),
              jobId: continuationId,
              runId: "native-cost-continuation",
            };
            const unrelated = {
              ...native("unrelated", "execution", "1000"),
              jobId: unrelatedId,
            };
            await db.collection("aiUsage").insertMany([continued, unrelated]);
            assert.equal(
              (await successful("context", {})).usage.costs.reportedSubtotal,
              "0.7",
            );
            // Totals stay exact to 18 decimal places across many rows (#64: summed in MongoDB).
            const precise = Array.from({ length: 30 }, (_, i) => ({
              ...native(`precise-${i}`, "node", "0.000000000000000001"),
              jobId: continuationId,
            }));
            const malformed = [
              {
                ...native("malformed-text", "node", "1e-3"),
                jobId: continuationId,
              },
              {
                ...native("malformed-newline", "node", "1.5\n"),
                jobId: continuationId,
              },
              {
                ...native("malformed-number", "node", null),
                jobId: continuationId,
                cost: { amount: 0.5, currency: "USD", source: "provider" },
              },
            ];
            await db.collection("aiUsage").deleteOne({ _id: continued._id });
            await db
              .collection("aiUsage")
              .insertMany([...precise, ...malformed]);
            costs = (await successful("context", {})).usage.costs;
            assert.equal(costs.reportedSubtotal, "0.30000000000000003");
            assert.equal(costs.unknownNativeRecords, 4);
            await db.collection("aiUsage").deleteMany({
              _id: { $in: [...precise, ...malformed].map((row) => row._id) },
            });
            // Totals beyond the 64-bit range stay exact and over the ceiling instead of failing context.
            const huge = {
              ...native("huge", "node", "100000000000000000000.5"),
              jobId: continuationId,
            };
            await db.collection("aiUsage").insertOne(huge);
            costs = (await successful("context", {})).usage.costs;
            assert.equal(costs.reportedSubtotal, "100000000000000000000.8");
            assert.equal(costs.overCeiling, true);
            await db.collection("aiUsage").deleteOne({ _id: huge._id });
            await db
              .collection("aiUsage")
              .deleteMany({ _id: { $in: [continued._id, unrelated._id] } });
            await db.collection("aiJobs").deleteMany({
              _id: { $in: [continuationId, unrelatedId] as never[] },
            });
            await db.collection("aiUsage").deleteMany({
              _id: { $in: [...rows, foreign, other].map((row) => row._id) },
            });
          },
        );
        await t.test(
          "native execution bounds count unique steps and survive activity cleanup",
          async () => {
            const event = (
              id: string,
              native: string,
              elapsedMs: number,
              uid = "owner",
            ) => ({
              // Live events carry their Run's logical ID, which selects the owner's event index.
              _id: ("bounds-" + id) as never,
              uid,
              jobId: "run-v2",
              logicalId: "logical-v2",
              event: { type: "stage", id: native, elapsedMs },
            });
            const events = [
              event("start", "node-1", 0),
              event("finish", "node-1", 500),
              event("second", "node-2", 750),
              event("foreign", "foreign-node", 999999, "foreign"),
            ];
            await db.collection("runEvents").insertMany(events);
            const usage = [
              {
                _id: "bounds-summary" as never,
                uid: "owner",
                jobId: "run-v2",
                id: "native-v2",
                scope: "execution",
                elapsedMs: 3000,
                cost: null,
              },
              ...["node-1", "node-2"].map((id) => ({
                _id: ("bounds-" + id) as never,
                uid: "owner",
                jobId: "run-v2",
                id,
                scope: "node",
                elapsedMs: null,
                cost: null,
              })),
            ];
            await db.collection("aiUsage").insertMany(usage);
            let current = await successful("context", {});
            assert.equal(current.usage.execution.steps, 2);
            assert.equal(current.usage.execution.reportedElapsedMs, 3000);
            // Dify's loop stays open while the book waits for the creator: 18 hours for
            // 105 seconds of work closed a book for good (staging 2026-12-27).
            const waited = {
              _id: "bounds-loop" as never,
              uid: "owner",
              jobId: "run-v2",
              id: "node-1",
              scope: "node",
              elapsedMs: 65_554_000,
              cost: null,
            };
            await db.collection("aiUsage").insertOne(waited);
            current = await successful("context", {});
            assert.equal(current.usage.execution.reportedElapsedMs, 3000);
            assert.equal(current.usage.canDispatch, true);
            await db.collection("aiUsage").deleteOne({ _id: waited._id });
            await db
              .collection("aiUsage")
              .updateOne(
                { _id: "bounds-summary" as never },
                { $set: { elapsedMs: null } },
              );
            assert.equal(
              (await successful("context", {})).usage.execution
                .reportedElapsedMs,
              750,
            );
            await db
              .collection("aiUsage")
              .updateOne(
                { _id: "bounds-summary" as never },
                { $set: { elapsedMs: 3000 } },
              );
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "creativeConfigSnapshot.execution.maxWorkflowSteps": 2,
                },
              },
            );
            current = await successful("context", {});
            assert.equal(current.usage.canDispatch, false);
            const dispatch = {
              action: "dispatch",
              callId: "call-v2",
              requestHash: registration.requestHash,
              fence: current.fence,
            };
            assert.equal((await invoke("begin_work", dispatch)).isError, true);
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "creativeConfigSnapshot.execution.maxWorkflowSteps":
                    production.creativeConfigSnapshot.execution
                      .maxWorkflowSteps,
                  "creativeConfigSnapshot.execution.maxElapsedSeconds": 2,
                },
              },
            );
            assert.equal(
              (await successful("context", {})).usage.canDispatch,
              false,
            );
            assert.equal((await invoke("begin_work", dispatch)).isError, true);
            await db
              .collection("runEvents")
              .deleteMany({ _id: { $in: events.map((row) => row._id) } });
            current = await successful("context", {});
            assert.equal(current.usage.execution.steps, 2);
            assert.equal(current.usage.execution.reportedElapsedMs, 3000);
            assert.equal(current.fence, facts.fence);
            assert.equal(current.work[0].status, "registered");
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "creativeConfigSnapshot.execution.maxElapsedSeconds":
                    production.creativeConfigSnapshot.execution
                      .maxElapsedSeconds,
                },
              },
            );
            await db
              .collection("aiUsage")
              .deleteMany({ _id: { $in: usage.map((row) => row._id) } });
          },
        );
        await t.test(
          "native execution bounds count steps with invalid elapsed times but add no time",
          async () => {
            const before = (await successful("context", {})).usage.execution;
            assert.equal(before.reportedElapsedMs, null);
            const rows = [
              {
                _id: "invalid-negative" as never,
                uid: "owner",
                jobId: "run-v2",
                logicalId: "logical-v2",
                event: { type: "stage", id: "node-a", elapsedMs: -5 },
              },
              {
                _id: "invalid-text" as never,
                uid: "owner",
                jobId: "run-v2",
                logicalId: "logical-v2",
                event: { type: "stage", id: "node-b", elapsedMs: "slow" },
              },
              {
                _id: "valid-b" as never,
                uid: "owner",
                jobId: "run-v2",
                logicalId: "logical-v2",
                event: { type: "stage", id: "node-b", elapsedMs: 40 },
              },
              {
                _id: "invalid-infinite" as never,
                uid: "owner",
                jobId: "run-v2",
                logicalId: "logical-v2",
                event: { type: "stage", id: "node-b", elapsedMs: Infinity },
              },
              {
                _id: "invalid-nan" as never,
                uid: "owner",
                jobId: "run-v2",
                logicalId: "logical-v2",
                event: { type: "stage", id: "node-a", elapsedMs: NaN },
              },
              // A stage without a node ID still counts once.
              {
                _id: "missing-id" as never,
                uid: "owner",
                jobId: "run-v2",
                logicalId: "logical-v2",
                event: { type: "stage", elapsedMs: 7 },
              },
            ];
            await db.collection("runEvents").insertMany(rows);
            // Node usage for an existing step adds no step; for a new one it does.
            const usage = [
              {
                _id: "invalid-usage-a" as never,
                uid: "owner",
                jobId: "run-v2",
                id: "node-a",
                scope: "node",
                elapsedMs: null,
                cost: null,
              },
              {
                _id: "invalid-usage-c" as never,
                uid: "owner",
                jobId: "run-v2",
                id: "node-c",
                scope: "node",
                elapsedMs: -1,
                cost: null,
              },
            ];
            await db.collection("aiUsage").insertMany(usage);
            const after = (await successful("context", {})).usage.execution;
            assert.equal(after.steps, before.steps + 4);
            // Only the valid 40 ms counts; invalid and infinite times add nothing.
            assert.equal(after.reportedElapsedMs, 40);
            await db
              .collection("runEvents")
              .deleteMany({ _id: { $in: rows.map((row) => row._id) } });
            await db
              .collection("aiUsage")
              .deleteMany({ _id: { $in: usage.map((row) => row._id) } });
          },
        );
        assert.equal(facts.work[0].callId, "call-v2");
        assert.equal(facts.work[0].resultAvailable, false);
        // Each work row names its targets, so the Manager never pairs work with the wrong subject.
        assert.deepEqual(facts.work[0].targetIds, ["story-v2"]);
        assert.equal(facts.reviewerBinding, bindingRow.reviewer.publicationId);
        for (const key of [
          "ownerId",
          "orderId",
          "secret",
          "managerGraph",
          "suite",
        ])
          assert.equal(facts[key], undefined);
        await db
          .collection("bookletWorkflowPolicies")
          .updateOne(
            { orchestratorId: "booklet-v2" },
            { $set: { "reviewer.publicationId": randomUUID() } },
          );
        assert.equal((await invoke("context", {})).isError, true);
        assert.equal(
          (
            await invoke("begin_work", {
              action: "dispatch",
              callId: "call-v2",
              requestHash: registration.requestHash,
              fence: facts.fence,
            })
          ).isError,
          true,
        );
        await db
          .collection("bookletWorkflowPolicies")
          .updateOne(
            { orchestratorId: "booklet-v2" },
            { $set: { reviewer: bindingRow.reviewer } },
          );
        const duplicateBindingId = randomUUID();
        await assert.rejects(
          db
            .collection("bookletWorkflowPolicies")
            .insertOne({ ...bindingRow, _id: duplicateBindingId as never }),
          /E11000/,
        );
        await t.test(
          "context keeps old pending work and histories navigate beyond summary limits",
          async () => {
            const original = await db.collection("bookletWork").findOne({
              ownerId: "owner",
              productionId: production._id,
              callId: "call-v2",
            });
            const before = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const rows = Array.from({ length: 25 }, (_, i) => ({
              ...original!,
              _id: fingerprint(["context-history", i]) as never,
              callId: "history-" + i,
              actionKey: fingerprint(["context-action", i]),
              createdAt: new Date(Date.now() + 1000 + i),
            }));
            await db.collection("bookletWork").insertMany(rows);
            await db
              .collection("bookletWork")
              .updateMany(
                { _id: { $in: rows.slice(0, 20).map((row) => row._id) } },
                { $set: { status: "unknown" } },
              );
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  checkpoint: {
                    pending: { callId: "call-v2", action: "manuscript" },
                  },
                },
              },
            );
            const context = await successful("context", {});
            assert.equal(context.workComplete, false);
            assert.equal(context.usage.workAttempts.paidLlm, 20);
            assert.equal(context.usage.workAttempts.unresolved, 20);
            assert.equal(context.usage.workAttempts.managerTurns, 0);
            assert.equal(context.usage.canReason, true);
            // Manager reasoning has its own bound and leaves the specialist text-call count alone (#64).
            const turns = Array.from({ length: 3 }, (_, i) => ({
              ...original!,
              _id: fingerprint(["manager-turn", i]) as never,
              callId: "manager-turn-" + i,
              service: "manager",
              operation: "reason",
              status: "succeeded",
              actionKey: fingerprint(["manager-turn-action", i]),
              createdAt: new Date(Date.now() + 2000 + i),
            }));
            await db.collection("bookletWork").insertMany(turns);
            const counted = await successful("context", {});
            assert.equal(counted.usage.workAttempts.paidLlm, 20);
            assert.equal(counted.usage.workAttempts.managerTurns, 3);
            assert.equal(counted.usage.managerTurnLimit, 200);
            assert.equal(counted.usage.canReason, true);
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "creativeConfigSnapshot.execution.maxManagerTurns": 3,
                },
              },
            );
            const bounded = await successful("context", {});
            assert.equal(bounded.usage.canReason, false);
            assert.equal(bounded.usage.canDispatch, counted.usage.canDispatch);
            assert.equal(bounded.usage.reason, "manager_turn_bound_reached");
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $unset: {
                  "creativeConfigSnapshot.execution.maxManagerTurns": "",
                },
              },
            );
            await db
              .collection("bookletWork")
              .deleteMany({ _id: { $in: turns.map((row) => row._id) } });
            assert.equal(context.work[0].callId, "call-v2");
            assert.equal(context.workHistoryDocument.kind, "work_history");
            assert.ok(Buffer.byteLength(JSON.stringify(context)) < 65536);
            const first = await successful(
              "read_document",
              context.workHistoryDocument,
            );
            assert.equal(first.items.length, 20);
            assert.equal(first.complete, false);
            const second = await successful("read_document", {
              ...context.workHistoryDocument,
              cursor: first.cursor,
            });
            assert.equal(second.cursor, null);
            const calls = [...first.items, ...second.items].map(
              (item: { callId: string }) => item.callId,
            );
            assert.equal(calls.length, 26);
            assert.equal(new Set(calls).size, 26);
            const correction = await successful("read_document", {
              kind: "correction",
              id: original!.correctionRootId,
            });
            assert.equal(correction.complete, true);
            assert.equal(correction.value.rootId, original!.correctionRootId);
            assert.equal(
              (
                await invoke("read_document", {
                  kind: "work_history",
                  id: "foreign-production",
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("read_document", {
                  kind: "assessment_history",
                  id: production._id,
                  cursor: first.cursor,
                })
              ).isError,
              true,
            );
            const late = {
              ...rows[0],
              _id: fingerprint("late-reason-observation") as never,
              callId: "late-history",
              actionKey: fingerprint("late-reason-action"),
            };
            await db.collection("bookletWork").insertOne(late);
            assert.equal(
              (
                await invoke("read_document", {
                  ...context.workHistoryDocument,
                  cursor: first.cursor,
                })
              ).isError,
              true,
            );
            await db.collection("bookletWork").deleteOne({ _id: late._id });
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: production._id as never },
                { $inc: { version: 1 } },
              );
            assert.equal(
              (
                await invoke("read_document", {
                  ...context.workHistoryDocument,
                  cursor: first.cursor,
                })
              ).isError,
              true,
            );
            const largeCheckpoint = { keep: "x".repeat(64000) };
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: production._id as never },
                { $set: { checkpoint: largeCheckpoint } },
              );
            const largeContext = await successful("context", {});
            assert.deepEqual(largeContext.checkpoint, largeCheckpoint);
            assert.ok(Buffer.byteLength(JSON.stringify(largeContext)) > 65536);
            assert.ok(Buffer.byteLength(JSON.stringify(largeContext)) < 131072);
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  version: before!.version,
                  checkpoint: before!.checkpoint,
                },
              },
            );
            await db
              .collection("bookletWork")
              .deleteMany({ _id: { $in: rows.map((row) => row._id) } });
            const empty = await successful("read_document", {
              kind: "assessment_history",
              id: production._id,
            });
            assert.equal(empty.complete, true);
            assert.deepEqual(empty.items, []);
          },
        );
        const pendingWork = await successful("reconcile_work", {
          callId: "call-v2",
        });
        assert.equal(pendingWork.status, "registered");
        assert.equal(pendingWork.resultAvailable, false);
        assert.equal(pendingWork.retryable, false);
        assert.equal(
          (
            await invoke("reconcile_work", {
              callId: "call-v2",
              executionLocator: { runId: "forged" },
            })
          ).isError,
          true,
        );
        await t.test(
          "v2 diagnostic evidence is redacted, keyed, replay-safe and grants no authority",
          async () => {
            const before = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const request = {
              key: "manager:attempt-1",
              content: {
                note: "retry",
                apiKey: "hidden-value",
                nested: ["Bearer abc.def"],
              },
            };
            const receipt = await successful("record_evidence", request);
            assert.equal(receipt.kind, "trace");
            assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
            assert.deepEqual(
              await successful("record_evidence", request),
              receipt,
            );
            const stored = JSON.stringify(
              await readEvidence(db, "owner", receipt.id),
            );
            assert.ok(stored.includes("retry"));
            assert.ok(
              !stored.includes("hidden-value") && !stored.includes("abc.def"),
            );
            assert.equal(
              (
                await invoke("record_evidence", {
                  ...request,
                  content: { note: "changed" },
                })
              ).isError,
              true,
            );
            assert.equal(
              (await invoke("record_evidence", { key: "bad key", content: {} }))
                .isError,
              true,
            );
            assert.equal(
              (
                await invoke("record_evidence", {
                  key: "k",
                  content: {},
                  extra: 1,
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("record_evidence", {
                  key: "secret",
                  content: { text: v2Token },
                })
              ).isError,
              true,
            );
            const after = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(after!.fenceCounter, before!.fenceCounter);
            // A later logical Run on the same production records its own diagnostics.
            await db
              .collection("aiJobs")
              .updateOne(
                { _id: "run-v2" as never },
                { $set: { "run.logicalId": "logical-v2-next" } },
              );
            try {
              const next = await successful("record_evidence", request);
              assert.notEqual(next.id, receipt.id);
            } finally {
              await db
                .collection("aiJobs")
                .updateOne(
                  { _id: "run-v2" as never },
                  { $set: { "run.logicalId": "logical-v2" } },
                );
            }
          },
        );
        await t.test(
          "v2 transfer resumes immutable chunks without altering the production fence",
          async () => {
            const content = Buffer.from(
              JSON.stringify({
                text: "exact e\u0301 \ud83d\ude00\n".repeat(1600),
              }),
            );
            const metadata = {
              action: "open",
              key: "large-v2-revision",
              kind: "revision",
              bytes: content.length,
              sha256: sha(content),
            };
            const opened = await successful("transfer", metadata);
            assert.deepEqual(await successful("transfer", metadata), opened);
            const store = bookletTransfers(
              db,
              { uid: "owner", authTime: 1 },
              production._id,
              2,
            );
            await assert.rejects(
              store.read(
                opened.transferId,
                "revision",
                AbortSignal.timeout(5000),
              ),
              /incomplete/,
            );
            for (let i = 0; i < opened.parts; i++) {
              const part = {
                action: "part",
                transferId: opened.transferId,
                index: i,
                data: content
                  .subarray(i * opened.chunkBytes, (i + 1) * opened.chunkBytes)
                  .toString("base64"),
              };
              const saved = await successful("transfer", part);
              assert.deepEqual(await successful("transfer", part), saved);
            }
            assert.deepEqual(
              await store.read(
                opened.transferId,
                "revision",
                AbortSignal.timeout(5000),
              ),
              content,
            );
            // Parts expire from the store while MongoDB keeps the metadata: the
            // read says to send again, and resending restores the transfer.
            let clock = Date.now();
            setTransferPartStore(memoryPartStore(() => clock));
            try {
              for (let i = 0; i < opened.parts; i++)
                await successful("transfer", {
                  action: "part",
                  transferId: opened.transferId,
                  index: i,
                  data: content
                    .subarray(
                      i * opened.chunkBytes,
                      (i + 1) * opened.chunkBytes,
                    )
                    .toString("base64"),
                });
              clock += 3 * 60 * 60 * 1000;
              await assert.rejects(
                store.read(
                  opened.transferId,
                  "revision",
                  AbortSignal.timeout(5000),
                ),
                /expired or are missing; send the transfer again/,
              );
              for (let i = 0; i < opened.parts; i++)
                await successful("transfer", {
                  action: "part",
                  transferId: opened.transferId,
                  index: i,
                  data: content
                    .subarray(
                      i * opened.chunkBytes,
                      (i + 1) * opened.chunkBytes,
                    )
                    .toString("base64"),
                });
              assert.deepEqual(
                await store.read(
                  opened.transferId,
                  "revision",
                  AbortSignal.timeout(5000),
                ),
                content,
              );
              assert.equal(
                await db.collection("bookletMcpTransferParts").countDocuments({
                  transferId: opened.transferId,
                  data: { $exists: true },
                }),
                0,
              );
            } finally {
              setTransferPartStore(undefined);
            }
            assert.equal(
              (
                await invoke("transfer", {
                  ...metadata,
                  sha256: "a".repeat(64),
                })
              ).isError,
              true,
            );
            assert.equal(
              (await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }))!.fenceCounter,
              2,
            );
            // Version selection is server-side and v1 remains strict.
            await assert.rejects(
              bookletTransfers(
                db,
                { uid: "owner", authTime: 1 },
                production._id,
              ).read(opened.transferId, "revision", AbortSignal.timeout(5000)),
            );
            const secretBytes = Buffer.from(
              "x".repeat(8175) + v2Token + "tail",
            );
            const hidden = await successful("transfer", {
              action: "open",
              key: "secret-v2-rejected",
              kind: "revision",
              bytes: secretBytes.length,
              sha256: sha(secretBytes),
            });
            await successful("transfer", {
              action: "part",
              transferId: hidden.transferId,
              index: 0,
              data: secretBytes
                .subarray(0, hidden.chunkBytes)
                .toString("base64"),
            });
            assert.equal(
              (
                await invoke("transfer", {
                  action: "part",
                  transferId: hidden.transferId,
                  index: 1,
                  data: secretBytes
                    .subarray(hidden.chunkBytes)
                    .toString("base64"),
                })
              ).isError,
              true,
            );
          },
        );
        const exactText =
          "\u0645\u0631\u062d\u0628\u0627 e\u0301 \ud83d\ude00\n".repeat(6000);
        const content = {
          kind: "manuscript",
          units: [
            {
              id: "unit-v2",
              texts: [{ id: "text-v2", kind: "narration", text: exactText }],
            },
          ],
        };
        const oldRevision = await db
          .collection("bookletRevisions")
          .findOne({ _id: revisionId as never });
        const revision = revisionV2Schema.parse({
          ...oldRevision,
          _id: "revision-v2",
          documentVersion: 2,
          productionId: production._id,
          artifactId: "story-v2",
          subjectId: "book-subject",
          kind: "manuscript",
          content,
          contentHash: fingerprint(content),
          sources: [],
          assets: [],
        });
        await db.collection("bookletRevisions").insertOne(revision as never);
        await t.test(
          "source binding rejects foreign or changed tuples and malformed original references",
          async () => {
            const source = {
              artifactId: revision.artifactId,
              revisionId: revision._id,
              contentHash: revision.contentHash,
            };
            const before = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.deepEqual(
              await successful("sources", {
                sources: [source],
                references: [],
              }),
              { references: [] },
            );
            for (const change of [
              { artifactId: "foreign" },
              { revisionId: revisionId },
              { contentHash: "a".repeat(64) },
            ])
              assert.equal(
                (
                  await invoke("sources", {
                    sources: [{ ...source, ...change }],
                    references: [],
                  })
                ).isError,
                true,
              );
            assert.equal(
              (
                await invoke("sources", {
                  sources: [],
                  references: [{ assetId: "image" }],
                })
              ).isError,
              true,
            );
            assert.deepEqual(
              await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }),
              before,
            );
          },
        );
        const documentRequest = { kind: "revision", id: revision._id };
        let section = await successful("read_document", documentRequest);
        assert.equal(section.complete, false);
        const rootCursor = section.sections.find(
          (part: { key: string }) => part.key === "content",
        ).cursor;
        for (const key of ["content", "units", 0, "texts", 0, "text"]) {
          const part = section.sections.find(
            (part: { key: string | number }) => part.key === key,
          );
          assert.equal(part.complete, false);
          section = await successful("read_document", {
            ...documentRequest,
            cursor: part.cursor,
          });
        }
        let retainedText = "";
        let expectedOffset = 0;
        for (;;) {
          assert.equal(section.type, "text");
          assert.equal(section.offset, expectedOffset);
          assert.equal(section.complete, false);
          assert.ok(Buffer.byteLength(JSON.stringify(section)) < 20 * 1024);
          retainedText += section.text;
          expectedOffset = section.end;
          if (!section.cursor) break;
          section = await successful("read_document", {
            ...documentRequest,
            cursor: section.cursor,
          });
        }
        assert.equal(retainedText, exactText);
        assert.equal(expectedOffset, [...exactText].length);
        assert.equal(
          (
            await invoke("read_document", {
              kind: "work",
              id: "call-v2",
              cursor: rootCursor,
            })
          ).isError,
          true,
        );
        assert.equal(
          (
            await invoke("read_document", {
              ...documentRequest,
              id: revisionId,
            })
          ).isError,
          true,
        );
        const tampered = JSON.parse(
          Buffer.from(rootCursor, "base64url").toString("utf8"),
        );
        tampered.path = ["__proto__"];
        assert.equal(
          (
            await invoke("read_document", {
              ...documentRequest,
              cursor: Buffer.from(JSON.stringify(tampered)).toString(
                "base64url",
              ),
            })
          ).isError,
          true,
        );
        const assessment = assessmentDocumentV2Schema.parse({
          _id: fingerprint("assessment-v2"),
          documentVersion: 2,
          ownerId: "owner",
          productionId: production._id,
          createdAt: new Date(),
          callId: "review-v2",
          policyBinding: "policy",
          reviewerBinding: "reviewer",
          complete: true,
          evidenceIds: ["evidence-v2"],
          assessment: {
            mode: "text",
            targetHash: revision.contentHash,
            requestHash: null,
            sources: [],
            coverage: { targetIds: ["story-v2"], referencePositions: [] },
            disposition: "pass",
            findings: [],
            limitations: [],
          },
        });
        await db
          .collection("bookletAssessments")
          .insertOne(assessment as never);
        const assessmentRead = await successful("read_document", {
          kind: "assessment",
          id: assessment._id,
        });
        assert.equal(assessmentRead.complete, true);
        assert.equal(
          assessmentRead.value.assessment.targetHash,
          revision.contentHash,
        );
        assert.equal(assessmentRead.value.ownerId, undefined);
        await db.collection("bookletWork").updateOne(
          { productionId: production._id, callId: "call-v2" },
          {
            $set: {
              evidenceIds: Array.from(
                { length: 1000 },
                (_, i) => "observed-evidence-" + i,
              ),
            },
          },
        );
        const changing = await successful("read_document", {
          kind: "work",
          id: "call-v2",
        });
        const changingCursor = changing.cursor;
        assert.ok(changingCursor);
        await db
          .collection("bookletWork")
          .updateOne(
            { productionId: production._id, callId: "call-v2" },
            { $addToSet: { evidenceIds: "later-observation" } },
          );
        assert.equal(
          (
            await invoke("read_document", {
              kind: "work",
              id: "call-v2",
              cursor: changingCursor,
            })
          ).isError,
          true,
        );
        assert.equal(
          (
            await invoke("read_document", {
              kind: "assessment",
              id: "foreign-assessment",
            })
          ).isError,
          true,
        );
        await t.test(
          "history pages pin immutable metadata and exclude later revisions",
          async () => {
            const smallContent = { kind: "manuscript", units: [] };
            await db.collection("bookletRevisions").insertMany(
              Array.from({ length: 25 }, (_, index) =>
                revisionV2Schema.parse({
                  ...revision,
                  _id: "history-v2-" + (index + 2),
                  ordinal: index + 2,
                  content: smallContent,
                  contentHash: fingerprint(smallContent),
                }),
              ) as never,
            );
            const firstPage = await successful("read_document", {
              kind: "history",
              id: "story-v2",
            });
            assert.equal(firstPage.items.length, 20);
            assert.equal(firstPage.snapshotOrdinal, 26);
            assert.equal(firstPage.complete, false);
            assert.ok(firstPage.cursor);
            assert.ok(
              firstPage.items.every(
                (item: Record<string, unknown>) =>
                  !Object.hasOwn(item, "content") &&
                  !Object.hasOwn(item, "ownerId"),
              ),
            );
            await db.collection("bookletRevisions").insertOne(
              revisionV2Schema.parse({
                ...revision,
                _id: "history-v2-27",
                ordinal: 27,
                content: smallContent,
                contentHash: fingerprint(smallContent),
              }) as never,
            );
            const lastPage = await successful("read_document", {
              kind: "history",
              id: "story-v2",
              cursor: firstPage.cursor,
            });
            assert.equal(lastPage.snapshotOrdinal, 26);
            assert.equal(lastPage.cursor, null);
            assert.equal(lastPage.complete, false);
            assert.deepEqual(
              [...firstPage.items, ...lastPage.items].map(
                (item: { ordinal: number }) => item.ordinal,
              ),
              Array.from({ length: 26 }, (_, index) => index + 1),
            );
            assert.equal(
              (
                await invoke("read_document", {
                  kind: "history",
                  id: "foreign-artifact",
                  cursor: firstPage.cursor,
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("read_document", {
                  kind: "revision",
                  id: revision._id,
                  cursor: firstPage.cursor,
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await successful("read_document", {
                  kind: "history",
                  id: "story-v2",
                })
              ).snapshotOrdinal,
              27,
            );
          },
        );
        await t.test(
          "index batches preserve identities, capacity and atomic rollback",
          async () => {
            const before = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const page = {
              id: "page-v2",
              kind: "page",
              label: "First page",
              pageRole: "story",
            };
            const spec = {
              subjectId: page.id,
              artifactId: "page-spec-v2",
              kind: "page-spec",
            };
            const invalid = {
              subjects: [page],
              artifacts: [
                spec,
                {
                  subjectId: page.id,
                  artifactId: "wrong-responsibility",
                  kind: "reference",
                },
              ],
              fence: before!.fenceCounter,
            };
            assert.equal((await invoke("index", invalid)).isError, true);
            assert.deepEqual(
              await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }),
              before,
            );
            const request = {
              subjects: [
                {
                  id: "book-subject",
                  kind: "book",
                  label: "Book",
                  pageRole: null,
                },
                page,
              ],
              artifacts: [
                {
                  subjectId: "book-subject",
                  artifactId: "story-v2",
                  kind: "manuscript",
                },
                spec,
              ],
              fence: before!.fenceCounter,
            };
            const indexed = await successful("index", request);
            assert.deepEqual(indexed, {
              subjects: {
                "book-subject": "book-subject",
                "page-v2": "page-v2",
              },
              artifacts: {
                "story-v2": "story-v2",
                "page-spec-v2": "page-spec-v2",
              },
              fence: before!.fenceCounter + 1,
            });
            assert.deepEqual(await successful("index", request), indexed);
            // A newly indexed artifact has no revision yet, so only context.index shows it (#64).
            const listed = (await successful("context", {})).index;
            const pageEntry = listed.find(
              (subject: { id: string }) => subject.id === "page-v2",
            );
            assert.deepEqual(pageEntry.artifacts, [
              {
                id: "page-spec-v2",
                kind: spec.kind,
                currentRevisionId: null,
                acceptedRevisionId: null,
              },
            ]);
            const added = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(added!.subjects.length, before!.subjects.length + 1);
            assert.deepEqual(added!.subjects[0], before!.subjects[0]);
            assert.equal(added!.mutationLease, null);
            const reused = await successful("index", {
              ...request,
              fence: indexed.fence,
            });
            const after = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.deepEqual(after!.subjects, added!.subjects);
            assert.equal(after!.version, added!.version + 1);
            assert.equal(
              (
                await invoke("index", {
                  subjects: [],
                  artifacts: [
                    {
                      subjectId: "book-subject",
                      artifactId: "new-candidate-id",
                      kind: "manuscript",
                    },
                  ],
                  fence: reused.fence,
                })
              ).isError,
              true,
            );
            const overCapacity = {
              subjects: Array.from(
                { length: production.creativeConfigSnapshot.storyPages + 1 },
                (_, index) => ({
                  id: "excess-page-" + index,
                  kind: "page",
                  label: "Page",
                  pageRole: "story",
                }),
              ),
              artifacts: [],
              fence: reused.fence,
            };
            assert.equal((await invoke("index", overCapacity)).isError, true);
            assert.equal(
              (
                await invoke("index", {
                  subjects: [],
                  artifacts: [
                    {
                      subjectId: page.id,
                      artifactId: "story-v2",
                      kind: "manuscript",
                    },
                  ],
                  fence: reused.fence,
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("index", {
                  subjects: [page, page],
                  artifacts: [],
                  fence: reused.fence,
                })
              ).isError,
              true,
            );
            assert.deepEqual(
              await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }),
              after,
            );
          },
        );
        await t.test(
          "retained large proposals publish through the v2 transfer and revision tools exactly once",
          async () => {
            const workflowId = configured.workflowId;
            const runCode = (
              id: string,
              args: Record<string, unknown>,
              role = "manager",
            ) => runNativeCode(role, id, args);

            const initial = await successful("context", {});
            const initialFacts = runCode("facts", {
              raw: { result: initial },
              execution_ready: "true",
            });
            assert.equal(initialFacts.route, "reason");
            const plan = runCode("guard", {
              context: initialFacts.context,
              decision: {
                action: "manuscript",
                request_json: JSON.stringify(childRequest),
                reason: "Write the selected manuscript",
              },
            });
            const intent = await successful(
              "checkpoint",
              JSON.parse(plan.checkpoint),
            );
            const ready = runCode("saved", {
              raw: { result: intent },
              context: initialFacts.context,
              request: plan.request,
              dispatch: plan.dispatch,
              action: "manuscript",
            });
            const originals = await successful(
              "sources",
              JSON.parse(plan.sources),
            );
            const child = runCode("bind-originals", {
              raw: { result: originals },
              request: ready.request,
              files: [],
            });
            const dispatchRequest = JSON.parse(ready.dispatch);
            const allowed = await successful("begin_work", dispatchRequest);
            assert.equal(allowed.status, "dispatching");
            runCode("dispatch-saved", {
              raw: { result: allowed },
              request: ready.dispatch,
            });
            assert.deepEqual(
              await successful("begin_work", dispatchRequest),
              allowed,
            );
            assert.equal(
              (
                await invoke("begin_work", {
                  ...dispatchRequest,
                  fence: allowed.fence,
                })
              ).isError,
              true,
            );
            // An unknown call is never dispatched: it can only become a new registration.
            refused(
              () =>
                runCode("guard", {
                  context: JSON.stringify(initial),
                  decision: {
                    action: "manuscript",
                    request_json: JSON.stringify({
                      ...childRequest,
                      callId: "invented-retry",
                    }),
                    reason: "Do not replay",
                  },
                }),
              /registration\.targets/,
            );
            assert.equal(
              runCode("guard", {
                context: JSON.stringify(initial),
                decision: {
                  action: "manuscript",
                  request_json: JSON.stringify({
                    ...childRequest,
                    callId: "invented-retry",
                    registration: { targets: ["story-v2"] },
                  }),
                  reason: "Register instead",
                },
              }).action,
              "begin_work",
            );
            const dispatched = await successful("context", {});
            refused(
              () =>
                runCode("guard", {
                  context: JSON.stringify(dispatched),
                  decision: {
                    action: "manuscript",
                    request_json: JSON.stringify(childRequest),
                    reason: "Lost dispatch reply must not replay",
                  },
                }),
              /already (dispatched|exists)/,
            );
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  "run.orchestrator.workflowId": workflowId,
                  execution: null,
                  runId: null,
                  taskId: null,
                  lease: "fixture-worker",
                  leaseUntil: new Date(Date.now() + 180000),
                  capability: "booklet-fixture",
                  binding: {
                    name: "booklet-fixture",
                    revision: "1",
                    mode: "fake",
                    kind: "workflow",
                    fingerprint: "fixture",
                  },
                },
              },
            );
            const parent = await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" });
            const validated = runCode(
              "validate",
              {
                request: child.request,
                references: [],
                execution_ready: "true",
              },
              "manuscript",
            );
            const result = JSON.parse(
              runCode(
                "pack",
                {
                  request: validated.request,
                  response: {
                    items: [
                      {
                        itemId: childRequest.items[0].itemId,
                        status: "succeeded",
                        proposals: [
                          {
                            kind: "manuscript",
                            subjectId: "book-subject",
                            content,
                          },
                        ],
                      },
                    ],
                  },
                },
                "manuscript",
              ).result,
            );
            const nativeId = randomUUID(),
              taskId = randomUUID();
            const config = parseDifyConfig({
              DIFY_MODE: "live",
              DIFY_BASE_URL: "https://offline.invalid/v1",
              DIFY_KEY_FIXTURE: "fixture-not-a-key",
              DIFY_ORCHESTRATORS_JSON: JSON.stringify([
                {
                  id: "fixture",
                  name: "Fixture",
                  description: "",
                  order: 0,
                  enabled: true,
                  keyEnv: "DIFY_KEY_FIXTURE",
                  workflowId,
                  inputs: [],
                  pricing: null,
                  recovery: null,
                },
              ]),
            });
            assert.equal(config.mode, "live");
            if (config.mode !== "live")
              throw new Error("Invalid fixture config");
            let dispatches = 0;
            const provider = createDifyWorkflow(
              config,
              config.bindings[0],
              async (url, options) => {
                dispatches++;
                assert.equal(
                  url,
                  "https://offline.invalid/v1/workflows/" + workflowId + "/run",
                );
                assert.equal(options?.method, "POST");
                const events = [
                  {
                    event: "workflow_started",
                    workflow_run_id: nativeId,
                    task_id: taskId,
                    data: { id: nativeId, workflow_id: workflowId },
                  },
                  {
                    event: "node_finished",
                    workflow_run_id: nativeId,
                    task_id: taskId,
                    data: {
                      id: "retained-text-node",
                      node_id: "child-manuscript",
                      node_type: "tool",
                      status: "succeeded",
                      retry_index: 0,
                      loop_id: "iteration-v2",
                      outputs: { json: [{ result: JSON.stringify(result) }] },
                      outputs_truncated: false,
                    },
                  },
                ];
                return new Response(
                  events
                    .map((event) => "data: " + JSON.stringify(event) + "\n\n")
                    .join(""),
                  { headers: { "content-type": "text/event-stream" } },
                );
              },
              undefined,
              true,
            );
            const streamed = await provider.start(
              { user: "fixture", inputs: {} },
              async (event) => {
                await persistAiEvent(
                  db,
                  parent!,
                  event,
                  new Date(),
                  (job, node, session) =>
                    observeBookletNodeV2(db, job, node, session),
                );
              },
            );
            assert.equal(streamed.kind, "unknown"); // Dropped before parent completion; never POST again.
            const captured = await db
              .collection("bookletWork")
              .findOne({ productionId: production._id, callId: "call-v2" });
            assert.deepEqual(captured!.resultPayload, result);
            assert.equal(
              (await db
                .collection<AiJob>("aiJobs")
                .findOne({ _id: parent!._id }))!.execution!.status,
              "running",
            );
            let current = await successful("context", {});
            const consumed = runCode("consume", {
              raw: [{ result }],
              action: "manuscript",
              request: ready.request,
              context: current,
              version: ready.version,
            });
            const compact = JSON.parse(consumed.checkpoint);
            assert.ok(Buffer.byteLength(consumed.checkpoint) < 1024);
            assert.deepEqual(compact.state.lastResult.document, {
              kind: "work",
              id: childRequest.callId,
            });
            const confirmed = await successful("checkpoint", compact);
            assert.deepEqual(
              await successful("checkpoint", compact),
              confirmed,
            );
            const evidence = [captured!.evidenceIds.at(-1)];
            const bytes = Buffer.from(JSON.stringify(content));
            const held = spyPartStore();
            setTransferPartStore(held.store);
            const transfer = await successful("transfer", {
              action: "open",
              key: "publish-large-manuscript",
              kind: "revision",
              bytes: bytes.length,
              sha256: sha(bytes),
            });
            for (let index = 0; index < transfer.parts; index++)
              await successful("transfer", {
                action: "part",
                transferId: transfer.transferId,
                index,
                data: bytes
                  .subarray(
                    index * transfer.chunkBytes,
                    (index + 1) * transfer.chunkBytes,
                  )
                  .toString("base64"),
              });
            current = await successful("context", {});
            const facts = runCode("facts", {
              raw: { result: current },
              execution_ready: "true",
            });
            assert.equal(facts.route, "reason");
            assert.equal(
              JSON.parse(facts.context).checkpointVersion,
              confirmed.checkpointVersion,
            );
            const saveArgs = {
              artifactId: "story-v2",
              content: {
                callId: "call-v2",
                itemId: childRequest.items[0].itemId,
                proposalIndex: 0,
              },
              sources: [],
              assets: [],
              evidence,
              mutationKey: "save-large-manuscript",
              fence: current.fence,
            };
            const plannedSave = runCode("guard", {
              context: facts.context,
              decision: {
                action: "save_revision",
                request_json: JSON.stringify(saveArgs),
                reason: "Publish exact retained text",
              },
            });
            const saveIntent = await successful(
              "checkpoint",
              JSON.parse(plannedSave.checkpoint),
            );
            const saveReady = runCode("saved", {
              raw: { result: saveIntent },
              context: facts.context,
              request: plannedSave.request,
              dispatch: plannedSave.dispatch,
              action: "save_revision",
            });
            const request = JSON.parse(saveReady.request);
            assert.ok(Buffer.byteLength(JSON.stringify(request)) < 1024);
            assert.equal(
              (
                await invoke("save_revision", {
                  ...request,
                  content: { kind: "manuscript", units: [] },
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("save_revision", {
                  ...request,
                  content: { ...request.content, proposalIndex: 1 },
                })
              ).isError,
              true,
            );
            const saved = await successful("save_revision", request);
            assert.deepEqual(await successful("save_revision", request), saved);
            const viaTransfer = await successful("save_revision", {
              ...request,
              content: { transferId: transfer.transferId },
              mutationKey: "same-proposal-via-transfer",
              fence: saved.fence,
            });
            assert.equal(viaTransfer.revisionId, saved.revisionId);
            // The parts are removed once used; the identical resend reads nothing.
            assert.equal(held.keys.size, 0);
            const readsBefore = held.spy.gets;
            assert.deepEqual(
              await successful("save_revision", {
                ...request,
                content: { transferId: transfer.transferId },
                mutationKey: "same-proposal-via-transfer",
                fence: saved.fence,
              }),
              viaTransfer,
            );
            assert.equal(held.spy.gets, readsBefore);
            // The same transfer and mutation key with another request is not answered
            // from the marker: it needs the parts again.
            const changedUse = await invoke("save_revision", {
              ...request,
              artifactId: "page-spec-v2",
              content: { transferId: transfer.transferId },
              mutationKey: "same-proposal-via-transfer",
              fence: saved.fence,
            });
            assert.equal(changedUse.isError, true);
            assert.match(JSON.stringify(changedUse), /expired or are missing/);
            setTransferPartStore(undefined);
            // By reference alone: the app takes proposal, sources, evidence and key from the retained work (#64).
            const wrongArtifact = await invoke("save_revision", {
              artifactId: "page-spec-v2",
              content: { callId: "call-v2" },
              fence: viaTransfer.fence,
            });
            assert.equal(wrongArtifact.isError, true);
            const byCall = {
              artifactId: "story-v2",
              content: { callId: "call-v2" },
              fence: viaTransfer.fence,
            };
            const viaCall = await successful("save_revision", byCall);
            assert.equal(viaCall.revisionId, saved.revisionId);
            assert.deepEqual(
              await successful("save_revision", byCall),
              viaCall,
            );
            assert.equal(
              (
                await invoke("save_revision", {
                  artifactId: "story-v2",
                  content: { kind: "manuscript", units: [] },
                  fence: viaCall.fence,
                })
              ).isError,
              true,
            );
            assert.equal(saved.contentHash, fingerprint(content));
            const stored = await db
              .collection("bookletRevisions")
              .findOne({ _id: saved.revisionId as never });
            assert.deepEqual(stored!.content, content);
            assert.equal(stored!.provenance.operationId, "call-v2");
            assert.equal(
              await db.collection("bookletRevisions").countDocuments({
                productionId: production._id,
                artifactId: "story-v2",
                "provenance.operationId": "call-v2",
              }),
              1,
            );

            const published = runCode("consume", {
              raw: { result: saved },
              action: "save_revision",
              request: saveReady.request,
              context: await successful("context", {}),
              version: saveReady.version,
            });
            const second = await successful(
              "checkpoint",
              JSON.parse(published.checkpoint),
            );
            assert.equal(
              second.checkpointVersion,
              confirmed.checkpointVersion + 2,
            );
            assert.ok(second.fence > confirmed.fence);
            assert.deepEqual(
              (await db.collection("bookletWork").findOne({
                productionId: production._id,
                callId: childRequest.callId,
              }))!.resultPayload,
              result,
            );
            assert.equal(dispatches, 1);
          },
        );
        await t.test(
          "assessment gateway retains exact native Reviewer output with originating policy and replay receipts",
          async () => {
            const current = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const artifact = current!.subjects
              .find((subject: { id: string }) => subject.id === "book-subject")
              .artifacts.find((item: { id: string }) => item.id === "story-v2");
            const selected = await db
              .collection("bookletRevisions")
              .findOne({ _id: artifact.currentRevisionId });
            const source = {
              artifactId: "story-v2",
              revisionId: selected!._id,
              contentHash: selected!.contentHash,
            };
            const child = {
              contractVersion: 2,
              invocationId: "review-gateway",
              callId: "review-gateway",
              service: "quality-reviewer",
              operation: "text",
              intent: "create",
              items: [
                {
                  itemId: "review-item",
                  input: {
                    targetIds: ["story-v2"],
                    targetHash: source.contentHash,
                    referencePositions: [],
                  },
                },
              ],
              sources: [{ ...source, content: selected!.content }],
              references: [],
              constraints: {},
            };
            const requestHash = fingerprint(child);
            const registered = await successful("begin_work", {
              action: "register",
              childRequest: child,
              requestHash,
              targets: ["story-v2"],
              fence: current!.fenceCounter,
            });
            const dispatched = await successful("begin_work", {
              action: "dispatch",
              callId: child.callId,
              requestHash,
              fence: registered.fence,
            });
            const result = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(child),
                response: {
                  items: [
                    {
                      itemId: "review-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "story-v2",
                          content: {
                            coverage: {
                              targetIds: ["story-v2"],
                              referencePositions: [],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const parent = await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" });
            const locator = {
              runId: parent!.runId!,
              nodeId: "child-quality-reviewer",
              executionId: "review-gateway-execution",
            };
            const request = {
              assessment: result.items[0].proposals[0].content,
              executionLocator: locator,
              fence: dispatched.fence,
            };
            assert.equal(
              (await invoke("record_assessment", request)).isError,
              true,
            );
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: locator.runId,
                    id: locator.executionId,
                    nodeId: locator.nodeId,
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            assert.equal(
              (
                await invoke("record_assessment", {
                  ...request,
                  policyBinding: "invented",
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("record_assessment", {
                  ...request,
                  assessment: {
                    ...request.assessment,
                    disposition: "inconclusive",
                  },
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("record_assessment", {
                  ...request,
                  assessment: {
                    ...request.assessment,
                    coverage: {
                      ...request.assessment.coverage,
                      targetIds: ["foreign"],
                    },
                  },
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("record_assessment", {
                  ...request,
                  executionLocator: { ...locator, executionId: "foreign" },
                })
              ).isError,
              true,
            );
            const saved = await successful("record_assessment", request);
            assert.equal(saved.complete, true);
            assert.deepEqual(
              await successful("record_assessment", request),
              saved,
            );
            const stored = await db
              .collection("bookletAssessments")
              .findOne({ _id: saved.assessmentId as never });
            assert.deepEqual(stored!.assessment, request.assessment);
            assert.equal(
              stored!.policyBinding,
              fingerprint(bindingRow.reviewer),
            );
            assert.equal(
              stored!.reviewerBinding,
              bindingRow.reviewer.publicationId,
            );
            assert.equal(
              await db.collection("bookletAssessments").countDocuments({
                productionId: production._id,
                callId: child.callId,
              }),
              1,
            );
          },
        );
        await t.test(
          "a confirmed failed action retries through actual Manager and MCP boundaries without replaying successful work",
          async () => {
            const template = (await db.collection("bookletWork").findOne({
              productionId: production._id,
              callId: "review-gateway",
            }))!;
            const original = {
              ...template.requestPayload,
              callId: "technical-review-original",
              invocationId: "technical-review-original",
              constraints: { recoveryFixture: true },
            };
            const before = await successful("context", {});
            const charged = await db
              .collection("consumptionCharges")
              .countDocuments();
            const revisions = await db
              .collection("bookletRevisions")
              .countDocuments({ productionId: production._id });
            const registered = await successful("begin_work", {
              action: "register",
              childRequest: original,
              requestHash: fingerprint(original),
              targets: ["story-v2"],
              fence: before.fence,
            });
            await successful("begin_work", {
              action: "dispatch",
              callId: original.callId,
              requestHash: fingerprint(original),
              fence: registered.fence,
            });
            const repo = bookletRepositoryV2(
              db,
              { uid: "owner", authTime: 1 },
              undefined,
              { atomicMutations: true },
            );
            const outcome = async (
              status: "unknown" | "failed",
              retryable: boolean,
            ) => {
              const p = await repo.getProduction(production._id);
              // Explicit trusted application fixture, not a claim that Dify errors
              // prove provider rejection or the absence of an outstanding paid call.
              return repo.recordWorkOutcome(production._id, {
                key: "technical-outcome-" + status,
                holderId: "run-v2",
                expectedVersion: p.version,
                fence: p.fenceCounter,
                callId: original.callId,
                status,
                retryable,
                evidenceIds: ["trusted-offline-technical-failure"],
              });
            };
            const retried = {
              ...original,
              callId: "technical-review-retry",
              invocationId: "technical-review-retry",
              items: original.items.map((item: Record<string, unknown>) => ({
                ...item,
                itemId: "retry-item",
              })),
            };
            await outcome("unknown", false);
            assert.equal(
              (
                await invoke("begin_work", {
                  action: "register",
                  childRequest: retried,
                  requestHash: fingerprint(retried),
                  targets: ["story-v2"],
                  retryOf: original.callId,
                  fence: (await successful("context", {})).fence,
                })
              ).isError,
              true,
            );
            await outcome("failed", true);
            let current = await successful("context", {});
            const registrationPlan = runNativeCode("manager", "guard", {
              context: JSON.stringify(current),
              decision: {
                action: "begin_work",
                request_json: JSON.stringify({
                  action: "register",
                  childRequest: retried,
                  requestHash: fingerprint(retried),
                  targets: ["story-v2"],
                  retryOf: original.callId,
                  fence: current.fence,
                }),
                reason: "Retry only the confirmed failed review",
              },
            });
            const intent = await successful(
              "checkpoint",
              JSON.parse(registrationPlan.checkpoint),
            );
            const readyRegistration = JSON.parse(
              runNativeCode("manager", "saved", {
                raw: { result: intent },
                context: JSON.stringify(current),
                request: registrationPlan.request,
                dispatch: registrationPlan.dispatch,
                action: "begin_work",
              }).request,
            );
            await successful("begin_work", readyRegistration);
            const first = await repo.getWork(production._id, original.callId),
              retry = await repo.getWork(production._id, retried.callId);
            assert.equal(retry.actionKey, first.actionKey);
            assert.equal(retry.retryOrdinal, first.retryOrdinal + 1);
            assert.equal(
              retry.retryNotBefore!.getTime(),
              first.retryNotBefore!.getTime(),
            );
            current = await successful("context", {});
            // Work already retried names its successor (run 87df544c).
            const retriedRow = current.work.find(
              (row: { callId: string }) => row.callId === original.callId,
            );
            assert.equal(retriedRow.retriedAs, retried.callId);
            const waiting = runNativeCode("manager", "guard", {
              context: JSON.stringify(current),
              decision: {
                action: "wait",
                request_json: JSON.stringify({ callId: retried.callId }),
                reason: "Wait automatically for the registered retry",
              },
            });
            await successful("checkpoint", JSON.parse(waiting.checkpoint));
            const graph = parseYaml(
              readFileSync(
                "tests/booklet-compat/fixtures/manager-rev29.yaml",
                "utf8",
              ),
            ).workflow.graph;
            const waitTemplate = graph.nodes.find(
              (node: { id: string }) => node.id === "retry-wait",
            ).data.form_content;
            const formContent = waitTemplate.replace(
              "{{#guard.waitForm#}}",
              waiting.waitForm,
            );
            const originalParent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  status: "paused",
                  "execution.status": "paused",
                  inputs: { prompt: "booklet retry fixture" },
                  leaseUntil: new Date(Date.now() + 180000),
                  reviewAfter: new Date(Date.now() + 3600000),
                },
              },
            );
            const waitParent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            const notifications = await db
              .collection("notifications")
              .countDocuments();
            await persistAiEvent(db, waitParent, {
              type: "decision",
              nodeId: "retry-wait",
              title: "Automatic retry wait",
              token: "retry-wait-token",
            });
            const decision = (await db
              .collection<Decision>("runDecisions")
              .findOne({ jobId: "run-v2", nodeId: "retry-wait" }))!;
            assert.equal(decision.applicationWait, true);
            await db.collection("runDecisions").updateOne(
              { _id: decision._id as never },
              {
                $set: {
                  form: {
                    form_content: formContent,
                    inputs: [
                      { type: "paragraph", output_variable_name: "response" },
                    ],
                    user_actions: [{ id: "continue", title: "Continue" }],
                    resolved_default_values: {},
                  },
                },
              },
            );
            const paused = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            assert.equal(paused.applicationWait, true);
            assert.deepEqual(bookletDomainV2.applicationWaitNodes, [
              "retry-wait",
            ]);
            assert.equal(bookletDomainV2.resumePaused, resumeBookletRetryV2);
            assert.equal(
              (await resumeBookletRetryV2(
                db,
                paused,
                new Date(retry.retryNotBefore!.getTime() - 1),
              ))!.getTime(),
              retry.retryNotBefore!.getTime(),
            );
            assert.equal(
              (await db
                .collection<Decision>("runDecisions")
                .findOne({ _id: decision._id }))!.intent,
              undefined,
            );
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { "form.form_content": formContent + "changed" } },
              );
            assert.equal(
              (await resumeBookletRetryV2(
                db,
                paused,
                retry.retryNotBefore!,
              ))!.getTime(),
              paused.reviewAfter.getTime(),
            );
            await resumeBookletRetryV2(db, paused, retry.retryNotBefore!);
            assert.equal(
              await db.collection("auditEvents").countDocuments({
                event: "booklet-retry-wait-blocked",
                code: "presentation_mismatch",
              }),
              1,
            );
            assert.equal(
              (await db
                .collection<Decision>("runDecisions")
                .findOne({ _id: decision._id }))!.intent,
              undefined,
            );
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { "form.form_content": formContent } },
              );
            await resumeBookletRetryV2(
              db,
              { ...paused, cancelRequested: true },
              retry.retryNotBefore!,
            );
            assert.equal(
              (await db
                .collection<Decision>("runDecisions")
                .findOne({ _id: decision._id }))!.intent,
              undefined,
            );
            await resumeBookletRetryV2(db, paused, paused.reviewAfter);
            assert.equal(
              (await db
                .collection<Decision>("runDecisions")
                .findOne({ _id: decision._id }))!.intent,
              undefined,
            );
            await assert.rejects(
              submitAuthorizedDecision(
                db,
                { uid: "owner", auth_time: 1 },
                paused,
                decision,
                { key: randomUUID(), action: "continue", response: "manual" },
                { type: "user" },
              ),
              /managed by the application/,
            );
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  lease: null,
                  leaseUntil: new Date(0),
                  nextAttemptAt: new Date(0),
                  attempts: 0,
                },
              },
            );
            let resumes = 0;
            assert.equal(
              await processOneAiJob(db, {
                now: () => retry.retryNotBefore!,
                authorize: async () => true,
                validateOutput: () => true,
                provider: () => ({
                  start: async () => {
                    throw Error("Retry wait must not start another workflow");
                  },
                  stop: async () => {
                    throw Error("No cancellation requested");
                  },
                  retrieve: async () => ({
                    kind: "ok",
                    value: { ...paused.execution!, status: "paused" },
                  }),
                }),
                resumePaused: async (job) => {
                  resumes++;
                  return resumeBookletRetryV2(db, job, retry.retryNotBefore!);
                },
              }),
              true,
            );
            assert.equal(resumes, 1);
            const answered = (await db
              .collection<Decision>("runDecisions")
              .findOne({ _id: decision._id }))!;
            assert.equal(answered.status, "submitted");
            assert.equal(answered.answerSource!.type, "application");
            await resumeBookletRetryV2(db, paused, retry.retryNotBefore!);
            assert.deepEqual(
              (await db
                .collection<Decision>("runDecisions")
                .findOne({ _id: decision._id }))!.intent,
              answered.intent,
            );
            assert.equal(
              await db.collection("notifications").countDocuments(),
              notifications,
            );
            assert.equal(
              await db.collection("runEvents").countDocuments({
                jobId: "run-v2",
                "event.nodeId": "retry-wait",
              }),
              0,
            );
            // Simulate the next fenced native stream after the worker released its claim.
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  lease: "fixture-worker",
                  leaseUntil: new Date(Date.now() + 180000),
                },
              },
            );
            const resumedParent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            await persistAiEvent(db, resumedParent, {
              type: "decision-filled",
              nodeId: "retry-wait",
              action: "continue",
              inputs: { response: "eligible" },
            });
            assert.equal(
              (await db.collection<AiJob>("aiJobs").findOne({ _id: "run-v2" }))!
                .applicationWait,
              false,
            );
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  status: originalParent.status,
                  "execution.status": originalParent.execution!.status,
                },
              },
            );
            // Real MCP dispatch still uses its own authoritative wall clock; only
            // the internal wait handler used an explicit test clock above.
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.max(0, retry.retryNotBefore!.getTime() - Date.now() + 10),
              ),
            );
            current = await successful("context", {});
            assert.equal(
              current.work.find(
                (row: { callId: string }) => row.callId === retried.callId,
              ).dispatchReady,
              true,
            );
            const action = runNativeCode("manager", "guard", {
              context: JSON.stringify(current),
              decision: {
                action: "quality-reviewer",
                request_json: JSON.stringify(retried),
                reason: "Execute the eligible retry",
              },
            });
            const childIntent = await successful(
              "checkpoint",
              JSON.parse(action.checkpoint),
            );
            const ready = runNativeCode("manager", "saved", {
              raw: { result: childIntent },
              context: JSON.stringify(current),
              request: action.request,
              dispatch: action.dispatch,
              action: "quality-reviewer",
            });
            const dispatched = await successful(
              "begin_work",
              JSON.parse(ready.dispatch),
            );
            assert.deepEqual(
              await successful("begin_work", JSON.parse(ready.dispatch)),
              dispatched,
            );
            const result = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: ready.request,
                response: {
                  items: [
                    {
                      itemId: "retry-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "story-v2",
                          content: {
                            coverage: {
                              targetIds: ["story-v2"],
                              referencePositions: [],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const parent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            await persistAiEvent(
              db,
              parent,
              {
                type: "node-observation",
                node: {
                  runId: parent.runId!,
                  id: "technical-retry-result",
                  nodeId: "child-quality-reviewer",
                  nodeType: "tool",
                  status: "succeeded",
                  retryIndex: null,
                  iterationId: null,
                  loopId: null,
                  outputs: { json: [{ result: JSON.stringify(result) }] },
                  outputsTruncated: false,
                  error: null,
                  executionMetadata: null,
                },
              },
              new Date(),
              (job, node, session) =>
                observeBookletNodeV2(db, job, node, session),
            );
            const consumed = runNativeCode("manager", "consume", {
              raw: { result },
              action: "quality-reviewer",
              request: ready.request,
              context: await successful("context", {}),
              version: childIntent.checkpointVersion,
            });
            await successful("checkpoint", JSON.parse(consumed.checkpoint));
            assert.equal(
              (await repo.getWork(production._id, retried.callId)).status,
              "succeeded",
            );
            assert.equal(
              (await repo.getWork(production._id, "call-v2")).status,
              "succeeded",
            );
            assert.equal(
              await db.collection("bookletWork").countDocuments({
                productionId: production._id,
                actionKey: retry.actionKey,
              }),
              2,
            );
            assert.equal(
              await db
                .collection("bookletRevisions")
                .countDocuments({ productionId: production._id }),
              revisions,
            );
            assert.equal(
              await db.collection("consumptionCharges").countDocuments(),
              charged,
            );
          },
        );
        await t.test(
          "Manager acceptance binds exact revision identity and sources without creating human or quality authority",
          async () => {
            const p = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const artifact = p!.subjects
              .flatMap((subject: { artifacts: unknown[] }) => subject.artifacts)
              .find((artifact: { id: string }) => artifact.id === "story-v2");
            const revision = await db
              .collection("bookletRevisions")
              .findOne({ _id: artifact.currentRevisionId });
            // Select explicitly through the real read/checkpoint path, independently
            // of whichever completed action preceded this acceptance decision.
            const selection = await successful("context", {});
            const readPlan = runNativeCode("manager", "guard", {
              context: JSON.stringify(selection),
              decision: {
                action: "read_document",
                request_json: JSON.stringify({
                  kind: "revision",
                  id: revision!._id,
                }),
                reason: "Read the exact revision before selection",
              },
            });
            const readIntent = await successful(
              "checkpoint",
              JSON.parse(readPlan.checkpoint),
            );
            const readReady = runNativeCode("manager", "saved", {
              raw: { result: readIntent },
              context: JSON.stringify(selection),
              request: readPlan.request,
              dispatch: readPlan.dispatch,
              action: "read_document",
            });
            const document = await successful(
              "read_document",
              JSON.parse(readReady.request),
            );
            const readResult = runNativeCode("manager", "consume", {
              raw: { result: document },
              action: "read_document",
              request: readReady.request,
              context: await successful("context", {}),
              version: readIntent.checkpointVersion,
            });
            await successful("checkpoint", JSON.parse(readResult.checkpoint));
            const assessment = await db
              .collection("bookletAssessments")
              .findOne({
                productionId: production._id,
                callId: "review-gateway",
                "assessment.mode": "text",
                "assessment.targetHash": revision!.contentHash,
              });
            const newer = Array.from({ length: 9 }, (_, i) => ({
              ...assessment!,
              _id: ("text-preview-" + i) as never,
              callId: "text-preview-" + i,
              assessment: {
                ...assessment!.assessment,
                targetHash: "0".repeat(64),
              },
              createdAt: new Date(Date.now() + 1000 + i),
            }));
            await db.collection("bookletAssessments").insertMany(newer);
            const current = await successful("context", {});
            assert.equal(
              current.assessments.some(
                (row: { assessmentId: unknown }) =>
                  row.assessmentId === assessment!._id,
              ),
              false,
            );
            assert.equal(
              current.acceptanceReview.assessmentId,
              assessment!._id,
            );
            const request = {
              revisionId: revision!._id,
              contentHash: revision!.contentHash,
              targetIds: ["story-v2"],
              assetIds: [],
              sources: revision!.sources,
              evidence: [assessment!._id],
              fence: current.fence,
            };
            const planned = runNativeCode("manager", "guard", {
              context: JSON.stringify(current),
              decision: {
                action: "record_acceptance",
                request_json: JSON.stringify(request),
                reason: "Select the reviewed exact text",
              },
            });
            await db
              .collection("bookletAssessments")
              .deleteMany({ _id: { $in: newer.map((row) => row._id) } });
            const intent = await successful(
              "checkpoint",
              JSON.parse(planned.checkpoint),
            );
            const ready = JSON.parse(
              runNativeCode("manager", "saved", {
                raw: { result: intent },
                context: JSON.stringify(current),
                request: planned.request,
                dispatch: planned.dispatch,
                action: "record_acceptance",
              }).request,
            );
            for (const changed of [
              { ...ready, contentHash: "0".repeat(64) },
              { ...ready, targetIds: ["foreign"] },
              { ...ready, assetIds: ["invented"] },
              { ...ready, evidence: ["foreign-evidence"] },
              {
                ...ready,
                sources: [
                  {
                    artifactId: "story-v2",
                    revisionId: "foreign",
                    contentHash: revision!.contentHash,
                  },
                ],
              },
              { ...ready, runId: "model-selected-manager" },
            ])
              assert.equal(
                (await invoke("record_acceptance", changed)).isError,
                true,
              );
            // The first paid picture locked the story before this revision was
            // accepted: accepting the current revision still goes through (#64, P7
            // journey 1); a repeat acceptance in the locked stage is refused below.
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "stageLocks.story": {
                    operationId: "fixture-stage-lock",
                    lockedAt: new Date(),
                    sourceRevisionIds: [revision!._id],
                  },
                },
              },
            );
            const accepted = await successful("record_acceptance", ready);
            assert.deepEqual(
              await successful("record_acceptance", ready),
              accepted,
            );
            const read = await successful("read_document", {
              kind: "acceptance",
              id: accepted.acceptanceId,
            });
            assert.equal(read.value.runId, "run-v2");
            assert.equal(read.value.revisionId, revision!._id);
            assert.deepEqual(read.value.evidenceIds, [assessment!._id]);
            const after = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(
              after!.subjects[0].artifacts.find(
                (artifact: { id: string }) => artifact.id === "story-v2",
              ).acceptedRevisionId,
              revision!._id,
            );
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "stageLocks.story": {
                    operationId: "fixture-stage-lock",
                    lockedAt: new Date(),
                    sourceRevisionIds: [revision!._id],
                  },
                },
              },
            );
            assert.equal(
              (
                await invoke("record_acceptance", {
                  ...ready,
                  fence: accepted.fence,
                })
              ).isError,
              true,
            );
            assert.deepEqual(
              await successful("record_acceptance", ready),
              accepted,
            ); // Exact receipt does not mutate a locked stage.
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: production._id as never },
                { $set: { "stageLocks.story": null } },
              );
            const stored = await db
              .collection("bookletAcceptances")
              .findOne({ _id: accepted.acceptanceId as never });
            await db.collection("bookletAcceptances").insertOne({
              ...stored!,
              _id: "foreign-acceptance" as never,
              ownerId: "foreign",
            });
            assert.equal(
              (
                await invoke("read_document", {
                  kind: "acceptance",
                  id: "foreign-acceptance",
                })
              ).isError,
              true,
            );
            const unreviewed = revisionV2Schema.parse({
              ...revision!,
              _id: "same-text-unreviewed",
              ordinal: revision!.ordinal + 1,
            });
            await db
              .collection("bookletRevisions")
              .insertOne(unreviewed as never);
            const focus = async (revisionId: string) => {
              const c = await successful("context", {});
              // A checkpoint selector is not authority; context must fetch owned review facts.
              await successful("checkpoint", {
                expectedVersion: c.checkpointVersion,
                fence: c.fence,
                state: {
                  ...c.checkpoint,
                  lastResult: { kind: "revision", id: revisionId },
                },
              });
              return successful("context", {});
            };
            assert.equal((await focus(unreviewed._id)).acceptanceReview, null); // Same hash alone cannot borrow another revision's pass.
            const indexed = await successful("index", {
              subjects: [],
              artifacts: [
                {
                  subjectId: "book-subject",
                  artifactId: "group-concept",
                  kind: "concept",
                },
              ],
              fence: (await successful("context", {})).fence,
            });
            const conceptContent = {
              kind: "concept",
              title: "Context",
              premise: "Minor context",
              audience: "All",
              tone: "Warm",
              constraints: [],
            };
            const concept = revisionV2Schema.parse({
              ...revision!,
              _id: "group-concept-revision",
              artifactId: "group-concept",
              ordinal: 1,
              kind: "concept",
              content: conceptContent,
              contentHash: fingerprint(conceptContent),
              sources: [],
              assets: [],
            });
            await db.collection("bookletRevisions").insertOne(concept as never);
            const sources = [unreviewed, concept].map((row) => ({
              artifactId: row.artifactId,
              revisionId: row._id,
              contentHash: row.contentHash,
            }));
            const group = {
              contractVersion: 2,
              invocationId: "group-acceptance-review",
              callId: "group-acceptance-review",
              service: "quality-reviewer",
              operation: "text",
              intent: "create",
              items: [
                {
                  itemId: "group-review-item",
                  input: {
                    targetIds: sources.map((source) => source.artifactId),
                    targetHash: fingerprint(sources),
                    referencePositions: [],
                  },
                },
              ],
              sources: [unreviewed, concept].map((row, i) => ({
                ...sources[i],
                content: row.content,
              })),
              references: [],
              constraints: {},
            };
            const registered = await successful("begin_work", {
              action: "register",
              childRequest: group,
              requestHash: fingerprint(group),
              targets: sources.map((source) => source.artifactId),
              fence: indexed.fence,
            });
            const dispatched = await successful("begin_work", {
              action: "dispatch",
              callId: group.callId,
              requestHash: fingerprint(group),
              fence: registered.fence,
            });
            const packed = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(group),
                response: {
                  items: [
                    {
                      itemId: "group-review-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "story-v2",
                          content: {
                            coverage: {
                              targetIds: sources.map(
                                (source) => source.artifactId,
                              ),
                              referencePositions: [],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const parent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent,
                  {
                    runId: parent.runId!,
                    id: "group-review-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(packed) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            const grouped = await successful("record_assessment", {
              assessment: packed.items[0].proposals[0].content,
              executionLocator: {
                runId: parent.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "group-review-execution",
              },
              fence: dispatched.fence,
            });
            const groupFacts = await focus(unreviewed._id);
            assert.equal(
              groupFacts.acceptanceReview.assessmentId,
              grouped.assessmentId,
            );
            assert.notEqual(
              packed.items[0].proposals[0].content.targetHash,
              unreviewed.contentHash,
            );
            assert.equal(
              runNativeCode("manager", "guard", {
                context: JSON.stringify(groupFacts),
                decision: {
                  action: "record_acceptance",
                  request_json: JSON.stringify({
                    ...request,
                    revisionId: unreviewed._id,
                    fence: groupFacts.fence,
                  }),
                  reason: "Select a reviewed group member",
                },
              }).action,
              "record_acceptance",
            );
            const count = await db
              .collection("bookletWork")
              .countDocuments({ productionId: production._id });
            const linked = await successful("save_revision", {
              artifactId: "story-v2",
              revalidatedFrom: revision!._id,
              sources: [sources[1]],
              assets: [],
              evidence: revision!.provenance.evidenceIds,
              mutationKey: "reuse-reviewed-body",
              fence: groupFacts.fence,
            });
            const inherited = await focus(linked.revisionId);
            assert.equal(
              inherited.acceptanceReview.reviewedRevisionId,
              revision!._id,
            );
            assert.equal(
              inherited.acceptanceReview.revisionId,
              linked.revisionId,
            );
            assert.equal(
              await db
                .collection("bookletWork")
                .countDocuments({ productionId: production._id }),
              count,
            );
            assert.equal(
              runNativeCode("manager", "guard", {
                context: JSON.stringify(inherited),
                decision: {
                  action: "record_acceptance",
                  request_json: JSON.stringify({
                    ...request,
                    revisionId: linked.revisionId,
                    sources: [sources[1]],
                    fence: inherited.fence,
                  }),
                  reason:
                    "Reuse unchanged content after assessing its replacement context",
                },
              }).action,
              "record_acceptance",
            );
          },
        );
        await t.test(
          "the app derives what the Manager model cannot copy reliably, and failed specialist steps end",
          async () => {
            const before = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const artifact = before!.subjects
              .find((subject: { id: string }) => subject.id === "book-subject")
              .artifacts.find((item: { id: string }) => item.id === "story-v2");
            const revision = (await db
              .collection("bookletRevisions")
              .findOne({ _id: artifact.currentRevisionId }))!;
            const source = {
              artifactId: "story-v2",
              revisionId: revision._id,
              contentHash: revision.contentHash,
            };
            const parent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            // A review may also carry what its target was made from (#64): only the target is
            // hashed and accepted, and the assessment still binds to every supplied source.
            const earlier = (await db.collection("bookletRevisions").findOne({
              productionId: production._id,
              ownerId: revision.ownerId,
              artifactId: { $ne: "story-v2" },
              kind: { $nin: ["reference", "page-image", "book-manifest"] },
            }))!;
            assert.ok(earlier, "the fixture holds another text revision");
            const upstream = {
              artifactId: earlier.artifactId,
              revisionId: earlier._id,
              contentHash: earlier.contentHash,
            };
            // Registration fills references, constraints and a review's targets.
            const review = (callId: string) => ({
              contractVersion: 2,
              invocationId: callId,
              callId,
              service: "quality-reviewer",
              operation: "text",
              intent: "create",
              items: [
                {
                  itemId: callId + "-item",
                  input: {
                    targetIds: ["story-v2"],
                    targetHash: source.contentHash,
                    referencePositions: [],
                  },
                },
              ],
              sources: [source, upstream],
            });
            let facts = await successful("context", {});
            const registered = await successful("begin_work", {
              action: "register",
              childRequest: review("derived-review"),
              fence: facts.fence,
            });
            assert.deepEqual(registered.childRequest.references, []);
            assert.deepEqual(registered.childRequest.constraints, {});
            assert.equal(
              registered.requestHash,
              fingerprint(registered.childRequest),
            );
            const derived = (await db.collection("bookletWork").findOne({
              productionId: production._id,
              callId: "derived-review",
            }))!;
            assert.deepEqual(derived.targetIds, ["story-v2"]);
            const mismatch = await invoke("begin_work", {
              action: "register",
              childRequest: review("mismatched-review"),
              targets: ["page-spec-v2"],
              fence: registered.fence,
            });
            assert.match(
              JSON.stringify(mismatch.content),
              /items\[\]\.input\.targetIds/,
            );
            const dispatched = await successful("begin_work", {
              action: "dispatch",
              callId: "derived-review",
              requestHash: registered.requestHash,
              fence: registered.fence,
            });
            // A brief context returns only what the workflow needs after an action.
            const pendingState = {
              expectedVersion: (await successful("context", {}))
                .checkpointVersion,
              fence: dispatched.fence,
              state: {
                pending: {
                  action: "quality-reviewer",
                  callId: "derived-review",
                },
              },
            };
            const marked = await successful("checkpoint", pendingState);
            const briefPhases: string[] = [];
            const briefTool = bookletMcpToolsV2.find(
              (tool) => tool.name === "booklet_context_v2",
            )!;
            // The result is not recorded yet: the brief context polls, reads the provider once, waits
            // its bound, then says so (#64: a fast specialist raced the worker's observation).
            const wait = { ...briefResultWait };
            const briefCall = async (
              requestId: string,
              signal = new AbortController().signal,
            ) =>
              (
                (await briefTool.run(
                  {
                    runContext: v2Token,
                    request: JSON.stringify({ aiModeProtocol: 1, brief: true }),
                  },
                  {
                    clientId: "fixture",
                    appName: "fixture",
                    requestId,
                    signal,
                    phase: (name) => {
                      briefPhases.push(name);
                    },
                  },
                )) as {
                  result: Record<string, unknown> & {
                    work: {
                      callId: string;
                      status: string;
                      resultAvailable: boolean;
                    }[];
                  };
                }
              ).result;
            const waitingRow = {
              productionId: production._id,
              callId: "derived-review",
            };
            const unrecorded = (await db
              .collection("bookletWork")
              .findOne(waitingRow))!;
            try {
              let readbacks = 0;
              Object.assign(briefResultWait, {
                ms: 400,
                pollMs: 40,
                readbackAfterMs: 120,
                readback: async (...args: unknown[]) => {
                  readbacks += 1;
                  assert.equal(args[3], "derived-review");
                  throw new Error("provider unavailable");
                },
              });
              const briefStarted = performance.now();
              const brief = await briefCall("brief-check");
              assert.ok(
                performance.now() - briefStarted >= 400,
                "waited for the result before answering",
              );
              assert.equal(readbacks, 1);
              assert.deepEqual(briefPhases, [
                "scopeRead",
                "scope",
                "resultWait",
              ]);
              assert.deepEqual(Object.keys(brief).sort(), [
                "brief",
                "checkpoint",
                "checkpointVersion",
                "fence",
                "productionId",
                "state",
                "version",
                "work",
              ]);
              assert.equal(brief.checkpointVersion, marked.checkpointVersion);
              assert.equal(brief.fence, marked.fence);
              assert.deepEqual(
                brief.work.map((row) => [
                  row.callId,
                  row.status,
                  row.resultAvailable,
                ]),
                [["derived-review", "dispatching", false]],
              );
              // A result the worker records during the wait is returned without a provider read.
              Object.assign(briefResultWait, {
                ms: 5000,
                readbackAfterMs: 4000,
              });
              readbacks = 0;
              const recorded = setTimeout(
                () =>
                  void db.collection("bookletWork").updateOne(waitingRow, {
                    $set: {
                      status: "succeeded",
                      resultPayload: { placeholder: true },
                    },
                  }),
                150,
              );
              const settled = await briefCall("brief-wait");
              clearTimeout(recorded);
              assert.deepEqual(
                settled.work.map((row) => [row.status, row.resultAvailable]),
                [["succeeded", true]],
              );
              assert.equal(readbacks, 0);
              await db
                .collection("bookletWork")
                .replaceOne({ _id: unrecorded._id }, unrecorded);
              // When the worker is not reading the Run, the provider read records the result.
              Object.assign(briefResultWait, {
                ms: 5000,
                readbackAfterMs: 0,
                readback: async () => {
                  readbacks += 1;
                  await db.collection("bookletWork").updateOne(waitingRow, {
                    $set: {
                      status: "succeeded",
                      resultPayload: { placeholder: true },
                    },
                  });
                },
              });
              const readBack = await briefCall("brief-readback");
              assert.deepEqual(
                [
                  readbacks,
                  readBack.work[0].status,
                  readBack.work[0].resultAvailable,
                ],
                [1, "succeeded", true],
              );
              await db
                .collection("bookletWork")
                .replaceOne({ _id: unrecorded._id }, unrecorded);
              // A provider read that never answers does not outlast the bound or hide the worker's result.
              Object.assign(briefResultWait, {
                ms: 600,
                readbackAfterMs: 0,
                readback: () => {
                  readbacks += 1;
                  return new Promise<never>(() => {});
                },
              });
              const hungStarted = performance.now();
              const hung = await briefCall("brief-hung");
              assert.ok(
                performance.now() - hungStarted < 3000,
                "answered at its bound",
              );
              assert.equal(hung.work[0].status, "dispatching");
              Object.assign(briefResultWait, { ms: 5000 });
              const late = setTimeout(
                () =>
                  void db.collection("bookletWork").updateOne(waitingRow, {
                    $set: {
                      status: "succeeded",
                      resultPayload: { placeholder: true },
                    },
                  }),
                200,
              );
              const seen = await briefCall("brief-hung-recorded");
              clearTimeout(late);
              assert.equal(seen.work[0].resultAvailable, true);
              await db
                .collection("bookletWork")
                .replaceOne({ _id: unrecorded._id }, unrecorded);
              // Another action's pending call does not wait, and an aborted request stops waiting.
              readbacks = 0;
              await db
                .collection("bookletProductions")
                .updateOne(
                  { _id: production._id as never },
                  { $set: { "checkpoint.pending.action": "reconcile_work" } },
                );
              const idleStarted = performance.now();
              await briefCall("brief-other-action");
              assert.ok(
                performance.now() - idleStarted < 2000 && readbacks === 0,
              );
              await db
                .collection("bookletProductions")
                .updateOne(
                  { _id: production._id as never },
                  { $set: { "checkpoint.pending.action": "quality-reviewer" } },
                );
              Object.assign(briefResultWait, {
                ms: 5000,
                readbackAfterMs: 4000,
              });
              const aborting = new AbortController();
              setTimeout(() => aborting.abort(), 150);
              const abortStarted = performance.now();
              await assert.rejects(briefCall("brief-abort", aborting.signal));
              assert.ok(
                performance.now() - abortStarted < 2000,
                "stopped waiting when the request was aborted",
              );
            } finally {
              Object.assign(briefResultWait, wait);
              await db
                .collection("bookletWork")
                .replaceOne({ _id: unrecorded._id }, unrecorded);
            }
            // record_assessment by reference loads the retained proposal and its execution.
            const template = (await db.collection("bookletWork").findOne({
              productionId: production._id,
              callId: "review-gateway",
            }))!;
            const proposal = {
              ...template.resultPayload.items[0].proposals[0],
              content: {
                ...template.resultPayload.items[0].proposals[0].content,
                targetHash: source.contentHash,
                sources: [source, upstream],
              },
            };
            const result = {
              ...template.resultPayload,
              invocationId: "derived-review",
              callId: "derived-review",
              items: [
                {
                  ...template.resultPayload.items[0],
                  itemId: "derived-review-item",
                  proposals: [proposal],
                },
              ],
            };
            assert.equal(
              (
                await invoke("record_assessment", {
                  callId: "derived-review",
                  fence: marked.fence,
                })
              ).isError,
              true,
            );
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent,
                  {
                    runId: parent.runId!,
                    id: "derived-review-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            const assessed = await successful("record_assessment", {
              callId: "derived-review",
              fence: marked.fence,
            });
            assert.equal(assessed.complete, true);
            const storedAssessment = (await db
              .collection("bookletAssessments")
              .findOne({ _id: assessed.assessmentId as never }))!;
            assert.deepEqual(storedAssessment.assessment, proposal.content);
            assert.equal(
              (
                await invoke("record_assessment", {
                  callId: "call-v2",
                  fence: assessed.fence,
                })
              ).isError,
              true,
            );
            // context resolves the review of a named revision whatever lastResult holds.
            const focused = await successful("context", {
              reviewOf: revision._id,
            });
            assert.equal(focused.acceptanceReview.revisionId, revision._id);
            assert.equal(
              focused.acceptanceReview.assessmentId,
              assessed.assessmentId,
            );
            // The pass covers its target only, never the source the review also carried.
            assert.notEqual(
              (await successful("context", { reviewOf: earlier._id }))
                .acceptanceReview?.assessmentId,
              assessed.assessmentId,
            );
            // An identical second review is refused whatever its callId; a marker in constraints makes it distinct (#64).
            const repeat = await invoke("begin_work", {
              action: "register",
              childRequest: review("derived-review-2"),
              fence: focused.fence,
            });
            // The refusal names the work to reuse and how to mark a deliberate repeat (real journey 2).
            assert.match(
              JSON.stringify(repeat.content),
              /Reuse the existing result: this exact work already ran as derived-review \(succeeded\).*constraints\.attempt/,
            );
            const second = await successful("begin_work", {
              action: "register",
              childRequest: {
                ...review("derived-review-2"),
                constraints: { attempt: 2 },
              },
              fence: focused.fence,
            });
            assert.deepEqual(second.childRequest.constraints, { attempt: 2 });
            const third = await invoke("begin_work", {
              action: "register",
              childRequest: {
                ...review("derived-review-3"),
                constraints: { attempt: 2 },
              },
              fence: second.fence,
            });
            assert.match(
              JSON.stringify(third.content),
              /Reconcile existing work, or reuse it, before retrying: derived-review-2 is registered/,
            );
            // A callId that already names other work is refused by name, not as an app error
            // (real journey 2: the Manager reused a review's callId for its next attempt).
            const reused = await invoke("begin_work", {
              action: "register",
              childRequest: {
                ...review("derived-review"),
                constraints: { attempt: 3 },
              },
              fence: second.fence,
            });
            assert.match(
              JSON.stringify(reused.content),
              /Use a new callId for new work: derived-review already names existing quality-reviewer work \(succeeded\)/,
            );
            // record_acceptance derives sources and the passing review as evidence.
            const selection = (await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never }))!.subjects;
            const accepted = await successful("record_acceptance", {
              revisionId: revision._id,
              contentHash: revision.contentHash,
              targetIds: ["story-v2"],
              assetIds: [],
              fence: second.fence,
            });
            const acceptance = (await db
              .collection("bookletAcceptances")
              .findOne({ _id: accepted.acceptanceId as never }))!;
            assert.deepEqual(acceptance.evidenceIds, [assessed.assessmentId]);
            // A specialist step that ended in an error is recorded as failed, with its reason, through reconciliation.
            facts = await successful("context", {});
            const failing = {
              ...review("failing-review"),
              constraints: { attempt: "failing" },
            };
            const failingIntent = await successful("begin_work", {
              action: "register",
              childRequest: failing,
              fence: facts.fence,
            });
            await successful("begin_work", {
              action: "dispatch",
              callId: "failing-review",
              requestHash: failingIntent.requestHash,
              fence: failingIntent.fence,
            });
            const execution = {
              runId: parent.runId!,
              workflowId: parent.run!.orchestrator.workflowId!,
              status: "succeeded" as const,
              outputs: null,
              usage: {
                scope: "execution" as const,
                id: parent.runId!,
                inputTokens: null,
                outputTokens: null,
                totalTokens: null,
                cost: null,
                elapsedMs: null,
              },
            };
            const failedNode = {
              runId: parent.runId!,
              id: "failing-review-execution",
              nodeId: "child-quality-reviewer",
              nodeType: "tool",
              status: "exception",
              retryIndex: null,
              iterationId: null,
              loopId: null,
              outputs: null,
              outputsTruncated: false,
              error:
                'Failed to invoke tool: Traceback (most recent call last):\n  File "/var/sandbox/tmp/x.py", line 35\nValueError: Operation content incomplete https://files.invalid/signed?token=secret\nerror: exit status 255\n',
              executionMetadata: null,
            };
            const reconciled = await reconcileBookletWorkV2(
              db,
              { uid: "owner", authTime: 1 },
              production._id,
              "failing-review",
              AbortSignal.timeout(5000),
              {
                execution: async () => ({ kind: "ok", value: execution }),
                trace: async () => [
                  { type: "node-observation", node: failedNode },
                ],
              },
            );
            assert.equal(reconciled.status, "failed");
            assert.equal(reconciled.retryable, true);
            assert.equal(
              reconciled.failureReason,
              "ValueError: Operation content incomplete [link]",
            );
            // Terminal: a later reconcile reads no provider.
            const again = await reconcileBookletWorkV2(
              db,
              { uid: "owner", authTime: 1 },
              production._id,
              "failing-review",
              AbortSignal.timeout(5000),
              {
                execution: async () => {
                  throw Error("Failed work must not be read again");
                },
              },
            );
            assert.equal(again.status, "failed");
            facts = await successful("context", {});
            const failedFact = facts.work.find(
              (row: { callId: string }) => row.callId === "failing-review",
            );
            assert.equal(failedFact.failureReason, reconciled.failureReason);
            assert.equal(failedFact.retryable, true);
            // The existing retry admission then accepts the same request under a new call.
            const retry = {
              ...failing,
              callId: "failing-review-retry",
              invocationId: "failing-review-retry",
            };
            const retried = await successful("begin_work", {
              action: "register",
              childRequest: retry,
              retryOf: "failing-review",
              fence: facts.fence,
            });
            assert.equal(retried.status, "registered");
            assert.equal(
              (await db.collection("bookletWork").findOne({
                productionId: production._id,
                callId: retry.callId,
              }))!.retryOrdinal,
              1,
            );
            // Reconciling the retry replays the same trace: the earlier failed step belongs to
            // the first call and must neither throw nor fail the retry (#112 review).
            await db.collection("bookletWork").updateOne(
              { productionId: production._id, callId: retry.callId },
              {
                $set: { status: "dispatching" },
                $unset: { retryNotBefore: "" },
              },
            );
            const replayed = await reconcileBookletWorkV2(
              db,
              { uid: "owner", authTime: 1 },
              production._id,
              retry.callId,
              AbortSignal.timeout(5000),
              {
                execution: async () => ({ kind: "ok", value: execution }),
                trace: async () => [
                  { type: "node-observation", node: failedNode },
                ],
              },
            );
            assert.equal(replayed.status, "dispatching");
            assert.equal(replayed.failureReason, undefined);
            // Leave later tests the state they expect.
            await db.collection("bookletWork").deleteMany({
              productionId: production._id,
              callId: {
                $in: [
                  "derived-review",
                  "failing-review",
                  "failing-review-retry",
                ],
              },
            });
            await db
              .collection("bookletAssessments")
              .deleteOne({ _id: assessed.assessmentId as never });
            await db
              .collection("bookletAcceptances")
              .deleteOne({ _id: accepted.acceptanceId as never });
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: production._id as never },
                { $set: { subjects: selection } },
              );
          },
        );
        await t.test(
          "conversational turns bind their targets and retained images",
          async () => {
            const initial = await successful("context", {});
            const p = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const artifact = p!.subjects[0].artifacts.find(
              (artifact: { id: string }) => artifact.id === "story-v2",
            );
            const selected = await db
              .collection("bookletRevisions")
              .findOne({ _id: artifact.currentRevisionId });
            const target = {
              artifactId: "story-v2",
              revisionId: selected!._id,
              contentHash: selected!.contentHash,
            };
            const turn = {
              version: 1,
              parts: [
                { type: "milestone", label: "Story" },
                { type: "prose", text: "Here is the story so far." },
                {
                  type: "synopsis",
                  target,
                  title: "The outline",
                  body: "A dragon learns to share.",
                },
                { type: "approval", target, subject: "the story outline" },
              ],
            };
            const request = {
              question: "Approve the story outline?",
              targets: [target],
              responseContract: { mode: "raw-v1" },
              presentation: { version: 1, cards: [] },
              turn,
              fence: initial.fence,
            };
            const foreign = { ...target, artifactId: "other-artifact" };
            for (const bad of [
              {
                ...request,
                turn: {
                  ...turn,
                  parts: [
                    ...turn.parts.slice(0, 3),
                    { type: "approval", target: foreign, subject: "x" },
                  ],
                },
              },
              {
                ...request,
                turn: {
                  ...turn,
                  parts: [
                    ...turn.parts,
                    {
                      type: "image",
                      target,
                      assetId: "not-retained",
                      alt: "x",
                    },
                  ],
                },
              },
              { ...request, turn: { ...turn, parts: turn.parts.slice(0, 3) } },
              {
                ...request,
                presentation: {
                  version: 1,
                  cards: [
                    {
                      id: "extra",
                      content: {
                        type: "summary",
                        version: 1,
                        data: { title: "x", body: "" },
                      },
                    },
                  ],
                },
              },
            ])
              assert.equal((await invoke("request_human", bad)).isError, true);
            const plan = runNativeCode("manager", "guard", {
              context: JSON.stringify(initial),
              decision: {
                action: "request_human",
                request_json: JSON.stringify(request),
                reason: "Ask for story approval",
              },
            });
            const intent = await successful(
              "checkpoint",
              JSON.parse(plan.checkpoint),
            );
            const ready = JSON.parse(
              runNativeCode("manager", "saved", {
                raw: { result: intent },
                context: JSON.stringify(initial),
                request: plan.request,
                dispatch: plan.dispatch,
                action: "request_human",
              }).request,
            );
            const human = await successful("request_human", ready);
            assert.deepEqual(readTurn(human.formContent), turn);
            assert.deepEqual(
              parseUiForm(human.formContent + "\n{{#$output.response#}}")
                .cards.map((c) => c.id)
                .slice(1),
              ["turn-details"],
            );
            const read = await successful("read_document", {
              kind: "human_response",
              id: human.requestId,
            });
            assert.deepEqual(read.value.turn, turn);
            const context = await successful("context", {});
            const consumed = runNativeCode("manager", "consume", {
              raw: { result: human },
              action: "request_human",
              request: JSON.stringify(ready),
              context,
              version: intent.checkpointVersion,
            });
            await successful("checkpoint", JSON.parse(consumed.checkpoint));
            // The conversation facade: typed replies are checked against the turn,
            // submitted through the authentic decision path and returned unchanged.
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  "run.orchestrator.responseMode": "raw-v1",
                  leaseUntil: new Date(Date.now() + 180000),
                },
              },
            );
            const parent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            // A question shows from its record as soon as the Manager asks (#64, S2),
            // before the worker writes its decision row. The page never fetches a form;
            // a reply loads it when the worker could not store it.
            const loaded: string[] = [];
            const app = bookletApplication(
              db,
              { uid: "owner", authTime: 1 },
              {
                types: [],
                loadDecisionForm: async (decision, job) => {
                  loaded.push(`${job._id}:${decision.token}`);
                  if (decision.token !== token) return; // Stale rows have no fetchable form.
                  await db.collection("runDecisions").updateOne(
                    { _id: decision._id as never },
                    {
                      $set: {
                        form: {
                          form_content:
                            human.formContent + "\n{{#$output.response#}}",
                          inputs: [
                            {
                              type: "paragraph",
                              output_variable_name: "response",
                            },
                          ],
                          user_actions: [{ id: "continue", title: "Continue" }],
                          resolved_default_values: {},
                        },
                      },
                    },
                  );
                },
              },
            );
            const token = "synthetic-turn-token";
            // Older formless pauses (for example from ended attempts) must not crowd out the live one.
            const stale = Array.from({ length: 6 }, (_, i) => ({
              _id: `stale-pause-${i}`,
              uid: "owner",
              jobId: parent._id,
              logicalId: parent.run!.logicalId,
              nodeId: "human",
              title: "Earlier pause",
              token: `stale-${i}`,
              status: "pending",
              createdAt: new Date(Date.UTC(2020, 0, 1 + i)),
            }));
            await db.collection("runDecisions").insertMany(stale as never[]);
            const before = await app.conversation(production._id);
            assert.deepEqual(
              before.turns.map((x) => [x.status, x.reply]),
              [["open", null]],
            );
            assert.deepEqual(loaded, []);
            // A Run whose execution ended answers nothing more while it settles.
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: { execution: { runId: "ended", status: "succeeded" } },
              },
            );
            const ended = await app.conversation(production._id);
            assert.deepEqual(
              [ended.turns.map((x) => x.status), ended.charge],
              [["closed"], "confirming"],
            );
            await db
              .collection("aiJobs")
              .updateOne(
                { _id: "run-v2" as never },
                parent.execution
                  ? { $set: { execution: parent.execution } }
                  : { $unset: { execution: "" } },
              );
            const reply = {
              version: 1 as const,
              kind: "approve" as const,
              target,
            };
            const command = {
              action: "reply" as const,
              key: randomUUID(),
              requestId: human.requestId,
              reply,
            };
            await assert.rejects(
              app.command(production._id, {
                ...command,
                reply: { version: 1, kind: "answer", choices: [], text: "Yes" },
              }),
              /approve-or-change/,
            );
            await assert.rejects(
              app.command(production._id, {
                ...command,
                reply: {
                  ...reply,
                  target: { ...target, contentHash: "0".repeat(64) },
                },
              }),
              /different-version/,
            );
            await assert.rejects(
              bookletApplication(
                db,
                { uid: "foreign", authTime: 1 },
                { types: [] },
              ).command(production._id, command),
              /not found/i,
            );
            // Sent before the decision row exists: the reply is held on the question.
            // The page is woken only once the reply is saved, or it would read the old state.
            const collection = db.collection.bind(db);
            const savedWhenWoken: boolean[] = [];
            const watched = t.mock.method(db, "collection", (name: string) => {
              const found = collection(name);
              if (name === "bookletSignals") {
                const update = found.updateOne.bind(found);
                found.updateOne = async (...args) => {
                  savedWhenWoken.push(
                    !!(await collection("bookletRepositoryWrites").findOne({
                      "reply.key": command.key,
                    })),
                  );
                  return update(...args);
                };
              }
              return found;
            });
            const held = await app.command(production._id, command);
            watched.mock.restore();
            assert.deepEqual(held, { status: "held" });
            assert.deepEqual(savedWhenWoken, [true]);
            assert.deepEqual(
              (await app.conversation(production._id)).turns.map((x) => [
                x.status,
                x.reply,
              ]),
              [["sent", reply]],
            );
            // Same key and reply: a retry; a different reply loses to the first.
            assert.deepEqual(await app.command(production._id, command), {
              status: "held",
            });
            await assert.rejects(
              app.command(production._id, {
                ...command,
                key: randomUUID(),
                reply: { version: 1, kind: "changes", target, text: "Shorter" },
              }),
              /already pending or submitted/,
            );
            // While nothing matched, each reply tried the Run's formless rows (all stale here).
            assert.ok(
              loaded.length &&
                (loaded as string[]).every((x) => x.includes(":stale-")),
            );
            loaded.length = 0;
            // The worker writes the row but could not store its form. The page still
            // shows the reply as sent, without fetching anything.
            await persistAiEvent(db, parent, {
              type: "decision",
              nodeId: "human",
              title: "Booklet conversation",
              token,
            });
            assert.equal(
              (await db
                .collection("runDecisions")
                .findOne({ jobId: parent._id, token }))!.form,
              undefined,
            );
            assert.equal(
              (await app.conversation(production._id)).turns[0].status,
              "sent",
            );
            assert.deepEqual(loaded, []);
            // A resend loads the Run's pending forms and submits the held reply.
            assert.deepEqual(await app.command(production._id, command), {
              status: "submitted",
            });
            assert.equal(loaded[0], `${parent._id}:${token}`); // Newest first, within the bound of five.
            await db
              .collection("runDecisions")
              .deleteMany({ _id: { $in: stale.map((s) => s._id) } as never });
            loaded.length = 0;
            assert.deepEqual(await app.command(production._id, command), {
              status: "submitted",
            });
            await app.conversation(production._id);
            assert.deepEqual(loaded, []); // A stored form is never fetched again.
            await assert.rejects(
              app.command(production._id, {
                ...command,
                key: randomUUID(),
                reply: { version: 1, kind: "changes", target, text: "Shorter" },
              }),
              /already pending or submitted/,
            );
            const answered = await successful("read_document", {
              kind: "human_response",
              id: human.requestId,
            });
            assert.equal(answered.value.status, "submitted");
            assert.deepEqual(answered.value.response, reply);
            const after = await app.conversation(production._id);
            assert.deepEqual(
              after.turns.map((x) => [x.status, x.reply]),
              [["answered", reply]],
            );
            assert.equal(
              after.idea,
              (await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }))!.brief.idea,
            );
            const decisions = db.collection<Decision>("runDecisions");
            const decisionKey = { jobId: parent._id, token };
            // Being submitted, the reply shows as sent; an uncertain submission is confirmed.
            await decisions.updateOne(decisionKey, {
              $set: { status: "submitting" },
            });
            assert.deepEqual(
              (await app.conversation(production._id)).turns.map((x) => [
                x.status,
                x.reply,
              ]),
              [["sent", reply]],
            );
            await decisions.updateOne(decisionKey, {
              $set: { status: "unknown" },
            });
            const uncertain = await app.conversation(production._id);
            assert.equal(uncertain.activity, "confirming");
            assert.deepEqual(
              uncertain.turns.map((x) => [x.status, x.reply]),
              [["confirming", null]],
            );
            await decisions.updateOne(decisionKey, {
              $set: {
                status: "submitted",
                confirmedInputs: { response: "different response" },
              },
            });
            assert.equal(
              (await app.conversation(production._id)).turns[0].reply,
              null,
            );
            assert.equal(
              (
                await invoke("read_document", {
                  kind: "human_response",
                  id: human.requestId,
                })
              ).isError,
              true,
            );
            await decisions.updateOne(decisionKey, {
              $set: { confirmedInputs: { response: JSON.stringify(reply) } },
            });
            assert.deepEqual(
              (await app.conversation(production._id)).turns[0].reply,
              reply,
            );
            // After expiry, text typed on Continue answers the latest question only.
            const late = {
              requestId: human.requestId,
              text: "Make it shorter, please.",
            };
            await assert.rejects(
              app.command(production._id, {
                action: "continue",
                key: randomUUID(),
                lateReply: late,
              }),
              /answered directly/,
            );
            await decisions.updateOne(decisionKey, {
              $set: { status: "pending", "form.expiration_time": 1 },
              $unset: { confirmedInputs: "" },
            });
            assert.equal(
              (await app.conversation(production._id)).turns[0].status,
              "expired",
            );
            await assert.rejects(
              app.command(production._id, {
                action: "continue",
                key: randomUUID(),
                lateReply: { ...late, requestId: randomUUID() },
              }),
              /latest question/,
            );
            // The successor Run carries it; the conversation and human_response show it.
            await db.collection("aiJobs").insertOne({
              _id: "late-successor" as never,
              uid: "owner",
              createdAt: new Date(),
              run: { target: { adapter: "booklet", id: production._id } },
              inputs: {
                late_reply_for: human.requestId,
                late_reply: late.text,
              },
            });
            const typed = {
              version: 1,
              kind: "answer",
              choices: [],
              text: late.text,
            };
            assert.deepEqual(
              (await app.conversation(production._id)).turns.map((x) => [
                x.status,
                x.reply,
              ]),
              [["answered", typed]],
            );
            const lateRead = (
              await successful("read_document", {
                kind: "human_response",
                id: human.requestId,
              })
            ).value;
            assert.deepEqual(
              [lateRead.status, lateRead.response, lateRead.late],
              ["submitted", typed, true],
            );
            await db
              .collection("aiJobs")
              .deleteOne({ _id: "late-successor" as never });
            await decisions.updateOne(decisionKey, {
              $set: {
                status: "submitted",
                "form.expiration_time": null,
                confirmedInputs: { response: JSON.stringify(reply) },
              },
            });
            // Later questions of the same Run, asked the way the Manager asks.
            async function ask() {
              const context = await successful("context", {});
              const again = { ...request, fence: context.fence };
              const plan = runNativeCode("manager", "guard", {
                context: JSON.stringify(context),
                decision: {
                  action: "request_human",
                  request_json: JSON.stringify(again),
                  reason: "Ask again",
                },
              });
              const intent = await successful(
                "checkpoint",
                JSON.parse(plan.checkpoint),
              );
              const ready = JSON.parse(
                runNativeCode("manager", "saved", {
                  raw: { result: intent },
                  context: JSON.stringify(context),
                  request: plan.request,
                  dispatch: plan.dispatch,
                  action: "request_human",
                }).request,
              );
              const asked = await successful("request_human", ready);
              const consumed = runNativeCode("manager", "consume", {
                raw: { result: asked },
                action: "request_human",
                request: JSON.stringify(ready),
                context: await successful("context", {}),
                version: intent.checkpointVersion,
              });
              await successful("checkpoint", JSON.parse(consumed.checkpoint));
              return asked;
            }
            // The worker writes a question's row and stores its form, as `observe` does.
            async function nativeQuestion(
              asked: { formContent: string },
              nativeToken: string,
            ) {
              await persistAiEvent(db, parent, {
                type: "decision",
                nodeId: "human",
                title: "Booklet conversation",
                token: nativeToken,
              });
              const row = (await decisions.findOne({
                jobId: parent._id,
                token: nativeToken,
              }))!;
              await decisions.updateOne(
                { _id: row._id },
                {
                  $set: {
                    form: {
                      form_content:
                        asked.formContent + "\n{{#$output.response#}}",
                      inputs: [
                        { type: "paragraph", output_variable_name: "response" },
                      ],
                      user_actions: [{ id: "continue", title: "Continue" }],
                      resolved_default_values: {},
                    },
                  },
                },
              );
              return row._id;
            }
            // A reply held before the row existed is submitted by the worker's hook.
            const second = await ask();
            const secondCommand = {
              action: "reply" as const,
              key: randomUUID(),
              requestId: second.requestId,
              reply,
            };
            assert.deepEqual(await app.command(production._id, secondCommand), {
              status: "held",
            });
            const secondRow = await nativeQuestion(second, "second-turn-token");
            await bookletDomainV2.formStored!(db, parent, secondRow);
            const hooked = (await decisions.findOne({ _id: secondRow }))!;
            assert.deepEqual(
              [hooked.status, hooked.intent?.key],
              ["submitted", secondCommand.key],
            );
            assert.deepEqual(await app.command(production._id, secondCommand), {
              status: "submitted",
            });
            // The server and the worker submit the same reply at once: one submission.
            const third = await ask();
            const thirdCommand = {
              action: "reply" as const,
              key: randomUUID(),
              requestId: third.requestId,
              reply,
            };
            assert.deepEqual(await app.command(production._id, thirdCommand), {
              status: "held",
            });
            const thirdRow = await nativeQuestion(third, "third-turn-token");
            const [, raced] = await Promise.all([
              bookletDomainV2.formStored!(db, parent, thirdRow),
              app.command(production._id, thirdCommand),
            ]);
            assert.ok(
              ["submitted", "submitting"].includes(
                (raced as { status: string }).status,
              ),
            );
            const once = (await decisions.findOne({ _id: thirdRow }))!;
            assert.deepEqual(
              [once.status, once.intent?.key],
              ["submitted", thirdCommand.key],
            );
            assert.deepEqual(
              (await app.conversation(production._id)).turns.map(
                (x) => x.status,
              ),
              ["answered", "answered", "answered"],
            );
          },
        );
        await t.test(
          "human requests bind native presentation and authenticated first-wins responses",
          async () => {
            const initial = await successful("context", {});
            const p = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const artifact = p!.subjects[0].artifacts.find(
              (artifact: { id: string }) => artifact.id === "story-v2",
            );
            const selected = await db
              .collection("bookletRevisions")
              .findOne({ _id: artifact.currentRevisionId });
            const targets = [
              {
                artifactId: "story-v2",
                revisionId: selected!._id,
                contentHash: selected!.contentHash,
              },
            ];
            const request = {
              question: "Keep this direction, or tell us what to change?",
              targets,
              responseContract: { mode: "raw-v1" },
              presentation: { version: 1, cards: [] },
              fence: initial.fence,
            };
            assert.equal(
              (
                await invoke("request_human", {
                  ...request,
                  targets: [{ ...targets[0], contentHash: "0".repeat(64) }],
                })
              ).isError,
              true,
            );
            assert.equal(
              (
                await invoke("request_human", {
                  ...request,
                  presentation: { ...request.presentation, approval: {} },
                })
              ).isError,
              true,
            );
            // A previously published workflow may still hold a legacy request.
            // The current Manager emits typed turns, while the MCP receipt remains compatible.
            const human = await successful("request_human", request);
            assert.deepEqual(await successful("request_human", request), human);
            const context = await successful("context", {});
            const consumed = runNativeCode("manager", "consume", {
              raw: { result: human },
              action: "request_human",
              request: JSON.stringify(request),
              context,
              version: context.checkpointVersion,
            });
            const checkpoint = JSON.parse(consumed.checkpoint);
            assert.deepEqual(checkpoint.state.lastResult.document, {
              kind: "human_response",
              id: human.requestId,
            });
            assert.ok(Buffer.byteLength(consumed.checkpoint) < 2048);
            await successful("checkpoint", checkpoint);
            const read = () =>
              successful("read_document", {
                kind: "human_response",
                id: human.requestId,
              });
            assert.equal((await read()).value.status, "pending");
            const yaml = parseYaml(
              readFileSync(
                "tests/booklet-compat/fixtures/manager-rev29.yaml",
                "utf8",
              ),
            );
            const template = yaml.workflow.graph.nodes.find(
              (node: { id: string }) => node.id === "human",
            ).data.form_content;
            const formContent = template.replace(
              "{{#consume.form#}}",
              consumed.form,
            );
            assert.equal(fingerprint(formContent), human.presentationHash);
            await db.collection("aiJobs").updateOne(
              { _id: "run-v2" as never },
              {
                $set: {
                  "run.orchestrator.responseMode": "raw-v1",
                  inputs: { prompt: "booklet human fixture" },
                  leaseUntil: new Date(Date.now() + 180000),
                },
              },
            );
            const parent = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            const token = "synthetic-human-token";
            await persistAiEvent(db, parent, {
              type: "decision",
              nodeId: "human",
              title: "Booklet review",
              token,
            });
            const decision = (await db
              .collection<Decision>("runDecisions")
              .findOne({ jobId: parent._id, token }))!;
            const form = {
              form_content: formContent,
              inputs: [{ type: "paragraph", output_variable_name: "response" }],
              user_actions: [{ id: "continue", title: "Continue" }],
              resolved_default_values: {},
            };
            await db
              .collection("runDecisions")
              .updateOne({ _id: decision._id as never }, { $set: { form } });
            const actor = { uid: "owner", auth_time: 1 };
            const answer = {
              key: randomUUID(),
              action: "continue",
              response: "Keep it. حافظ على النص حرفياً.",
            };
            await assert.rejects(
              submitAuthorizedDecision(
                db,
                { ...actor, uid: "foreign" },
                parent,
                decision,
                answer,
                { type: "user" },
              ),
              /unavailable/,
            );
            assert.equal(
              (
                await submitAuthorizedDecision(
                  db,
                  actor,
                  parent,
                  decision,
                  answer,
                  { type: "user" },
                )
              ).status,
              "submitted",
            );
            assert.equal(
              (
                await submitAuthorizedDecision(
                  db,
                  actor,
                  parent,
                  decision,
                  answer,
                  { type: "user" },
                )
              ).status,
              "submitted",
            );
            await assert.rejects(
              submitAuthorizedDecision(
                db,
                actor,
                parent,
                decision,
                {
                  ...answer,
                  key: randomUUID(),
                  response: "Changed second answer",
                },
                { type: "user" },
              ),
              /already pending or submitted/,
            );
            const response = (await read()).value;
            assert.equal(response.status, "submitted");
            assert.equal(response.response, answer.response);
            assert.equal(response.decisionId, decision._id);
            assert.ok(!JSON.stringify(response).includes(token));
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { status: "unknown" } },
              );
            assert.equal((await read()).value.status, "pending");
            await persistAiEvent(db, parent, {
              type: "decision-filled",
              nodeId: "human",
              action: "continue",
              inputs: { response: answer.response },
            });
            assert.equal((await read()).value.status, "submitted");
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { "answerSource.type": "persona" } },
              );
            assert.equal((await read()).value.status, "pending");
            await db.collection("runDecisions").updateOne(
              { _id: decision._id as never },
              {
                $set: {
                  "answerSource.type": "user",
                  "form.form_content": formContent + "changed",
                },
              },
            );
            assert.equal((await read()).value.status, "pending");
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { "form.form_content": formContent } },
              );
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { jobId: "foreign-attempt" } },
              );
            assert.equal((await read()).value.status, "pending");
            await db.collection("runDecisions").updateOne(
              { _id: decision._id as never },
              {
                $set: {
                  jobId: parent._id,
                  status: "pending",
                  "form.expiration_time": Math.floor(Date.now() / 1000) - 1,
                },
              },
            );
            assert.equal((await read()).value.status, "expired");
            await db
              .collection("runDecisions")
              .updateOne(
                { _id: decision._id as never },
                { $set: { status: "submitted", "form.expiration_time": null } },
              );
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "subjects.0.artifacts.0.currentRevisionId": "changed-target",
                },
              },
            );
            assert.equal((await read()).value.status, "stale");
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "subjects.0.artifacts.0.currentRevisionId": selected!._id,
                },
              },
            );
            assert.equal((await read()).value.response, answer.response);
            assert.deepEqual(await successful("request_human", request), human);
          },
        );
        await t.test(
          "owned histories page beyond previews and expose only allowlisted execution metadata",
          async () => {
            // Metadata fixtures extend real handler-created records; they never run providers.
            const accepted = (await db
              .collection("bookletAcceptances")
              .findOne({ ownerId: "owner", productionId: production._id }))!;
            const receipt = (await db
              .collection("bookletRepositoryWrites")
              .findOne({
                ownerId: "owner",
                productionId: production._id,
                "result.humanRequest": { $exists: true },
              }))!;
            const parent = (await db
              .collection("aiJobs")
              .findOne({ _id: "run-v2" as never }))!;
            const human = receipt.result.humanRequest;
            const families = [
              {
                kind: "acceptance_history",
                name: "bookletAcceptances",
                id: production._id,
                make: (i: number) => ({
                  ...accepted,
                  _id: sha("acceptance-history-" + i) as never,
                }),
              },
              {
                kind: "human_history",
                name: "bookletRepositoryWrites",
                id: production._id,
                make: (i: number) => {
                  const requestId = randomUUID(),
                    formContent = human.formContent.replaceAll(
                      human.requestId,
                      requestId,
                    );
                  return {
                    ...receipt,
                    _id: sha("human-history-" + i) as never,
                    key: "human-history-" + i,
                    result: {
                      ...receipt.result,
                      humanRequest: {
                        ...human,
                        requestId,
                        formContent,
                        presentationHash: fingerprint(
                          formContent + "\n{{#$output.response#}}",
                        ),
                      },
                    },
                  };
                },
              },
              {
                kind: "execution_history",
                name: "aiJobs",
                id: production._id,
                make: (i: number) => ({
                  ...parent,
                  _id: ("history-run-" + i) as never,
                  runId: "history-native-" + i,
                  inputs: { secret: "PRIVATE-HISTORY-MARKER" },
                  outputs: { secret: "PRIVATE-HISTORY-MARKER" },
                  capability: "PRIVATE-HISTORY-MARKER",
                }),
              },
              {
                kind: "production_history",
                name: "bookletProductions",
                id: production.bookletId,
                make: (i: number) => ({
                  ...production,
                  _id: ("history-production-" + i) as never,
                  orderId: "history-order-" + i,
                  // Same-book v1 history is metadata, never interpreted as v2 content.
                  documentVersion: i === 0 ? 1 : 2,
                }),
              },
            ];
            for (const family of families) {
              const rows = Array.from({ length: 25 }, (_, i) => family.make(i));
              const foreign = {
                ...family.make(25),
                ownerId: "foreign",
                uid: "foreign",
              };
              const misplaced = {
                ...family.make(26),
                productionId: "another-production",
                bookletId: "another-book",
                ...(family.kind === "execution_history"
                  ? {
                      run: {
                        ...parent.run,
                        target: {
                          ...parent.run.target,
                          id: "another-production",
                        },
                      },
                    }
                  : {}),
              };
              await db
                .collection(family.name)
                .insertMany([...rows, foreign, misplaced]);
              try {
                const request = { kind: family.kind, id: family.id };
                const first = await successful("read_document", request);
                assert.equal(first.id, family.id);
                assert.equal(first.complete, false);
                assert.ok(first.cursor);
                assert.equal(first.items.length, 20);
                assert.ok(
                  Buffer.byteLength(JSON.stringify(first)) <= 20 * 1024,
                );
                assert.equal(
                  (await invoke("read_document", { ...request, id: "foreign" }))
                    .isError,
                  true,
                );
                assert.equal(
                  (
                    await invoke("read_document", {
                      kind: "work_history",
                      id: production._id,
                      cursor: first.cursor,
                    })
                  ).isError,
                  true,
                );
                const all = [...first.items];
                let cursor = first.cursor;
                while (cursor) {
                  const next = await successful("read_document", {
                    ...request,
                    cursor,
                  });
                  all.push(...next.items);
                  cursor = next.cursor;
                }
                assert.ok(all.length >= 25);
                const serialized = JSON.stringify(all);
                assert.ok(!serialized.includes("PRIVATE-HISTORY-MARKER"));
                assert.ok(!serialized.includes(String(foreign._id)));
                assert.ok(!serialized.includes(String(misplaced._id)));
                if (family.kind === "production_history") {
                  assert.equal(
                    all.find((item) => item.productionId === rows[0]._id)
                      .documentVersion,
                    1,
                  );
                  assert.equal(
                    all.some((item) => item.document !== undefined),
                    false,
                  );
                } else {
                  const detail = await successful(
                    "read_document",
                    all.find(
                      (item) =>
                        item.document.id ===
                        (family.kind === "acceptance_history"
                          ? rows[0]._id
                          : family.kind === "human_history"
                            ? (rows[0] as typeof receipt).result.humanRequest
                                .requestId
                            : rows[0]._id),
                    ).document,
                  );
                  assert.equal(detail.complete, true);
                  assert.ok(
                    !JSON.stringify(detail).includes("PRIVATE-HISTORY-MARKER"),
                  );
                  if (family.kind === "execution_history") {
                    assert.equal(detail.value.runId, rows[0]._id);
                    assert.equal(
                      (
                        await invoke("read_document", {
                          kind: "execution",
                          id: foreign._id,
                        })
                      ).isError,
                      true,
                    );
                    assert.equal(
                      (
                        await invoke("read_document", {
                          kind: "execution",
                          id: misplaced._id,
                        })
                      ).isError,
                      true,
                    );
                  }
                  if (family.kind === "human_history")
                    assert.equal(detail.value.status, "pending");
                }
                await db
                  .collection(family.name)
                  .deleteOne({ _id: rows[0]._id });
                assert.equal(
                  (
                    await invoke("read_document", {
                      ...request,
                      cursor: first.cursor,
                    })
                  ).isError,
                  true,
                );
              } finally {
                await db.collection(family.name).deleteMany({
                  _id: {
                    $in: [...rows, foreign, misplaced].map((row) => row._id),
                  },
                });
              }
            }
          },
        );
        await t.test(
          "unpaid preparation uses registered native work and retains the exact prepared identity",
          async () => {
            const before = await successful("context", {});
            const indexed = await successful("index", {
              subjects: [
                {
                  id: "sample-prepare",
                  kind: "style-sample",
                  label: "Style sample",
                  pageRole: null,
                },
              ],
              artifacts: [
                {
                  artifactId: "sample-output",
                  subjectId: "sample-prepare",
                  kind: "reference",
                },
                {
                  artifactId: "sample-spec",
                  subjectId: "sample-prepare",
                  kind: "image-spec",
                },
                {
                  artifactId: "sample-style",
                  subjectId: "book-subject",
                  kind: "style",
                },
              ],
              fence: before.fence,
            });
            const contents = [
              {
                kind: "image-spec",
                purpose: "Show the selected style",
                requiredFeatures: [],
                style: "watercolor",
              },
              {
                kind: "style",
                direction: "warm watercolor",
                letteringDirection: "none",
                exclusions: [],
              },
            ];
            const sources = contents.map((content, i) => {
              const row = revisionV2Schema.parse({
                ...revision,
                _id: "prepare-source-" + i,
                subjectId: i ? "book-subject" : "sample-prepare",
                artifactId: i ? "sample-style" : "sample-spec",
                kind: content.kind,
                content,
                contentHash: fingerprint(content),
                sources: [],
                assets: [],
              });
              return {
                row,
                source: {
                  artifactId: row.artifactId,
                  revisionId: row._id,
                  contentHash: row.contentHash,
                  content,
                },
              };
            });
            await db
              .collection("bookletRevisions")
              .insertMany(sources.map(({ row }) => row) as never);
            const child = {
              contractVersion: 2,
              invocationId: "prepare-invocation",
              callId: "prepare-action",
              service: "image-executor",
              operation: "prepare",
              intent: "create",
              items: [
                {
                  itemId: "prepare-item",
                  targetId: "sample-prepare",
                  input: {
                    imageKind: "style-sample",
                    specification: contents[0],
                    style: contents[1],
                    settings: {
                      mode: "generate",
                      model: "gpt-image-2.5-sunburst",
                      count: 3,
                      canvas: { width: 1024, height: 1024 },
                      quality: "high",
                      background: "opaque",
                      format: "png",
                    },
                  },
                },
              ],
              sources: sources.map(({ source }) => source),
              references: [],
              constraints: {},
            };
            const request = {
              action: "register",
              childRequest: child,
              requestHash: fingerprint(child),
              targets: ["sample-output"],
              fence: indexed.fence,
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...request,
                  targets: ["story-v2"],
                })
              ).isError,
              true,
            );
            const altered = {
              ...child,
              items: [
                {
                  ...child.items[0],
                  input: {
                    ...child.items[0].input,
                    style: {
                      ...contents[1],
                      direction: "unselected",
                    },
                  },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...request,
                  childRequest: altered,
                  requestHash: fingerprint(altered),
                })
              ).isError,
              true,
            );
            const registered = await successful("begin_work", request);
            assert.deepEqual(
              await successful("begin_work", request),
              registered,
            );
            const work = await db
              .collection("bookletWork")
              .findOne({ productionId: production._id, callId: child.callId });
            assert.equal(work!.category, "nonPaid");
            const facts = await successful("context", {});
            const planned = runNativeCode("manager", "guard", {
              context: JSON.stringify(facts),
              decision: {
                action: child.service,
                request_json: JSON.stringify(child),
                reason: "Prepare the selected image without payment",
              },
            });
            assert.equal(planned.paid, "no");
            assert.equal(planned.dispatchChild, "dispatch");
            const intent = await successful(
              "checkpoint",
              JSON.parse(planned.checkpoint),
            );
            const ready = runNativeCode("manager", "saved", {
              raw: { result: intent },
              context: JSON.stringify(facts),
              request: planned.request,
              dispatch: planned.dispatch,
              action: child.service,
            });
            // #251: the picture's preparation is refused while story work is saved but
            // not accepted, before it is spent; marked accepted here for this dispatch
            // only (fixture state), since the Generate's refusal is tested below.
            const earlyPrepare = await invoke(
              "begin_work",
              JSON.parse(ready.dispatch),
            );
            assert.equal(earlyPrepare.isError, true);
            assert.match(
              earlyPrepare.content[0].text,
              /Reason: Review and accept story-v2 first: the story stage locks when the first picture starts\.$/,
            );
            const storyBefore = (await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never }))!.subjects
              .flatMap((s: { artifacts: unknown[] }) => s.artifacts)
              .find((a: { id: string }) => a.id === "story-v2");
            const markStory = (id: string | null) =>
              db.collection("bookletProductions").updateOne(
                { _id: production._id as never },
                {
                  $set: {
                    "subjects.$[].artifacts.$[a].acceptedRevisionId": id,
                  },
                },
                { arrayFilters: [{ "a.id": "story-v2" }] },
              );
            await markStory(storyBefore.currentRevisionId);
            const dispatched = await successful(
              "begin_work",
              JSON.parse(ready.dispatch),
            );
            await markStory(storyBefore.acceptedRevisionId);
            assert.deepEqual(
              await successful("begin_work", JSON.parse(ready.dispatch)),
              dispatched,
            );
            const result = JSON.parse(
              runNativeCode("image-executor", "validate", {
                request: ready.request,
              }).result,
            );
            const prepared = result.items[0].prepared;
            const { requestHash, ...body } = prepared;
            assert.equal(prepared.callId, child.callId);
            assert.equal(requestHash, fingerprint(body));
            const review = {
              ...child,
              invocationId: "preflight-invocation",
              callId: "preflight-action",
              service: "quality-reviewer",
              operation: "image_request",
              items: [
                {
                  itemId: "preflight-item",
                  input: {
                    targetIds: ["sample-output"],
                    targetHash: prepared.requestHash,
                    prepared,
                    referencePositions: [],
                  },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  action: "register",
                  childRequest: review,
                  requestHash: fingerprint(review),
                  targets: ["sample-output"],
                  fence: dispatched.fence,
                })
              ).isError,
              true,
            );
            const parent = await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" });
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "prepare-execution",
                    nodeId: "child-image-executor",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            const observed = await successful("context", {});
            assert.equal(
              observed.usage.workAttempts.nonPaid,
              facts.usage.workAttempts.nonPaid + 1,
            );
            assert.equal(
              observed.usage.workAttempts.paidImage,
              facts.usage.workAttempts.paidImage,
            );
            const consumed = runNativeCode("manager", "consume", {
              raw: { result },
              action: child.service,
              request: ready.request,
              context: { result: observed },
              version: intent.checkpointVersion,
            });
            const state = JSON.parse(consumed.checkpoint).state;
            assert.deepEqual(state.lastResult.document, {
              kind: "work",
              id: child.callId,
            });
            assert.equal(state.lastResult.requestHash, fingerprint(child));
            await successful("checkpoint", JSON.parse(consumed.checkpoint));
            const retained = await db
              .collection("bookletWork")
              .findOne({ productionId: production._id, callId: child.callId });
            assert.deepEqual(retained!.resultPayload, result);
            assert.equal(
              (
                await invoke("begin_work", {
                  action: "dispatch",
                  callId: child.callId,
                  requestHash: fingerprint(child),
                  fence: (await successful("context", {})).fence,
                })
              ).isError,
              true,
            );
            const preflight = {
              action: "register",
              childRequest: review,
              requestHash: fingerprint(review),
              targets: ["sample-output"],
              fence: (await successful("context", {})).fence,
            };
            // A self-consistent prompt/hash is insufficient without the exact native preparation.
            const forgedPrepared = { ...body, prompt: body.prompt + "changed" };
            const forgedHash = fingerprint(forgedPrepared);
            const forged = {
              ...review,
              items: [
                {
                  ...review.items[0],
                  input: {
                    ...review.items[0].input,
                    targetHash: forgedHash,
                    prepared: { ...forgedPrepared, requestHash: forgedHash },
                  },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...preflight,
                  childRequest: forged,
                  requestHash: fingerprint(forged),
                })
              ).isError,
              true,
            );
            const registeredReview = await successful("begin_work", preflight);
            const reviewDispatch = await successful("begin_work", {
              action: "dispatch",
              callId: review.callId,
              requestHash: preflight.requestHash,
              fence: registeredReview.fence,
            });
            const reviewed = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(review),
                response: {
                  items: [
                    {
                      itemId: "preflight-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "sample-output",
                          content: {
                            coverage: {
                              targetIds: ["sample-output"],
                              referencePositions: [],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const reviewSession = db.client.startSession();
            try {
              await reviewSession.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "preflight-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(reviewed) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  reviewSession,
                ),
              );
            } finally {
              await reviewSession.endSession();
            }
            const assessment = await successful("record_assessment", {
              assessment: reviewed.items[0].proposals[0].content,
              executionLocator: {
                runId: parent!.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "preflight-execution",
              },
              fence: reviewDispatch.fence,
            });
            assert.equal(assessment.complete, true);
            const accepted = await db
              .collection("bookletAssessments")
              .findOne({ _id: assessment.assessmentId as never });
            assert.equal(accepted!.assessment.targetHash, prepared.requestHash);
            assert.equal(
              accepted!.assessment.requestHash,
              prepared.requestHash,
            );
            const generation = {
              ...child,
              invocationId: "generate-invocation",
              callId: "generate-action",
              operation: "generate",
              items: [
                {
                  itemId: "generate-item",
                  targetId: "sample-prepare",
                  input: { prepared },
                },
              ],
            };
            const generationRequest = {
              action: "register",
              childRequest: generation,
              requestHash: fingerprint(generation),
              targets: ["sample-output"],
              fence: assessment.fence,
            };
            const forgedGeneration = {
              ...generation,
              items: [
                {
                  ...generation.items[0],
                  input: {
                    prepared: {
                      ...forgedPrepared,
                      requestHash: forgedHash,
                    },
                  },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...generationRequest,
                  childRequest: forgedGeneration,
                  requestHash: fingerprint(forgedGeneration),
                })
              ).isError,
              true,
            );
            const imageRegistered = await successful(
              "begin_work",
              generationRequest,
            );
            // #251: the first picture locks the story stage, so story work saved but
            // not accepted refuses the picture by name until record_acceptance accepts it.
            // Here the manuscript's newest revision was saved but never accepted (the
            // acceptance subtest above removed its acceptance).
            const beforeLock = (await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never }))!;
            assert.equal(beforeLock.stageLocks.story, null);
            const saved = beforeLock.subjects[0].artifacts.find(
              (artifact: { id: string }) => artifact.id === "story-v2",
            )!;
            assert.ok(saved.currentRevisionId);
            assert.notEqual(saved.acceptedRevisionId, saved.currentRevisionId);
            const unacceptedStory = await invoke("begin_work", {
              action: "dispatch",
              callId: generation.callId,
              requestHash: generationRequest.requestHash,
              fence: (await successful("context", {})).fence,
            });
            assert.equal(unacceptedStory.isError, true);
            assert.match(
              unacceptedStory.content[0].text,
              /Reason: Review and accept story-v2 first: the story stage locks when the first picture starts\.$/,
            );
            assert.equal(
              (await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }))!.stageLocks.story,
              null,
            );
            const savedRow = (await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: saved.currentRevisionId }))!;
            // That revision cites the group-review fixture's concept, which was stored
            // without being made current; accepting the manuscript makes the book depend
            // on it, so it is recorded as accepted here (fixture state only).
            assert.deepEqual(
              savedRow.sources.map((source) => source.revisionId),
              ["group-concept-revision"],
            );
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "subjects.$[s].artifacts.$[a].currentRevisionId":
                    "group-concept-revision",
                  "subjects.$[s].artifacts.$[a].acceptedRevisionId":
                    "group-concept-revision",
                },
              },
              {
                arrayFilters: [
                  { "s.artifacts.id": "group-concept" },
                  { "a.id": "group-concept" },
                ],
              },
            );
            // The context names it, so the Manager reviews and accepts it rather than
            // reading a null acceptanceReview as the manifest's (#251, Book A).
            const listed = await successful("context", {});
            assert.deepEqual(
              listed.unaccepted.find(
                (row: { artifactId: string }) => row.artifactId === "story-v2",
              ),
              {
                artifactId: "story-v2",
                kind: saved.kind,
                reason: saved.acceptedRevisionId
                  ? "newer-revision"
                  : "never-accepted",
              },
            );
            // Regression guard (main already allows it, #64): in Book A's state, a story
            // locked with this revision saved and never accepted, it is still accepted.
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "stageLocks.story": {
                    operationId: "book-a-lock",
                    lockedAt: new Date(),
                    sourceRevisionIds: [],
                  },
                },
              },
            );
            await successful("record_acceptance", {
              revisionId: savedRow._id,
              contentHash: savedRow.contentHash,
              targetIds: [savedRow.artifactId],
              assetIds: savedRow.assets.map((asset) => asset.assetId),
              fence: (await successful("context", {})).fence,
            });
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: production._id as never },
                { $set: { "stageLocks.story": null } },
              );
            assert.equal(
              ((await successful("context", {})).unaccepted ?? []).some(
                (row: { artifactId: string }) => row.artifactId === "story-v2",
              ),
              false,
            );
            // #271: the index is bounded by what the Manager is shown, not by the revision
            // IDs it never is: a finished page left out of it was made again.
            const { subjects } = (await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never }))!;
            const pages = Array.from({ length: 24 }, (_, n) => ({
              id: "bound-page-" + n,
              kind: "page",
              label: "Page " + n,
              pageRole: "story",
              artifacts: ["page-spec", "page-image"].map((kind) => {
                const revision = randomUUID();
                return {
                  id: `bound-page-${n}-${kind}`,
                  kind,
                  currentRevisionId: revision,
                  acceptedRevisionId: revision,
                };
              }),
            }));
            const setSubjects = (value: unknown[]) =>
              db
                .collection("bookletProductions")
                .updateOne(
                  { _id: production._id as never },
                  { $set: { subjects: value } },
                );
            await setSubjects(pages);
            try {
              const whole = await successful("context", {});
              assert.deepEqual(whole.indexOmitted, []);
              assert.equal(whole.indexComplete, true);
            } finally {
              await setSubjects(subjects);
            }
            const newerAssessmentIds = Array.from(
              { length: 9 },
              (_, i) => "newer-preflight-preview-" + i,
            );
            await db.collection("bookletAssessments").insertMany(
              newerAssessmentIds.map((_id, i) => ({
                ...accepted!,
                _id,
                callId: _id,
                assessment: {
                  ...accepted!.assessment,
                  mode: "text",
                  targetHash: "0".repeat(64),
                },
                createdAt: new Date(Date.now() + i + 1000),
              })) as never,
            );
            const imageContext = await successful("context", {});
            assert.equal(imageContext.usage.canDispatchImage, true);
            assert.equal(imageContext.assessmentsComplete, false);
            assert.equal(
              imageContext.assessments.some(
                (row: { assessmentId: string }) =>
                  row.assessmentId === assessment.assessmentId,
              ),
              false,
            );
            assert.equal(
              imageContext.work.find(
                (row: { callId: string }) => row.callId === generation.callId,
              ).preflight.targetHash,
              prepared.requestHash,
            );
            const imagePlan = runNativeCode("manager", "guard", {
              context: JSON.stringify(imageContext),
              decision: {
                action: generation.service,
                request_json: JSON.stringify(generation),
                reason: "Generate the reviewed exact request",
              },
            });
            assert.equal(imagePlan.paid, "yes");
            await db
              .collection("bookletAssessments")
              .deleteMany({ _id: { $in: newerAssessmentIds as never[] } });
            assert.equal(
              JSON.parse(imagePlan.dispatch).requestHash,
              generationRequest.requestHash,
            );
            assert.equal(
              runNativeCode("image-executor", "validate", {
                request: JSON.stringify(generation),
                execution_ready: "true",
              }).count,
              3,
            );
            const imageIntent = await successful(
              "checkpoint",
              JSON.parse(imagePlan.checkpoint),
            );
            const imageReady = runNativeCode("manager", "saved", {
              raw: { result: imageIntent },
              context: JSON.stringify(imageContext),
              request: imagePlan.request,
              dispatch: imagePlan.dispatch,
              action: generation.service,
            });
            const imageDispatch = await successful(
              "begin_work",
              JSON.parse(imageReady.dispatch),
            );
            assert.deepEqual(
              await successful("begin_work", JSON.parse(imageReady.dispatch)),
              imageDispatch,
            );
            assert.ok(imageDispatch.fence > imageRegistered.fence);
            const nativeFiles = ["original-one", "original-two"].map((id) => {
              const related_id = randomUUID();
              return {
                id,
                type: "image",
                transfer_method: "tool_file",
                related_id,
                url: `https://offline.invalid/files/tools/${related_id}.png?timestamp=1&nonce=fixture&sign=fixture`,
              };
            });
            const imageResult = JSON.parse(
              runNativeCode("image-executor", "generate-result", {
                request: imageReady.request,
                files: nativeFiles,
              }).result,
            );
            assert.equal(imageResult.status, "partial");
            const imageSession = db.client.startSession();
            try {
              await imageSession.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "generate-execution",
                    nodeId: "child-image-executor",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: {
                      json: [{ result: JSON.stringify(imageResult) }],
                    },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  imageSession,
                ),
              );
            } finally {
              await imageSession.endSession();
            }
            const imageFacts = await successful("context", {});
            assert.equal(
              imageFacts.usage.workAttempts.paidImage,
              imageContext.usage.workAttempts.paidImage + 1,
            );
            const imageConsumed = runNativeCode("manager", "consume", {
              raw: { result: imageResult },
              action: generation.service,
              request: imageReady.request,
              context: { result: imageFacts },
              version: imageIntent.checkpointVersion,
            });
            assert.equal(
              JSON.parse(imageConsumed.checkpoint).state.lastResult.status,
              "partial",
            );
            await successful(
              "checkpoint",
              JSON.parse(imageConsumed.checkpoint),
            );
            const imageWork = await db.collection("bookletWork").findOne({
              productionId: production._id,
              callId: generation.callId,
            });
            assert.equal(imageWork!.category, "paidImage");
            assert.deepEqual(imageWork!.resultPayload, imageResult);
            assert.equal(
              (
                await invoke("begin_work", {
                  action: "dispatch",
                  callId: generation.callId,
                  requestHash: fingerprint(generation),
                  fence: (await successful("context", {})).fence,
                })
              ).isError,
              true,
            );
            const media = bookletMedia(
              db,
              { uid: "owner", authTime: 1 },
              { documentVersion: 2, store: null },
            );
            const bytes = await sharp({
              create: {
                width: 1024,
                height: 1024,
                channels: 3,
                background: "red",
              },
            })
              .png()
              .toBuffer();
            const input = {
              operationId: generation.callId,
              outputKey: generation.callId + ":0",
              sha256: sha(bytes),
              mime: "image/png",
            };
            const originalRequest = {
              callId: generation.callId,
              outputKey: input.outputKey,
              nativeFile: nativeFiles[0],
              fence: (await successful("context", {})).fence,
            };
            assert.equal(
              (
                await invoke("retain_original", {
                  ...originalRequest,
                  nativeFile: {
                    ...nativeFiles[0],
                    url: "https://foreign.invalid/image.png",
                  },
                })
              ).isError,
              true,
            );
            const previousFetch = globalThis.fetch;
            const previousMode = process.env.DIFY_MODE,
              previousBase = process.env.DIFY_BASE_URL;
            let downloads = 0;
            globalThis.fetch = async (url, options) => {
              assert.equal(String(url), nativeFiles[0].url);
              assert.equal(options?.redirect, "error");
              downloads++;
              return new Response(new Uint8Array(bytes), {
                headers: { "content-type": "image/png" },
              });
            };
            process.env.DIFY_MODE = "live";
            process.env.DIFY_BASE_URL = "https://offline.invalid/v1";
            try {
              // A failed download stores nothing. Only an expired link (403) records the work as failed.
              const workKey = {
                productionId: production._id,
                callId: generation.callId,
              };
              const stored = (await db
                .collection("bookletWork")
                .findOne(workKey))!;
              const assetsNow = () =>
                db.collection("bookletAssets").countDocuments({
                  productionId: production._id,
                  operationId: generation.callId,
                });
              const assetsBefore = await assetsNow();
              const failing = {
                callId: originalRequest.callId,
                outputKey: originalRequest.outputKey,
                fence: originalRequest.fence,
              };
              globalThis.fetch = async () => new Response("", { status: 500 });
              assert.equal(
                (await invoke("retain_original", failing)).isError,
                true,
              );
              assert.equal(
                (await db.collection("bookletWork").findOne(workKey))!.status,
                stored.status,
              );
              globalThis.fetch = async () => new Response("", { status: 403 });
              const expired = await invoke("retain_original", failing);
              assert.equal(expired.isError, true);
              assert.match(
                JSON.stringify(expired),
                /Pause: the picture was drawn but its download link expired/,
              );
              const failedRow = (await db
                .collection("bookletWork")
                .findOne(workKey))!;
              assert.equal(failedRow.status, "failed");
              assert.equal(failedRow.retryable, false);
              assert.match(failedRow.failureReason, /download link expired/);
              assert.equal(await assetsNow(), assetsBefore);
              // The rest of the test continues with the work as the provider left it.
              await db
                .collection("bookletWork")
                .replaceOne(workKey, stored as never);
              globalThis.fetch = async (url, options) => {
                assert.equal(String(url), nativeFiles[0].url);
                assert.equal(options?.redirect, "error");
                downloads++;
                return new Response(new Uint8Array(bytes), {
                  headers: { "content-type": "image/png" },
                });
              };
              // The observed file is stored with the work: the Manager need not copy its signed link.
              const byOutput = {
                callId: originalRequest.callId,
                outputKey: originalRequest.outputKey,
                fence: originalRequest.fence,
              };
              const original = await successful("retain_original", byOutput);
              assert.equal(original.asset.sha256, sha(bytes));
              assert.deepEqual(
                await successful("retain_original", byOutput),
                original,
              );
              const copied = await successful("retain_original", {
                ...originalRequest,
                fence: original.fence,
              });
              assert.deepEqual(copied.asset, original.asset);
              assert.equal(downloads, 1);
            } finally {
              globalThis.fetch = previousFetch;
              if (previousMode === undefined) delete process.env.DIFY_MODE;
              else process.env.DIFY_MODE = previousMode;
              if (previousBase === undefined) delete process.env.DIFY_BASE_URL;
              else process.env.DIFY_BASE_URL = previousBase;
            }
            await assert.rejects(
              media.retainOriginal(
                production._id,
                { ...input, outputKey: "invented" },
                bytes,
              ),
              /observed image output/,
            );
            const smaller = await sharp(bytes)
              .resize(512, 512)
              .png()
              .toBuffer();
            await assert.rejects(
              media.retainOriginal(
                production._id,
                {
                  ...input,
                  outputKey: generation.callId + ":1",
                  sha256: sha(smaller),
                },
                smaller,
              ),
              /the original's differ from the prepared request/,
            );
            const jpeg = await sharp(bytes).jpeg().toBuffer();
            await assert.rejects(
              media.retainOriginal(
                production._id,
                {
                  ...input,
                  outputKey: generation.callId + ":1",
                  sha256: sha(jpeg),
                  mime: "image/jpeg",
                },
                jpeg,
              ),
              /format differs/,
            );
            // A known result can finish storage when its Manager can no longer dispatch.
            const expiredToken = randomBytes(32).toString("base64url");
            await db.collection("runCapabilities").insertOne({
              _id: sha(expiredToken) as never,
              uid: "owner",
              jobId: "run-v2",
              clientId: "fixture",
              operations: bookletMcpToolsV2.map((tool) => tool.name),
              expiresAt: new Date(0),
            });
            const workCount = await db
              .collection("bookletWork")
              .countDocuments({ productionId: production._id });
            assert.equal(
              (
                await invoke(
                  "begin_work",
                  JSON.parse(imageReady.dispatch),
                  expiredToken,
                )
              ).isError,
              true,
            );
            await db
              .collection("aiJobs")
              .updateOne(
                { _id: "run-v2" as never },
                { $set: { cancelRequested: true } },
              );
            let first;
            try {
              assert.equal(
                (await invoke("begin_work", JSON.parse(imageReady.dispatch)))
                  .isError,
                true,
              );
              first = await media.retainOriginal(production._id, input, bytes);
              assert.deepEqual(
                await media.retainOriginal(production._id, input, bytes),
                first,
              );
              assert.deepEqual(
                (await media.read(production._id, first.id)).bytes,
                bytes,
              );
              const secondBytes = await sharp(bytes)
                .tint("blue")
                .png()
                .toBuffer();
              const second = await media.retainOriginal(
                production._id,
                {
                  ...input,
                  outputKey: generation.callId + ":1",
                  sha256: sha(secondBytes),
                },
                secondBytes,
              );
              assert.notEqual(second.id, first.id);
              assert.equal(second.originalAssetId, null);
              assert.deepEqual(
                (await media.read(production._id, second.id)).bytes,
                secondBytes,
              );
              await assert.rejects(
                media.retainOriginal(production._id, input, secondBytes),
                /correct hash/,
              );
              await assert.rejects(
                bookletMedia(
                  db,
                  { uid: "foreign", authTime: 1 },
                  { documentVersion: 2, store: null },
                ).read(production._id, first.id),
              );
              assert.equal(
                await db.collection("bookletAssets").countDocuments({
                  productionId: production._id,
                  operationId: generation.callId,
                  originalAssetId: null,
                }),
                2,
              );
              assert.equal(
                await db
                  .collection("bookletWork")
                  .countDocuments({ productionId: production._id }),
                workCount,
              );
            } finally {
              await db
                .collection("aiJobs")
                .updateOne(
                  { _id: "run-v2" as never },
                  { $set: { cancelRequested: false } },
                );
            }
          },
        );
        await t.test(
          "original source delivery preserves ordered bytes and binds visual child inputs without binary JSON",
          async () => {
            const media = bookletMedia(
              db,
              { uid: "owner", authTime: 1 },
              { documentVersion: 2, store: null },
            );
            const assets = await db
              .collection<BookletAsset>("bookletAssets")
              .find({
                productionId: production._id,
                operationId: "generate-action",
                originalAssetId: null,
              })
              .sort({ outputKey: -1 })
              .toArray();
            assert.equal(assets.length, 2);
            const references = assets.map((asset) => ({
              assetId: asset._id,
              sha256: asset.sha256,
              bytes: asset.bytes,
            }));
            const request = { sources: [], references };
            const response = await invoke("sources", request);
            assert.notEqual(response.isError, true, JSON.stringify(response));
            assert.deepEqual(response.structuredContent, {
              result: { references },
            });
            assert.ok(
              !JSON.stringify(response.structuredContent).includes("data"),
            );
            const images = response.content.filter(
              (block: { type: string }) => block.type === "image",
            );
            assert.equal(images.length, 2);
            for (const [i, image] of images.entries()) {
              const original = await media.read(
                production._id,
                references[i].assetId,
              );
              assert.deepEqual(
                Buffer.from(image.data, "base64"),
                original.bytes,
              );
              assert.equal(image.mimeType, original.asset.mime);
            }
            const tooSmall = mcpLimitsSchema.parse({
              requestBytes: 2097152,
              toolResultBytes: 1024,
              responseBytes: 4096,
            });
            assert.equal(
              (await invoke("sources", request, v2Token, tooSmall)).isError,
              true,
            );
            for (const change of [
              { sha256: "f".repeat(64) },
              { bytes: references[0].bytes + 1 },
              { assetId: "foreign" },
            ])
              assert.equal(
                (
                  await invoke("sources", {
                    ...request,
                    references: [{ ...references[0], ...change }],
                  })
                ).isError,
                true,
              );
            assert.equal(
              (
                await invoke("sources", {
                  ...request,
                  references: references.map((ref) => ({
                    ...ref,
                    bytes: 5 * 1024 * 1024,
                  })),
                })
              ).isError,
              true,
            );
            const derivative = await media.derivative(
              production._id,
              references[0].assetId,
              512,
            );
            assert.equal(
              (
                await invoke("sources", {
                  sources: [],
                  references: [
                    {
                      assetId: derivative.id,
                      sha256: derivative.sha256,
                      bytes: derivative.bytes,
                    },
                  ],
                })
              ).isError,
              true,
            );

            const specSource = await db
              .collection("bookletRevisions")
              .findOne({ _id: "prepare-source-0" as never });
            const styleSource = await db
              .collection("bookletRevisions")
              .findOne({ _id: "prepare-source-1" as never });
            const child = {
              contractVersion: 2,
              invocationId: "prepare-edit",
              callId: "prepare-edit",
              service: "image-executor",
              operation: "prepare",
              intent: "create",
              items: [
                {
                  itemId: "prepare-edit-item",
                  targetId: "sample-prepare",
                  input: {
                    imageKind: "style-sample",
                    specification: specSource!.content,
                    style: styleSource!.content,
                    settings: {
                      mode: "edit",
                      model: "gpt-image-2.5-sunburst",
                      count: 1,
                      canvas: { width: 1024, height: 1024 },
                      quality: "high",
                      background: "opaque",
                      format: "png",
                    },
                  },
                },
              ],
              sources: [specSource!, styleSource!].map((source) => ({
                artifactId: source.artifactId,
                revisionId: source._id,
                contentHash: source.contentHash,
                content: source.content,
              })),
              references,
              constraints: {},
            };
            const current = await successful("context", {});
            const registered = await successful("begin_work", {
              action: "register",
              childRequest: child,
              requestHash: fingerprint(child),
              targets: ["sample-output"],
              fence: current.fence,
            });
            const files = references.map(() => ({ related_id: randomUUID() })); // Synthetic target conversion; no Dify execution.
            const bound = JSON.parse(
              runNativeCode("manager", "bind-originals", {
                raw: response.structuredContent,
                request: JSON.stringify(child),
                files,
              }).request,
            );
            assert.deepEqual(
              bound.references.map(
                (ref: { nativeFileId: string }) => ref.nativeFileId,
              ),
              files.map((file) => file.related_id),
            );
            const prepared = JSON.parse(
              runNativeCode("image-executor", "validate", {
                request: JSON.stringify(bound),
                references: files,
              }).result,
            ).items[0].prepared;
            assert.deepEqual(prepared.references, references);
            assert.equal(prepared.settings.mode, "edit");
            assert.equal(
              (
                await successful("begin_work", {
                  action: "dispatch",
                  callId: child.callId,
                  requestHash: fingerprint(child),
                  fence: registered.fence,
                })
              ).status,
              "dispatching",
            );
          },
        );
        await t.test(
          "image outputs publish once per original and visual review binds the saved image to actual pixels",
          async () => {
            const assets = await db
              .collection<BookletAsset>("bookletAssets")
              .find({
                productionId: production._id,
                operationId: "generate-action",
                originalAssetId: null,
              })
              .sort({ outputKey: 1 })
              .toArray();
            const producer = await db.collection("bookletWork").findOne({
              productionId: production._id,
              callId: "generate-action",
            });
            const current = await successful("context", {});
            const request = {
              artifactId: "sample-output",
              content: {
                kind: "reference",
                asset: {
                  assetId: assets[0]._id,
                  sha256: assets[0].sha256,
                },
              },
              assets: [{ assetId: assets[0]._id, sha256: assets[0].sha256 }],
              sources: producer!.sources,
              evidence: producer!.evidenceIds,
              mutationKey: "image-output-zero",
              fence: current.fence,
            };
            assert.equal(
              (
                await invoke("save_revision", {
                  ...request,
                  content: {
                    ...request.content,
                    asset: {
                      ...request.content.asset,
                      sha256: "f".repeat(64),
                    },
                  },
                })
              ).isError,
              true,
            );
            const first = await successful("save_revision", request);
            assert.deepEqual(await successful("save_revision", request), first);
            const other = {
              ...request,
              content: {
                kind: "reference",
                asset: { assetId: assets[1]._id, sha256: assets[1].sha256 },
              },
              assets: [{ assetId: assets[1]._id, sha256: assets[1].sha256 }],
              mutationKey: "image-output-one",
              fence: first.fence,
            };
            const second = await successful("save_revision", other);
            assert.notEqual(first.revisionId, second.revisionId);
            assert.equal(
              (
                await successful("save_revision", {
                  ...other,
                  mutationKey: "same-output-new-key",
                  fence: second.fence,
                })
              ).revisionId,
              second.revisionId,
            );
            const replayed = await successful("save_revision", {
              ...request,
              mutationKey: "old-output-new-key",
              fence: (await successful("context", {})).fence,
            });
            assert.equal(replayed.revisionId, first.revisionId);
            const pointers = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(
              pointers!.subjects
                .find(
                  (subject: { id: string }) => subject.id === "sample-prepare",
                )
                .artifacts.find(
                  (artifact: { id: string }) => artifact.id === "sample-output",
                ).currentRevisionId,
              second.revisionId,
            );
            assert.equal(
              await db.collection("bookletRevisions").countDocuments({
                productionId: production._id,
                artifactId: "sample-output",
                "provenance.operationId": producer!.callId,
              }),
              2,
            );
            assert.ok(
              (await db
                .collection<BookletAsset>("bookletAssets")
                .findOne({ _id: assets[1]._id }))!.attachments.includes(
                second.revisionId,
              ),
            );
            const selected = await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: second.revisionId });
            assert.deepEqual(selected!.content, other.content);
            const replacement = await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: "prepare-source-1" });
            const references = [assets[1], assets[0]].map((asset) => ({
              assetId: asset._id,
              sha256: asset.sha256,
              bytes: asset.bytes,
            }));
            const child = {
              contractVersion: 2,
              invocationId: "visual-review",
              callId: "visual-review",
              service: "quality-reviewer",
              operation: "image",
              intent: "create",
              items: [
                {
                  itemId: "visual-item",
                  input: {
                    targetIds: ["sample-output"],
                    targetHash: selected!.contentHash,
                    referencePositions: [0],
                  },
                },
              ],
              sources: [
                {
                  artifactId: selected!.artifactId,
                  revisionId: selected!._id,
                  contentHash: selected!.contentHash,
                  content: selected!.content,
                },
                {
                  artifactId: replacement!.artifactId,
                  revisionId: replacement!._id,
                  contentHash: replacement!.contentHash,
                  content: replacement!.content,
                },
              ],
              references,
              constraints: {},
            };
            const review = {
              action: "register",
              childRequest: child,
              requestHash: fingerprint(child),
              targets: ["sample-output"],
              fence: (await successful("context", {})).fence,
            };
            const omitted = {
              ...child,
              items: [
                {
                  ...child.items[0],
                  input: { ...child.items[0].input, referencePositions: [1] },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...review,
                  childRequest: omitted,
                  requestHash: fingerprint(omitted),
                })
              ).isError,
              true,
            );
            const registered = await successful("begin_work", review);
            const response = await invoke("sources", {
              sources: child.sources.map(
                ({ artifactId, revisionId, contentHash }) => ({
                  artifactId,
                  revisionId,
                  contentHash,
                }),
              ),
              references,
            });
            assert.notEqual(response.isError, true);
            const files = references.map(() => ({ related_id: randomUUID() })); // Target conversion remains unverified.
            const bound = JSON.parse(
              runNativeCode("manager", "bind-originals", {
                raw: response.structuredContent,
                request: JSON.stringify(child),
                files,
              }).request,
            );
            runNativeCode("quality-reviewer", "validate", {
              request: JSON.stringify(bound),
              references: files,
              execution_ready: "true",
            });
            const dispatched = await successful("begin_work", {
              action: "dispatch",
              callId: child.callId,
              requestHash: review.requestHash,
              fence: registered.fence,
            });
            const finding = {
              id: "visual-defect",
              criterion: "required-content",
              classification: "confirmed",
              targetId: "sample-output",
              expected: "Required feature visible",
              observed: "Required feature absent",
            };
            const result = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(bound),
                response: {
                  items: [
                    {
                      itemId: "visual-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "sample-output",
                          content: {
                            coverage: {
                              targetIds: ["sample-output"],
                              referencePositions: [0],
                            },
                            disposition: "repair",
                            findings: [finding],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const parent = await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" });
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "visual-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            const assessment = await successful("record_assessment", {
              assessment: result.items[0].proposals[0].content,
              executionLocator: {
                runId: parent!.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "visual-execution",
              },
              fence: dispatched.fence,
            });
            assert.equal(assessment.complete, true);
            const saved = await db
              .collection("bookletAssessments")
              .findOne({ _id: assessment.assessmentId as never });
            assert.deepEqual(saved!.assessment.coverage.assetIds, [
              assets[1]._id,
            ]);
            const reviewWork = await db
              .collection("bookletWork")
              .findOne({ productionId: production._id, callId: child.callId });
            const revalidation = {
              artifactId: "sample-output",
              revalidatedFrom: selected!._id,
              assets: selected!.assets,
              sources: [
                {
                  artifactId: replacement!.artifactId,
                  revisionId: replacement!._id,
                  contentHash: replacement!.contentHash,
                },
              ],
              evidence: reviewWork!.evidenceIds,
              mutationKey: "revalidate-image",
              fence: assessment.fence,
            };
            assert.equal(
              (await invoke("save_revision", { ...revalidation, sources: [] }))
                .isError,
              true,
            );
            assert.equal(
              (
                await invoke("save_revision", {
                  ...revalidation,
                  content: {
                    kind: "reference",
                    asset: { assetId: assets[0]._id, sha256: assets[0].sha256 },
                  },
                  assets: [
                    { assetId: assets[0]._id, sha256: assets[0].sha256 },
                  ],
                })
              ).isError,
              true,
            );
            const revalidated = await successful("save_revision", revalidation);
            assert.deepEqual(
              await successful("save_revision", revalidation),
              revalidated,
            );
            const rebound = await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: revalidated.revisionId });
            assert.equal(rebound!.revalidatedFrom, selected!._id);
            assert.deepEqual(rebound!.content, selected!.content);
            assert.deepEqual(rebound!.assets, selected!.assets);
            assert.deepEqual(rebound!.sources, revalidation.sources);
            const reuse = await successful("save_revision", {
              ...revalidation,
              sources: [selected!.sources[0]],
              evidence: producer!.evidenceIds,
              mutationKey: "manager-policy-reuse",
              fence: revalidated.fence,
            });
            const reused = await db
              .collection("bookletRevisions")
              .findOne({ _id: reuse.revisionId as never });
            assert.equal(reused!.revalidatedFrom, selected!._id);
            assert.deepEqual(reused!.content, selected!.content);
            assert.deepEqual(
              (await db
                .collection("bookletRevisions")
                .findOne({ _id: selected!._id as never }))!.sources,
              selected!.sources,
            );
            const after = await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: first.revisionId });
            const correction = {
              ...child,
              invocationId: "visual-correction-review",
              callId: "visual-correction-review",
              operation: "correction",
              items: [
                {
                  itemId: "correction-item",
                  input: {
                    targetIds: ["sample-output"],
                    targetHash: after!.contentHash,
                    before: selected!.content,
                    after: after!.content,
                    findings: [finding],
                    visual: true,
                    referencePositions: [0, 1],
                  },
                },
              ],
              sources: [selected!, after!].map((source) => ({
                artifactId: source.artifactId,
                revisionId: source._id,
                contentHash: source.contentHash,
                content: source.content,
              })),
            };
            const correctionRequest = {
              action: "register",
              childRequest: correction,
              requestHash: fingerprint(correction),
              targets: ["sample-output"],
              fence: (await successful("context", {})).fence,
            };
            const forged = {
              ...correction,
              items: [
                {
                  ...correction.items[0],
                  input: {
                    ...correction.items[0].input,
                    findings: [{ ...finding, observed: "Invented defect" }],
                  },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...correctionRequest,
                  childRequest: forged,
                  requestHash: fingerprint(forged),
                })
              ).isError,
              true,
            );
            const registration = await successful(
              "begin_work",
              correctionRequest,
            );
            const correctionSources = await invoke("sources", {
              sources: correction.sources.map(
                ({ artifactId, revisionId, contentHash }) => ({
                  artifactId,
                  revisionId,
                  contentHash,
                }),
              ),
              references,
            });
            assert.notEqual(correctionSources.isError, true);
            const correctedInput = JSON.parse(
              runNativeCode("manager", "bind-originals", {
                raw: correctionSources.structuredContent,
                request: JSON.stringify(correction),
                files,
              }).request,
            );
            runNativeCode("quality-reviewer", "validate", {
              request: JSON.stringify(correctedInput),
              references: files,
              execution_ready: "true",
            });
            const correctionDispatch = await successful("begin_work", {
              action: "dispatch",
              callId: correction.callId,
              requestHash: correctionRequest.requestHash,
              fence: registration.fence,
            });
            const checked = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(correctedInput),
                response: {
                  items: [
                    {
                      itemId: "correction-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "sample-output",
                          content: {
                            coverage: {
                              targetIds: ["sample-output"],
                              referencePositions: [0, 1],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const correctionSession = db.client.startSession();
            try {
              await correctionSession.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "correction-review-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(checked) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  correctionSession,
                ),
              );
            } finally {
              await correctionSession.endSession();
            }
            const recorded = await successful("record_assessment", {
              assessment: checked.items[0].proposals[0].content,
              executionLocator: {
                runId: parent!.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "correction-review-execution",
              },
              fence: correctionDispatch.fence,
            });
            assert.equal(recorded.complete, true);
            assert.deepEqual(
              checked.items[0].proposals[0].content.coverage.assetIds,
              references.map((ref) => ref.assetId),
            );
            // Exercise the paid-action boundary with synthetic native results only.
            const dispatchChild = async (
              request: Record<string, unknown>,
              correctionMetadata?: unknown,
            ) => {
              const registration = await successful("begin_work", {
                action: "register",
                childRequest: request,
                requestHash: fingerprint(request),
                targets: ["sample-output"],
                correction: correctionMetadata,
                fence: (await successful("context", {})).fence,
              });
              if (
                request.service === "image-executor" &&
                request.operation === "generate"
              )
                assert.equal(
                  runNativeCode("manager", "guard", {
                    context: JSON.stringify({
                      ...(await successful("context", {})),
                      assessments: [],
                    }),
                    decision: {
                      action: "image-executor",
                      request_json: JSON.stringify(request),
                      reason: "Correct the confirmed scoped finding",
                    },
                  }).paid,
                  "yes",
                );
              return successful("begin_work", {
                action: "dispatch",
                callId: request.callId,
                requestHash: fingerprint(request),
                fence: registration.fence,
              });
            };
            const observe = async (
              result: unknown,
              nodeId: string,
              executionId: string,
            ) => {
              const session = db.client.startSession();
              try {
                await session.withTransaction(async () =>
                  observeBookletNodeV2(
                    db,
                    parent!,
                    {
                      runId: parent!.runId!,
                      id: executionId,
                      nodeId,
                      nodeType: "tool",
                      status: "succeeded",
                      retryIndex: null,
                      iterationId: null,
                      loopId: null,
                      outputs: { json: [{ result: JSON.stringify(result) }] },
                      outputsTruncated: false,
                      error: null,
                      executionMetadata: null,
                    },
                    session,
                  ),
                );
              } finally {
                await session.endSession();
              }
            };
            const spec = await db
              .collection("bookletRevisions")
              .findOne({ _id: "prepare-source-0" as never });
            const prepare = {
              contractVersion: 2,
              invocationId: "repair-prepare",
              callId: "repair-prepare",
              service: "image-executor",
              operation: "prepare",
              intent: "revise",
              items: [
                {
                  itemId: "repair-item",
                  targetId: "sample-prepare",
                  baseline: selected!.content,
                  feedback: finding,
                  input: {
                    imageKind: "style-sample",
                    specification: spec!.content,
                    style: replacement!.content,
                    settings: {
                      mode: "generate",
                      model: "gpt-image-2.5-sunburst",
                      count: 1,
                      canvas: { width: 1024, height: 1024 },
                      quality: "high",
                      background: "opaque",
                      format: "png",
                    },
                  },
                },
              ],
              sources: [selected!, spec!, replacement!].map((source) => ({
                artifactId: source.artifactId,
                revisionId: source._id,
                contentHash: source.contentHash,
                content: source.content,
              })),
              references: [],
              constraints: {},
            };
            await dispatchChild(prepare);
            const preparedResult = JSON.parse(
              runNativeCode("image-executor", "validate", {
                request: JSON.stringify(prepare),
              }).result,
            );
            await observe(
              preparedResult,
              "child-image-executor",
              "repair-prepare-execution",
            );
            const prepared = preparedResult.items[0].prepared;
            const preflight = {
              ...prepare,
              invocationId: "repair-preflight",
              callId: "repair-preflight",
              service: "quality-reviewer",
              operation: "image_request",
              intent: "create",
              items: [
                {
                  itemId: "preflight-item",
                  input: {
                    targetIds: ["sample-output"],
                    targetHash: prepared.requestHash,
                    prepared,
                    referencePositions: [],
                  },
                },
              ],
            };
            const preflightDispatch = await dispatchChild(preflight);
            const preflightResult = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(preflight),
                response: {
                  items: [
                    {
                      itemId: "preflight-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "sample-output",
                          content: {
                            coverage: {
                              targetIds: ["sample-output"],
                              referencePositions: [],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            await observe(
              preflightResult,
              "child-quality-reviewer",
              "repair-preflight-execution",
            );
            await successful("record_assessment", {
              assessment: preflightResult.items[0].proposals[0].content,
              executionLocator: {
                runId: parent!.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "repair-preflight-execution",
              },
              fence: preflightDispatch.fence,
            });
            const generation = {
              ...prepare,
              invocationId: "repair-generate",
              callId: "repair-generate",
              operation: "generate",
              items: [{ ...prepare.items[0], input: { prepared } }],
            };
            const correctionMetadata = {
              rootId: producer!.correctionRootId,
              family: "image",
              findingIds: [finding.id],
            };
            const generated = await dispatchChild(
              generation,
              correctionMetadata,
            );
            assert.equal(generated.status, "dispatching");
            runNativeCode("image-executor", "validate", {
              request: JSON.stringify(generation),
              execution_ready: "true",
            });
            const imageResult = JSON.parse(
              runNativeCode("image-executor", "generate-result", {
                request: JSON.stringify(generation),
                files: [{ id: "synthetic-repaired-original" }],
              }).result,
            );
            await observe(
              imageResult,
              "child-image-executor",
              "repair-generate-execution",
            );
            const repairedBytes = await sharp({
              create: {
                width: 1024,
                height: 1024,
                channels: 3,
                background: "green",
              },
            })
              .png()
              .toBuffer();
            const repaired = await bookletMedia(
              db,
              { uid: "owner", authTime: 1 },
              { documentVersion: 2, store: null },
            ).retainOriginal(
              production._id,
              {
                operationId: generation.callId,
                outputKey: generation.callId + ":0",
                sha256: sha(repairedBytes),
                mime: "image/png",
              },
              repairedBytes,
            );
            const repairedWork = await db.collection("bookletWork").findOne({
              productionId: production._id,
              callId: generation.callId,
            });
            const published = await successful("save_revision", {
              artifactId: "sample-output",
              content: {
                kind: "reference",
                asset: { assetId: repaired.id, sha256: repaired.sha256 },
              },
              assets: [{ assetId: repaired.id, sha256: repaired.sha256 }],
              sources: repairedWork!.sources,
              evidence: repairedWork!.evidenceIds,
              mutationKey: "publish-repaired-original",
              fence: (await successful("context", {})).fence,
            });
            assert.ok(published.revisionId);
            const allowance = await successful("read_document", {
              kind: "correction",
              id: correctionMetadata.rootId,
            });
            assert.equal(allowance.value.used, 1);
            const exhausted = {
              ...generation,
              invocationId: "repair-again",
              callId: "repair-again",
              constraints: { variant: "another" },
            };
            // Past the allowance it is refused before it is registered (#251).
            const refused = await invoke("begin_work", {
              action: "register",
              childRequest: exhausted,
              requestHash: fingerprint(exhausted),
              targets: ["sample-output"],
              correction: correctionMetadata,
              fence: published.fence,
            });
            assert.equal(refused.isError, true);
            assert.match(
              JSON.stringify(refused),
              /Ask the creator what to do with this item/,
            );
            const repairedRevision = await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: published.revisionId });
            const finalReview = {
              ...correction,
              invocationId: "repaired-review",
              callId: "repaired-review",
              items: [
                {
                  itemId: "repaired-review-item",
                  input: {
                    ...correction.items[0].input,
                    after: repairedRevision!.content,
                    targetHash: repairedRevision!.contentHash,
                  },
                },
              ],
              sources: [selected!, repairedRevision!].map((source) => ({
                artifactId: source.artifactId,
                revisionId: source._id,
                contentHash: source.contentHash,
                content: source.content,
              })),
              references: [
                references[0],
                {
                  assetId: repaired.id,
                  sha256: repaired.sha256,
                  bytes: repaired.bytes,
                },
              ],
            };
            const finalPixels = await invoke("sources", {
              sources: finalReview.sources.map(
                ({ artifactId, revisionId, contentHash }) => ({
                  artifactId,
                  revisionId,
                  contentHash,
                }),
              ),
              references: finalReview.references,
            });
            assert.notEqual(finalPixels.isError, true);
            const finalFiles = finalReview.references.map(() => ({
              related_id: randomUUID(),
            }));
            const finalInput = JSON.parse(
              runNativeCode("manager", "bind-originals", {
                raw: finalPixels.structuredContent,
                request: JSON.stringify(finalReview),
                files: finalFiles,
              }).request,
            );
            const finalDispatch = await dispatchChild(finalReview);
            const finalResult = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(finalInput),
                response: {
                  items: [
                    {
                      itemId: "repaired-review-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "sample-output",
                          content: {
                            coverage: {
                              targetIds: ["sample-output"],
                              referencePositions: [0, 1],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            await observe(
              finalResult,
              "child-quality-reviewer",
              "repaired-review-execution",
            );
            assert.equal(
              (
                await successful("record_assessment", {
                  assessment: finalResult.items[0].proposals[0].content,
                  executionLocator: {
                    runId: parent!.runId!,
                    nodeId: "child-quality-reviewer",
                    executionId: "repaired-review-execution",
                  },
                  fence: finalDispatch.fence,
                })
              ).complete,
              true,
            );
            assert.equal(
              (
                await successful("read_document", {
                  kind: "correction",
                  id: correctionMetadata.rootId,
                })
              ).value.used,
              1,
            );
          },
        );
        await t.test(
          "specification review records only the exact retained immutable specification",
          async () => {
            const current = await successful("context", {});
            const selected = await db
              .collection("bookletRevisions")
              .findOne({ _id: "prepare-source-0" as never });
            const child = {
              contractVersion: 2,
              invocationId: "spec-review",
              callId: "spec-review",
              service: "quality-reviewer",
              operation: "specification",
              intent: "create",
              items: [
                {
                  itemId: "spec-item",
                  input: {
                    targetIds: ["sample-spec"],
                    targetHash: selected!.contentHash,
                    referencePositions: [],
                  },
                },
              ],
              sources: [
                {
                  artifactId: selected!.artifactId,
                  revisionId: selected!._id,
                  contentHash: selected!.contentHash,
                  content: selected!.content,
                },
              ],
              references: [],
              constraints: {},
            };
            const requestHash = fingerprint(child);
            const registered = await successful("begin_work", {
              action: "register",
              childRequest: child,
              requestHash,
              targets: ["sample-spec"],
              fence: current.fence,
            });
            runNativeCode("quality-reviewer", "validate", {
              request: JSON.stringify(child),
              references: [],
              execution_ready: "true",
            });
            const dispatched = await successful("begin_work", {
              action: "dispatch",
              callId: child.callId,
              requestHash,
              fence: registered.fence,
            });
            const result = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(child),
                response: {
                  items: [
                    {
                      itemId: "spec-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "sample-spec",
                          content: {
                            coverage: {
                              targetIds: ["sample-spec"],
                              referencePositions: [],
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const parent = await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" });
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "spec-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            const request = {
              assessment: result.items[0].proposals[0].content,
              executionLocator: {
                runId: parent!.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "spec-execution",
              },
              fence: dispatched.fence,
            };
            assert.equal(
              (
                await invoke("record_assessment", {
                  ...request,
                  assessment: {
                    ...request.assessment,
                    targetHash: "0".repeat(64),
                  },
                })
              ).isError,
              true,
            );
            const recorded = await successful("record_assessment", request);
            assert.equal(recorded.complete, true);
            assert.deepEqual(
              await successful("record_assessment", request),
              recorded,
            );
          },
        );
        await t.test(
          "Page Composer publishes exact pagination and composition from the retained manuscript through native boundaries",
          async () => {
            const before = await successful("context", {});
            const indexed = await successful("index", {
              subjects: [],
              artifacts: [
                {
                  subjectId: "book-subject",
                  artifactId: "completion-layout",
                  kind: "book-layout",
                },
              ],
              fence: before.fence,
            });
            assert.ok(indexed.fence > before.fence);
            // The newest call-v2 manuscript: the first picture required it accepted (#251).
            const manuscript = (await db.collection("bookletRevisions").findOne(
              {
                productionId: production._id,
                artifactId: "story-v2",
                "provenance.operationId": "call-v2",
              },
              { sort: { createdAt: -1 } },
            ))!;
            const selected = await successful("read_document", {
              kind: "revision",
              id: manuscript._id,
            });
            assert.equal(
              selected.value?.contentHash ??
                selected.sections.find(
                  (section: { key: string }) => section.key === "contentHash",
                ).value,
              manuscript.contentHash,
            );
            const p = (await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never }))!;
            const config = p.creativeConfigSnapshot;
            const lettering = manuscript.content.units.flatMap(
              (unit: {
                texts: {
                  id: string;
                  kind: string;
                  text: string;
                  speaker?: string;
                }[];
              }) =>
                unit.texts.map(({ id, ...text }) => ({
                  ...text,
                  textId: id,
                  start: 0,
                  end: [...text.text].length,
                })),
            );
            const panel = {
              id: "journey-panel",
              noText: lettering.length === 0,
              lettering,
            };
            const layout = {
              kind: "book-layout",
              canvas: {
                width: config.canvas.width,
                height: config.canvas.height,
              },
              direction: p.brief.language.direction,
              pages: [{ id: "page-v2", role: "story", panels: [panel] }],
            };
            const source = (row: typeof manuscript) => ({
              artifactId: row.artifactId,
              revisionId: row._id,
              contentHash: row.contentHash,
              content: row.content,
            });
            // Two explicit boundary journeys, not a graph runner or a model simulator.
            const publish = async (
              operation: string,
              artifactId: string,
              subjectId: string,
              sources: ReturnType<typeof source>[],
              content: unknown,
            ) => {
              const callId = "journey-" + operation;
              const child = {
                contractVersion: 2,
                invocationId: callId,
                callId,
                service: "page-composer",
                operation,
                intent: "create",
                items: [
                  {
                    itemId: callId + "-item",
                    targetId: subjectId,
                    input:
                      operation === "compose" ? { pageIds: ["page-v2"] } : {},
                  },
                ],
                sources,
                references: [],
                constraints: {
                  storyPages: config.storyPages,
                  includeCover: config.includeCover,
                  canvas: layout.canvas,
                  direction: layout.direction,
                  maxPanelsPerPage: config.maxPanelsPerPage,
                },
              };
              await successful("begin_work", {
                action: "register",
                childRequest: child,
                requestHash: fingerprint(child),
                targets: [artifactId],
                fence: (await successful("context", {})).fence,
              });
              const current = await successful("context", {});
              const plan = runNativeCode("manager", "guard", {
                context: JSON.stringify(current),
                decision: {
                  action: "page-composer",
                  request_json: JSON.stringify(child),
                  reason: "Produce the selected " + operation,
                },
              });
              const intent = await successful(
                "checkpoint",
                JSON.parse(plan.checkpoint),
              );
              const ready = runNativeCode("manager", "saved", {
                raw: { result: intent },
                context: JSON.stringify(current),
                request: plan.request,
                dispatch: plan.dispatch,
                action: "page-composer",
              });
              await successful("sources", JSON.parse(plan.sources));
              await successful("begin_work", JSON.parse(ready.dispatch));
              runNativeCode("page-composer", "validate", {
                request: ready.request,
                references: [],
                execution_ready: "true",
              });
              const result = JSON.parse(
                runNativeCode("page-composer", "pack", {
                  request: ready.request,
                  response: {
                    items: [
                      {
                        itemId: child.items[0].itemId,
                        status: "succeeded",
                        proposals: [
                          {
                            kind:
                              operation === "paginate"
                                ? "book-layout"
                                : "page-spec",
                            subjectId,
                            content,
                          },
                        ],
                      },
                    ],
                  },
                }).result,
              );
              const parent = (await db
                .collection<AiJob>("aiJobs")
                .findOne({ _id: "run-v2" }))!;
              await persistAiEvent(
                db,
                parent,
                {
                  type: "node-observation",
                  node: {
                    runId: parent.runId!,
                    id: callId + "-execution",
                    nodeId: "child-page-composer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                },
                new Date(),
                (job, node, session) =>
                  observeBookletNodeV2(db, job, node, session),
              );
              const consumed = runNativeCode("manager", "consume", {
                raw: { result },
                action: "page-composer",
                request: ready.request,
                context: await successful("context", {}),
                version: intent.checkpointVersion,
              });
              await successful("checkpoint", JSON.parse(consumed.checkpoint));
              const work = (await db
                .collection("bookletWork")
                .findOne({ productionId: production._id, callId }))!;
              const request = {
                artifactId,
                content: {
                  callId,
                  itemId: child.items[0].itemId,
                  proposalIndex: 0,
                },
                sources: sources.map(
                  ({ artifactId, revisionId, contentHash }) => ({
                    artifactId,
                    revisionId,
                    contentHash,
                  }),
                ),
                assets: [],
                evidence: work.evidenceIds,
                mutationKey: callId + "-publish",
                fence: (await successful("context", {})).fence,
              };
              const saved = await successful("save_revision", request);
              assert.deepEqual(
                await successful("save_revision", request),
                saved,
              );
              const revision = (await db
                .collection("bookletRevisions")
                .findOne({ _id: saved.revisionId as never }))!;
              assert.deepEqual(revision.content, content);
              assert.equal(revision.provenance.operationId, callId);
              return revision;
            };
            const publishedLayout = await publish(
              "paginate",
              "completion-layout",
              "book-subject",
              [source(manuscript)],
              layout,
            );
            // Composition needs the immutable selected layout; repeating its entire
            // manuscript would duplicate exact lettering and waste the bounded carrier.
            const page = await publish(
              "compose",
              "page-spec-v2",
              "page-v2",
              [source(publishedLayout)],
              {
                kind: "page-spec",
                pageId: "page-v2",
                panels: [{ ...panel, composition: "One continuous scene" }],
              },
            );
            assert.deepEqual(page.content.panels[0].lettering, lettering);
            assert.equal(page.sources[0].revisionId, publishedLayout._id);
          },
        );
        await t.test(
          "whole-book review binds manifest, immutable page sources and inspected originals",
          async () => {
            const current = await successful("context", {});
            const indexed = await successful("index", {
              subjects: [],
              artifacts: [
                {
                  subjectId: "page-v2",
                  artifactId: "whole-page-image",
                  kind: "page-image",
                },
                {
                  subjectId: "book-subject",
                  artifactId: "whole-manifest",
                  kind: "book-manifest",
                },
              ],
              fence: current.fence,
            });
            const originals = await db
              .collection<BookletAsset>("bookletAssets")
              .find({
                productionId: production._id,
                operationId: "generate-action",
                originalAssetId: null,
              })
              .sort({ outputKey: 1 })
              .toArray();
            const pairs = [
              { pageId: "page-v2", referenceAssetId: originals[1]._id },
            ];
            const pageContent = {
              kind: "page-image",
              asset: { assetId: originals[0]._id, sha256: originals[0].sha256 },
            };
            const manifest = {
              kind: "book-manifest",
              pages: [{ pageId: "page-v2", assetId: originals[0]._id }],
              continuityPairs: pairs,
            };
            // The page's immutable metadata is staged; Manager manifest publication is actual.
            const pageRevision = revisionV2Schema.parse({
              ...revision,
              _id: "whole-page-fixture",
              ordinal: 1,
              artifactId: "whole-page-image",
              subjectId: "page-v2",
              kind: "page-image",
              content: pageContent,
              contentHash: fingerprint(pageContent),
              sources: [],
              assets: [pageContent.asset],
            });
            await db
              .collection("bookletRevisions")
              .insertOne(pageRevision as never);
            const pageSource = {
              artifactId: pageRevision.artifactId,
              revisionId: pageRevision._id,
              contentHash: pageRevision.contentHash,
            };
            const draft = {
              artifactId: "whole-manifest",
              content: manifest,
              sources: [pageSource],
              assets: [pageContent.asset],
              evidence: [],
              mutationKey: "assemble-manifest",
              fence: indexed.fence,
            };
            const workCount = await db
              .collection("bookletWork")
              .countDocuments({ productionId: production._id });
            for (const changed of [
              { ...draft, sources: [] },
              { ...draft, assets: [] },
              {
                ...draft,
                content: {
                  ...manifest,
                  pages: [{ pageId: "page-v2", assetId: originals[1]._id }],
                },
              },
              { ...draft, evidence: ["invented-producer"] },
            ])
              assert.equal(
                (await invoke("save_revision", changed)).isError,
                true,
              );
            const first = await successful("save_revision", draft);
            assert.deepEqual(await successful("save_revision", draft), first);
            const extra = await db
              .collection("bookletRevisions")
              .findOne({ _id: "prepare-source-0" as never });
            const replacementSources = [
              pageSource,
              {
                artifactId: extra!.artifactId,
                revisionId: extra!._id,
                contentHash: extra!.contentHash,
              },
            ];
            const second = await successful("save_revision", {
              ...draft,
              content: undefined,
              sources: replacementSources,
              revalidatedFrom: first.revisionId,
              mutationKey: "revalidate-manifest-context",
              fence: first.fence,
            });
            assert.notEqual(second.revisionId, first.revisionId);
            assert.equal(second.contentHash, first.contentHash);
            assert.equal(
              (
                await successful("save_revision", {
                  ...draft,
                  mutationKey: "same-draft-new-key",
                  fence: second.fence,
                })
              ).revisionId,
              first.revisionId,
            );
            assert.equal(
              await db
                .collection("bookletWork")
                .countDocuments({ productionId: production._id }),
              workCount,
            );
            const state = await successful("read_document", {
              kind: "production",
              id: production._id,
            });
            assert.equal(state.value.state, "in-progress");
            assert.equal(state.value.currentManifestRevisionId, null);
            const p = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const selected = p!.subjects[0].artifacts.find(
              (artifact: { id: string }) => artifact.id === "whole-manifest",
            );
            assert.equal(selected.currentRevisionId, second.revisionId);
            assert.equal(selected.acceptedRevisionId, null);
            const selectedManifest = await db
              .collection<
                import("../../src/lib/server/booklets/documents-v2").RevisionV2
              >("bookletRevisions")
              .findOne({ _id: second.revisionId });
            assert.equal(selectedManifest!.revalidatedFrom, first.revisionId);
            assert.deepEqual(selectedManifest!.content, manifest);
            assert.ok(
              selectedManifest!.provenance.operationId.startsWith("manifest:"),
            );
            const references = originals.map((asset) => ({
              assetId: asset._id,
              sha256: asset.sha256,
              bytes: asset.bytes,
            }));
            const child = {
              contractVersion: 2,
              invocationId: "whole-review",
              callId: "whole-review",
              service: "quality-reviewer",
              operation: "whole_book",
              intent: "create",
              items: [
                {
                  itemId: "whole-item",
                  input: {
                    targetIds: ["page-v2"],
                    pageIds: ["page-v2"],
                    targetHash: fingerprint(manifest),
                    referencePositions: [0, 1],
                    continuityPairs: pairs,
                  },
                },
              ],
              sources: [pageRevision, selectedManifest!].map((row) => ({
                artifactId: row.artifactId,
                revisionId: row._id,
                contentHash: row.contentHash,
                content: row.content,
              })),
              references,
              constraints: {},
            };
            const registration = {
              action: "register",
              childRequest: child,
              requestHash: fingerprint(child),
              targets: ["page-v2"],
              fence: p!.fenceCounter,
            };
            for (const sources of [[child.sources[0]], [child.sources[1]]]) {
              const omitted = { ...child, sources };
              assert.equal(
                (
                  await invoke("begin_work", {
                    ...registration,
                    childRequest: omitted,
                    requestHash: fingerprint(omitted),
                  })
                ).isError,
                true,
              );
            }
            const wrongPixels = {
              ...child,
              references: [references[1]],
              items: [
                {
                  ...child.items[0],
                  input: {
                    ...child.items[0].input,
                    referencePositions: [0],
                  },
                },
              ],
            };
            assert.equal(
              (
                await invoke("begin_work", {
                  ...registration,
                  childRequest: wrongPixels,
                  requestHash: fingerprint(wrongPixels),
                })
              ).isError,
              true,
            );
            const registered = await successful("begin_work", registration);
            const pixels = await invoke("sources", {
              sources: child.sources.map(
                ({ artifactId, revisionId, contentHash }) => ({
                  artifactId,
                  revisionId,
                  contentHash,
                }),
              ),
              references,
            });
            assert.notEqual(pixels.isError, true);
            const files = references.map(() => ({ related_id: randomUUID() })); // Synthetic target conversion only.
            const bound = JSON.parse(
              runNativeCode("manager", "bind-originals", {
                raw: pixels.structuredContent,
                request: JSON.stringify(child),
                files,
              }).request,
            );
            runNativeCode("quality-reviewer", "validate", {
              request: JSON.stringify(bound),
              references: files,
              execution_ready: "true",
            });
            const dispatched = await successful("begin_work", {
              action: "dispatch",
              callId: child.callId,
              requestHash: registration.requestHash,
              fence: registered.fence,
            });
            const packed = JSON.parse(
              runNativeCode("quality-reviewer", "pack", {
                request: JSON.stringify(bound),
                response: {
                  items: [
                    {
                      itemId: "whole-item",
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "page-v2",
                          content: {
                            coverage: {
                              targetIds: ["page-v2"],
                              referencePositions: [0, 1],
                              continuityPairs: pairs,
                            },
                            disposition: "pass",
                            findings: [],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                },
              }).result,
            );
            const parent = await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" });
            const session = db.client.startSession();
            try {
              await session.withTransaction(async () =>
                observeBookletNodeV2(
                  db,
                  parent!,
                  {
                    runId: parent!.runId!,
                    id: "whole-execution",
                    nodeId: "child-quality-reviewer",
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(packed) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                  session,
                ),
              );
            } finally {
              await session.endSession();
            }
            const request = {
              assessment: packed.items[0].proposals[0].content,
              executionLocator: {
                runId: parent!.runId!,
                nodeId: "child-quality-reviewer",
                executionId: "whole-execution",
              },
              fence: dispatched.fence,
            };
            assert.equal(
              (
                await invoke("record_assessment", {
                  ...request,
                  assessment: {
                    ...request.assessment,
                    coverage: {
                      ...request.assessment.coverage,
                      continuityPairs: [],
                    },
                  },
                })
              ).isError,
              true,
            );
            const recorded = await successful("record_assessment", request);
            assert.equal(recorded.complete, true);
            assert.deepEqual(
              await successful("record_assessment", request),
              recorded,
            );
            const acceptance = {
              revisionId: selectedManifest!._id,
              contentHash: selectedManifest!.contentHash,
              targetIds: ["whole-manifest"],
              assetIds: [pageContent.asset.assetId],
              sources: selectedManifest!.sources,
              evidence: [recorded.assessmentId],
              fence: recorded.fence,
            };
            assert.equal(
              runNativeCode("manager", "guard", {
                context: JSON.stringify(await successful("context", {})),
                decision: {
                  action: "record_acceptance",
                  request_json: JSON.stringify(acceptance),
                  reason: "Select the fully reviewed manifest",
                },
              }).action,
              "record_acceptance",
            );
            const accepted = await successful("record_acceptance", acceptance);
            assert.ok(accepted.acceptanceId);
            const after = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(after!.lifecycleState, "in-progress");
            assert.equal(after!.currentManifestRevisionId, null);
            // Staging 2026-12-21 (run 0883fcbd): a newer manifest is current, and the
            // pages' manifest saved again equals the accepted one: the accepted revision is
            // current again, so it can complete; an unaccepted equal one is not restored.
            const manifestPath = {
              arrayFilters: [
                { "s.artifacts.id": "whole-manifest" },
                { "a.id": "whole-manifest" },
              ],
            };
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  "subjects.$[s].artifacts.$[a].currentRevisionId":
                    first.revisionId,
                },
              },
              manifestPath,
            );
            const restored = await successful("save_revision", {
              ...draft,
              sources: replacementSources,
              mutationKey: "restore-accepted-manifest",
              fence: (await successful("context", {})).fence,
            });
            assert.equal(restored.revisionId, second.revisionId);
            const restoredArtifact = (await db
              .collection("bookletProductions")
              .findOne({
                _id: production._id as never,
              }))!.subjects[0].artifacts.find(
              (artifact: { id: string }) => artifact.id === "whole-manifest",
            );
            assert.equal(restoredArtifact.currentRevisionId, second.revisionId);
            assert.equal(
              restoredArtifact.acceptedRevisionId,
              second.revisionId,
            );
          },
        );
        await t.test(
          "v2 lease refreshes replayable fences without blocking the next write",
          async () => {
            const before = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            const request = { action: "acquire", fence: before!.fenceCounter };
            const acquired = await successful("lease", request);
            assert.equal(acquired.fence, before!.fenceCounter + 1);
            assert.equal(acquired.leaseHeld, false);
            assert.deepEqual(await successful("lease", request), acquired);
            const renewed = await successful("lease", {
              action: "renew",
              fence: acquired.fence,
            });
            const released = await successful("lease", {
              action: "release",
              fence: renewed.fence,
            });
            assert.equal(
              (await invoke("lease", { action: "acquire", fence: 0 })).isError,
              true,
            );
            const current = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(current!.mutationLease, null);
            const saved = await successful("checkpoint", {
              expectedVersion: current!.checkpointVersion,
              fence: released.fence,
              state: { step: "after-fence-refresh" },
            });
            assert.equal(saved.fence, released.fence + 1);
            await db.collection("bookletProductions").updateOne(
              { _id: production._id as never },
              {
                $set: {
                  mutationLease: {
                    holderId: "other-run",
                    fence: saved.fence,
                    expiresAt: new Date(Date.now() + 60000),
                  },
                },
              },
            );
            assert.equal(
              (await invoke("lease", { action: "acquire", fence: saved.fence }))
                .isError,
              true,
            );
            const held = await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never });
            assert.equal(held!.fenceCounter, saved.fence);
            assert.equal(held!.mutationLease.holderId, "other-run");
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: production._id as never },
                { $set: { mutationLease: null } },
              );
            const largeState = {
              exact: "\u0645\u0631\u062d\u0628\u0627 \ud83d\ude00\n".repeat(
                1500,
              ),
            };
            await successful("checkpoint", {
              expectedVersion: saved.checkpointVersion,
              fence: saved.fence,
              state: largeState,
            });
            const largeRead = await successful("read_document", {
              kind: "checkpoint",
              id: production._id,
            });
            assert.equal(largeRead.complete, false);
            assert.ok(
              largeRead.sections.some(
                (section: { key: string; cursor?: string }) =>
                  section.key === "state" && section.cursor,
              ),
            );
          },
        );
        await t.test(
          "a live Run between worker stream attempts keeps its tools; unobserved or ended Runs do not",
          async () => {
            const saved = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: "run-v2" }))!;
            assert.ok(
              saved.execution &&
                ["running", "paused"].includes(saved.execution.status),
            );
            try {
              // The worker marks a dispatched job "unknown" until its next poll after a 120 s stream attempt.
              await db
                .collection("aiJobs")
                .updateOne(
                  { _id: "run-v2" as never },
                  { $set: { status: "unknown" } },
                );
              const facts = await successful("context", {});
              const written = await successful("checkpoint", {
                expectedVersion: facts.checkpointVersion,
                fence: facts.fence,
                state: { step: "between-stream-attempts" },
              });
              assert.equal(
                written.checkpointVersion,
                facts.checkpointVersion + 1,
              );
              // Repository writes check the Manager through activeManager.
              const refreshed = await successful("lease", {
                action: "acquire",
                fence: written.fence,
              });
              assert.equal(refreshed.fence, written.fence + 1);
              await db
                .collection("aiJobs")
                .updateOne(
                  { _id: "run-v2" as never },
                  { $set: { execution: null } },
                );
              assert.equal(
                (
                  await invoke("lease", {
                    action: "acquire",
                    fence: refreshed.fence,
                  })
                ).isError,
                true,
              );
              assert.equal((await invoke("context", {})).isError, true);
              await db.collection("aiJobs").updateOne(
                { _id: "run-v2" as never },
                {
                  $set: {
                    execution: { ...saved.execution!, status: "failed" },
                  },
                },
              );
              assert.equal((await invoke("context", {})).isError, true);
            } finally {
              await db.collection("aiJobs").updateOne(
                { _id: "run-v2" as never },
                {
                  $set: { status: saved.status, execution: saved.execution },
                },
              );
            }
            assert.ok(await successful("context", {}));
          },
        );
        await t.test(
          "explicit selected-manifest completion verifies structure, original bytes and full review history",
          async () => {
            // Page metadata still isolates completion; layout is now the actual
            // Page Composer publication from the retained-manuscript journey above.
            let facts = await successful("context", {});
            const indexed = await successful("index", {
              subjects: [],
              artifacts: [
                {
                  subjectId: "book-subject",
                  artifactId: "completion-layout",
                  kind: "book-layout",
                },
              ],
              fence: facts.fence,
            });
            const bytes = await sharp({
              create: { width: 8, height: 8, channels: 3, background: "green" },
            })
              .png()
              .toBuffer();
            const oldAsset = await db
              .collection<BookletAsset>("bookletAssets")
              .findOne({
                productionId: production._id,
                originalAssetId: null,
                state: "ready",
              });
            const asset = {
              ...oldAsset!,
              _id: "completion-original",
              operationId: "completion-fixture",
              outputKey: "completion-original",
              inputHash: sha(bytes),
              sha256: sha(bytes),
              bytes: bytes.length,
              width: 8,
              height: 8,
              attachments: [],
            };
            await db.collection<BookletAsset>("bookletAssets").insertOne(asset);
            // A real picture always has this record; without it, review stops.
            await db.collection("bookletCallOrigins").insertOne({
              _id: fingerprint([
                asset.ownerId,
                production._id,
                asset.operationId,
                "origin",
              ]) as never,
              ownerId: asset.ownerId,
              productionId: production._id,
              callId: asset.operationId,
              requestHash: fingerprint("completion-fixture"),
              source: "real",
              reason: "mode",
              textMode: "real",
              imageMode: "real",
              modeVersion: "fixture",
              simulated: false,
              createdAt: new Date(),
            });
            await db.collection("bookletAssetBytes").insertOne({
              _id: fingerprint([asset._id, 0]) as never,
              assetId: asset._id,
              index: 0,
              sha256: asset.sha256,
              bytes: new Binary(bytes),
            });
            const page = revisionV2Schema.parse({
              ...revision,
              _id: "completion-page",
              artifactId: "whole-page-image",
              subjectId: "page-v2",
              kind: "page-image",
              ordinal: 2,
              content: {
                kind: "page-image",
                asset: { assetId: asset._id, sha256: asset.sha256 },
              },
              sources: [],
              assets: [{ assetId: asset._id, sha256: asset.sha256 }],
              contentHash: fingerprint({
                kind: "page-image",
                asset: { assetId: asset._id, sha256: asset.sha256 },
              }),
            });
            const layout = revisionV2Schema.parse(
              await db.collection("bookletRevisions").findOne({
                productionId: production._id,
                artifactId: "completion-layout",
                "provenance.operationId": "journey-paginate",
              }),
            );
            await db.collection("bookletRevisions").insertOne(page as never);
            let fence = indexed.fence;
            for (const row of [page, layout]) {
              const result = await successful("record_acceptance", {
                revisionId: row._id,
                contentHash: row.contentHash,
                targetIds: [row.artifactId],
                assetIds: row.assets.map((asset) => asset.assetId),
                sources: row.sources,
                evidence: [],
                fence,
              });
              fence = result.fence;
            }
            const source = (row: typeof page) => ({
              artifactId: row.artifactId,
              revisionId: row._id,
              contentHash: row.contentHash,
            });
            const manifest = {
              kind: "book-manifest",
              pages: [{ pageId: "page-v2", assetId: asset._id }],
              continuityPairs: [],
            };
            const saved = await successful("save_revision", {
              artifactId: "whole-manifest",
              content: manifest,
              sources: [source(page)],
              assets: page.assets,
              evidence: [],
              mutationKey: "completion-initial-manifest",
              fence,
            });
            const acceptManifest = async (revisionId: string) => {
              const row = await db
                .collection<
                  import("../../src/lib/server/booklets/documents-v2").RevisionV2
                >("bookletRevisions")
                .findOne({ _id: revisionId });
              return successful("record_acceptance", {
                revisionId,
                contentHash: row!.contentHash,
                targetIds: ["whole-manifest"],
                assetIds: row!.assets.map((asset) => asset.assetId),
                sources: row!.sources,
                evidence: [],
                fence: (await successful("context", {})).fence,
              });
            };
            await acceptManifest(saved.revisionId);
            assert.equal(
              (
                await invoke("complete", {
                  manifestRevisionId: saved.revisionId,
                  fence: (await successful("context", {})).fence,
                })
              ).isError,
              true,
            ); // No layout.
            const review = async (
              manifestRevisionId: string,
              callId: string,
            ) => {
              const selected = await db
                .collection<
                  import("../../src/lib/server/booklets/documents-v2").RevisionV2
                >("bookletRevisions")
                .findOne({ _id: manifestRevisionId });
              const child = {
                contractVersion: 2,
                invocationId: callId,
                callId,
                service: "quality-reviewer",
                operation: "whole_book",
                intent: "create",
                items: [
                  {
                    itemId: "completion-review-item",
                    input: {
                      targetIds: ["page-v2"],
                      pageIds: ["page-v2"],
                      targetHash: selected!.contentHash,
                      referencePositions: [0],
                      continuityPairs: [],
                    },
                  },
                ],
                sources: [page, selected!].map((row) => ({
                  ...source(row),
                  content: row.content,
                })),
                references: [
                  {
                    assetId: asset._id,
                    sha256: asset.sha256,
                    bytes: asset.bytes,
                  },
                ],
                constraints: {},
              };
              const registered = await successful("begin_work", {
                action: "register",
                childRequest: child,
                requestHash: fingerprint(child),
                targets: ["page-v2"],
                fence: (await successful("context", {})).fence,
              });
              const dispatched = await successful("begin_work", {
                action: "dispatch",
                callId,
                requestHash: fingerprint(child),
                fence: registered.fence,
              });
              const result = JSON.parse(
                runNativeCode("quality-reviewer", "pack", {
                  request: JSON.stringify(child),
                  response: {
                    items: [
                      {
                        itemId: "completion-review-item",
                        status: "succeeded",
                        proposals: [
                          {
                            kind: "assessment",
                            subjectId: "page-v2",
                            content: {
                              coverage: {
                                targetIds: ["page-v2"],
                                referencePositions: [0],
                                continuityPairs: [],
                              },
                              disposition: "pass",
                              findings: [],
                              limitations: [],
                            },
                          },
                        ],
                      },
                    ],
                  },
                }).result,
              );
              const parent = (await db
                .collection<AiJob>("aiJobs")
                .findOne({ _id: "run-v2" }))!;
              const session = db.client.startSession();
              try {
                await session.withTransaction(async () =>
                  observeBookletNodeV2(
                    db,
                    parent,
                    {
                      runId: parent.runId!,
                      id: callId + "-execution",
                      nodeId: "child-quality-reviewer",
                      nodeType: "tool",
                      status: "succeeded",
                      retryIndex: null,
                      iterationId: null,
                      loopId: null,
                      outputs: { json: [{ result: JSON.stringify(result) }] },
                      outputsTruncated: false,
                      error: null,
                      executionMetadata: null,
                    },
                    session,
                  ),
                );
              } finally {
                await session.endSession();
              }
              return successful("record_assessment", {
                assessment: result.items[0].proposals[0].content,
                executionLocator: {
                  runId: parent.runId!,
                  nodeId: "child-quality-reviewer",
                  executionId: callId + "-execution",
                },
                fence: dispatched.fence,
              });
            };
            await review(saved.revisionId, "completion-old-review");
            const finalSources = [
              source(page),
              source(layout),
              {
                artifactId: "whole-manifest",
                revisionId: saved.revisionId,
                contentHash: saved.contentHash,
              },
            ];
            const final = await successful("save_revision", {
              artifactId: "whole-manifest",
              content: manifest,
              sources: finalSources,
              assets: page.assets,
              evidence: [],
              mutationKey: "completion-final-manifest",
              fence: (await successful("context", {})).fence,
            });
            await acceptManifest(final.revisionId);
            facts = await successful("context", {});
            assert.equal(final.contentHash, saved.contentHash);
            assert.equal(
              facts.manifestReview.manifestRevisionId,
              final.revisionId,
            );
            assert.equal(facts.manifestReview.covered.pages, 0); // Equal content under another source identity is insufficient.
            const guard = () =>
              runNativeCode("manager", "guard", {
                context: JSON.stringify(facts),
                decision: {
                  action: "complete",
                  request_json: JSON.stringify({
                    manifestRevisionId: final.revisionId,
                    fence: facts.fence,
                  }),
                  reason: "Finish the selected book",
                },
              });
            refused(guard, /coverage incomplete/);
            const assessed = await review(
              final.revisionId,
              "completion-final-review",
            );
            const recorded = await db
              .collection("bookletAssessments")
              .findOne({ _id: assessed.assessmentId as never });
            const newer = Array.from({ length: 9 }, (_, i) => ({
              ...recorded!,
              _id: ("completion-preview-" + i) as never,
              callId: "completion-preview-" + i,
              assessment: { ...recorded!.assessment, mode: "text" },
              createdAt: new Date(Date.now() + 1000 + i),
            }));
            await db.collection("bookletAssessments").insertMany(newer);
            facts = await successful("context", {});
            assert.equal(
              facts.assessments.some(
                (row: { assessmentId: string }) =>
                  row.assessmentId === assessed.assessmentId,
              ),
              false,
            );
            assert.deepEqual(
              facts.manifestReview.covered,
              facts.manifestReview.required,
            );
            const dependency = layout.sources.find(
              (row) => row.artifactId !== layout.artifactId,
            )!;
            const setDependencyAcceptance = (value: string | null) =>
              db.collection("bookletProductions").updateOne(
                { _id: production._id as never },
                {
                  $set: {
                    "subjects.$[s].artifacts.$[a].acceptedRevisionId": value,
                  },
                },
                {
                  arrayFilters: [
                    { "s.artifacts.id": dependency.artifactId },
                    { "a.id": dependency.artifactId },
                  ],
                },
              );
            // Book A's state (#251), from the stored facts: the manifest is accepted and
            // fully reviewed, one dependency is not accepted. The Manager is told to
            // review the first such artifact; with none waiting for that, nothing is said.
            await setDependencyAcceptance(null);
            const stuck = await successful("context", {});
            assert.ok(
              stuck.unaccepted.some(
                (row: { artifactId: string }) =>
                  row.artifactId === dependency.artifactId,
              ),
            );
            assert.match(
              managerView({ ...stuck, acceptanceReview: null }).acceptNext,
              new RegExp(`^Review ${stuck.unaccepted[0].artifactId} next, `),
            );
            assert.equal(
              managerView({ ...stuck, acceptanceReview: null, unaccepted: [] })
                .acceptNext,
              undefined,
            );
            await setDependencyAcceptance(dependency.revisionId);
            const extra = await db
              .collection("bookletRevisions")
              .findOne({ _id: "prepare-source-0" as never });
            const unselected = await successful("save_revision", {
              artifactId: "whole-manifest",
              content: manifest,
              sources: [
                ...finalSources,
                {
                  artifactId: extra!.artifactId,
                  revisionId: extra!._id,
                  contentHash: extra!.contentHash,
                },
              ],
              assets: page.assets,
              evidence: [],
              mutationKey: "newer-unselected-manifest",
              fence: facts.fence,
            });
            assert.notEqual(unselected.revisionId, final.revisionId);
            facts = await successful("context", {});
            assert.equal(
              facts.manifestReview.manifestRevisionId,
              final.revisionId,
            ); // Accepted candidate, not latest draft.
            guard();
            assert.equal(
              (
                await invoke("complete", {
                  manifestRevisionId: saved.revisionId,
                  fence: facts.fence,
                })
              ).isError,
              true,
            );
            const chunkId = fingerprint([asset._id, 0]);
            await db
              .collection("bookletAssetBytes")
              .updateOne(
                { _id: chunkId as never },
                { $set: { bytes: new Binary(Buffer.from("corrupt")) } },
              );
            assert.equal(
              (
                await invoke("complete", {
                  manifestRevisionId: final.revisionId,
                  fence: facts.fence,
                })
              ).isError,
              true,
            );
            await db
              .collection("bookletAssetBytes")
              .updateOne(
                { _id: chunkId as never },
                { $set: { bytes: new Binary(bytes) } },
              );
            const originalWork = await db
              .collection("bookletWork")
              .findOne({ productionId: production._id, callId: "call-v2" });
            const uncertain = {
              ...originalWork!,
              _id: fingerprint("completion-uncertain") as never,
              callId: "completion-uncertain",
              status: "unknown",
              actionKey: fingerprint("completion-uncertain-action"),
            };
            await db.collection("bookletWork").insertOne(uncertain);
            assert.equal(
              (
                await invoke("complete", {
                  manifestRevisionId: final.revisionId,
                  fence: facts.fence,
                })
              ).isError,
              true,
            );
            // Recorded as failed (a call the provider refused, #251), the same work no
            // longer holds the book: the completion below succeeds with it in place.
            await db
              .collection("bookletWork")
              .updateOne(
                { _id: uncertain._id },
                { $set: { status: "failed", retryable: false } },
              );
            assert.equal(
              (await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }))!.version,
              facts.version,
            );
            // Regression guard (#276's wording, already on main): completion names an
            // unaccepted dependency, so the Manager knows what to accept. The first picture
            // now refuses this state; the acceptance is cleared and restored here directly.
            await setDependencyAcceptance(null);
            facts = await successful("context", {});
            const unaccepted = await invoke("complete", {
              manifestRevisionId: final.revisionId,
              fence: facts.fence,
            });
            assert.equal(unaccepted.isError, true);
            assert.match(
              unaccepted.content[0].text,
              new RegExp(
                `Reason: Review and accept ${dependency.artifactId} first: ${layout.artifactId} was made from it and it is not accepted yet\\. Then complete again\\.$`,
              ),
            );
            await setDependencyAcceptance(dependency.revisionId);
            // #309 (owner decision 2026-12-23): the layout's manuscript was made from a
            // concept that has a newer accepted version. In an open story stage completion
            // refuses it; in a locked one the accepted manuscript is kept and the book
            // completes. The older concept must still be the exact revision it cites.
            assert.equal(dependency.artifactId, "story-v2");
            const lockBefore = (await db
              .collection("bookletProductions")
              .findOne({ _id: production._id as never }))!.stageLocks.story;
            const setConcept = (
              revisionId: string,
              story: unknown,
              acceptedRevisionId: string | null = revisionId,
            ) =>
              db.collection("bookletProductions").updateOne(
                { _id: production._id as never },
                {
                  $set: {
                    "stageLocks.story": story,
                    "subjects.$[s].artifacts.$[a].currentRevisionId":
                      revisionId,
                    "subjects.$[s].artifacts.$[a].acceptedRevisionId":
                      acceptedRevisionId,
                  },
                },
                {
                  arrayFilters: [
                    { "s.artifacts.id": "group-concept" },
                    { "a.id": "group-concept" },
                  ],
                },
              );
            const olderConcept = (await db
              .collection("bookletRevisions")
              .findOne({ _id: "group-concept-revision" as never }))!;
            await db.collection("bookletRevisions").insertOne({
              ...olderConcept,
              _id: "group-concept-newer" as never,
              ordinal: 99,
            });
            const refusedCompletion = async (reason: RegExp) => {
              const result = await invoke("complete", {
                manifestRevisionId: final.revisionId,
                fence: (await successful("context", {})).fence,
              });
              assert.equal(result.isError, true);
              assert.match(result.content[0].text, reason);
            };
            await setConcept("group-concept-newer", null);
            await refusedCompletion(
              /Revise story-v2 first: it was made from an earlier group-concept\./,
            );
            const storyLock = {
              operationId: "kept-story-lock",
              lockedAt: new Date(),
              sourceRevisionIds: [],
            };
            // A concept never accepted is not kept work, at the cited version or a newer
            // one: completion asks for its acceptance, since the lock forbids revising the
            // manuscript. Finishing as is lists the cited version while it is current, and
            // refuses it once replaced.
            const reviewConcept =
              /Review and accept group-concept first: story-v2 was made from it and it is not accepted yet\./;
            const finishCheck = () =>
              bookletRepositoryV2(db, {
                uid: "owner",
                authTime: 1,
              }).finishAsIs(production._id, {
                key: "kept-finish-check",
                check: true,
              });
            await setConcept("group-concept-revision", storyLock, null);
            await refusedCompletion(reviewConcept);
            assert.deepEqual(await finishCheck(), {
              revisionId: final.revisionId,
              unreviewed: ["group-concept"],
            });
            await setConcept("group-concept-newer", storyLock, null);
            await refusedCompletion(reviewConcept);
            await assert.rejects(finishCheck(), reviewConcept);
            await setConcept("group-concept-newer", storyLock);
            // The kept concept cites work this book does not have, which completion refuses
            // if it selects the older version and follows its sources.
            const setConceptSources = (sources: unknown[]) =>
              db
                .collection("bookletRevisions")
                .updateOne({ _id: olderConcept._id }, { $set: { sources } });
            await setConceptSources([
              {
                artifactId: "not-in-this-book",
                revisionId: "not-in-this-book-revision",
                contentHash: "0".repeat(64),
              },
            ]);
            const setConceptHash = (contentHash: string) =>
              db
                .collection("bookletRevisions")
                .updateOne(
                  { _id: olderConcept._id },
                  { $set: { contentHash } },
                );
            await setConceptHash("0".repeat(64));
            await refusedCompletion(/Match the manifest dependency identity/);
            await setConceptHash(olderConcept.contentHash);
            facts = await successful("context", {});
            const planned = guard();
            const intent = await successful(
              "checkpoint",
              JSON.parse(planned.checkpoint),
            );
            const ready = JSON.parse(
              runNativeCode("manager", "saved", {
                raw: { result: intent },
                context: JSON.stringify(facts),
                request: planned.request,
                dispatch: planned.dispatch,
                action: "complete",
              }).request,
            );
            const completed = await successful("complete", ready);
            assert.deepEqual(await successful("complete", ready), completed);
            // The kept-work fixture ends here; later steps use the book as it was.
            await setConceptSources(olderConcept.sources);
            await setConcept("group-concept-revision", lockBefore);
            await db
              .collection("bookletRevisions")
              .deleteOne({ _id: "group-concept-newer" as never });
            const current = await successful("context", {});
            assert.equal(current.state, "completed");
            assert.equal(current.usage.canDispatch, false);
            assert.equal(current.usage.canDispatchImage, false);
            const workCount = await db
              .collection("bookletWork")
              .countDocuments({ productionId: production._id });
            const resumed = runNativeCode("manager", "facts", {
              raw: { result: current },
              execution_ready: "true",
            });
            assert.equal(resumed.route, "pause");
            const gate = runNativeCode("manager", "gated", {
              reason: resumed.result,
            });
            const terminal = runNativeCode("manager", "finish", {
              result: gate.result,
              done: gate.done,
            });
            assert.equal(JSON.parse(terminal.result).outcome, "success");
            assert.equal(
              JSON.parse(terminal.booklet_result).status,
              "complete",
            );
            assert.equal(
              (await successful("context", {})).checkpointVersion,
              intent.checkpointVersion,
            );
            assert.equal(
              await db
                .collection("bookletWork")
                .countDocuments({ productionId: production._id }),
              workCount,
            );
            const consumed = runNativeCode("manager", "consume", {
              raw: { result: completed },
              action: "complete",
              request: JSON.stringify(ready),
              context: current,
              version: intent.checkpointVersion,
            });
            assert.equal(consumed.done, true);
            await successful("checkpoint", JSON.parse(consumed.checkpoint));
            assert.deepEqual(await successful("complete", ready), completed);
            await db
              .collection("bookletAssets")
              .updateOne(
                { _id: asset._id as never },
                { $set: { state: "staging" } },
              );
            assert.deepEqual(await successful("complete", ready), completed); // Committed replay needs no byte re-read.
            await db
              .collection("bookletAssets")
              .updateOne(
                { _id: asset._id as never },
                { $set: { state: "ready" } },
              );
            assert.equal(
              (
                await invoke("index", {
                  subjects: [],
                  artifacts: [],
                  fence: completed.fence,
                })
              ).isError,
              true,
            );
            assert.equal(
              (await db
                .collection("bookletProductions")
                .findOne({ _id: production._id as never }))!
                .currentManifestRevisionId,
              final.revisionId,
            );
            await db
              .collection("bookletAssessments")
              .deleteMany({ _id: { $in: newer.map((row) => row._id) } });
          },
        );
        await t.test(
          "finishing as is ends a book on its accepted manifest, taking only unreviewed work the reader never shows",
          async () => {
            // The book above, reopened as unfinished at its limit (owner decision 2026-12-22).
            const productions =
              db.collection<ProductionV2>("bookletProductions");
            const saved = (await productions.findOne({ _id: production._id }))!;
            const owner = bookletRepositoryV2(db, {
              uid: "owner",
              authTime: 1,
            });
            const set = (patch: Partial<ProductionV2>) =>
              productions.updateOne({ _id: production._id }, { $set: patch });
            try {
              await set({
                lifecycleState: "in-progress",
                currentManifestRevisionId: null,
                mutationLease: null,
              });
              const artifacts = saved.subjects.flatMap((s) => s.artifacts);
              const manifestId = artifacts.find(
                (a) => a.kind === "book-manifest",
              )!.acceptedRevisionId!;
              const layoutRow = revisionV2Schema.parse(
                await db.collection("bookletRevisions").findOne({
                  _id: artifacts.find((a) => a.kind === "book-layout")!
                    .acceptedRevisionId as never,
                }),
              );
              // One source of the layout the reader never shows, left unreviewed.
              const hidden = layoutRow.sources.find(
                (source) =>
                  !["book-manifest", "book-layout", "page-image"].includes(
                    artifacts.find((a) => a.id === source.artifactId)?.kind ??
                      "",
                  ),
              )!;
              assert.ok(hidden);
              const withEntry = async (patch: {
                acceptedRevisionId: string | null;
                currentRevisionId: string;
              }) =>
                productions.updateOne(
                  { _id: production._id },
                  {
                    $set: {
                      "subjects.$[].artifacts.$[a].acceptedRevisionId":
                        patch.acceptedRevisionId,
                      "subjects.$[].artifacts.$[a].currentRevisionId":
                        patch.currentRevisionId,
                    },
                  },
                  { arrayFilters: [{ "a.id": hidden.artifactId }] },
                );
              await withEntry({
                acceptedRevisionId: null,
                currentRevisionId: hidden.revisionId,
              });
              const before = (await productions.findOne({
                _id: production._id,
              }))!.version;
              assert.deepEqual(
                await owner.finishAsIs(production._id, {
                  key: "finish-check",
                  check: true,
                }),
                { revisionId: manifestId, unreviewed: [hidden.artifactId] },
              );
              assert.equal(
                (await productions.findOne({ _id: production._id }))!.version,
                before,
              ); // A check writes nothing.
              // Work replaced since it was used stays refused.
              await withEntry({
                acceptedRevisionId: null,
                currentRevisionId: "newer-unrelated-revision",
              });
              await assert.rejects(
                owner.finishAsIs(production._id, {
                  key: "finish-check",
                  check: true,
                }),
                /Revise/,
              );
              await withEntry({
                acceptedRevisionId: null,
                currentRevisionId: hidden.revisionId,
              });
              const at = (await productions.findOne({ _id: production._id }))!
                .version;
              const acceptancesBefore = await db
                .collection("bookletAcceptances")
                .countDocuments({ productionId: production._id });
              // A version moved since the caller's check (a Continue) is refused.
              await assert.rejects(
                owner.finishAsIs(production._id, {
                  key: "finish-stale",
                  expectedVersion: at - 1,
                }),
                /Read the context again/,
              );
              const finished = await owner.finishAsIs(production._id, {
                key: "finish-as-is",
                expectedVersion: at,
              });
              assert.deepEqual(finished, {
                revisionId: manifestId,
                unreviewed: [hidden.artifactId],
              });
              const done = (await productions.findOne({
                _id: production._id,
              }))!;
              assert.equal(done.lifecycleState, "completed");
              assert.equal(done.currentManifestRevisionId, manifestId);
              assert.deepEqual(done.completedAsIs?.unreviewed, [
                hidden.artifactId,
              ]);
              assert.equal(
                await db
                  .collection("bookletAcceptances")
                  .countDocuments({ productionId: production._id }),
                acceptancesBefore,
              ); // No acceptance is written.
              // The same key replays; another is refused on the finished book.
              assert.deepEqual(
                await owner.finishAsIs(production._id, { key: "finish-as-is" }),
                finished,
              );
              await assert.rejects(
                owner.finishAsIs(production._id, { key: "finish-again" }),
                /Accept a newer manifest|Select the immutable manifest/,
              );
              // A finished book reopened by a change keeps its manifest until the change
              // shows its work again: finishing would drop the paid change.
              await set({ lifecycleState: "in-progress" });
              await assert.rejects(
                owner.finishAsIs(production._id, {
                  key: "finish-reopened",
                  check: true,
                }),
                /Accept a newer manifest/,
              );
            } finally {
              await productions.replaceOne({ _id: production._id }, saved);
              await db.collection("bookletRepositoryWrites").deleteMany({
                productionId: production._id,
                key: { $in: ["finish-as-is"] },
              });
            }
          },
        );
        await t.test(
          "a fresh prepaid production creates and completes a booklet through native role and real MCP boundaries",
          async () => {
            const legacyBefore = await p();
            const actor = { uid: "owner", authTime: 1 };
            let productionId = "connected-production";
            const orderId = "connected-order";
            let token = "c".repeat(43),
              nativeRunId = "connected-native";
            const base = bookletRepository(db, actor),
              repo = bookletRepositoryV2(db, actor);
            const lifecycle = bookletLifecycleV2(db, actor);
            await createConsumptionIndexes(db);
            await grantCredits(db, actor.uid, "connected-fixture", {
              amount: 500,
              source: "purchase",
              reference: "offline-fixture",
            });
            await base.createBook({
              id: "connected-book",
              title: "A small light",
              key: "connected-book",
            });
            const language = { tag: "ar", direction: "rtl" as const },
              canvas = {
                width: 1024,
                height: 1024,
                mime: "image/png" as const,
              };
            const pageIds = [
              "connected-page",
              ...[2, 3, 4, 5].map((i) => "connected-page-" + i),
            ];
            const pageArtifact = (pageId: string, suffix: string) =>
              pageId + "-" + suffix;
            const fields = {
              executionProfileId: cfg.executionProfileId,
              executionProfileRevision: cfg.executionProfileRevision,
              storyPages: pageIds.length,
              includeCover: false,
              maxCharacters: 0,
              maxLocations: 0,
              maxPanelsPerPage: 1,
              styleSamples: 1,
              canvas,
              languages: [language],
              repairLimitPerOutput: 1,
              execution: {
                maxTextCalls: 100,
                maxImageCalls: 10,
                maxWorkflowSteps: 200,
                maxElapsedSeconds: 3600,
                spendingCeiling: { amountMinor: 100, currency: "USD" },
              },
            };
            // Frozen checkout is synthetic. Creation, charging, Run admission and all
            // artifact/work/assessment writes below use production services.
            await db.collection("consumptionOrders").insertOne({
              _id: orderId as never,
              fields,
              locks: [],
              activeWorkflow: null,
              value: {
                ...order!.value,
                id: orderId,
                targetId: productionId,
                state: "queued",
                idempotencyKey: orderId,
                chargedCredits: 0,
                refundedCredits: 0,
                chargeLedgerId: null,
                startedAt: null,
                expiresAt: null,
                terms: {
                  ...order!.value.terms,
                  allowances: ["story", "style", "reference", "page"].map(
                    (category) => ({
                      category,
                      unit: category === "story" ? "request" : "subject",
                      included: category === "page" ? 0 : 1,
                      extraCredits: 5,
                    }),
                  ),
                  entitlementDays: null,
                },
              },
            });
            await repo.createProduction({
              id: productionId,
              bookletId: "connected-book",
              orderId,
              key: "connected-create",
              brief: {
                idea: "A light appears.",
                audience: "Children",
                language,
                characters: [],
                locations: [],
                visualPreferences: "Warm watercolor",
              },
              capacity: {
                id: fields.executionProfileId,
                revision: fields.executionProfileRevision,
                maxStoryPages: pageIds.length,
                coverSupported: false,
                maxCharacters: 0,
                maxLocations: 0,
                maxPanelsPerPage: 1,
                maxStyleSamples: 1,
                canvases: [canvas],
                languages: [language],
              },
            });
            const paid = await lifecycle.start(productionId);
            assert.equal(
              (await lifecycle.start(productionId)).workflowId,
              paid.workflowId,
            );
            const definition = orchestratorSchema.parse({
              id: "booklet-v2",
              name: "Offline booklet",
              description: "Fixture",
              order: 0,
              keyEnv: "DIFY_KEY_FIXTURE",
              workflowId: configured.workflowId,
              enabled: true,
              domainAdapter: { id: "booklet", version: "2" },
              responseMode: "raw-v1",
              legacyInputs: [],
              inputs: [],
              pricing: null,
              recovery: null,
            });
            await db.collection("orchestrators").insertOne({
              _id: definition.id as never,
              revision: 1,
              definition,
              validated: true,
              updatedAt: new Date(),
            });
            const oldMode = process.env.DIFY_MODE;
            process.env.DIFY_MODE = "fake";
            await db
              .collection("baseSettings")
              .updateOne(
                { _id: "base" as never },
                { $set: { "settings.runs.enabled": true } },
              );
            let admitted: Awaited<ReturnType<typeof enqueueBookletRun>>;
            try {
              admitted = await enqueueBookletRun(db, actor, productionId, {
                key: "connected-run",
                workflowId: paid.workflowId,
                orchestratorId: definition.id,
                configurationRevision: 1,
                inputs: {},
              });
            } finally {
              if (oldMode === undefined) delete process.env.DIFY_MODE;
              else process.env.DIFY_MODE = oldMode;
            }
            // Synthetic native start identity, as supplied by the worker/provider.
            // No Dify graph or paid model is executed by this fixture.
            await db.collection("aiJobs").updateOne(
              { _id: admitted.attemptId as never },
              {
                $set: {
                  status: "running",
                  runId: nativeRunId,
                  execution: {
                    status: "running",
                    workflowId: configured.workflowId,
                  },
                  lease: "connected-worker",
                  leaseUntil: new Date(Date.now() + 1_800_000),
                },
              },
            );
            await db
              .collection("consumptionWorkflows")
              .updateOne(
                { _id: paid.workflowId as never },
                { $set: { jobId: admitted.attemptId } },
              );
            await db.collection("runCapabilities").insertOne({
              _id: sha(token) as never,
              uid: actor.uid,
              jobId: admitted.attemptId,
              clientId: "fixture",
              operations: bookletMcpToolsV2.map((tool) => tool.name),
              expiresAt: new Date(Date.now() + 600000),
            });
            const ok = async (name: string, request: unknown) => {
              const response = await invoke(name, request, token);
              assert.notEqual(
                response.isError,
                true,
                name + ": " + JSON.stringify(response),
              );
              return response.structuredContent.result;
            };
            const indexed = await ok("index", {
              subjects: [
                {
                  id: "connected-book-subject",
                  kind: "book",
                  label: "Book",
                  pageRole: null,
                },
                {
                  id: "connected-sample",
                  kind: "style-sample",
                  label: "Sample",
                  pageRole: null,
                },
                ...pageIds.map((id) => ({
                  id,
                  kind: "page",
                  label: id,
                  pageRole: "story",
                })),
              ],
              artifacts: [
                ...[
                  "concept",
                  "outline",
                  "manuscript",
                  "style",
                  "book-layout",
                  "book-manifest",
                ].map((kind) => ({
                  subjectId: "connected-book-subject",
                  artifactId: "connected-" + kind,
                  kind,
                })),
                {
                  subjectId: "connected-sample",
                  artifactId: "connected-sample-spec",
                  kind: "image-spec",
                },
                {
                  subjectId: "connected-sample",
                  artifactId: "connected-sample-original",
                  kind: "reference",
                },
                ...pageIds.flatMap((subjectId) => [
                  {
                    subjectId,
                    artifactId: pageArtifact(subjectId, "spec"),
                    kind: "page-spec",
                  },
                  {
                    subjectId,
                    artifactId: pageArtifact(subjectId, "original"),
                    kind: "page-image",
                  },
                ]),
              ],
              fence: 0,
            });
            assert.ok(indexed.fence > 0);
            // Registered outside an exchange, the story steps are given the package's limits
            // too (none allowed here), and a number the caller sent stays (#251).
            for (const [operation, constraints, expected] of [
              ["concept", undefined, [0, 0]],
              ["outline", { maxCharacters: 7 }, [7, 0]],
            ] as const) {
              const callId = "connected-limits-" + operation;
              const { childRequest } = await ok("begin_work", {
                action: "register",
                childRequest: {
                  contractVersion: 2,
                  invocationId: callId,
                  callId,
                  service: "story-planner",
                  operation,
                  intent: "create",
                  items: [
                    {
                      itemId: callId + "-item",
                      targetId: "connected-book-subject",
                      input: { instruction: "Plan the book." },
                    },
                  ],
                  sources: [],
                  ...(constraints ? { constraints } : {}),
                },
                targets: ["connected-" + operation],
                fence: (await ok("context", {})).fence,
              });
              assert.deepEqual(
                [
                  childRequest.constraints.maxCharacters,
                  childRequest.constraints.maxLocations,
                ],
                expected,
              );
              // Never dispatched: the journey below registers its own work.
              await db
                .collection("bookletWork")
                .deleteOne({ productionId, callId });
            }
            let sequence = 0;
            type Source = {
              artifactId: string;
              revisionId: string;
              contentHash: string;
              content: Record<string, unknown>;
              assets: { assetId: string; sha256: string }[];
            };
            const source = (row: Source) => ({
              artifactId: row.artifactId,
              revisionId: row.revisionId,
              contentHash: row.contentHash,
              content: row.content,
            });
            const tuple = (row: Source) => ({
              artifactId: row.artifactId,
              revisionId: row.revisionId,
              contentHash: row.contentHash,
            });
            // Explicit native child boundary: registration, checkpoint, dispatch,
            // deterministic response, trusted observation and compact checkpoint.
            const child = async (
              service: string,
              operation: string,
              target: string | string[],
              subject: string,
              input: Record<string, unknown>,
              sources: Source[],
              response: unknown,
              references: unknown[] = [],
              constraints: Record<string, unknown> = {},
              revision?: {
                baseline: Record<string, unknown>;
                feedback: string;
              },
            ) => {
              const callId = "connected-call-" + ++sequence;
              const request = {
                contractVersion: 2,
                invocationId: callId,
                callId,
                service,
                operation,
                intent: revision ? "revise" : "create",
                items: [
                  {
                    itemId: callId + "-item",
                    targetId: subject,
                    input,
                    ...revision,
                  },
                ],
                sources: sources.map(source),
                references,
                constraints,
              };
              await ok("begin_work", {
                action: "register",
                childRequest: request,
                requestHash: fingerprint(request),
                targets: Array.isArray(target) ? target : [target],
                fence: (await ok("context", {})).fence,
              });
              const current = await ok("context", {});
              const planned = runNativeCode("manager", "guard", {
                context: JSON.stringify(current),
                decision: {
                  action: service,
                  request_json: JSON.stringify(request),
                  reason: operation,
                },
              });
              const intent = await ok(
                "checkpoint",
                JSON.parse(planned.checkpoint),
              );
              const ready = runNativeCode("manager", "saved", {
                raw: { result: intent },
                context: JSON.stringify(current),
                request: planned.request,
                dispatch: planned.dispatch,
                action: service,
              });
              const delivered = await invoke(
                "sources",
                JSON.parse(planned.sources),
                token,
              );
              assert.notEqual(delivered.isError, true);
              const files = references.map((_, i) => ({
                related_id: "fixture-" + i,
              }));
              const bound = runNativeCode("manager", "bind-originals", {
                raw: delivered.structuredContent,
                request: ready.request,
                files,
              });
              if (service === "image-executor" && operation === "generate") {
                const registered = await repo.getWork(productionId, callId);
                const blockerId = fingerprint([
                  callId,
                  "unresolved-predecessor",
                ]);
                await db.collection("bookletWork").insertOne({
                  ...registered,
                  _id: blockerId as never,
                  callId: callId + "-prior",
                  actionKey: blockerId,
                  correctionRootId: blockerId,
                  runId: "terminated-prior-manager",
                  status: "unknown",
                });
                const beforeBlocked = await repo.getProduction(productionId);
                try {
                  assert.equal(
                    (
                      await invoke(
                        "begin_work",
                        JSON.parse(ready.dispatch),
                        token,
                      )
                    ).isError,
                    true,
                  );
                  assert.deepEqual(
                    await repo.getProduction(productionId),
                    beforeBlocked,
                  );
                } finally {
                  await db
                    .collection("bookletWork")
                    .deleteOne({ _id: blockerId as never });
                }
              }
              await ok("begin_work", JSON.parse(ready.dispatch));
              let result;
              if (service === "image-executor") {
                const validation = runNativeCode(service, "validate", {
                  request: bound.request,
                  references: files,
                  execution_ready: "true",
                });
                result =
                  operation === "prepare"
                    ? JSON.parse(validation.result)
                    : JSON.parse(
                        runNativeCode(service, "generate-result", {
                          request: bound.request,
                          files: response,
                        }).result,
                      );
              } else {
                runNativeCode(service, "validate", {
                  request: bound.request,
                  references: files,
                  execution_ready: "true",
                });
                result = JSON.parse(
                  runNativeCode(service, "pack", {
                    request: bound.request,
                    response: {
                      items: [
                        {
                          itemId: request.items[0].itemId,
                          status: "succeeded",
                          proposals: [
                            {
                              kind:
                                service === "quality-reviewer"
                                  ? "assessment"
                                  : (response as { kind: string }).kind,
                              subjectId: subject,
                              content: response,
                            },
                          ],
                        },
                      ],
                    },
                  }).result,
                );
              }
              const parent = (await db
                .collection<AiJob>("aiJobs")
                .findOne({ _id: admitted.attemptId }))!;
              await persistAiEvent(
                db,
                parent,
                {
                  type: "node-observation",
                  node: {
                    runId: parent.runId!,
                    id: callId + "-execution",
                    nodeId: "child-" + service,
                    nodeType: "tool",
                    status: "succeeded",
                    retryIndex: null,
                    iterationId: null,
                    loopId: null,
                    outputs: { json: [{ result: JSON.stringify(result) }] },
                    outputsTruncated: false,
                    error: null,
                    executionMetadata: null,
                  },
                },
                new Date(),
                (job, node, session) =>
                  observeBookletNodeV2(db, job, node, session),
              );
              const consumed = runNativeCode("manager", "consume", {
                raw: { result },
                action: service,
                request: ready.request,
                context: await ok("context", {}),
                version: intent.checkpointVersion,
              });
              await ok("checkpoint", JSON.parse(consumed.checkpoint));
              return {
                request,
                result,
                work: await repo.getWork(productionId, callId),
              };
            };
            const publish = async (
              service: string,
              operation: string,
              artifactId: string,
              subject: string,
              content: Record<string, unknown>,
              sources: Source[],
              input: Record<string, unknown> = {},
              constraints: Record<string, unknown> = {},
              revision?: {
                baseline: Record<string, unknown>;
                feedback: string;
              },
            ) => {
              const created = await child(
                service,
                operation,
                artifactId,
                subject,
                input,
                sources,
                content,
                [],
                constraints,
                revision,
              );
              const saved = await ok("save_revision", {
                artifactId,
                content: {
                  callId: created.work.callId,
                  itemId: created.request.items[0].itemId,
                  proposalIndex: 0,
                },
                sources: sources.map(tuple),
                assets: [],
                evidence: created.work.evidenceIds,
                mutationKey: "publish-" + created.work.callId,
                fence: (await ok("context", {})).fence,
              });
              return { ...saved, artifactId, content, assets: [] } as Source;
            };
            const review = async (
              row: Source,
              mode: string,
              sources: Source[] = [row],
              prepared?: Record<string, unknown>,
            ) => {
              const selectedAssets =
                mode === "whole_book"
                  ? sources
                      .filter((s) => s.content.kind === "page-image")
                      .flatMap((s) => s.assets)
                  : row.assets;
              const originals = await db
                .collection<BookletAsset>("bookletAssets")
                .find({ _id: { $in: selectedAssets.map((a) => a.assetId) } })
                .toArray();
              const refs = originals.map((a) => ({
                assetId: a._id,
                sha256: a.sha256,
                bytes: a.bytes,
              }));
              const windowPages =
                mode === "whole_book"
                  ? (row.content.pages as { pageId: string; assetId: string }[])
                      .filter((page) =>
                        selectedAssets.some(
                          (asset) => asset.assetId === page.assetId,
                        ),
                      )
                      .map((page) => page.pageId)
                  : [];
              const scope = {
                targetIds:
                  mode === "whole_book" ? windowPages : [row.artifactId],
                targetHash: prepared?.requestHash ?? row.contentHash,
                referencePositions: refs.map((_, i) => i),
                ...(prepared ? { prepared } : {}),
                ...(mode === "whole_book"
                  ? { pageIds: windowPages, continuityPairs: [] }
                  : {}),
              };
              const checked = await child(
                "quality-reviewer",
                mode,
                scope.targetIds,
                scope.targetIds[0],
                scope,
                sources,
                {
                  coverage: {
                    targetIds: scope.targetIds,
                    referencePositions: scope.referencePositions,
                    ...(mode === "whole_book" ? { continuityPairs: [] } : {}),
                  },
                  disposition: "pass",
                  findings: [],
                  limitations: [],
                },
                refs,
              );
              return ok("record_assessment", {
                assessment: checked.result.items[0].proposals[0].content,
                executionLocator: {
                  runId: nativeRunId,
                  nodeId: "child-quality-reviewer",
                  executionId: checked.work.callId + "-execution",
                },
                fence: (await ok("context", {})).fence,
              });
            };
            const accept = async (row: Source) => {
              let current = await ok("context", {});
              const selection = { kind: "revision", id: row.revisionId };
              const document = await ok("read_document", selection);
              const consumed = runNativeCode("manager", "consume", {
                raw: { result: document },
                action: "read_document",
                request: JSON.stringify(selection),
                context: current,
                version: current.checkpointVersion,
              });
              await ok("checkpoint", JSON.parse(consumed.checkpoint));
              current = await ok("context", {});
              const request = {
                revisionId: row.revisionId,
                contentHash: row.contentHash,
                targetIds: [row.artifactId],
                assetIds: row.assets.map((a) => a.assetId),
                sources: (await repo.getRevision(productionId, row.revisionId))
                  .sources,
                evidence: [],
                fence: current.fence,
              };
              const planned = runNativeCode("manager", "guard", {
                context: JSON.stringify(current),
                decision: {
                  action: "record_acceptance",
                  request_json: JSON.stringify(request),
                  reason: "Select the independently reviewed revision",
                },
              });
              const intent = await ok(
                "checkpoint",
                JSON.parse(planned.checkpoint),
              );
              const ready = JSON.parse(
                runNativeCode("manager", "saved", {
                  raw: { result: intent },
                  context: JSON.stringify(current),
                  request: planned.request,
                  dispatch: planned.dispatch,
                  action: "record_acceptance",
                }).request,
              );
              return ok("record_acceptance", ready);
            };
            const bookSubject = "connected-book-subject";
            const concept = await publish(
              "story-planner",
              "concept",
              "connected-concept",
              bookSubject,
              {
                kind: "concept",
                title: "A small light",
                premise: "A light appears",
                audience: "Children",
                tone: "Warm",
                constraints: [],
              },
              [],
            );
            await review(concept, "text");
            await accept(concept);
            const outline = await publish(
              "story-planner",
              "outline",
              "connected-outline",
              bookSubject,
              { kind: "outline", summary: "A light appears", beats: [] },
              [concept],
            );
            await review(outline, "text");
            await accept(outline);
            const visible = "مَرْحَبًا e\u0301 😀\n";
            const manuscript = await publish(
              "manuscript",
              "write",
              "connected-manuscript",
              bookSubject,
              {
                kind: "manuscript",
                units: [
                  {
                    id: "connected-unit",
                    action: "Light appears",
                    subjects: [],
                    texts: [
                      {
                        id: "connected-text",
                        kind: "narration",
                        text: visible,
                      },
                    ],
                  },
                ],
              },
              [outline],
            );
            await review(manuscript, "text");
            await accept(manuscript);
            const style = await publish(
              "art-director",
              "style",
              "connected-style",
              bookSubject,
              {
                kind: "style",
                direction: "Warm watercolor",
                letteringDirection: "rtl",
                exclusions: [],
              },
              [concept],
            );
            await review(style, "specification");
            await accept(style);
            const spec = await publish(
              "art-director",
              "sample_spec",
              "connected-sample-spec",
              "connected-sample",
              {
                kind: "image-spec",
                purpose: "Style sample",
                requiredFeatures: [],
                style: style.content,
              },
              [style],
            );
            await review(spec, "specification");
            await accept(spec);
            const generate = async (
              artifactId: string,
              subject: string,
              kind: "reference" | "page-image",
              spec: Source,
              sources: Source[],
              previous?: Source,
            ) => {
              const revision = previous
                ? {
                    baseline: previous.content,
                    feedback: "Make the light larger",
                  }
                : undefined;
              const exact =
                kind === "page-image"
                  ? (spec.content.panels as { lettering: unknown[] }[]).flatMap(
                      (p) => p.lettering,
                    )
                  : [];
              const prepared = await child(
                "image-executor",
                "prepare",
                artifactId,
                subject,
                {
                  imageKind: kind === "page-image" ? "page" : "style-sample",
                  specification: spec.content,
                  style: style.content,
                  lettering: exact,
                  settings: {
                    mode: "generate",
                    model: "gpt-image-2.5-sunburst",
                    count: 1,
                    canvas: { width: canvas.width, height: canvas.height },
                    quality: "high",
                    background: "opaque",
                    format: "png",
                  },
                },
                sources,
                null,
                [],
                {},
                revision,
              );
              const preparation = prepared.result.items[0].prepared;
              await review(
                {
                  artifactId,
                  revisionId: spec.revisionId,
                  contentHash: preparation.requestHash,
                  content: {},
                  assets: [],
                },
                "image_request",
                sources,
                preparation,
              );
              const related_id = randomUUID();
              const file = {
                type: "image",
                transfer_method: "tool_file",
                related_id,
                url: `https://offline.invalid/files/tools/${related_id}.png?timestamp=1&nonce=fixture&sign=fixture`,
              };
              const generated = await child(
                "image-executor",
                "generate",
                artifactId,
                subject,
                { prepared: preparation },
                sources,
                [file],
                [],
                {},
                revision,
              );
              const locks = (await repo.getProduction(productionId)).stageLocks;
              assert.ok(locks.story);
              if (kind === "page-image") {
                assert.ok(locks.style);
                assert.ok(locks.references);
              }
              const bytes = await sharp({
                create: {
                  width: canvas.width,
                  height: canvas.height,
                  channels: 3,
                  background: "yellow",
                },
              })
                .png()
                .toBuffer();
              const previousFetch = globalThis.fetch,
                previousMode = process.env.DIFY_MODE,
                previousBase = process.env.DIFY_BASE_URL;
              let original;
              globalThis.fetch = async (url) => {
                assert.equal(String(url), file.url);
                return new Response(new Uint8Array(bytes), {
                  headers: { "content-type": "image/png" },
                });
              };
              process.env.DIFY_MODE = "live";
              process.env.DIFY_BASE_URL = "https://offline.invalid/v1";
              try {
                original = await ok("retain_original", {
                  callId: generated.work.callId,
                  outputKey: generated.work.callId + ":0",
                  nativeFile: file,
                  fence: (await ok("context", {})).fence,
                });
              } finally {
                globalThis.fetch = previousFetch;
                if (previousMode === undefined) delete process.env.DIFY_MODE;
                else process.env.DIFY_MODE = previousMode;
                if (previousBase === undefined)
                  delete process.env.DIFY_BASE_URL;
                else process.env.DIFY_BASE_URL = previousBase;
              }
              const assets = [
                  { assetId: original.asset.id, sha256: original.asset.sha256 },
                ],
                content = { kind, asset: assets[0] };
              const saved = await ok("save_revision", {
                artifactId,
                content,
                sources: sources.map(tuple),
                assets,
                evidence: generated.work.evidenceIds,
                mutationKey: "publish-" + generated.work.callId,
                fence: (await ok("context", {})).fence,
              });
              const row = { ...saved, artifactId, content, assets } as Source;
              await review(row, "image");
              await accept(row);
              assert.deepEqual(
                (
                  await bookletMedia(db, actor, { documentVersion: 2 }).read(
                    productionId,
                    assets[0].assetId,
                  )
                ).bytes,
                bytes,
              );
              return row;
            };
            await generate(
              "connected-sample-original",
              "connected-sample",
              "reference",
              spec,
              [spec, style],
            );
            const lettering = [
              {
                textId: "connected-text",
                kind: "narration",
                text: visible,
                start: 0,
                end: [...visible].length,
              },
            ];
            const panels = pageIds.map((pageId, i) => ({
              id: pageId + "-panel",
              noText: i !== 0,
              lettering: i === 0 ? lettering : [],
            }));
            const layout = await publish(
              "page-composer",
              "paginate",
              "connected-book-layout",
              bookSubject,
              {
                kind: "book-layout",
                canvas: { width: canvas.width, height: canvas.height },
                direction: "rtl",
                pages: pageIds.map((id, i) => ({
                  id,
                  role: "story",
                  panels: [panels[i]],
                })),
              },
              [manuscript],
              {},
              {
                storyPages: pageIds.length,
                includeCover: false,
                maxPanelsPerPage: 1,
                canvas: { width: canvas.width, height: canvas.height },
                direction: "rtl",
              },
            );
            await review(layout, "specification");
            await accept(layout);
            const pages: Source[] = [];
            for (const [i, pageId] of pageIds.entries()) {
              if (i === 2 || i === 3) {
                const retained = await repo.getProduction(productionId);
                const savedCount = await db
                  .collection("bookletRevisions")
                  .countDocuments({ productionId });
                const predecessor = admitted.attemptId,
                  oldToken = token,
                  previousLogicalId = admitted.id;
                // A synthetic confirmed terminal native window. Continue itself
                // must use the actual lifecycle/admission services and saved state.
                const successfulStop = i === 3;
                await db.collection("aiJobs").updateOne(
                  { _id: predecessor as never },
                  {
                    $set: {
                      status: successfulStop ? "succeeded" : "failed",
                      terminationEvidence: successfulStop
                        ? "provider-completed"
                        : "provider-failed",
                      "execution.status": successfulStop
                        ? "succeeded"
                        : "failed",
                    },
                  },
                );
                const continuationKey = "connected-next-window-" + i;
                const workflowId = await lifecycle.continue(
                  productionId,
                  continuationKey,
                );
                assert.equal(
                  await lifecycle.continue(productionId, continuationKey),
                  workflowId,
                );
                const previousMode = process.env.DIFY_MODE;
                process.env.DIFY_MODE = "fake";
                try {
                  admitted = await enqueueBookletRun(db, actor, productionId, {
                    key: "connected-successor-" + i,
                    workflowId,
                    ...(successfulStop ? {} : { predecessorId: predecessor }),
                    orchestratorId: definition.id,
                    configurationRevision: 1,
                    inputs: {},
                  });
                } finally {
                  if (previousMode === undefined) delete process.env.DIFY_MODE;
                  else process.env.DIFY_MODE = previousMode;
                }
                nativeRunId = "connected-native-successor-" + i;
                token = (successfulStop ? "g" : "d").repeat(43);
                await db.collection("aiJobs").updateOne(
                  { _id: admitted.attemptId as never },
                  {
                    $set: {
                      status: "running",
                      runId: nativeRunId,
                      execution: {
                        status: "running",
                        workflowId: configured.workflowId,
                      },
                      lease: "connected-worker",
                      leaseUntil: new Date(Date.now() + 1_800_000),
                    },
                  },
                );
                await db
                  .collection("consumptionWorkflows")
                  .updateOne(
                    { _id: workflowId as never },
                    { $set: { jobId: admitted.attemptId } },
                  );
                await db.collection("runCapabilities").insertOne({
                  _id: sha(token) as never,
                  uid: actor.uid,
                  jobId: admitted.attemptId,
                  clientId: "fixture",
                  operations: bookletMcpToolsV2.map((tool) => tool.name),
                  expiresAt: new Date(Date.now() + 600000),
                });
                assert.equal(
                  (await invoke("context", {}, oldToken)).isError,
                  true,
                );
                assert.deepEqual(
                  (await repo.getProduction(productionId)).checkpoint,
                  retained.checkpoint,
                );
                assert.deepEqual(
                  (await repo.getProduction(productionId)).retryPolicy,
                  retained.retryPolicy,
                );
                assert.equal(
                  await db
                    .collection("bookletRevisions")
                    .countDocuments({ productionId }),
                  savedCount,
                );
                assert.equal(
                  await db
                    .collection("consumptionCharges")
                    .countDocuments({ orderId }),
                  1,
                );
                assert.equal(
                  (await db
                    .collection<AiJob>("aiJobs")
                    .findOne({ _id: admitted.attemptId }))!.run!.attempt,
                  successfulStop ? 1 : 2,
                );
                if (successfulStop)
                  assert.notEqual(admitted.id, previousLogicalId);
                else assert.equal(admitted.id, previousLogicalId);
              }
              const pageSpec = await publish(
                "page-composer",
                "compose",
                pageArtifact(pageId, "spec"),
                pageId,
                {
                  kind: "page-spec",
                  pageId,
                  panels: [
                    { ...panels[i], composition: "A light in the dark" },
                  ],
                },
                [layout],
                { pageIds: [pageId] },
              );
              await review(pageSpec, "specification");
              await accept(pageSpec);
              pages.push(
                await generate(
                  pageArtifact(pageId, "original"),
                  pageId,
                  "page-image",
                  pageSpec,
                  [pageSpec, layout, style],
                ),
              );
            }
            const assets = pages.flatMap((page) => page.assets);
            const manifestContent = {
              kind: "book-manifest",
              pages: pages.map((page, i) => ({
                pageId: pageIds[i],
                assetId: page.assets[0].assetId,
              })),
              continuityPairs: [],
            };
            const saved = await ok("save_revision", {
              artifactId: "connected-book-manifest",
              content: manifestContent,
              sources: [...pages, layout].map(tuple),
              assets,
              evidence: [],
              mutationKey: "connected-manifest",
              fence: (await ok("context", {})).fence,
            });
            const manifest = {
              ...saved,
              artifactId: "connected-book-manifest",
              content: manifestContent,
              assets,
            } as Source;
            await review(manifest, "whole_book", [
              manifest,
              ...pages.slice(0, 4),
            ]);
            const partial = await ok("context", {});
            assert.equal(partial.manifestReview.covered.pages, 4);
            assert.equal(partial.manifestReview.required.pages, 5);
            refused(
              () =>
                runNativeCode("manager", "guard", {
                  context: JSON.stringify(partial),
                  decision: {
                    action: "complete",
                    request_json: JSON.stringify({
                      manifestRevisionId: manifest.revisionId,
                      fence: partial.fence,
                    }),
                    reason: "Insufficient coverage",
                  },
                }),
              /coverage incomplete/,
            );
            await review(manifest, "whole_book", [manifest, pages[4]]);
            await accept(manifest);
            const current = await ok("context", {});
            const plan = runNativeCode("manager", "guard", {
              context: JSON.stringify(current),
              decision: {
                action: "complete",
                request_json: JSON.stringify({
                  manifestRevisionId: manifest.revisionId,
                  fence: current.fence,
                }),
                reason: "Complete the selected booklet",
              },
            });
            assert.equal(plan.action, "complete");
            // The exchange (#64) completes it: the same checks and the same records as below.
            const exchange = {
              fence: current.fence,
              decision: {
                reason: "Complete the selected booklet",
                actions: [
                  {
                    action: "complete",
                    manifestRevisionId: manifest.revisionId,
                  },
                ],
              },
            };
            const finished = await invoke("exchange", exchange, token);
            assert.notEqual(finished.isError, true, JSON.stringify(finished));
            assert.equal(
              finished.structuredContent.next,
              "finish",
              JSON.stringify(finished.structuredContent),
            );
            assert.equal(
              finished.structuredContent.outcomes[0].result.status,
              "complete",
            );
            assert.deepEqual(
              (await invoke("exchange", exchange, token)).structuredContent,
              finished.structuredContent,
            );
            assert.equal(
              (await repo.getProduction(productionId)).lifecycleState,
              "completed",
            );
            assert.equal(
              (await repo.getProduction(productionId))
                .currentManifestRevisionId,
              manifest.revisionId,
            );
            assert.equal(
              await db
                .collection("consumptionCharges")
                .countDocuments({ orderId }),
              1,
            );
            assert.equal(
              await db
                .collection("bookletRevisions")
                .countDocuments({ productionId }),
              18,
            );
            assert.deepEqual(await p(), legacyBefore);
            const paidJob = (await db
              .collection<AiJob>("aiJobs")
              .findOne({ _id: admitted.attemptId }))!;
            assert.equal(paidJob.credits, 0);
            assert.equal(paidJob.reservationId, null);
            // A customer-paid page revision reuses the completed production and
            // changes only its scoped specification/original and selected manifest.
            const beforeRevision = await repo.getProduction(productionId);
            const predecessor = admitted.attemptId,
              predecessorToken = token,
              previousLogicalId = admitted.id;
            await db.collection("aiJobs").updateOne(
              { _id: predecessor as never },
              {
                $set: {
                  status: "succeeded",
                  terminationEvidence: "provider-succeeded",
                  "execution.status": "succeeded",
                },
              },
            );
            const revisionRequest = {
              requestId: "connected-page-revision",
              expectedVersion: beforeRevision.version,
              category: "page" as const,
              subjects: [pageIds[0]],
              inputHash: fingerprint("Make the light larger"),
            };
            const quote = await lifecycle.quoteRevision(
              productionId,
              revisionRequest,
            );
            assert.equal(quote.credits, 5);
            await assert.rejects(
              lifecycle.startRevision(
                productionId,
                revisionRequest,
                quote.hash,
                quote.credits + 1,
              ),
              /quote/,
            );
            const revisionFlow = await lifecycle.startRevision(
              productionId,
              revisionRequest,
              quote.hash,
              quote.credits,
            );
            assert.equal(
              await lifecycle.startRevision(
                productionId,
                revisionRequest,
                quote.hash,
                quote.credits,
              ),
              revisionFlow,
            );
            const previousMode = process.env.DIFY_MODE;
            process.env.DIFY_MODE = "fake";
            try {
              admitted = await enqueueBookletRun(db, actor, productionId, {
                key: "connected-revision",
                workflowId: revisionFlow,
                orchestratorId: definition.id,
                configurationRevision: 1,
                inputs: {},
              });
            } finally {
              if (previousMode === undefined) delete process.env.DIFY_MODE;
              else process.env.DIFY_MODE = previousMode;
            }
            assert.notEqual(admitted.id, previousLogicalId);
            assert.equal(
              (await db
                .collection<AiJob>("aiJobs")
                .findOne({ _id: admitted.attemptId }))!.run!.attempt,
              1,
            );
            nativeRunId = "connected-native-revision";
            token = "e".repeat(43);
            await db.collection("aiJobs").updateOne(
              { _id: admitted.attemptId as never },
              {
                $set: {
                  status: "running",
                  runId: nativeRunId,
                  execution: {
                    status: "running",
                    workflowId: configured.workflowId,
                  },
                  lease: "connected-worker",
                  leaseUntil: new Date(Date.now() + 180000),
                },
              },
            );
            await db
              .collection("consumptionWorkflows")
              .updateOne(
                { _id: revisionFlow as never },
                { $set: { jobId: admitted.attemptId } },
              );
            await db.collection("runCapabilities").insertOne({
              _id: sha(token) as never,
              uid: actor.uid,
              jobId: admitted.attemptId,
              clientId: "fixture",
              operations: bookletMcpToolsV2.map((tool) => tool.name),
              expiresAt: new Date(Date.now() + 600000),
            });
            assert.equal(
              (await invoke("context", {}, predecessorToken)).isError,
              true,
            );
            const priorSpecId = beforeRevision.subjects
              .find((s) => s.id === pageIds[0])!
              .artifacts.find(
                (a) => a.kind === "page-spec",
              )!.currentRevisionId!;
            const priorSpec = await repo.getRevision(productionId, priorSpecId);
            const revisedSpec = await publish(
              "page-composer",
              "compose",
              pageArtifact(pageIds[0], "spec"),
              pageIds[0],
              {
                ...priorSpec.content,
                panels: [
                  { ...panels[0], composition: "A larger light in the dark" },
                ],
              },
              [layout],
              { pageIds: [pageIds[0]] },
              {},
              {
                baseline: priorSpec.content,
                feedback: "Make the light larger",
              },
            );
            await review(revisedSpec, "specification");
            await accept(revisedSpec);
            const priorPage = pages[0];
            pages[0] = await generate(
              pageArtifact(pageIds[0], "original"),
              pageIds[0],
              "page-image",
              revisedSpec,
              [revisedSpec, layout, style],
              priorPage,
            );
            assert.notEqual(pages[0].revisionId, priorPage.revisionId);
            assert.notEqual(
              pages[0].assets[0].assetId,
              priorPage.assets[0].assetId,
            );
            const revisedContent = {
              ...manifestContent,
              pages: pages.map((page, i) => ({
                pageId: pageIds[i],
                assetId: page.assets[0].assetId,
              })),
            };
            const revisedAssets = pages.flatMap((page) => page.assets);
            const revised = await ok("save_revision", {
              artifactId: manifest.artifactId,
              content: revisedContent,
              sources: [...pages, layout].map(tuple),
              assets: revisedAssets,
              evidence: [],
              mutationKey: "connected-revised-manifest",
              fence: (await ok("context", {})).fence,
            });
            const revisedManifest = {
              ...revised,
              artifactId: manifest.artifactId,
              content: revisedContent,
              assets: revisedAssets,
            } as Source;
            await review(revisedManifest, "whole_book", [
              revisedManifest,
              ...pages.slice(0, 4),
            ]);
            await review(revisedManifest, "whole_book", [
              revisedManifest,
              pages[4],
            ]);
            await accept(revisedManifest);
            const revisionContext = await ok("context", {});
            const revisionPlan = runNativeCode("manager", "guard", {
              context: JSON.stringify(revisionContext),
              decision: {
                action: "complete",
                request_json: JSON.stringify({
                  manifestRevisionId: revisedManifest.revisionId,
                  fence: revisionContext.fence,
                }),
                reason: "Complete the scoped revision",
              },
            });
            const revisionIntent = await ok(
              "checkpoint",
              JSON.parse(revisionPlan.checkpoint),
            );
            const revisionReady = JSON.parse(
              runNativeCode("manager", "saved", {
                raw: { result: revisionIntent },
                context: JSON.stringify(revisionContext),
                request: revisionPlan.request,
                dispatch: revisionPlan.dispatch,
                action: "complete",
              }).request,
            );
            await ok("complete", revisionReady);
            const afterRevision = await repo.getProduction(productionId);
            assert.equal(
              afterRevision.currentManifestRevisionId,
              revisedManifest.revisionId,
            );
            assert.deepEqual(
              afterRevision.retryPolicy,
              beforeRevision.retryPolicy,
            );
            assert.deepEqual(
              (await repo.getRevision(productionId, manifest.revisionId))
                .content,
              manifestContent,
            );
            assert.deepEqual(
              (await repo.getRevision(productionId, priorPage.revisionId))
                .content,
              priorPage.content,
            );
            assert.equal(
              await db
                .collection("bookletRevisions")
                .countDocuments({ productionId }),
              21,
            );
            assert.equal(
              await db
                .collection("consumptionCharges")
                .countDocuments({ orderId }),
              2,
            );
            assert.equal(
              await db
                .collection("consumptionCharges")
                .countDocuments({ orderId, kind: "revision", amount: 5 }),
              1,
            );
            assert.equal(
              await db
                .collection("consumptionAllocations")
                .countDocuments({ orderId, category: "page" }),
              1,
            );
            for (const pageId of pageIds.slice(1))
              assert.deepEqual(
                afterRevision.subjects.find((s) => s.id === pageId),
                beforeRevision.subjects.find((s) => s.id === pageId),
              );
            // A separately paid version selects exact predecessor candidates through
            // existing revalidation. It does not regenerate text or original pixels.
            const sourceProductionId = productionId,
              reuseOrderId = "connected-reuse-order";
            productionId = "connected-reuse-production";
            const sourceOrder = (await db
              .collection("consumptionOrders")
              .findOne({ _id: orderId as never }))!;
            await db.collection("consumptionOrders").insertOne({
              ...sourceOrder,
              _id: reuseOrderId as never,
              activeWorkflow: null,
              value: {
                ...sourceOrder.value,
                id: reuseOrderId,
                targetId: productionId,
                idempotencyKey: reuseOrderId,
                state: "queued",
                chargedCredits: 0,
                refundedCredits: 0,
                chargeLedgerId: null,
                startedAt: null,
                expiresAt: null,
              },
            });
            await repo.createProduction({
              id: productionId,
              bookletId: "connected-book",
              orderId: reuseOrderId,
              key: "connected-reuse-create",
              sourceProductionId,
              brief: afterRevision.brief,
              capacity: {
                id: fields.executionProfileId,
                revision: fields.executionProfileRevision,
                maxStoryPages: pageIds.length,
                coverSupported: false,
                maxCharacters: 0,
                maxLocations: 0,
                maxPanelsPerPage: 1,
                maxStyleSamples: 1,
                canvases: [canvas],
                languages: [language],
              },
            });
            const reuseFlow = await lifecycle.start(productionId);
            const priorMode = process.env.DIFY_MODE;
            process.env.DIFY_MODE = "fake";
            try {
              admitted = await enqueueBookletRun(db, actor, productionId, {
                key: "connected-reuse-run",
                workflowId: reuseFlow.workflowId,
                orchestratorId: definition.id,
                configurationRevision: 1,
                inputs: {},
              });
            } finally {
              if (priorMode === undefined) delete process.env.DIFY_MODE;
              else process.env.DIFY_MODE = priorMode;
            }
            token = "f".repeat(43);
            nativeRunId = "connected-native-reuse";
            await db.collection("aiJobs").updateOne(
              { _id: admitted.attemptId as never },
              {
                $set: {
                  status: "running",
                  runId: nativeRunId,
                  execution: {
                    status: "running",
                    workflowId: configured.workflowId,
                  },
                  lease: "connected-worker",
                  leaseUntil: new Date(Date.now() + 180000),
                },
              },
            );
            await db.collection("runCapabilities").insertOne({
              _id: sha(token) as never,
              uid: actor.uid,
              jobId: admitted.attemptId,
              clientId: "fixture",
              operations: bookletMcpToolsV2.map((tool) => tool.name),
              expiresAt: new Date(Date.now() + 600000),
            });
            const priorProduction = await ok("read_document", {
              kind: "production",
              id: sourceProductionId,
            });
            assert.equal(
              priorProduction.value.productionId,
              sourceProductionId,
            );
            assert.equal(
              (
                await invoke(
                  "read_document",
                  { kind: "production", id: "production-v2" },
                  token,
                )
              ).isError,
              true,
            );
            await ok("index", {
              subjects: afterRevision.subjects.map(
                ({ id, kind, label, pageRole }) => ({
                  id,
                  kind,
                  label,
                  pageRole,
                }),
              ),
              artifacts: afterRevision.subjects.flatMap((s) =>
                s.artifacts.map((a) => ({
                  subjectId: s.id,
                  artifactId: a.id,
                  kind: a.kind,
                })),
              ),
              fence: (await ok("context", {})).fence,
            });
            const copies = new Map<string, Source>();
            const orderedArtifacts = [
              "connected-concept",
              "connected-outline",
              "connected-manuscript",
              "connected-style",
              "connected-sample-spec",
              "connected-sample-original",
              "connected-book-layout",
              ...pageIds.flatMap((id) => [
                pageArtifact(id, "spec"),
                pageArtifact(id, "original"),
              ]),
              manifest.artifactId,
            ];
            for (const artifactId of orderedArtifacts) {
              const selected = afterRevision.subjects
                .flatMap((s) => s.artifacts)
                .find((a) => a.id === artifactId)!;
              const original = await repo.getRevision(
                sourceProductionId,
                selected.acceptedRevisionId!,
              );
              await ok("read_document", { kind: "revision", id: original._id });
              const dependencies = original.sources
                .filter((s) => s.artifactId !== artifactId)
                .map((s) => {
                  const local = copies.get(s.artifactId);
                  assert.ok(local, "Copy dependencies first: " + s.artifactId);
                  return tuple(local);
                });
              const request = {
                artifactId,
                revalidatedFrom: original._id,
                sources: dependencies,
                assets: original.assets,
                evidence: [],
                mutationKey: "reuse-" + artifactId,
                fence: (await ok("context", {})).fence,
              };
              if (artifactId === "connected-manuscript")
                assert.equal(
                  (
                    await invoke(
                      "save_revision",
                      {
                        ...request,
                        content: { kind: "manuscript", units: [] },
                      },
                      token,
                    )
                  ).isError,
                  true,
                );
              if (original.assets.length)
                assert.equal(
                  (
                    await invoke(
                      "save_revision",
                      { ...request, assets: [] },
                      token,
                    )
                  ).isError,
                  true,
                );
              if (
                artifactId === pageArtifact(pageIds[0], "original") ||
                artifactId === "connected-book-layout"
              ) {
                // Simulate a different purchased canvas at the trusted snapshot
                // boundary; the failed write must not copy or mutate its original.
                await db
                  .collection("bookletProductions")
                  .updateOne(
                    { _id: productionId as never },
                    { $set: { "creativeConfigSnapshot.canvas.width": 2048 } },
                  );
                try {
                  assert.equal(
                    (await invoke("save_revision", request, token)).isError,
                    true,
                  );
                } finally {
                  await db.collection("bookletProductions").updateOne(
                    { _id: productionId as never },
                    {
                      $set: {
                        "creativeConfigSnapshot.canvas.width": canvas.width,
                      },
                    },
                  );
                }
              }
              const saved = await ok("save_revision", request);
              assert.deepEqual(await ok("save_revision", request), saved);
              const copied = await repo.getRevision(
                productionId,
                saved.revisionId,
              );
              assert.deepEqual(copied.content, original.content);
              assert.deepEqual(copied.assets, original.assets);
              assert.equal(copied.revalidatedFrom, original._id);
              assert.equal(
                (await repo.getProduction(productionId)).subjects
                  .flatMap((s) => s.artifacts)
                  .find((a) => a.id === artifactId)!.acceptedRevisionId,
                null,
              );
              const row = {
                ...saved,
                artifactId,
                content: copied.content,
                assets: copied.assets,
              } as Source;
              copies.set(artifactId, row);
              if (artifactId !== manifest.artifactId) await accept(row); // Native guard uses labelled compatible body-review lineage.
            }
            const importedImage = copies.get("connected-sample-original")!;
            const refreshed = await ok("save_revision", {
              artifactId: importedImage.artifactId,
              revalidatedFrom: importedImage.revisionId,
              sources: [
                copies.get("connected-sample-spec")!,
                copies.get("connected-style")!,
                copies.get("connected-concept")!,
              ].map(tuple),
              assets: importedImage.assets,
              evidence: [],
              mutationKey: "revalidate-imported-image",
              fence: (await ok("context", {})).fence,
            });
            assert.deepEqual(
              (await repo.getRevision(productionId, refreshed.revisionId))
                .assets,
              importedImage.assets,
            );
            await accept({ ...importedImage, ...refreshed }); // Context changed, pixels and compatible body review remain unchanged.
            const reusedManifest = copies.get(manifest.artifactId)!,
              reusedPages = pageIds.map((id) =>
                copies.get(pageArtifact(id, "original"))!,
              );
            await review(reusedManifest, "whole_book", [
              reusedManifest,
              ...reusedPages.slice(0, 4),
            ]);
            await review(reusedManifest, "whole_book", [
              reusedManifest,
              reusedPages[4],
            ]);
            await accept(reusedManifest);
            const reuseContext = await ok("context", {});
            const reusePlan = runNativeCode("manager", "guard", {
              context: JSON.stringify(reuseContext),
              decision: {
                action: "complete",
                request_json: JSON.stringify({
                  manifestRevisionId: reusedManifest.revisionId,
                  fence: reuseContext.fence,
                }),
                reason: "Complete selected reused candidates",
              },
            });
            const reuseIntent = await ok(
              "checkpoint",
              JSON.parse(reusePlan.checkpoint),
            );
            const reuseReady = JSON.parse(
              runNativeCode("manager", "saved", {
                raw: { result: reuseIntent },
                context: JSON.stringify(reuseContext),
                request: reusePlan.request,
                dispatch: reusePlan.dispatch,
                action: "complete",
              }).request,
            );
            await ok("complete", reuseReady);
            assert.equal(
              (await repo.getProduction(productionId)).lifecycleState,
              "completed",
            );
            assert.deepEqual(
              await repo.getProduction(sourceProductionId),
              afterRevision,
            );
            assert.equal(
              await db
                .collection("bookletAssets")
                .countDocuments({ productionId }),
              0,
            );
            assert.equal(
              await db
                .collection("bookletWork")
                .countDocuments({ productionId }),
              2,
            ); // Only fresh whole-book reviews.
            assert.equal(
              await db
                .collection("consumptionCharges")
                .countDocuments({ orderId: reuseOrderId }),
              1,
            );
            assert.equal(
              await db
                .collection("consumptionCharges")
                .countDocuments({ orderId }),
              2,
            );
          },
        );
        for (const change of [
          { cancelRequested: true },
          { "run.target.version": "1" },
          { "run.answerer": { id: "persona" } },
          { "execution.status": "failed" },
        ]) {
          await db
            .collection("aiJobs")
            .updateOne({ _id: "run-v2" as never }, { $set: change });
          assert.equal((await invoke("checkpoint", checkpoint)).isError, true);
          await db.collection("aiJobs").updateOne(
            { _id: "run-v2" as never },
            {
              $set: {
                cancelRequested: false,
                "run.target.version": "2",
                "execution.status": "running",
              },
              $unset: { "run.answerer": "" },
            },
          );
        }
        await db
          .collection("consumptionWorkflows")
          .updateOne({ _id: "flow-v2" as never }, { $set: { jobId: "other" } });
        assert.equal((await invoke("checkpoint", checkpoint)).isError, true);
      },
    );
  } finally {
    await db.client.close();
    await mongo.stop();
    for (const k of Object.keys(process.env))
      if (!(k in oldEnv)) delete process.env[k];
    Object.assign(process.env, oldEnv);
  }
});
