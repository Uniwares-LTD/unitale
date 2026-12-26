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
import {
  managerIneligibility,
  provisionBookletPolicy,
} from "../../src/lib/server/booklets/provisioning";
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
      // K12: the picture lanes run the same specialist.
      for (const lane of graph.nodes)
        if (new RegExp(`^child-${role}-[1-5]$`).test(lane.id))
          lane.data.provider_id = node.data.provider_id;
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
    await db.collection<Document & { _id: string }>("accountAccess").insertOne({
      _id: actor.uid,
      role: "admin",
      status: "active",
      notBefore: 0,
    });
    const f = suiteFixture();
    let managerPublication = f.managerWorkflowId;
    let childSuffix = "[staging]";
    let imageCredential = f.credentialId;
    // Sync flag Dify reports for a role's tool on its nth read in one preview.
    let toolSynced: (role: string, read: number) => boolean | undefined = () =>
      true;
    const toolReads = new Map<string, number>();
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
          return {
            name: c.toolName,
            workflow_app_id: c.appId,
            ...((synced) => (synced === undefined ? {} : { synced }))(
              toolSynced(
                role,
                toolReads.set(role, (toolReads.get(role) ?? 0) + 1).get(role)!,
              ),
            ),
          };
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
    await db.collection("orchestrators").insertOne({
      _id: definition.id as never,
      revision: 1,
      definition,
      validated: true,
      updatedAt: new Date(),
    });
    await ownFixtureApp(f.managerAppId, db, env);
    const input = {
      orchestratorId: definition.id,
      capacity,
      retryDefaults: { paidLlm: 1, paidImage: 0, nonPaid: 2 },
      reviewer: { id: "review-policy", revision: 1 },
    };
    const refused = (pattern: RegExp) => (error: unknown) =>
      error instanceof AppError &&
      error.code === "BOOKLET_PROVISIONING" &&
      pattern.test(error.message);
    const preview = (over: Record<string, unknown> = {}) =>
      provisionBookletPolicy(db, actor, { ...input, ...over }, request, env);
    const apply = async (over: Record<string, unknown> = {}) => {
      const seen = await preview(over);
      return provisionBookletPolicy(
        db,
        actor,
        {
          ...input,
          ...over,
          expectedRevision: seen.revision,
          expectedSuite: seen.suiteFingerprint,
          apply: true,
        },
        request,
        env,
      );
    };
    const count = () =>
      db.collection("bookletWorkflowPolicies").countDocuments();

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
        const seen = await preview();
        assert.equal(seen.applied, false);
        assert.equal(seen.revision, 1);
        assert.match(seen.suiteFingerprint, /^[a-f0-9]{64}$/);
        assert.equal(seen.bindsAdapter, true);
        assert.equal(seen.configurationRevision, 2);
        assert.deepEqual(seen.children, f.children);
        assert.equal(
          seen.reviewer.publicationId,
          f.children["quality-reviewer"].workflowId,
        );
        assert.equal(await count(), 0);
        assert.equal(
          (await db
            .collection("orchestrators")
            .findOne({ _id: definition.id as never }))!.revision,
          1,
        );
      },
    );

    await t.test(
      "pinned image credentials, environment names, publications and the previewed suite are enforced",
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
          preview(),
          failure("DIFY_TOOL_CREDENTIAL_MISMATCH"),
        );
        imageCredential = f.credentialId;
        childSuffix = "[production]";
        await assert.rejects(preview(), refused(/named for this environment/));
        childSuffix = "[staging]";
        for (const role of roles) {
          toolSynced = (r) => r !== role;
          await assert.rejects(
            preview(),
            refused(new RegExp(`${role} Workflow Tool is not synced`)),
          );
        }
        toolSynced = () => undefined;
        await assert.rejects(preview(), refused(/not synced/));
        // Synced when first read, then a republish leaves it unsynced.
        toolReads.clear();
        toolSynced = (_, read) => read === 1;
        await assert.rejects(preview(), refused(/not synced/));
        toolSynced = () => true;
        managerPublication = randomUUID();
        await assert.rejects(preview(), refused(/not the registered version/));
        managerPublication = f.managerWorkflowId;
        await assert.rejects(
          preview({ expectedRevision: 2 }),
          refused(/changed/),
        );
        await assert.rejects(
          preview({ apply: true }),
          refused(/Preview before/),
        );
        await assert.rejects(
          preview({
            expectedRevision: 1,
            expectedSuite: "0".repeat(64),
            apply: true,
          }),
          refused(/Dify changed since the preview/),
        );
        assert.equal(await count(), 0);
      },
    );

    await t.test(
      "apply binds the booklet adapter and inserts one validated policy",
      async () => {
        // imageChecks is optional, but only 1 or 2.
        await assert.rejects(preview({ imageChecks: 3 }));
        assert.equal((await preview({ imageChecks: 2 })).applied, false);
        const applied = await apply();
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
        // Provisioned without imageChecks: the policy runs one check (D5).
        assert.equal(rows[0].imageChecks, undefined);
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
      "repeats and a changed capacity for one profile revision are refused",
      async () => {
        await assert.rejects(preview(), refused(/already has a policy/));
        await db
          .collection("orchestrators")
          .updateOne(
            { _id: definition.id as never },
            { $set: { revision: 3 } },
          );
        await assert.rejects(
          preview({ capacity: { ...capacity, maxStoryPages: 4 } }),
          refused(/different capacity/),
        );
        assert.equal(await count(), 1);
      },
    );

    await t.test(
      "an already bound Manager gains a second profile without a revision bump",
      async () => {
        const second = { capacity: { ...capacity, id: "profile-two" } };
        const seen = await preview(second);
        assert.equal(seen.bindsAdapter, false);
        assert.equal(seen.configurationRevision, 3);
        await apply(second);
        assert.equal(
          (await db
            .collection("orchestrators")
            .findOne({ _id: definition.id as never }))!.revision,
          3,
        );
        assert.equal(
          await db.collection("orchestratorVersions").countDocuments(),
          1,
        );
        assert.equal(await count(), 2);
      },
    );

    await t.test(
      "another enabled Manager serving the profile blocks provisioning until disabled",
      async () => {
        const other = orchestratorSchema.parse({
          ...definition,
          id: "dify-other",
          domainAdapter: { id: "booklet", version: "2" },
        });
        await db.collection("orchestrators").insertOne({
          _id: other.id as never,
          revision: 1,
          definition: other,
          validated: true,
          updatedAt: new Date(),
        });
        const third = { capacity: { ...capacity, id: "profile-three" } };
        await db.collection("bookletWorkflowPolicies").insertOne({
          profileId: "profile-three",
          profileRevision: 1,
          orchestratorId: other.id,
          configurationRevision: 1,
          capacity: third.capacity,
        });
        await assert.rejects(
          preview(third),
          refused(/Another enabled Manager/),
        );
        await db
          .collection("orchestrators")
          .updateOne(
            { _id: other.id as never },
            { $set: { "definition.enabled": false } },
          );
        assert.equal((await preview(third)).applied, false);
      },
    );
  } finally {
    await client.close();
    await repl.stop();
  }
});

test("the Manager picker gives the same reasons provisioning refuses with", () => {
  const definition = orchestratorSchema.parse({
    id: "dify-manager",
    name: "Booklet Manager [staging]",
    description: "",
    order: 0,
    appId: randomUUID(),
    workflowId: randomUUID(),
    keyEnv: "DIFY_KEY_AUTO_FIXTURE",
    enabled: true,
    inputs: [],
    responseMode: "raw-v1",
    pricing: null,
    recovery: null,
  });
  const record = {
    _id: definition.id,
    revision: 1,
    definition,
    validated: true,
    updatedAt: new Date(),
  };
  assert.equal(managerIneligibility(record), null);
  const cases: [Partial<typeof record> & Record<string, unknown>, RegExp][] = [
    [{ lifecycle: "unregistered" }, /unregistered/],
    [{ availability: "missing" }, /missing/],
    [{ validated: false }, /not validated/],
    [{ definition: { ...definition, enabled: false } }, /disabled/],
    [{ definition: { ...definition, responseMode: undefined } }, /raw-v1/],
    [
      {
        definition: {
          ...definition,
          domainAdapter: { id: "other", version: "1" },
        },
      },
      /another domain adapter/,
    ],
  ];
  for (const [over, reason] of cases)
    assert.match(
      String(managerIneligibility({ ...record, ...over } as never)),
      reason,
    );
});
