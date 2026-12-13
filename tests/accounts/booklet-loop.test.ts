/* eslint-disable @typescript-eslint/no-explicit-any -- Exchange replies and stored records are read as untyped JSON. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { parse as parseYaml } from "yaml";
import { database } from "../../src/lib/server/mongo";
import { adminAuth } from "../../src/lib/server/firebase";
import { handleMcp } from "../../src/lib/server/mcp/handler";
import { parseMcpConfig } from "../../src/lib/config/mcp";
import { mcpLimitsSchema } from "../../src/lib/contracts/mcp-limits";
import { bookletMcpToolsV2 } from "../../src/lib/server/booklets/mcp-tools-v2";
import { exchangeResultWait } from "../../src/lib/server/booklets/exchange-v2";
import { productionV2Schema } from "../../src/lib/server/booklets/documents-v2";
import { revisionV2Schema } from "../../src/lib/server/booklets/documents-v2";
import { bookDocumentSchema } from "../../src/lib/server/booklets/documents";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { createCreditIndexes, grantCredits } from "../../src/lib/server/store/credits";
import { clearWorkerAccountCache } from "../../src/lib/server/worker-authorization";
import { observeBookletNodeV2 } from "../../src/lib/server/booklets/observations-v2";
import type { AiJob } from "../../src/lib/server/ai/jobs";
import { runCode } from "../booklet-compat/guard-compare";
import { simulator, type Handlers } from "../booklet-compat/loop-simulator";
import example from "../../docs/features/booklet-generation/model-document-example.json";

// Manager package 0.4.0's loop, walked by the simulator with the real exchange (#64,
// checkpoint 4). Each journey records its decisions, exchanges and node executions, the
// references for stage 2's first Fake journeys.

const serviceToken = "s".repeat(43);
const runToken = "x".repeat(43);
const sha = (b: string) => createHash("sha256").update(b).digest("hex");

function pack(role: string, request: string, response: unknown) {
  const graph = parseYaml(readFileSync("docs/features/booklet-generation/workflow-package/" + role + "/workflow.yaml", "utf8")).workflow.graph;
  return JSON.parse(runCode(graph.nodes.find((node: any) => node.id === "pack").data.code, { request, response }, 30000).result);
}

function suiteFixture(managerWorkflowId: string) {
  const exported = parseYaml(readFileSync("docs/features/booklet-generation/workflow-package/manager/workflow.yaml", "utf8"));
  const graph = exported.workflow.graph as { nodes: { id: string; data: Record<string, unknown> }[] };
  const children = Object.fromEntries(graph.nodes.filter((node) => node.id.startsWith("child-") && node.data.provider_type === "workflow").map((node) => {
    node.data.provider_id = "configured-" + node.id;
    return [node.id.slice(6), { appId: randomUUID(), workflowId: randomUUID(), providerId: node.data.provider_id, toolName: node.data.tool_name }];
  }));
  const manifest = JSON.parse(readFileSync("docs/features/booklet-generation/workflow-package/manifest.json", "utf8"));
  return { suite: { managerWorkflowId, children,
    providerPackages: manifest.requiredPlugins.map((plugin: { installedPackageIdentifier: string }) => plugin.installedPackageIdentifier) as string[] }, graph };
}

test("Manager package 0.4.0 loop journeys", async (t) => {
  const mongo = await MongoMemoryReplSet.create({
    binary: { downloadDir: ".cache/mongodb-binaries" },
    replSet: { count: 1, ip: "127.0.0.1", storageEngine: "wiredTiger" },
    // The app-error test fails one command with a fail point.
    instanceOpts: [{ args: ["--setParameter", "enableTestCommands=1"] }],
  });
  const oldEnv = { ...process.env };
  Object.assign(process.env, {
    APP_ENV: "local", APP_ORIGIN: "http://localhost:3000", AUTH_MODE: "emulator",
    MONGODB_URI: mongo.getUri(), MONGODB_DATABASE: "booklet_loop_test",
  });
  // The handler authorizes on the shared client; count its commands too.
  const client = new MongoClient(mongo.getUri(), { maxPoolSize: 10, monitorCommands: true });
  (globalThis as any).unibaseMongo = { uri: mongo.getUri(), client };
  t.mock.method(adminAuth(), "getUser", async () => ({ disabled: false, emailVerified: true, tokensValidAfterTime: "1970-01-01" }));
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const db = database();
  const config = parseMcpConfig({
    MCP_ENABLED: "true", MCP_TOKEN_FIXTURE: serviceToken,
    MCP_CLIENTS_JSON: JSON.stringify([{ id: "fixture", tokenEnv: "MCP_TOKEN_FIXTURE",
      permissions: ["extension:booklets:read", "extension:booklets:write"] }]),
  }, "http://localhost:3000");
  const limits = mcpLimitsSchema.parse({ requestBytes: 2 * 1024 * 1024, toolResultBytes: 512 * 1024, responseBytes: 2 * 1024 * 1024 });
  const production = () => db.collection("bookletProductions").findOne({ _id: "production" as never }) as Promise<any>;
  const write = (callId: string, final: boolean) => ({
    action: "service", final, contractVersion: 2, invocationId: "invocation-" + callId, callId,
    service: "manuscript", operation: "write", intent: "create",
    items: [{ itemId: "item-1", targetId: "book-subject", input: { instruction: "Write the story." } }],
    sources: [], references: [], constraints: {}, registration: { targets: ["story"] },
  });
  const story = (request: string, text: string) => pack("manuscript", request, { items: [{
    itemId: "item-1", status: "succeeded", proposals: [{ subjectId: "book-subject", kind: "manuscript",
      content: { units: [{ id: "u", texts: [{ id: "t", kind: "narration", text }] }] } }] }] });
  const verdict = (request: string, disposition: "pass" | "repair" | "inconclusive") => pack("quality-reviewer", request, { items: [{
    itemId: JSON.parse(request).items[0].itemId, status: "succeeded", proposals: [{ kind: "assessment", subjectId: "story",
      content: { coverage: { targetIds: ["story"], referencePositions: [] }, disposition,
        findings: disposition === "repair" ? [{ id: "finding-1", classification: "confirmed", criterion: "names",
          targetId: "story", expected: "One name", observed: "Two names" }] : [],
        limitations: disposition === "inconclusive" ? ["The ending was unreadable."] : [] } }] }] });
  const readbacks: string[] = [];
  t.mock.method(exchangeResultWait, "readback", async (_db: unknown, _actor: unknown, _id: string, callId: string) => {
    readbacks.push(callId);
  });

  try {
    await createCreditIndexes(db);
    await bookletsServerExtension.indexes!(db);
    await grantCredits(db, "owner", "fixture", { amount: 100, source: "purchase", reference: "fixture" });
    await db.collection("bookletSettings").insertOne({ _id: "ai-modes" as never, text: "real", image: "real", updatedAt: new Date() });
    // The fast decide node, as the checkpoint 3 tests expect; a test below covers the strong one.
    await db.collection("bookletSettings").insertOne({ _id: "manager-model" as never, value: "fast", updatedAt: new Date() });
    const source = example.collections.bookletProductions[0];
    const now = new Date();
    await db.collection("bookletBooks").insertOne(bookDocumentSchema.parse({
      ...example.collections.bookletBooks[0], _id: "book", ownerId: "owner", currentProductionId: "production",
      createdAt: now, updatedAt: now,
    }) as never);
    const p = productionV2Schema.parse({
      ...source, _id: "production", ownerId: "owner", bookletId: "book", orderId: "order", documentVersion: 2,
      lifecycleState: "in-progress", revisionChargeId: null, stageLocks: { story: null, style: null, references: null },
      version: 1, fenceCounter: 0, mutationLease: null, expiresAt: null, creationHash: fingerprint("exchange-fixture"),
      checkpointVersion: 0, checkpoint: null, retryPolicy: { paidLlm: 2, paidImage: 0, nonPaid: 3 },
      createdAt: now, updatedAt: now,
      creativeConfigSnapshot: { ...source.creativeConfigSnapshot, maxCharacters: 4, maxLocations: 4, canvas: { width: 8, height: 8, mime: "image/png" } },
      subjects: [{ id: "book-subject", kind: "book", label: "Book", pageRole: null,
        artifacts: [{ id: "story", kind: "manuscript", currentRevisionId: null, acceptedRevisionId: null }] }],
    });
    await db.collection("bookletProductions").insertOne(p as never);
    await db.collection("consumptionOrders").insertOne({
      _id: "order" as never, activeWorkflow: "flow",
      value: { schemaVersion: 1, id: "order", ownerId: "owner", targetId: "production", idempotencyKey: "order",
        inputHash: "a".repeat(64), state: "started", chargedCredits: 50, refundedCredits: 0, chargeLedgerId: "ledger",
        startedAt: now.toISOString(), expiresAt: null, createdAt: now.toISOString(),
        terms: { identity: { id: p.creativeConfigSnapshot.id, revision: p.creativeConfigSnapshot.revision, schemaVersion: 1 },
          productType: "booklet", productSchemaVersion: 1, credits: 50, allowances: [], entitlementDays: null } },
    });
    await db.collection("consumptionWorkflows").insertOne({ _id: "flow" as never, orderId: "order", uid: "owner", state: "active", jobId: "run" });
    const managerWorkflowId = randomUUID();
    await db.collection("aiJobs").insertOne({
      _id: "run" as never, uid: "owner", authTime: 1, status: "running", cancelRequested: false, runId: "native-run",
      execution: { status: "running", workflowId: managerWorkflowId }, consumption: { orderId: "order", workflowId: "flow" },
      run: { logicalId: "logical", configurationRevision: 1,
        orchestrator: { id: "booklet-v2", responseMode: "raw-v1", workflowId: managerWorkflowId },
        target: { adapter: "booklet", version: "2", kind: "booklet-production", id: "production" } },
    });
    await db.collection("runCapabilities").insertOne({
      _id: sha(runToken) as never, uid: "owner", jobId: "run", clientId: "fixture",
      operations: bookletMcpToolsV2.map((tool) => tool.name), expiresAt: new Date(Date.now() + 300000),
    });
    const configured = suiteFixture(managerWorkflowId);
    await db.collection("bookletWorkflowPolicies").insertOne({
      profileId: p.creativeConfigSnapshot.executionProfileId, profileRevision: p.creativeConfigSnapshot.executionProfileRevision,
      orchestratorId: "booklet-v2", configurationRevision: 1, suite: configured.suite, managerGraph: configured.graph,
      reviewer: { id: "review-policy", revision: 1, publicationId: configured.suite.children["quality-reviewer"].workflowId },
    });
    clearWorkerAccountCache();

    const graph = parseYaml(readFileSync("docs/features/booklet-generation/workflow-package/manager/workflow.yaml", "utf8")).workflow.graph;
    const rawCall = async (args: Record<string, unknown>, token: string) => {
      const response = await handleMcp(new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${serviceToken}`, "Content-Type": "application/json",
          Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "booklet_exchange_v2", arguments: { ...args, runContext: token } } }),
      }), { config, appName: "Fixture", log() {}, limits });
      assert.equal(response.status, 200);
      const result = (await response.json()).result;
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return result;
    };
    // A Continue starts a new Run: its own job and capability, so its first exchange is its own.
    let runs = 0;
    const newRun = async (inputs: Record<string, string> = {}) => {
      runs++;
      const jobId = "run-" + runs, token = (String.fromCharCode(96 + runs)).repeat(43);
      const base = (await db.collection("aiJobs").findOne({ _id: "run" as never }))!;
      await db.collection("aiJobs").updateMany({ _id: { $ne: jobId } as never, status: "running" }, { $set: { status: "succeeded" } });
      await db.collection("aiJobs").insertOne({ ...base, _id: jobId as never, status: "running", runId: "native-" + jobId, inputs, createdAt: new Date() });
      await db.collection("runCapabilities").insertOne({ _id: sha(token) as never, uid: "owner", jobId, clientId: "fixture",
        operations: bookletMcpToolsV2.map((tool) => tool.name), expiresAt: new Date(Date.now() + 300000) });
      await db.collection("consumptionWorkflows").updateOne({ _id: "flow" as never }, { $set: { jobId } });
      clearWorkerAccountCache();
      return { jobId, token };
    };
    // The worker records each child's output from the Run's events; here the child node does.
    const observeAs = async (jobId: string, nodeId: string, executionId: string, result: unknown) => {
      const job = (await db.collection<AiJob>("aiJobs").findOne({ _id: jobId as never }))!;
      const session = client.startSession();
      try {
        await session.withTransaction(async () => observeBookletNodeV2(db, job, {
          runId: job.runId!, id: executionId, nodeId, nodeType: "tool", status: "succeeded",
          retryIndex: null, iterationId: null, loopId: null, outputs: { json: [{ result: JSON.stringify(result) }] },
          outputsTruncated: false, error: null, executionMetadata: null,
        }, session));
      } finally { await session.endSession(); }
    };
    type Script = {
      decisions: (object[] | ((prompt: string) => object[] | Promise<object[]>))[];
      children?: Record<string, (request: string) => unknown>;
      answers?: (string | "timeout" | "expired" | { forged: string })[];
      inputs?: Record<string, string>;
    };
    // One Run of the package's loop; returns the trace, the replies and the Run's outputs.
    async function journey(script: Script) {
      const { jobId, token } = await newRun(script.inputs);
      const replies: any[] = [];
      const prompts: { node: string; text: string }[] = [];
      let executions = 0;
      const handlers: Handlers = {
        async tool(node) {
          if (node.toolName === "booklet_exchange_v2") {
            const result = await rawCall({ request: node.params.request, decision: node.params.decision,
              reason: node.params.reason, executionReady: node.params.executionReady }, token);
            replies.push(result.structuredContent);
            return { structured: result.structuredContent, files: [] };
          }
          const service = node.id.slice("child-".length);
          const respond = script.children?.[service];
          if (!respond) throw new Error("No scripted result for " + service);
          const request = String(node.params.request);
          await observeAs(jobId, node.id, "execution-" + ++executions, respond(request));
          return { structured: {} };
        },
        async llm(node) {
          const text = node.messages.map((m) => m.text).join("\n");
          prompts.push({ node: node.id, text });
          const next = script.decisions.shift();
          if (!next) throw new Error("No scripted decision left");
          const actions = typeof next === "function" ? await next(text) : next;
          return { actions_json: JSON.stringify(actions), reason: "Scripted decision." };
        },
        async human(node) {
          const answer = script.answers?.shift();
          if (answer === "expired")
            // The question's form expired unanswered; the app keeps that native record.
            await db.collection("runDecisions").insertOne({ _id: randomUUID() as never, uid: "owner", jobId, nodeId: "human",
              status: "expired", form: { form_content: node.form + "\n{{#$output.response#}}",
                inputs: [{ type: "paragraph", output_variable_name: "response" }] } });
          if (answer === undefined || answer === "timeout" || answer === "expired") return "timeout";
          const response = typeof answer === "string" ? answer : answer.forged;
          if (node.id === "human" && typeof answer === "string")
            // The page records the creator's submission; the exchange reads only that record.
            await db.collection("runDecisions").insertOne({ _id: randomUUID() as never, uid: "owner", jobId, nodeId: "human",
              status: "submitted", answerSource: { type: "user" }, intent: { action: "continue", inputs: { response } },
              form: { form_content: node.form + "\n{{#$output.response#}}", inputs: [{ type: "paragraph", output_variable_name: "response" }] } });
          return { action: "continue", inputs: { response } };
        },
      };
      const sim = simulator(graph, { execution_ready: "true" }, { context: token });
      const outputs = await sim.run(handlers);
      return { trace: sim.trace, replies, prompts, outputs, view: JSON.parse(String(outputs.result)) };
    }
    /** Counts over a window of the trace: from `from` (inclusive) to the exchange whose reply is `until`. */
    function counts(run: Awaited<ReturnType<typeof journey>>, from: number, untilNext: (next: string) => boolean) {
      let exchanges = 0, decisions = 0, nodes = 0;
      const exchangeAt: number[] = run.trace.map((t, i) => (t.node === "exchange" ? i : -1)).filter((i) => i >= 0);
      for (let i = from; i < run.trace.length; i++) {
        nodes++;
        const t = run.trace[i];
        if (t.node === "decide" || t.node === "decide-strong") decisions++;
        if (t.node === "exchange") {
          exchanges++;
          if (untilNext(run.replies[exchangeAt.indexOf(i)].next)) return { decisions, exchanges, nodes };
        }
      }
      throw new Error("The window never closed");
    }
    const after = (run: Awaited<ReturnType<typeof journey>>, node: string, nth = 0) =>
      run.trace.map((t, i) => (t.node === node ? i : -1)).filter((i) => i >= 0)[nth];
    const ask = (id: string, prompt: string) => ({ type: "question", id, kind: "text", prompt, options: [], freeText: true });
    const question = (parts: object[]) => [{ action: "request_human", question: "A question", targets: [], responseContract: { mode: "raw-v1" },
      presentation: { version: 1, cards: [] }, turn: { version: 1, parts: [{ type: "prose", text: "One thing first." }, ...parts] } }];
    const pause = [{ action: "pause" }];
    const reply = (text: string) => JSON.stringify({ version: 1, kind: "answer", choices: [], text });
    const references: Record<string, object> = {};
    const writeFinal = (callId: string) => [{ ...write(callId, true) }];

    await t.test("a conversation round: from the answer to the next question is 1 decision, 1 exchange and 5 nodes", async () => {
      const run = await journey({
        decisions: [question([ask("who", "Who is the book for?")]),
          (prompt) => (assert.match(prompt, /Creator's reply[^\n]*\n\{"version":1,"kind":"answer","choices":\[\],"text":"My daughter"\}/), question([ask("age", "How old is she?")])),
          (prompt) => (assert.match(prompt, /"text":"Six"/), pause)],
        answers: [reply("My daughter"), reply("Six")],
      });
      // The first exchange carries no decision (commitment 9).
      assert.equal(run.replies[0].next, "decide");
      const round = counts(run, after(run, "human") + 1, (next) => next === "ask");
      assert.deepEqual(round, { decisions: 1, exchanges: 1, nodes: 5 });
      references.conversation = round;
      assert.equal(run.view.outcome, "partial");
      assert.equal((await production()).checkpoint.humanInteraction.response, reply("Six"));
    });

    await t.test("a text step whose review passes: 1 decision, 3 exchanges, 15 nodes (with children)", async () => {
      const run = await journey({
        decisions: [writeFinal("loop-story"), pause],
        children: { manuscript: (request) => story(request, "Once upon a time."), "quality-reviewer": (request) => verdict(request, "pass") },
      });
      const step = counts(run, after(run, "route"), (next) => next === "decide" || next === "decide-strong");
      assert.deepEqual(step, { decisions: 1, exchanges: 3, nodes: 15 });
      references.textPass = step;
      const artifact = (await production()).subjects[0].artifacts[0];
      assert.equal(artifact.acceptedRevisionId, artifact.currentRevisionId);
    });

    await t.test("a text step whose review fails goes back to the Manager with the same counts", async () => {
      await db.collection("bookletWork").deleteMany({ service: "manuscript" });
      const run = await journey({
        decisions: [writeFinal("loop-story-2"), (prompt) => (assert.match(prompt, /repair/), pause)],
        children: { manuscript: (request) => story(request, "Twice upon a time."), "quality-reviewer": (request) => verdict(request, "repair") },
      });
      const step = counts(run, after(run, "route"), (next) => next.startsWith("decide"));
      assert.deepEqual(step, { decisions: 1, exchanges: 3, nodes: 15 });
      references.textFail = step;
    });

    await t.test("with Fake specialists the same step finishes inside the app: 1 decision, 1 exchange, 5 nodes", async () => {
      await db.collection("bookletWork").deleteMany({ service: "manuscript" });
      await db.collection("bookletSettings").updateOne({ _id: "ai-modes" as never }, { $set: { text: "fake", image: "fake" } });
      try {
        const run = await journey({ decisions: [writeFinal("loop-story-fake"), pause] });
        const step = counts(run, after(run, "route"), (next) => next.startsWith("decide"));
        assert.deepEqual(step, { decisions: 1, exchanges: 1, nodes: 5 });
        references.textFake = step;
        assert.deepEqual(run.replies[1].outcomes.map((o: any) => o.action), ["service", "chain:save_revision",
          "chain:quality-reviewer", "chain:record_assessment", "chain:record_acceptance"]);
      } finally {
        await db.collection("bookletSettings").updateOne({ _id: "ai-modes" as never }, { $set: { text: "real", image: "real" } });
      }
    });

    await t.test("several questions in one round: one decision, one exchange and one pause for three answers", async () => {
      const three = [ask("who", "Who is it for?"), ask("where", "Where does it happen?"), ask("what", "What happens?")];
      const answers = JSON.stringify({ version: 1, kind: "answers", items: three.map((q, i) => ({ partId: q.id,
        reply: { version: 1, kind: "answer", choices: [], text: ["My son", "By the sea", "A storm"][i] } })) });
      const run = await journey({
        decisions: [question(three), (prompt) => (assert.match(prompt, /"partId":"where"/), pause)],
        answers: [answers],
      });
      assert.equal(run.trace.filter((s) => s.node === "human").length, 1);
      const round = counts(run, after(run, "route"), (next) => next === "ask");
      assert.deepEqual(round, { decisions: 1, exchanges: 1, nodes: 5 });
      const interaction = (await production()).checkpoint.humanInteraction;
      assert.equal(interaction.response, answers);
      assert.deepEqual(interaction.questions.map((q: any) => q.id), ["who", "where", "what"]);
    });

    await t.test("an answer the app never recorded is refused, and the strong model decides again", async () => {
      const exchangeWait = exchangeResultWait.answerMs;
      exchangeResultWait.answerMs = 200;
      try {
        const run = await journey({
          decisions: [question([ask("who", "Who is it for?")]), [{ action: "pause" }],
            (prompt) => (assert.match(prompt, /No answer to the question is recorded/), pause)],
          answers: [{ forged: reply("Nobody asked me") }],
        });
        const refused = run.replies.find((r) => r.refusal?.action === "decision");
        assert.ok(refused, JSON.stringify(run.replies.map((r) => r.next)));
        assert.equal(refused.next, "decide-strong");
        assert.ok(run.trace.some((s) => s.node === "decide-strong"));
      } finally {
        exchangeResultWait.answerMs = exchangeWait;
      }
    });

    await t.test("a refused action goes to decide-strong once; a pause ends the Run and Continue starts at a decision", async () => {
      const run = await journey({ decisions: [
        [{ action: "record_acceptance", revisionId: "missing", contentHash: "0".repeat(64), targetIds: ["story"], assetIds: [] }],
        pause] });
      assert.deepEqual(run.replies.map((r) => r.next), ["decide", "decide-strong", "pause"]);
      assert.deepEqual(run.trace.filter((s) => s.node.startsWith("decide")).map((s) => s.node), ["decide", "decide-strong"]);
      assert.equal(run.view.outcome, "partial");
      const continued = await journey({ decisions: [pause] });
      assert.equal(continued.replies[0].next, "decide");
      assert.deepEqual(JSON.parse(continued.replies[0].carry), { fence: continued.replies[0].fence });
    });

    await t.test("a retry wait resumes into the next exchange without a decision", async () => {
      const template = (await db.collection("bookletWork").findOne({ service: "manuscript" }))!;
      const rest: any = { ...template };
      delete rest.resultPayload;
      delete rest.resultObservation;
      await db.collection("bookletWork").insertOne({ ...rest, _id: randomUUID() as never, callId: "loop-retry", actionKey: sha("loop-retry"),
        status: "registered", retryNotBefore: new Date(Date.now() + 60000) });
      const run = await journey({ decisions: [[{ action: "wait", callId: "loop-retry" }], pause], answers: [reply("")] });
      assert.deepEqual(run.replies.map((r) => r.next), ["decide", "wait", "decide", "pause"]);
      const wait = counts(run, after(run, "retry-wait") + 1, (next) => next === "decide");
      assert.deepEqual(wait, { decisions: 0, exchanges: 1, nodes: 3 });
      await db.collection("bookletWork").deleteOne({ callId: "loop-retry" });
    });

    await t.test("a question that expires stops the Run as uncertain", async () => {
      const run = await journey({ decisions: [question([ask("who", "Who is it for?")])], answers: ["timeout"] });
      assert.ok(run.trace.some((s) => s.node === "uncertain"));
      assert.match(run.view.text, /did not confirm/);
    });
    await t.test("an image step with one check, Prepare included: Prepare runs as a child, the rest inside the app (Fake)", async () => {
      await db.collection("bookletSettings").updateOne({ _id: "ai-modes" as never }, { $set: { text: "fake", image: "fake" } });
      try {
        const template = (await db.collection("bookletRevisions").findOne({ productionId: "production" }))!;
        const contents = [
          { kind: "image-spec", purpose: "Show the selected style", requiredFeatures: [], style: "watercolor" },
          { kind: "style", direction: "warm watercolor", letteringDirection: "none", exclusions: [] },
        ];
        const sources = contents.map((content, i) => revisionV2Schema.parse({ ...template, _id: "loop-picture-source-" + i,
          subjectId: i ? "book-subject" : "loop-sample", artifactId: i ? "loop-style" : "loop-spec",
          kind: content.kind, content, contentHash: fingerprint(content), sources: [], assets: [] }));
        const graphOf = (role: string) => parseYaml(readFileSync("docs/features/booklet-generation/workflow-package/" + role + "/workflow.yaml", "utf8")).workflow.graph;
        const validate = graphOf("image-executor").nodes.find((node: any) => node.id === "validate").data.code;
        const run = await journey({
          decisions: [
            [{ action: "index", subjects: [{ id: "loop-sample", kind: "style-sample", label: "Loop sample", pageRole: null }],
              artifacts: [{ artifactId: "loop-output", subjectId: "loop-sample", kind: "reference" },
                { artifactId: "loop-spec", subjectId: "loop-sample", kind: "image-spec" },
                { artifactId: "loop-style", subjectId: "book-subject", kind: "style" }] }],
            // The sources' revisions exist once their artifacts are indexed.
            async () => (await db.collection("bookletRevisions").insertMany(sources as never), [{ action: "service", final: true, contractVersion: 2, invocationId: "loop-picture-invocation", callId: "loop-picture",
              service: "image-executor", operation: "prepare", intent: "create",
              items: [{ itemId: "prepare-item", targetId: "loop-sample", input: { imageKind: "style-sample", specification: contents[0],
                style: contents[1], settings: { mode: "generate", model: "gpt-image-2.5-sunburst", count: 1, canvas: { width: 8, height: 8 },
                  quality: "high", background: "opaque", format: "png" } } }],
              sources: sources.map((row) => ({ artifactId: row.artifactId, revisionId: row._id, contentHash: row.contentHash, content: row.content })),
              references: [], constraints: {}, registration: { targets: ["loop-output"] } }]),
            pause,
          ],
          children: { "image-executor": (request) => JSON.parse(runCode(validate, { request }, 30000).result) },
        });
        const step = counts(run, after(run, "route", 1), (next) => next.startsWith("decide"));
        assert.deepEqual(step, { decisions: 1, exchanges: 2, nodes: 10 });
        references.imageFake = step;
        const output = (await production()).subjects.find((subject: any) => subject.id === "loop-sample")
          .artifacts.find((artifact: any) => artifact.id === "loop-output");
        assert.equal(output.acceptedRevisionId, output.currentRevisionId);
      } finally {
        await db.collection("bookletSettings").updateOne({ _id: "ai-modes" as never }, { $set: { text: "real", image: "real" } });
      }
    });
    await t.test("text sent on Continue after a batched question expired reaches the Manager as a late reply", async () => {
      const two = [ask("who", "Who is it for?"), ask("where", "Where does it happen?")];
      const asked = await journey({ decisions: [question(two)], answers: ["expired"] });
      assert.ok(asked.trace.some((s) => s.node === "uncertain"));
      const requestId = JSON.parse(asked.replies.at(-1).carry).humanResponse.requestId;
      const continued = await journey({ inputs: { late_reply_for: requestId, late_reply: "For my son, by the sea." },
        decisions: [(prompt) => (assert.match(prompt, /"late":true/), assert.match(prompt, /For my son, by the sea\./), pause)] });
      assert.deepEqual(continued.replies[0].outcomes.map((o: any) => o.action), ["humanResponse"]);
      const interaction = (await production()).checkpoint.humanInteraction;
      assert.deepEqual([interaction.late, interaction.response.text, interaction.questions.length], [true, "For my son, by the sea.", 2]);
    });
    t.diagnostic("references for stage 2: " + JSON.stringify(references));
  } finally {
    await client.close();
    delete (globalThis as any).unibaseMongo;
    await mongo.stop();
    process.env = oldEnv;
  }
});
