/* eslint-disable @typescript-eslint/no-explicit-any -- Exchange replies, contexts and specialist requests are read as untyped JSON, as Dify reads them. */
// The fault simulator (#271): a whole book against the real exchange, the Manager package's
// real loop and the specialists' real `pack` code, on a disposable local database. There
// is no model, no provider and no network: `fetch` throws. Only `claude-smoke.ts`, which
// is opt-in, puts a real model in through `Faults.model`.
//
// - The Manager is `followRules`: it knows only the context and the reply, and does what
//   the package's prompt says. It is the best case. A pause it reaches is one the real
//   Manager cannot avoid by reading better. It does not read the prompt: a change of the
//   prompt's rules is made here too, in the same pull request.
// - The specialists make their content only from the request they receive, so a fact the app
//   does not send is a fact they do not know.
// - A scenario injects its faults through `Faults`; everything else goes well. Every reply
//   goes through the real `pack`, so a fault has a shape Dify can really send.
// - One Run costs seconds, for its Python. Use it for whole journeys; a small variant of one
//   rule belongs in a unit test of that rule (`booklet-exchange.test.ts`).
// - Pictures are the app's own Fake, reviews included: a finding on a picture or on the
//   whole book is not simulated.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { parse as parseYaml } from "yaml";
import { database } from "../../src/lib/server/mongo";
import { adminAuth } from "../../src/lib/server/firebase";
import { handleMcp } from "../../src/lib/server/mcp/handler";
import { parseMcpConfig } from "../../src/lib/config/mcp";
import { mcpLimitsSchema } from "../../src/lib/contracts/mcp-limits";
import { bookletMcpToolsV2 } from "../../src/lib/server/booklets/mcp-tools-v2";
import {
  exchangeResultWait,
  recordAnswers,
} from "../../src/lib/server/booklets/exchange-v2";
import { bookletLifecycleV2 } from "../../src/lib/server/booklets/lifecycle-v2";
import { bookletRepositoryV2 } from "../../src/lib/server/booklets/repository-v2";
import { productionV2Schema } from "../../src/lib/server/booklets/documents-v2";
import { bookDocumentSchema } from "../../src/lib/server/booklets/documents";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import { clearWorkerAccountCache } from "../../src/lib/server/worker-authorization";
import { bookletApplication } from "../../src/lib/server/booklets/application";
import { bookletUsageRefresh } from "../../src/lib/server/booklets/usage-v2";
import { reconcileOneBookletWorkV2 } from "../../src/lib/server/booklets/reconcile-v2";
import { observeBookletNodeV2 } from "../../src/lib/server/booklets/observations-v2";
import type { AiJob } from "../../src/lib/server/ai/jobs";
import { runCode } from "../booklet-compat/guard-compare";
import { simulator, type Handlers } from "../booklet-compat/loop-simulator";
import {
  pack,
  sha,
  stopReplSet,
  suiteFixture,
} from "../accounts/booklet-test-helpers";
import example from "../../docs/features/booklet-generation/model-document-example.json";

const packageDir = "docs/features/booklet-generation/workflow-package/";
const serviceToken = "s".repeat(43);
const replyMark =
  "\n\nCreator's reply (empty unless a question was just answered):\n";
export const book = "book";

type Person = { id: string; name: string; facts?: string[] };
export type Plan = {
  characters: Person[];
  places: Person[];
  pages: number;
  language?: string;
  maxTextCalls?: number;
  /** Extra text in every description and picture specification, as real models write. */
  detail?: string;
  /** Sends the pictures of one kind together, up to four, as the prompt allows. */
  batch?: boolean;
  /** The checkpoints the Manager shows: none after "make the rest without asking me". */
  checkpoints?: string[];
};
export type Finding = {
  id: string;
  targetId: string;
  observed: string;
  expected: string;
  criterion?: string;
};
export type Faults = {
  /** Findings of a review of `targets`; none means it passes. */
  review?: (review: {
    operation: string;
    targets: string[];
    request: any;
    content: (artifactId: string) => any;
  }) => Finding[] | undefined;
  /**
   * Changes a specialist's proposals before the real `pack` code reads them. A change
   * `pack` turns down never reaches the app from Dify, so it fails the test.
   */
  propose?: (work: {
    service: string;
    operation: string;
    request: any;
    proposals: any[];
  }) => any[] | undefined;
  /** A specialist's failure instead of a result. */
  fail?: (work: {
    service: string;
    operation: string;
    request: any;
  }) => string | undefined;
  /**
   * The answer to the nth step of a Run is lost: the step passed the tool time limit, and the
   * app finishes it after the answer was given up, as staging did. "running" sends the next
   * step while this one still runs; "unsaved" is a step stopped before it saved anything.
   */
  lose?: (step: number) => "done" | "running" | "unsaved" | undefined;
  /** Replaces the rule-following decision when it returns one; `rules` makes that one. */
  decide?: (
    context: any,
    reply: any,
    turn: number,
    rules: () => { actions: any[] },
  ) => object[] | undefined | Promise<object[] | undefined>;
  /**
   * A model that plays these parts ("manager" or a specialist's name) from the package's
   * own prompts. Its answer goes on as it is, as Dify sends it.
   */
  model?: {
    parts: string[];
    ask: (call: ModelCall) => Promise<Record<string, any>>;
  };
};
export type ModelCall = {
  part: string;
  node: string;
  messages: { role: string; text: string }[];
  /** The JSON schema the node gives the model for its answer. */
  schema: object;
};
export type Creator = (question: {
  id: string;
  prompt: string;
  options: { id: string }[];
  turn: any;
}) => { choices?: string[]; text?: string } | "leaves";

const specialists = [
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "quality-reviewer",
];
const isPicture = (kind: string) =>
  kind === "reference" || kind === "page-image";

const workflowGraph = (part: string) =>
  parseYaml(readFileSync(packageDir + part + "/workflow.yaml", "utf8")).workflow
    .graph;
const schemaOf = (graph: any, id: string) =>
  graph.nodes.find((node: any) => node.id === id).data.structured_output.schema;

/** Starts the local database and the app's booklet services for one test file. */
export async function startSimulation(t: TestContext) {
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
    MONGODB_DATABASE: "booklet_simulation_test",
  });
  const client = new MongoClient(mongo.getUri(), { maxPoolSize: 10 });
  (globalThis as any).unibaseMongo = { uri: mongo.getUri(), client };
  t.mock.method(adminAuth(), "getUser", async () => ({
    disabled: false,
    emailVerified: true,
    tokensValidAfterTime: "1970-01-01",
  }));
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  t.mock.method(exchangeResultWait, "readback", async () => {});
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
    // A busy computer is not a fault: `lose` simulates an answer that comes too late.
    timeoutMs: 120000,
    toolResultBytes: 512 * 1024,
    responseBytes: 2 * 1024 * 1024,
  });
  const graph = workflowGraph("manager");
  const imageValidate = workflowGraph("image-executor").nodes.find(
    (node: any) => node.id === "validate",
  ).data.code;
  await createCreditIndexes(db);
  await bookletsServerExtension.indexes!(db);

  /** One new book, alone in the database. */
  async function newBook(plan: Plan, faults: Faults = {}) {
    for (const { name } of await db.listCollections().toArray())
      if (!name.startsWith("system.")) await db.collection(name).deleteMany({});
    await grantCredits(db, "owner", "fixture", {
      amount: 100,
      source: "purchase",
      reference: "fixture",
    });
    const now = new Date();
    // Text goes through the specialists' real code below; pictures are the app's own Fake.
    await db.collection("bookletSettings").insertMany([
      { _id: "ai-modes", text: "real", image: "fake", updatedAt: now },
      { _id: "manager-model", value: "fast", updatedAt: now },
    ] as never[]);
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
    const source = example.collections.bookletProductions[0] as any;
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
      creationHash: fingerprint("simulation"),
      imageChecks: 1,
      discardedImages: 0,
      checkpointVersion: 0,
      checkpoint: null,
      retryPolicy: { paidLlm: 2, paidImage: 0, nonPaid: 3 },
      createdAt: now,
      updatedAt: now,
      brief: {
        ...source.brief,
        idea: "A lost kite finds its way home.",
        language: { ...source.brief.language, tag: plan.language ?? "en" },
      },
      creativeConfigSnapshot: {
        ...source.creativeConfigSnapshot,
        maxCharacters: Math.max(4, plan.characters.length),
        maxLocations: Math.max(4, plan.places.length),
        storyPages: plan.pages,
        includeCover: false,
        styleSamples: 1,
        canvas: { width: 8, height: 8, mime: "image/png" },
        execution: {
          ...source.creativeConfigSnapshot.execution,
          maxTextCalls: plan.maxTextCalls ?? 200,
          maxImageCalls: 60,
        },
      },
      subjects: [
        {
          id: book,
          kind: "book",
          label: "Book",
          pageRole: null,
          artifacts: [
            {
              id: "concept",
              kind: "concept",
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
      jobId: "none",
    });
    const managerWorkflowId = randomUUID();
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
    let flow = "flow";
    let runs = 0;
    let calls = 0;
    const requests: any[] = [];
    const production = () =>
      db
        .collection("bookletProductions")
        .findOne({ _id: "production" as never }) as Promise<any>;
    /** Every saved artifact with its current content. */
    const contents = async () => {
      const found: Record<
        string,
        { artifact: any; subject: any; content: any }
      > = {};
      for (const subject of (await production()).subjects)
        for (const artifact of subject.artifacts)
          if (artifact.currentRevisionId)
            found[artifact.id] = {
              artifact,
              subject,
              content: (
                (await db
                  .collection("bookletRevisions")
                  .findOne({ _id: artifact.currentRevisionId })) as any
              ).content,
            };
      return found;
    };

    async function call(args: Record<string, unknown>, token: string) {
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
              name: "booklet_exchange_v2",
              arguments: { ...args, runContext: token },
            },
          }),
        }),
        { config, appName: "Fixture", log() {}, limits },
      );
      assert.equal(response.status, 200);
      const result = (await response.json()).result;
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return result;
    }

    let answerLost = false;
    /**
     * The worker's readback once a Run has ended: work sent in an answer that was lost
     * never started, so the app records it as failed and it can be sent again.
     */
    async function settleUnstarted() {
      // Only a lost answer leaves work that never started. Any other is a fault to see.
      if (!answerLost) return;
      answerLost = false;
      const work = db.collection("bookletWork");
      for (let reads = 0; reads < 20; reads++) {
        const row = await work.findOne({ status: "dispatching" });
        if (!row) return;
        await reconcileOneBookletWorkV2(
          db,
          row.reconciliation?.nextAt ?? new Date(),
          {
            execution: async (job) => ({
              kind: "ok",
              value: {
                runId: job.runId!,
                workflowId: managerWorkflowId,
                status: "failed",
                outputs: null,
                usage: {},
              } as never,
            }),
            // A specialist that ran is recorded at once, so only other nodes are left.
            trace: async (job) => [
              {
                type: "node-observation",
                node: { runId: job.runId!, id: "route-1", nodeId: "route" },
              } as never,
            ],
          },
        );
      }
      assert.fail("Work the ended Run never started stayed dispatching");
    }

    /** One Run, from Create or Continue to its end. */
    async function run(creator: Creator = () => ({ choices: ["continue"] })) {
      runs++;
      const jobId = "run-" + runs;
      const token = String(runs).padStart(43, "r");
      await db
        .collection("aiJobs")
        .updateMany({ status: "running" }, { $set: { status: "succeeded" } });
      await settleUnstarted();
      await db.collection("aiJobs").insertOne({
        _id: jobId as never,
        uid: "owner",
        authTime: 1,
        status: "running",
        cancelRequested: false,
        runId: "native-" + jobId,
        inputs: {},
        createdAt: new Date(),
        execution: { status: "running", workflowId: managerWorkflowId },
        consumption: { orderId: "order", workflowId: flow },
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
        _id: sha(token) as never,
        uid: "owner",
        jobId,
        clientId: "fixture",
        operations: bookletMcpToolsV2.map((tool) => tool.name),
        expiresAt: new Date(Date.now() + 1800000),
      });
      await db
        .collection("consumptionWorkflows")
        .updateOne({ _id: flow as never }, { $set: { jobId } });
      clearWorkerAccountCache();
      const refusals: { action: string; reason: string }[] = [];
      const decisions: { reason: string; actions: any[] }[] = [];
      const questions: any[] = [];
      const errors: unknown[] = [];
      let executions = 0;
      let steps = 0;
      const late: Promise<unknown>[] = [];
      const handlers: Handlers = {
        async tool(node) {
          if (node.toolName === "booklet_exchange_v2") {
            const lost = faults.lose?.(++steps);
            // As Dify gives it to the graph: a node that succeeded, with no `next`.
            const noAnswer = {
              text: "Tool execution timeout. Request ID: " + randomUUID(),
            };
            if (lost) answerLost = true;
            if (lost === "unsaved") return noAnswer;
            const answer = call(
              {
                request: node.params.request,
                decision: node.params.decision,
                reason: node.params.reason,
                executionReady: node.params.executionReady,
              },
              token,
            );
            if (lost === "running")
              late.push(answer.catch((error) => errors.push(error)));
            else await answer;
            if (lost) return noAnswer;
            const result = await answer;
            const reply = result.structuredContent;
            if (reply.refusal) refusals.push(reply.refusal);
            return {
              structured: reply,
              // Empty beside structured content (1,632 of 1,632 answers read on staging).
              text: "",
              files: ((result.content ?? []) as { type: string }[])
                .filter((part) => part.type === "image")
                .map((_, i) => ({ id: "file-" + i, related_id: "file-" + i })),
            };
          }
          const service = node.id.slice("child-".length);
          const request = String(node.params.request);
          let result: any;
          try {
            result = await specialist(service, request);
          } catch (error) {
            errors.push(error);
            throw error;
          }
          const job = (await db
            .collection<AiJob>("aiJobs")
            .findOne({ _id: jobId as never }))!;
          const session = client.startSession();
          try {
            const recorded = await session.withTransaction(async () =>
              observeBookletNodeV2(
                db,
                job,
                {
                  runId: job.runId!,
                  id: jobId + "-execution-" + ++executions,
                  nodeId: node.id,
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
            assert.ok(recorded, "The app did not record " + node.id);
          } finally {
            await session.endSession();
          }
          return { structured: {} };
        },
        async llm(node) {
          if (faults.model?.parts.includes("manager"))
            try {
              const answer = await faults.model.ask({
                part: "manager",
                node: node.id,
                messages: node.messages,
                schema: schemaOf(graph, node.id),
              });
              let actions: any = [];
              try {
                actions = JSON.parse(answer.actions_json);
              } catch {
                // The app gets it as it is, and refuses it.
              }
              decisions.push({ actions, reason: String(answer.reason) });
              return answer;
            } catch (error) {
              errors.push(error);
              throw error;
            }
          const user = node.messages.at(-1)!.text;
          const context = JSON.parse(
            user.slice("Context:\n".length, user.indexOf(replyMark)),
          );
          const reply = user.slice(user.indexOf(replyMark) + replyMark.length);
          const rules = () =>
            followRules(
              context,
              plan,
              () => "call-" + ++calls,
              reply && JSON.parse(reply),
            );
          try {
            const chosen =
              (await faults.decide?.(
                context,
                reply && JSON.parse(reply),
                decisions.length,
                rules,
              )) ?? rules();
            const { actions, reason } = Array.isArray(chosen)
              ? { actions: chosen as any[], reason: "Injected decision." }
              : chosen;
            decisions.push({ actions, reason });
            return { actions_json: JSON.stringify(actions), reason };
          } catch (error) {
            errors.push(error);
            throw error;
          }
        },
        async human(node) {
          // The app's own wait before a retry: its form has no question.
          if (node.id !== "human") {
            await db
              .collection("bookletWork")
              .updateMany(
                { status: "registered", retryNotBefore: { $gt: new Date() } },
                { $set: { retryNotBefore: new Date(Date.now() - 1000) } },
              );
            return { action: "continue", inputs: { response: "" } };
          }
          const asked = (await production()).checkpoint.humanInteraction;
          questions.push(asked);
          const parts: any[] = asked.questions ?? [asked.part ?? {}];
          const answers = parts.map((part) =>
            creator({ ...part, turn: asked }),
          );
          const replies = answers.flatMap((answer) =>
            answer === "leaves"
              ? []
              : [
                  {
                    version: 1,
                    kind: "answer",
                    choices: answer.choices ?? [],
                    text: answer.text ?? "",
                  },
                ],
          );
          if (replies.length < parts.length) return "timeout";
          const response = JSON.stringify(
            parts.length === 1
              ? replies[0]
              : {
                  version: 1,
                  kind: "answers",
                  items: replies.map((reply, i) => ({
                    partId: parts[i].id,
                    reply,
                  })),
                },
          );
          await db.collection("runDecisions").insertOne({
            _id: randomUUID() as never,
            uid: "owner",
            jobId,
            nodeId: "human",
            status: "submitted",
            answerSource: { type: "user" },
            intent: { action: "continue", inputs: { response } },
            form: {
              form_content: node.form + "\n{{#$output.response#}}",
              inputs: [{ type: "paragraph", output_variable_name: "response" }],
            },
          });
          return { action: "continue", inputs: { response } };
        },
      };
      const sim = simulator(
        graph,
        { execution_ready: "true" },
        { context: token },
      );
      const outputs = await sim
        .run(handlers)
        .finally(() => Promise.allSettled(late));
      if (errors.length) throw errors[0];
      await bookletUsageRefresh.settled();
      const view = JSON.parse(String(outputs.result));
      return {
        view,
        /** "complete", or why the Run ended without a finished book. */
        end:
          view.outcome === "success"
            ? "complete"
            : String(
                view.failure?.code ?? view.checkpoint?.code ?? view.outcome,
              ),
        refusals,
        decisions,
        questions,
      };
    }

    async function specialist(service: string, text: string) {
      const request = JSON.parse(text);
      if (service === "image-executor") {
        requests.push(request);
        return JSON.parse(
          runCode(imageValidate, { request: text }, 30000).result,
        );
      }
      assert.ok(specialists.includes(service), "Unknown specialist " + service);
      requests.push(request);
      const { model } = faults;
      // A review with pictures stays simulated: the model is sent no picture.
      if (model?.parts.includes(service) && !request.references?.length) {
        // The specialist's whole workflow: its checks, its prompt, its `pack` code.
        const own = workflowGraph(service);
        const never = async () => assert.fail("A specialist only writes");
        const outputs = await simulator(
          own,
          { execution_ready: "true" },
          { request: text, references: [] },
        ).run({
          tool: never,
          human: never,
          llm: (node) =>
            model.ask({
              part: service,
              node: node.id,
              messages: node.messages,
              schema: schemaOf(own, node.id),
            }),
        });
        return JSON.parse(String(outputs.result));
      }
      const failure = faults.fail?.({
        service,
        operation: request.operation,
        request,
      });
      let changed = false;
      const packed = pack(service, text, {
        items: request.items.map((item: any) => {
          if (failure)
            return {
              itemId: item.itemId,
              status: "failed",
              proposals: [],
              error: { category: "model", message: failure },
              limitations: [failure],
            };
          const proposals =
            service === "quality-reviewer"
              ? [review(request, item)]
              : create(request, item, plan);
          const before = JSON.stringify(proposals);
          const sent =
            faults.propose?.({
              service,
              operation: request.operation,
              request: { ...request, items: [item] },
              proposals,
            }) ?? proposals;
          changed ||= JSON.stringify(sent) !== before;
          return { itemId: item.itemId, status: "succeeded", proposals: sent };
        }),
      });
      const refused = packed.items.find(
        (item: any) => item.error?.category === "contract",
      );
      if (changed && refused)
        throw new Error(
          `The injected ${request.operation} reply is a shape pack never lets through: ${refused.error.message}`,
        );
      return packed;
    }

    function review(request: any, item: any) {
      const targets: string[] = item.input.targetIds;
      const content = (artifactId: string) =>
        request.sources.findLast((s: any) => s.artifactId === artifactId)
          ?.content;
      const findings =
        faults.review?.({
          operation: request.operation,
          targets,
          request: { ...request, items: [item] },
          content,
        }) ?? [];
      return {
        kind: "assessment",
        subjectId: item.targetId ?? targets[0],
        content: {
          coverage: {
            targetIds: targets,
            referencePositions: item.input.referencePositions ?? [],
          },
          disposition: findings.length ? "repair" : "pass",
          findings: findings.map((finding) => ({
            criterion: "consistency",
            classification: "confirmed",
            ...finding,
          })),
          limitations: [],
        },
      };
    }

    /** The creator pays for a change, as `lifecycle-v2` leaves the book for the new Run. */
    async function startChange(
      category: "story" | "style" | "reference" | "page",
      subjects: string[],
      text: string,
      question?: { id: string; prompt: string },
    ) {
      const charge = "change-" + randomUUID();
      const rows = (subjects.length ? subjects : [null]).map((subjectId) => ({
        _id: charge + (subjectId ?? ""),
        orderId: "order",
        ownerId: "owner",
        chargeId: charge,
        category,
        ...(subjectId ? { subjectId } : {}),
        revoked: false,
        createdAt: new Date(),
      }));
      await db.collection("consumptionAllocations").insertMany(rows as never[]);
      const p = await production();
      const response = JSON.stringify({
        version: 1,
        kind: "answer",
        choices: [],
        text,
      });
      // The question it was typed at, or one that shows the work it names.
      const open = p.checkpoint?.humanInteraction;
      const humanInteraction = {
        ...(open && !open.response
          ? open
          : {
              requestId: randomUUID(),
              part: {
                type: "question",
                kind: "single",
                freeText: true,
                options: [],
                id: question?.id ?? "story",
                prompt: question?.prompt ?? "Is this story right?",
              },
            }),
        change: { category, subjects },
        response,
      };
      await db.collection("bookletProductions").updateOne(
        { _id: "production" as never },
        {
          $set: {
            revisionChargeId: charge,
            openRevisionChargeIds: [...(p.openRevisionChargeIds ?? []), charge],
            checkpoint: {
              ...p.checkpoint,
              pending: null,
              idle: 0,
              refusals: [],
              humanInteraction,
              answered: recordAnswers(
                p.checkpoint?.answered,
                humanInteraction,
                response,
              ),
            },
          },
        },
      );
    }
    /** The creator presses Continue, through the app's own lifecycle. */
    async function pressContinue() {
      // As `application.ts` does first: a pause on a failed step allows one more try.
      const failed = await db
        .collection("bookletWork")
        .findOne({ service: { $ne: "manager" } }, { sort: { updatedAt: -1 } });
      if (
        failed?.status === "failed" &&
        !failed.retryAuthorization &&
        (await production()).checkpoint?.pending?.action === "pause"
      )
        await bookletRepositoryV2(db, { uid: "owner", authTime: 1 })
          .authorizeRetry("production", {
            callId: failed.callId,
            key: randomUUID(),
          })
          .catch(() => {});
      await db
        .collection("aiJobs")
        .updateMany(
          {},
          { $set: { status: "succeeded", terminationEvidence: "verified" } },
        );
      flow = await bookletLifecycleV2(db, {
        uid: "owner",
        authTime: 1,
      }).continue("production", randomUUID());
    }
    return {
      run,
      /** What the creator's own pages read: Book details, and the conversation. */
      app: bookletApplication(
        db,
        { uid: "owner", authTime: 1 },
        { types: [] as never },
      ),
      production,
      contents,
      startChange,
      pressContinue,
      requests,
      db,
    };
  }

  return {
    newBook,
    async stop() {
      await bookletUsageRefresh.settled();
      await client.close();
      await stopReplSet(mongo);
      delete (globalThis as any).unibaseMongo;
      process.env = oldEnv;
    },
  };
}

/**
 * The characters and places as this request tells them: the plan's, changed by the words
 * "rename <id> to <name>" and "remove <id>" in the creator's answers or the item's feedback.
 */
function told(request: any, item: any, people: Person[]) {
  const words = JSON.stringify([
    request.constraints?.creatorAnswers ?? [],
    item.feedback ?? "",
  ]);
  const names = new Map(
    [...words.matchAll(/rename (\S+) to (\w+)/g)].map((m) => [m[1], m[2]]),
  );
  const removed = new Set(
    [...words.matchAll(/remove (\w+)/g)].map((m) => m[1]),
  );
  return people
    .filter((c) => !removed.has(c.id))
    .map((c) => {
      const name = names.get(c.id) ?? c.name;
      return {
        ...c,
        name,
        facts: c.facts?.map((fact) => fact.replaceAll(c.name, name)),
      };
    });
}

/** What a specialist returns, made only from its request. */
function create(request: any, item: any, plan: Plan): any[] {
  const { operation, intent } = request;
  const sources = (kind: string) =>
    request.sources
      .filter((s: any) => s.content.kind === kind)
      .map((s: any) => s.content);
  const targets: string[] = item.targetIds ?? [item.targetId ?? book];
  const base = item.baseline?.content ?? item.baseline;
  // A correction or a creator's change says itself in the new content.
  const note = item.feedback ? " " + item.feedback : "";
  const one = (kind: string, content: object, subjectId = targets[0]) => ({
    kind,
    subjectId,
    content,
  });
  const describe = (person: Person, subjectKind: string) => {
    const before = [base, ...sources("description")].find(
      (d: any) => d?.kind === "description" && d.name === person.name,
    );
    return one(
      "description",
      {
        name: person.name,
        subjectKind,
        description:
          (before?.description ??
            [person.name + " in the story.", plan.detail]
              .filter(Boolean)
              .join(" ")) + note,
        establishedFacts: before?.establishedFacts ?? person.facts ?? [],
        continuityConstraints: before?.continuityConstraints ?? [],
      },
      person.id,
    );
  };
  switch (operation) {
    case "concept":
      return [
        one("concept", {
          title: "The Lost Kite",
          premise: request.constraints.brief.idea + note,
          audience: "Children",
          tone: "Warm",
          constraints: [],
        }),
      ];
    case "outline":
      return [
        one("outline", {
          summary: sources("concept")[0].premise + note,
          beats: [{ id: "beat-1", summary: "The kite is found." }],
        }),
      ];
    case "cast":
    case "locations": {
      const kind = operation === "cast" ? "character" : "location";
      const people = told(
        request,
        item,
        operation === "cast" ? plan.characters : plan.places,
      );
      return [
        one("roster", { subjectIds: people.map((c) => c.id) }, book),
        ...people.map((c) => describe(c, kind)),
      ];
    }
    case "write":
    case "revise": {
      // The names the app sends; without them the writer has only the plan's.
      const sent = (item.input?.existingSubjects ?? [])
        .filter((s: any) => s.kind === "character")
        .map((s: any) => s.name ?? s.label);
      const people = sent.length ? sent : plan.characters.map((c) => c.name);
      return [
        one("manuscript", {
          units: Array.from({ length: plan.pages }, (_, i) => ({
            id: "unit-" + (i + 1),
            texts: [
              {
                id: "text-" + (i + 1),
                kind: "narration",
                text:
                  // The first page tells the outline's own story.
                  i
                    ? `Step ${i + 1}: ${people.join(" and ")} walk on.`
                    : sources("outline")[0].summary + note,
              },
            ],
          })),
        }),
      ];
    }
    case "style":
      return [
        one("style", {
          direction: "Soft watercolour." + note,
          letteringDirection: "Large round letters.",
          exclusions: [],
        }),
      ];
    case "sample_spec":
    case "character_spec":
    case "location_spec": {
      const facts = request.sources.find(
        (s: any) =>
          s.content.kind === "description" &&
          s.artifactId === targets[0] + "-description",
      )?.content;
      return [
        one("image-spec", {
          purpose:
            `Show ${facts?.name ?? "the style"}. ${plan.detail ?? ""}` + note,
          requiredFeatures: [],
          style: sources("style")[0] ?? {},
        }),
      ];
    }
    case "paginate": {
      const texts = sources("manuscript")[0].units.flatMap((u: any) => u.texts);
      return [
        one("book-layout", {
          canvas: request.constraints.canvas,
          direction: request.constraints.direction,
          pages: Array.from({ length: plan.pages }, (_, i) => ({
            id: "page-" + (i + 1),
            role: "story",
            panels: [
              {
                id: "panel-" + (i + 1),
                noText: !texts[i],
                lettering: texts[i]
                  ? [
                      {
                        textId: texts[i].id,
                        kind: texts[i].kind,
                        text: texts[i].text,
                        start: 0,
                        end: [...texts[i].text].length,
                      },
                    ]
                  : [],
              },
            ],
          })),
        }),
      ];
    }
    case "compose":
      return (item.input.pageIds as string[]).map((pageId) =>
        one(
          "page-spec",
          {
            pageId,
            composition: "A wide scene." + note,
            panels: sources("book-layout")[0].pages.find(
              (p: any) => p.id === pageId,
            ).panels,
          },
          pageId,
        ),
      );
  }
  throw new Error(`No simulated ${operation} (${intent})`);
}

/** Used-up corrections: the prompt says pause, or, from #251 decision 3, ask. */
const asksAboutCorrections = readFileSync(
  new URL(
    "../../docs/features/booklet-generation/workflow-package/manager/workflow.yaml",
    import.meta.url,
  ),
  "utf8",
).includes("Used-up corrections are the creator's choice");

/**
 * The package's prompt as rules, from the context alone. Each rule quotes what it follows.
 * It never reads the database, so what the app does not show it does not know.
 */
export function followRules(
  context: any,
  plan: Plan,
  callId: () => string,
  reply?: any,
): { actions: any[]; reason: string } {
  const rows: any[] = context.index.flatMap((subject: any) =>
    subject.artifacts.map((a: any) => ({ ...a, subject })),
  );
  const row = (id: string) => rows.find((r) => r.id === id);
  const did = (id: string) => row(id)?.accepted === "current";
  const act = (reason: string, ...actions: object[]) => ({ actions, reason });
  const pause = (reason: string) => act(reason, { action: "pause" });
  // The roster says who is in the book now; before it is saved, the plan does.
  // A roster whose text was trimmed away says nothing.
  const roster: string[] | undefined =
    did("roster") && context.contents.roster?.excerpt?.endsWith("}")
      ? JSON.parse(context.contents.roster.excerpt).subjectIds
      : undefined;
  const people = [
    ...plan.characters.map((c) => ({ ...c, kind: "character" })),
    ...plan.places.map((c) => ({ ...c, kind: "location" })),
  ].filter((c) => !roster || c.kind === "location" || roster.includes(c.id));
  const service = (
    service: string,
    operation: string,
    items: object[],
    sources: string[],
    rest: object = {},
  ) => ({
    action: "service",
    final: true,
    service,
    callId: callId(),
    operation,
    items,
    sources: sources.filter((id) => row(id)?.saved),
    ...rest,
  });
  const index = (subjects: any[], artifacts: any[]) => {
    const newSubjects = subjects.filter(
      (s) => !context.index.some((known: any) => known.id === s.id),
    );
    const newArtifacts = artifacts.filter((a) => !row(a.artifactId));
    return newSubjects.length || newArtifacts.length
      ? [{ action: "index", subjects: newSubjects, artifacts: newArtifacts }]
      : [];
  };
  const usable = (kind: string) =>
    isPicture(kind)
      ? context.usage.canDispatchImage
      : context.usage.canDispatch;
  /** The step that makes, corrects or changes one artifact. */
  const make = (target: any, item: object = {}, rest: object = {}) => {
    const { subject, kind } = target;
    const one = [{ targetId: subject.id, ...item }];
    switch (kind) {
      case "concept":
        return service("story-planner", "concept", one, [], rest);
      case "outline":
        return service("story-planner", "outline", one, ["concept"], rest);
      case "roster":
      case "description":
        // "Mark final false [for] cast and locations work."
        return "correction" in ((rest as any).registration ?? {}) &&
          kind === "description"
          ? service(
              "manuscript",
              subject.kind === "location"
                ? "reconcile_locations"
                : "reconcile_characters",
              one,
              ["concept", "outline", "story"],
              rest,
            )
          : service(
              "story-planner",
              subject.kind === "location" ? "locations" : "cast",
              one,
              ["concept", "outline"],
              { ...rest, final: false },
            );
      case "manuscript":
        return service(
          "manuscript",
          "write",
          one,
          ["concept", "outline"],
          rest,
        );
      case "style":
        return service(
          "art-director",
          "style",
          one,
          ["concept", "outline"],
          rest,
        );
      case "image-spec":
        return service(
          "art-director",
          subject.kind === "style-sample"
            ? "sample_spec"
            : subject.kind === "location"
              ? "location_spec"
              : "character_spec",
          one,
          ["style"],
          rest,
        );
      case "book-layout":
        return service(
          "page-composer",
          "paginate",
          one,
          ["story", "style", "roster"],
          rest,
        );
      case "page-spec":
        return service(
          "page-composer",
          "compose",
          [
            {
              targetIds: [subject.id],
              input: { pageIds: [subject.id] },
              ...item,
            },
          ],
          ["book-layout"],
          rest,
        );
      default:
        return service("image-executor", "prepare", one, [], rest);
    }
  };
  const reviewOf = (kind: string) =>
    ["image-spec", "book-layout", "page-spec"].includes(kind)
      ? "specification"
      : isPicture(kind)
        ? "image"
        : "text";

  // "record_acceptance only when context.acceptanceReview is non-null."
  if (context.acceptanceReview)
    return act("A pass waits.", {
      action: "record_acceptance",
      artifactId: context.acceptanceReview.targetIds[0],
    });
  // "After a non-final specialist succeeds: save_revision for each returned proposal."
  const latest = context.latest;
  const result = latest?.result;
  if (
    result &&
    !latest.saved &&
    ["cast", "locations"].includes(result.operation) &&
    result.items?.some((i: any) => i.proposals?.length)
  ) {
    const proposals = result.items.flatMap((i: any) => i.proposals ?? []);
    const artifactOf = (proposal: any) =>
      proposal.kind === "roster"
        ? "roster"
        : proposal.subjectId + "-description";
    const saved = proposals.map(artifactOf);
    const kind = result.operation === "cast" ? "character" : "location";
    const chosen = proposals.filter((p: any) => p.kind === "description");
    return act(
      "Save the cast, then review it.",
      ...index(
        chosen.map((p: any) => ({
          id: p.subjectId,
          kind,
          label: people.find((c) => c.id === p.subjectId)?.name ?? p.subjectId,
          pageRole: null,
        })),
        proposals.map((p: any) => ({
          subjectId: p.subjectId,
          artifactId: artifactOf(p),
          kind: p.kind,
        })),
      ),
      ...saved.map((artifactId: string) => ({
        action: "save_revision",
        artifactId,
        content: { callId: latest.callId },
      })),
    );
  }
  // "A story change goes into the concept the synopsis shows", once.
  const change = context.checkpoint.humanInteraction?.change;
  if (change && !context.checkpoint.humanInteraction.acted) {
    const words = JSON.parse(context.checkpoint.humanInteraction.response).text;
    const target =
      change.category === "story"
        ? row("concept")
        : change.category === "style"
          ? row("style")
          : rows.find(
              (r) =>
                change.subjects.includes(r.subject.id) &&
                r.kind ===
                  // A locked story keeps its descriptions: the picture changes alone (#309).
                  (change.category === "page"
                    ? "page-spec"
                    : context.stageLocks?.story
                      ? "image-spec"
                      : "description"),
            );
    return act(
      "Make the creator's change.",
      make(target, { feedback: words }, { intent: "revise" }),
    );
  }
  // "Revise each artifact listing madeFromOlder before other work: reviseNext names it."
  const older = /^Revise (\S+) first/.exec(context.reviseNext ?? "");
  if (older) {
    const target = row(older[1]);
    if (!usable(target.kind)) return pause("The limit is reached.");
    return act(
      "It was made from older work.",
      make(
        target,
        { feedback: "Follow the changed story." },
        { intent: "revise" },
      ),
    );
  }
  // "To dispatch registered work, choose its service with the same callId"; before its time, wait.
  const registered = context.work.find((w: any) => w.status === "registered");
  if (registered)
    return registered.dispatchReady
      ? act("Send the registered work.", {
          ...(registered.service === "quality-reviewer"
            ? service(
                registered.service,
                registered.operation,
                [{ input: { targetIds: registered.targetIds } }],
                [],
              )
            : make(row(registered.targetIds[0]))),
          callId: registered.callId,
        })
      : registered.retryNotBefore
        ? act("Wait for the retry.", {
            action: "wait",
            callId: registered.callId,
          })
        : pause("Registered work cannot start: " + registered.callId);
  // "Request corrections only for confirmed findings, on the smallest target."
  for (const target of rows) {
    if (!target.saved || target.accepted === "current") continue;
    const failed = context.assessments.find((a: any) =>
      a.reviewed.some(
        (r: any) => r.artifactId === target.id && r.revision === "current",
      ),
    );
    if (failed?.disposition !== "repair") continue;
    const findings = failed.findings.filter(
      (f: any) => f.classification === "confirmed",
    );
    // A chain's rootId names no artifact: a work row of the target's carries the same one.
    const chain = context.corrections.find((c: any) =>
      context.work.some(
        (w: any) =>
          w.correctionRootId === c.rootId && w.targetIds?.includes(target.id),
      ),
    );
    if (chain && chain.used >= chain.limit) {
      // "When ... exhausted corrections ... remain, pause."
      if (!asksAboutCorrections)
        return pause("The corrections are used up: " + target.id);
      // "After "keep" ... repeat the review that found it", with a new attempt.
      // The context that carries the answer does not list it as kept yet.
      if (
        context.checkpoint.kept?.includes(target.id) ||
        reply?.choices?.includes("keep")
      )
        return act("Review the version the creator keeps.", {
          ...service(
            "quality-reviewer",
            reviewOf(target.kind),
            [{ input: { targetIds: [target.id] } }],
            [],
          ),
          constraints: { attempt: 2 },
          final: false,
        });
      return act("Ask about what could not be corrected.", {
        action: "request_human",
        question: "This could not be corrected.",
        targets: [target.id],
        turn: {
          version: 1,
          parts: [
            {
              type: "overview",
              target: target.id,
              title: "Still wrong",
              facts: [{ label: "Problem", value: findings[0].observed }],
            },
            {
              type: "question",
              id: "corrections",
              kind: "single",
              prompt: "This could not be corrected.",
              options: [
                { id: "keep", label: "Keep this version" },
                { id: "change", label: "Change it" },
              ],
              freeText: true,
            },
          ],
        },
      });
    }
    if (!usable(target.kind)) return pause("The limit is reached.");
    return act(
      "Correct the confirmed findings.",
      make(
        target,
        { feedback: findings.map((f: any) => f.expected).join(" ") },
        {
          intent: "revise",
          registration: {
            correction: {
              family: isPicture(target.kind) ? "image" : "llm",
              findingIds: findings.map((f: any) => f.id),
            },
          },
        },
      ),
    );
  }
  // "The reviewed revision is accepted before downstream use."
  const open = rows.filter(
    (r) => r.saved && r.accepted !== "current" && r.kind !== "book-manifest",
  );
  if (open.length) {
    if (!context.usage.canDispatch) return pause("The limit is reached.");
    const kinds = reviewOf(open[0].kind);
    // "A repeat of a review ... after an inconclusive or blocked one adds attempt 2, then
    // 3; if attempt 3 is not a pass either, pause."
    const unclear = context.assessments.filter(
      (a: any) =>
        ["inconclusive", "blocked"].includes(a.disposition) &&
        a.reviewed.some(
          (r: any) => r.artifactId === open[0].id && r.revision === "current",
        ),
    ).length;
    if (unclear > 2) return pause("The review stays unclear: " + open[0].id);
    return act("Review what is not accepted.", {
      ...(unclear ? { constraints: { attempt: unclear + 1 } } : {}),
      ...service(
        "quality-reviewer",
        kinds,
        [
          {
            input: {
              targetIds: (kinds === "text"
                ? open.filter((r) => reviewOf(r.kind) === "text")
                : open.slice(0, 1)
              ).map((r) => r.id),
            },
          },
        ],
        ["concept", "outline"].filter((id) => !open.some((r) => r.id === id)),
      ),
      final: false,
    });
  }
  const failedWork = context.work.find(
    (w: any) => w.callId === latest?.callId && w.status === "failed",
  );
  if (failedWork) {
    if (
      failedWork.retryAuthorized ||
      (failedWork.retryable &&
        failedWork.retryOrdinal < (context.retryPolicy.paidLlm ?? 0))
    ) {
      const target = row(failedWork.targetIds[0]);
      return act(
        "Try the failed step again.",
        make(target, {}, { registration: { retryOf: failedWork.callId } }),
      );
    }
    return pause("The step failed: " + failedWork.failureReason);
  }
  // "The reply answers the question in checkpoint.humanInteraction."
  const interaction = context.checkpoint.humanInteraction ?? {};
  const answered = (id: string) =>
    (reply && interaction.part?.id === id) ||
    reply?.choices?.includes("finish") ||
    (context.checkpoint.answered ?? []).some(
      (a: any) => a.id === id || a.choices?.includes("finish"),
    ) ||
    !(plan.checkpoints ?? []).includes(id);
  const ask = (id: string, ...shown: object[]) =>
    act("Show the checkpoint.", {
      action: "request_human",
      question: "Is this right?",
      targets: [],
      turn: {
        version: 1,
        parts: [
          ...shown,
          {
            type: "question",
            id,
            kind: "single",
            prompt: "Is this right?",
            options: [
              { id: "continue", label: "Looks good, continue" },
              { id: "finish", label: "Make the rest without asking me" },
            ],
            freeText: true,
          },
        ],
      },
    });
  // "Create journey", in its order.
  const next = (
    artifactId: string,
    kind: string,
    subject: any = { id: book, kind: "book", label: "Book", pageRole: null },
  ) => {
    if (!usable(kind)) return pause("The limit is reached.");
    return act(
      "Make " + artifactId,
      ...index([subject], [{ subjectId: subject.id, artifactId, kind }]),
      make({ subject, kind }),
    );
  };
  if (!did("concept")) return next("concept", "concept");
  if (!did("outline")) return next("outline", "outline");
  if (!did("roster")) return next("roster", "roster");
  if (plan.places.some((c) => !did(c.id + "-description")))
    return act(
      "Make the places.",
      service(
        "story-planner",
        "locations",
        [{ targetId: book }],
        ["concept", "outline"],
        {
          final: false,
        },
      ),
    );
  if (!did("story")) return next("story", "manuscript");
  if (!did("style")) return next("style", "style");
  if (!answered("story") && !context.stageLocks.story)
    return ask("story", {
      type: "synopsis",
      target: "concept",
      title: "x",
      body: "x",
    });
  const sample = {
    id: "sample",
    kind: "style-sample",
    label: "Sample",
    pageRole: null,
  };
  if (!did("sample-spec")) return next("sample-spec", "image-spec", sample);
  if (!did("sample-picture"))
    return next("sample-picture", "reference", sample);
  for (const { id, kind, name } of people) {
    const subject = { id, kind, label: name, pageRole: null };
    if (!did(id + "-spec")) return next(id + "-spec", "image-spec", subject);
  }
  const undrawn = people.filter((c) => !did(c.id + "-picture"));
  if (plan.batch && undrawn.length > 1 && context.usage.canDispatchImage)
    return act(
      "Draw the characters and places together.",
      ...index(
        [],
        undrawn.slice(0, 4).map((c) => ({
          subjectId: c.id,
          artifactId: c.id + "-picture",
          kind: "reference",
        })),
      ),
      service(
        "image-executor",
        "prepare",
        undrawn.slice(0, 4).map((c) => ({ targetId: c.id })),
        [],
      ),
    );
  for (const { id, kind, name } of people) {
    const subject = { id, kind, label: name, pageRole: null };
    if (!did(id + "-picture"))
      return next(id + "-picture", "reference", subject);
  }
  if (!answered("characters") && !context.stageLocks.references) {
    // "{type:"image",target,assetId,alt}": the ID is only in the picture's own text.
    const shown: object[] = [];
    for (const c of people.filter((p) => p.kind === "character")) {
      const target = c.id + "-picture";
      const assetId: string | undefined =
        context.contents[target]?.assetId ??
        /"assetId":"([^"]+)"/.exec(
          context.contents[target]?.excerpt ?? "",
        )?.[1];
      if (!assetId) return pause("No asset ID to show the picture: " + target);
      shown.push({
        type: "image",
        target,
        assetId,
        alt: c.name,
      });
    }
    return ask("characters", ...shown);
  }
  const pages = Array.from({ length: plan.pages }, (_, i) => ({
    id: "page-" + (i + 1),
    kind: "page",
    label: "Page " + (i + 1),
    pageRole: "story",
  }));
  if (!did("book-layout"))
    return act(
      "Lay the book out.",
      ...index(pages, [
        { subjectId: book, artifactId: "book-layout", kind: "book-layout" },
        ...pages.map((p) => ({
          subjectId: p.id,
          artifactId: p.id + "-spec",
          kind: "page-spec",
        })),
      ]),
      make({
        subject: { id: book, kind: "book" },
        kind: "book-layout",
      }),
    );
  const uncomposed = pages.filter((p) => !did(p.id + "-spec")).map((p) => p.id);
  if (uncomposed.length) {
    if (!context.usage.canDispatch) return pause("The limit is reached.");
    return act(
      "Compose the pages.",
      service(
        "page-composer",
        "compose",
        [{ targetIds: uncomposed, input: { pageIds: uncomposed } }],
        ["book-layout"],
      ),
    );
  }
  for (const page of pages)
    if (!did(page.id + "-picture"))
      return next(page.id + "-picture", "page-image", page);
  if (!row("book-manifest")?.saved)
    return act(
      "Assemble and review the book.",
      ...index(
        [],
        [
          {
            subjectId: book,
            artifactId: "book-manifest",
            kind: "book-manifest",
          },
        ],
      ),
      {
        action: "save_revision",
        artifactId: "book-manifest",
        content: { kind: "book-manifest" },
      },
      {
        ...service(
          "quality-reviewer",
          "whole_book",
          Array.from({ length: Math.ceil(pages.length / 4) }, (_, i) => ({
            input: { pageIds: pages.slice(i * 4, i * 4 + 4).map((p) => p.id) },
          })),
          [],
        ),
        final: false,
      },
    );
  return act("Finish.", { action: "complete" });
}
