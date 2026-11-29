import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MongoClient, type Document } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { parse as parseYaml } from "yaml";
import { AppError } from "../../src/lib/auth-policy";
import { orchestratorSchema } from "../../src/lib/contracts/runs";
import { environmentMcpConfiguration } from "../../src/lib/server/runs/environment-binding";
import type { difyJson } from "../../src/lib/server/runs/dify-console-client";
import { bootstrapSettings } from "../../src/lib/server/settings";
import { provisionBookletPolicy } from "../../src/lib/server/booklets/provisioning";
import { validateBookletSuiteV2 } from "../../src/lib/server/booklets/suite-v2";
import {
  bindingTestEnvironment,
  ownFixtureApp,
} from "./fixtures/environment-binding";

const env = {
  ...bindingTestEnvironment,
  DIFY_MODE: "live",
  DIFY_CONSOLE_URL: "https://dify.example.test/console/api",
  DIFY_BASE_URL: "https://dify.example.test/v1",
  DIFY_WORKSPACE_ID: randomUUID(),
  DIFY_MANAGEMENT_KEY: "fixture-only-management",
};
const binding = environmentMcpConfiguration(env).binding;
const failure = (code: string) => (error: unknown) =>
  error instanceof AppError && error.code === code;
const roles = [
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "image-executor",
  "quality-reviewer",
];
const language = { tag: "en", direction: "ltr" as const };
const canvas = { width: 1024, height: 1024, mime: "image/png" as const };
const capacity = {
  id: "profile",
  revision: 1,
  maxStoryPages: 8,
  coverSupported: true,
  maxCharacters: 4,
  maxLocations: 4,
  maxPanelsPerPage: 4,
  maxStyleSamples: 2,
  canvases: [canvas],
  languages: [language],
};
const imageProvider = "langgenius/openai_tool/openai";

function suiteFixture() {
  const exported = parseYaml(
    readFileSync(
      "docs/features/booklet-generation/workflow-package/manager/workflow.yaml",
      "utf8",
    ),
  );
  const graph = exported.workflow.graph as {
    nodes: { id: string; data: Record<string, unknown> }[];
  };
  const children = Object.fromEntries(
    roles.map((role) => {
      const node = graph.nodes.find((n) => n.id === `child-${role}`)!;
      node.data.provider_id = randomUUID();
      return [
        role,
        {
          appId: randomUUID(),
          workflowId: randomUUID(),
          providerId: String(node.data.provider_id),
          toolName: String(node.data.tool_name),
        },
      ];
    }),
  );
  return {
    graph,
    children,
    managerAppId: randomUUID(),
    managerWorkflowId: randomUUID(),
    credentialId: randomUUID(),
  };
}

test("booklet policy provisioning reads back Dify, binds the adapter once and fails closed", async (t) => {
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const client = await MongoClient.connect(repl.getUri());
  try {
    const db = client.db("provisioning");
    const actor = { uid: "admin", auth_time: Math.floor(Date.now() / 1000) };
    await db
      .collection<Document & { _id: string }>("accountAccess")
      .insertOne({
        _id: actor.uid,
        role: "admin",
        status: "active",
        notBefore: 0,
      });
    const f = suiteFixture();
    let managerPublication = f.managerWorkflowId;
    let childSuffix = "[staging]";
    let imageCredential = f.credentialId;
    const calls: string[] = [];
    const request = (async (path: string) => {
      calls.push(path);
      if (path === `/apps/${f.managerAppId}`)
        return {
          name: "Unitale: Booklet Manager [staging]",
          mode: "workflow",
          tags: [{ name: "app:unitale-staging" }],
        };
      if (path === `/apps/${f.managerAppId}/workflows/publish`)
        return { id: managerPublication, graph: f.graph };
      for (const role of roles) {
        const c = f.children[role];
        if (
          path ===
          `/workspaces/current/tool-provider/workflow/get?workflow_tool_id=${c.providerId}`
        )
          return { name: c.toolName, workflow_app_id: c.appId };
        if (path === `/apps/${c.appId}`)
          return { name: `Unitale: ${role} ${childSuffix}`, mode: "workflow" };
        if (path === `/apps/${c.appId}/workflows/publish`)
          return {
            id: c.workflowId,
            graph: {
              nodes:
                role === "image-executor"
                  ? ["generate", "edit"].map((id) => ({
                      id,
                      data: {
                        type: "tool",
                        provider_type: "builtin",
                        provider_id: imageProvider,
                        tool_name: `gpt_image_2_${id}`,
                        credential_id: imageCredential,
                      },
                    }))
                  : [{ id: "start", data: { type: "start" } }],
            },
          };
      }
      if (
        path ===
        `/workspaces/current/tool-provider/builtin/${imageProvider}/credentials`
      )
        return [{ id: f.credentialId, name: "Project staging" }];
      if (path === "/workspaces/current/plugin/list?page=1&page_size=100")
        return {
          plugins: [
            {
              plugin_id: "langgenius/openai",
              plugin_unique_identifier: `langgenius/openai:1.0.7@${"a".repeat(64)}`,
            },
            {
              plugin_id: "langgenius/openai_tool",
              plugin_unique_identifier: `langgenius/openai_tool:0.2.2@${"b".repeat(64)}`,
            },
          ],
        };
      throw new Error("Unexpected Dify request " + path);
    }) as typeof difyJson;
    const definition = orchestratorSchema.parse({
      id: `dify-${f.managerAppId}`,
      name: "Unitale: Booklet Manager [staging]",
      description: "",
      order: 0,
      appId: f.managerAppId,
      workflowId: f.managerWorkflowId,
      environmentBinding: binding,
      keyEnv: "DIFY_KEY_AUTO_FIXTURE",
      credentialId: "c".repeat(64),
      enabled: true,
      inputs: [],
      legacyInputs: [],
      responseMode: "raw-v1",
      pricing: null,
      failureCharging: null,
      recovery: null,
    });
    await db
      .collection("orchestrators")
      .insertOne({
        _id: definition.id as never,
        revision: 1,
        definition,
        validated: true,
        updatedAt: new Date(),
      });
    await ownFixtureApp(f.managerAppId, db, env);
    const input = {
      orchestratorId: definition.id,
      expectedRevision: 1,
      capacity,
      retryDefaults: { paidLlm: 1, paidImage: 0, nonPaid: 2 },
      reviewer: { id: "review-policy", revision: 1 },
    };

    await t.test(
      "a non-administrator cannot trigger any Dify read",
      async () => {
        calls.length = 0;
        await assert.rejects(
          provisionBookletPolicy(
            db,
            { uid: "stranger", auth_time: actor.auth_time },
            input,
            request,
            env,
          ),
          failure("FORBIDDEN"),
        );
        assert.deepEqual(calls, []);
      },
    );

    await t.test(
      "preview returns the read-back suite without writing",
      async () => {
        const preview = await provisionBookletPolicy(
          db,
          actor,
          input,
          request,
          env,
        );
        assert.equal(preview.applied, false);
        assert.equal(preview.bindsAdapter, true);
        assert.equal(preview.configurationRevision, 2);
        assert.deepEqual(preview.children, f.children);
        assert.equal(
          preview.reviewer.publicationId,
          f.children["quality-reviewer"].workflowId,
        );
        assert.equal(
          await db.collection("bookletWorkflowPolicies").countDocuments(),
          0,
        );
        assert.equal(
          (await db
            .collection("orchestrators")
            .findOne({ _id: definition.id as never }))!.revision,
          1,
        );
      },
    );

    await t.test(
      "pinned image credentials, environment names and the registered publication are enforced",
      async () => {
        const settings = bootstrapSettings();
        settings.runs.builtinToolCredentials = [
          { provider: imageProvider, credential: "Project staging" },
        ];
        await db
          .collection<Document & { _id: string }>("baseSettings")
          .insertOne({ _id: "base", settings });
        imageCredential = randomUUID();
        await assert.rejects(
          provisionBookletPolicy(db, actor, input, request, env),
          failure("DIFY_TOOL_CREDENTIAL_MISMATCH"),
        );
        imageCredential = f.credentialId;
        childSuffix = "[production]";
        await assert.rejects(
          provisionBookletPolicy(db, actor, input, request, env),
          failure("BOOKLET_PROVISIONING"),
        );
        childSuffix = "[staging]";
        managerPublication = randomUUID();
        await assert.rejects(
          provisionBookletPolicy(db, actor, input, request, env),
          failure("BOOKLET_PROVISIONING"),
        );
        managerPublication = f.managerWorkflowId;
        await assert.rejects(
          provisionBookletPolicy(
            db,
            actor,
            { ...input, expectedRevision: 2 },
            request,
            env,
          ),
          failure("BOOKLET_PROVISIONING"),
        );
        assert.equal(
          await db.collection("bookletWorkflowPolicies").countDocuments(),
          0,
        );
      },
    );

    await t.test(
      "apply binds the booklet adapter and inserts one validated policy",
      async () => {
        const applied = await provisionBookletPolicy(
          db,
          actor,
          { ...input, apply: true },
          request,
          env,
        );
        assert.equal(applied.applied, true);
        const record = await db
          .collection("orchestrators")
          .findOne({ _id: definition.id as never });
        assert.equal(record!.revision, 2);
        assert.deepEqual(record!.definition.domainAdapter, {
          id: "booklet",
          version: "2",
        });
        assert.equal(
          await db.collection("orchestratorVersions").countDocuments(),
          1,
        );
        const rows = await db
          .collection("bookletWorkflowPolicies")
          .find({})
          .toArray();
        assert.equal(rows.length, 1);
        assert.deepEqual(
          {
            profileId: rows[0].profileId,
            profileRevision: rows[0].profileRevision,
            orchestratorId: rows[0].orchestratorId,
            configurationRevision: rows[0].configurationRevision,
          },
          {
            profileId: "profile",
            profileRevision: 1,
            orchestratorId: definition.id,
            configurationRevision: 2,
          },
        );
        validateBookletSuiteV2(rows[0].suite, {
          workflowId: f.managerWorkflowId,
          graph: rows[0].managerGraph,
        });
        assert.equal(
          await db
            .collection("auditEvents")
            .countDocuments({ event: "booklet-workflow-policy-provisioned" }),
          1,
        );
      },
    );

    await t.test(
      "repeats and changed capacity for the same profile revision are refused",
      async () => {
        await assert.rejects(
          provisionBookletPolicy(
            db,
            actor,
            { ...input, apply: true },
            request,
            env,
          ),
          failure("BOOKLET_PROVISIONING"),
        );
        await assert.rejects(
          provisionBookletPolicy(
            db,
            actor,
            { ...input, expectedRevision: 2, apply: true },
            request,
            env,
          ),
          failure("BOOKLET_PROVISIONING"),
        );
        await db
          .collection("orchestrators")
          .updateOne(
            { _id: definition.id as never },
            { $set: { revision: 3 } },
          );
        await assert.rejects(
          provisionBookletPolicy(
            db,
            actor,
            {
              ...input,
              expectedRevision: 3,
              capacity: { ...capacity, maxStoryPages: 4 },
              apply: true,
            },
            request,
            env,
          ),
          failure("BOOKLET_PROVISIONING"),
        );
        assert.equal(
          await db.collection("bookletWorkflowPolicies").countDocuments(),
          1,
        );
      },
    );
  } finally {
    await client.close();
    await repl.stop();
  }
});
