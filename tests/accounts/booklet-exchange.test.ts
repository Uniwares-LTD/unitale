/* eslint-disable @typescript-eslint/no-explicit-any -- Exchange replies and stored records are read as untyped JSON. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoClient, type CommandStartedEvent } from "mongodb";
import { parse as parseYaml } from "yaml";
import sharp from "sharp";
import { database, dbMeter, meterCommands } from "../../src/lib/server/mongo";
import { adminAuth } from "../../src/lib/server/firebase";
import { handleMcp } from "../../src/lib/server/mcp/handler";
import { parseMcpConfig } from "../../src/lib/config/mcp";
import { mcpLimitsSchema } from "../../src/lib/contracts/mcp-limits";
import { bookletMcpToolsV2 } from "../../src/lib/server/booklets/mcp-tools-v2";
import {
  exchangeBudget,
  exchangeResultWait,
} from "../../src/lib/server/booklets/exchange-v2";
import {
  bookletUsageRefresh,
  bookletUsageTotalsV2,
  storeUsageTotalsV2,
} from "../../src/lib/server/booklets/usage-v2";
import { adminBookletHistory } from "../../src/lib/server/booklets/admin-history";
import { readOnlyDb } from "../../src/lib/server/booklets/admin-books";
import { productionV2Schema } from "../../src/lib/server/booklets/documents-v2";
import { revisionV2Schema } from "../../src/lib/server/booklets/documents-v2";
import { bookDocumentSchema } from "../../src/lib/server/booklets/documents";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { lostPicture } from "../../src/lib/server/booklets/media";
import {
  appPrepareEvidenceId,
  hasTrustedResult,
} from "../../src/lib/server/booklets/call-origins";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { usageReasonFromOutcome } from "../../src/lib/server/booklets/page-state";
import { pauseMessageFor } from "../../src/project/booklets/page-progress";
import {
  createCreditIndexes,
  grantCredits,
  readWallet,
  reserveCredits,
} from "../../src/lib/server/store/credits";
import { clearWorkerAccountCache } from "../../src/lib/server/worker-authorization";
import { changeAccess } from "../../src/lib/server/store/access";
import { observeBookletNodeV2 } from "../../src/lib/server/booklets/observations-v2";
import { checkBookletSteps } from "../../src/lib/server/booklets/step-limits";
import { bootstrapSettings } from "../../src/lib/server/settings";
import type { AiJob } from "../../src/lib/server/ai/jobs";
import { runCode } from "../booklet-compat/guard-compare";
import { pack, sha, suiteFixture } from "./booklet-test-helpers";
import { contextLimits } from "../../src/lib/server/booklets/exchange-v2";
import example from "../../docs/features/booklet-generation/model-document-example.json";

// The booklet exchange (#64, checkpoint 3): one Manager turn in one call and one
// transaction. Every database command of a call counts, the Run's authorization and
// the commit included.

// Reviews carry the brief, the creator's answers (2026-12-21) and, once the story is
// locked, its manuscript (#251, Book C); assertions about the other constraints leave
// them out.
const withoutFacts = (constraints: any) => {
  const {
    brief: _brief,
    creatorAnswers: _answers,
    lockedText: _locked,
    creatorKeeps: _kept,
    ...rest
  } = constraints ?? {};
  void _brief;
  void _answers;
  void _locked;
  void _kept;
  return rest;
};

const serviceToken = "s".repeat(43);
const runToken = "x".repeat(43);

test("booklet exchange", async (t) => {
  const mongo = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1, ip: "127.0.0.1", storageEngine: "wiredTiger" },
    // The app-error test fails one command with a fail point.
    instanceOpts: [{ args: ["--setParameter", "enableTestCommands=1"] }],
  });
  const oldEnv = { ...process.env };
  Object.assign(process.env, {
    APP_ENV: "local",
    APP_ORIGIN: "http://localhost:3000",
    AUTH_MODE: "emulator",
    MONGODB_URI: mongo.getUri(),
    MONGODB_DATABASE: "booklet_exchange_test",
  });
  // The handler authorizes on the shared client; count its commands too.
  const client = new MongoClient(mongo.getUri(), {
    maxPoolSize: 10,
    monitorCommands: true,
  });
  meterCommands(client);
  (globalThis as any).unibaseMongo = { uri: mongo.getUri(), client };
  t.mock.method(adminAuth(), "getUser", async () => ({
    disabled: false,
    emailVerified: true,
    tokensValidAfterTime: "1970-01-01",
  }));
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const db = database();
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
  const limits = mcpLimitsSchema.parse({
    requestBytes: 2 * 1024 * 1024,
    toolResultBytes: 512 * 1024,
    responseBytes: 2 * 1024 * 1024,
  });
  const logged: { event: string; phases?: Record<string, number> }[] = [];
  const call = async (
    name: string,
    request: unknown,
    token = runToken,
    callLimits = limits,
    extra: Record<string, string> = {},
  ) => {
    const response = await handleMcp(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: {
              runContext: token,
              request: JSON.stringify(request),
              ...extra,
            },
          },
        }),
      }),
      {
        config,
        appName: "Fixture",
        log: (event) => logged.push(event),
        limits: callLimits,
      },
    );
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  // Step 6: the largest reply, its context, and the JSON-string escaping the context adds.
  const sizes = { reply: 0, context: 0, escaped: 0 };
  // The account and credit collections an exchange no longer touches (#64 R2, R3).
  const walletAndAccess = [
    "accountAccess",
    "creditWallets",
    "creditReservations",
    "creditLots",
  ];
  // No exchange, pictures and their retention included, reads or writes the account
  // or the credits (#64 R2 3a, R3 3b, D23).
  const accountWork: string[] = [];
  const watchAccount = (event: CommandStartedEvent) => {
    const collection = event.command[event.commandName];
    if (walletAndAccess.includes(collection))
      accountWork.push(event.commandName + " " + collection);
  };
  const exchange = async (request: unknown) => {
    accountWork.length = 0;
    client.on("commandStarted", watchAccount);
    const result = await call("booklet_exchange_v2", request).finally(() =>
      client.off("commandStarted", watchAccount),
    );
    assert.deepEqual(accountWork, [], "account or credit commands");
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const context = Buffer.byteLength(result.structuredContent.context ?? "");
    sizes.reply = Math.max(
      sizes.reply,
      Buffer.byteLength(JSON.stringify(result.structuredContent)),
    );
    if (context > sizes.context) {
      sizes.context = context;
      sizes.escaped =
        Buffer.byteLength(JSON.stringify(result.structuredContent.context)) /
        context;
    }
    return result.structuredContent;
  };
  const production = () =>
    db
      .collection("bookletProductions")
      .findOne({ _id: "production" as never }) as Promise<any>;
  const fenceNow = async () => (await production()).fenceCounter as number;
  // The first picture locks the story, which needs its saved story work accepted
  // (#251): recorded here directly before each picture test (fixture state only).
  const acceptStory = async () => {
    const p = await production();
    for (const s of p.subjects)
      for (const a of s.artifacts)
        if (
          [
            "concept",
            "outline",
            "manuscript",
            "roster",
            "description",
          ].includes(a.kind)
        )
          a.acceptedRevisionId = a.currentRevisionId;
    await db
      .collection("bookletProductions")
      .updateOne(
        { _id: "production" as never },
        { $set: { subjects: p.subjects } },
      );
  };
  // The worker records each child's output; the exchange reads it by call id.
  const observe = async (
    nodeId: string,
    executionId: string,
    result: unknown,
  ) => {
    const job = (await db.collection<AiJob>("aiJobs").findOne({ _id: "run" }))!;
    const session = client.startSession();
    try {
      await session.withTransaction(async () =>
        observeBookletNodeV2(
          db,
          job,
          {
            runId: job.runId!,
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
  const write = (callId: string, final: boolean) => ({
    action: "service",
    final,
    contractVersion: 2,
    invocationId: "invocation-" + callId,
    callId,
    service: "manuscript",
    operation: "write",
    intent: "create",
    items: [
      {
        itemId: "item-1",
        targetId: "book-subject",
        input: { instruction: "Write the story." },
      },
    ],
    sources: [],
    references: [],
    constraints: {},
    registration: { targets: ["story"] },
  });
  const story = (request: string, text: string) =>
    pack("manuscript", request, {
      items: [
        {
          itemId: "item-1",
          status: "succeeded",
          proposals: [
            {
              subjectId: "book-subject",
              kind: "manuscript",
              content: {
                units: [
                  { id: "u", texts: [{ id: "t", kind: "narration", text }] },
                ],
              },
            },
          ],
        },
      ],
    });
  const verdict = (
    request: string,
    disposition: "pass" | "repair" | "inconclusive",
  ) =>
    pack("quality-reviewer", request, {
      items: [
        {
          itemId: JSON.parse(request).items[0].itemId,
          status: "succeeded",
          proposals: [
            {
              kind: "assessment",
              subjectId: "story",
              content: {
                coverage: { targetIds: ["story"], referencePositions: [] },
                disposition,
                findings:
                  disposition === "repair"
                    ? [
                        {
                          id: "finding-1",
                          classification: "confirmed",
                          criterion: "names",
                          targetId: "story",
                          expected: "One name",
                          observed: "Two names",
                        },
                      ]
                    : [],
                limitations:
                  disposition === "inconclusive"
                    ? ["The ending was unreadable."]
                    : [],
              },
            },
          ],
        },
      ],
    });
  const brief = (reply: any) =>
    JSON.stringify({ ...reply, context: undefined });
  const readbacks: string[] = [];
  t.mock.method(
    exchangeResultWait,
    "readback",
    async (_db: unknown, _actor: unknown, _id: string, callId: string) => {
      readbacks.push(callId);
    },
  );

  try {
    await createCreditIndexes(db);
    await bookletsServerExtension.indexes!(db);
    await grantCredits(db, "owner", "fixture", {
      amount: 100,
      source: "purchase",
      reference: "fixture",
    });
    await db.collection("bookletSettings").insertOne({
      _id: "ai-modes" as never,
      text: "real",
      image: "real",
      updatedAt: new Date(),
    });
    // The fast decide node, as the checkpoint 3 tests expect; a test below covers the strong one.
    await db.collection("bookletSettings").insertOne({
      _id: "manager-model" as never,
      value: "fast",
      updatedAt: new Date(),
    });
    const source = example.collections.bookletProductions[0];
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
    const p = productionV2Schema.parse({
      ...source,
      _id: "production",
      ownerId: "owner",
      bookletId: "book",
      orderId: "order",
      documentVersion: 2,
      lifecycleState: "in-progress",
      revisionChargeId: null,
      stageLocks: { story: null, style: null, references: null },
      version: 1,
      fenceCounter: 0,
      mutationLease: null,
      expiresAt: null,
      creationHash: fingerprint("exchange-fixture"),
      imageChecks: 1,
      discardedImages: 0,
      checkpointVersion: 0,
      checkpoint: null,
      retryPolicy: { paidLlm: 2, paidImage: 0, nonPaid: 3 },
      createdAt: now,
      updatedAt: now,
      creativeConfigSnapshot: {
        ...source.creativeConfigSnapshot,
        maxCharacters: 4,
        maxLocations: 4,
        canvas: { width: 8, height: 8, mime: "image/png" },
      },
      subjects: [
        {
          id: "book-subject",
          kind: "book",
          label: "Book",
          pageRole: null,
          artifacts: [
            {
              id: "story",
              kind: "manuscript",
              currentRevisionId: null,
              acceptedRevisionId: null,
            },
          ],
        },
      ],
    });
    await db.collection("bookletProductions").insertOne(p as never);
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
          identity: {
            id: p.creativeConfigSnapshot.id,
            revision: p.creativeConfigSnapshot.revision,
            schemaVersion: 1,
          },
          productType: "booklet",
          productSchemaVersion: 1,
          credits: 50,
          allowances: [],
          entitlementDays: null,
        },
      },
    });
    await db.collection("consumptionWorkflows").insertOne({
      _id: "flow" as never,
      orderId: "order",
      uid: "owner",
      state: "active",
      jobId: "run",
    });
    const managerWorkflowId = randomUUID();
    await db.collection("aiJobs").insertOne({
      _id: "run" as never,
      uid: "owner",
      authTime: 1,
      status: "running",
      cancelRequested: false,
      runId: "native-run",
      execution: { status: "running", workflowId: managerWorkflowId },
      consumption: { orderId: "order", workflowId: "flow" },
      run: {
        logicalId: "logical",
        configurationRevision: 1,
        orchestrator: {
          id: "booklet-v2",
          responseMode: "raw-v1",
          workflowId: managerWorkflowId,
        },
        target: {
          adapter: "booklet",
          version: "2",
          kind: "booklet-production",
          id: "production",
        },
      },
    });
    await db.collection("runCapabilities").insertOne({
      _id: sha(runToken) as never,
      uid: "owner",
      jobId: "run",
      clientId: "fixture",
      operations: bookletMcpToolsV2.map((tool) => tool.name),
      expiresAt: new Date(Date.now() + 300000),
    });
    const configured = suiteFixture(managerWorkflowId);
    await db.collection("bookletWorkflowPolicies").insertOne({
      profileId: p.creativeConfigSnapshot.executionProfileId,
      profileRevision: p.creativeConfigSnapshot.executionProfileRevision,
      orchestratorId: "booklet-v2",
      configurationRevision: 1,
      suite: configured.suite,
      managerGraph: configured.graph,
      reviewer: {
        id: "review-policy",
        revision: 1,
        publicationId: configured.suite.children["quality-reviewer"].workflowId,
      },
    });
    clearWorkerAccountCache();

    await t.test(
      "a Run's first exchange carries no decision and returns the context",
      async () => {
        const reply = await exchange({});
        assert.equal(reply.next, "decide");
        assert.equal(reply.model, "fast");
        assert.equal(reply.fence, 1);
        const context = JSON.parse(reply.context);
        assert.equal(context.productionId, "production");
        // The fence travels in the carry; the Manager never sends it.
        assert.equal(context.fence, undefined);
        assert.equal(JSON.parse(reply.carry).fence, 1);
        // A resend returns the stored reply and runs nothing again.
        const again = await exchange({});
        assert.equal(again.fence, 1);
        assert.equal((await production()).fenceCounter, 1);
      },
    );

    await t.test(
      "the page signal fires once after the exchange commits, and not on a rolled-back one (#64 R2 item 6)",
      async () => {
        const decide = (id: string) => ({
          reason: "Index.",
          actions: [
            {
              action: "index",
              subjects: [{ id, kind: "character", label: id, pageRole: null }],
              artifacts: [],
            },
          ],
        });
        const stamp = async () =>
          (
            (await db
              .collection("bookletSignals")
              .findOne({ _id: "production" as never })) as any
          )?.stamp ?? "";
        const watch = async (work: () => Promise<unknown>) => {
          const seen: string[] = [];
          const started = (event: CommandStartedEvent) => {
            const name = event.command[event.commandName];
            if (event.commandName === "commitTransaction") seen.push("commit");
            else if (name === "bookletSignals") seen.push("signal");
          };
          client.on("commandStarted", started);
          try {
            await work();
            // The signal is not awaited by the exchange; let it land.
            await new Promise((resolve) => setTimeout(resolve, 300));
          } finally {
            client.off("commandStarted", started);
          }
          return seen;
        };
        const before = await stamp();
        const fence = await fenceNow();
        const committed = await watch(async () => {
          const reply = await exchange({
            fence,
            decision: decide("signalled"),
          });
          assert.equal(reply.refusal, null);
        });
        // One signal, after the transaction's commit, and the stamp moved.
        assert.equal(committed.filter((x) => x === "signal").length, 1);
        assert.ok(
          committed.lastIndexOf("commit") < committed.indexOf("signal"),
          committed.join(","),
        );
        const signalled = await stamp();
        assert.notEqual(signalled, before);
        const fence2 = await fenceNow();
        const admin = client.db("admin");
        await admin.command({
          configureFailPoint: "failCommand",
          mode: { times: 1 },
          data: {
            failCommands: ["insert", "bulkWrite"],
            errorCode: 2,
            errorLabels: [],
          },
        });
        let aborted: string[] = [];
        try {
          aborted = await watch(async () => {
            const reply = await exchange({
              fence: fence2,
              decision: decide("signal-aborted"),
            });
            assert.equal(reply.code, "app_error");
          });
        } finally {
          await admin.command({
            configureFailPoint: "failCommand",
            mode: "off",
          });
        }
        assert.equal(aborted.filter((x) => x === "signal").length, 0);
        assert.equal(await stamp(), signalled);
      },
    );

    await t.test(
      "a three-action exchange's round trips stay at most 34 (the plan's 20 missed) and its median under 0.3 s",
      async () => {
        const commands: string[] = [];
        const times: number[] = [];
        const started = (event: CommandStartedEvent) => {
          // The page signal is written after the reply (2b); it is not part of the call.
          if (event.command.update === "bookletSignals") return;
          // The usage refresh runs after the reply, off the call (D21).
          if (event.command.comment === bookletUsageRefresh.comment) return;
          const collection = event.command[event.commandName];
          commands.push(
            event.commandName +
              (typeof collection === "string" ? " " + collection : ""),
          );
        };
        let fence = (await production()).fenceCounter;
        for (let i = 0; i < 21; i++) {
          const decision = {
            reason: "Index three characters.",
            actions: [0, 1, 2].map((n) => ({
              action: "index",
              subjects: [
                {
                  id: `character-${i}-${n}`,
                  kind: "character",
                  label: `Character ${i}-${n}`,
                  pageRole: null,
                },
              ],
              artifacts: [],
            })),
          };
          // Each run indexes three new characters; put the subjects back so capacity holds.
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { subjects: p.subjects } },
            );
          if (i === 20) {
            await bookletUsageRefresh.settled();
            client.on("commandStarted", started);
          }
          const begun = performance.now();
          const reply = await exchange({ decision, fence });
          times.push(performance.now() - begun);
          if (i === 20) client.off("commandStarted", started);
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
          assert.deepEqual(
            reply.outcomes.map((o: any) => o.status),
            ["ok", "ok", "ok"],
            JSON.stringify({ ...reply, context: undefined }),
          );
          fence = reply.fence;
        }
        const median = [...times.slice(1)].sort((a, b) => a - b)[10];
        t.diagnostic(
          "commands: " + commands.length + "; median ms: " + median.toFixed(1),
        );
        t.diagnostic(commands.join(", "));
        // 30 measured before #64 R2 3a / R3 3b, 16 after: the Run authorization (2: the
        // capability and its job; no account read, D23), the scope reads (6), the
        // production write, receipt and commit (3) and the next decision's context (5). No
        // wallet or account command runs (3a, D23). Raising this needs a stated reason.
        assert.ok(
          commands.length <= 16,
          commands.length + " commands: " + commands.join(", "),
        );
        assert.ok(median < 300, "median " + median);
        assert.deepEqual(
          commands.filter((command) =>
            walletAndAccess.some((name) => command.endsWith(" " + name)),
          ),
          [],
        );
      },
    );
    await t.test(
      "a plain exchange sends at most 30 commands, its usage read after the reply included (#64 P2)",
      async () => {
        // A plain exchange: one decision with one action that dispatches nothing and
        // chains nothing (index one subject). Every command of the call counts: the Run
        // authorization, the scope, the write, receipt and commit, the next decision's
        // context, the page signal and the usage read after the reply (D21).
        const commands: string[] = [];
        const started = (event: CommandStartedEvent) => {
          const collection = event.command[event.commandName];
          commands.push(
            event.commandName +
              (typeof collection === "string" ? " " + collection : ""),
          );
        };
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { subjects: p.subjects } },
          );
        await bookletUsageRefresh.settled();
        const fence = (await production()).fenceCounter;
        client.on("commandStarted", started);
        try {
          const reply = await exchange({
            fence,
            decision: {
              reason: "Index one character.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "character-plain",
                      kind: "character",
                      label: "Plain",
                      pageRole: null,
                    },
                  ],
                  artifacts: [],
                },
              ],
            },
          });
          await bookletUsageRefresh.settled();
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
        } finally {
          client.off("commandStarted", started);
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { subjects: p.subjects } },
            );
        }
        t.diagnostic("commands: " + commands.length);
        t.diagnostic(commands.join(", "));
        // The plan's P2 exit: at most 30 (32 in the R2 profile, whose script is lost).
        assert.ok(
          commands.length <= 30,
          commands.length + " commands: " + commands.join(", "),
        );
      },
    );
    await t.test(
      "a final result is saved, reviewed and accepted without another decision (Fake)",
      async () => {
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        // The usage folds this exchange sends (#64): the Runs read, the stage events
        // and the usage reports, each keyed by collection.
        const folds: string[] = [];
        // The chain's own writes and reads (#64): its saves write the production once,
        // at close, and a work row is read again only after a write changes it.
        const counts = {
          commands: 0,
          productionWrites: 0,
          workReads: 0,
          walletAndAccess: 0,
        };
        // Reads that cannot change inside the exchange happen once per transaction (#64).
        const reads: Record<string, number> = {};
        const counted = (event: CommandStartedEvent) => {
          // The usage refresh runs after the reply, off the call (D21).
          if (event.command.comment === bookletUsageRefresh.comment) return;
          counts.commands++;
          // No turn reads or writes the account or the credits (#64 R2 3a, R3 3b, D23).
          if (walletAndAccess.includes(event.command[event.commandName]))
            counts.walletAndAccess++;
          if (
            (event.commandName === "find" &&
              event.command.find === "aiJobs" &&
              "run.target.version" in (event.command.filter ?? {}) &&
              "run.logicalId" in (event.command.projection ?? {})) ||
            (event.commandName === "aggregate" &&
              ["aiUsage", "runEvents", "bookletWork"].includes(
                event.command.aggregate,
              ))
          )
            folds.push(
              event.commandName +
                " " +
                (event.command.find ?? event.command.aggregate),
            );
          if (
            event.commandName === "update" &&
            event.command.update === "bookletProductions"
          )
            counts.productionWrites++;
          // The last save goes with the records that wait, in one command (#271).
          if (event.commandName === "bulkWrite") {
            const listOf = (value: any) => value.documents ?? value;
            const at = listOf(event.command.nsInfo).findIndex((entry: any) =>
              entry.ns.endsWith(".bookletProductions"),
            );
            counts.productionWrites += listOf(event.command.ops).filter(
              (op: any) => op.update === at,
            ).length;
          }
          if (
            event.commandName === "find" &&
            event.command.find === "bookletWork"
          )
            counts.workReads++;
          if (event.commandName === "find") {
            const filter = event.command.filter ?? {};
            // The Manager Run check's job read; other checks read the job differently.
            const name =
              event.command.find === "aiJobs"
                ? "consumption.workflowId" in filter
                  ? "aiJobs (Manager check)"
                  : "aiJobs (other)"
                : String(event.command.find);
            reads[name] = (reads[name] ?? 0) + 1;
          }
        };
        // The usage read after the reply (D21) runs off the call; counted on its own.
        const refreshed: string[] = [];
        const refreshing = (event: CommandStartedEvent) => {
          if (event.command.comment === bookletUsageRefresh.comment)
            refreshed.push(
              event.commandName +
                " " +
                (event.command.find ??
                  event.command.aggregate ??
                  event.command.update),
            );
        };
        try {
          const fence = (await production()).fenceCounter;
          await bookletUsageRefresh.settled();
          assert.ok((await production()).usage, "usage counters");
          client.on("commandStarted", refreshing);
          client.on("commandStarted", counted);
          const reply = await exchange({
            fence,
            decision: {
              reason: "Write the story.",
              actions: [
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: "invocation-story",
                  callId: "call-story",
                  service: "manuscript",
                  operation: "write",
                  intent: "create",
                  items: [
                    {
                      itemId: "item-1",
                      targetId: "book-subject",
                      input: { instruction: "Write the story." },
                    },
                  ],
                  sources: [],
                  references: [],
                  constraints: {},
                  registration: { targets: ["story"] },
                },
              ],
            },
          });
          client.off("commandStarted", counted);
          await bookletUsageRefresh.settled();
          client.off("commandStarted", refreshing);
          t.diagnostic(
            JSON.stringify(
              reply.outcomes.map((o: any) => o.action + ":" + o.status),
            ),
          );
          t.diagnostic(JSON.stringify(counts));
          t.diagnostic(
            "refresh: " + refreshed.length + " " + refreshed.join(", "),
          );
          t.diagnostic("reads: " + JSON.stringify(reads));
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
          assert.equal(reply.next, "decide");
          // One read inside the transaction; the scope check and the dispatch share the
          // workflow read. The policy is read by the context ahead of the transaction
          // and after it; inside, it comes with the opening read (#271). Revisions and assessments never change once
          // inserted, so each is read by id once, and one just inserted not at all: the
          // rest are the context reads before and after, the save's prior-ordinal and
          // retry reads, and the acceptance's search for a passing review. The context
          // before the checks leaves the review list out: only the reply's reads it (#271).
          for (const [name, most] of Object.entries({
            consumptionOrders: 1,
            consumptionWorkflows: 1,
            bookletRevisions: 6,
            bookletAssessments: 1,
            "aiJobs (Manager check)": 1,
            bookletWorkflowPolicies: 2,
            bookletCallOrigins: 1,
          }))
            assert.ok(
              (reads[name] ?? 0) <= most,
              name + ": " + JSON.stringify(reads),
            );
          assert.deepEqual(
            reply.outcomes.map((o: any) => o.action),
            [
              "service",
              "chain:save_revision",
              "chain:quality-reviewer",
              "chain:record_assessment",
              "chain:record_acceptance",
            ],
          );
          // The exchange checks the production's usage counters (D21, #64 R3): no
          // cost or bounds aggregate runs in the call. The work rows are read for the
          // context's exact work counts, at the start and after the chain; the review's
          // earlier attempts are one find since K9, counted per version.
          const tally = (name: string) =>
            folds.filter((fold) => fold === name).length;
          assert.deepEqual(
            {
              runs: tally("find aiJobs"),
              usage: tally("aggregate aiUsage"),
              events: tally("aggregate runEvents"),
              work: tally("aggregate bookletWork"),
            },
            { runs: 0, usage: 0, events: 0, work: 2 },
            folds.join(", "),
          );
          const story = (await production()).subjects[0].artifacts[0];
          assert.ok(story.currentRevisionId);
          assert.equal(story.acceptedRevisionId, story.currentRevisionId);
          const context = JSON.parse(reply.context);
          assert.equal(context.checkpoint.lastAction, "record_acceptance");
          // Step timers (#64 R2): where the exchange's time went.
          const phases = logged
            .filter((e) => e.event === "mcp-tool")
            .at(-1)?.phases;
          for (const name of [
            "transaction",
            "begin",
            "dispatch",
            "save",
            "assess",
            "accept",
            "refresh",
            "close",
            "finish",
          ])
            assert.equal(typeof phases?.[name], "number", name);
          assert.ok(phases!.transactions >= 1);
          assert.equal(phases!.chainSteps, 1);
          // The call's database work is metered: every exchange sends commands.
          assert.ok(phases!.dbCommands > 10, String(phases!.dbCommands));
          assert.ok(phases!.dbMs > 0 && phases!.dbKiB > 0);
          // All commands for this exchange: 76 measured at #64 F11, 72 before R2 3a, 48
          // after 3a, D23 and D21. Raising it needs a stated reason.
          assert.ok(counts.commands <= 48, "commands: " + counts.commands);
          assert.equal(counts.productionWrites, 1, "production writes");
          assert.equal(counts.walletAndAccess, 0, "wallet and access commands");
          // 10 since K9: the review's earlier attempts, an aggregate count before, are one
          // find now (counted per version); the exchange's commands are unchanged.
          assert.ok(counts.workReads <= 10, "work reads: " + counts.workReads);
          // The usage read after the reply: 7 measured. Raising it needs a stated reason.
          assert.ok(refreshed.length <= 7, "refresh: " + refreshed.join(", "));
        } finally {
          client.off("commandStarted", refreshing);
          client.off("commandStarted", counted);
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
        }
      },
    );
    await t.test(
      "the production's usage counters match the records, are filled when missing and corrected after an exchange (D21)",
      async () => {
        const exact = async () =>
          bookletUsageTotalsV2(
            db,
            productionV2Schema.parse(await production()),
          );
        const counters = async () => {
          const { readAt, ...rest } = (await production()).usage;
          assert.ok(readAt instanceof Date);
          return rest;
        };
        const index = (id: string) => ({
          reason: "Index.",
          actions: [
            {
              action: "index",
              subjects: [{ id, kind: "character", label: id, pageRole: null }],
              artifacts: [],
            },
          ],
        });
        try {
          // After the story's dispatches, the counters equal the exact totals.
          await bookletUsageRefresh.settled();
          assert.deepEqual(await counters(), await exact());
          assert.ok((await counters()).textCalls > 0);
          // A counter that drifted is corrected by the read after the next exchange.
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $inc: { "usage.textCalls": 5, "usage.steps": 3 } },
            );
          await exchange({ fence: await fenceNow(), decision: index("drift") });
          await bookletUsageRefresh.settled();
          assert.deepEqual(await counters(), await exact());
          // A refresh that lost the version race to a later exchange still stores the
          // totals no dispatch changes, over an older read only; the call counts a
          // dispatch keeps are left as they are.
          {
            const row = await production();
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: "production" as never },
                { $inc: { "usage.textCalls": 2, "usage.steps": 3 } },
              );
            const stale = { ...row, version: row.version - 1 };
            const totals = await exact();
            assert.equal(
              await storeUsageTotalsV2(db, stale, totals, new Date()),
              "records",
            );
            const stored = await counters();
            assert.equal(stored.steps, totals.steps);
            assert.equal(stored.textCalls, totals.textCalls + 2);
            assert.equal(
              await storeUsageTotalsV2(db, stale, totals, new Date(0)),
              "none",
            );
            // Two refreshes can read one version; the older one does not win.
            assert.equal(
              await storeUsageTotalsV2(db, row, totals, new Date(0)),
              "none",
            );
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: "production" as never },
                { $inc: { "usage.textCalls": -2 } },
              );
          }
          // A running production made before the counters has none: its first
          // exchange aggregates as before and the read after it fills them.
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $unset: { usage: "" } },
            );
          const folds: string[] = [];
          const aggregated = (event: CommandStartedEvent) => {
            if (
              event.commandName === "aggregate" &&
              event.command.comment !== bookletUsageRefresh.comment
            )
              folds.push(event.command.aggregate);
          };
          client.on("commandStarted", aggregated);
          try {
            await exchange({
              fence: await fenceNow(),
              decision: index("lazy"),
            });
          } finally {
            client.off("commandStarted", aggregated);
          }
          assert.ok(folds.includes("aiUsage"), folds.join(", "));
          await bookletUsageRefresh.settled();
          assert.deepEqual(await counters(), await exact());
          // The dispatch check reads the counters: a full text count refuses the call
          // although the records hold fewer.
          const limit = (await production()).creativeConfigSnapshot.execution
            .maxTextCalls as number;
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: { "usage.textCalls": limit },
              $push: {
                "subjects.0.artifacts": {
                  id: "capped-story",
                  kind: "manuscript",
                  currentRevisionId: null,
                  acceptedRevisionId: null,
                },
              } as never,
            },
          );
          assert.ok((await exact()).textCalls < limit);
          const capped = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Write again.",
              actions: [
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: "invocation-capped",
                  callId: "call-capped",
                  service: "manuscript",
                  operation: "write",
                  intent: "create",
                  items: [
                    {
                      itemId: "item-1",
                      targetId: "book-subject",
                      input: { instruction: "Write the story." },
                    },
                  ],
                  sources: [],
                  references: [],
                  constraints: {},
                  registration: { targets: ["capped-story"] },
                },
              ],
            },
          });
          assert.equal(capped.refusal?.action, "service", brief(capped));
          assert.match(capped.refusal!.reason, /ceiling is reached/);
          assert.equal(
            await db
              .collection("bookletWork")
              .countDocuments({ callId: "call-capped", status: "dispatching" }),
            0,
          );
          await bookletUsageRefresh.settled();
          assert.deepEqual(await counters(), await exact());
        } finally {
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $pull: {
                subjects: { id: { $in: ["drift", "lazy"] } },
              } as never,
            },
          );
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $pull: {
                "subjects.0.artifacts": { id: "capped-story" },
              } as never,
            },
          );
        }
      },
    );
    await t.test(
      "the database meter counts each call's own commands, concurrently (#64 R2)",
      async () => {
        const collection = database().collection("bookletSettings");
        const meters = [
          { commands: 0, ms: 0, bytes: 0 },
          { commands: 0, ms: 0, bytes: 0 },
        ];
        await Promise.all(
          meters.map((meter, position) =>
            dbMeter.run(meter, async () => {
              for (let i = 0; i < 3 + position * 4; i++)
                await collection.findOne({ _id: "ai-modes" as never });
            }),
          ),
        );
        assert.deepEqual(
          meters.map((meter) => meter.commands),
          [3, 7],
        );
        assert.ok(meters.every((meter) => meter.ms >= 0 && meter.bytes > 0));
        assert.equal(dbMeter.getStore(), undefined);
      },
    );
    await t.test(
      "past its time budget, the chain saves the result and leaves the review to the Manager (Fake)",
      async () => {
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        const budget = exchangeBudget.ms;
        exchangeBudget.ms = 0;
        try {
          const fence = (await production()).fenceCounter;
          const reply = await exchange({
            fence,
            decision: {
              reason: "Write the story again.",
              actions: [
                {
                  action: "index",
                  subjects: [],
                  artifacts: [
                    {
                      artifactId: "budget-story",
                      subjectId: "book-subject",
                      kind: "outline",
                    },
                  ],
                },
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: "invocation-story-budget",
                  callId: "call-story-budget",
                  service: "story-planner",
                  operation: "outline",
                  intent: "create",
                  items: [
                    {
                      itemId: "item-1",
                      targetId: "book-subject",
                      input: { instruction: "Write the story again." },
                    },
                  ],
                  sources: [],
                  references: [],
                  constraints: {},
                  registration: { targets: ["budget-story"] },
                },
              ],
            },
          });
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
          assert.equal(reply.next, "decide");
          assert.deepEqual(
            reply.outcomes.map((o: any) => o.action + ":" + o.status),
            [
              "index:ok",
              "service:ok",
              "chain:save_revision:ok",
              "chain:quality-reviewer:skipped",
            ],
          );
          assert.deepEqual(reply.outcomes[3].result, {
            reason: "exchange time budget",
            targetIds: ["budget-story"],
          });
          const story = (await production()).subjects
            .flatMap((subject: any) => subject.artifacts)
            .find((artifact: any) => artifact.id === "budget-story");
          assert.ok(story.currentRevisionId);
          assert.notEqual(story.acceptedRevisionId, story.currentRevisionId);
          assert.equal(
            await db.collection("bookletWork").countDocuments({
              service: "quality-reviewer",
              "reviewScope.targetIds": "budget-story",
              "sources.revisionId": story.currentRevisionId,
            }),
            0,
          );
        } finally {
          exchangeBudget.ms = budget;
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
        }
      },
    );
    await t.test(
      "a review skipped for time names every version its queue would have covered (Fake)",
      async () => {
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        const budget = exchangeBudget.ms;
        exchangeBudget.ms = 0;
        try {
          const reply = await exchange({
            fence: (await production()).fenceCounter,
            decision: {
              reason: "Cast the hero.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "budget-hero",
                      kind: "character",
                      label: "Hero",
                      pageRole: null,
                    },
                  ],
                  artifacts: [
                    {
                      artifactId: "budget-roster",
                      subjectId: "book-subject",
                      kind: "roster",
                    },
                    {
                      artifactId: "budget-hero-text",
                      subjectId: "budget-hero",
                      kind: "description",
                    },
                  ],
                },
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: "invocation-cast-budget",
                  callId: "call-cast-budget",
                  service: "story-planner",
                  operation: "cast",
                  intent: "create",
                  items: [
                    {
                      itemId: "item-1",
                      targetIds: ["budget-hero"],
                      input: { instruction: "Cast the hero." },
                    },
                  ],
                  sources: [],
                  references: [],
                  constraints: { maxCharacters: 4 },
                  registration: {
                    targets: ["budget-roster", "budget-hero-text"],
                  },
                },
              ],
            },
          });
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
          assert.equal(reply.next, "decide");
          const statuses = reply.outcomes.map(
            (o: any) => o.action + ":" + o.status,
          );
          assert.deepEqual(statuses.slice(-1), [
            "chain:quality-reviewer:skipped",
          ]);
          assert.equal(
            statuses.filter((o: string) => o === "chain:save_revision:ok")
              .length,
            2,
          );
          assert.deepEqual([...reply.outcomes.at(-1).result.targetIds].sort(), [
            "budget-hero-text",
            "budget-roster",
          ]);
        } finally {
          exchangeBudget.ms = budget;
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
        }
      },
    );
    await t.test(
      "a real child result is saved, reviewed by a dispatched reviewer and accepted",
      async () => {
        // A fresh story: the Fake test above already wrote one for the same target.
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production" });
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { subjects: p.subjects } },
          );
        const sent = await exchange({
          fence: (await production()).fenceCounter,
          decision: {
            reason: "Write the story.",
            actions: [
              {
                action: "service",
                final: true,
                contractVersion: 2,
                invocationId: "invocation-real",
                callId: "call-real",
                service: "manuscript",
                operation: "write",
                intent: "create",
                items: [
                  {
                    itemId: "item-1",
                    targetId: "book-subject",
                    input: { instruction: "Write the story." },
                  },
                ],
                sources: [],
                references: [],
                constraints: {},
                registration: { targets: ["story"] },
              },
            ],
          },
        });
        assert.equal(
          sent.next,
          "child:manuscript",
          JSON.stringify({ ...sent, context: undefined }),
        );
        assert.equal(JSON.parse(sent.request).callId, "call-real");
        await observe(
          "child-manuscript",
          "manuscript-execution",
          pack("manuscript", sent.request, {
            items: [
              {
                itemId: "item-1",
                status: "succeeded",
                proposals: [
                  {
                    subjectId: "book-subject",
                    kind: "manuscript",
                    content: {
                      units: [
                        {
                          id: "u",
                          texts: [
                            { id: "t", kind: "narration", text: "Real story" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          }),
        );
        // A result already recorded: the production read before the transaction is reused for
        // its facts; the transaction reads it again with its other known rows, in one
        // aggregate (issue 271).
        const reads: string[] = [];
        const counted = (event: CommandStartedEvent) => {
          if (
            event.commandName === "find" &&
            event.command.find === "bookletProductions" &&
            event.command.comment !== bookletUsageRefresh.comment
          )
            reads.push(event.requestId.toString());
        };
        await bookletUsageRefresh.settled();
        client.on("commandStarted", counted);
        const reviewing = await exchange({
          fence: sent.fence,
          childResult: { callId: "call-real" },
        });
        client.off("commandStarted", counted);
        assert.equal(reads.length, 1, "production reads");
        t.diagnostic(
          JSON.stringify(
            reviewing.outcomes.map((o: any) => o.action + ":" + o.status),
          ),
        );
        assert.equal(
          reviewing.next,
          "child:quality-reviewer",
          JSON.stringify({ ...reviewing, context: undefined }),
        );
        const review = JSON.parse(reviewing.request);
        const story = (await production()).subjects[0].artifacts[0];
        assert.ok(story.currentRevisionId);
        assert.equal(story.acceptedRevisionId, null);
        await observe(
          "child-quality-reviewer",
          "review-execution",
          pack("quality-reviewer", reviewing.request, {
            items: [
              {
                itemId: review.items[0].itemId,
                status: "succeeded",
                proposals: [
                  {
                    kind: "assessment",
                    subjectId: "story",
                    content: {
                      coverage: {
                        targetIds: ["story"],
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
          }),
        );
        const accepted = await exchange({
          fence: reviewing.fence,
          childResult: { callId: review.callId },
        });
        t.diagnostic(JSON.stringify(accepted.outcomes));
        assert.equal(
          accepted.next,
          "decide",
          JSON.stringify({ ...accepted, context: undefined }),
        );
        const after = (await production()).subjects[0].artifacts[0];
        assert.equal(after.acceptedRevisionId, story.currentRevisionId);
        // Both results came from the worker's observation: no provider readback.
        assert.deepEqual(readbacks, []);
      },
    );
    // K9: the texts or specifications one result saves are reviewed in one call, one item each.
    const castIndex = (prefix: string, heroes: number) => ({
      action: "index",
      subjects: Array.from({ length: heroes }, (_, n) => ({
        id: prefix + "-hero-" + n,
        kind: "character",
        label: "Hero " + n,
        pageRole: null,
      })),
      artifacts: [
        {
          artifactId: prefix + "-roster",
          subjectId: "book-subject",
          kind: "roster",
        },
        ...Array.from({ length: heroes }, (_, n) => ({
          artifactId: prefix + "-hero-text-" + n,
          subjectId: prefix + "-hero-" + n,
          kind: "description",
        })),
      ],
    });
    const cast = (prefix: string, heroes: number, callId: string) => ({
      action: "service",
      final: true,
      contractVersion: 2,
      invocationId: "invocation-" + callId,
      callId,
      service: "story-planner",
      operation: "cast",
      intent: "create",
      items: [
        {
          itemId: "item-1",
          targetIds: Array.from(
            { length: heroes },
            (_, n) => prefix + "-hero-" + n,
          ),
          input: { instruction: "Cast the heroes." },
        },
      ],
      sources: [],
      references: [],
      constraints: { maxCharacters: 8 },
      registration: {
        targets: [
          ...Array.from(
            { length: heroes },
            (_, n) => prefix + "-hero-text-" + n,
          ),
          prefix + "-roster",
        ],
      },
    });
    // The K9 tests' calls count against the production's call ceiling, which later tests
    // spend: their work is removed and the usage counters are read again.
    const forgetK9Work = async () => {
      await db.collection("bookletWork").deleteMany({
        productionId: "production",
        $or: [
          {
            callId: {
              $in: ["call-batch", "call-mid", "call-mid-2", "call-mid-big"],
            },
          },
          { targetIds: { $regex: "^(batch|mid)-" } },
        ],
      });
      await db
        .collection("bookletProductions")
        .updateOne(
          { _id: "production" as never },
          { $set: { subjects: p.subjects }, $unset: { usage: "" } },
        );
    };
    const artifactNamed = async (artifactId: string) =>
      (await production()).subjects
        .flatMap((subject: any) => subject.artifacts)
        .find((artifact: any) => artifact.id === artifactId);
    await t.test(
      "the texts one result saves are reviewed in one call, one item each, and each passing version is accepted (Fake, K9)",
      async () => {
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        let commands = 0;
        const names: string[] = [];
        const counted = (event: CommandStartedEvent) => {
          if (event.command.comment === bookletUsageRefresh.comment) return;
          commands++;
          names.push(
            event.commandName + " " + String(event.command[event.commandName]),
          );
        };
        try {
          await exchange({
            fence: await fenceNow(),
            decision: { reason: "Index.", actions: [castIndex("batch", 1)] },
          });
          await bookletUsageRefresh.settled();
          client.on("commandStarted", counted);
          const reply = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Cast the heroes.",
              actions: [cast("batch", 1, "call-batch")],
            },
          });
          client.off("commandStarted", counted);
          t.diagnostic("commands: " + commands + ": " + names.join(", "));
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
          assert.deepEqual(
            reply.outcomes.map((o: any) => o.action + ":" + o.status),
            [
              "service:ok",
              "chain:save_revision:ok",
              "chain:save_revision:ok",
              "chain:quality-reviewer:ok",
              "chain:record_assessment:ok",
              "chain:record_assessment:ok",
              "chain:record_acceptance:ok",
              "chain:record_acceptance:ok",
            ],
          );
          const reviews = await db
            .collection("bookletWork")
            .find({
              service: "quality-reviewer",
              targetIds: "batch-roster",
            })
            .toArray();
          assert.equal(reviews.length, 1);
          const items = (reviews[0].requestPayload as any).items;
          assert.deepEqual(
            items.map((item: any) => item.input.targetIds),
            [["batch-hero-text-0"], ["batch-roster"]],
          );
          for (const id of ["batch-roster", "batch-hero-text-0"]) {
            const artifact = await artifactNamed(id);
            assert.ok(artifact.currentRevisionId, id);
            assert.equal(
              artifact.acceptedRevisionId,
              artifact.currentRevisionId,
            );
            // Each item's target hash is its own version's.
            const revision = await db
              .collection("bookletRevisions")
              .findOne({ _id: artifact.currentRevisionId });
            assert.ok(
              items.some(
                (item: any) =>
                  item.input.targetIds[0] === id &&
                  item.input.targetHash === revision!.contentHash,
              ),
              id,
            );
          }
          // Two reviews in one call (K9), measured 56: the single-review chain's 48 above,
          // plus what a second version costs however it is reviewed (its save's two reads
          // and insert, its assessment's insert, its acceptance's work read and insert).
          // The batch adds none: its other version was just saved, so the exchange's memo
          // holds it, and its sources are none. Two review calls would instead add a second
          // registration, dispatch and count, about 8 commands. 57 since 2026-12-21: the
          // text's dispatch reads the book's current sources once, to refuse other work
          // while work made from older work remains (run ae1686d7).
          assert.ok(commands <= 57, "commands: " + commands);
        } finally {
          client.off("commandStarted", counted);
          await forgetK9Work();
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
        }
      },
    );
    await t.test(
      "a batch of four reviews, one failed: the others are accepted, the queue waits and a repeat counts the batch (K9)",
      async () => {
        const heroes = 4;
        // A fresh index: the subjects' capacity holds the four heroes.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { subjects: p.subjects } },
          );
        try {
          const sent = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Cast the heroes.",
              actions: [
                castIndex("mid", heroes),
                cast("mid", heroes, "call-mid"),
              ],
            },
          });
          assert.equal(sent.next, "child:story-planner", brief(sent));
          const castResult = (request: string) =>
            pack("story-planner", request, {
              items: [
                {
                  itemId: "item-1",
                  status: "succeeded",
                  proposals: [
                    ...Array.from({ length: heroes }, (_, n) => ({
                      subjectId: "mid-hero-" + n,
                      kind: "description",
                      content: {
                        kind: "description",
                        subjectKind: "character",
                        name: "Hero " + n,
                        description: "A brave hero, number " + n + ".",
                        establishedFacts: [],
                        continuityConstraints: [],
                      },
                    })),
                    {
                      subjectId: "book-subject",
                      kind: "roster",
                      content: {
                        kind: "roster",
                        subjectIds: Array.from(
                          { length: heroes },
                          (_, n) => "mid-hero-" + n,
                        ),
                      },
                    },
                  ],
                },
              ],
            });
          await observe(
            "child-story-planner",
            "mid-cast",
            castResult(sent.request),
          );
          const reviewing = await exchange({
            fence: sent.fence,
            childResult: { callId: "call-mid" },
          });
          assert.equal(
            reviewing.next,
            "child:quality-reviewer",
            brief(reviewing),
          );
          const review = JSON.parse(reviewing.request);
          // Four of the five versions; the fifth waits in the queue.
          assert.equal(review.items.length, 4);
          assert.equal(review.operation, "text");
          assert.equal(
            new Set(review.items.map((item: any) => item.input.targetHash))
              .size,
            4,
          );
          // Each version is a source, first, then what they cite, each once.
          assert.deepEqual(
            review.sources.slice(0, 4).map((source: any) => source.contentHash),
            review.items.map((item: any) => item.input.targetHash),
          );
          // A description that did not stand first in the batch.
          const failing = review.items.find(
            (item: any, n: number) =>
              n > 0 &&
              String(item.input.targetIds[0]).startsWith("mid-hero-text-"),
          );
          const assessment = (item: any, pass: boolean) => ({
            itemId: item.itemId,
            status: "succeeded",
            proposals: [
              {
                kind: "assessment",
                subjectId: item.input.targetIds[0],
                content: {
                  coverage: {},
                  disposition: pass ? "pass" : "repair",
                  limitations: [],
                  findings: pass
                    ? []
                    : [
                        {
                          id: "finding-1",
                          classification: "confirmed",
                          criterion: "names",
                          targetId: item.input.targetIds[0],
                          expected: "A name the roster uses",
                          observed: "Another name",
                          correction: "Use the roster's name.",
                        },
                      ],
                },
              },
            ],
          });
          await observe(
            "child-quality-reviewer",
            "mid-review",
            pack("quality-reviewer", reviewing.request, {
              items: review.items.map((item: any) =>
                assessment(item, item !== failing),
              ),
            }),
          );
          const back = await exchange({
            fence: reviewing.fence,
            childResult: { callId: review.callId },
          });
          assert.equal(back.next, "decide", brief(back));
          const tally = (name: string) =>
            back.outcomes.filter((o: any) => o.action === name).length;
          assert.equal(tally("chain:record_assessment"), 4);
          assert.equal(tally("chain:record_acceptance"), 3);
          // The queue stops at a failure: no second review is sent.
          assert.equal(tally("chain:quality-reviewer"), 0);
          for (const item of review.items) {
            const artifact = await artifactNamed(item.input.targetIds[0]);
            assert.equal(
              artifact.acceptedRevisionId === artifact.currentRevisionId,
              item !== failing,
              item.input.targetIds[0],
            );
          }
          const waiting = [
            "mid-roster",
            ...Array.from({ length: heroes }, (_, n) => "mid-hero-text-" + n),
          ].find(
            (id) =>
              !review.items.some((item: any) => item.input.targetIds[0] === id),
          )!;
          const queued = await artifactNamed(waiting);
          assert.ok(queued.currentRevisionId);
          assert.equal(queued.acceptedRevisionId, null);
          // A correction that saves the failed version's content again is a repeat of a
          // version that stood second in the batch, where the work's own review scope does
          // not name it: the count finds it by the batch's items.
          const hero = String(failing.input.targetIds[0]).slice(
            "mid-hero-text-".length,
          );
          const again = await exchange({
            fence: back.fence,
            decision: {
              reason: "Correct the hero.",
              actions: [
                {
                  ...cast("mid", heroes, "call-mid-2"),
                  intent: "revise",
                  items: [
                    {
                      itemId: "item-1",
                      targetIds: ["mid-hero-" + hero],
                      feedback: "Use the roster's name.",
                      input: { instruction: "Correct the hero." },
                    },
                  ],
                  registration: {
                    targets: [failing.input.targetIds[0]],
                    correction: { family: "llm", findingIds: ["finding-1"] },
                  },
                },
              ],
            },
          });
          assert.equal(again.next, "child:story-planner", brief(again));
          await observe(
            "child-story-planner",
            "mid-cast-2",
            pack("story-planner", again.request, {
              items: [
                {
                  itemId: "item-1",
                  status: "succeeded",
                  proposals: [
                    {
                      subjectId: "mid-hero-" + hero,
                      kind: "description",
                      content: {
                        kind: "description",
                        subjectKind: "character",
                        name: "Hero " + hero,
                        description: "A brave hero, number " + hero + ".",
                        establishedFacts: [],
                        continuityConstraints: [],
                      },
                    },
                  ],
                },
              ],
            }),
          );
          const repeat = await exchange({
            fence: again.fence,
            childResult: { callId: "call-mid-2" },
          });
          assert.equal(repeat.next, "child:quality-reviewer", brief(repeat));
          const second = JSON.parse(repeat.request);
          assert.deepEqual(
            second.items.map((item: any) => item.input.targetHash),
            [failing.input.targetHash],
          );
          assert.equal(
            second.constraints.attempt,
            2,
            JSON.stringify(second.constraints),
          );
          assert.notEqual(second.callId, review.callId);
        } finally {
          await forgetK9Work();
        }
      },
    );
    await t.test(
      "a batch over 224 KiB gives its last version back to the queue, and a reviewer reply with a stray, a repeated or a missing item is never recorded (K9)",
      async () => {
        const heroes = 4;
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { subjects: p.subjects } },
          );
        try {
          const sent = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Cast the heroes.",
              actions: [
                castIndex("mid", heroes),
                cast("mid", heroes, "call-mid-big"),
              ],
            },
          });
          assert.equal(sent.next, "child:story-planner", brief(sent));
          // Four descriptions of about 60 KiB each: four of them pass the batch's 224 KiB.
          const long = (n: number) =>
            ("Hero " + n + " is brave and kind. ").repeat(2400).trim();
          await observe(
            "child-story-planner",
            "big-cast",
            pack("story-planner", sent.request, {
              items: [
                {
                  itemId: "item-1",
                  status: "succeeded",
                  proposals: [
                    ...Array.from({ length: heroes }, (_, n) => ({
                      subjectId: "mid-hero-" + n,
                      kind: "description",
                      content: {
                        kind: "description",
                        subjectKind: "character",
                        name: "Hero " + n,
                        description: long(n),
                        establishedFacts: [],
                        continuityConstraints: [],
                      },
                    })),
                    {
                      subjectId: "book-subject",
                      kind: "roster",
                      content: {
                        kind: "roster",
                        subjectIds: Array.from(
                          { length: heroes },
                          (_, n) => "mid-hero-" + n,
                        ),
                      },
                    },
                  ],
                },
              ],
            }),
          );
          const reviewing = await exchange({
            fence: sent.fence,
            childResult: { callId: "call-mid-big" },
          });
          assert.equal(
            reviewing.next,
            "child:quality-reviewer",
            brief(reviewing),
          );
          const review = JSON.parse(reviewing.request);
          const descriptions = review.items.filter((item: any) =>
            String(item.input.targetIds[0]).startsWith("mid-hero-text-"),
          );
          assert.ok(
            review.items.length >= 2 && review.items.length < 4,
            String(review.items.length),
          );
          assert.ok(descriptions.length < heroes);
          assert.ok(Buffer.byteLength(reviewing.request) <= 256 * 1024);
          // The worker's record of the reply: each malformed one is left unrecorded.
          const good = pack("quality-reviewer", reviewing.request, {
            items: review.items.map((item: any) => ({
              itemId: item.itemId,
              status: "succeeded",
              limitations: [],
              proposals: [
                {
                  kind: "assessment",
                  subjectId: item.input.targetIds[0],
                  content: {
                    coverage: {},
                    disposition: "pass",
                    limitations: [],
                    findings: [],
                  },
                },
              ],
            })),
          }) as any;
          const [first, ...others] = good.items;
          const malformed = [
            [...good.items, { ...first, itemId: "review-stray" }],
            [first, first, ...others.slice(1)],
            others,
          ];
          for (const [n, items] of malformed.entries()) {
            await observe("child-quality-reviewer", "bad-review-" + n, {
              ...good,
              items,
            });
            const row = (await db
              .collection("bookletWork")
              .findOne({ callId: review.callId }))!;
            assert.equal(row.resultPayload, undefined, "malformed " + n);
          }
          await observe("child-quality-reviewer", "good-review", good);
          const recorded = (await db
            .collection("bookletWork")
            .findOne({ callId: review.callId }))!;
          assert.equal(
            (recorded.resultPayload as any).items.length,
            review.items.length,
          );
        } finally {
          await forgetK9Work();
        }
      },
    );
    await t.test(
      "a correction registered in the exchange is dispatched within its allowance",
      async () => {
        // #64, P7 real journey 2: the first correction of a manuscript paused with
        // "its correction allowance is exhausted": the exchange checked it against
        // correction facts read before the correction was registered.
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { subjects: p.subjects } },
          );
        const sent = await exchange({
          fence: await fenceNow(),
          decision: { reason: "Write.", actions: [write("call-fix-0", true)] },
        });
        assert.equal(sent.next, "child:manuscript", brief(sent));
        await observe(
          "child-manuscript",
          "manuscript-correct",
          story(sent.request, "Owl said hello"),
        );
        const reviewing = await exchange({
          fence: sent.fence,
          childResult: { callId: "call-fix-0" },
        });
        assert.equal(
          reviewing.next,
          "child:quality-reviewer",
          brief(reviewing),
        );
        const review = JSON.parse(reviewing.request);
        await observe(
          "child-quality-reviewer",
          "review-correct",
          pack("quality-reviewer", reviewing.request, {
            items: [
              {
                itemId: review.items[0].itemId,
                status: "succeeded",
                proposals: [
                  {
                    kind: "assessment",
                    subjectId: "story",
                    content: {
                      coverage: {
                        targetIds: ["story"],
                        referencePositions: [],
                      },
                      disposition: "repair",
                      limitations: [],
                      findings: [
                        {
                          id: "finding-1",
                          classification: "confirmed",
                          criterion: "punctuation",
                          targetId: "story",
                          expected: "Dialogue ends with punctuation",
                          observed: "Owl said hello",
                          correction: "End the dialogue with a full stop.",
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          }),
        );
        const back = await exchange({
          fence: reviewing.fence,
          childResult: { callId: review.callId },
        });
        assert.equal(back.next, "decide", brief(back));
        const fixing = await exchange({
          fence: back.fence,
          decision: {
            reason: "Correct the confirmed finding.",
            actions: [
              {
                ...write("call-fix-1", false),
                intent: "revise",
                items: [
                  {
                    itemId: "item-1",
                    targetId: "book-subject",
                    feedback: "End the dialogue with a full stop.",
                    input: { instruction: "Correct the finding." },
                  },
                ],
                // The corrected revision is the baseline the finding is bound to.
                sources: ["story"],
                registration: {
                  targets: ["story"],
                  correction: { family: "llm", findingIds: ["finding-1"] },
                },
              },
            ],
          },
        });
        assert.equal(fixing.next, "child:manuscript", brief(fixing));
        assert.equal(JSON.parse(fixing.request).callId, "call-fix-1");
      },
    );
    await t.test(
      "a subject-scoped confirmed finding auto-cites its reviewed baseline (#251)",
      async () => {
        // #271/#251: fillStore.reviewed matched only artifact ids in coverage.targetIds,
        // so findings whose coverage named the parent subject id (e.g. whole_book) could
        // not auto-cite the reviewed baseline revision.
        const current = await production();
        const story = current.subjects[0].artifacts[0];
        const baseline = await db
          .collection("bookletRevisions")
          .findOne({ _id: story.currentRevisionId as never });
        assert.ok(baseline);
        const newerId = "story-newer-unreviewed";
        const newerContent = {
          ...(baseline.content as Record<string, unknown>),
          note: "newer",
        };
        await db.collection("bookletRevisions").insertOne({
          ...baseline,
          _id: newerId as never,
          ordinal: (baseline.ordinal as number) + 1,
          content: newerContent,
          contentHash: fingerprint(newerContent),
          createdAt: new Date(Date.now() + 1000),
        });
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { "subjects.0.artifacts.0.currentRevisionId": newerId } },
          );
        await db.collection("bookletAssessments").insertOne({
          _id: "assessment-subject-scope" as never,
          ownerId: "owner",
          productionId: "production",
          callId: "review-subject-scope",
          createdAt: new Date(),
          assessment: {
            mode: "text",
            targetHash: baseline.contentHash,
            disposition: "repair",
            limitations: [],
            coverage: {
              targetIds: [current.subjects[0].id],
              referencePositions: [],
            },
            sources: [
              {
                artifactId: story.id,
                revisionId: baseline._id,
                contentHash: baseline.contentHash,
              },
            ],
            findings: [
              {
                id: "finding-subject-scope",
                classification: "confirmed",
                criterion: "punctuation",
                targetId: current.subjects[0].id,
                expected: "Dialogue ends with punctuation",
                observed: "Owl said hello",
                correction: "End the dialogue with a full stop.",
              },
            ],
          },
        });
        const priorFix = await db
          .collection("bookletWork")
          .findOne({ callId: "call-fix-1" });
        if (priorFix)
          await db
            .collection("bookletWork")
            .updateOne(
              { callId: "call-fix-1" },
              { $set: { status: "succeeded" } },
            );
        try {
          const sent = await exchange({
            fence: current.fenceCounter,
            decision: {
              reason: "Correct the subject-scoped confirmed finding.",
              actions: [
                {
                  ...write("call-subject-fix", false),
                  intent: "revise",
                  items: [
                    {
                      itemId: "item-1",
                      targetId: current.subjects[0].id,
                      feedback: "End the dialogue with a full stop.",
                      input: { instruction: "Correct the finding." },
                    },
                  ],
                  registration: {
                    targets: [story.id],
                    correction: {
                      family: "llm",
                      findingIds: ["finding-subject-scope"],
                    },
                  },
                },
              ],
            },
          });
          assert.equal(sent.next, "child:manuscript", brief(sent));
          const req = JSON.parse(sent.request);
          assert.equal(req.callId, "call-subject-fix");
          assert.equal(req.sources[0].revisionId, baseline._id);
        } finally {
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                "subjects.0.artifacts.0.currentRevisionId": baseline._id,
              },
            },
          );
          await db
            .collection("bookletAssessments")
            .deleteOne({ _id: "assessment-subject-scope" as never });
          await db
            .collection("bookletRevisions")
            .deleteOne({ _id: newerId as never });
          await db
            .collection("bookletWork")
            .deleteOne({ callId: "call-subject-fix" });
          if (priorFix)
            await db
              .collection("bookletWork")
              .updateOne(
                { callId: "call-fix-1" },
                { $set: { status: priorFix.status } },
              );
        }
      },
    );
    await t.test(
      "a final result that only asked for input saves nothing and goes to the Manager",
      async () => {
        // #64, P7 real journey 1: the chain's save of a needs_input result was refused,
        // and the Manager read that refusal as its own mistake.
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        const before = (await production()).subjects[0].artifacts[0];
        const sent = await exchange({
          fence: await fenceNow(),
          decision: { reason: "Write.", actions: [write("call-ask", true)] },
        });
        assert.equal(sent.next, "child:manuscript", brief(sent));
        await observe(
          "child-manuscript",
          "manuscript-execution",
          pack("manuscript", sent.request, {
            items: [
              {
                itemId: "item-1",
                status: "needs_input",
                proposals: [],
                limitations: ["The child's age is not known."],
              },
            ],
          }),
        );
        const back = await exchange({
          fence: sent.fence,
          childResult: { callId: "call-ask" },
        });
        assert.equal(back.next, "decide", brief(back));
        assert.deepEqual(
          back.outcomes.map((o: any) => o.action + ":" + o.status),
          ["childResult:ok"],
        );
        assert.equal(back.refusal ?? null, null, brief(back));
        const after = (await production()).subjects[0].artifacts[0];
        assert.equal(after.currentRevisionId, before.currentRevisionId);
        const asked = {
          proposals: 0,
          limitations: ["The child's age is not known."],
        };
        const rowOf = (reply: any) =>
          JSON.parse(reply.context).work.find(
            (w: any) => w.callId === "call-ask",
          );
        assert.deepEqual(rowOf(back).needs_input, asked);
        // Sent again with nothing new in it, it is refused; the refusal names no result to
        // read, because there is none.
        const same = await exchange({
          fence: back.fence,
          decision: {
            reason: "Write again.",
            actions: [write("call-ask-same", true)],
          },
        });
        assert.match(
          same.refusal.reason,
          /Ask the creator for what is missing: call-ask made nothing/,
        );
        assert.doesNotMatch(same.refusal.reason, /existing result/);
        // #251, Book C: the creator is asked and answers, so the last action is no longer
        // this work and its result leaves the context. The row still says that nothing
        // was made; before, it read as a partial result and the Manager paused each time.
        const question = await exchange({
          fence: same.fence,
          decision: {
            reason: "Ask.",
            actions: [
              {
                action: "request_human",
                question: "How old is the child?",
                targets: [],
                responseContract: { mode: "raw-v1" },
                presentation: { version: 1, cards: [] },
                turn: {
                  version: 1,
                  parts: [
                    {
                      type: "question",
                      kind: "text",
                      prompt: "How old is the child?",
                      options: [],
                      freeText: true,
                    },
                  ],
                },
              },
            ],
          },
        });
        assert.equal(question.next, "ask", brief(question));
        // This context is what the Manager decides from once the answer is in.
        assert.equal(JSON.parse(question.context).latest, null);
        assert.deepEqual(rowOf(question).needs_input, asked);
        assert.ok(
          Buffer.byteLength(
            JSON.stringify(JSON.parse(question.context).work),
          ) <= 8192,
        );
        await db.collection("runDecisions").insertOne({
          _id: randomUUID() as never,
          uid: "owner",
          jobId: "run",
          nodeId: "human",
          status: "submitted",
          answerSource: { type: "user" },
          intent: {
            action: "continue",
            inputs: {
              response: JSON.stringify({
                version: 1,
                kind: "answer",
                choices: [],
                text: "Seven.",
              }),
            },
          },
          form: {
            form_content: question.form + "\n{{#$output.response#}}",
          },
          createdAt: new Date(),
        } as never);
        // The same work, sent again as new work, is accepted and reaches the specialist.
        const again = await exchange({
          fence: question.fence,
          humanResponse: {
            requestId: question.outcomes[0].result.document.id,
          },
          decision: {
            reason: "Write with the age.",
            actions: [write("call-ask-2", true)],
          },
        });
        assert.equal(again.next, "child:manuscript", brief(again));
        assert.deepEqual(JSON.parse(again.request).constraints.creatorAnswers, [
          { question: "How old is the child?", answer: "Seven." },
        ]);
        // One answer buys one new attempt: asked for input again, the same request is refused.
        await observe(
          "child-manuscript",
          "manuscript-execution-2",
          pack("manuscript", again.request, {
            items: [
              {
                itemId: "item-1",
                status: "needs_input",
                proposals: [],
                limitations: ["The child's name is not known."],
              },
            ],
          }),
        );
        const still = await exchange({
          fence: again.fence,
          childResult: { callId: "call-ask-2" },
        });
        const repeat = await exchange({
          fence: still.fence,
          decision: {
            reason: "Write again.",
            actions: [write("call-ask-3", true)],
          },
        });
        assert.match(repeat.refusal.reason, /call-ask-2 made nothing/);
      },
    );
    await t.test(
      "failed work is sent again after the creator answers something else",
      async () => {
        // Review of #369: the answers travel in the request, so the retry was a changed
        // request, and it was refused for a finding that a failed result never has.
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        const fail = async (callId: string, execution: string, fence: any) => {
          const sent = await exchange({
            fence,
            decision: { reason: "Write.", actions: [write(callId, true)] },
          });
          assert.equal(sent.next, "child:manuscript", brief(sent));
          await observe(
            "child-manuscript",
            execution,
            pack("manuscript", sent.request, {
              status: "failed",
              items: [
                {
                  itemId: "item-1",
                  status: "failed",
                  proposals: [],
                  limitations: ["The text could not be written."],
                },
              ],
            }),
          );
          return exchange({ fence: sent.fence, childResult: { callId } });
        };
        const failed = await fail(
          "call-unwritten",
          "unwritten-execution",
          await fenceNow(),
        );
        assert.equal(
          (await db
            .collection("bookletWork")
            .findOne({ productionId: "production", callId: "call-unwritten" }))!
            .status,
          "failed",
        );
        // With the same answers, a changed request is still refused.
        const changed: any = write("call-unwritten-changed", true);
        changed.items[0].input.instruction = "Write it another way.";
        const refused = await exchange({
          fence: failed.fence,
          decision: { reason: "Write.", actions: [changed] },
        });
        assert.match(brief(refused), /Add correction metadata/);
        const question = await exchange({
          fence: refused.fence,
          decision: {
            reason: "Ask.",
            actions: [
              {
                action: "request_human",
                question: "Where does the story end?",
                targets: [],
                responseContract: { mode: "raw-v1" },
                presentation: { version: 1, cards: [] },
                turn: {
                  version: 1,
                  parts: [
                    {
                      type: "question",
                      kind: "text",
                      prompt: "Where does the story end?",
                      options: [],
                      freeText: true,
                    },
                  ],
                },
              },
            ],
          },
        });
        assert.equal(question.next, "ask", brief(question));
        await db.collection("runDecisions").insertOne({
          _id: randomUUID() as never,
          uid: "owner",
          jobId: "run",
          nodeId: "human",
          status: "submitted",
          answerSource: { type: "user" },
          intent: {
            action: "continue",
            inputs: {
              response: JSON.stringify({
                version: 1,
                kind: "answer",
                choices: [],
                text: "In the forest.",
              }),
            },
          },
          form: { form_content: question.form + "\n{{#$output.response#}}" },
          createdAt: new Date(),
        } as never);
        const again = await exchange({
          fence: question.fence,
          humanResponse: {
            requestId: question.outcomes[0].result.document.id,
          },
          decision: {
            reason: "Write.",
            actions: [write("call-unwritten-2", true)],
          },
        });
        assert.equal(again.next, "child:manuscript", brief(again));
        assert.match(again.request, /In the forest\./);
      },
    );
    await t.test(
      "a result still missing is read back from the provider, then the Manager decides",
      async () => {
        const saved = { ...exchangeResultWait };
        Object.assign(exchangeResultWait, {
          ms: 900,
          pollMs: 50,
          readbackAfterMs: 100,
          secondReadbackAfterMs: 400,
        });
        try {
          await db
            .collection("bookletWork")
            .deleteMany({ productionId: "production", service: "manuscript" });
          const sent = await exchange({
            fence: await fenceNow(),
            decision: { reason: "Write.", actions: [write("call-slow", true)] },
          });
          assert.equal(sent.next, "child:manuscript", brief(sent));
          const back = await exchange({
            fence: sent.fence,
            childResult: { callId: "call-slow" },
          });
          assert.equal(back.next, "decide", brief(back));
          assert.equal(back.outcomes[0].result.resultAvailable, false);
          assert.deepEqual(readbacks, ["call-slow", "call-slow"]);
        } finally {
          Object.assign(exchangeResultWait, saved);
          readbacks.length = 0;
        }
      },
    );
    await t.test(
      "a non-final result goes back to the Manager, and a dispatch is authorized once per call id",
      async () => {
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        const request = {
          fence: await fenceNow(),
          decision: {
            reason: "Draft the story.",
            actions: [write("call-draft", false)],
          },
        };
        const sent = await exchange(request);
        assert.equal(sent.next, "child:manuscript", brief(sent));
        const dispatched = await db
          .collection("bookletWork")
          .findOne({ callId: "call-draft" });
        assert.equal(dispatched!.status, "dispatching");
        // A resend replays the stored reply; nothing is authorized again.
        assert.deepEqual(await exchange(request), sent);
        assert.deepEqual(
          await db.collection("bookletWork").findOne({ callId: "call-draft" }),
          dispatched,
        );
        await observe(
          "child-manuscript",
          "draft-execution",
          story(sent.request, "A draft"),
        );
        const before = (await production()).subjects[0].artifacts[0]
          .currentRevisionId;
        const back = await exchange({
          fence: sent.fence,
          childResult: { callId: "call-draft" },
        });
        assert.equal(back.next, "decide", brief(back));
        assert.deepEqual(
          back.outcomes.map((o: any) => o.action + ":" + o.status),
          ["childResult:ok"],
        );
        assert.equal(
          (await production()).subjects[0].artifacts[0].currentRevisionId,
          before,
        );
        assert.equal(
          JSON.parse(back.context).checkpoint.lastResult.document.id,
          "call-draft",
        );
        // The same call id under a new fence is refused, and the row stays as it was.
        const observed = await db
          .collection("bookletWork")
          .findOne({ callId: "call-draft" });
        const again = await exchange({
          fence: back.fence,
          decision: {
            reason: "Draft again.",
            actions: [write("call-draft", false)],
          },
        });
        assert.equal(again.refusal?.action, "service", brief(again));
        assert.deepEqual(
          await db.collection("bookletWork").findOne({ callId: "call-draft" }),
          observed,
        );
      },
    );
    await t.test(
      "a Run's first exchange takes up the result the Run before it left, and only once the result is recorded",
      async () => {
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        // The call ceiling counts every row: leave the rows as they were found.
        const known = (
          await db
            .collection("bookletWork")
            .find({ productionId: "production" }, { projection: { _id: 1 } })
            .toArray()
        ).map((row) => row._id);
        // No result yet: the first exchange reports no childResult outcome.
        const waiting = await exchange({
          fence: await fenceNow(),
          decision: { reason: "Write.", actions: [write("call-left", true)] },
        });
        assert.equal(waiting.next, "child:manuscript", brief(waiting));
        const early = await exchange({});
        // The first exchange of another Run is a new receipt, not a resend of this one.
        await db
          .collection("bookletRepositoryWrites")
          .deleteMany({ productionId: "production" });
        assert.ok(
          !(early.outcomes ?? []).some((o: any) => o.action === "childResult"),
          brief(early),
        );
        assert.equal(
          (await production()).checkpoint.pending.callId,
          "call-left",
        );
        // The result is recorded; the Run ended before its exchange. The next Run's empty
        // first exchange stores it, saves the revision and chains the review.
        await observe(
          "child-manuscript",
          "left-execution",
          story(waiting.request, "A left story"),
        );
        const before = (await production()).subjects[0].artifacts[0]
          .currentRevisionId;
        const first = await exchange({});
        assert.equal(first.next, "child:quality-reviewer", brief(first));
        assert.deepEqual(
          first.outcomes.map((o: any) => o.action + ":" + o.status),
          [
            "childResult:ok",
            "chain:save_revision:ok",
            "chain:quality-reviewer:ok",
          ],
          brief(first),
        );
        assert.notEqual(
          (await production()).subjects[0].artifacts[0].currentRevisionId,
          before,
        );
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", _id: { $nin: known } });
      },
    );
    await t.test(
      "a failed or inconclusive review replies decide with the review, and a repeat review carries the attempt",
      async () => {
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        const sent = await exchange({
          fence: await fenceNow(),
          decision: {
            reason: "Write it again.",
            actions: [write("call-again", true)],
          },
        });
        assert.equal(sent.next, "child:manuscript", brief(sent));
        // The same text as the real-path test: the same content hash, so this is its second review.
        await observe(
          "child-manuscript",
          "again-execution",
          story(sent.request, "Real story"),
        );
        const reviewing = await exchange({
          fence: sent.fence,
          childResult: { callId: "call-again" },
        });
        assert.equal(
          reviewing.next,
          "child:quality-reviewer",
          brief(reviewing),
        );
        const review = JSON.parse(reviewing.request);
        // The reviewer judges against the brief and the creator's answers (2026-12-21).
        assert.ok(review.constraints.brief);
        assert.deepEqual(withoutFacts(review.constraints), { attempt: 2 });
        const saved = (await production()).subjects[0].artifacts[0];
        await observe(
          "child-quality-reviewer",
          "inconclusive-execution",
          verdict(reviewing.request, "inconclusive"),
        );
        const back = await exchange({
          fence: reviewing.fence,
          childResult: { callId: review.callId },
        });
        t.diagnostic(JSON.stringify(back.outcomes));
        assert.equal(back.next, "decide", brief(back));
        assert.deepEqual(
          back.outcomes.map((o: any) => o.action + ":" + o.status),
          ["childResult:ok", "chain:record_assessment:ok"],
        );
        const after = (await production()).subjects[0].artifacts[0];
        assert.equal(after.acceptedRevisionId, saved.acceptedRevisionId);
        assert.notEqual(after.acceptedRevisionId, after.currentRevisionId);
        const context = JSON.parse(back.context);
        assert.equal(context.checkpoint.lastAction, "record_assessment");
        // A failed review goes the same way.
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        const failed = await exchange({
          fence: back.fence,
          decision: {
            reason: "Once more.",
            actions: [write("call-fail", true)],
          },
        });
        await observe(
          "child-manuscript",
          "fail-execution",
          story(failed.request, "A failing story"),
        );
        const rereview = await exchange({
          fence: failed.fence,
          childResult: { callId: "call-fail" },
        });
        assert.equal(rereview.next, "child:quality-reviewer", brief(rereview));
        await observe(
          "child-quality-reviewer",
          "fail-review-execution",
          verdict(rereview.request, "repair"),
        );
        const end = await exchange({
          fence: rereview.fence,
          childResult: { callId: JSON.parse(rereview.request).callId },
        });
        assert.equal(end.next, "decide", brief(end));
        assert.deepEqual(
          end.outcomes.map((o: any) => o.action + ":" + o.status),
          ["childResult:ok", "chain:record_assessment:ok"],
        );
      },
    );
    await t.test(
      "actions run in order; a refusal keeps the actions before it and skips the rest",
      async () => {
        const fence = await fenceNow();
        const work = await db
          .collection("bookletWork")
          .findOne({ callId: "call-fail" });
        // A question's size check needs the Manager's whole text, so with a question the
        // review list is read before the checks as well as for the reply (#271).
        let reviewLists = 0;
        const listed = (event: CommandStartedEvent) => {
          if (
            event.command.find === "bookletAssessments" &&
            "reviewerBinding" in (event.command.projection ?? {})
          )
            reviewLists++;
        };
        client.on("commandStarted", listed);
        const reply = await exchange({
          fence,
          decision: {
            reason: "Index, save, then a bad acceptance.",
            actions: [
              {
                action: "index",
                subjects: [
                  // No pageRole: only a page has one (stage 2a, 2026-12-16).
                  { id: "ordered-a", kind: "character", label: "Ordered A" },
                ],
                artifacts: [],
              },
              { action: "reconcile_work", callId: "call-fail" },
              {
                action: "record_acceptance",
                revisionId: "missing-revision",
                contentHash: "0".repeat(64),
                targetIds: ["story"],
                assetIds: [],
              },
              {
                action: "index",
                subjects: [
                  {
                    id: "ordered-b",
                    kind: "character",
                    label: "Ordered B",
                    pageRole: null,
                  },
                ],
                artifacts: [],
              },
              {
                action: "request_human",
                question: "Is the story right?",
                targets: [],
                responseContract: { mode: "raw-v1" },
                presentation: { version: 1, cards: [] },
                turn: {
                  version: 1,
                  parts: [
                    {
                      type: "question",
                      kind: "text",
                      prompt: "Is the story right?",
                      options: [],
                      freeText: true,
                    },
                  ],
                },
              },
            ],
          },
        }).finally(() => client.off("commandStarted", listed));
        assert.deepEqual(
          reply.outcomes.map((o: any) => o.status),
          ["ok", "ok", "refused", "skipped", "skipped"],
          brief(reply),
        );
        assert.equal(reviewLists, 2);
        assert.equal(reply.refusal.action, "record_acceptance");
        // The refusal replaced the checkpoint's last result; the newest finished work
        // still reaches the Manager, so it can correct the step (stage 2a, 2026-12-16).
        const latest = JSON.parse(reply.context).latest;
        assert.equal(latest?.status, "succeeded", brief(reply));
        assert.ok(latest.result, "the work's result is in the context");
        // A refused decision goes to the strong model once (commitment 6).
        assert.equal(reply.next, "decide-strong");
        assert.equal(reply.model, "strong");
        const after = await production();
        assert.equal(after.fenceCounter, fence + 1);
        assert.equal(reply.fence, fence + 1);
        const ids = after.subjects.map((subject: any) => subject.id);
        assert.ok(ids.includes("ordered-a"));
        assert.ok(!ids.includes("ordered-b"));
        assert.equal(after.checkpoint.refusals.length, 1);
        assert.equal(
          (await db.collection("bookletWork").findOne({ callId: "call-fail" }))!
            .status,
          work!.status,
        );
        // A changed body under the same key pauses instead of running.
        const changed = await exchange({
          fence,
          decision: {
            reason: "Something else.",
            actions: [{ action: "pause" }],
          },
        });
        assert.equal(changed.next, "pause");
        assert.equal(changed.code, "changed_exchange");
        assert.equal((await production()).fenceCounter, fence + 1);
        // An older fence has its receipt, so only a fence the app never issued is stale.
        const stale = await exchange({
          fence: fence + 5,
          decision: { reason: "Old.", actions: [{ action: "pause" }] },
        });
        assert.equal(stale.next, "pause");
        assert.equal(stale.code, "stale_fence");
      },
    );
    await t.test(
      "save_revision applies; acceptance follows the review rule; request_human asks; an answer is read from the app",
      async () => {
        const saved = await exchange({
          fence: await fenceNow(),
          decision: {
            reason: "Keep the draft.",
            actions: [
              {
                action: "save_revision",
                artifactId: "story",
                content: { callId: "call-fail" },
              },
            ],
          },
        });
        assert.deepEqual(
          saved.outcomes.map((o: any) => o.status),
          ["ok"],
          brief(saved),
        );
        const revision = saved.outcomes[0].result;
        // Revision 29's guard accepts only a revision the context shows a complete pass for;
        // this one's review asked for a repair. The chain tests cover an accepted pass.
        const accepted = await exchange({
          fence: saved.fence,
          decision: {
            reason: "Accept it.",
            actions: [
              {
                action: "record_acceptance",
                revisionId: revision.revisionId,
                contentHash: revision.contentHash,
                targetIds: ["story"],
                assetIds: [],
              },
            ],
          },
        });
        assert.equal(
          accepted.refusal?.action,
          "record_acceptance",
          brief(accepted),
        );
        assert.match(
          accepted.refusal.reason,
          /context\.acceptanceReview shows no complete pass/,
        );
        assert.notEqual(
          (await production()).subjects[0].artifacts[0].acceptedRevisionId,
          revision.revisionId,
        );
        // A review the Manager sends itself is recorded; then its acceptance passes the rule.
        const reviewRequest = {
          action: "service",
          final: false,
          contractVersion: 2,
          invocationId: "manager-review-invocation",
          callId: "manager-review",
          service: "quality-reviewer",
          operation: "text",
          intent: "create",
          items: [
            {
              itemId: "review",
              input: {
                targetIds: ["story"],
                targetHash: revision.contentHash,
                referencePositions: [],
                continuityPairs: [],
              },
            },
          ],
          sources: [
            {
              artifactId: "story",
              revisionId: revision.revisionId,
              contentHash: revision.contentHash,
            },
          ],
          references: [],
          constraints: { attempt: 9 },
          registration: { targets: ["story"] },
        };
        const reviewing = await exchange({
          fence: accepted.fence,
          decision: { reason: "Review it.", actions: [reviewRequest] },
        });
        assert.equal(
          reviewing.next,
          "child:quality-reviewer",
          brief(reviewing),
        );
        await observe(
          "child-quality-reviewer",
          "manager-review-execution",
          verdict(reviewing.request, "pass"),
        );
        const reviewed = await exchange({
          fence: reviewing.fence,
          childResult: { callId: "manager-review" },
        });
        assert.deepEqual(
          reviewed.outcomes.map((o: any) => o.action + ":" + o.status),
          ["childResult:ok", "chain:record_assessment:ok"],
          brief(reviewed),
        );
        assert.equal(reviewed.next, "decide");
        assert.equal(
          JSON.parse(reviewed.context).acceptanceReview?.revisionId,
          revision.revisionId,
        );
        // R06: accepting a creator's change's work ends its scope before assembly, so a
        // book whose creator asked for no more questions is not held (staging 2026-12-21).
        const book = await production();
        await db.collection("consumptionAllocations").insertOne({
          _id: "accepted-change-story" as never,
          orderId: book.orderId,
          ownerId: "owner",
          chargeId: "accepted-change-fixture",
          category: "story",
          revoked: false,
        });
        await db.collection("bookletProductions").updateOne(
          { _id: "production" as never },
          {
            $set: {
              revisionChargeId: "accepted-change-fixture",
              openRevisionChargeIds: ["accepted-change-fixture"],
            },
          },
        );
        const acceptedNow = await exchange({
          fence: reviewed.fence,
          decision: {
            reason: "Accept the reviewed version.",
            actions: [
              {
                action: "record_acceptance",
                revisionId: revision.revisionId,
                contentHash: revision.contentHash,
                targetIds: ["story"],
                assetIds: [],
              },
            ],
          },
        });
        assert.deepEqual(
          acceptedNow.outcomes.map((o: any) => o.status),
          ["ok"],
          brief(acceptedNow),
        );
        assert.equal(
          (await production()).subjects[0].artifacts[0].acceptedRevisionId,
          revision.revisionId,
        );
        assert.deepEqual((await production()).openRevisionChargeIds, []);
        await db
          .collection("consumptionAllocations")
          .deleteOne({ _id: "accepted-change-story" as never });
        await db.collection("bookletProductions").updateOne(
          { _id: "production" as never },
          {
            $set: { revisionChargeId: book.revisionChargeId },
            $unset: { openRevisionChargeIds: "" },
          },
        );
        const asked = await exchange({
          fence: acceptedNow.fence,
          decision: {
            reason: "Ask the creator.",
            actions: [
              {
                action: "request_human",
                question: "Is the story right?",
                targets: [],
                responseContract: { mode: "raw-v1" },
                presentation: { version: 1, cards: [] },
                turn: {
                  version: 1,
                  parts: [
                    { type: "prose", text: "The story is ready." },
                    {
                      type: "question",
                      kind: "text",
                      prompt: "Is the story right?",
                      options: [],
                      freeText: true,
                    },
                  ],
                },
              },
            ],
          },
        });
        assert.equal(asked.next, "ask", brief(asked));
        // The question carries the context for the decision after the answer: the Manager's
        // Ask branch runs human → model → decide with no exchange between (stage 2a, 2026-12-15).
        const askedContext = JSON.parse(asked.context);
        assert.equal(askedContext.productionId, (await production())._id);
        assert.equal(
          askedContext.checkpoint.humanInteraction.requestId,
          asked.outcomes[0].result.document.id,
        );
        // The form travels once, in `form`; the outcome names the answer's document.
        const human = { requestId: asked.outcomes[0].result.document.id };
        // Package 0.4.0 stores carry and sends it back after the answer (commitment 1).
        assert.deepEqual(JSON.parse(asked.carry), {
          humanResponse: { requestId: human.requestId },
          fence: asked.fence,
        });
        assert.match(asked.form, /^```unibase-ui\n/);
        assert.match(asked.form, /Is the story right\?/);
        // A forged answer is not trusted: only the app's authenticated record counts.
        const forged = await exchange({
          fence: asked.fence,
          humanResponse: { requestId: human.requestId, response: "yes" },
        });
        assert.equal(forged.next, "decide", brief(forged));
        assert.equal(
          (await production()).checkpoint.humanInteraction?.response ?? null,
          null,
        );
        // The creator answers through the app; the exchange takes that answer, not the body.
        await db.collection("runDecisions").insertOne({
          _id: randomUUID() as never,
          uid: "owner",
          jobId: "run",
          nodeId: "human",
          status: "submitted",
          answerSource: { type: "user" },
          intent: {
            action: "continue",
            inputs: { response: "Yes, keep it." },
          },
          form: {
            form_content: asked.form + "\n{{#$output.response#}}",
            inputs: [{ type: "paragraph", output_variable_name: "response" }],
          },
        });
        const answered = await exchange({
          fence: forged.fence,
          humanResponse: {
            requestId: human.requestId,
            response: "something else",
          },
        });
        assert.equal(answered.next, "decide", brief(answered));
        assert.equal(
          (await production()).checkpoint.humanInteraction.response,
          "Yes, keep it.",
        );
        assert.ok(
          JSON.parse(answered.context).checkpoint.humanInteraction.response ===
            "Yes, keep it.",
        );
      },
    );
    await t.test(
      "#228 the administrator's history reads the records real exchanges leave",
      async () => {
        const { entries } = await adminBookletHistory(
          readOnlyDb(db),
          await production(),
          null,
        );
        const refused = entries.filter((e) =>
          e.title.startsWith("App refused: "),
        );
        // Every refusal the exchanges above stored says why and names its Run.
        assert.ok(refused.length > 0, String(refused.length));
        assert.ok(refused.every((e) => e.error && e.detail && e.ids.length));
        const asked = entries.find((e) =>
          e.detail?.includes("Is the story right?"),
        );
        assert.equal(asked?.kind, "shown");
        assert.ok(
          entries.some(
            (e) => e.kind === "owner" && e.detail === "Yes, keep it.",
          ),
        );
        assert.deepEqual(
          entries.map((e) => e.at),
          entries.map((e) => e.at).sort(),
        );
      },
    );
    await t.test(
      "the question just answered is not asked again unchanged; a different or later one is (journey 5)",
      async () => {
        const checkpoint = (
          prompt = "Carry on with the story?",
          options = ["continue", "finish"],
          id = "story-checkpoint",
        ) => ({
          action: "request_human",
          question: prompt,
          targets: [],
          responseContract: { mode: "raw-v1" },
          presentation: { version: 1, cards: [] },
          turn: {
            version: 1,
            parts: [
              { type: "prose", text: "Here is the story so far." },
              {
                type: "question",
                id,
                kind: "single",
                prompt,
                options: options.map((o) => ({ id: o, label: "Label " + o })),
                freeText: true,
              },
            ],
          },
        });
        const ask = async (action: object, fence: number) => {
          const asked = await exchange({
            fence,
            decision: { reason: "Ask the creator.", actions: [action] },
          });
          assert.equal(asked.next, "ask", brief(asked));
          return asked;
        };
        const answer = async (asked: any, choices: string[], text = "") => {
          await db.collection("runDecisions").insertOne({
            _id: randomUUID() as never,
            uid: "owner",
            jobId: "run",
            nodeId: "human",
            status: "submitted",
            answerSource: { type: "user" },
            intent: {
              action: "continue",
              inputs: {
                response: JSON.stringify({
                  version: 1,
                  kind: "answer",
                  choices,
                  text,
                }),
              },
            },
            form: {
              form_content: asked.form + "\n{{#$output.response#}}",
              inputs: [{ type: "paragraph", output_variable_name: "response" }],
            },
          });
          const outcome = asked.outcomes.find(
            (o: any) => o.action === "request_human",
          );
          return { requestId: outcome.result.document.id as string };
        };
        const questions = () =>
          db.collection("bookletRepositoryWrites").countDocuments({
            productionId: "production",
            "result.humanRequest.turn": { $type: "object" },
          });

        // (1) The decision that carries the answer asks the same question, reworded.
        const first = await ask(checkpoint(), await fenceNow());
        const human = await answer(first, ["continue"]);
        const asked = await questions();
        const repeated = await exchange({
          fence: first.fence,
          humanResponse: human,
          decision: {
            reason: "The creator chose to continue. Present the checkpoint.",
            actions: [checkpoint("Shall we carry on with the story?")],
          },
        });
        assert.deepEqual(
          repeated.outcomes.map((o: any) => o.action + ":" + o.status),
          ["humanResponse:ok", "request_human:refused"],
          brief(repeated),
        );
        assert.equal(repeated.next, "decide-strong", brief(repeated));
        assert.equal(repeated.refusal?.action, "request_human");
        assert.match(
          repeated.refusal.reason,
          /The creator has just answered this question \(their answer is in this decision\)\. Do not ask it again: act on the answer\./,
        );
        // The answer is recorded, still to be acted on, and no second question exists.
        let state = (await production()).checkpoint;
        assert.equal(state.humanInteraction.requestId, human.requestId);
        assert.match(state.humanInteraction.response, /"continue"/);
        assert.notEqual(state.humanInteraction.acted, true);
        assert.equal(await questions(), asked);
        // The same repeat again is the guard's ordinary repeat: the Run pauses.
        const again = await exchange({
          fence: repeated.fence,
          decision: {
            reason: "Present the checkpoint.",
            actions: [checkpoint("Shall we carry on with the story?")],
          },
        });
        assert.equal(again.next, "pause", brief(again));
        assert.equal(again.code, "app_refused");
        assert.equal(await questions(), asked);

        // (2) A different question right after the answer is asked: other option IDs
        // that no longer offer the chosen one (D compares the same ID by its choices)...
        const otherOptions = await ask(
          checkpoint(undefined, ["finish", "change"]),
          again.fence,
        );
        // ...or another question ID, each after its own answer.
        const otherAnswer = await answer(otherOptions, ["continue"]);
        const otherId = await exchange({
          fence: otherOptions.fence,
          humanResponse: otherAnswer,
          decision: {
            reason: "Ask about the next chapter.",
            actions: [
              checkpoint(undefined, ["continue", "finish", "change"], "next"),
            ],
          },
        });
        assert.deepEqual(
          otherId.outcomes.map((o: any) => o.action + ":" + o.status),
          ["humanResponse:ok", "request_human:ok"],
          brief(otherId),
        );
        assert.equal(otherId.next, "ask");

        // (3) Once a decision has acted on the answer, the same question may come back
        // showing something new (an identical turn is (C)'s, below).
        const revised = (action: ReturnType<typeof checkpoint>) => {
          action.turn.parts[0] = {
            type: "prose",
            text: "The story is revised.",
          };
          return action;
        };
        const later = await answer(otherId, ["continue"]);
        const acted = await exchange({
          fence: otherId.fence,
          humanResponse: later,
          decision: {
            reason: "Keep the draft.",
            actions: [
              {
                action: "save_revision",
                artifactId: "story",
                content: { callId: "call-fail" },
              },
            ],
          },
        });
        assert.deepEqual(
          acted.outcomes.map((o: any) => o.action + ":" + o.status),
          ["humanResponse:ok", "save_revision:ok"],
          brief(acted),
        );
        assert.equal(
          (await production()).checkpoint.humanInteraction.acted,
          true,
        );
        // (D) The same ID offering the chosen option is refused, whatever its wording...
        const sameId = await exchange({
          fence: acted.fence,
          decision: {
            reason: "Ask about the next chapter again.",
            actions: [
              revised(
                checkpoint(undefined, ["continue", "finish", "change"], "next"),
              ),
            ],
          },
        });
        assert.equal(sameId.refusal?.action, "request_human", brief(sameId));
        assert.match(
          sameId.refusal.reason,
          /The creator already answered question "next" \(answer: continue\)\. Nothing it shows has changed: do not ask it again; carry on from that answer\./,
        );
        // ...and under a new ID it is asked.
        const askedLater = await ask(
          revised(
            checkpoint(undefined, ["continue", "finish", "change"], "next-2"),
          ),
          sameId.fence,
        );

        // (4) An answer that started a change is the app's own record: not compared.
        const changed = await answer(askedLater, ["change"], "Make it rain.");
        await db.collection("bookletProductions").updateOne(
          { _id: "production" as never },
          {
            $set: {
              "checkpoint.humanInteraction.change": {
                category: "story",
                subjects: ["story"],
              },
            },
          },
        );
        const afterChange = await exchange({
          fence: askedLater.fence,
          humanResponse: changed,
          decision: {
            reason: "Ask again after the change.",
            actions: [
              revised(
                checkpoint(
                  undefined,
                  ["continue", "finish", "change"],
                  "next-2",
                ),
              ),
            ],
          },
        });
        assert.deepEqual(
          afterChange.outcomes.map((o: any) => o.action + ":" + o.status),
          ["humanResponse:ok", "request_human:ok"],
          brief(afterChange),
        );
        state = (await production()).checkpoint;
        assert.notEqual(state.humanInteraction.requestId, changed.requestId);
        // The answer that started a change keeps no turn hash: it is never compared.
        const changedEntry = state.answered.find(
          (r: any) => r.requestId === changed.requestId,
        );
        assert.equal(changedEntry.id, "next-2");
        assert.equal(changedEntry.turnHash, undefined);

        // (B, C) A later ask of the same turn, with other questions between, is refused
        // while what it shows is unchanged; once the story changes it is asked.
        const shown = () => {
          const action = checkpoint(
            "Carry on?",
            ["continue", "finish"],
            "story-checkpoint-2",
          );
          action.turn.parts.splice(1, 0, {
            type: "synopsis",
            target: "story",
            title: "The story",
            body: "So far.",
          } as never);
          return action;
        };
        // The pending question from (4) is answered with a different question.
        const pending = await answer(afterChange, ["continue"]);
        const withSynopsis = await exchange({
          fence: afterChange.fence,
          humanResponse: pending,
          decision: { reason: "Show the checkpoint.", actions: [shown()] },
        });
        assert.equal(withSynopsis.next, "ask", brief(withSynopsis));
        const once = await answer(withSynopsis, ["continue"]);
        const between = await exchange({
          fence: withSynopsis.fence,
          humanResponse: once,
          decision: {
            reason: "Ask about the style.",
            actions: [checkpoint("Which style?", ["a", "b"], "style")],
          },
        });
        assert.equal(between.next, "ask", brief(between));
        // (B) The answered list names each question.
        state = (await production()).checkpoint;
        const entry = state.answered.find(
          (r: any) => r.requestId === once.requestId,
        );
        assert.equal(entry.id, "story-checkpoint-2");
        assert.deepEqual(entry.choices, ["continue"]);
        assert.match(entry.turnHash, /^[a-f0-9]{64}$/);
        // The Manager reads the ID, not the hash.
        const seen = JSON.parse(between.context).checkpoint.answered.find(
          (r: any) => r.requestId === once.requestId,
        );
        assert.equal(seen.id, "story-checkpoint-2");
        assert.equal("turnHash" in seen, false);
        assert.match(entry.shownHash, /^[a-f0-9]{64}$/);
        assert.equal("shownHash" in seen, false);
        const style = await answer(between, ["a"]);
        const laterAsk = await exchange({
          fence: between.fence,
          humanResponse: style,
          decision: { reason: "Show the checkpoint.", actions: [shown()] },
        });
        assert.deepEqual(
          laterAsk.outcomes.map((o: any) => o.action + ":" + o.status),
          ["humanResponse:ok", "request_human:refused"],
          brief(laterAsk),
        );
        assert.match(
          laterAsk.refusal.reason,
          /The creator already answered this exact question \(answer: continue\)\. Nothing it shows has changed: do not ask it again; carry on from that answer\./,
        );
        // Sent again unchanged, the guard's ordinary repeat pauses the Run.
        const laterAgain = await exchange({
          fence: laterAsk.fence,
          decision: { reason: "Show the checkpoint.", actions: [shown()] },
        });
        assert.equal(laterAgain.next, "pause", brief(laterAgain));
        assert.equal(laterAgain.code, "app_refused");
        // A new story revision changes what the checkpoint shows: it is asked. (The
        // copy stands in for a revision a specialist wrote; it is removed after.)
        const book = await production();
        const subjects = book.subjects;
        const artifact = subjects
          .flatMap((subject: any) => subject.artifacts)
          .find((a: any) => a.id === "story");
        const current = (await db
          .collection("bookletRevisions")
          .findOne({ _id: artifact.currentRevisionId }))!;
        const copyId = randomUUID();
        await db
          .collection("bookletRevisions")
          .insertOne({ ...current, _id: copyId as never, ordinal: 100000 });
        const pointTo = (revisionId: string) =>
          db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                subjects: subjects.map((subject: any) => ({
                  ...subject,
                  artifacts: subject.artifacts.map((a: any) =>
                    a.id === "story"
                      ? { ...a, currentRevisionId: revisionId }
                      : a,
                  ),
                })),
              },
            },
          );
        await pointTo(copyId);
        try {
          // The work it shows changed, so neither C nor D refuses the same ID.
          const last = await ask(shown(), laterAgain.fence);
          // R06 (staging 2026-12-21): a change typed before the book is assembled ends when
          // its changed work is shown again; a clarification that shows none keeps it open.
          // Before, it never ended, and every later picture was refused for good.
          const charge = "typed-change-fixture";
          await db.collection("consumptionAllocations").insertOne({
            _id: "typed-change-story" as never,
            orderId: book.orderId,
            ownerId: "owner",
            chargeId: charge,
            category: "story",
            revoked: false,
          });
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { revisionChargeId: charge } },
            );
          try {
            const clarifying = await exchange({
              fence: last.fence,
              humanResponse: await answer(last, ["continue"]),
              decision: {
                reason: "Ask what the creator meant.",
                actions: [
                  checkpoint(
                    "Which crew do you mean?",
                    ["ship", "navy"],
                    "crew",
                  ),
                ],
              },
            });
            assert.equal(clarifying.next, "ask", brief(clarifying));
            const open = await production();
            assert.equal(open.openRevisionChargeIds, undefined);
            assert.equal(open.revisionChargeId, charge);
            const reshowing = checkpoint(
              "Is the changed story right?",
              ["continue", "finish"],
              "story-checkpoint-3",
            );
            reshowing.turn.parts.splice(1, 0, {
              type: "synopsis",
              target: "story",
              title: "The changed story",
              body: "Now longer.",
            } as never);
            const reshown = await exchange({
              fence: clarifying.fence,
              humanResponse: await answer(clarifying, ["ship"]),
              decision: { reason: "Show the change.", actions: [reshowing] },
            });
            assert.equal(reshown.next, "ask", brief(reshown));
            const ended = await production();
            assert.deepEqual(ended.openRevisionChargeIds, []);
            // The charge stays the funding identity of the work it started.
            assert.equal(ended.revisionChargeId, charge);
          } finally {
            await db
              .collection("consumptionAllocations")
              .deleteOne({ _id: "typed-change-story" as never });
            await db.collection("bookletProductions").updateOne(
              { _id: "production" as never },
              {
                $set: { revisionChargeId: book.revisionChargeId },
                $unset: { openRevisionChargeIds: "" },
              },
            );
          }
        } finally {
          await pointTo(current._id as unknown as string);
          await db
            .collection("bookletRevisions")
            .deleteOne({ _id: copyId as never });
        }
      },
    );
    await t.test(
      "a question over toolResultBytes rolls back before its save (#64, question k)",
      async () => {
        const fence = await fenceNow();
        const before = (await production()).checkpoint;
        const text = "The story is ready. ".repeat(150);
        const decision = {
          reason: "Ask the creator.",
          actions: [
            {
              action: "request_human",
              question: "Is the story right?",
              targets: [],
              responseContract: { mode: "raw-v1" },
              presentation: { version: 1, cards: [] },
              turn: {
                version: 1,
                parts: [
                  { type: "prose", text },
                  {
                    type: "question",
                    kind: "text",
                    prompt: "Is the story right?",
                    options: [],
                    freeText: true,
                  },
                ],
              },
            },
          ],
        };
        const small = mcpLimitsSchema.parse({
          ...limits,
          toolResultBytes: 2048,
        });
        const paused = (
          await call(
            "booklet_exchange_v2",
            { fence, decision },
            runToken,
            small,
          )
        ).structuredContent;
        assert.equal(paused.next, "pause", brief(paused));
        assert.equal(paused.code, "reply_too_large");
        // Nothing is saved: the page never shows a question that cannot be answered.
        assert.equal(paused.fence, fence);
        assert.equal(await fenceNow(), fence);
        assert.deepEqual((await production()).checkpoint, before);
      },
    );
    await t.test(
      "a question that fits only without its context rolls back before its save",
      async () => {
        const fence = await fenceNow();
        const before = (await production()).checkpoint;
        const decision = {
          reason: "Ask the creator.",
          actions: [
            {
              action: "request_human",
              question: "Is the story right?",
              targets: [],
              responseContract: { mode: "raw-v1" },
              presentation: { version: 1, cards: [] },
              turn: {
                version: 1,
                parts: [
                  {
                    type: "question",
                    kind: "text",
                    prompt: "Is the story right?",
                    options: [],
                    freeText: true,
                  },
                ],
              },
            },
          ],
        };
        // The limit admits this question's reply without a context, never with one.
        const small = mcpLimitsSchema.parse({
          ...limits,
          toolResultBytes: 2048 + 512,
        });
        const paused = (
          await call(
            "booklet_exchange_v2",
            { fence, decision },
            runToken,
            small,
          )
        ).structuredContent;
        assert.equal(paused.next, "pause", brief(paused));
        assert.equal(paused.code, "reply_too_large");
        assert.equal(await fenceNow(), fence);
        assert.deepEqual((await production()).checkpoint, before);
      },
    );
    await t.test(
      "a question decided with a save is sized with that save's content",
      async () => {
        // A large completed result, then a small one that becomes the current revision.
        let at = await fenceNow();
        const works = db.collection("bookletWork");
        const earlier = await works
          .find({ productionId: "production", service: "manuscript" })
          .toArray();
        let big: any = null;
        for (const [callId, text] of [
          ["call-big", "A long chapter of the story. ".repeat(250)],
          ["call-small", "A short story."],
        ]) {
          await works.deleteMany({
            productionId: "production",
            service: "manuscript",
          });
          const sent = await exchange({
            fence: at,
            decision: { reason: "Write it.", actions: [write(callId, true)] },
          });
          assert.equal(sent.next, "child:manuscript", brief(sent));
          await observe(
            "child-manuscript",
            callId + "-execution",
            story(sent.request, text),
          );
          const reviewing = await exchange({
            fence: sent.fence,
            childResult: { callId },
          });
          assert.equal(
            reviewing.next,
            "child:quality-reviewer",
            brief(reviewing),
          );
          await observe(
            "child-quality-reviewer",
            callId + "-review-execution",
            verdict(reviewing.request, "inconclusive"),
          );
          const back = await exchange({
            fence: reviewing.fence,
            childResult: { callId: JSON.parse(reviewing.request).callId },
          });
          assert.equal(back.next, "decide", brief(back));
          at = back.fence;
          if (callId === "call-big") big = await works.findOne({ callId });
        }
        await works.deleteMany({
          productionId: "production",
          service: "manuscript",
        });
        await works.insertOne(big!);
        // The chain saved it already, and a save is idempotent by call id: drop that
        // revision so the decision's save creates one.
        await db
          .collection("bookletRevisions")
          .deleteMany({ "provenance.operationId": "call-big" });
        const current = async () => {
          const artifact = (await production()).subjects[0].artifacts[0];
          return artifact.currentRevisionId as string;
        };
        const fence = await fenceNow();
        assert.equal(fence, at);
        const before = (await production()).checkpoint;
        const small = await current();
        const decision = {
          reason: "Save the chapter, then ask.",
          actions: [
            {
              action: "save_revision",
              artifactId: "story",
              content: { callId: "call-big" },
            },
            {
              action: "request_human",
              question: "Is the story right?",
              targets: [],
              responseContract: { mode: "raw-v1" },
              presentation: { version: 1, cards: [] },
              turn: {
                version: 1,
                parts: [
                  {
                    type: "question",
                    kind: "text",
                    prompt: "Is the story right?",
                    options: [],
                    freeText: true,
                  },
                ],
              },
            },
          ],
        };
        // The size the exchange predicts for a decision, read from its refusal under a
        // tiny limit (nothing is committed then).
        const predicted = async (actions: object[]) => {
          const reply = (
            await call(
              "booklet_exchange_v2",
              { fence, decision: { ...decision, actions } },
              runToken,
              mcpLimitsSchema.parse({ ...limits, toolResultBytes: 1024 }),
            )
          ).structuredContent;
          assert.equal(reply.code, "reply_too_large", brief(reply));
          return Number(/\((\d+) bytes\)/.exec(reply.reason)![1]);
        };
        const without = await predicted(decision.actions.slice(1));
        const withSave = await predicted(decision.actions);
        // The save's excerpt of the new chapter is counted before the save commits.
        assert.ok(withSave > without + 512, `${without} ${withSave}`);
        const bytes = Math.floor((without + withSave) / 2);

        const limit = mcpLimitsSchema.parse({
          ...limits,
          toolResultBytes: bytes,
        });
        const paused = (
          await call(
            "booklet_exchange_v2",
            { fence, decision },
            runToken,
            limit,
          )
        ).structuredContent;
        assert.equal(paused.next, "pause", brief(paused));
        assert.equal(paused.code, "reply_too_large");
        assert.equal(await fenceNow(), fence);
        assert.deepEqual((await production()).checkpoint, before);
        assert.equal(await current(), small);
        // P1a: a review that cites only the artifactId reviews the revision saved
        // earlier in the same decision (r2-after-1's save-then-cite).
        const cited = await exchange({
          fence,
          decision: {
            reason: "Save the chapter, then review it.",
            actions: [
              {
                action: "save_revision",
                artifactId: "story",
                content: { callId: "call-big" },
              },
              {
                action: "service",
                final: false,
                callId: "review-saved-big",
                service: "quality-reviewer",
                items: [{ input: { targetIds: ["story"] } }],
              },
            ],
          },
        });
        assert.equal(cited.refusal, null, brief(cited));
        assert.equal(cited.next, "child:quality-reviewer", brief(cited));
        const saved = await current();
        assert.notEqual(saved, small);
        const review = JSON.parse(cited.request);
        assert.equal(review.operation, "text");
        assert.deepEqual(
          review.sources.map((s: any) => s.revisionId),
          [saved],
        );
        await observe(
          "child-quality-reviewer",
          "review-saved-big-execution",
          verdict(cited.request, "inconclusive"),
        );
        const reviewed = await exchange({
          fence: cited.fence,
          childResult: { callId: "review-saved-big" },
        });
        assert.equal(reviewed.next, "decide", brief(reviewed));
        // Later subtests start from the work they found.
        await works.deleteMany({
          productionId: "production",
          service: "manuscript",
        });
        if (earlier.length) await works.insertMany(earlier);
      },
    );
    await t.test(
      "wait needs a registered retry and returns its form; pause pauses",
      async () => {
        const refused = await exchange({
          fence: await fenceNow(),
          decision: {
            reason: "Wait.",
            actions: [{ action: "wait", callId: "call-fail" }],
          },
        });
        assert.equal(refused.refusal?.action, "wait", brief(refused));
        const template = (await db
          .collection("bookletWork")
          .findOne({ callId: "call-fail" }))!;
        const rest: any = { ...template };
        delete rest.resultPayload;
        delete rest.resultObservation;
        await db.collection("bookletWork").insertOne({
          ...rest,
          _id: randomUUID() as never,
          callId: "call-retry",
          actionKey: sha("call-retry"),
          status: "registered",
          retryNotBefore: new Date(Date.now() + 60000),
        });
        const waiting = await exchange({
          fence: refused.fence,
          decision: {
            reason: "Wait.",
            actions: [{ action: "wait", callId: "call-retry" }],
          },
        });
        assert.equal(waiting.next, "wait", brief(waiting));
        assert.match(waiting.waitForm, /^Booklet retry wait [a-f0-9]{64}$/);
        await db.collection("bookletWork").deleteOne({ callId: "call-retry" });
        const pausing = {
          fence: waiting.fence,
          decision: {
            reason: "Stop here.",
            actions: [{ action: "pause", cause: "check_unclear" }],
          },
        };
        const paused = await exchange(pausing);
        assert.equal(paused.next, "pause", brief(paused));
        // The named cause reaches the Run's outcome beside the reason (#271).
        assert.deepEqual(
          ((r) => [r.code, r.reason, r.cause])(JSON.parse(paused.result)),
          ["paused", "Stop here.", "check_unclear"],
        );
        // A resend answers with the same cause.
        assert.equal((await exchange(pausing)).result, paused.result);
        // A Dify step must be the last action (S4).
        const order = await exchange({
          fence: paused.fence,
          decision: {
            reason: "Out of order.",
            actions: [
              { action: "pause" },
              { action: "index", subjects: [], artifacts: [] },
            ],
          },
        });
        assert.equal(order.refusal?.action, "pause", brief(order));
        assert.deepEqual(
          order.outcomes.map((o: any) => o.status),
          ["refused", "skipped"],
        );
        assert.equal(order.next, "decide-strong");
        // complete checks coverage before anything is written.
        const complete = await exchange({
          fence: order.fence,
          decision: {
            reason: "Done?",
            actions: [
              { action: "complete", manifestRevisionId: "missing-manifest" },
            ],
          },
        });
        assert.equal(complete.refusal?.action, "complete", brief(complete));
        assert.equal((await production()).lifecycleState, "in-progress");
      },
    );
    await t.test(
      "a picture is one decision: Prepare, Generate, the stored original, its revision and review (Fake)",
      async () => {
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        try {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the sample.",
              actions: [
                {
                  action: "index",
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
                },
              ],
            },
          });
          assert.deepEqual(
            indexed.outcomes.map((o: any) => o.status),
            ["ok"],
            brief(indexed),
          );
          const template = (await db
            .collection("bookletRevisions")
            .findOne({ productionId: "production" }))!;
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
              ...template,
              _id: "picture-source-" + i,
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
          const pictureCall = {
            fence: indexed.fence,
            decision: {
              reason: "Draw the style sample.",
              actions: [
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: "picture-invocation",
                  callId: "picture-prepare",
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
                        // r2-after-1 (2026-12-16): the Manager's copy of the style
                        // differed from its source; the app uses the source's content.
                        style: {
                          ...contents[1],
                          letteringDirection: "none, with high contrast",
                        },
                        settings: {
                          mode: "generate",
                          model: "gpt-image-2.5-sunburst",
                          count: 1,
                          // Copied from the purchased canvas as r3-fix1-1's Manager did:
                          // its mime and another size. The app sets the purchased ones.
                          canvas: { width: 1024, height: 1024 },
                          quality: "high",
                          background: "opaque",
                          format: "image/png",
                        },
                      },
                    },
                  ],
                  // Cited without content, as the Manager does, and the style source
                  // with a mistyped revisionId but its exact artifact and hash.
                  sources: sources.map(({ source }, i) => ({
                    artifactId: source.artifactId,
                    revisionId: i
                      ? "picture-source-1-garbled"
                      : source.revisionId,
                    contentHash: source.contentHash,
                  })),
                  references: [],
                  constraints: {},
                  registration: { targets: ["sample-output"] },
                },
              ],
            },
          };
          // #64: the app computes Prepare itself inside the exchange, in every AI mode, and
          // Fake finishes the Generate at dispatch: a Fake picture runs no child.
          // #251: with the story saved but not accepted, the picture is refused by
          // name at its Prepare, before anything is spent; accepted, it is drawn.
          const early = structuredClone(pictureCall);
          early.decision.actions[0].callId = "picture-prepare-early";
          early.decision.actions[0].invocationId = "picture-invocation-early";
          const refused = await exchange(early);
          assert.match(
            refused.refusal?.reason ?? "",
            /Review and accept story first: the story stage locks when the first picture starts\./,
            brief(refused),
          );
          assert.equal((await production()).stageLocks.story, null);
          await acceptStory();
          pictureCall.fence = await fenceNow();
          const drawn = await exchange(pictureCall);
          assert.equal(drawn.refusal, null, brief(drawn));
          assert.equal(drawn.next, "decide", brief(drawn));
          const sentPrepare = (await db.collection("bookletWork").findOne({
            productionId: "production",
            callId: "picture-prepare",
          }))!;
          const sent = sentPrepare.requestPayload as any;
          assert.deepEqual(
            sent.sources.map((source: any) => source.revisionId),
            ["picture-source-0", "picture-source-1"],
          );
          assert.deepEqual(sent.items[0].input.style, contents[1]);
          assert.deepEqual(
            [
              sent.items[0].input.settings.canvas,
              sent.items[0].input.settings.format,
            ],
            [{ width: 8, height: 8 }, "png"],
          );
          // The preparation is the app's own, recorded like a native one but with its own origin.
          assert.equal(sentPrepare.status, "succeeded");
          assert.equal(sentPrepare.resultObservation, undefined);
          assert.equal(
            (await db
              .collection("bookletCallOrigins")
              .findOne({ callId: "picture-prepare" }))!.reason,
            "app-prepare",
          );
          assert.equal(
            await db.collection("bookletCallOrigins").countDocuments({
              callId: "picture-prepare",
              simulated: true,
            }),
            0,
          );
          t.diagnostic(
            JSON.stringify(
              drawn.outcomes.map((o: any) => o.action + ":" + o.status),
            ),
          );
          // D5: the Fake Generate is dispatched with no passing review of its prepared request; its
          // original is stored before a second step saves and reviews it.
          assert.deepEqual(
            drawn.outcomes.map((o: any) => o.action),
            [
              "service",
              "chain:image-executor",
              "childResult",
              "chain:save_revision",
              "chain:quality-reviewer",
              "chain:record_assessment",
              "chain:record_acceptance",
            ],
          );
          // One check: one item, no checks constraint.
          assert.equal((await production()).imageChecks, 1);
          const reviewed = (await db.collection("bookletWork").findOne({
            productionId: "production",
            service: "quality-reviewer",
            targetIds: "sample-output",
          }))!;
          assert.deepEqual(
            [
              (reviewed.requestPayload as any).items.map(
                (item: any) => item.itemId,
              ),
              withoutFacts((reviewed.requestPayload as any).constraints),
            ],
            [["review"], {}],
          );
          // A resend replays the whole decision.
          assert.deepEqual(await exchange(pictureCall), drawn);
          const output = (await production()).subjects
            .find((subject: any) => subject.id === "sample-prepare")
            .artifacts.find((artifact: any) => artifact.id === "sample-output");
          assert.ok(output.currentRevisionId);
          assert.equal(output.acceptedRevisionId, output.currentRevisionId);
          const revision = await db
            .collection("bookletRevisions")
            .findOne({ _id: output.currentRevisionId });
          assert.equal(revision!.assets.length, 1);
          assert.equal(
            (await db
              .collection("bookletAssets")
              .findOne({ _id: revision!.assets[0].assetId }))!.state,
            "ready",
          );
          // K11: the app retains and saves every picture itself. A Manager still sending
          // retain_original (package 0.5.0) has that one action refused with what to do; the
          // decision is read and its other actions run.
          const retained = await exchange({
            fence: drawn.fence,
            decision: {
              reason: "Keep the original.",
              actions: [{ action: "retain_original", callId: "any" }],
            },
          });
          assert.deepEqual(
            retained.outcomes.map((o: any) => [o.action, o.status]),
            [["retain_original", "refused"]],
            brief(retained),
          );
          assert.match(
            retained.outcomes[0].result.reason,
            /^The app retains every picture itself: send the same prepare again/,
          );
          assert.notEqual(retained.next, "pause", brief(retained));
          // #450: resending a finished, accepted picture's prepare with a new callId follows
          // prepare -> exchange-generate so it reports accepted instead of "Save first".
          const repeatPrepare = structuredClone(pictureCall);
          repeatPrepare.fence = await fenceNow();
          repeatPrepare.decision.actions[0].callId = "picture-prepare-repeat";
          repeatPrepare.decision.actions[0].invocationId =
            "picture-invocation-repeat";
          const repeated = await exchange(repeatPrepare);
          assert.match(
            repeated.refusal?.reason ?? "",
            /Continue to the next open step: picture-prepare \(succeeded\) already ran, and sample-output already has an accepted current version from it\./,
            brief(repeated),
          );
          assert.doesNotMatch(
            repeated.refusal?.reason ?? "",
            /Save the existing result first/,
          );
        } finally {
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
        }
      },
    );
    await t.test(
      "a Fake final Generate sent as package 0.4.0's decision parameter is applied once along the chain",
      async () => {
        await acceptStory();
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        // Room for one more style sample than the test above used.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $inc: { "creativeConfigSnapshot.styleSamples": 1 } },
          );
        try {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the sample.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "chain-sample",
                      kind: "style-sample",
                      label: "Chained sample",
                      pageRole: null,
                    },
                  ],
                  artifacts: [
                    {
                      artifactId: "chain-output",
                      subjectId: "chain-sample",
                      kind: "reference",
                    },
                    {
                      artifactId: "chain-spec",
                      subjectId: "chain-sample",
                      kind: "image-spec",
                    },
                  ],
                },
              ],
            },
          });
          assert.deepEqual(
            indexed.outcomes.map((o: any) => o.status),
            ["ok"],
            brief(indexed),
          );
          const template = (await db
            .collection("bookletRevisions")
            .findOne({ productionId: "production" }))!;
          // A new specification; the book's style from the test above.
          const spec = {
            kind: "image-spec",
            purpose: "Show the chained style",
            requiredFeatures: [],
            style: "ink",
          };
          const specRow = revisionV2Schema.parse({
            ...template,
            _id: "chain-source-0",
            subjectId: "chain-sample",
            artifactId: "chain-spec",
            kind: spec.kind,
            content: spec,
            contentHash: fingerprint(spec),
            sources: [],
            assets: [],
          });
          await db.collection("bookletRevisions").insertOne(specRow as never);
          const styleRow = (await db
            .collection("bookletRevisions")
            .findOne({ _id: "picture-source-1" as never }))!;
          const contents = [spec, styleRow.content];
          const sources = [specRow, styleRow].map((row) => ({
            source: {
              artifactId: row.artifactId,
              revisionId: row._id,
              contentHash: row.contentHash,
              content: row.content,
            },
          }));
          const picture = {
            contractVersion: 2,
            service: "image-executor",
            intent: "create",
            sources: sources.map(({ source }) => source),
            references: [],
            constraints: {},
            registration: { targets: ["chain-output"] },
          };
          // A Prepare that is not final returns to the Manager.
          const usageBefore = await db.collection("aiUsage").countDocuments({});
          const reply = await exchange({
            fence: indexed.fence,
            decision: {
              reason: "Prepare the sample.",
              actions: [
                {
                  ...picture,
                  action: "service",
                  final: false,
                  invocationId: "chain-invocation",
                  callId: "chain-prepare",
                  operation: "prepare",
                  items: [
                    {
                      itemId: "chain-item",
                      targetId: "chain-sample",
                      input: {
                        imageKind: "style-sample",
                        specification: contents[0],
                        style: contents[1],
                        settings: {
                          mode: "generate",
                          model: "gpt-image-2.5-sunburst",
                          count: 1,
                          canvas: { width: 8, height: 8 },
                          quality: "high",
                          background: "opaque",
                          format: "png",
                        },
                      },
                    },
                  ],
                },
              ],
            },
          });
          // #64: the app computes the Prepare itself; a non-final one returns to the Manager
          // in the same exchange, its result available.
          assert.equal(reply.next, "decide", brief(reply));
          assert.equal(reply.outcomes[0].result.appResult, true, brief(reply));
          const back = reply;
          // The app-computed Prepare writes no usage record.
          assert.equal(
            await db.collection("aiUsage").countDocuments({}),
            usageBefore,
          );
          const row = (await db
            .collection("bookletWork")
            .findOne({ productionId: "production", callId: "chain-prepare" }))!;
          // The Manager can send the Generate from what the reply gives it: the context carries
          // the latest work result, so its prepared request is in it.
          // (The context trims the request hash and the sources' hashes, as it did for a native
          // Prepare; the final Prepare, the normal path, needs none of it.)
          const shown = JSON.parse(back.context).latest.result.items[0]
            .prepared;
          assert.equal(
            shown.prompt,
            (row.resultPayload as any).items[0].prepared.prompt,
          );
          assert.equal(shown.callId, "chain-prepare");
          // The Manager's final Generate, beside the carry as the graph sends it: Fake finishes
          // it at dispatch, so the exchange chains on to store its original.
          const generate = [
            {
              ...picture,
              action: "service",
              final: true,
              invocationId: "chain-generate-invocation",
              callId: "chain-generate",
              operation: "generate",
              items: [
                {
                  itemId: "chain-item",
                  input: {
                    prepared: (row.resultPayload as any).items[0].prepared,
                  },
                },
              ],
            },
          ];
          const sent = await call(
            "booklet_exchange_v2",
            { fence: back.fence },
            runToken,
            limits,
            {
              executionReady: "true",
              reason: "Draw it.",
              decision: JSON.stringify(generate),
            },
          );
          assert.notEqual(sent.isError, true, JSON.stringify(sent));
          const drawn = sent.structuredContent as any;
          t.diagnostic(
            JSON.stringify(
              drawn.outcomes.map((o: any) => o.action + ":" + o.status),
            ),
          );
          assert.equal(drawn.refusal, null, brief(drawn));
          // The decision ran once: one Generate, then the chain without it.
          assert.deepEqual(
            drawn.outcomes.map((o: any) => o.action),
            [
              "service",
              "childResult",
              "chain:save_revision",
              "chain:quality-reviewer",
              "chain:record_assessment",
              "chain:record_acceptance",
            ],
          );
          assert.equal(
            await db.collection("bookletWork").countDocuments({
              productionId: "production",
              service: "image-executor",
              operation: "generate",
              targetIds: "chain-output",
            }),
            1,
          );
          // The Fake picture ran no child: its Prepare is the app's own, its Generate simulated.
          assert.deepEqual(
            (
              await db
                .collection("bookletCallOrigins")
                .find({ callId: { $in: ["chain-prepare", "chain-generate"] } })
                .sort({ callId: 1 })
                .toArray()
            ).map((o: any) => [o.callId, o.reason, o.simulated]),
            [
              ["chain-generate", "mode", true],
              ["chain-prepare", "app-prepare", false],
            ],
          );
          const { registration: _unused, ...base } = picture;
          void _unused;
          const settings = {
            mode: "generate",
            model: "gpt-image-2.5-sunburst",
            count: 1,
            canvas: { width: 8, height: 8 },
            quality: "high",
            background: "opaque",
            format: "png",
          };
          const prepareOf = (callId: string, mode: string) => ({
            ...base,
            invocationId: callId + "-invocation",
            callId,
            operation: "prepare",
            items: [
              {
                itemId: callId + "-item",
                targetId: "chain-sample",
                input: {
                  imageKind: "style-sample",
                  specification: contents[0],
                  style: contents[1],
                  settings: { ...settings, mode },
                },
              },
            ],
          });
          // A Prepare the app's check refuses is covered by the parity corpus: registration derives
          // the same inputs, so no registered request reaches the refusal through an exchange.
          // A dispatch outside an exchange stays native; a Prepare already dispatching still chains.
          const registered = await call("booklet_begin_work_v2", {
            action: "register",
            fence: drawn.fence,
            // A revision, so it is not the exact work the Fake picture already ran.
            childRequest: (() => {
              const request = prepareOf("direct-prepare", "generate");
              request.intent = "revise";
              (request.items[0] as any).feedback = "Warmer light.";
              (request.items[0] as any).baseline = contents[0];
              return request;
            })(),
            targets: ["chain-output"],
          });
          assert.notEqual(registered.isError, true, JSON.stringify(registered));
          const reg = (registered.structuredContent as any).result;
          const dispatched = await call("booklet_begin_work_v2", {
            action: "dispatch",
            callId: "direct-prepare",
            requestHash: reg.requestHash,
            fence: reg.fence,
          });
          assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched));
          assert.equal(
            (dispatched.structuredContent as any).result.status,
            "dispatching",
          );
          assert.equal(
            (dispatched.structuredContent as any).result.appResult,
            undefined,
          );
          assert.equal(
            (await db
              .collection("bookletCallOrigins")
              .findOne({ callId: "direct-prepare" }))!.reason,
            "native-prepare",
          );
          // The legacy native path: a Prepare already dispatching when this shipped still
          // completes through childResult, with an observation, and is trusted as native.
          const nativeGraph = parseYaml(
            readFileSync(
              "docs/features/booklet-generation/workflow-package/image-executor/workflow.yaml",
              "utf8",
            ),
          ).workflow.graph;
          await observe(
            "child-image-executor",
            "direct-prepare-execution",
            JSON.parse(
              runCode(
                nativeGraph.nodes.find((node: any) => node.id === "validate")
                  .data.code,
                { request: JSON.stringify(reg.childRequest) },
                30000,
              ).result,
            ),
          );
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                "checkpoint.pending": {
                  action: "image-executor",
                  callId: "direct-prepare",
                  invocationId: "direct-prepare-invocation",
                  requestHash: reg.requestHash,
                  reason: "Prepare it.",
                  sources: [],
                  itemIds: ["direct-prepare-item"],
                  final: true,
                },
              },
            },
          );
          const chained = await exchange({
            fence: (dispatched.structuredContent as any).result.fence,
            childResult: { callId: "direct-prepare" },
          });
          assert.equal(
            chained.outcomes[0].action,
            "childResult",
            brief(chained),
          );
          assert.equal(chained.outcomes[0].status, "ok", brief(chained));
          const nativeRow = (await db
            .collection("bookletWork")
            .findOne({ callId: "direct-prepare" }))!;
          assert.equal(nativeRow.status, "succeeded");
          assert.ok(nativeRow.resultObservation);
          assert.equal(await hasTrustedResult(db, nativeRow as never), true);
          // The chain reached the Generate; this target was already drawn, so it is refused
          // without spending a paid call.
          assert.equal(
            await db.collection("bookletWork").countDocuments({
              callId: fingerprint(["exchange-generate", "direct-prepare"]),
              status: { $ne: "registered" },
            }),
            0,
          );
          // hasTrustedResult accepts the app's preparation only on its exact terms.
          const originOf = (work: any, reason: string) =>
            db.collection("bookletCallOrigins").insertOne({
              _id: fingerprint([
                work.ownerId,
                work.productionId,
                work.callId,
                "origin",
              ]),
              ownerId: work.ownerId,
              productionId: work.productionId,
              callId: work.callId,
              requestHash: work.requestHash,
              source: "real",
              reason,
              textMode: null,
              imageMode: null,
              modeVersion: "v",
              simulated: false,
              createdAt: new Date(),
            } as never);
          const seeded = async (
            callId: string,
            reason: string | null,
            change: Record<string, unknown>,
          ) => {
            const work: any = {
              ...nativeRow,
              callId,
              resultObservation: undefined,
              evidenceIds: undefined,
              resultPayload: { items: [] },
              ...change,
            };
            work.evidenceIds ??= [appPrepareEvidenceId(work)];
            if (reason) await originOf(work, reason);
            return hasTrustedResult(db, work);
          };
          assert.equal(await seeded("trust-ok", "app-prepare", {}), true);
          assert.equal(
            await seeded("trust-other-operation", "app-prepare", {
              operation: "generate",
            }),
            false,
          );
          assert.equal(
            await seeded("trust-other-service", "app-prepare", {
              service: "quality-reviewer",
            }),
            false,
          );
          assert.equal(
            await seeded("trust-observed", "app-prepare", {
              resultObservation: nativeRow.resultObservation,
            }),
            false,
          );
          assert.equal(
            await seeded("trust-forged", null, {
              evidenceIds: ["app-prepare:" + "0".repeat(64)],
            }),
            false,
          );
          assert.equal(
            await seeded("trust-native-origin", "native-prepare", {}),
            false,
          );
        } finally {
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
        }
      },
    );
    await t.test(
      "two image checks: one call reviews the picture and its request; a failed request check discards it, at most twice",
      async () => {
        await acceptStory();
        // Real children with scripted results: a Fake picture would get a Fake review, which always passes.
        await db.collection("bookletProductions").updateOne(
          { _id: "production" as never },
          {
            $set: { imageChecks: 2 },
            $inc: { "creativeConfigSnapshot.styleSamples": 2 },
          },
        );
        const imageGraph = parseYaml(
          readFileSync(
            "docs/features/booklet-generation/workflow-package/image-executor/workflow.yaml",
            "utf8",
          ),
        ).workflow.graph;
        const imageCode = (id: string) =>
          imageGraph.nodes.find((node: any) => node.id === id).data.code;
        // The generated original, a Dify tool file served here in place of the provider.
        const related = randomUUID();
        const nativeFile = {
          id: "original",
          type: "image",
          transfer_method: "tool_file",
          related_id: related,
          url: `https://offline.invalid/files/tools/${related}.png?timestamp=1&nonce=fixture&sign=fixture`,
        };
        const bytes = await sharp({
          create: { width: 8, height: 8, channels: 3, background: "red" },
        })
          .png()
          .toBuffer();
        const previousFetch = globalThis.fetch;
        const previousMode = process.env.DIFY_MODE,
          previousBase = process.env.DIFY_BASE_URL;
        globalThis.fetch = (async (
          url: string | URL | Request,
          options?: RequestInit,
        ) =>
          String(url) === nativeFile.url
            ? new Response(new Uint8Array(bytes), {
                headers: { "content-type": "image/png" },
              })
            : previousFetch(url, options)) as typeof fetch;
        process.env.DIFY_MODE = "live";
        process.env.DIFY_BASE_URL = "https://offline.invalid/v1";
        let executions = 0;
        try {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the sample.",
              actions: [
                {
                  action: "index",
                  subjects: ["checked", "mixed"].map((name) => ({
                    id: name + "-sample",
                    kind: "style-sample",
                    label: name,
                    pageRole: null,
                  })),
                  artifacts: ["checked", "mixed"].flatMap((name) => [
                    {
                      artifactId: name + "-output",
                      subjectId: name + "-sample",
                      kind: "reference",
                    },
                    {
                      artifactId: name + "-spec",
                      subjectId: name + "-sample",
                      kind: "image-spec",
                    },
                  ]),
                },
              ],
            },
          });
          assert.equal(indexed.refusal, null, brief(indexed));
          const template = (await db.collection("bookletRevisions").findOne({
            productionId: "production",
            artifactId: "sample-spec",
          }))!;
          const style = (await db.collection("bookletRevisions").findOne({
            productionId: "production",
            artifactId: "sample-style",
          }))!;
          // A long specification: the two-item request and its result must fit their caps.
          const spec = revisionV2Schema.parse({
            ...template,
            _id: "checked-spec-revision",
            subjectId: "checked-sample",
            artifactId: "checked-spec",
            content: {
              ...template.content,
              purpose: "Show the selected style. ".repeat(400),
            },
          });
          spec.contentHash = fingerprint(spec.content);
          await db.collection("bookletRevisions").insertOne(spec as never);
          const mixedSpec = {
            ...spec,
            _id: "mixed-spec-revision",
            subjectId: "mixed-sample",
            artifactId: "mixed-spec",
          };
          await db.collection("bookletRevisions").insertOne(mixedSpec as never);
          const extraSpecs: Record<string, any> = {};
          const picture = async (
            fence: number,
            callId: string,
            quality: string,
            name = "checked",
            cited: any[] = [],
            correction: any = null,
            feedback: string | null = null,
            file: typeof nativeFile = nativeFile,
            unstored = false,
          ) => {
            const specification =
              name === "checked"
                ? spec
                : name === "mixed"
                  ? mixedSpec
                  : extraSpecs[name];
            const reply = await exchange({
              fence,
              decision: {
                reason: "Draw the sample.",
                actions: [
                  {
                    action: "service",
                    final: true,
                    contractVersion: 2,
                    invocationId: callId + "-invocation",
                    callId,
                    service: "image-executor",
                    operation: "prepare",
                    intent: feedback ? "revise" : "create",
                    items: [
                      {
                        itemId: "prepare-item",
                        targetId: name + "-sample",
                        ...(feedback ? { feedback } : {}),
                        input: {
                          imageKind: "style-sample",
                          specification: specification.content,
                          style: style.content,
                          settings: {
                            mode: "generate",
                            model: "gpt-image-2.5-sunburst",
                            count: 1,
                            canvas: { width: 8, height: 8 },
                            quality,
                            background: "opaque",
                            format: "png",
                          },
                        },
                      },
                    ],
                    sources: [specification, style, ...cited].map(
                      (row: any) => ({
                        artifactId: row.artifactId,
                        revisionId: row._id,
                        contentHash: row.contentHash,
                        content: row.content,
                      }),
                    ),
                    references: [],
                    constraints: {},
                    registration: {
                      targets: [name + "-output"],
                      ...(correction ? { correction } : {}),
                    },
                  },
                ],
              },
            });
            // #64: the app computes the Prepare itself, so the first exchange replies with the Generate.
            assert.equal(reply.next, "child:image-executor", brief(reply));
            assert.equal(JSON.parse(reply.request).operation, "generate");
            const drawing = reply;
            assert.equal(drawing.next, "child:image-executor", brief(drawing));
            await observe(
              "child-image-executor",
              "checked-" + ++executions,
              JSON.parse(
                runCode(
                  imageCode("generate-result"),
                  { request: drawing.request, files: [file] },
                  30000,
                ).result,
              ),
            );
            // The result is recorded and the Run ends before the exchange that stores it.
            if (unstored) return drawing;
            const reviewing = await exchange({
              fence: drawing.fence,
              childResult: { callId: JSON.parse(drawing.request).callId },
            });
            assert.equal(
              reviewing.next,
              "child:quality-reviewer",
              brief(reviewing),
            );
            return reviewing;
          };
          // Each check's verdict, packed by the reviewer's own code over both items, as the join returns them.
          const checked = (
            request: string,
            dispositions: Record<string, "pass" | "repair">,
          ) =>
            pack("quality-reviewer", request, {
              items: JSON.parse(request).items.map((item: any) => ({
                itemId: item.itemId,
                status: "succeeded",
                limitations: [],
                proposals: [
                  {
                    kind: "assessment",
                    subjectId: item.input.targetIds[0],
                    content: {
                      coverage: {
                        targetIds: item.input.targetIds,
                        referencePositions: item.input.referencePositions,
                      },
                      disposition: dispositions[item.itemId],
                      limitations: [],
                      findings:
                        dispositions[item.itemId] === "repair"
                          ? [
                              {
                                id: "finding-1",
                                classification: "confirmed",
                                criterion: "lettering",
                                targetId: item.input.targetIds[0],
                                expected: "No lettering",
                                observed: "The request asks for a signature",
                                correction:
                                  "Remove the signature from the specification.",
                              },
                            ]
                          : [],
                    },
                  },
                ],
              })),
            });
          const decided = async (
            reviewing: any,
            dispositions: Record<string, "pass" | "repair">,
          ) => {
            const request = JSON.parse(reviewing.request);
            await observe(
              "child-quality-reviewer",
              "checked-" + ++executions,
              checked(reviewing.request, dispositions),
            );
            const back = await exchange({
              fence: reviewing.fence,
              childResult: { callId: request.callId },
            });
            assert.equal(back.next, "decide", brief(back));
            return back;
          };
          const discards = async () => (await production()).discardedImages;
          const output = async () =>
            (await production()).subjects
              .find((s: any) => s.id === "checked-sample")
              .artifacts.find((a: any) => a.id === "checked-output");

          // A failed picture check with a passing request check, or the reverse: neither passing
          // check is recorded, by the chain or by the Manager, so the picture is never accepted.
          const mixed = await picture(
            indexed.fence,
            "mixed-1",
            "high",
            "mixed",
          );
          const mixedReview = JSON.parse(mixed.request);
          const failed = await decided(mixed, {
            review: "repair",
            request: "pass",
          });
          assert.deepEqual(
            failed.outcomes.map((o: any) => o.action + ":" + o.status),
            ["childResult:ok", "chain:record_assessment:ok"],
          );
          assert.deepEqual(
            (
              await db
                .collection("bookletAssessments")
                .find({ callId: mixedReview.callId })
                .toArray()
            ).map((row: any) => [
              row.assessment.disposition,
              row.assessment.requestHash ?? null,
            ]),
            [["repair", null]],
          );
          assert.equal(await discards(), 0);
          // The repository refuses the passing check too, whoever asks for it.
          const forced = await call("booklet_record_assessment_v2", {
            callId: mixedReview.callId,
            itemId: "request",
            fence: failed.fence,
          });
          assert.equal(forced.isError, true, JSON.stringify(forced));
          assert.match(
            JSON.stringify(forced.content),
            /[Bb]oth image checks must pass/,
          );
          const mixedOutput = (await production()).subjects
            .find((s: any) => s.id === "mixed-sample")
            .artifacts.find((a: any) => a.id === "mixed-output");
          const mixedRevision = (await db
            .collection("bookletRevisions")
            .findOne({ _id: mixedOutput.currentRevisionId }))!;
          const mixedAccept = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Accept it anyway.",
              actions: [
                {
                  action: "record_acceptance",
                  revisionId: mixedRevision._id,
                  contentHash: mixedRevision.contentHash,
                  targetIds: ["mixed-output"],
                  assetIds: mixedRevision.assets.map(
                    (asset: any) => asset.assetId,
                  ),
                },
              ],
            },
          });
          assert.equal(
            mixedAccept.refusal?.action,
            "record_acceptance",
            brief(mixedAccept),
          );
          // Only the app asks for the request check, so the Manager cannot add one to count as a discard.
          const sent = await exchange({
            fence: mixedAccept.fence,
            decision: {
              reason: "Check the request.",
              actions: [
                {
                  action: "service",
                  final: true,
                  ...mixedReview,
                  invocationId: "manager-request-check-invocation",
                  callId: "manager-request-check",
                  registration: { targets: ["mixed-output"] },
                },
              ],
            },
          });
          assert.equal(sent.refusal?.action, "service", brief(sent));
          assert.match(
            sent.refusal.reason,
            /only the app asks for a picture's request check/,
          );
          const outside = await call("booklet_begin_work_v2", {
            action: "register",
            fence: sent.fence,
            childRequest: {
              ...mixedReview,
              invocationId: "manager-request-check-invocation",
              callId: "manager-request-check",
            },
          });
          assert.equal(outside.isError, true, JSON.stringify(outside));
          assert.match(
            JSON.stringify(outside.content),
            /only the app asks for a picture's request check/,
          );
          assert.equal(
            await db
              .collection("bookletWork")
              .countDocuments({ callId: "manager-request-check" }),
            0,
          );

          // First picture: two items, the picture first, its exact request second.
          const first = await picture(sent.fence, "checked-1", "high");
          const review = JSON.parse(first.request);
          assert.deepEqual(
            review.items.map((item: any) => item.itemId),
            ["review", "request"],
          );
          assert.deepEqual(withoutFacts(review.constraints), { checks: 2 });
          const generate = (await db.collection("bookletWork").findOne({
            productionId: "production",
            callId: fingerprint(["exchange-generate", "checked-1"]),
          }))!;
          // #64: one exchange stored the app's Prepare and replied with the Generate (two work rows).
          const firstPrepare = (await db
            .collection("bookletWork")
            .findOne({ productionId: "production", callId: "checked-1" }))!;
          assert.equal(firstPrepare.status, "succeeded");
          assert.equal(firstPrepare.category, "nonPaid");
          assert.equal(firstPrepare.resultObservation, undefined);
          assert.match(firstPrepare.evidenceIds[0], /^app-prepare:/);
          assert.deepEqual(
            await db
              .collection("bookletCallOrigins")
              .findOne(
                { callId: "checked-1" },
                { projection: { _id: 0, source: 1, reason: 1, simulated: 1 } },
              ),
            { source: "real", reason: "app-prepare", simulated: false },
          );
          assert.deepEqual(
            (
              await db
                .collection("bookletWork")
                .find({
                  productionId: "production",
                  targetIds: "checked-output",
                  service: "image-executor",
                  callId: { $in: ["checked-1", generate.callId] },
                })
                .toArray()
            )
              .map((row: any) => row.operation)
              .sort(),
            ["generate", "prepare"],
          );
          assert.deepEqual(
            (firstPrepare.resultPayload as any).items[0].prepared,
            (generate.requestPayload as any).items[0].input.prepared,
          );
          assert.deepEqual(
            review.items[1].input.prepared,
            (generate.requestPayload as any).items[0].input.prepared,
          );
          assert.deepEqual(
            omitPrepared(review.items[1].input),
            review.items[0].input,
          );
          assert.ok(
            Buffer.byteLength(first.request) < 256 * 1024 &&
              Buffer.byteLength(JSON.stringify(first)) < limits.toolResultBytes,
          );
          assert.ok(
            Buffer.byteLength(
              JSON.stringify(
                checked(first.request, { review: "pass", request: "pass" }),
              ),
            ) <
              256 * 1024,
          );
          // One reviewer call, recorded as one paid text call.
          assert.equal(
            await db.collection("bookletWork").countDocuments({
              productionId: "production",
              service: "quality-reviewer",
              "reviewScope.targetHash": review.items[0].input.targetHash,
            }),
            1,
          );
          const discarded = await decided(first, {
            review: "pass",
            request: "repair",
          });
          assert.deepEqual(
            discarded.outcomes.map((o: any) => o.action + ":" + o.status),
            [
              "childResult:ok",
              "chain:record_assessment:ok",
              "chain:discard_image:ok",
            ],
          );
          assert.equal(await discards(), 1);
          // A resend replays the receipt and does not count the discard again.
          assert.deepEqual(
            await exchange({
              fence: first.fence,
              childResult: { callId: review.callId },
            }),
            discarded,
          );
          assert.equal(await discards(), 1);
          // Only the request check is recorded, so the discarded version has no passing review.
          const recorded = await db
            .collection("bookletAssessments")
            .find({ callId: review.callId })
            .toArray();
          assert.deepEqual(
            recorded.map((row: any) => [
              row.assessment.mode,
              row.assessment.disposition,
              row.assessment.requestHash,
            ]),
            [["image", "repair", review.items[1].input.prepared.requestHash]],
          );
          const current = await output();
          assert.notEqual(
            current.acceptedRevisionId,
            current.currentRevisionId,
          );
          const revision = (await db
            .collection("bookletRevisions")
            .findOne({ _id: current.currentRevisionId }))!;
          const accept = await exchange({
            fence: discarded.fence,
            decision: {
              reason: "Accept it anyway.",
              actions: [
                {
                  action: "record_acceptance",
                  revisionId: revision._id,
                  contentHash: revision.contentHash,
                  targetIds: ["checked-output"],
                  assetIds: revision.assets.map((asset: any) => asset.assetId),
                },
              ],
            },
          });
          assert.equal(
            accept.refusal?.action,
            "record_acceptance",
            brief(accept),
          );
          assert.doesNotMatch(
            accept.refusal.reason,
            /read_document|read its document/,
          );

          // The replacement is a first attempt: its Generate needs no correction metadata.
          const second = await picture(accept.fence, "checked-2", "medium");
          assert.deepEqual(
            withoutFacts(JSON.parse(second.request).constraints),
            {
              checks: 2,
            },
          );
          const generated = await db.collection("bookletWork").findOne({
            callId: fingerprint(["exchange-generate", "checked-2"]),
          });
          assert.equal(generated!.correction ?? null, null);
          const again = await decided(second, {
            review: "repair",
            request: "repair",
          });
          assert.equal(await discards(), 2);
          assert.equal(
            again.outcomes.filter(
              (o: any) => o.action === "chain:record_assessment",
            ).length,
            1,
          );

          // After two discards the booklet uses one check, and a failing picture is an ordinary failed review.
          // It cites the accepted mixed picture: the review attaches that reference after the
          // picture it judges, and reviews only the picture (real journey 2).
          const third = await picture(
            again.fence,
            "checked-3",
            "low",
            "checked",
            [mixedRevision],
          );
          const single = JSON.parse(third.request);
          assert.deepEqual(
            single.references.map((r: any) => r.assetId).slice(1),
            mixedRevision.assets.map((a: any) => a.assetId),
          );
          assert.deepEqual(single.items[0].input.referencePositions, [0]);
          assert.deepEqual(
            single.items.map((item: any) => item.itemId),
            ["review"],
          );
          assert.deepEqual(withoutFacts(single.constraints), {});
          const passed = await decided(third, { review: "pass" });
          assert.deepEqual(
            passed.outcomes.map((o: any) => o.action + ":" + o.status),
            [
              "childResult:ok",
              "chain:record_assessment:ok",
              "chain:record_acceptance:ok",
            ],
          );
          assert.equal(await discards(), 2);
          const accepted = await output();
          assert.equal(accepted.acceptedRevisionId, accepted.currentRevisionId);
          // The discarded pictures stay ordinary paid image calls, settled as any other.
          assert.equal(
            await db.collection("bookletWork").countDocuments({
              productionId: "production",
              targetIds: "checked-output",
              service: "image-executor",
              operation: "generate",
              category: "paidImage",
            }),
            3,
          );
          // A corrected redraw: the preparation names the mixed picture's confirmed finding,
          // and its chained Generate carries the same correction under the Generate's own
          // task (real journey 2). Its paid call is extra to the later tests' image budget.
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $inc: { "creativeConfigSnapshot.execution.maxImageCalls": 1 } },
            );
          const redraw = await picture(
            await fenceNow(),
            "mixed-2",
            "medium",
            "mixed",
            // The app cites the version the finding was confirmed on (real journey 3).
            [],
            {
              family: "image",
              findingIds: ["finding-1"],
            },
            "Remove the signature.",
          );
          const redrawn = (await db.collection("bookletWork").findOne({
            callId: fingerprint(["exchange-generate", "mixed-2"]),
          }))!;
          assert.deepEqual(redrawn.correction, {
            rootId: fingerprint([
              "production",
              "image-executor",
              "generate",
              ["mixed-output"],
              "platform",
            ]),
            family: "image",
            findingIds: ["finding-1"],
          });
          // Its automatic review judges only the redraw: the cited earlier version (the
          // finding's baseline) is left to the correction review.
          const redrawReview = JSON.parse(redraw.request);
          assert.ok(
            !redrawReview.sources.some(
              (source: any) => source.revisionId === mixedRevision._id,
            ),
          );
          assert.ok(
            !redrawReview.references.some((ref: any) =>
              mixedRevision.assets.some((a: any) => a.assetId === ref.assetId),
            ),
          );
          const afterRedraw = await decided(redraw, {
            review: "pass",
            request: "pass",
          });
          // Only the Generate's chain spends the picture's correction: the preparation's
          // own chain is not listed as "used 1 of 1" (real journey 3).
          const listed: any[] =
            JSON.parse(afterRedraw.context || "{}").corrections ?? [];
          assert.ok(
            !listed.some(
              (chain) =>
                chain.rootId ===
                fingerprint([
                  "production",
                  "image-executor",
                  "prepare",
                  ["mixed-output"],
                  "platform",
                ]),
            ),
            JSON.stringify(listed),
          );
          assert.ok(
            listed.some((chain) => chain.rootId === redrawn.correction.rootId),
            JSON.stringify(listed),
          );

          // checked-output was made from the mixed-output this redraw replaced: until it is
          // revised, the app refuses other work (staging 2026-12-21). The tests after this
          // one draw other pictures, so the redraw's acceptance is set aside here.
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: { "subjects.$[s].artifacts.$[a].acceptedRevisionId": null },
            },
            {
              arrayFilters: [
                { "s.artifacts.id": "mixed-output" },
                { "a.id": "mixed-output" },
              ],
            },
          );

          // A drawn picture lost before it was stored (#64, real journey 4): the Manager can
          // send only a Prepare, which repeats the one that succeeded, so the app draws the
          // failed Generate again from that preparation, once the creator's Continue allowed it.
          const works = db.collection("bookletWork");
          const lostId = fingerprint(["exchange-generate", "checked-3"]);
          const prepareRow = (await works.findOne({
            productionId: "production",
            callId: "checked-3",
          }))!;
          const lostAgain = (callId: string, fence: number, change: any = {}) =>
            exchange({
              fence,
              decision: {
                reason: "Draw the lost picture again.",
                actions: [
                  {
                    ...(prepareRow.requestPayload as any),
                    ...change,
                    action: "service",
                    final: true,
                    invocationId: callId + "-invocation",
                    callId,
                    registration: {
                      targets: prepareRow.targetIds,
                      retryOf: lostId,
                    },
                  },
                ],
              },
            });
          await works.updateOne(
            { productionId: "production", callId: lostId },
            {
              $set: {
                status: "failed",
                retryable: false,
                failureReason: lostPicture.reason,
                // Long enough ago that the retry's backoff has passed.
                updatedAt: new Date(Date.now() - 60_000),
              },
            },
          );
          await works.updateMany(
            {
              productionId: "production",
              service: "image-executor",
              targetIds: prepareRow.targetIds,
              callId: { $ne: lostId },
            },
            { $set: { updatedAt: new Date(Date.now() - 120_000) } },
          );
          // Lost, without the creator's grant: the allowance for a paid picture is used.
          const ungranted = await lostAgain("lost-retry-1", afterRedraw.fence);
          assert.match(
            JSON.stringify(ungranted),
            /retry allowance is exhausted/,
            brief(ungranted),
          );
          // A revision the Manager sends instead is its own new work, not the lost picture's.
          const revised = await lostAgain(
            "lost-retry-revise",
            await fenceNow(),
            {
              intent: "revise",
              items: (prepareRow.requestPayload as any).items.map(
                (item: any) => ({
                  ...item,
                  feedback: "Make the sky brighter.",
                }),
              ),
            },
          );
          assert.ok(
            !revised.outcomes.some((o: any) => o.result?.retryOf === lostId),
            brief(revised),
          );
          await works.deleteMany({ callId: "lost-retry-revise" });
          const retryId = fingerprint(["exchange-generate-retry", lostId]);
          assert.equal(await works.countDocuments({ callId: retryId }), 0);
          await works.updateOne(
            { productionId: "production", callId: lostId },
            {
              $set: {
                retryable: true,
                retryAuthorization: {
                  key: "lost-grant",
                  authorizedAt: new Date(),
                  consumedByCallId: null,
                },
              },
            },
          );
          // Its paid call is extra to the later tests' image budget.
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $inc: { "creativeConfigSnapshot.execution.maxImageCalls": 1 } },
            );
          const drawnAgain = await lostAgain("lost-retry-2", await fenceNow());
          assert.equal(
            drawnAgain.next,
            "child:image-executor",
            brief(drawnAgain),
          );
          assert.equal(JSON.parse(drawnAgain.request).callId, retryId);
          assert.equal(JSON.parse(drawnAgain.request).operation, "generate");
          const retried = (await works.findOne({ callId: retryId }))!;
          assert.equal(retried.retryOf, lostId);
          assert.equal(retried.retryOrdinal, 1);
          assert.equal(
            (await works.findOne({ callId: lostId }))!.retryAuthorization
              .consumedByCallId,
            retryId,
          );
          // The Manager's own Prepare registered nothing.
          assert.equal(
            await works.countDocuments({
              callId: { $in: ["lost-retry-1", "lost-retry-2"] },
            }),
            0,
          );

          // A picture drawn and never stored (#64): the next Run's empty first exchange
          // stores it, or pauses when its download link has expired.
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $inc: {
                "creativeConfigSnapshot.execution.maxImageCalls": 2,
                "creativeConfigSnapshot.styleSamples": 2,
              },
            },
          );
          // Two fresh subjects: the sample above has attempts that block a new one.
          const fresh = ["kept", "lost"];
          const freshIndexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the unstored samples.",
              actions: [
                {
                  action: "index",
                  subjects: fresh.map((name) => ({
                    id: name + "-sample",
                    kind: "style-sample",
                    label: name,
                    pageRole: null,
                  })),
                  artifacts: fresh.flatMap((name) => [
                    {
                      artifactId: name + "-output",
                      subjectId: name + "-sample",
                      kind: "reference",
                    },
                    {
                      artifactId: name + "-spec",
                      subjectId: name + "-sample",
                      kind: "image-spec",
                    },
                  ]),
                },
              ],
            },
          });
          assert.equal(freshIndexed.refusal, null, brief(freshIndexed));
          for (const name of fresh) {
            extraSpecs[name] = {
              ...spec,
              _id: name + "-spec-revision",
              subjectId: name + "-sample",
              artifactId: name + "-spec",
            };
            await db
              .collection("bookletRevisions")
              .insertOne(extraSpecs[name] as never);
          }
          const rowsKnown = (
            await works
              .find({ productionId: "production" }, { projection: { _id: 1 } })
              .toArray()
          ).map((row) => row._id);
          const assetsKnown = (
            await db
              .collection("bookletAssets")
              .find({ productionId: "production" }, { projection: { _id: 1 } })
              .toArray()
          ).map((row) => row._id);
          const originals = () =>
            db
              .collection("bookletAssets")
              .countDocuments({ productionId: "production", state: "ready" });
          // The first exchange of another Run is a new receipt, not a resend.
          const nextRun = async () => {
            // A Continue after a pause clears the pending call the Run left.
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: "production" as never },
                { $set: { "checkpoint.pending": null } },
              );
            await db
              .collection("bookletRepositoryWrites")
              .deleteMany({ productionId: "production" });
            return exchange({});
          };
          const generateOf = (callId: string) =>
            works.findOne({
              productionId: "production",
              callId: fingerprint(["exchange-generate", callId]),
            });
          await picture(
            await fenceNow(),
            "unstored-1",
            "low",
            "kept",
            [],
            null,
            null,
            nativeFile,
            true,
          );
          assert.equal((await generateOf("unstored-1"))!.status, "succeeded");
          const storedBefore = await originals();
          const storing = await nextRun();
          assert.notEqual(storing.next, "pause", brief(storing));
          assert.equal(await originals(), storedBefore + 1, brief(storing));
          assert.equal((await generateOf("unstored-1"))!.status, "succeeded");
          // Already stored: the next empty first exchange stores nothing more and does not pause.
          const repeated = await nextRun();
          assert.notEqual(repeated.next, "pause", brief(repeated));
          assert.doesNotMatch(JSON.stringify(repeated), /retention_failed/);
          assert.equal(await originals(), storedBefore + 1);
          assert.equal((await generateOf("unstored-1"))!.status, "succeeded");

          // The link has expired: the work is recorded as failed and the Run pauses.
          const expiring = randomUUID();
          const expiredFile = {
            ...nativeFile,
            related_id: expiring,
            url: `https://offline.invalid/files/tools/${expiring}.png?timestamp=1&nonce=fixture&sign=fixture`,
          };
          const servedFetch = globalThis.fetch;
          globalThis.fetch = (async (
            url: string | URL | Request,
            options?: RequestInit,
          ) =>
            String(url) === expiredFile.url
              ? new Response("", { status: 403 })
              : servedFetch(url, options)) as typeof fetch;
          await picture(
            await fenceNow(),
            "unstored-2",
            "low",
            "lost",
            [],
            null,
            null,
            expiredFile,
            true,
          );
          const expiredRun = await nextRun();
          assert.match(
            JSON.stringify(expiredRun),
            /retention_failed/,
            brief(expiredRun),
          );
          assert.match(
            JSON.stringify(expiredRun),
            /download link expired before it was stored/,
          );
          const lost = (await generateOf("unstored-2"))!;
          assert.equal(lost.status, "failed");
          assert.equal(lost.failureReason, lostPicture.reason);
          assert.equal(await originals(), storedBefore + 1);
          // Leave the rows and counters as the later tests expect them.
          await works.deleteMany({
            productionId: "production",
            _id: { $nin: rowsKnown },
          });
          await db.collection("bookletAssets").deleteMany({
            productionId: "production",
            _id: { $nin: assetsKnown },
          });
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $inc: { "creativeConfigSnapshot.execution.maxImageCalls": -2 },
            },
          );
        } finally {
          globalThis.fetch = previousFetch;
          if (previousMode === undefined) delete process.env.DIFY_MODE;
          else process.env.DIFY_MODE = previousMode;
          if (previousBase === undefined) delete process.env.DIFY_BASE_URL;
          else process.env.DIFY_BASE_URL = previousBase;
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { imageChecks: 1 } },
            );
        }
      },
    );
    await t.test(
      "several pictures in one decision are drawn one after another; a lost one ends the queue, a stop holds it, and the Manager sends the rest again; a drawn picture is never listed undrawn (K11)",
      async () => {
        await acceptStory();
        const imageGraph = parseYaml(
          readFileSync(
            "docs/features/booklet-generation/workflow-package/image-executor/workflow.yaml",
            "utf8",
          ),
        ).workflow.graph;
        const imageCode = (id: string) =>
          imageGraph.nodes.find((node: any) => node.id === id).data.code;
        const fileFor = (related: string) => ({
          id: "original",
          type: "image",
          transfer_method: "tool_file",
          related_id: related,
          url: `https://offline.invalid/files/tools/${related}.png?timestamp=1&nonce=fixture&sign=fixture`,
        });
        const served = fileFor(randomUUID());
        const expired = fileFor(randomUUID());
        const resized = fileFor(randomUUID());
        const bytes = await sharp({
          create: { width: 8, height: 8, channels: 3, background: "blue" },
        })
          .png()
          .toBuffer();
        // Another size than the prepared canvas: the store refuses to keep it.
        const wrong = await sharp({
          create: { width: 16, height: 16, channels: 3, background: "red" },
        })
          .png()
          .toBuffer();
        const previousFetch = globalThis.fetch;
        const previousMode = process.env.DIFY_MODE,
          previousBase = process.env.DIFY_BASE_URL;
        globalThis.fetch = (async (
          url: string | URL | Request,
          options?: RequestInit,
        ) =>
          String(url) === served.url
            ? new Response(new Uint8Array(bytes), {
                headers: { "content-type": "image/png" },
              })
            : String(url) === resized.url
              ? new Response(new Uint8Array(wrong), {
                  headers: { "content-type": "image/png" },
                })
              : String(url) === expired.url
                ? new Response("", { status: 403 })
                : previousFetch(url, options)) as typeof fetch;
        process.env.DIFY_MODE = "live";
        process.env.DIFY_BASE_URL = "https://offline.invalid/v1";
        const works = db.collection("bookletWork");
        const rowsKnown = (
          await works
            .find({ productionId: "production" }, { projection: { _id: 1 } })
            .toArray()
        ).map((row) => row._id);
        const assetsKnown = (
          await db
            .collection("bookletAssets")
            .find({ productionId: "production" }, { projection: { _id: 1 } })
            .toArray()
        ).map((row) => row._id);
        const before = await production();
        const names = [
          "q1",
          "q2",
          "q3",
          "q4",
          "q5",
          "q6",
          "q7",
          "q8",
          "q9",
          "q10",
          "q11",
        ];
        const budget = exchangeBudget.ms;
        let executions = 0;
        await db.collection("bookletProductions").updateOne(
          { _id: "production" as never },
          {
            $inc: {
              "creativeConfigSnapshot.styleSamples": 11,
              "creativeConfigSnapshot.execution.maxImageCalls": 12,
              "creativeConfigSnapshot.execution.maxTextCalls": 10,
            },
          },
        );
        const checkpoint = async () => (await production()).checkpoint ?? {};
        // The worker's record of a Generate's result, as the image executor returns it.
        const drawn = async (reply: any, file: any) => {
          assert.equal(reply.next, "child:image-executor", brief(reply));
          const request = JSON.parse(reply.request);
          assert.equal(request.operation, "generate");
          await observe(
            "child-image-executor",
            "k11-" + ++executions,
            JSON.parse(
              runCode(
                imageCode("generate-result"),
                { request: reply.request, files: [file] },
                30000,
              ).result,
            ),
          );
          return exchange({
            fence: reply.fence,
            childResult: { callId: request.callId },
          });
        };
        const passed = async (reply: any) => {
          assert.equal(reply.next, "child:quality-reviewer", brief(reply));
          const request = JSON.parse(reply.request);
          await observe(
            "child-quality-reviewer",
            "k11-review-" + ++executions,
            pack("quality-reviewer", reply.request, {
              items: request.items.map((item: any) => ({
                itemId: item.itemId,
                status: "succeeded",
                limitations: [],
                proposals: [
                  {
                    kind: "assessment",
                    subjectId: item.input.targetIds[0],
                    content: {
                      coverage: {
                        targetIds: item.input.targetIds,
                        referencePositions: item.input.referencePositions,
                      },
                      disposition: "pass",
                      limitations: [],
                      findings: [],
                    },
                  },
                ],
              })),
            }),
          );
          return exchange({
            fence: reply.fence,
            childResult: { callId: request.callId },
          });
        };
        const prepare = async (
          callId: string,
          targets: string[],
          pad: (n: number) => string | null = () => null,
        ) =>
          exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Draw the samples.",
              actions: [
                {
                  action: "service",
                  final: true,
                  service: "image-executor",
                  operation: "prepare",
                  callId,
                  items: targets.map((name, n) => ({
                    targetId: name + "-sample",
                    ...(pad(n) ? { input: { note: pad(n) } } : {}),
                  })),
                  // As the Manager sends them: every picture's specification in one list
                  // (staging run 108df0e9).
                  sources: targets.map((name) => name + "-spec"),
                },
              ],
            },
          });
        const generates = (name: string) =>
          works.countDocuments({
            productionId: "production",
            service: "image-executor",
            operation: "generate",
            targetIds: name + "-output",
          });
        try {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the samples.",
              actions: [
                {
                  action: "index",
                  subjects: names.map((name) => ({
                    id: name + "-sample",
                    kind: "style-sample",
                    label: name,
                    pageRole: null,
                  })),
                  artifacts: names.flatMap((name) => [
                    {
                      artifactId: name + "-output",
                      subjectId: name + "-sample",
                      kind: "reference",
                    },
                    {
                      artifactId: name + "-spec",
                      subjectId: name + "-sample",
                      kind: "image-spec",
                    },
                  ]),
                },
              ],
            },
          });
          assert.equal(indexed.refusal, null, brief(indexed));
          // Each sample's specification and the book's style are current revisions, as the
          // fills read them: the Manager names only the subjects.
          const template = (await db.collection("bookletRevisions").findOne({
            productionId: "production",
            artifactId: "sample-spec",
          }))!;
          const style = (await db.collection("bookletRevisions").findOne({
            productionId: "production",
            artifactId: "sample-style",
          }))!;
          const specs = names.map((name) => {
            const row = revisionV2Schema.parse({
              ...template,
              _id: name + "-spec-revision",
              subjectId: name + "-sample",
              artifactId: name + "-spec",
              content: { ...template.content, purpose: "Sample " + name },
            });
            row.contentHash = fingerprint(row.content);
            return row;
          });
          await db.collection("bookletRevisions").insertMany(specs as never);
          const now = await production();
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                subjects: now.subjects.map((subject: any) => ({
                  ...subject,
                  artifacts: subject.artifacts.map((artifact: any) =>
                    artifact.id === "sample-style"
                      ? { ...artifact, currentRevisionId: style._id }
                      : artifact.id.endsWith("-spec") &&
                          names.some((n) => artifact.id === n + "-spec")
                        ? {
                            ...artifact,
                            currentRevisionId: artifact.id + "-revision",
                          }
                        : artifact,
                  ),
                })),
              },
            },
          );
          // 1. Three pictures, one decision: the first is drawn, the others wait in order.
          const sent = await prepare("queue", ["q1", "q2", "q3"]);
          assert.equal(sent.refusal, null, brief(sent));
          assert.equal(
            JSON.parse(sent.request).callId,
            fingerprint(["exchange-generate", "queue"]),
          );
          const queued = (await checkpoint()).pictures;
          assert.deepEqual(queued.current, ["q1-sample"]);
          assert.deepEqual(
            queued.queue.map((args: any) => args.callId),
            ["queue.2", "queue.3"],
          );
          // 2. Its original is stored and reviewed; the pass accepts it and starts the next.
          const second = await passed(await drawn(sent, served));
          assert.ok(
            second.outcomes.some(
              (o: any) => o.action === "chain:record_acceptance",
            ),
            brief(second),
          );
          assert.equal(
            JSON.parse(second.request).callId,
            fingerprint(["exchange-generate", "queue.2"]),
            brief(second),
          );
          assert.deepEqual(
            (await checkpoint()).pictures.queue.map((args: any) => args.callId),
            ["queue.3"],
          );
          assert.equal(
            (await works.findOne({ callId: "queue.2" }))!.operation,
            "prepare",
          );
          // 3. Its download link has expired. A stop first: that exchange takes no step.
          const lostId = JSON.parse(second.request).callId;
          await observe(
            "child-image-executor",
            "k11-" + ++executions,
            JSON.parse(
              runCode(
                imageCode("generate-result"),
                { request: second.request, files: [expired] },
                30000,
              ).result,
            ),
          );
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { stopRequested: { at: new Date(), reason: "change" } } },
            );
          const stopped = await exchange({
            fence: second.fence,
            childResult: { callId: lostId },
          });
          assert.equal(stopped.code, "stop_requested", brief(stopped));
          assert.equal(await works.countDocuments({ callId: "queue.3" }), 0);
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $unset: { stopRequested: "" } },
            );
          // The picture is lost: the queue ends, and the Manager sees what is left.
          const lost = await exchange({
            fence: second.fence,
            childResult: { callId: lostId },
          });
          assert.notEqual(lost.next, "child:image-executor", brief(lost));
          assert.equal(
            (await works.findOne({ callId: lostId }))!.failureReason,
            lostPicture.reason,
          );
          // The lost picture was drawn: it comes back by the lost-picture rule, never as
          // undrawn; only the third, never drawn, is listed.
          const ended = await checkpoint();
          assert.equal(ended.pictures, undefined);
          assert.deepEqual(ended.undrawn, ["q3-sample"]);
          assert.equal(await works.countDocuments({ callId: "queue.3" }), 0);
          // 4. The Manager sends the rest again: the lost picture is drawn again from its
          // preparation (the creator's Continue granted it), and the third waits.
          await works.updateOne(
            { productionId: "production", callId: lostId },
            {
              $set: {
                retryable: true,
                updatedAt: new Date(Date.now() - 60_000),
                retryAuthorization: {
                  key: "k11-grant",
                  authorizedAt: new Date(),
                  consumedByCallId: null,
                },
              },
            },
          );
          await works.updateMany(
            {
              productionId: "production",
              service: "image-executor",
              targetIds: ["q2-output"],
              callId: { $ne: lostId },
            },
            { $set: { updatedAt: new Date(Date.now() - 120_000) } },
          );
          const again = await prepare("queue-again", ["q2", "q3"]);
          assert.equal(again.refusal, null, brief(again));
          assert.equal(
            JSON.parse(again.request).callId,
            fingerprint(["exchange-generate-retry", lostId]),
            brief(again),
          );
          assert.ok(
            again.outcomes.some((o: any) => o.result?.retryOf === lostId),
            brief(again),
          );
          const requeued = await checkpoint();
          assert.equal(requeued.undrawn, undefined);
          assert.deepEqual(
            requeued.pictures.queue.map((args: any) => args.callId),
            ["queue-again.2"],
          );
          // 5. The redraw is accepted, then the third picture, and the queue ends.
          const third = await passed(await drawn(again, served));
          assert.equal(
            JSON.parse(third.request).callId,
            fingerprint(["exchange-generate", "queue-again.2"]),
            brief(third),
          );
          const finished = await passed(await drawn(third, served));
          assert.equal(finished.next, "decide", brief(finished));
          const after = await checkpoint();
          assert.equal(after.pictures, undefined);
          assert.equal(after.undrawn, undefined);
          for (const name of ["q1", "q2", "q3"]) {
            const output = (await production()).subjects
              .flatMap((subject: any) => subject.artifacts)
              .find((artifact: any) => artifact.id === name + "-output");
            assert.ok(output.currentRevisionId, name);
            assert.equal(
              output.acceptedRevisionId,
              output.currentRevisionId,
              name,
            );
          }
          // Each picture kept its own Prepare and Generate rows.
          assert.equal(
            await works.countDocuments({
              productionId: "production",
              service: "image-executor",
              operation: "prepare",
              callId: {
                $in: [
                  "queue",
                  "queue.2",
                  "queue.3",
                  "queue-again",
                  "queue-again.2",
                ],
              },
            }),
            3,
          );
          // 6. More than four pictures in one decision are refused with what to do.
          const many = await prepare("queue-many", [
            "q1",
            "q2",
            "q3",
            "q1",
            "q2",
          ]);
          assert.match(
            String(many.refusal?.reason),
            /^Refused service: Send at most 4 pictures in one prepare/,
            brief(many),
          );
          // 7. A cancellation and an account stop between queued pictures take no step and
          // keep the queue; the time budget then ends it after a saved picture, which is not
          // listed undrawn, and the Manager following the prompt draws only the rest.
          const budgeted = await prepare("queue-budget", ["q4", "q5"]);
          assert.equal(budgeted.refusal, null, brief(budgeted));
          const held = (await checkpoint()).pictures;
          await observe(
            "child-image-executor",
            "k11-" + ++executions,
            JSON.parse(
              runCode(
                imageCode("generate-result"),
                { request: budgeted.request, files: [served] },
                30000,
              ).result,
            ),
          );
          const q4Call = JSON.parse(budgeted.request).callId;
          for (const reason of ["run", "account"]) {
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: "production" as never },
                { $set: { stopRequested: { at: new Date(), reason } } },
              );
            const stop = await exchange({
              fence: budgeted.fence,
              childResult: { callId: q4Call },
            });
            assert.equal(stop.code, "stop_requested", brief(stop));
            if (reason === "account")
              assert.match(stop.reason, /^This account can't continue/);
            assert.deepEqual((await checkpoint()).pictures, held);
            assert.equal(
              await works.countDocuments({ callId: "queue-budget.2" }),
              0,
            );
          }
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $unset: { stopRequested: "" } },
            );
          exchangeBudget.ms = 0;
          const saved = await exchange({
            fence: budgeted.fence,
            childResult: { callId: q4Call },
          }).finally(() => (exchangeBudget.ms = budget));
          assert.equal(saved.next, "decide", brief(saved));
          const q4 = (await production()).subjects
            .flatMap((subject: any) => subject.artifacts)
            .find((artifact: any) => artifact.id === "q4-output");
          assert.ok(q4.currentRevisionId, "the drawn picture is saved");
          const afterBudget = await checkpoint();
          assert.equal(afterBudget.pictures, undefined);
          assert.deepEqual(afterBudget.undrawn, ["q5-sample"]);
          // Named by its artifact, as the Manager did on staging, it still leaves the list (#455).
          const rest = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Draw the rest.",
              actions: [
                {
                  action: "service",
                  final: true,
                  service: "image-executor",
                  operation: "prepare",
                  callId: "queue-budget-rest",
                  items: [{ targetId: "q5-output" }],
                  sources: ["q5-spec"],
                },
              ],
            },
          });
          assert.equal(rest.refusal, null, brief(rest));
          assert.equal(JSON.parse(rest.request).operation, "generate");
          assert.equal((await checkpoint()).undrawn, undefined);
          assert.deepEqual(
            [await generates("q4"), await generates("q5")],
            [1, 1],
          );
          await passed(await drawn(rest, served));
          // 7b. A picture that is already saved is never listed undrawn (#455, staging
          // 2026-12-31: the app listed finished pictures, the Manager sent them again and
          // the book paused). q4 is saved and q5 accepted.
          const resend = async (
            callId: string,
            targets: string[],
            undrawn: string[] | null,
            extra: Record<string, unknown> = {},
            feedback?: string,
          ) => {
            // Each case stands alone: three refusals in a row would pause the book.
            await db.collection("bookletProductions").updateOne(
              { _id: "production" as never },
              {
                $unset: {
                  "checkpoint.refusals": "",
                  "checkpoint.lastResult": "",
                  ...(undrawn ? {} : { "checkpoint.undrawn": "" }),
                },
                ...(undrawn ? { $set: { "checkpoint.undrawn": undrawn } } : {}),
              },
            );
            const reply = await exchange({
              fence: await fenceNow(),
              decision: {
                reason: "Draw the samples.",
                actions: [
                  {
                    action: "service",
                    final: true,
                    service: "image-executor",
                    operation: "prepare",
                    callId,
                    ...extra,
                    items: targets.map((targetId) => ({
                      targetId,
                      ...(feedback ? { feedback } : {}),
                    })),
                    sources: [],
                  },
                ],
              },
            });
            assert.ok(reply.refusal, brief(reply));
            return {
              reason: String(reply.refusal.reason),
              undrawn: (await checkpoint()).undrawn,
            };
          };
          const both = ["q4-sample", "q5-sample"];
          const revise = { intent: "revise" };
          // Sent again as new work, together or alone, by subject or artifact ID; a list
          // left stale by an earlier version clears.
          assert.equal(
            (await resend("done-both", both, null)).undrawn,
            undefined,
          );
          assert.equal(
            (await resend("done-stale", both, both)).undrawn,
            undefined,
          );
          assert.deepEqual(
            (await resend("done-one", ["q4-output"], both)).undrawn,
            ["q5-sample"],
          );
          // Sent to be made again and refused for its form: still to draw.
          const formless = await resend("again-formless", both, null, revise);
          assert.match(formless.reason, /feedback/);
          assert.deepEqual(formless.undrawn, both);
          // Sent to be made again when that is already done and accepted: finished.
          const made = await resend(
            "again-made",
            ["q5-sample"],
            ["q5-sample"],
            revise,
            "Make it brighter.",
          );
          assert.match(made.reason, /already made this/);
          assert.equal(made.undrawn, undefined);
          assert.deepEqual(
            [await generates("q4"), await generates("q5")],
            [1, 1],
          );
          // 8. A queue over its bound is refused before anything runs; a queue of four stays
          // inside the 64 KiB checkpoint: one shared copy of the prepare and each waiting item.
          const oversized = await prepare(
            "queue-oversized",
            ["q6", "q7", "q10", "q11"],
            (n) => (n ? "note ".repeat(1200) : null),
          );
          assert.match(
            String(oversized.refusal?.reason),
            /Send fewer or shorter pictures in this prepare/,
            brief(oversized),
          );
          assert.equal(
            await works.countDocuments({ callId: /^queue-oversized/ }),
            0,
          );
          const big = (n: number) => (n ? "note ".repeat(900) : null);
          const four = await prepare(
            "queue-four",
            ["q6", "q7", "q10", "q11"],
            big,
          );
          assert.equal(four.refusal, null, brief(four));
          const stored = await production();
          const queue = stored.checkpoint.pictures;
          assert.deepEqual(
            queue.queue.map((entry: any) => [entry.callId, entry.items.length]),
            [
              ["queue-four.2", 1],
              ["queue-four.3", 1],
              ["queue-four.4", 1],
            ],
          );
          assert.equal(queue.shared.items, undefined);
          assert.ok(
            Buffer.byteLength(JSON.stringify(stored.checkpoint)) < 64 * 1024,
          );
          // 9. Another Run ends the queue: the drawn picture goes on, the rest are listed.
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { "checkpoint.pictures.runId": "another-run" } },
            );
          const q6 = await drawn(four, served);
          const moved = await checkpoint();
          assert.equal(moved.pictures, undefined);
          assert.deepEqual(moved.undrawn, [
            "q7-sample",
            "q10-sample",
            "q11-sample",
          ]);
          // The Manager never reads the queue itself, only what is left undrawn.
          const view = JSON.parse(q6.context || "{}").checkpoint ?? {};
          assert.equal(view.pictures, undefined);
          await passed(q6);
          assert.equal(await generates("q6"), 1);
          // 9b. A queued picture its dispatch refuses (here the style stage locks after the
          // first is drawn): the accepted picture stays accepted and its review is recorded
          // once; only the next picture is refused, and it and the rest are listed undrawn
          // beside the earlier ones (K11 review F1).
          const capped = await prepare("queue-capped", ["q8", "q9"]);
          assert.equal(capped.refusal, null, brief(capped));
          const q8Review = await drawn(capped, served);
          const locks = (await production()).stageLocks;
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                "stageLocks.style": {
                  operationId: "k11-style-lock",
                  lockedAt: new Date(),
                  sourceRevisionIds: [],
                },
              },
            },
          );
          const ceilinged = await passed(q8Review).finally(() =>
            db
              .collection("bookletProductions")
              .updateOne(
                { _id: "production" as never },
                { $set: { stageLocks: locks } },
              ),
          );
          const tally = (action: string, status?: string) =>
            ceilinged.outcomes.filter(
              (o: any) =>
                o.action === action && (!status || o.status === status),
            ).length;
          assert.deepEqual(
            [
              tally("chain:record_assessment"),
              tally("chain:record_acceptance"),
              tally("chain:image-executor", "refused"),
            ],
            [1, 1, 1],
            brief(ceilinged),
          );
          assert.match(
            String(ceilinged.refusal?.reason),
            /style/,
            brief(ceilinged),
          );
          const q8 = (await production()).subjects
            .flatMap((subject: any) => subject.artifacts)
            .find((artifact: any) => artifact.id === "q8-output");
          assert.ok(q8.currentRevisionId, brief(ceilinged));
          assert.equal(q8.acceptedRevisionId, q8.currentRevisionId);
          const capEnded = await checkpoint();
          assert.equal(capEnded.pictures, undefined);
          assert.deepEqual(capEnded.undrawn, [
            "q7-sample",
            "q10-sample",
            "q11-sample",
            "q9-sample",
          ]);
          assert.equal(await generates("q9"), 0);
          // 9c. A single prepare refused by its fill keeps its picture listed undrawn: it
          // leaves the list only once its step passes the guard (K11 review F5).
          const unfilled = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Draw the sample.",
              actions: [
                {
                  action: "service",
                  final: true,
                  service: "image-executor",
                  operation: "prepare",
                  callId: "single-unfilled",
                  items: [{ targetId: "q9-sample" }],
                  sources: ["no-such-artifact"],
                },
              ],
            },
          });
          assert.notEqual(unfilled.refusal, null, brief(unfilled));
          assert.deepEqual((await checkpoint()).undrawn, [
            "q7-sample",
            "q10-sample",
            "q11-sample",
            "q9-sample",
          ]);
          // 10. A picture the store refuses to keep pauses mid-queue: it is drawn, so only the
          // pictures after it are listed, beside the earlier ones not sent again.
          const failing = await prepare("queue-kept", ["q7", "q10"]);
          assert.equal(failing.refusal, null, brief(failing));
          assert.deepEqual((await checkpoint()).undrawn, [
            "q11-sample",
            "q9-sample",
          ]);
          const refusedKeep = await drawn(failing, resized);
          assert.equal(
            refusedKeep.code,
            "retention_failed",
            brief(refusedKeep),
          );
          const kept = await checkpoint();
          assert.equal(kept.pictures, undefined);
          assert.deepEqual(kept.undrawn, [
            "q11-sample",
            "q9-sample",
            "q10-sample",
          ]);
          assert.equal(await generates("q7"), 1);
          // 11. A result a LATER Run takes up: the review of the picture before is accepted,
          // but the queue belongs to the Run that sent it, so the next picture is neither
          // filled, registered nor dispatched, and it is listed undrawn.
          const later = await prepare("queue-later", ["q10", "q11"]);
          assert.equal(later.refusal, null, brief(later));
          const laterReview = await drawn(later, served);
          assert.ok(
            (await checkpoint()).pictures,
            "the queue still waits for the review",
          );
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { "checkpoint.pictures.runId": "an-earlier-run" } },
            );
          const generatesBefore = await works.countDocuments({
            productionId: "production",
            service: "image-executor",
            operation: "generate",
          });
          const taken = await passed(laterReview);
          assert.ok(
            taken.outcomes.some(
              (o: any) => o.action === "chain:record_acceptance",
            ),
            brief(taken),
          );
          assert.notEqual(taken.next, "child:image-executor", brief(taken));
          assert.equal(
            await works.countDocuments({ callId: /^queue-later\.2/ }),
            0,
          );
          assert.equal(await generates("q11"), 0);
          assert.equal(
            await works.countDocuments({
              productionId: "production",
              service: "image-executor",
              operation: "generate",
            }),
            generatesBefore,
          );
          const laterEnded = await checkpoint();
          assert.equal(laterEnded.pictures, undefined);
          assert.ok(
            (laterEnded.undrawn ?? []).includes("q11-sample"),
            JSON.stringify(laterEnded.undrawn),
          );
          // 12. Paid image calls at the book's bound while text work is still allowed: a
          // picture pauses on its own gate and names the usage bound, which the book page
          // turns into the limit message (no Continue that meets the same gate).
          const paidImages = await works.countDocuments({
            productionId: "production",
            category: "paidImage",
          });
          const allowed = JSON.parse(
            (await exchange({ fence: await fenceNow() })).context ?? "{}",
          );
          assert.equal(allowed.usage?.canDispatchImage, true);
          assert.equal(allowed.usage?.imageReason, undefined);
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                "creativeConfigSnapshot.execution.maxImageCalls": paidImages,
              },
            },
          );
          const walled = await prepare("queue-walled", ["q9"]);
          assert.equal(walled.next, "pause", brief(walled));
          assert.equal(walled.code, "usage_gate", brief(walled));
          const walledOutcome = JSON.parse(walled.result);
          assert.equal(walledOutcome.code, "usage_gate");
          assert.match(
            String(walledOutcome.reason),
            /\(production_usage_bound_reached\)/,
          );
          assert.equal(
            usageReasonFromOutcome(walledOutcome),
            "production_usage_bound_reached",
          );
          assert.equal(
            pauseMessageFor({
              code: walledOutcome.code,
              usageReason: usageReasonFromOutcome(walledOutcome),
            }),
            "book-limit",
          );
          assert.equal(await generates("q9"), 0);
          // The creator's text carries no raw usage token (K1).
          assert.ok(
            !/_bound_reached|ai_modes/.test(JSON.parse(walled.view).text),
            walled.view,
          );
        } finally {
          exchangeBudget.ms = budget;
          globalThis.fetch = previousFetch;
          if (previousMode === undefined) delete process.env.DIFY_MODE;
          else process.env.DIFY_MODE = previousMode;
          if (previousBase === undefined) delete process.env.DIFY_BASE_URL;
          else process.env.DIFY_BASE_URL = previousBase;
          await works.deleteMany({
            productionId: "production",
            _id: { $nin: rowsKnown },
          });
          await db.collection("bookletAssets").deleteMany({
            productionId: "production",
            _id: { $nin: assetsKnown },
          });
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                subjects: before.subjects,
                creativeConfigSnapshot: before.creativeConfigSnapshot,
                "checkpoint.pending": null,
              },
              $unset: {
                stopRequested: "",
                usage: "",
                "checkpoint.pictures": "",
                "checkpoint.undrawn": "",
              },
            },
          );
        }
      },
    );
    await t.test(
      "a page is prepared beside its speaker's stored reference, cited as a source; an original past 8 MiB is neither sent nor cited (K10)",
      async () => {
        await acceptStory();
        const previousMode = process.env.DIFY_MODE,
          previousBase = process.env.DIFY_BASE_URL;
        process.env.DIFY_MODE = "live";
        process.env.DIFY_BASE_URL = "https://offline.invalid/v1";
        const works = db.collection("bookletWork");
        const revisions = db.collection("bookletRevisions");
        const assets = db.collection("bookletAssets");
        const before = await production();
        const rowsKnown = (
          await works
            .find({ productionId: "production" }, { projection: { _id: 1 } })
            .toArray()
        ).map((row) => row._id);
        const assetId = fingerprint(["k10-nour-original"]);
        const sha256 = fingerprint(["k10-nour-bytes"]);
        const inserted: string[] = [];
        try {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the page.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "k10-page",
                      kind: "page",
                      label: "Page",
                      pageRole: "story",
                    },
                    {
                      id: "k10-nour",
                      kind: "character",
                      label: "Nour",
                      pageRole: null,
                    },
                  ],
                  artifacts: [
                    {
                      artifactId: "k10-page-spec",
                      subjectId: "k10-page",
                      kind: "page-spec",
                    },
                    {
                      artifactId: "k10-page-image",
                      subjectId: "k10-page",
                      kind: "page-image",
                    },
                    {
                      artifactId: "k10-nour-reference",
                      subjectId: "k10-nour",
                      kind: "reference",
                    },
                    {
                      artifactId: "k10-layout",
                      subjectId: "book-subject",
                      kind: "book-layout",
                    },
                  ],
                },
              ],
            },
          });
          assert.equal(indexed.refusal, null, brief(indexed));
          const canvas = (await production()).creativeConfigSnapshot.canvas;
          // The page's lettering names Nour as its speaker.
          const panel = {
            id: "p1",
            noText: false,
            lettering: [
              {
                textId: "k10-text",
                kind: "speech",
                text: "Hi",
                start: 0,
                end: 2,
                speaker: "k10-nour",
              },
            ],
          };
          const template = (await revisions.findOne({
            productionId: "production",
            artifactId: "sample-spec",
          }))!;
          const style = (await revisions.findOne({
            productionId: "production",
            artifactId: "sample-style",
          }))!;
          const revisionOf = (
            id: string,
            artifactId: string,
            subjectId: string,
            content: Record<string, unknown>,
            assetsOf: { assetId: string; sha256: string }[] = [],
          ) => {
            const row = revisionV2Schema.parse({
              ...template,
              _id: id,
              artifactId,
              subjectId,
              kind: content.kind,
              content,
              assets: assetsOf,
            }) as any;
            row.contentHash = fingerprint(row.content);
            return row;
          };
          const rows = [
            revisionOf("k10-spec-revision", "k10-page-spec", "k10-page", {
              kind: "page-spec",
              pageId: "k10-page",
              panels: [panel],
            }),
            revisionOf("k10-layout-revision", "k10-layout", "book-subject", {
              kind: "book-layout",
              canvas: { width: canvas.width, height: canvas.height },
              direction: "ltr",
              pages: [{ id: "k10-page", role: "story", panels: [panel] }],
            }),
            revisionOf(
              "k10-reference-revision",
              "k10-nour-reference",
              "k10-nour",
              { kind: "reference", asset: { assetId, sha256 } },
              [{ assetId, sha256 }],
            ),
          ];
          await revisions.insertMany(rows as never);
          inserted.push(...rows.map((row) => row._id));
          await assets.insertOne({
            _id: assetId as never,
            ownerId: "owner",
            productionId: "production",
            state: "ready",
            originalAssetId: null,
            sha256,
            bytes: 1234,
            mimeType: "image/png",
            attachments: ["k10-reference-revision"],
          });
          const current: Record<string, string> = {
            "k10-page-spec": "k10-spec-revision",
            "k10-layout": "k10-layout-revision",
            "k10-nour-reference": "k10-reference-revision",
            "sample-style": String(style._id),
          };
          const now = await production();
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              $set: {
                subjects: now.subjects.map((subject: any) => ({
                  ...subject,
                  artifacts: subject.artifacts.map((artifact: any) =>
                    current[artifact.id]
                      ? { ...artifact, currentRevisionId: current[artifact.id] }
                      : artifact,
                  ),
                })),
                "checkpoint.pending": null,
              },
            },
          );
          const draw = (callId: string) =>
            fenceNow().then((fence) =>
              exchange({
                fence,
                decision: {
                  reason: "Draw the page.",
                  actions: [
                    {
                      action: "service",
                      final: true,
                      service: "image-executor",
                      operation: "prepare",
                      callId,
                      items: [{ targetId: "k10-page" }],
                      sources: [],
                    },
                  ],
                },
              }),
            );
          // Each Prepare starts afresh: the one before it is not a correction to make.
          const forget = async () => {
            await works.deleteMany({
              productionId: "production",
              _id: { $nin: rowsKnown },
            });
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: "production" as never },
                { $set: { "checkpoint.pending": null }, $unset: { usage: "" } },
              );
          };
          const prepared = async (callId: string) =>
            (await works.findOne({ productionId: "production", callId }))!
              .requestPayload as any;
          // The speaker's reference is added, cited, and the drawing is an edit of it.
          const drawn = await draw("k10-draw");
          assert.equal(drawn.refusal, null, brief(drawn));
          const first = await prepared("k10-draw");
          assert.deepEqual(
            first.references.map((r: any) => [r.assetId, r.sha256]),
            [[assetId, sha256]],
          );
          assert.ok(
            first.sources.some(
              (s: any) => s.artifactId === "k10-nour-reference",
            ),
          );
          assert.equal(first.items[0].input.settings.mode, "edit");
          // An original past the transfer is left out and not cited: the page is generated.
          await assets.updateOne(
            { _id: assetId as never },
            { $set: { bytes: 9 * 1024 * 1024 } },
          );
          await forget();
          const bare = await draw("k10-draw-large");
          assert.equal(bare.refusal, null, brief(bare));
          const second = await prepared("k10-draw-large");
          assert.deepEqual(second.references, []);
          assert.ok(
            !second.sources.some(
              (s: any) => s.artifactId === "k10-nour-reference",
            ),
          );
          assert.equal(second.items[0].input.settings.mode, "generate");
          // The Manager's own citation of it is refused with what to do, never trimmed.
          await forget();
          const cited = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Draw the page beside Nour.",
              actions: [
                {
                  action: "service",
                  final: true,
                  service: "image-executor",
                  operation: "prepare",
                  callId: "k10-draw-cited",
                  items: [{ targetId: "k10-page" }],
                  sources: ["k10-nour-reference"],
                },
              ],
            },
          });
          assert.match(
            String(cited.refusal?.reason),
            /Send fewer reference pictures for this page/,
            brief(cited),
          );
        } finally {
          if (previousMode === undefined) delete process.env.DIFY_MODE;
          else process.env.DIFY_MODE = previousMode;
          if (previousBase === undefined) delete process.env.DIFY_BASE_URL;
          else process.env.DIFY_BASE_URL = previousBase;
          await works.deleteMany({
            productionId: "production",
            _id: { $nin: rowsKnown },
          });
          await revisions.deleteMany({ _id: { $in: inserted as never[] } });
          await assets.deleteOne({ _id: assetId as never });
          await db.collection("bookletProductions").updateOne(
            { _id: "production" as never },
            {
              // A page's Generate locks the style and reference stages.
              $set: {
                subjects: before.subjects,
                stageLocks: before.stageLocks,
                "checkpoint.pending": null,
              },
              $unset: { usage: "" },
            },
          );
        }
      },
    );
    await t.test(
      "with imageChecks 1, a picture's work, usage and Run records are today's",
      async () => {
        await acceptStory();
        await db
          .collection("bookletSettings")
          .updateOne(
            { _id: "ai-modes" as never },
            { $set: { text: "fake", image: "fake" } },
          );
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $inc: { "creativeConfigSnapshot.styleSamples": 3 } },
          );
        const template = (await db
          .collection("bookletRevisions")
          .findOne({ productionId: "production", artifactId: "sample-spec" }))!;
        const style = (await db.collection("bookletRevisions").findOne({
          productionId: "production",
          artifactId: "sample-style",
        }))!;
        const usage = async () =>
          Object.fromEntries(
            (
              await db
                .collection("bookletWork")
                .aggregate([
                  { $match: { productionId: "production" } },
                  { $group: { _id: "$category", n: { $sum: 1 } } },
                ])
                .toArray()
            ).map((row: any) => [row._id, row.n]),
          );
        // One Fake picture for `name`; returns its records with identities removed.
        const draw = async (name: string) => {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: name,
                      kind: "style-sample",
                      label: name,
                      pageRole: null,
                    },
                  ],
                  artifacts: [
                    {
                      artifactId: name + "-output",
                      subjectId: name,
                      kind: "reference",
                    },
                    {
                      artifactId: name + "-spec",
                      subjectId: name,
                      kind: "image-spec",
                    },
                  ],
                },
              ],
            },
          });
          const spec = revisionV2Schema.parse({
            ...template,
            _id: name + "-spec-revision",
            subjectId: name,
            artifactId: name + "-spec",
          });
          await db.collection("bookletRevisions").insertOne(spec as never);
          const before = await usage();
          const reply = await exchange({
            fence: indexed.fence,
            decision: {
              reason: "Draw.",
              actions: [
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: name + "-invocation",
                  callId: name + "-prepare",
                  service: "image-executor",
                  operation: "prepare",
                  intent: "create",
                  items: [
                    {
                      itemId: "prepare-item",
                      targetId: name,
                      input: {
                        imageKind: "style-sample",
                        specification: spec.content,
                        style: style.content,
                        settings: {
                          mode: "generate",
                          model: "gpt-image-2.5-sunburst",
                          count: 1,
                          canvas: { width: 8, height: 8 },
                          quality: "high",
                          background: "opaque",
                          format: "png",
                        },
                      },
                    },
                  ],
                  sources: [spec, style].map((row: any) => ({
                    artifactId: row.artifactId,
                    revisionId: row._id,
                    contentHash: row.contentHash,
                    content: row.content,
                  })),
                  references: [],
                  constraints: {},
                  registration: { targets: [name + "-output"] },
                },
              ],
            },
          });
          // #64: the first exchange computed the Prepare and finished the Fake picture.
          const drawn = reply;
          const after = await usage();
          const rows = await db
            .collection("bookletWork")
            .find({ productionId: "production", targetIds: name + "-output" })
            .sort({ createdAt: 1 })
            .toArray();
          const strip = (value: unknown) =>
            JSON.parse(JSON.stringify(value).replaceAll(name, "NAME"));
          return {
            outcomes: drawn.outcomes.map((o: any) => o.action + ":" + o.status),
            next: drawn.next,
            usage: Object.fromEntries(
              Object.keys(after).map((k) => [k, after[k] - (before[k] ?? 0)]),
            ),
            work: rows.map((row: any) =>
              strip({
                service: row.service,
                operation: row.operation,
                category: row.category,
                status: row.status,
                retryOrdinal: row.retryOrdinal,
                correction: row.correction ?? null,
                items: row.requestPayload.items.map((i: any) => i.itemId),
                constraints: withoutFacts(row.requestPayload.constraints),
                targetIds: row.targetIds,
              }),
            ),
            assessments: (
              await db
                .collection("bookletAssessments")
                .find({ "assessment.coverage.targetIds": name + "-output" })
                .toArray()
            ).map((row: any) => [
              row.assessment.mode,
              row.assessment.disposition,
              row.assessment.requestHash,
            ]),
            discarded: (await production()).discardedImages,
            job: strip(
              omitVolatile(
                (await db
                  .collection("aiJobs")
                  .findOne({ _id: "run" as never }))!,
              ),
            ),
          };
        };
        try {
          const missing = await draw("checks-missing");
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { imageChecks: 1 } },
            );
          const one = await draw("checks-one");
          assert.deepEqual(one, missing);
          assert.deepEqual(
            missing.work.map(
              (w: any) => w.service + ":" + w.operation + ":" + w.items.length,
            ),
            [
              "image-executor:prepare:1",
              "image-executor:generate:1",
              "quality-reviewer:image:1",
            ],
          );
          assert.deepEqual(missing.assessments, [["image", "pass", null]]);
          // Under Fake, two checks also pass together and the picture is accepted (the test
          // before this one used both discards).
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { imageChecks: 2, discardedImages: 0 } },
            );
          const two = await draw("checks-two");
          const review = two.work.find(
            (w: any) => w.service === "quality-reviewer",
          );
          assert.deepEqual(review.items, ["review", "request"]);
          assert.deepEqual(withoutFacts(review.constraints), { checks: 2 });
          assert.equal(two.assessments.length, 2);
          assert.ok(
            two.assessments.every(
              (row: any) => row[0] === "image" && row[1] === "pass",
            ),
          );
          assert.equal(
            two.assessments.filter((row: any) => row[2] !== null).length,
            1,
          );
          assert.ok(
            two.outcomes.includes("chain:record_acceptance:ok"),
            JSON.stringify(two.outcomes),
          );
          assert.equal(two.discarded, 0);
        } finally {
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "ai-modes" as never },
              { $set: { text: "real", image: "real" } },
            );
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { imageChecks: 1 } },
            );
        }
      },
    );
    await t.test(
      "after a stopped step, Continue dispatches its retry under a new callId; a breaker hold keeps it for a recall (#64, checkpoint 7)",
      async () => {
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        // Earlier tests locked the story; this one writes it again, then restores the lock.
        const locks = (await production()).stageLocks;
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { "stageLocks.story": null } },
          );
        const limits = {
          imageStepSeconds: 300,
          otherStepSeconds: 180,
          stoppedStepRetries: 1,
          stopBreakerPerHour: 5,
          stoppedStepsWarn: 0,
        };
        const breaker = (stopBreakerPerHour: number) =>
          db.collection("baseSettings").updateOne(
            { _id: "base" as never },
            {
              $set: {
                settings: {
                  ...bootstrapSettings(),
                  runs: { ...bootstrapSettings().runs, stopBreakerPerHour },
                },
              },
            },
            { upsert: true },
          );
        const sent = await exchange({
          fence: await fenceNow(),
          decision: {
            reason: "Draft.",
            actions: [write("call-stopped", true)],
          },
        });
        assert.equal(sent.next, "child:manuscript", brief(sent));
        // The specialist started over three minutes ago: the worker stops the step.
        await db.collection("bookletWork").updateOne(
          { callId: "call-stopped" },
          {
            $set: {
              nodeExecutionId: "stopped-node",
              nodeStartedAt: new Date(Date.now() - 181_000),
            },
          },
        );
        // The worker following the Run holds its lease.
        await db.collection("aiJobs").updateOne(
          { _id: "run" as never },
          {
            $set: {
              lease: "stop-lease",
              leaseUntil: new Date(Date.now() + 60_000),
            },
          },
        );
        const job = (await db
          .collection<AiJob>("aiJobs")
          .findOne({ _id: "run" }))!;
        assert.equal(await checkBookletSteps(db, job, limits), true);
        const stopped = (await db
          .collection("bookletWork")
          .findOne({ callId: "call-stopped" }))!;
        assert.equal(stopped.status, "failed");
        assert.equal(stopped.retryable, true);
        // Continue starts a new Run; the fixture reuses its Run, released again.
        assert.equal(
          (await db.collection<AiJob>("aiJobs").findOne({ _id: "run" }))!
            .stopReason,
          "step-limit",
        );
        await db.collection("aiJobs").updateOne(
          { _id: "run" as never },
          {
            $set: { cancelRequested: false },
            $unset: { stopReason: "", lease: "", leaseUntil: "" },
          },
        );
        const retry = {
          ...write("call-stopped-2", true),
          registration: { targets: ["story"], retryOf: "call-stopped" },
        };
        try {
          // One stop in the last hour reaches a threshold of 1: the retry is registered and held.
          await breaker(1);
          const held = await exchange({
            fence: await fenceNow(),
            decision: { reason: "Retry the draft.", actions: [retry] },
          });
          assert.equal(held.next, "pause", brief(held));
          assert.equal(held.code, "stopped_step_retries_on_hold");
          assert.equal(
            (await db
              .collection("bookletWork")
              .findOne({ callId: "call-stopped-2" }))!.status,
            "registered",
          );
          assert.equal(
            await db
              .collection("runtimeLogs")
              .countDocuments({ event: "booklet-step-retried" }),
            0,
          );
          // Below the threshold, the next Continue recalls the same registered retry and dispatches it,
          // while the first call's end is still unknown.
          await breaker(5);
          const go = await exchange({
            fence: await fenceNow(),
            decision: { reason: "Retry the draft.", actions: [retry] },
          });
          assert.equal(go.next, "child:manuscript", brief(go));
          const dispatched = (await db
            .collection("bookletWork")
            .findOne({ callId: "call-stopped-2" }))!;
          assert.equal(dispatched.status, "dispatching");
          assert.equal(dispatched.retryOf, "call-stopped");
          assert.equal(dispatched.retryOrdinal, 1);
          assert.equal(
            await db.collection("bookletWork").countDocuments({
              productionId: "production",
              retryOf: "call-stopped",
            }),
            1,
          );
          assert.equal(
            (await db
              .collection("bookletWork")
              .findOne({ callId: "call-stopped" }))!.stop.end,
            undefined,
          );
          // The retried record is written after the commit.
          for (
            let i = 0;
            i < 50 &&
            !(await db
              .collection("runtimeLogs")
              .countDocuments({ event: "booklet-step-retried" }));
            i++
          )
            await new Promise((resolve) => setTimeout(resolve, 20));
          // Once only. Its fields are checked in booklet-step-limits: this fixture's production ID is
          // not a 64-hex ID, so the record policy leaves the step fields out here.
          assert.equal(
            await db
              .collection("runtimeLogs")
              .countDocuments({ event: "booklet-step-retried" }),
            1,
          );
        } finally {
          await db
            .collection("baseSettings")
            .deleteOne({ _id: "base" as never });
          await db.collection("aiJobs").updateOne(
            { _id: "run" as never },
            {
              $set: { cancelRequested: false },
              $unset: { stopReason: "", lease: "", leaseUntil: "" },
            },
          );
          await db.collection("bookletWork").deleteMany({
            productionId: "production",
            callId: { $in: ["call-stopped", "call-stopped-2"] },
          });
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { stageLocks: locks } },
            );
        }
      },
    );
    await t.test(
      "a refused registration repeated unchanged pauses, as revision 29 does; service names a specialist",
      async () => {
        // A subject with nothing to write: the app finds no target to register (P1a).
        const unwritten = write("call-unregistered", true);
        const bad = {
          ...unwritten,
          items: [{ ...unwritten.items[0], targetId: "no-such-subject" }],
          registration: {},
        };
        const first = await exchange({
          fence: await fenceNow(),
          decision: { reason: "Write.", actions: [bad] },
        });
        assert.equal(first.refusal?.action, "service", brief(first));
        assert.match(first.refusal.reason, /no target \(book manuscript\)/);
        // Already-saved unrelated work must not appear as standIn latest after a refusal (#271).
        assert.equal(JSON.parse(first.context).latest, null);
        // Refused before it is registered, so it is recorded under the service.
        assert.equal(
          (await production()).checkpoint.refusals.at(-1).action,
          "manuscript",
        );
        const second = await exchange({
          fence: first.fence,
          decision: { reason: "Write.", actions: [bad] },
        });
        assert.equal(second.next, "pause", brief(second));
        assert.equal(second.code, "app_refused");
        // An app refusal of the registration is recorded under the guard's begin_work.
        const unknown = {
          ...write("call-unknown-target", true),
          registration: { targets: ["no-such-artifact"] },
        };
        const third = await exchange({
          fence: second.fence,
          decision: { reason: "Write.", actions: [unknown] },
        });
        assert.equal(third.refusal?.action, "service", brief(third));
        assert.equal(
          (await production()).checkpoint.refusals.at(-1).action,
          "begin_work",
        );
        const fourth = await exchange({
          fence: third.fence,
          decision: { reason: "Write.", actions: [unknown] },
        });
        assert.equal(fourth.next, "pause", brief(fourth));
        assert.equal(fourth.code, "app_refused");
        const wrong = await exchange({
          fence: fourth.fence,
          decision: {
            reason: "Index via service.",
            actions: [{ ...write("call-wrong", true), service: "index" }],
          },
        });
        assert.equal(wrong.refusal?.action, "service", brief(wrong));
        assert.match(wrong.refusal.reason, /Name a specialist in service/);
        assert.equal(
          await db
            .collection("bookletWork")
            .countDocuments({ callId: "call-wrong" }),
          0,
        );
      },
    );
    await t.test(
      "a reply over toolResultBytes pauses with the fence it carries",
      async () => {
        const fence = await fenceNow();
        const small = mcpLimitsSchema.parse({
          ...limits,
          toolResultBytes: 4096,
        });
        const result = await call(
          "booklet_exchange_v2",
          { fence },
          runToken,
          small,
        );
        assert.notEqual(result.isError, true);
        assert.equal(result.structuredContent.next, "pause");
        assert.equal(result.structuredContent.code, "reply_too_large");
        assert.equal(
          result.structuredContent.fence,
          (await production()).fenceCounter,
        );
        // The response holds the structured content twice: it is bounded by responseBytes too.
        const tight = mcpLimitsSchema.parse({
          ...limits,
          toolResultBytes: 20000,
          responseBytes: 25000,
        });
        const twice = await call(
          "booklet_exchange_v2",
          { fence: await fenceNow() },
          runToken,
          tight,
        );
        assert.notEqual(
          twice.isError,
          true,
          JSON.stringify(twice).slice(0, 500),
        );
        assert.equal(twice.structuredContent.code, "reply_too_large");
      },
    );
    await t.test(
      "a dispatch whose reply is over the limit commits nothing, and Continue dispatches it once",
      async () => {
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        // Earlier tests locked the story; this one writes it again, then restores the lock.
        const locks = (await production()).stageLocks;
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { "stageLocks.story": null } },
          );
        const fence = await fenceNow();
        // A long instruction: the child reply, which carries no context, is about 4 KB.
        const long = {
          ...write("call-oversize", true),
          items: [
            {
              itemId: "item-1",
              targetId: "book-subject",
              input: { instruction: "Write the story. ".repeat(200) },
            },
          ],
        };
        const decision = { reason: "Write.", actions: [long] };
        const small = mcpLimitsSchema.parse({
          ...limits,
          toolResultBytes: 2048,
        });
        const before = (await production()).checkpoint;
        const paused = (
          await call(
            "booklet_exchange_v2",
            { fence, decision },
            runToken,
            small,
          )
        ).structuredContent;
        assert.equal(paused.next, "pause", brief(paused));
        assert.equal(paused.code, "reply_too_large");
        // Its size is known before the commit, so nothing is committed: no work row, no
        // pending call and the same fence. Once committed, the row would wait in dispatching
        // for a child Dify never ran, and a new Run could neither dispatch nor replace it.
        assert.equal(paused.fence, fence);
        assert.equal(await fenceNow(), fence);
        assert.equal(
          await db
            .collection("bookletWork")
            .countDocuments({ callId: "call-oversize" }),
          0,
        );
        assert.deepEqual((await production()).checkpoint, before);
        // Continue: a new Run of the same booklet, under the owner's raised limits.
        const nextToken = "y".repeat(43);
        const job = (await db
          .collection<AiJob>("aiJobs")
          .findOne({ _id: "run" }))!;
        await db.collection("aiJobs").insertOne({
          ...job,
          _id: "run-continued",
          runId: "native-run-continued",
        } as never);
        await db.collection("runCapabilities").insertOne({
          _id: sha(nextToken) as never,
          uid: "owner",
          jobId: "run-continued",
          clientId: "fixture",
          operations: bookletMcpToolsV2.map((tool) => tool.name),
          expiresAt: new Date(Date.now() + 300000),
        });
        await db
          .collection("consumptionWorkflows")
          .updateOne(
            { _id: "flow" as never },
            { $set: { jobId: "run-continued" } },
          );
        try {
          const resume = async (request: unknown) => {
            const result = await call(
              "booklet_exchange_v2",
              request,
              nextToken,
            );
            assert.notEqual(result.isError, true, JSON.stringify(result));
            return result.structuredContent;
          };
          const first = await resume({});
          assert.equal(first.next, "decide", brief(first));
          // The Manager sends the same step again: it is registered and dispatched once, in this Run.
          const request = { fence: first.fence, decision };
          const sent = await resume(request);
          assert.equal(sent.next, "child:manuscript", brief(sent));
          assert.equal(JSON.parse(sent.request).callId, "call-oversize");
          const rows = await db
            .collection("bookletWork")
            .find({ productionId: "production", callId: "call-oversize" })
            .toArray();
          assert.deepEqual(
            rows.map((row) => [row.status, row.runId]),
            [["dispatching", "run-continued"]],
          );
          assert.equal(
            (await production()).checkpoint.pending.callId,
            "call-oversize",
          );
          // A resend replays the reply and authorizes nothing again.
          assert.deepEqual(await resume(request), sent);
          assert.deepEqual(
            await db
              .collection("bookletWork")
              .find({ callId: "call-oversize" })
              .toArray(),
            rows,
          );
        } finally {
          await db
            .collection("consumptionWorkflows")
            .updateOne({ _id: "flow" as never }, { $set: { jobId: "run" } });
          await db
            .collection("runCapabilities")
            .deleteOne({ _id: sha(nextToken) as never });
          await db
            .collection("aiJobs")
            .deleteOne({ _id: "run-continued" as never });
          await db.collection("bookletWork").deleteMany({
            productionId: "production",
            callId: "call-oversize",
          });
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { stageLocks: locks } },
            );
        }
      },
    );
    await t.test(
      "a review the app would dispatch over the limit rolls back with its result's save; the next Run saves the result",
      async () => {
        await db
          .collection("bookletWork")
          .deleteMany({ productionId: "production", service: "manuscript" });
        const locks = (await production()).stageLocks;
        // The review the next Run's first exchange dispatches counts against the call bound of
        // the tests after this one: leave the rows as they were found.
        const known = (
          await db
            .collection("bookletWork")
            .find({ productionId: "production" }, { projection: { _id: 1 } })
            .toArray()
        ).map((row) => row._id);
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $set: { "stageLocks.story": null } },
          );
        const nextToken = "z".repeat(43);
        try {
          const sent = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Write.",
              actions: [write("call-chained", true)],
            },
          });
          assert.equal(sent.next, "child:manuscript", brief(sent));
          await observe(
            "child-manuscript",
            "chained-execution",
            story(sent.request, "A chained story"),
          );
          const revision = (await production()).subjects[0].artifacts[0]
            .currentRevisionId;
          const reviews = () =>
            db.collection("bookletWork").countDocuments({
              productionId: "production",
              service: "quality-reviewer",
            });
          const reviewsBefore = await reviews();
          // The result's exchange saves the story and builds its review: a reply of about 1.7 KB.
          const small = mcpLimitsSchema.parse({
            ...limits,
            toolResultBytes: 1100,
          });
          const paused = (
            await call(
              "booklet_exchange_v2",
              { fence: sent.fence, childResult: { callId: "call-chained" } },
              runToken,
              small,
            )
          ).structuredContent;
          assert.equal(paused.code, "reply_too_large", brief(paused));
          // All of it rolls back: no review, no saved revision, the result still pending, the same fence.
          assert.equal(paused.fence, sent.fence);
          assert.equal(await fenceNow(), sent.fence);
          assert.equal(await reviews(), reviewsBefore);
          assert.equal(
            (await production()).subjects[0].artifacts[0].currentRevisionId,
            revision,
          );
          assert.equal(
            (await production()).checkpoint.pending.callId,
            "call-chained",
          );
          assert.equal(
            (await db
              .collection("bookletWork")
              .findOne({ callId: "call-chained" }))!.status,
            "succeeded",
          );
          // Continue: the new Run sends no childResult. The recorded result is in its context,
          // as for a Run that ended before its result's exchange, and the Manager saves it.
          const job = (await db
            .collection<AiJob>("aiJobs")
            .findOne({ _id: "run" }))!;
          await db.collection("aiJobs").insertOne({
            ...job,
            _id: "run-chained",
            runId: "native-run-chained",
          } as never);
          await db.collection("runCapabilities").insertOne({
            _id: sha(nextToken) as never,
            uid: "owner",
            jobId: "run-chained",
            clientId: "fixture",
            operations: bookletMcpToolsV2.map((tool) => tool.name),
            expiresAt: new Date(Date.now() + 300000),
          });
          await db
            .collection("consumptionWorkflows")
            .updateOne(
              { _id: "flow" as never },
              { $set: { jobId: "run-chained" } },
            );
          const resume = async (request: unknown) => {
            const result = await call(
              "booklet_exchange_v2",
              request,
              nextToken,
            );
            assert.notEqual(result.isError, true, JSON.stringify(result));
            return result.structuredContent;
          };
          // The empty first exchange takes up the recorded result: it saves the story and
          // dispatches its review, as the result's own exchange would have.
          const first = await resume({});
          assert.equal(first.next, "child:quality-reviewer", brief(first));
          assert.deepEqual(
            first.outcomes.map((o: any) => o.action + ":" + o.status),
            [
              "childResult:ok",
              "chain:save_revision:ok",
              "chain:quality-reviewer:ok",
            ],
            brief(first),
          );
          assert.notEqual(
            (await production()).subjects[0].artifacts[0].currentRevisionId,
            revision,
          );
        } finally {
          await db
            .collection("consumptionWorkflows")
            .updateOne({ _id: "flow" as never }, { $set: { jobId: "run" } });
          await db
            .collection("runCapabilities")
            .deleteOne({ _id: sha(nextToken) as never });
          await db
            .collection("aiJobs")
            .deleteOne({ _id: "run-chained" as never });
          await db
            .collection("bookletWork")
            .deleteMany({ productionId: "production", _id: { $nin: known } });
          await db
            .collection("bookletProductions")
            .updateOne(
              { _id: "production" as never },
              { $set: { stageLocks: locks } },
            );
        }
      },
    );
    await t.test(
      "a chained review is sized with the outcomes before it, so one over the limit is not dispatched",
      async () => {
        await acceptStory();
        // A real picture whose first original download fails: its result's exchange ends to store the
        // original, and a second step in the same call saves it and dispatches its review.
        await db
          .collection("bookletProductions")
          .updateOne(
            { _id: "production" as never },
            { $inc: { "creativeConfigSnapshot.styleSamples": 1 } },
          );
        const imageGraph = parseYaml(
          readFileSync(
            "docs/features/booklet-generation/workflow-package/image-executor/workflow.yaml",
            "utf8",
          ),
        ).workflow.graph;
        const imageCode = (id: string) =>
          imageGraph.nodes.find((node: any) => node.id === id).data.code;
        const related = randomUUID();
        const nativeFile = {
          id: "original",
          type: "image",
          transfer_method: "tool_file",
          related_id: related,
          url: `https://offline.invalid/files/tools/${related}.png?timestamp=1&nonce=fixture&sign=fixture`,
        };
        const bytes = await sharp({
          create: { width: 8, height: 8, channels: 3, background: "blue" },
        })
          .png()
          .toBuffer();
        const previousFetch = globalThis.fetch;
        const previousMode = process.env.DIFY_MODE,
          previousBase = process.env.DIFY_BASE_URL;
        let downloads = 0;
        globalThis.fetch = (async (
          url: string | URL | Request,
          options?: RequestInit,
        ) =>
          String(url) !== nativeFile.url
            ? previousFetch(url, options)
            : ++downloads === 1
              ? new Response("busy", { status: 503 })
              : new Response(new Uint8Array(bytes), {
                  headers: { "content-type": "image/png" },
                })) as typeof fetch;
        process.env.DIFY_MODE = "live";
        process.env.DIFY_BASE_URL = "https://offline.invalid/v1";
        try {
          const indexed = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index the sample.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "sized-sample",
                      kind: "style-sample",
                      label: "Sized",
                      pageRole: null,
                    },
                  ],
                  artifacts: [
                    {
                      artifactId: "sized-output",
                      subjectId: "sized-sample",
                      kind: "reference",
                    },
                    {
                      artifactId: "sized-spec",
                      subjectId: "sized-sample",
                      kind: "image-spec",
                    },
                  ],
                },
              ],
            },
          });
          assert.equal(indexed.refusal, null, brief(indexed));
          const template = (await db.collection("bookletRevisions").findOne({
            productionId: "production",
            artifactId: "sample-spec",
          }))!;
          const style = (await db.collection("bookletRevisions").findOne({
            productionId: "production",
            artifactId: "sample-style",
          }))!;
          const spec: any = {
            ...template,
            _id: "sized-spec-revision",
            subjectId: "sized-sample",
            artifactId: "sized-spec",
          };
          await db.collection("bookletRevisions").insertOne(spec as never);
          const prepare = await exchange({
            fence: indexed.fence,
            decision: {
              reason: "Draw the sample.",
              actions: [
                {
                  action: "service",
                  final: true,
                  contractVersion: 2,
                  invocationId: "sized-invocation",
                  callId: "sized-prepare",
                  service: "image-executor",
                  operation: "prepare",
                  intent: "create",
                  items: [
                    {
                      itemId: "prepare-item",
                      targetId: "sized-sample",
                      input: {
                        imageKind: "style-sample",
                        specification: spec.content,
                        style: style.content,
                        settings: {
                          mode: "generate",
                          model: "gpt-image-2.5-sunburst",
                          count: 1,
                          canvas: { width: 8, height: 8 },
                          quality: "high",
                          background: "opaque",
                          format: "png",
                        },
                      },
                    },
                  ],
                  sources: [spec, style].map((row: any) => ({
                    artifactId: row.artifactId,
                    revisionId: row._id,
                    contentHash: row.contentHash,
                    content: row.content,
                  })),
                  references: [],
                  constraints: {},
                  registration: { targets: ["sized-output"] },
                },
              ],
            },
          });
          // #64: the first exchange computed the Prepare and replies with the Generate.
          const drawing = prepare;
          assert.equal(drawing.next, "child:image-executor", brief(drawing));
          await observe(
            "child-image-executor",
            "sized-generate-execution",
            JSON.parse(
              runCode(
                imageCode("generate-result"),
                { request: drawing.request, files: [nativeFile] },
                30000,
              ).result,
            ),
          );
          const request = {
            fence: drawing.fence,
            childResult: { callId: JSON.parse(drawing.request).callId },
          };
          const reviews = () =>
            db.collection("bookletWork").countDocuments({
              productionId: "production",
              service: "quality-reviewer",
              targetIds: "sized-output",
            });
          // The first step commits (it stores nothing it cannot repeat); the second step's review
          // reply is over the limit and rolls back. The pause names the size of the whole reply.
          const tiny = await call(
            "booklet_exchange_v2",
            request,
            runToken,
            mcpLimitsSchema.parse({ ...limits, toolResultBytes: 1100 }),
          );
          assert.equal(
            tiny.structuredContent.code,
            "reply_too_large",
            JSON.stringify(tiny).slice(0, 600),
          );
          const whole = Number(
            /reply \((\d+) bytes\)/.exec(tiny.structuredContent.reason)![1],
          );
          assert.equal(downloads, 2);
          assert.equal(await reviews(), 0);
          // One byte under that: the second step alone fits, the reply with the first step's
          // outcomes does not. Nothing is dispatched for a child the Manager never runs.
          const under = await call(
            "booklet_exchange_v2",
            request,
            runToken,
            mcpLimitsSchema.parse({ ...limits, toolResultBytes: whole - 1 }),
          );
          assert.equal(
            under.structuredContent.code,
            "reply_too_large",
            JSON.stringify(under).slice(0, 600),
          );
          assert.equal(await reviews(), 0);
          // Under the raised limit the same request replays the first step and dispatches the review once,
          // in a reply of exactly the size the pause named.
          const sent = await call("booklet_exchange_v2", request, runToken);
          const reply = sent.structuredContent;
          assert.equal(reply.next, "child:quality-reviewer", brief(reply));
          assert.deepEqual(
            reply.outcomes.map((o: any) => o.action),
            [
              "childResult",
              "childResult",
              "chain:save_revision",
              "chain:quality-reviewer",
            ],
          );
          const pictures = sent.content
            .filter((block: any) => block.type === "image")
            .reduce(
              (sum: number, block: any) => sum + block.data.length + 64,
              0,
            );
          assert.equal(
            Buffer.byteLength(JSON.stringify(reply)) + pictures,
            whole,
          );
          assert.equal(await reviews(), 1);
          assert.equal(
            (await db.collection("bookletWork").findOne({
              productionId: "production",
              service: "quality-reviewer",
              targetIds: "sized-output",
            }))!.status,
            "dispatching",
          );
        } finally {
          globalThis.fetch = previousFetch;
          if (previousMode === undefined) delete process.env.DIFY_MODE;
          else process.env.DIFY_MODE = previousMode;
          if (previousBase === undefined) delete process.env.DIFY_BASE_URL;
          else process.env.DIFY_BASE_URL = previousBase;
        }
      },
    );
    await t.test(
      "an error inside the app rolls back and still replies with a next",
      async () => {
        const fence = await fenceNow();
        const admin = client.db("admin");
        await admin.command({
          configureFailPoint: "failCommand",
          mode: { times: 1 },
          data: {
            failCommands: ["insert", "bulkWrite"],
            errorCode: 2,
            errorLabels: [],
          },
        });
        try {
          const reply = await exchange({
            fence,
            decision: {
              reason: "Index.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "rolled-back",
                      kind: "character",
                      label: "Rolled back",
                      pageRole: null,
                    },
                  ],
                  artifacts: [],
                },
              ],
            },
          });
          assert.equal(reply.next, "pause", brief(reply));
          assert.equal(reply.code, "app_error");
          assert.equal(reply.fence, fence);
        } finally {
          await admin.command({
            configureFailPoint: "failCommand",
            mode: "off",
          });
        }
        const after = await production();
        assert.equal(after.fenceCounter, fence);
        assert.ok(
          !after.subjects.some((subject: any) => subject.id === "rolled-back"),
        );
      },
    );
    await t.test(
      "package 0.4.0's inputs: carry, the decision beside it, the activation gate and the model setting",
      async () => {
        // The graph sends the app-authored carry as the request and the decide node's actions_json beside it.
        const graph = async (carry: string, extra: Record<string, string>) => {
          const result = await call(
            "booklet_exchange_v2",
            JSON.parse(carry),
            runToken,
            limits,
            { executionReady: "true", ...extra },
          );
          assert.notEqual(result.isError, true, JSON.stringify(result));
          return result.structuredContent;
        };
        const start = await graph(
          JSON.stringify({ fence: await fenceNow() }),
          {},
        );
        assert.deepEqual(JSON.parse(start.carry), { fence: start.fence });
        assert.equal(start.result, "");
        const indexed = await graph(start.carry, {
          reason: "Add a place.",
          decision: JSON.stringify([
            {
              action: "index",
              subjects: [
                {
                  id: "graph-place",
                  kind: "location",
                  label: "Graph place",
                  pageRole: null,
                },
              ],
              artifacts: [],
            },
          ]),
        });
        assert.deepEqual(
          indexed.outcomes.map((o: any) => o.status),
          ["ok"],
          brief(indexed),
        );
        assert.equal(indexed.next, "decide");
        assert.deepEqual(JSON.parse(indexed.carry), { fence: indexed.fence });
        // An unreadable actions_json is refused back to the strong model, not paused.
        const unreadable = await graph(indexed.carry, {
          reason: "Oops.",
          decision: '{"action": "index"',
        });
        assert.equal(unreadable.refusal?.action, "decision", brief(unreadable));
        assert.match(
          unreadable.refusal.reason,
          /Send actions_json as a JSON list/,
        );
        assert.equal(unreadable.next, "decide-strong");
        assert.equal(unreadable.fence, indexed.fence + 1);
        // A decision on an answer the app never recorded is not applied.
        const wait = exchangeResultWait.answerMs;
        exchangeResultWait.answerMs = 200;
        try {
          const unanswered = await graph(
            JSON.stringify({
              humanResponse: { requestId: "never-asked" },
              fence: unreadable.fence,
            }),
            {
              reason: "They said yes.",
              decision: JSON.stringify([{ action: "pause" }]),
            },
          );
          assert.equal(
            unanswered.refusal?.action,
            "decision",
            brief(unanswered),
          );
          assert.match(
            unanswered.refusal.reason,
            /no answer to it is recorded/,
          );
          assert.deepEqual(
            unanswered.outcomes.map((o: any) => o.status),
            ["skipped"],
          );
          assert.equal(unanswered.next, "decide-strong");
          // Two decisions in one exchange are not read.
          const twice = await call(
            "booklet_exchange_v2",
            {
              fence: unanswered.fence,
              decision: { actions: [{ action: "pause" }] },
            },
            runToken,
            limits,
            { decision: JSON.stringify([{ action: "pause" }]) },
          );
          assert.equal(twice.structuredContent.code, "invalid_request");
          // The strong setting names decide-strong; the reply's model follows it.
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "manager-model" as never },
              { $set: { value: "strong" } },
            );
          const strong = await graph(unanswered.carry, {});
          assert.equal(strong.next, "decide-strong");
          assert.equal(strong.model, "strong");
          await db
            .collection("bookletSettings")
            .updateOne(
              { _id: "manager-model" as never },
              { $set: { value: "fast" } },
            );
          // execution_ready other than "true" pauses before any decision, as revision 29's facts node.
          const gated = await graph(strong.carry, { executionReady: "false" });
          assert.equal(gated.next, "pause");
          assert.equal(gated.code, "usage_gate");
          assert.equal(gated.carry, "");
          assert.deepEqual(JSON.parse(gated.result), {
            status: "partial",
            reason: "activation_or_usage_or_cancellation_gate",
            checkpointVersion: JSON.parse(strong.context).checkpointVersion + 1,
          });
          // K1: a gate the usage itself closed carries its reason as data and no raw token in
          // the creator's text; the page then shows the limit message with no Continue.
          const limitId = (await production())._id;
          const priorUsage = (await production()).usage;
          // The totals the exchange checks its limits against (D21), seeded past a bound.
          const seed = (value: { managerTurns: number; steps: number }) =>
            db.collection("bookletProductions").updateOne(
              { _id: limitId },
              {
                $set: {
                  usage: {
                    textCalls: 0,
                    imageCalls: 0,
                    nonPaidCalls: 0,
                    unresolved: 0,
                    active: 0,
                    elapsedMs: null,
                    cost: {
                      subtotal: "0",
                      unknownRecords: 0,
                      otherCurrencyRecords: 0,
                    },
                    readAt: new Date(),
                    ...value,
                  },
                },
              },
            );
          try {
            // Manager turns are counted from work rows, not the seeded totals; that reason is
            // covered by the page-progress table test.
            for (const [value, reason] of [
              [
                { managerTurns: 0, steps: 100000 },
                "production_usage_bound_reached",
              ],
            ] as const) {
              await seed(value);
              const spent = await graph(
                JSON.stringify({ fence: await fenceNow() }),
                {},
              );
              assert.equal(spent.next, "pause", brief(spent));
              assert.equal(spent.code, "usage_gate", brief(spent));
              const outcome = JSON.parse(spent.result);
              assert.equal(outcome.code, "usage_gate");
              assert.equal(outcome.usageReason, reason);
              const text = JSON.parse(spent.view).text as string;
              assert.ok(!/_bound_reached|ai_modes/.test(text), text);
              const message = pauseMessageFor({
                code: outcome.code,
                usageReason: usageReasonFromOutcome(outcome),
              });
              assert.equal(message, "book-limit");
            }
          } finally {
            await db
              .collection("bookletProductions")
              .updateOne(
                { _id: limitId },
                priorUsage === undefined
                  ? { $unset: { usage: "" } }
                  : { $set: { usage: priorUsage } },
              );
          }
          // The execution_ready gate (above) names no usage reason.
          assert.equal(JSON.parse(gated.result).usageReason, undefined);
          // A pause carries revision 29's pause outcome for the finish node.
          const paused = await graph(
            gated.carry || JSON.stringify({ fence: gated.fence }),
            {
              reason: "Stop.",
              decision: JSON.stringify([
                { action: "pause", reason: "Waiting for the creator." },
              ]),
            },
          );
          assert.equal(paused.next, "pause", brief(paused));
          assert.equal(JSON.parse(paused.result).status, "partial");
          assert.equal(paused.carry, "");
          // Answers the app cannot read save nothing: after eight, the next one stops the Run
          // as the guard stops any other steps without progress (#271).
          const idle = (await production()).checkpoint.idle ?? 0;
          let answer: any;
          let sent = 0;
          do
            answer = await graph(JSON.stringify({ fence: await fenceNow() }), {
              reason: "Cut short.",
              decision: '[{"action":"pause"',
            });
          while (++sent < 12 && answer.next !== "pause");
          assert.equal(sent, 9 - idle, brief(answer));
          assert.equal(answer.code, "loop_guard");
          assert.match(JSON.parse(answer.view).text, /made no progress/);
          // Continue starts counting again.
          const resumed = await graph(
            JSON.stringify({ fence: await fenceNow() }),
            { reason: "Cut short.", decision: '[{"action":"pause"' },
          );
          assert.equal(resumed.next, "decide-strong", brief(resumed));
        } finally {
          exchangeResultWait.answerMs = wait;
        }
      },
    );
    await t.test(
      "an exchange leaves an expired hold alone; the next wallet operation releases it (#64 R2 3a)",
      async () => {
        // A hold made a day ago has expired; no exchange action moves credits.
        const { reservationId } = await reserveCredits(
          db,
          { uid: "owner", authTime: 1 },
          "expired-hold",
          5,
          { now: new Date(Date.now() - 86400000) },
        );
        const hold = () =>
          db
            .collection("creditReservations")
            .findOne({ _id: reservationId as never });
        const wallet = () =>
          db.collection("creditWallets").findOne({ _id: "owner" as never });
        const before = await wallet();
        assert.equal(before!.reserved, 5);
        try {
          const reply = await exchange({
            fence: await fenceNow(),
            decision: {
              reason: "Index.",
              actions: [
                {
                  action: "index",
                  subjects: [
                    {
                      id: "hold-check",
                      kind: "character",
                      label: "Hold check",
                      pageRole: null,
                    },
                  ],
                  artifacts: [],
                },
              ],
            },
          });
          assert.equal(reply.refusal, null, JSON.stringify(reply.refusal));
          // The exchange neither swept the hold nor wrote the wallet.
          assert.equal((await hold())!.status, "active");
          assert.deepEqual(await wallet(), before);
          // The next real settlement still releases it.
          const after = await readWallet(db, "owner");
          assert.equal((await hold())!.status, "expired");
          assert.equal(after.reserved, 0);
        } finally {
          await db
            .collection("bookletProductions")
            .updateOne({ _id: "production" as never }, {
              $pull: { subjects: { id: "hold-check" } },
            } as never);
        }
      },
    );
    await t.test(
      "the Manager's context: excerpts, no hashes, a neutral audience and no saved result; trimmed to the cap in order (#64 P1b)",
      async () => {
        const story = (await production()).subjects
          .flatMap((subject: any) => subject.artifacts)
          .find((artifact: any) => artifact.id === "story");
        const revisions = db.collection("bookletRevisions");
        const row = (await revisions.findOne({
          _id: story.currentRevisionId,
        }))!;
        const productions = db.collection("bookletProductions");
        const storedBrief = (await production()).brief;
        // A large manuscript, with multi-byte characters across the 1 KiB cut.
        const padded = { ...row.content, probe: "\u00e9\u4e16".repeat(5000) };
        await revisions.updateOne(
          { _id: row._id },
          { $set: { content: padded } },
        );
        await productions.updateOne(
          { _id: "production" as never },
          { $set: { "brief.audience": "Not stated" } },
        );
        try {
          // Each look refuses a different acceptance: a repeat would pause instead.
          const body = (fence: number, revisionId: string) => ({
            fence,
            decision: {
              reason: "Look at the context.",
              actions: [
                {
                  action: "record_acceptance",
                  revisionId,
                  targetIds: ["story"],
                  assetIds: [],
                },
              ],
            },
          });
          const look = async (revisionId: string) => {
            const reply = await exchange(body(await fenceNow(), revisionId));
            assert.equal(reply.refusal?.action, "record_acceptance");
            return reply;
          };
          const reply = await look("missing-revision");
          const context = JSON.parse(reply.context);
          assert.equal(context.contextTrimmed, undefined);
          assert.ok(Buffer.byteLength(reply.context) <= contextLimits.total);
          assert.equal(context.production.brief.audience, "Not stated");
          // No hash, binding, fence or document handle; each revision once, in sources.
          assert.doesNotMatch(
            JSON.stringify({ ...context, latest: null }),
            /"(contentHash|sha256|fence|policyBinding|reviewerBinding|suiteBinding|[a-zA-Z]*Document)"/,
          );
          assert.deepEqual(
            context.sources.find((s: any) => s.artifactId === "story"),
            { artifactId: "story", revisionId: row._id },
          );
          const entry = context.contents.story;
          const text = JSON.stringify(padded);
          assert.deepEqual(Object.keys(entry).sort(), [
            "bytes",
            "excerpt",
            "kind",
          ]);
          assert.equal(entry.kind, row.kind);
          assert.equal(entry.bytes, Buffer.byteLength(text));
          assert.ok(Buffer.byteLength(entry.excerpt) <= 1024);
          assert.ok(Buffer.byteLength(entry.excerpt) > 1000);
          assert.ok(text.startsWith(entry.excerpt));
          assert.ok(!entry.excerpt.includes("\ufffd"), "cut on a character");
          // Whatever work is latest: sent whole only while its proposal is unsaved.
          if (context.latest) {
            const current = (await production()).subjects
              .flatMap((subject: any) => subject.artifacts)
              .map((artifact: any) => artifact.currentRevisionId);
            const saved = Boolean(
              await revisions.findOne({
                _id: { $in: current },
                "provenance.operationId": context.latest.callId,
              }),
            );
            assert.equal(context.latest.saved === true, saved);
            if (saved) assert.ok(!("result" in context.latest));
          }
          // Over the cap, the excerpts are cut, then dropped; facts are never trimmed.
          const total = contextLimits.total;
          contextLimits.total = 2 * 1024;
          let capped: any;
          try {
            capped = JSON.parse((await look("missing-revision-2")).context);
          } finally {
            contextLimits.total = total;
          }
          assert.deepEqual(capped.contextTrimmed.slice(0, 2), [
            "excerpts-cut",
            "excerpts-dropped",
          ]);
          assert.equal(capped.contextOverCap, true);
          assert.deepEqual(Object.keys(capped.contents.story).sort(), [
            "bytes",
            "kind",
          ]);
          for (const fact of ["usage", "state", "index", "work", "sources"])
            assert.deepEqual(capped[fact], context[fact], fact);
        } finally {
          await revisions.replaceOne({ _id: row._id }, row);
          await productions.updateOne(
            { _id: "production" as never },
            { $set: { brief: storedBrief } },
          );
        }
      },
    );
    // Pages composed before the app added the manuscript cite the layout alone (staging
    // 2026-12-24, compose-pages-2): the layout holds the manuscript's words.
    for (const from of ["manuscript", "layout"] as const)
      await t.test(
        `a page plan made from the ${from} and stopped over locked wording gets one fresh review that knows the lock, and is then accepted (#251, Book C)`,
        async () => {
          await acceptStory();
          const productions = db.collection("bookletProductions");
          const revisions = db.collection("bookletRevisions");
          const works = db.collection("bookletWork");
          const assessments = db.collection("bookletAssessments");
          const before = await production();
          const idsOf = async (name: string) =>
            (
              await db
                .collection(name)
                .find(
                  { productionId: "production" },
                  { projection: { _id: 1 } },
                )
                .toArray()
            ).map((row) => row._id);
          const worksKnown = await idsOf("bookletWork");
          const assessmentsKnown = await idsOf("bookletAssessments");
          const set = (fields: Record<string, unknown>) =>
            productions.updateOne(
              { _id: "production" as never },
              { $set: fields },
            );
          const context = async () => {
            const result = await call("booklet_context_v2", {});
            assert.notEqual(result.isError, true, JSON.stringify(result));
            return result.structuredContent.result;
          };
          const specArtifact = async () =>
            (await production()).subjects
              .flatMap((subject: any) => subject.artifacts)
              .find((artifact: any) => artifact.id === "lock-page-spec");
          const specId = "lock-page-spec-revision";
          const layoutId = "lock-layout-revision";
          try {
            const book = before.subjects.find(
              (subject: any) => subject.id === "book-subject",
            );
            const story = book.artifacts.find(
              (artifact: any) => artifact.id === "story",
            );
            const manuscript = (await revisions.findOne({
              _id: story.currentRevisionId,
            }))!;
            const cited = {
              artifactId: "story",
              revisionId: String(manuscript._id),
              contentHash: manuscript.contentHash as string,
            };
            const layout = revisionV2Schema.parse({
              ...manuscript,
              _id: layoutId,
              artifactId: "lock-layout",
              kind: "book-layout",
              content: {
                kind: "book-layout",
                canvas: { width: 1024, height: 1024 },
                direction: "ltr",
                pages: [
                  {
                    id: "lock-page",
                    role: "story",
                    panels: [{ id: "p1", noText: true, lettering: [] }],
                  },
                ],
              },
              sources: [cited],
              assets: [],
            }) as any;
            layout.contentHash = fingerprint(layout.content);
            await revisions.insertOne(layout);
            const content = {
              kind: "page-spec",
              pageId: "lock-page",
              panels: [{ id: "p1", noText: true, lettering: [] }],
            };
            const spec = revisionV2Schema.parse({
              ...manuscript,
              _id: specId,
              artifactId: "lock-page-spec",
              subjectId: "lock-page",
              kind: "page-spec",
              content,
              sources:
                from === "manuscript"
                  ? [cited]
                  : [
                      {
                        artifactId: "lock-layout",
                        revisionId: layoutId,
                        contentHash: layout.contentHash,
                      },
                    ],
              assets: [],
            }) as any;
            spec.contentHash = fingerprint(spec.content);
            await revisions.insertOne(spec);
            // Only the manuscript and one unaccepted page plan made from it; not locked yet.
            await set({
              // The tests before this one spent the fixture's text calls.
              "creativeConfigSnapshot.execution.maxTextCalls":
                before.creativeConfigSnapshot.execution.maxTextCalls + 4,
              "stageLocks.story": null,
              "checkpoint.pending": null,
              subjects: [
                {
                  ...book,
                  artifacts: [
                    story,
                    {
                      id: "lock-layout",
                      kind: "book-layout",
                      currentRevisionId: layoutId,
                      acceptedRevisionId: layoutId,
                    },
                  ],
                },
                {
                  id: "lock-page",
                  kind: "page",
                  label: "Page 3",
                  pageRole: "story",
                  artifacts: [
                    {
                      id: "lock-page-spec",
                      kind: "page-spec",
                      currentRevisionId: specId,
                      acceptedRevisionId: null,
                    },
                  ],
                },
              ],
            });
            // The review `reviewNext` asks for, as the Manager sends it.
            const send = async (callId: string, constraints = {}) => {
              const sent = await exchange({
                fence: await fenceNow(),
                decision: {
                  reason: "Review the page plan.",
                  actions: [
                    {
                      action: "service",
                      final: true,
                      service: "quality-reviewer",
                      operation: "specification",
                      callId,
                      items: [{ input: { targetIds: ["lock-page-spec"] } }],
                      constraints,
                    },
                  ],
                },
              });
              assert.equal(sent.next, "child:quality-reviewer", brief(sent));
              return { sent, request: JSON.parse(sent.request) };
            };
            const finish = async (
              callId: string,
              sent: any,
              disposition: "pass" | "repair",
              classification: "advisory" | "confirmed",
            ) => {
              await observe(
                "child-quality-reviewer",
                callId + "-execution",
                pack("quality-reviewer", sent.request, {
                  items: [
                    {
                      itemId: JSON.parse(sent.request).items[0].itemId,
                      status: "succeeded",
                      proposals: [
                        {
                          kind: "assessment",
                          subjectId: "lock-page-spec",
                          content: {
                            coverage: {
                              targetIds: ["lock-page-spec"],
                              referencePositions: [],
                            },
                            disposition,
                            findings: [
                              {
                                id: callId + "-wording",
                                classification,
                                criterion: "wording",
                                targetId: "lock-page-spec",
                                expected: "The bell is introduced first",
                                observed: "The bell is mentioned too early",
                              },
                            ],
                            limitations: [],
                          },
                        },
                      ],
                    },
                  ],
                }),
              );
              const reply = await exchange({
                fence: sent.fence,
                childResult: { callId },
              });
              assert.equal(reply.refusal, null, brief(reply));
              return JSON.parse(reply.context);
            };

            // Unlocked: the review is told of no lock, and its repair stands.
            const first = await send(`lock-${from}-review-1`);
            assert.equal(first.request.constraints.lockedText, undefined);
            assert.ok(
              !first.request.sources.some((s: any) => s.artifactId === "story"),
            );
            const open = await finish(
              `lock-${from}-review-1`,
              first.sent,
              "repair",
              "confirmed",
            );
            assert.equal(open.reviewNext, undefined);
            assert.equal((await context()).reviewNext, undefined);

            // The first picture locks the story: the Manager is told to review the plan again.
            await set({
              "stageLocks.story": {
                operationId: "lock-picture",
                lockedAt: new Date(),
                sourceRevisionIds: [cited.revisionId],
              },
            });
            assert.match(
              (await context()).reviewNext,
              /^Review lock-page-spec again before correcting it: /,
            );
            const told = await exchange({ fence: await fenceNow() });
            assert.match(
              JSON.parse(told.context).reviewNext,
              /^Review lock-page-spec again before correcting it: /,
            );

            // That review names the locked manuscript and has its exact words beside the plan.
            const second = await send(`lock-${from}-review-2`);
            assert.deepEqual(second.request.constraints.lockedText, {
              artifactId: cited.artifactId,
              revisionId: cited.revisionId,
            });
            assert.deepEqual(
              second.request.sources.filter(
                (s: any) => s.artifactId === "story",
              ),
              [{ ...cited, content: manuscript.content }],
            );
            assert.equal(
              second.request.items[0].input.targetHash,
              spec.contentHash,
            );
            // Offered once: not while that review runs, nor after it.
            assert.equal((await context()).reviewNext, undefined);
            const passed = await finish(
              `lock-${from}-review-2`,
              second.sent,
              "pass",
              "advisory",
            );
            assert.equal(passed.reviewNext, undefined);
            assert.equal(passed.acceptanceReview?.revisionId, specId);
            // The finding it answered is no longer the Manager's to correct (run ba77ae4b:
            // it tried to rewrite the locked story over it, and paused).
            const findings = (facts: any) =>
              facts.assessments.flatMap((row: any) =>
                row.findings.map((finding: any) => finding.id),
              );
            const wording = `lock-${from}-review-1-wording`;
            assert.ok(findings(open).includes(wording));
            assert.ok(!findings(passed).includes(wording));

            // The advisory wording finding does not hold the page back.
            const accepted = await exchange({
              fence: await fenceNow(),
              decision: {
                reason: "Accept the page plan.",
                actions: [
                  {
                    action: "record_acceptance",
                    revisionId: specId,
                    targetIds: ["lock-page-spec"],
                    assetIds: [],
                  },
                ],
              },
            });
            assert.equal(accepted.refusal, null, brief(accepted));
            assert.notEqual(accepted.next, "pause", brief(accepted));
            assert.equal((await specArtifact()).acceptedRevisionId, specId);
            assert.equal((await context()).reviewNext, undefined);

            // Were the second review a repair too, it knew of the lock: no third is offered.
            await set({
              subjects: (await production()).subjects.map((subject: any) => ({
                ...subject,
                artifacts: subject.artifacts.map((artifact: any) =>
                  artifact.id === "lock-page-spec"
                    ? { ...artifact, acceptedRevisionId: null }
                    : artifact,
                ),
              })),
            });
            await assessments.updateOne(
              { productionId: "production", callId: `lock-${from}-review-2` },
              {
                $set: {
                  "assessment.disposition": "repair",
                  "assessment.findings.0.classification": "confirmed",
                },
              },
            );
            assert.equal((await context()).reviewNext, undefined);

            // A whole-book review names the page, not the plan: its finding counts too, and
            // one about another page does not.
            const reviewed = (await assessments.findOne({
              productionId: "production",
              callId: `lock-${from}-review-2`,
            }))!;
            const named = (id: string, targetId: string) => ({
              ...reviewed.assessment.findings[0],
              id,
              targetId,
              criterion: "safety",
              observed: "Unsafe on " + targetId,
            });
            await assessments.insertOne({
              ...reviewed,
              _id: `whole-book-row-${from}`,
              callId: `whole-book-review-${from}`,
              createdAt: new Date(reviewed.createdAt.getTime() - 1000),
              assessment: {
                ...reviewed.assessment,
                mode: "whole_book",
                coverage: {
                  ...reviewed.assessment.coverage,
                  targetIds: ["lock-page", "other-page"],
                },
                findings: [named("w1", "lock-page"), named("w2", "other-page")],
              },
            } as never);

            // Its corrections used up, the creator is asked and keeps the plan (#251, decision 3).
            const asked = await exchange({
              fence: await fenceNow(),
              decision: {
                reason: "Ask the creator.",
                actions: [
                  {
                    action: "request_human",
                    question: "Keep this page plan?",
                    targets: [],
                    turn: {
                      version: 1,
                      parts: [
                        {
                          type: "overview",
                          target: "lock-page-spec",
                          title: "Page 3",
                          facts: [
                            {
                              label: "Still wrong",
                              value: "The bell comes early.",
                            },
                          ],
                        },
                        {
                          type: "question",
                          id: "corrections",
                          kind: "single",
                          prompt: "The bell's place could not be corrected.",
                          options: [
                            { id: "keep", label: "Keep this version" },
                            { id: "change", label: "Change it" },
                          ],
                          freeText: true,
                        },
                      ],
                    },
                  },
                ],
              },
            });
            assert.equal(asked.next, "ask", brief(asked));
            assert.deepEqual(
              (await production()).checkpoint.humanInteraction.keepOffer,
              { artifactId: "lock-page-spec", revisionId: specId },
            );
            assert.equal((await production()).checkpoint.kept, undefined);
            await db.collection("runDecisions").insertOne({
              _id: "keep-decision" as never,
              uid: "owner",
              jobId: "run",
              nodeId: "human",
              status: "submitted",
              answerSource: { type: "user" },
              intent: {
                action: "continue",
                inputs: {
                  response: JSON.stringify({
                    version: 1,
                    kind: "answer",
                    choices: ["keep"],
                    text: "",
                  }),
                },
              },
              form: {
                form_content: asked.form + "\n{{#$output.response#}}",
                inputs: [
                  { type: "paragraph", output_variable_name: "response" },
                ],
              },
            });
            const answered = await exchange({
              fence: asked.fence,
              humanResponse: {
                requestId: asked.outcomes.find(
                  (o: any) => o.action === "request_human",
                ).result.document.id,
              },
            });
            assert.equal(answered.next, "decide", brief(answered));
            const kept = [
              {
                artifactId: "lock-page-spec",
                revisionId: specId,
                findings: [
                  {
                    criterion: "wording",
                    observed: "The bell is mentioned too early",
                  },
                  { criterion: "safety", observed: "Unsafe on lock-page" },
                ],
              },
            ];
            assert.deepEqual((await production()).checkpoint.kept, kept);
            // The answer accepts nothing: only a review that passes does.
            assert.equal((await specArtifact()).acceptedRevisionId, null);
            assert.equal((await context()).acceptanceReview ?? null, null);
            const third = await send(`lock-${from}-review-3`);
            assert.deepEqual(third.request.constraints.creatorKeeps, kept);
            // A finding the reviewer still confirms holds the plan back, kept or not.
            const unsafe = await finish(
              `lock-${from}-review-3`,
              third.sent,
              "repair",
              "confirmed",
            );
            assert.equal(unsafe.acceptanceReview ?? null, null);
            assert.deepEqual(unsafe.checkpoint.kept, ["lock-page-spec"]);
            const forced = await exchange({
              fence: await fenceNow(),
              decision: {
                reason: "Accept the page plan.",
                actions: [
                  {
                    action: "record_acceptance",
                    revisionId: specId,
                    targetIds: ["lock-page-spec"],
                    assetIds: [],
                  },
                ],
              },
            });
            assert.equal(forced.refusal?.action, "record_acceptance");
            assert.equal((await specArtifact()).acceptedRevisionId, null);

            // One that it passes is accepted as any other.
            const fourth = await send(`lock-${from}-review-4`, { attempt: 2 });
            const agreed = await finish(
              `lock-${from}-review-4`,
              fourth.sent,
              "pass",
              "advisory",
            );
            assert.equal(agreed.acceptanceReview?.revisionId, specId);
          } finally {
            await db
              .collection("runDecisions")
              .deleteOne({ _id: "keep-decision" as never });
            await works.deleteMany({
              productionId: "production",
              _id: { $nin: worksKnown },
            });
            await assessments.deleteMany({
              productionId: "production",
              _id: { $nin: assessmentsKnown },
            });
            await revisions.deleteMany({
              productionId: "production",
              artifactId: { $in: ["lock-page-spec", "lock-layout"] },
            });
            await set({
              subjects: before.subjects,
              stageLocks: before.stageLocks,
              creativeConfigSnapshot: before.creativeConfigSnapshot,
              "checkpoint.pending": null,
            });
            await productions.updateOne(
              { _id: "production" as never },
              { $unset: { usage: "", "checkpoint.kept": "" } },
            );
          }
        },
      );
    const raced = {
      reason: "Index.",
      actions: [
        {
          action: "index",
          subjects: [
            { id: "raced", kind: "character", label: "Raced", pageRole: null },
          ],
          artifacts: [],
        },
      ],
    };
    const unflag = () =>
      db
        .collection("bookletProductions")
        .updateOne(
          { _id: "production" as never },
          { $unset: { stopRequested: "" } },
        );
    await t.test(
      "a suspension racing an exchange is caught by its retry, and the exchange writes nothing (D23)",
      async () => {
        const fence = await fenceNow();
        const session = client.startSession();
        let pending: Promise<any> | undefined;
        try {
          // What changeAccess does: the access change and the flag in one transaction.
          // The test's own transaction can meet a transient WriteConflict from a
          // concurrent writer under load: restart it, as a caller of changeAccess would.
          for (let attempt = 1; ; attempt++) {
            session.startTransaction();
            try {
              await db
                .collection("accountAccess")
                .updateOne(
                  { _id: "owner" as never },
                  { $set: { status: "suspended" } },
                  { session },
                );
              await bookletsServerExtension.accessRevoked!(
                db,
                "owner",
                session,
              );
              break;
            } catch (error: any) {
              await session.abortTransaction().catch(() => undefined);
              if (
                attempt >= 8 ||
                !error?.hasErrorLabel?.("TransientTransactionError")
              ) {
                throw error;
              }
              await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
            }
          }
          pending = call("booklet_exchange_v2", { fence, decision: raced });
          await new Promise((resolve) => setTimeout(resolve, 300));
          await session.commitTransaction();
          const result = await pending;
          // Commitment 1: no MCP error once the Run is authorized. The exchange
          // conflicted on the production write; its retry read the flag and paused.
          assert.notEqual(result.isError, true, JSON.stringify(result));
          assert.equal(result.structuredContent.next, "pause");
          assert.equal(result.structuredContent.code, "stop_requested");
          assert.equal(result.structuredContent.fence, fence);
          const after = await production();
          assert.equal(after.fenceCounter, fence);
          assert.equal(after.stopRequested.reason, "account");
          assert.ok(
            !after.subjects.some((subject: any) => subject.id === "raced"),
          );
        } finally {
          await pending?.catch(() => undefined);
          await session.endSession();
          await db
            .collection("accountAccess")
            .updateOne(
              { _id: "owner" as never },
              { $set: { status: "active" } },
            );
          await unflag();
        }
      },
    );
    await t.test(
      "a suspension and a Run cancellation flag the production; its next exchange pauses (D23)",
      async () => {
        const access = await db
          .collection("accountAccess")
          .findOne({ _id: "owner" as never });
        await db.collection("accountAccess").insertOne({
          _id: "admin" as never,
          role: "admin",
          status: "active",
          notBefore: 0,
          revision: 0,
          updatedAt: new Date(),
        });
        try {
          const before = await production();
          await changeAccess(
            db,
            "admin",
            "owner",
            { role: "member", status: "suspended" },
            "Fixture suspension.",
          );
          const flagged = await production();
          assert.equal(flagged.stopRequested.reason, "account");
          assert.equal(flagged.version, before.version + 1);
          const paused = await exchange({
            fence: flagged.fenceCounter,
            decision: raced,
          });
          assert.equal(paused.next, "pause");
          assert.equal(paused.code, "stop_requested");
          assert.match(paused.reason, /account/);
          // Reactivating the account does not clear the flag; Continue does.
          await changeAccess(
            db,
            "admin",
            "owner",
            { role: "member", status: "active" },
            "Fixture reactivation.",
          );
          assert.equal(
            (await exchange({ fence: flagged.fenceCounter, decision: raced }))
              .code,
            "stop_requested",
          );
          await unflag();
          // A cancelled Run flags its own production, in the cancel's transaction.
          const job = (await db
            .collection<AiJob>("aiJobs")
            .findOne({ _id: "run" as never }))!;
          const session = client.startSession();
          try {
            await session.withTransaction(() =>
              bookletsServerExtension.runCancelled!(db, job, session),
            );
          } finally {
            await session.endSession();
          }
          assert.equal((await production()).stopRequested.reason, "run");
          const stopped = await exchange({
            fence: (await production()).fenceCounter,
            decision: raced,
          });
          assert.equal(stopped.code, "stop_requested");
          assert.ok(
            !(await production()).subjects.some(
              (subject: any) => subject.id === "raced",
            ),
          );
        } finally {
          await unflag();
          await db
            .collection("accountAccess")
            .replaceOne({ _id: "owner" as never }, access!);
          await db
            .collection("accountAccess")
            .deleteOne({ _id: "admin" as never });
        }
      },
    );
    t.diagnostic(
      "largest reply " +
        sizes.reply +
        " bytes; largest context " +
        sizes.context +
        " bytes, escaped x" +
        sizes.escaped.toFixed(2),
    );
  } finally {
    await client.close();
    delete (globalThis as any).unibaseMongo;
    await mongo.stop();
    process.env = oldEnv;
  }
});

function omitPrepared(input: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(input).filter(([key]) => key !== "prepared"),
  );
}

/** A Run record without the fields that change with time or with every write. */
function omitVolatile(job: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(job).filter(
      ([key]) =>
        ![
          "updatedAt",
          "createdAt",
          "heartbeatAt",
          "leaseUntil",
          "_id",
        ].includes(key),
    ),
  );
}
