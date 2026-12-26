import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import sharp from "sharp";
import type { ToolContext } from "../../src/lib/server/mcp/tools";
import { database } from "../../src/lib/server/mongo";
import { adminAuth } from "../../src/lib/server/firebase";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import {
  readAiModes,
  resolveAiModes,
  updateAiModes,
  type AiMode,
} from "../../src/lib/server/booklets/ai-modes";
import { bookletAdminView } from "../../src/lib/server/booklets/admin";
import {
  assetSource,
  callOriginSchema,
  evidenceStatus,
  fakeParts,
  fakeProductions,
  readCallOrigin,
  recordCallOrigin,
  revisionSource,
  simulatedEvidenceId,
} from "../../src/lib/server/booklets/call-origins";
import { fakeResult } from "../../src/lib/server/booklets/fake-results";
import {
  readManagerModel,
  updateManagerModel,
} from "../../src/lib/server/booklets/manager-model";
import { renderPlaceholder } from "../../src/lib/server/booklets/placeholder";
import { createBookletMcpToolsV2 } from "../../src/lib/server/booklets/mcp-tools-v2";
import { observeBookletNodeV2 } from "../../src/lib/server/booklets/observations-v2";
import { bookDocumentSchema } from "../../src/lib/server/booklets/documents";
import {
  productionV2Schema,
  type ProductionV2,
  type RevisionV2,
  type WorkV2,
} from "../../src/lib/server/booklets/documents-v2";
import type { AiJob } from "../../src/lib/server/ai/jobs";
import {
  createCreditIndexes,
  grantCredits,
} from "../../src/lib/server/store/credits";
import { bookletsServerExtension } from "../../src/project/booklets/server";
import { clearWorkerAccountCache } from "../../src/lib/server/worker-authorization";
import example from "../../docs/features/booklet-generation/model-document-example.json";

const owner = "owner";
const admin = { uid: "admin", auth_time: 1 };
const sha = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

// The published specialists' own Code nodes, not a copy of their rules.
function runNativeCode(
  role: string,
  id: string,
  args: Record<string, unknown>,
) {
  const graph = parseYaml(
    readFileSync(
      // Revision 29's code nodes run from the frozen fixture; 0.4.0 removes them (#64).
      role === "manager"
        ? "tests/booklet-compat/fixtures/manager-rev29.yaml"
        : `docs/features/booklet-generation/workflow-package/${role}/workflow.yaml`,
      "utf8",
    ),
  ).workflow.graph;
  const executed = spawnSync(
    process.env.BOOKLET_PYTHON ?? "python3",
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(v['code'],s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({
        code: graph.nodes.find((node: { id: string }) => node.id === id).data
          .code,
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

function fixtureProduction(
  language = "en",
  ids = { p: "production", order: "order" },
) {
  const source = example.collections.bookletProductions[0];
  const artifact = (id: string, kind: string) => ({
    id,
    kind,
    currentRevisionId: null,
    acceptedRevisionId: null,
  });
  return productionV2Schema.parse({
    ...source,
    _id: ids.p,
    documentVersion: 2,
    ownerId: owner,
    bookletId: "book-" + ids.p,
    orderId: ids.order,
    brief: {
      ...source.brief,
      language: { tag: language, direction: language === "ar" ? "rtl" : "ltr" },
    },
    creativeConfigSnapshot: {
      ...source.creativeConfigSnapshot,
      storyPages: 2,
      includeCover: true,
      maxCharacters: 2,
      maxLocations: 2,
    },
    lifecycleState: "in-progress",
    version: 1,
    mutationLease: null,
    fenceCounter: 0,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    creationHash: fingerprint(ids),
    imageChecks: 1,
    discardedImages: 0,
    checkpointVersion: 0,
    checkpoint: null,
    retryPolicy: { paidLlm: 2, paidImage: 0, nonPaid: 3 },
    subjects: [
      {
        id: "book",
        kind: "book",
        label: "Book",
        pageRole: null,
        artifacts: [
          "concept",
          "outline",
          "manuscript",
          "roster",
          "style",
          "book-layout",
        ].map((kind) => artifact("a-" + kind, kind)),
      },
      {
        id: "mira",
        kind: "character",
        label: "Mira",
        pageRole: null,
        artifacts: [
          artifact("a-mira", "description"),
          artifact("a-mira-spec", "image-spec"),
        ],
      },
      {
        id: "forest",
        kind: "location",
        label: "Forest",
        pageRole: null,
        artifacts: [
          artifact("a-forest", "description"),
          artifact("a-forest-spec", "image-spec"),
        ],
      },
      {
        id: "sample",
        kind: "style-sample",
        label: "Sample",
        pageRole: null,
        artifacts: [
          artifact("a-sample", "reference"),
          artifact("a-sample-spec", "image-spec"),
        ],
      },
      ...[
        ["cover", "cover"],
        ["page-1", "story"],
        ["page-2", "story"],
      ].map(([id, pageRole]) => ({
        id,
        kind: "page",
        label: id,
        pageRole,
        artifacts: [
          artifact(`a-${id}-spec`, "page-spec"),
          artifact(`a-${id}-image`, "page-image"),
        ],
      })),
    ],
  });
}

// Revision 29's Fake path. Package 0.4.0 has no such nodes: the exchange simulates the
// step itself, covered by the Fake cases in booklet-exchange.test.ts (#59).
test("the Manager skips the specialist only when the app says the step is simulated", () => {
  const graph = parseYaml(
    readFileSync(
      // Revision 29's graph, frozen (#64).
      "tests/booklet-compat/fixtures/manager-rev29.yaml",
      "utf8",
    ),
  ).workflow.graph as {
    nodes: { id: string; data: Record<string, unknown> }[];
    edges: { source: string; target: string; sourceHandle: string }[];
  };
  const edge = (source: string, handle: string) =>
    graph.edges
      .filter((e) => e.source === source && e.sourceHandle === handle)
      .map((e) => e.target);
  assert.deepEqual(edge("dispatch-saved", "source"), ["simulated"]);
  assert.deepEqual(edge("simulated", "simulated"), ["simulated-result"]);
  assert.deepEqual(edge("simulated", "false"), ["service"]);
  assert.deepEqual(edge("simulated-result", "source"), ["action-result"]);
  const node = (id: string) => graph.nodes.find((n) => n.id === id)!.data;
  assert.ok(
    (node("action-result").variables as string[][]).some(
      ([id]) => id === "simulated-result",
    ),
  );
  // Both context reads and every dispatch announce the protocol. The read after an
  // action asks only for the checkpoint, fence and pending work (#64).
  for (const [id, request] of [
    ["context", '{"aiModeProtocol":1}'],
    ["after-context", '{"aiModeProtocol":1,"brief":true}'],
  ])
    assert.equal(
      (node(id).tool_parameters as { request: { value: string } }).request
        .value,
      request,
    );
  assert.match(String(node("guard").code), /"aiModeProtocol": 1\}\)/);

  const request = JSON.stringify({ callId: "c1", requestHash: "h".repeat(64) });
  const wrap = (body: unknown) => [{ result: body }];
  const result = {
    contractVersion: 2,
    invocationId: "i1",
    callId: "c1",
    service: "manuscript",
    operation: "write",
    status: "succeeded",
    items: [],
  };
  const real = {
    callId: "c1",
    requestHash: "h".repeat(64),
    status: "dispatching",
    fence: 3,
  };
  const fake = { ...real, status: "succeeded", simulated: true, result };
  assert.deepEqual(
    runNativeCode("manager", "dispatch-saved", { raw: wrap(real), request }),
    { ok: true, simulated: "real" },
  );
  assert.deepEqual(
    runNativeCode("manager", "dispatch-saved", { raw: wrap(fake), request }),
    { ok: true, simulated: "simulated" },
  );
  assert.deepEqual(
    runNativeCode("manager", "simulated-result", { raw: wrap(fake) }),
    {
      json: [{ ...result, simulated: true }],
    },
  );
  // A claimed simulation without its result, or a real answer claiming one, stops the Run.
  for (const raw of [
    { ...real, simulated: true },
    { ...real, simulated: false },
    { ...fake, result: null },
    { ...real, callId: "other" },
  ])
    assert.throws(() =>
      runNativeCode("manager", "dispatch-saved", { raw: wrap(raw), request }),
    );
  assert.throws(() =>
    runNativeCode("manager", "simulated-result", { raw: wrap(real) }),
  );
});

test("each environment resolves modes safely and production is always Real", () => {
  const missing = { kind: "missing" } as const;
  const invalid = { kind: "invalid" } as const;
  const row = (text: AiMode, image: AiMode) =>
    ({ kind: "valid", text, image }) as const;
  const real = { text: "real", image: "real" };
  const fake = { text: "fake", image: "fake" };
  for (const stored of [
    missing,
    invalid,
    row("fake", "fake"),
    row("real", "fake"),
  ])
    assert.deepEqual(resolveAiModes("production", stored), {
      modes: real,
      reason: "production",
      fakeAllowed: false,
    });
  for (const environment of ["local", "staging"]) {
    for (const text of ["real", "fake"] as const)
      for (const image of ["real", "fake"] as const)
        assert.deepEqual(resolveAiModes(environment, row(text, image)).modes, {
          text,
          image,
        });
    // D4: a missing setting is Real/Real, so staging never pauses for it.
    assert.deepEqual(resolveAiModes(environment, missing), {
      modes: real,
      reason: "default",
      fakeAllowed: true,
    });
    assert.equal(resolveAiModes(environment, invalid).modes, null);
  }
  assert.notDeepEqual(real, fake);
  for (const environment of [
    undefined,
    "",
    "Production",
    "prod",
    "Staging",
    "test",
  ]) {
    assert.deepEqual(resolveAiModes(environment, missing).modes, real);
    assert.equal(resolveAiModes(environment, row("fake", "real")).modes, null);
    assert.equal(resolveAiModes(environment, row("real", "fake")).modes, null);
    assert.deepEqual(
      resolveAiModes(environment, row("real", "real")).modes,
      real,
    );
    assert.equal(resolveAiModes(environment, missing).fakeAllowed, false);
  }
});

test("placeholders are exact, repeatable, distinct and visibly labelled", async () => {
  const base = {
    callId: "call-a",
    output: 0,
    width: 1024,
    height: 1536,
    format: "png" as const,
  };
  const first = await renderPlaceholder(base);
  assert.deepEqual(await renderPlaceholder(base), first);
  const seen = new Set([sha(first)]);
  for (const change of [{ output: 1 }, { output: 9 }, { callId: "call-b" }])
    seen.add(sha(await renderPlaceholder({ ...base, ...change })));
  assert.equal(seen.size, 4);
  for (const format of ["png", "jpeg", "webp"] as const)
    for (const [width, height] of [
      [1024, 640],
      [3840, 2160],
      [2160, 3840],
    ]) {
      const bytes = await renderPlaceholder({ ...base, format, width, height });
      const meta = await sharp(bytes).metadata();
      assert.deepEqual(
        [meta.width, meta.height, meta.format],
        [width, height, format],
      );
      assert.ok(
        bytes.length < 8 * 1024 * 1024,
        `${format} ${width}x${height} is ${bytes.length}`,
      );
      // Dark label blocks exist without any installed font.
      const { data, info } = await sharp(bytes)
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const dark =
        data.filter((value) => value < 60).length / (info.width * info.height);
      assert.ok(dark > 0.02 && dark < 0.4, `label coverage ${dark}`);
    }
});

test("every simulated text result passes the published specialist's own checks", () => {
  const description = (subjectKind: string) => ({
    kind: "description",
    name: "Mira",
    subjectKind,
    description: "A friend.",
    establishedFacts: ["yellow raincoat"],
    continuityConstraints: ["always smiling"],
  });
  const manuscript = {
    kind: "manuscript",
    units: [
      { id: "u0", texts: [{ id: "t0", kind: "title", text: "فانوس 🏮" }] },
      {
        id: "u1",
        texts: [
          { id: "t1", kind: "dialogue", text: "Hello 👋🏽", speaker: "Mira" },
          { id: "t2", kind: "narration", text: "She walked home." },
          { id: "t3", kind: "credit", text: "The end" },
        ],
      },
    ],
  };
  const source = (artifactId: string, content: unknown) => ({
    artifactId,
    revisionId: "r-" + artifactId,
    contentHash: fingerprint(content),
    content,
  });
  const sources = {
    none: [],
    manuscript: [source("a-manuscript", manuscript)],
    character: [source("a-mira", description("character"))],
    location: [source("a-forest", description("location"))],
  };
  const cases: [
    string,
    string,
    string,
    string,
    unknown[],
    Record<string, unknown>,
  ][] = [
    ["story-planner", "concept", "book", "a-concept", sources.none, {}],
    ["story-planner", "outline", "book", "a-outline", sources.none, {}],
    ["story-planner", "cast", "book", "a-roster", sources.none, {}],
    ["story-planner", "locations", "book", "a-roster", sources.none, {}],
    ["manuscript", "write", "book", "a-manuscript", sources.none, {}],
    [
      "manuscript",
      "reconcile_characters",
      "mira",
      "a-mira",
      sources.character,
      {},
    ],
    [
      "manuscript",
      "reconcile_locations",
      "forest",
      "a-forest",
      sources.location,
      {},
    ],
    ["art-director", "style", "book", "a-style", sources.none, {}],
    [
      "art-director",
      "sample_spec",
      "sample",
      "a-sample-spec",
      sources.none,
      {},
    ],
    [
      "art-director",
      "character_spec",
      "mira",
      "a-mira-spec",
      sources.character,
      { descriptionRevisionId: "r-a-mira" },
    ],
    [
      "art-director",
      "location_spec",
      "forest",
      "a-forest-spec",
      sources.location,
      { descriptionRevisionId: "r-a-forest" },
    ],
    [
      "page-composer",
      "paginate",
      "book",
      "a-book-layout",
      sources.manuscript,
      {},
    ],
  ];
  for (const language of ["en", "ar"]) {
    const production = fixtureProduction(language);
    const config = production.creativeConfigSnapshot;
    const constraints = {
      canvas: config.canvas,
      direction: production.brief.language.direction,
      storyPages: config.storyPages,
      includeCover: config.includeCover,
      maxPanelsPerPage: config.maxPanelsPerPage,
      maxCharacters: config.maxCharacters,
      maxLocations: config.maxLocations,
    };
    const make = (
      service: string,
      operation: string,
      intent: string,
      callId: string,
      targetId: string,
      artifactId: string,
      selected: unknown[],
      input: unknown,
    ) =>
      ({
        callId,
        targetIds: [artifactId],
        requestPayload: {
          contractVersion: 2,
          invocationId: "i-" + callId,
          callId,
          service,
          operation,
          intent,
          items: [{ itemId: "item", targetId, input }],
          sources: selected,
          references: [],
          constraints,
        },
      }) as unknown as WorkV2;
    const check = (work: WorkV2) => {
      const result = fakeResult(work, production);
      const request = work.requestPayload as { service: string };
      const packed = JSON.parse(
        runNativeCode(request.service, "pack", {
          request: JSON.stringify(request),
          response: { items: result.items },
        }).result,
      );
      assert.deepEqual(packed, JSON.parse(JSON.stringify(result)));
      assert.deepEqual(fakeResult(work, production), result);
      return result;
    };
    for (const [
      service,
      operation,
      target,
      artifact,
      selected,
      input,
    ] of cases) {
      const created = check(
        make(
          service,
          operation,
          "create",
          "create-" + operation,
          target,
          artifact,
          selected,
          input,
        ),
      );
      // A roster revision targets the book; a description revision its subject.
      const again = check(
        make(
          service,
          operation,
          "revise",
          "revise-" + operation,
          target,
          artifact,
          selected,
          input,
        ),
      );
      if (!["cast", "locations"].includes(operation))
        assert.notDeepEqual(
          again.items,
          created.items,
          operation + " must look revised",
        );
      if (
        operation !== "paginate" &&
        operation !== "cast" &&
        operation !== "locations"
      )
        assert.match(
          JSON.stringify(created),
          language === "ar" ? /نص تجريبي/ : /TEST SAMPLE/,
        );
    }
    for (const [operation, target, artifact] of [
      ["cast", "mira", "a-mira"],
      ["locations", "forest", "a-forest"],
    ])
      check(
        make(
          "story-planner",
          operation,
          "revise",
          "revise-one-" + operation,
          target,
          artifact,
          [],
          {},
        ),
      );
    const layoutWork = make(
      "page-composer",
      "paginate",
      "create",
      "layout",
      "book",
      "a-book-layout",
      sources.manuscript,
      {},
    );
    const layout = (
      check(layoutWork).items[0] as unknown as {
        proposals: { content: { pages: { id: string; role: string }[] } }[];
      }
    ).proposals[0].content;
    // Saving needs the book's own registered pages.
    assert.deepEqual(
      layout.pages.map((page) => page.id),
      ["cover", "page-1", "page-2"],
    );
    check(
      make(
        "page-composer",
        "compose",
        "create",
        "compose",
        "cover",
        "a-cover-spec",
        [source("a-book-layout", layout)],
        { pageIds: ["cover", "page-1", "page-2"] },
      ),
    );
    assert.throws(
      () =>
        fakeResult(
          make(
            "page-composer",
            "paginate",
            "create",
            "x",
            "book",
            "a-book-layout",
            [],
            {},
          ),
          production,
        ),
      /one selected manuscript is required/,
    );
  }
});

test("simulated text follows the request's idea, audience and title", () => {
  // Stage 2a (2026-12-15): fixed text contradicted the book, the real Manager
  // refused to build on it, and a Fake review gave it no findings to correct.
  const production = fixtureProduction("en");
  const work = (
    service: string,
    operation: string,
    artifactId: string,
    input: Record<string, unknown>,
    sources: unknown[] = [],
  ) =>
    ({
      callId: "call-" + operation,
      targetIds: [artifactId],
      requestPayload: {
        contractVersion: 2,
        invocationId: "i-" + operation,
        callId: "call-" + operation,
        service,
        operation,
        intent: "create",
        items: [{ itemId: "item", targetId: "book", input }],
        sources,
        references: [],
        constraints: {},
      },
    }) as unknown as WorkV2;
  const content = (result: ReturnType<typeof fakeResult>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test reads several content kinds
    (result.items[0] as unknown as { proposals: { content: any }[] })
      .proposals[0].content;
  const idea = "Two snails racing to the garden party";
  const concept = content(
    fakeResult(
      work("story-planner", "concept", "a-concept", {
        idea,
        audience: "Children aged four to six",
      }),
      production,
    ),
  );
  assert.match(concept.title, /Two snails racing/);
  assert.match(concept.premise, /Two snails racing to the garden party/);
  assert.equal(concept.audience, "Children aged four to six");
  const source = {
    artifactId: "a-concept",
    revisionId: "r-concept",
    contentHash: fingerprint(concept),
    content: concept,
  };
  const outline = content(
    fakeResult(
      work("story-planner", "outline", "a-outline", {}, [source]),
      production,
    ),
  );
  assert.match(outline.summary, /Two snails racing/);
  // The concept's own marker is not repeated inside the new text.
  assert.equal(outline.summary.match(/TEST SAMPLE/g)?.length, 1);
  assert.doesNotMatch(outline.summary, /short illustrated story/);
  const manuscript = content(
    fakeResult(
      work("manuscript", "write", "a-manuscript", {}, [source]),
      production,
    ),
  );
  const texts = manuscript.units.flatMap(
    (unit: { texts: { kind: string; text: string }[] }) => unit.texts,
  );
  assert.equal(
    texts.find((text: { kind: string }) => text.kind === "title").text,
    concept.title,
  );
  assert.match(texts[1].text, /Two snails racing/);
  assert.doesNotMatch(
    JSON.stringify([concept, outline, manuscript]),
    /lantern/i,
  );
  // Without a request or a concept, the brief names the story.
  const fallback = content(
    fakeResult(work("story-planner", "concept", "a-concept", {}), production),
  );
  assert.match(
    fallback.premise,
    new RegExp(production.brief.idea.slice(0, 20)),
  );
  assert.equal(fallback.audience, production.brief.audience);
});

test("the same journey works in all four modes through the real tools", async (t) => {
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
    MONGODB_DATABASE: "booklet_ai_modes_test",
  });
  // Server configuration is validated at sign-in, so an invalid environment is
  // already refused there. Switching just after it tests the mode rules alone.
  let environmentAfterSignIn: string | null | undefined;
  t.mock.method(adminAuth(), "getUser", async () => {
    if (environmentAfterSignIn === null) delete process.env.APP_ENV;
    else if (environmentAfterSignIn !== undefined)
      process.env.APP_ENV = environmentAfterSignIn;
    return {
      disabled: false,
      emailVerified: true,
      tokensValidAfterTime: "1970-01-01",
    };
  });
  const inEnvironment = async <T>(
    value: string | null,
    run: () => Promise<T>,
  ) => {
    environmentAfterSignIn = value;
    // The switch happens in the account lookup, which is otherwise cached.
    clearWorkerAccountCache();
    try {
      return await run();
    } finally {
      environmentAfterSignIn = undefined;
      process.env.APP_ENV = "local";
    }
  };
  let downloads = 0;
  let allowed: { url: string; bytes: Buffer } | null = null;
  t.mock.method(globalThis, "fetch", async (url: unknown) => {
    if (!allowed || String(url) !== allowed.url)
      throw new Error("Unexpected provider request");
    downloads++;
    return new Response(new Uint8Array(allowed.bytes), {
      headers: { "content-type": "image/png" },
    });
  });
  const db = database();
  const tools = new Map(
    createBookletMcpToolsV2(() => db).map((tool) => [tool.name, tool]),
  );
  const setModes = (text: AiMode, image: AiMode) =>
    db
      .collection("bookletSettings")
      .replaceOne(
        { _id: "ai-modes" as never },
        { text, image, updatedAt: new Date() },
        { upsert: true },
      );

  /** One funded in-progress book with its own Run, like the MCP suite's. */
  async function book(name: string, language = "en") {
    const ids = { p: "production-" + name, order: "order-" + name };
    const production = fixtureProduction(language, ids);
    const job = "run-" + name,
      flow = "flow-" + name,
      native = "native-" + name;
    const token = sha(name).slice(0, 43);
    const now = new Date();
    const config = production.creativeConfigSnapshot;
    await db.collection("bookletBooks").insertOne(
      bookDocumentSchema.parse({
        ...example.collections.bookletBooks[0],
        _id: production.bookletId,
        ownerId: owner,
        currentProductionId: production._id,
        createdAt: now,
        updatedAt: now,
      }) as never,
    );
    await db.collection("bookletProductions").insertOne(production as never);
    await db.collection("consumptionOrders").insertOne({
      _id: ids.order as never,
      activeWorkflow: flow,
      value: {
        schemaVersion: 1,
        id: ids.order,
        ownerId: owner,
        targetId: production._id,
        idempotencyKey: ids.order,
        inputHash: "a".repeat(64),
        state: "started",
        chargedCredits: 50,
        refundedCredits: 0,
        chargeLedgerId: "ledger-" + name,
        startedAt: now.toISOString(),
        expiresAt: null,
        createdAt: now.toISOString(),
        terms: {
          identity: {
            id: config.id,
            revision: config.revision,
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
      _id: flow as never,
      orderId: ids.order,
      uid: owner,
      state: "active",
      jobId: job,
    });
    const policy = (await db.collection("bookletWorkflowPolicies").findOne())!;
    await db.collection("aiJobs").insertOne({
      _id: job as never,
      uid: owner,
      authTime: 1,
      status: "running",
      cancelRequested: false,
      runId: native,
      execution: {
        status: "running",
        workflowId: policy.suite.managerWorkflowId,
      },
      consumption: { orderId: ids.order, workflowId: flow },
      run: {
        logicalId: "logical-" + name,
        configurationRevision: 1,
        orchestrator: {
          id: "booklet-v2",
          responseMode: "raw-v1",
          workflowId: policy.suite.managerWorkflowId,
        },
        target: {
          adapter: "booklet",
          version: "2",
          kind: "booklet-production",
          id: production._id,
        },
      },
    });
    await db.collection("runCapabilities").insertOne({
      _id: sha(token) as never,
      uid: owner,
      jobId: job,
      clientId: "fixture",
      operations: [...tools.keys()],
      expiresAt: new Date(Date.now() + 300000),
    });
    const invoke = async (tool: string, request: unknown) => {
      const value = await tools
        .get(`booklet_${tool}_v2`)!
        .run({ runContext: token, request: JSON.stringify(request) }, {
          clientId: "fixture",
          signal: new AbortController().signal,
        } as unknown as ToolContext);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- typed by each tool
      return (value as any).result;
    };
    const fence = async (): Promise<number> =>
      (await invoke("context", {})).fence;
    const observe = async (
      service: string,
      result: unknown,
      callId: string,
    ) => {
      const parent = (await db
        .collection<AiJob>("aiJobs")
        .findOne({ _id: job }))!;
      const session = db.client.startSession();
      try {
        await session.withTransaction(async () =>
          observeBookletNodeV2(
            db,
            parent,
            {
              runId: native,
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
            session,
          ),
        );
      } finally {
        await session.endSession();
      }
    };
    const register = async (
      child: Record<string, unknown>,
      targets: string[],
    ) =>
      invoke("begin_work", {
        action: "register",
        childRequest: child,
        requestHash: fingerprint(child),
        targets,
        fence: await fence(),
      });
    const dispatch = async (
      child: Record<string, unknown>,
      at?: number,
      protocol = true,
    ) =>
      invoke("begin_work", {
        action: "dispatch",
        callId: child.callId,
        requestHash: fingerprint(child),
        fence: at ?? (await fence()),
        ...(protocol ? { aiModeProtocol: 1 } : {}),
      });
    const getWork = async (callId: string) =>
      (await db
        .collection<WorkV2>("bookletWork")
        .findOne({ productionId: production._id, callId }))!;
    return {
      production,
      job,
      native,
      invoke,
      fence,
      observe,
      register,
      dispatch,
      getWork,
    };
  }
  type Book = Awaited<ReturnType<typeof book>>;
  const child = (
    service: string,
    operation: string,
    callId: string,
    extra: Record<string, unknown>,
  ) => ({
    contractVersion: 2,
    invocationId: "i-" + callId,
    callId,
    service,
    operation,
    intent: "create",
    sources: [],
    references: [],
    constraints: {},
    ...extra,
  });
  const write = (callId: string) =>
    child("manuscript", "write", callId, {
      items: [{ itemId: "item", targetId: "book", input: {} }],
    });

  // What a customer pays with. None of this may depend on a mode.
  const originExample = JSON.parse(
    readFileSync(
      "docs/features/booklet-generation/model-document-example.json",
      "utf8",
    ),
  ).v2StorageExamples.callOrigin;
  assert.equal(
    callOriginSchema.parse({
      ...originExample,
      createdAt: new Date(originExample.createdAt),
    })._id,
    simulatedEvidenceId(originExample).slice("simulated:".length),
  );
  const money = async (b: Book) => ({
    // Reading a wallet bumps its lock counter and time; balances must not move.
    wallets: await db
      .collection("creditWallets")
      .find({}, { projection: { revision: 0, updatedAt: 0 } })
      .sort({ _id: 1 })
      .toArray(),
    lots: await db.collection("creditLots").find().sort({ _id: 1 }).toArray(),
    operations: await db
      .collection("creditOperations")
      .find()
      .sort({ _id: 1 })
      .toArray(),
    refunds: await db
      .collection("consumptionRefunds")
      .find()
      .sort({ _id: 1 })
      .toArray(),
    workflows: await db
      .collection("consumptionWorkflows")
      .find()
      .sort({ _id: 1 })
      .toArray(),
    ledger: await db
      .collection("creditLedger")
      .find()
      .sort({ _id: 1 })
      .toArray(),
    reservations: await db
      .collection("creditReservations")
      .find()
      .sort({ _id: 1 })
      .toArray(),
    order: await db
      .collection("consumptionOrders")
      .findOne({ _id: b.production.orderId as never }),
    charges: await db.collection("consumptionCharges").find().toArray(),
    allocations: await db.collection("consumptionAllocations").find().toArray(),
    limits: (await db
      .collection<ProductionV2>("bookletProductions")
      .findOne({ _id: b.production._id }))!.creativeConfigSnapshot,
  });

  try {
    await createCreditIndexes(db);
    await grantCredits(db, owner, "fixture", {
      amount: 100,
      source: "purchase",
      reference: "fixture",
    });
    await bookletsServerExtension.indexes!(db);
    const migration = bookletsServerExtension.migrations!.find(
      (m) => m.id === "booklets:0005-call-origins",
    )!;
    await migration.run(db);
    await migration.run(db);
    const fakeRunMigration = bookletsServerExtension.migrations!.find(
      (m) => m.id === "booklets:0006-fake-runs",
    )!;
    await fakeRunMigration.run(db);
    await fakeRunMigration.run(db);
    // Release activation needs a declared phase and a passing verifier.
    for (const declared of [migration, fakeRunMigration]) {
      assert.equal(declared.releasePhase, "before-release");
      await declared.verify!(db);
    }
    await db.collection("accountAccess").insertOne({
      _id: admin.uid as never,
      role: "admin",
      status: "active",
      notBefore: 0,
      revision: 1,
      updatedAt: new Date(),
    });
    const exported = parseYaml(
      readFileSync(
        "docs/features/booklet-generation/workflow-package/manager/workflow.yaml",
        "utf8",
      ),
    );
    const graph = exported.workflow.graph as {
      nodes: { id: string; data: Record<string, unknown> }[];
    };
    const manifest = JSON.parse(
      readFileSync(
        "docs/features/booklet-generation/workflow-package/manifest.json",
        "utf8",
      ),
    );
    // A picture lane (K12) runs the same specialist as the step alone.
    for (const node of graph.nodes) {
      const lane = /^(child-.+)-[1-5]$/.exec(node.id);
      if (lane) node.data.provider_id = "configured-" + lane[1];
    }
    const children = Object.fromEntries(
      graph.nodes
        .filter((n) => /^child-.*[a-z]$/.test(n.id))
        .map((node) => {
          node.data.provider_id = "configured-" + node.id;
          return [
            node.id.slice(6),
            {
              appId: randomUUID(),
              workflowId: randomUUID(),
              providerId: node.data.provider_id,
              toolName: node.data.tool_name,
            },
          ];
        }),
    ) as Record<string, { workflowId: string }>;
    const config = fixtureProduction().creativeConfigSnapshot;
    await db.collection("bookletWorkflowPolicies").insertOne({
      profileId: config.executionProfileId,
      profileRevision: config.executionProfileRevision,
      orchestratorId: "booklet-v2",
      configurationRevision: 1,
      managerGraph: graph,
      suite: {
        managerWorkflowId: randomUUID(),
        children,
        providerPackages: manifest.requiredPlugins.map(
          (p: { installedPackageIdentifier: string }) =>
            p.installedPackageIdentifier,
        ),
      },
      reviewer: {
        id: "review-policy",
        revision: 1,
        publicationId: children["quality-reviewer"].workflowId,
      },
    });

    /** Write text, prepare and make a picture, then review that picture. */
    async function journey(b: Book, text: AiMode, image: AiMode) {
      const name = b.production._id.slice("production-".length);
      const textCall = write("write-" + name);
      await b.register(textCall, ["a-manuscript"]);
      const sent = await b.dispatch(textCall);
      if (text === "fake") assert.equal(sent.simulated, true);
      else {
        assert.deepEqual(Object.keys(sent).sort(), [
          "callId",
          "fence",
          "requestHash",
          "status",
        ]);
        assert.equal(sent.status, "dispatching");
        const result = JSON.parse(
          runNativeCode("manuscript", "pack", {
            request: JSON.stringify(textCall),
            response: {
              items: [
                {
                  itemId: "item",
                  status: "succeeded",
                  proposals: [
                    {
                      subjectId: "book",
                      kind: "manuscript",
                      content: {
                        units: [
                          {
                            id: "u",
                            texts: [
                              {
                                id: "t",
                                kind: "narration",
                                text: "Real fixture",
                              },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          }).result,
        );
        await b.observe("manuscript", result, textCall.callId);
      }
      const story = await b.getWork(textCall.callId);
      const savedStory = await b.invoke("save_revision", {
        artifactId: "a-manuscript",
        content: { callId: textCall.callId, itemId: "item", proposalIndex: 0 },
        sources: [],
        assets: [],
        evidence: story.evidenceIds,
        mutationKey: "save-" + name,
        fence: await b.fence(),
      });
      // The first picture locks the story, which needs the manuscript accepted
      // (#251): recorded here directly (fixture state only).
      await db.collection("bookletProductions").updateOne(
        { _id: b.production._id as never },
        {
          $set: {
            "subjects.$[].artifacts.$[a].acceptedRevisionId":
              savedStory.revisionId,
          },
        },
        { arrayFilters: [{ "a.id": "a-manuscript" }] },
      );

      const contents = [
        {
          kind: "image-spec",
          purpose: "Show the style",
          requiredFeatures: [],
          style: "watercolor",
        },
        {
          kind: "style",
          direction: "warm",
          letteringDirection: "none",
          exclusions: [],
        },
      ];
      const template = (await db
        .collection<RevisionV2>("bookletRevisions")
        .findOne({ _id: savedStory.revisionId }))!;
      const rows = contents.map((content, i) => ({
        ...template,
        _id: `${name}-source-${i}`,
        artifactId: i ? "a-style" : "a-sample-spec",
        subjectId: i ? "book" : "sample",
        kind: content.kind,
        content,
        contentHash: fingerprint(content),
        sources: [],
        assets: [],
      }));
      await db.collection("bookletRevisions").insertMany(rows as never);
      const sources = rows.map((row) => ({
        artifactId: row.artifactId,
        revisionId: row._id,
        contentHash: row.contentHash,
        content: row.content,
      }));
      const prepare = child("image-executor", "prepare", "prepare-" + name, {
        sources,
        items: [
          {
            itemId: "item",
            targetId: "sample",
            input: {
              imageKind: "style-sample",
              specification: contents[0],
              style: contents[1],
              settings: {
                mode: "generate",
                model: "gpt-image-2.5-sunburst",
                count: 2,
                canvas: { width: 1024, height: 1024 },
                quality: "high",
                background: "opaque",
                format: "png",
              },
            },
          },
        ],
      });
      await b.register(prepare, ["a-sample"]);
      // Never simulated. Outside an exchange it also stays native (inside one the app
      // computes a picture's Prepare itself, #64).
      assert.equal((await b.dispatch(prepare)).status, "dispatching");
      const prepared = JSON.parse(
        runNativeCode("image-executor", "validate", {
          request: JSON.stringify(prepare),
        }).result,
      );
      await b.observe("image-executor", prepared, prepare.callId);

      const inspect = async (
        review: ReturnType<typeof child>,
        target: string,
        positions: number[],
        synthetic: boolean,
      ) => {
        await b.register(review, ["a-sample"]);
        const reviewed = await b.dispatch(review);
        assert.equal(reviewed.simulated ?? false, synthetic);
        const pack = (proposal: unknown) =>
          JSON.parse(
            runNativeCode("quality-reviewer", "pack", {
              request: JSON.stringify(review),
              response: {
                items: [
                  {
                    itemId: "item",
                    status: "succeeded",
                    proposals: [proposal],
                  },
                ],
              },
            }).result,
          );
        let result;
        if (synthetic) {
          result = reviewed.result;
          // The published Reviewer would pack exactly the same envelope.
          assert.deepEqual(
            pack(structuredClone(result.items[0].proposals[0])),
            result,
          );
        } else {
          result = pack({
            kind: "assessment",
            subjectId: target,
            content: {
              coverage: {
                targetIds: ["a-sample"],
                referencePositions: positions,
              },
              disposition: "pass",
              findings: [],
              limitations: [],
            },
          });
          await b.observe("quality-reviewer", result, review.callId);
        }
        const nativeLocator = {
          runId: b.native,
          nodeId: "child-quality-reviewer",
          executionId: review.callId + "-execution",
        };
        const simulatedLocator = { simulatedCallId: review.callId };
        const assess = async (executionLocator: unknown) =>
          b.invoke("record_assessment", {
            assessment: result.items[0].proposals[0].content,
            executionLocator,
            fence: await b.fence(),
          });
        // The other kind of evidence never works.
        await assert.rejects(
          assess(synthetic ? nativeLocator : simulatedLocator),
        );
        assert.equal(
          (await assess(synthetic ? simulatedLocator : nativeLocator)).complete,
          true,
        );
      };
      // The request review has no picture, so it follows Text mode alone.
      const preflight = child(
        "quality-reviewer",
        "image_request",
        "preflight-" + name,
        {
          sources,
          items: [
            {
              itemId: "item",
              input: {
                targetIds: ["a-sample"],
                targetHash: prepared.items[0].prepared.requestHash,
                prepared: prepared.items[0].prepared,
                referencePositions: [],
              },
            },
          ],
        },
      );
      await inspect(preflight, "a-sample", [], text === "fake");

      const generate = child("image-executor", "generate", "generate-" + name, {
        sources,
        items: [
          {
            itemId: "item",
            targetId: "sample",
            input: { prepared: prepared.items[0].prepared },
          },
        ],
      });
      await b.register(generate, ["a-sample"]);
      const made = await b.dispatch(generate);
      const output = generate.callId + ":0";
      let native: Record<string, unknown> | undefined;
      if (image === "fake") {
        assert.equal(made.result.items[0].outputs.length, 2);
        await assert.rejects(
          b.invoke("retain_original", {
            callId: generate.callId,
            outputKey: output,
            nativeFile: { type: "image" },
            fence: await b.fence(),
          }),
          /exact observed native image output/,
        );
      } else {
        assert.equal(made.status, "dispatching");
        const files = [0, 1].map(() => {
          const related_id = randomUUID();
          return {
            id: related_id,
            type: "image",
            transfer_method: "tool_file",
            related_id,
            url: `https://offline.invalid/files/tools/${related_id}.png?timestamp=1&nonce=fixture&sign=fixture`,
          };
        });
        await b.observe(
          "image-executor",
          JSON.parse(
            runNativeCode("image-executor", "generate-result", {
              request: JSON.stringify(generate),
              files,
            }).result,
          ),
          generate.callId,
        );
        native = files[0];
        allowed = {
          url: files[0].url,
          bytes: await sharp({
            create: {
              width: 1024,
              height: 1024,
              channels: 3,
              background: "green",
            },
          })
            .png()
            .toBuffer(),
        };
        Object.assign(process.env, {
          DIFY_MODE: "live",
          DIFY_BASE_URL: "https://offline.invalid/v1",
        });
      }
      const retain = {
        callId: generate.callId,
        outputKey: output,
        fence: await b.fence(),
        ...(native ? { nativeFile: native } : {}),
      };
      const before = downloads;
      const { asset } = await b.invoke("retain_original", retain);
      assert.deepEqual(
        (await b.invoke("retain_original", retain)).asset,
        asset,
      );
      assert.equal(downloads - before, image === "real" ? 1 : 0);
      allowed = null;
      delete process.env.DIFY_MODE;
      delete process.env.DIFY_BASE_URL;
      assert.deepEqual(
        [asset.width, asset.height, asset.mime],
        [1024, 1024, "image/png"],
      );
      const identity = { assetId: asset.id, sha256: asset.sha256 };
      const picture = await b.invoke("save_revision", {
        artifactId: "a-sample",
        content: { kind: "reference", asset: identity },
        sources: sources.map(({ artifactId, revisionId, contentHash }) => ({
          artifactId,
          revisionId,
          contentHash,
        })),
        assets: [identity],
        evidence: (await b.getWork(generate.callId)).evidenceIds,
        mutationKey: "picture-" + name,
        fence: await b.fence(),
      });

      const pictureRow = (await db
        .collection<RevisionV2>("bookletRevisions")
        .findOne({ _id: picture.revisionId }))!;
      const review = child("quality-reviewer", "image", "review-" + name, {
        sources: [
          {
            artifactId: "a-sample",
            revisionId: picture.revisionId,
            contentHash: pictureRow.contentHash,
            content: pictureRow.content,
          },
        ],
        references: [{ ...identity, bytes: asset.bytes }],
        items: [
          {
            itemId: "item",
            targetId: "a-sample",
            input: {
              targetIds: ["a-sample"],
              targetHash: pictureRow.contentHash,
              referencePositions: [0],
            },
          },
        ],
      });
      const synthetic = text === "fake" || image === "fake";
      await inspect(review, "a-sample", [0], synthetic);

      for (const [callId, simulated] of [
        [textCall.callId, text === "fake"],
        [prepare.callId, false],
        [preflight.callId, text === "fake"],
        [generate.callId, image === "fake"],
        [review.callId, synthetic],
      ] as const) {
        const work = await b.getWork(callId);
        const origin = (await readCallOrigin(db, work))!;
        assert.equal(origin.simulated, simulated, callId);
        assert.equal(origin.requestHash, work.requestHash);
        assert.equal(!work.resultObservation, simulated, callId);
        if (simulated)
          assert.deepEqual(work.evidenceIds, [simulatedEvidenceId(work)]);
      }
      const reviewOrigin = await readCallOrigin(
        db,
        await b.getWork(review.callId),
      );
      assert.equal(
        reviewOrigin!.reason,
        text === "real" && image === "fake" ? "placeholder-review" : "mode",
      );
      // D3: a real creative call may use the placeholder as a reference; its
      // record says so. In Text Fake the call itself is simulated instead.
      const referenceCall = await db.client.withSession((session) =>
        session.withTransaction(async () =>
          recordCallOrigin(
            db,
            {
              ownerId: owner,
              productionId: b.production._id,
              callId: "d3-reference-" + text + image,
              service: "art-director",
              operation: "style",
              requestHash: fingerprint(["d3", text, image]),
              requestPayload: { references: [{ assetId: asset.id }] },
            } as unknown as WorkV2,
            await readAiModes(db, session),
            1,
            session,
          ),
        ),
      );
      assert.deepEqual(
        [referenceCall.source, referenceCall.reason],
        [
          text,
          text === "real" && image === "fake"
            ? "placeholder-reference"
            : "mode",
        ],
      );
      assert.equal(await assetSource(db, owner, asset.id), image);
      assert.equal(await revisionSource(db, pictureRow), image);
      assert.equal(await revisionSource(db, template), text);
      // What the creator's badges and TEST- file names are built from.
      const parts = {
        revisionIds: [template._id, pictureRow._id],
        assetIds: [asset.id],
      };
      assert.deepEqual(
        [...(await fakeParts(db, owner, parts))].sort(),
        [
          ...(text === "fake" ? [template._id] : []),
          ...(image === "fake" ? [pictureRow._id, asset.id] : []),
        ].sort(),
      );
      assert.equal((await fakeParts(db, "another-owner", parts)).size, 0);
      assert.equal(
        (await fakeProductions(db, owner, [b.production._id])).has(
          b.production._id,
        ),
        synthetic,
      );
      assert.equal(
        (await fakeProductions(db, "another-owner", [b.production._id])).size,
        0,
      );
      const usage = (await b.invoke("context", { aiModeProtocol: 1 })).usage;
      return {
        paidLlm: usage.workAttempts.paidLlm,
        paidImage: usage.workAttempts.paidImage,
        nonPaid: usage.workAttempts.nonPaid,
      };
    }

    const attempts: unknown[] = [];
    for (const [text, image] of [
      ["real", "real"],
      ["fake", "fake"],
      ["real", "fake"],
      ["fake", "real"],
    ] as const)
      await t.test(
        `Text ${text}, Image ${image}: same journey, same credits and same limits`,
        async () => {
          await setModes(text, image);
          const b = await book(
            `${text}-${image}`,
            text === "fake" ? "ar" : "en",
          );
          const opening = await money(b);
          // Empty lists would make the comparison below meaningless.
          for (const name of ["wallets", "lots", "ledger"] as const)
            assert.ok(opening[name].length, name);
          assert.ok(opening.order);
          const usageRows = await db.collection("aiUsage").countDocuments();
          attempts.push(await journey(b, text, image));
          assert.deepEqual(await money(b), opening);
          assert.deepEqual(attempts.at(-1), attempts[0]); // Package limits count every mode alike.
          assert.equal(
            await db.collection("aiUsage").countDocuments(),
            usageRows,
          );
          assert.equal(
            await evidenceStatus(db, owner, b.production._id),
            text === "real" && image === "real" ? "no-fake" : "contains-fake",
          );
        },
      );

    await t.test(
      "a switch changes only the next step, and an exact repeat never changes",
      async () => {
        await setModes("fake", "fake");
        const b = await book("switch");
        const first = write("switch-1");
        await b.register(first, ["a-manuscript"]);
        const at = await b.fence();
        const saved = await b.dispatch(first, at);
        await setModes("real", "real");
        assert.deepEqual(await b.dispatch(first, at), saved);
        const second = child("story-planner", "concept", "switch-2", {
          items: [{ itemId: "item", targetId: "book", input: {} }],
        });
        await b.register(second, ["a-concept"]);
        const secondAt = await b.fence();
        const real = await b.dispatch(second, secondAt);
        assert.equal(real.status, "dispatching");
        await setModes("fake", "fake");
        assert.deepEqual(await b.dispatch(second, secondAt), real); // Already sent: stays Real.
        assert.equal((await b.getWork("switch-2")).status, "dispatching");
        assert.equal(
          (await readCallOrigin(db, await b.getWork("switch-1")))!.source,
          "fake",
        );
        assert.equal(
          (await readCallOrigin(db, await b.getWork("switch-2")))!.source,
          "real",
        );
        assert.equal(
          await evidenceStatus(db, owner, b.production._id),
          "contains-fake",
        );
      },
    );

    await t.test(
      "unsafe modes, an older Manager and failed writes leave the step untouched",
      async () => {
        const b = await book("blocked");
        const call = write("blocked-1");
        await b.register(call, ["a-manuscript"]);
        const before = await db
          .collection("bookletProductions")
          .findOne({ _id: b.production._id as never });
        const refused = async (pattern: RegExp, protocol = true) => {
          await assert.rejects(b.dispatch(call, undefined, protocol), pattern);
          assert.equal((await b.getWork(call.callId)).status, "registered");
          assert.equal(
            await readCallOrigin(db, await b.getWork(call.callId)),
            null,
          );
          assert.deepEqual(
            await db
              .collection("bookletProductions")
              .findOne({ _id: b.production._id as never }),
            before,
          );
        };
        await setModes("fake", "real");
        await refused(/approved Manager update/, false);
        const old = (await b.invoke("context", {})).usage;
        assert.deepEqual(
          [old.canDispatch, old.reason],
          [false, "ai_modes_unavailable"],
        );
        assert.equal(
          (await b.invoke("context", { aiModeProtocol: 1 })).usage.canDispatch,
          true,
        );
        for (const environment of ["", "unknown", "Staging", null]) {
          const fence = await b.fence();
          await assert.rejects(
            inEnvironment(environment, () => b.dispatch(call, fence)),
            /unavailable or not allowed/,
            String(environment),
          );
          assert.equal((await b.getWork(call.callId)).status, "registered");
          assert.equal(
            await readCallOrigin(db, await b.getWork(call.callId)),
            null,
          );
        }
        // Production ignores the saved Fake and sends a Real call.
        const live = await book("production-env");
        const liveCall = write("production-1");
        await live.register(liveCall, ["a-manuscript"]);
        const liveFence = await live.fence();
        const sent = await inEnvironment("production", () =>
          live.dispatch(liveCall, liveFence),
        );
        assert.deepEqual(
          [sent.status, sent.simulated],
          ["dispatching", undefined],
        );
        assert.equal(
          (await readCallOrigin(db, await live.getWork(liveCall.callId)))!
            .source,
          "real",
        );
        await db
          .collection("bookletSettings")
          .updateOne({ _id: "ai-modes" as never }, { $set: { text: "maybe" } });
        await refused(/unavailable or not allowed/);
        // Production ignores even a malformed row and stays Real.
        process.env.APP_ENV = "production";
        assert.deepEqual((await readAiModes(db)).modes, {
          text: "real",
          image: "real",
        });
        process.env.APP_ENV = "local";
        await setModes("fake", "fake");
        await db.command({
          collMod: "bookletCallOrigins",
          validator: { blocked: true },
          validationLevel: "strict",
        });
        await refused(/failed validation/);
        await db.command({ collMod: "bookletCallOrigins", validator: {} });
        assert.equal((await b.dispatch(call)).simulated, true);
      },
    );

    await t.test(
      "a forged or native-marked simulated result is never trusted",
      async () => {
        await setModes("fake", "fake");
        const b = await book("forged");
        const call = write("forged-1");
        await b.register(call, ["a-manuscript"]);
        await b.dispatch(call);
        const original = await b.getWork(call.callId);
        const save = async (evidence: string[]) =>
          b.invoke("save_revision", {
            artifactId: "a-manuscript",
            content: { callId: call.callId, itemId: "item", proposalIndex: 0 },
            sources: [],
            assets: [],
            evidence,
            mutationKey: "forged",
            fence: await b.fence(),
          });
        const works = db.collection<WorkV2>("bookletWork");
        await works.updateOne(
          { _id: original._id },
          {
            $set: {
              resultObservation: {
                runId: "r",
                nodeId: "n",
                executionId: "e",
                retryIndex: null,
                iterationId: null,
                loopId: null,
              },
            },
          },
        );
        await assert.rejects(
          save(original.evidenceIds),
          /matching retained creative work/,
        );
        await works.updateOne(
          { _id: original._id },
          {
            $unset: { resultObservation: "" },
            $set: { evidenceIds: ["other"] },
          },
        );
        await assert.rejects(
          save(["other"]),
          /matching retained creative work/,
        );
        await works.updateOne(
          { _id: original._id },
          { $set: { evidenceIds: original.evidenceIds } },
        );
        await db
          .collection("bookletCallOrigins")
          .deleteOne({ callId: call.callId });
        await assert.rejects(
          save(original.evidenceIds),
          /matching retained creative work/,
        );
      },
    );

    await t.test(
      "fake parts stay marked through reuse, copies, mixed books and new versions",
      async () => {
        const who = "links",
          origins = db.collection("bookletCallOrigins");
        const call = async (
          productionId: string,
          callId: string,
          source: "real" | "fake",
        ) =>
          origins.insertOne(
            callOriginSchema.parse({
              _id: fingerprint([who, productionId, callId, "origin"]),
              ownerId: who,
              productionId,
              callId,
              requestHash: "a".repeat(64),
              source,
              reason: "mode",
              textMode: source,
              imageMode: source,
              modeVersion: "test",
              simulated: source === "fake",
              createdAt: new Date(),
            }) as never,
          );
        const asset = async (
          _id: string,
          productionId: string,
          operationId: string,
          originalAssetId: string | null = null,
        ) =>
          db.collection("bookletAssets").insertOne({
            _id,
            ownerId: who,
            productionId,
            operationId,
            originalAssetId,
          } as never);
        const part = async (
          _id: string,
          operationId: string,
          extra: Record<string, unknown> = {},
        ) => {
          const row = {
            _id,
            ownerId: who,
            productionId: "first",
            artifactId: _id,
            ordinal: 1,
            content: { kind: "concept" },
            assets: [],
            sources: [],
            provenance: { operationId },
            ...extra,
          };
          await db.collection("bookletRevisions").insertOne(row as never);
          return revisionSource(db, row as never);
        };
        await call("first", "real-call", "real");
        await call("first", "fake-call", "fake");
        await asset("real-original", "first", "real-call");
        await asset("fake-original", "first", "fake-call");
        await asset("fake-copy", "first", "resize", "fake-original");
        await asset("old-original", "first", "before-issue-59");
        assert.equal(await assetSource(db, who, "fake-copy"), "fake");
        assert.equal(await assetSource(db, who, "old-original"), "unknown");

        assert.equal(await part("text-real", "real-call"), "real");
        assert.equal(await part("text-fake", "fake-call"), "fake");
        assert.equal(await part("text-old", "before-issue-59"), "unknown");
        assert.equal(
          await part("rechecked", "real-call", {
            revalidatedFrom: "text-fake",
          }),
          "fake",
        );
        const second = { productionId: "second" };
        assert.equal(await part("reused", "reuse:text-fake", second), "fake");
        assert.equal(
          await part("reused-again", "reuse:reused", { productionId: "third" }),
          "fake",
        );
        const manifest = (id: string, text: string, assetId: string) =>
          part(id, "manifest:" + id, {
            content: { kind: "book-manifest" },
            sources: [{ revisionId: text }],
            assets: [{ assetId }],
          });
        assert.equal(
          await manifest("book-real", "text-real", "real-original"),
          "real",
        );
        assert.equal(
          await manifest("book-fake-picture", "text-real", "fake-copy"),
          "fake",
        );
        assert.equal(
          await manifest("book-fake-text", "text-fake", "real-original"),
          "fake",
        );
        // An older part has no record: no Fake badge, and it counts as Real (D8).
        assert.equal(
          await manifest("book-old", "text-old", "real-original"),
          "unknown",
        );
        assert.equal(
          (await fakeParts(db, who, { revisionIds: ["book-old"] })).size,
          0,
        );

        // A later all-Real version is still excluded if it reuses fake work.
        for (const version of ["second", "third", "clean"])
          await call(version, "real-call", "real");
        for (const version of ["second", "third", "clean"])
          await db.collection("bookletWork").insertOne({
            _id: "links-" + version,
            ownerId: who,
            productionId: version,
            callId: "real-call",
            actionKey: "links",
            retryOrdinal: 0,
            service: "manuscript",
            status: "succeeded",
          } as never);
        assert.deepEqual(
          await Promise.all(
            ["first", "second", "third", "clean", "never-recorded"].map((id) =>
              evidenceStatus(db, who, id),
            ),
          ),
          [
            "contains-fake",
            "contains-fake",
            "contains-fake",
            "no-fake",
            // D8: a version with no source records counts as Real.
            "no-fake",
          ],
        );
        // D8: "Start a new version" makes everything again, reusing nothing,
        // yet a version started from fake work stays marked.
        for (const [id, source] of [
          ["restarted", "first"],
          ["restarted-again", "restarted"],
          ["restarted-clean", "clean"],
        ])
          await db.collection("bookletProductions").insertOne({
            _id: id,
            ownerId: who,
            orderId: "order-" + id,
            sourceProductionId: source,
          } as never);
        assert.deepEqual(
          await Promise.all(
            ["restarted", "restarted-again", "restarted-clean"].map((id) =>
              evidenceStatus(db, who, id),
            ),
          ),
          ["contains-fake", "contains-fake", "no-fake"],
        );
        assert.deepEqual(
          [...(await fakeProductions(db, who, ["second", "third", "clean"]))],
          ["second", "third"],
        );
        assert.deepEqual(
          [
            ...(await fakeParts(db, who, {
              revisionIds: ["text-real", "reused-again", "text-old"],
              assetIds: ["fake-copy", "real-original"],
            })),
          ],
          ["reused-again", "fake-copy"],
        );
        assert.equal(
          (
            await fakeParts(db, owner, {
              revisionIds: ["text-fake"],
              assetIds: ["fake-copy"],
            })
          ).size,
          0,
        );
      },
    );

    await t.test(
      "versions made on the fake provider stay marked from their saved Run, whatever the environment says now",
      async () => {
        const who = "legacy-runs";
        // Older books have no source records; only the Run's binding remains.
        const run = (productionId: string, mode: "fake" | "live") =>
          db.collection("aiJobs").insertOne({
            _id: `legacy-${productionId}`,
            uid: who,
            createdAt: new Date(),
            binding: { mode },
            run: {
              target: { adapter: "booklet", version: "2", id: productionId },
            },
          } as never);
        await run("legacy-fake", "fake");
        await run("legacy-live", "live");
        await db.collection("bookletProductions").insertOne({
          _id: "legacy-restarted",
          ownerId: who,
          orderId: "order-legacy-restarted",
          sourceProductionId: "legacy-fake",
        } as never);
        const ids = ["legacy-fake", "legacy-live", "legacy-restarted"];
        const previous = process.env.DIFY_MODE;
        try {
          for (const mode of ["live", "fake", undefined]) {
            if (mode) process.env.DIFY_MODE = mode;
            else delete process.env.DIFY_MODE;
            assert.deepEqual(
              [...(await fakeProductions(db, who, ids))].sort(),
              ["legacy-fake", "legacy-restarted"],
            );
          }
          assert.equal(
            (await fakeProductions(db, "another-owner", ids)).size,
            0,
          );
          // The admin list shows versions excluded only by a fake-provider Run.
          const listed = (await bookletAdminView(db, admin)).simulated.books;
          assert.deepEqual(
            listed.find((row) => row.productionId === "legacy-fake"),
            { productionId: "legacy-fake", calls: 0, fakeRuns: 1 },
          );
          assert.ok(!listed.some((row) => row.productionId === "legacy-live"));
          // Both lookups (owner, and owner plus version) win on the partial
          // index of fake Runs only.
          for (const target of [{}, { "run.target.id": "legacy-fake" }]) {
            const explained = await db
              .collection("aiJobs")
              .find({
                uid: who,
                "run.target.adapter": "booklet",
                ...target,
                "binding.mode": "fake",
              })
              .explain();
            assert.match(
              JSON.stringify(explained.queryPlanner.winningPlan),
              /booklet_fake_runs/,
            );
          }
        } finally {
          if (previous === undefined) delete process.env.DIFY_MODE;
          else process.env.DIFY_MODE = previous;
        }
      },
    );

    await t.test(
      "only admins change modes; changes are audited, conflicts stop and Fake stays local",
      async () => {
        await setModes("real", "real");
        const view = async () => (await bookletAdminView(db, admin)).aiModes;
        const audits = () =>
          db
            .collection("auditEvents")
            .countDocuments({ event: "booklet-ai-modes-updated" });
        const opened = await view();
        const change = {
          text: "fake",
          image: "real",
          expectedVersion: opened.version,
        };
        await assert.rejects(
          updateAiModes(db, { uid: owner, auth_time: 1 }, change),
          /Administrator access is required/,
        );
        for (const bad of [
          { ...change, text: "maybe" },
          { ...change, extra: 1 },
          { text: "fake" },
        ])
          await assert.rejects(
            updateAiModes(db, admin, bad),
            /Check the submitted values/,
          );
        assert.equal(await audits(), 0);
        const saved = await updateAiModes(db, admin, change);
        assert.deepEqual(saved.modes, { text: "fake", image: "real" });
        assert.deepEqual(
          [
            saved.history[0].actorUid,
            saved.history[0].previous,
            saved.history[0].next,
          ],
          [
            admin.uid,
            { text: "real", image: "real" },
            { text: "fake", image: "real" },
          ],
        );
        assert.ok(saved.history[0].at);
        await assert.rejects(
          updateAiModes(db, admin, change),
          /changed after you opened/,
        );
        await updateAiModes(db, admin, {
          ...change,
          expectedVersion: saved.version,
        }); // No change, no audit.
        assert.equal(await audits(), 1);
        // The setting and its audit row are saved together or not at all.
        await db.command({
          collMod: "auditEvents",
          validator: { blocked: true },
          validationLevel: "strict",
        });
        await assert.rejects(
          updateAiModes(db, admin, {
            text: "real",
            image: "fake",
            expectedVersion: saved.version,
          }),
        );
        await db.command({ collMod: "auditEvents", validator: {} });
        assert.deepEqual((await view()).stored, {
          text: "fake",
          image: "real",
        });
        for (const environment of ["production", "Staging", "unknown"]) {
          process.env.APP_ENV = environment;
          await assert.rejects(
            updateAiModes(db, admin, {
              ...change,
              image: "fake",
              expectedVersion: saved.version,
            }),
            /not allowed in this environment/,
          );
        }
        process.env.APP_ENV = "production";
        const production = await view();
        assert.deepEqual(
          [production.modes, production.stored],
          [
            { text: "real", image: "real" },
            { text: "fake", image: "real" },
          ],
        ); // Reported, not used.
        process.env.APP_ENV = "local";
        await db
          .collection("bookletSettings")
          .updateOne({ _id: "ai-modes" as never }, { $set: { text: 7 } });
        const broken = await view();
        assert.deepEqual([broken.modes, broken.storedState], [null, "invalid"]);
        const repaired = await updateAiModes(db, admin, {
          text: "real",
          image: "real",
          expectedVersion: broken.version,
        });
        assert.deepEqual(repaired.modes, { text: "real", image: "real" });
        await db
          .collection("bookletSettings")
          .deleteOne({ _id: "ai-modes" as never });
        assert.equal((await view()).reason, "default");
        const summary = (await bookletAdminView(db, admin)).simulated;
        assert.ok(summary.text > 0 && summary.image > 0 && summary.reviews > 0);
        assert.ok(summary.books.length >= 3);
      },
    );

    await t.test(
      "only admins change the Manager model; changes are audited, conflicts stop and a bad row reads as Strong",
      async () => {
        const view = async () =>
          (await bookletAdminView(db, admin)).managerModel;
        const audits = () =>
          db
            .collection("auditEvents")
            .countDocuments({ event: "booklet-manager-model-updated" });
        const opened = await view();
        assert.deepEqual(
          [opened.value, opened.stored, opened.shipped],
          ["strong", null, "strong"],
        );
        assert.equal(await readManagerModel(db), "strong");
        const change = { value: "strong", expectedVersion: opened.version };
        await assert.rejects(
          updateManagerModel(db, { uid: owner, auth_time: 1 }, change),
          /Administrator access is required/,
        );
        for (const bad of [
          { ...change, value: "quick" },
          // No faster model has passed the decision replay (#271).
          { ...change, value: "fast" },
          { ...change, extra: 1 },
          { value: "strong" },
        ])
          await assert.rejects(
            updateManagerModel(db, admin, bad),
            /Check the submitted values/,
          );
        assert.equal(await audits(), 0);
        assert.equal((await view()).stored, null);
        // A row saved as Fast before that is still read, and can be changed to Strong.
        await db.collection("bookletSettings").insertOne({
          _id: "manager-model" as never,
          value: "fast",
          updatedAt: new Date(),
        });
        const before = await view();
        assert.deepEqual([before.value, before.storedState], ["fast", "valid"]);
        assert.equal(await readManagerModel(db), "fast");
        const toStrong = { ...change, expectedVersion: before.version };
        // The setting and its audit row are saved together or not at all.
        await db.command({
          collMod: "auditEvents",
          validator: { blocked: true },
          validationLevel: "strict",
        });
        await assert.rejects(updateManagerModel(db, admin, toStrong));
        await db.command({ collMod: "auditEvents", validator: {} });
        assert.equal(await readManagerModel(db), "fast");
        const saved = await updateManagerModel(db, admin, toStrong);
        assert.deepEqual(
          [
            saved.value,
            saved.history[0].actorUid,
            saved.history[0].previous,
            saved.history[0].next,
          ],
          ["strong", admin.uid, "fast", "strong"],
        );
        assert.equal(await readManagerModel(db), "strong");
        await assert.rejects(
          updateManagerModel(db, admin, toStrong),
          /changed after you opened/,
        );
        await updateManagerModel(db, admin, {
          ...change,
          expectedVersion: saved.version,
        }); // No change, no audit.
        assert.equal(await audits(), 1);
        // A malformed row reads as the shipped model and is repaired by the next save.
        await db
          .collection("bookletSettings")
          .updateOne({ _id: "manager-model" as never }, { $set: { value: 7 } });
        const broken = await view();
        assert.deepEqual(
          [broken.value, broken.storedState],
          ["strong", "invalid"],
        );
        assert.equal(await readManagerModel(db), "strong");
        const repaired = await updateManagerModel(db, admin, {
          value: "strong",
          expectedVersion: broken.version,
        });
        assert.deepEqual(
          [repaired.value, repaired.storedState],
          ["strong", "valid"],
        );
        await db
          .collection("bookletSettings")
          .deleteOne({ _id: "manager-model" as never });
      },
    );
  } finally {
    await db.client.close();
    await mongo.stop();
    for (const key of Object.keys(process.env))
      if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env, oldEnv);
  }
});
