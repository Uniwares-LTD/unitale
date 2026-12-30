/* eslint-disable @typescript-eslint/no-explicit-any -- Mutable JSON fixtures deliberately do not duplicate schemas as TypeScript contracts. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { fingerprint as hash } from "../../src/lib/server/foundation/canonical";
import { prepareResult } from "../../src/lib/server/booklets/prepare-v2";

// #64: the app computes a picture's Prepare itself. The package's real python and the
// TypeScript port run over one corpus: same canonical result, or both refuse.
const python =
  process.env.BOOKLET_PYTHON ??
  (process.platform === "win32" &&
  existsSync(resolve("output/tooling/python312/python.exe"))
    ? resolve("output/tooling/python312/python.exe")
    : "python3");
const app = parse(
  readFileSync(
    resolve(
      "docs/features/booklet-generation/workflow-package/image-executor/workflow.yaml",
    ),
    "utf8",
  ),
);
const code: string = app.workflow.graph.nodes.find(
  (n: any) => n.id === "validate",
).data.code;

/** The package's validate node on one request, with the originals attached by id. */
function packagePrepare(request: any): string | null {
  const refs: any[] = Array.isArray(request.references)
    ? request.references
    : [];
  const result = spawnSync(
    python,
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(compile(v['code'],'<actual-dsl-code>','exec'),s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({
        code,
        args: {
          request: JSON.stringify(request),
          references: refs.map((ref) => ({ id: ref.nativeFileId })),
        },
      }),
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  if (result.error) throw result.error;
  // A refusal is an exception raised inside the package code; anything else (no Python, a
  // crash outside the code) must fail the test, not count as a refusal.
  if (result.status !== 0) {
    if (/<actual-dsl-code>/.test(result.stderr)) return null;
    throw new Error("Python failed outside the package code: " + result.stderr);
  }
  return JSON.parse(result.stdout).result as string;
}
/** The registered request has no nativeFileId: the app never sees the attached files. */
const registered = (request: any) =>
  JSON.parse(
    JSON.stringify(request, (key, value) =>
      key === "nativeFileId" ? undefined : value,
    ),
  );

const text = (value: string, id = "text-1") => ({
  textId: id,
  kind: "dialogue",
  speaker: "character-1",
  start: 0,
  end: [...value].length,
  text: value,
});
function build(
  options: {
    kind?: "page" | "reference" | "sample";
    mode?: "generate" | "edit";
    intent?: "create" | "revise";
    lettering?: any[];
    settings?: any;
    refs?: number;
  } = {},
): any {
  const kind = options.kind ?? "page";
  const lettering =
    options.lettering ?? (kind === "page" ? [text("Hello, world.")] : []);
  const panels = [{ id: "panel-1", lettering, noText: lettering.length === 0 }];
  const canvas = { width: 1024, height: 1536 };
  const specification =
    kind === "page"
      ? { kind: "page-spec", pageId: "page-1", panels }
      : { kind: "image-spec", subject: "a fox", pose: ["sit", "stand"] };
  const style = { kind: "style", direction: "warm watercolor" };
  const contents: any[] = [specification, style];
  if (kind === "page")
    contents.push({
      kind: "book-layout",
      pages: [{ id: "page-1", panels }],
      canvas,
    });
  const refs = Array.from({ length: options.refs ?? 0 }, (_, i) => ({
    assetId: "asset-" + i,
    sha256: "a".repeat(63) + i,
    bytes: 1000 + i,
    nativeFileId: "file-" + i,
  }));
  return {
    contractVersion: 2,
    invocationId: "invocation-1",
    callId: "call-1",
    service: "image-executor",
    operation: "prepare",
    intent: options.intent ?? "create",
    items: [
      {
        itemId: "item-1",
        ...(options.intent === "revise"
          ? { targetId: "target-1", baseline: { a: 1 }, feedback: "warmer" }
          : {}),
        input: {
          imageKind: kind,
          specification,
          style,
          ...(kind === "page" ? { lettering } : {}),
          settings: {
            mode: options.mode ?? (refs.length ? "edit" : "generate"),
            model: "gpt-image-2.5-sunburst",
            count: 2,
            ...(kind === "page" ? { canvas } : {}),
            quality: "high",
            ...options.settings,
          },
        },
      },
    ],
    sources: contents.map((content, i) => ({
      artifactId: "source-" + i,
      revisionId: "revision-" + i,
      contentHash: hash(content),
      content,
    })),
    references: refs,
    constraints: {},
  };
}
const rejects = (name: string, change: (r: any) => void, make = build) => {
  const r = make();
  change(r);
  return [name, r] as [string, any];
};
/** Change the page specification only: the layout keeps its own copy of the panels. */
function spec(r: any, change: (x: any) => void) {
  r.sources[2].content = structuredClone(r.sources[2].content);
  change(r.sources[0].content);
  r.sources[0].contentHash = hash(r.sources[0].content);
}
/** One lettering span in the page specification, its layout and the input. */
function lettering(r: any, span: any) {
  r.sources[2].content = structuredClone(r.sources[2].content);
  r.sources[0].content.panels[0].lettering = [span];
  r.sources[2].content.pages[0].panels[0].lettering = [span];
  r.items[0].input.lettering = [span];
  r.sources[0].contentHash = hash(r.sources[0].content);
  r.sources[2].contentHash = hash(r.sources[2].content);
}
function withLettering(value: unknown) {
  const r = build({ kind: "reference" });
  r.items[0].input.lettering = value;
  return r;
}
const accepts: [string, any][] = [
  ["page, generate", build()],
  ["page, no lettering", build({ lettering: [] })],
  ["page, edit with references", build({ refs: 2 })],
  ["page, revise intent", build({ intent: "revise", refs: 1 })],
  ["reference kind", build({ kind: "reference" })],
  ["sample kind with an original", build({ kind: "sample", refs: 3 })],
  [
    "Arabic lettering",
    build({ lettering: [text("مرحبا بالعالم"), text("شكرا", "text-2")] }),
  ],
  [
    "non-BMP lettering",
    build({ lettering: [text("fox 🦊 𝒳 \u{1F9A1}\u{10FFFF}")] }),
  ],
  [
    "whitespace and control characters",
    build({
      lettering: [text('  two  spaces\n\ttab "quoted" \\ back\u2028 ')],
    }),
  ],
  [
    "numbers in settings",
    build({
      settings: {
        n: [0.1, 1e-7, 1.5e-7, 1e21, 123456789012345680000, -0, 2.5e300, 7],
      },
    }),
  ],
  [
    "key order",
    (() => {
      const r = build();
      r.items[0].input.settings = Object.fromEntries(
        Object.entries(r.items[0].input.settings).reverse(),
      );
      const { items, ...rest } = r;
      return { items, ...Object.fromEntries(Object.entries(rest).reverse()) };
    })(),
  ],
  [
    "unicode keys in settings",
    build({ settings: { ключ: 1, "𝒳": 2, "\uffff": 3, a: 4 } }),
  ],
];
const refusals: [string, any][] = [
  rejects("wrong version", (r) => (r.contractVersion = 1)),
  rejects("wrong service", (r) => (r.service = "story-planner")),
  rejects("private field", (r) => (r.secret = "x")),
  rejects("missing call id", (r) => delete r.callId),
  rejects("bad intent", (r) => (r.intent = "delete")),
  rejects("two items", (r) => r.items.push({ ...r.items[0], itemId: "b" })),
  rejects("no items", (r) => (r.items = [])),
  rejects("no sources", (r) => (r.sources = [])),
  rejects("missing style", (r) => delete r.items[0].input.style),
  rejects(
    "source hash mismatch",
    (r) => (r.sources[0].contentHash = "0".repeat(64)),
  ),
  rejects("source content missing", (r) => delete r.sources[1].content),
  rejects(
    "specification not a source",
    (r) => (r.items[0].input.specification = { kind: "page-spec" }),
  ),
  rejects("style kind", (r) => {
    r.items[0].input.style = { kind: "other" };
    r.sources[1].content = r.items[0].input.style;
    r.sources[1].contentHash = hash(r.sources[1].content);
  }),
  rejects(
    "lettering differs",
    (r) => (r.items[0].input.lettering = [text("changed")]),
  ),
  rejects(
    "canvas differs",
    (r) => (r.items[0].input.settings.canvas = { width: 1, height: 1 }),
  ),
  rejects("page missing from layout", (r) => {
    r.sources[0].content.pageId = "page-9";
    r.items[0].input.specification = r.sources[0].content;
    r.sources[0].contentHash = hash(r.sources[0].content);
  }),
  rejects(
    "mode mismatch, edit without originals",
    (r) => (r.items[0].input.settings.mode = "edit"),
  ),
  rejects("mode mismatch, generate with originals", (r) => {
    r.references = build({ refs: 1 }).references;
  }),
  rejects("duplicate original", (r) => {
    r.references = [
      ...build({ refs: 1 }).references,
      ...build({ refs: 1 }).references,
    ];
    r.items[0].input.settings.mode = "edit";
  }),
  rejects("oversized original", (r) => {
    r.references = build({ refs: 1 }).references;
    r.references[0].bytes = 8388609;
    r.items[0].input.settings.mode = "edit";
  }),
  rejects("seventeen originals", (r) => {
    r.references = build({ refs: 17 }).references;
    r.items[0].input.settings.mode = "edit";
  }),
  rejects(
    "reference kind invents lettering",
    (r) => (r.items[0].input.lettering = [text("x")]),
    () => build({ kind: "reference" }),
  ),
  rejects(
    "reference kind with a page specification",
    (r) => {
      r.items[0].input.specification = { kind: "page-spec" };
    },
    () => build({ kind: "reference" }),
  ),
  // Branches the first corpus left open.
  rejects("intent as an array", (r) => (r.intent = ["create"])),
  rejects("intent as a number", (r) => (r.intent = 1)),
  ...[0, -1, 5.5, true, "5", null].map((bytes) =>
    rejects("original bytes " + JSON.stringify(bytes), (r) => {
      r.references = build({ refs: 1 }).references;
      r.references[0].bytes = bytes;
      r.items[0].input.settings.mode = "edit";
    }),
  ),
  ...["assetId", "sha256"].map((key) =>
    rejects("original without " + key, (r) => {
      r.references = build({ refs: 1 }).references;
      delete r.references[0][key];
      r.items[0].input.settings.mode = "edit";
    }),
  ),
  ...["artifactId", "revisionId", "contentHash"].map((key) =>
    rejects("source without " + key, (r) => delete r.sources[0][key]),
  ),
  ...["sources", "items", "references"].flatMap((key) =>
    [null, "abc", 7].map((value) =>
      rejects(key + " as " + JSON.stringify(value), (r) => (r[key] = value)),
    ),
  ),
  rejects("empty settings", (r) => (r.items[0].input.settings = {})),
  rejects("settings as text", (r) => (r.items[0].input.settings = "x")),
  ...[null, 0, false].map((value) =>
    rejects(
      "lettering " + JSON.stringify(value) + " on a reference kind",
      (r) => (r.items[0].input.lettering = value),
      () => build({ kind: "reference" }),
    ),
  ),
  rejects(
    "lettering text that is not text",
    (r) => (r.items[0].input.lettering = [{ ...text("x"), text: 5 }]),
    () => build({ kind: "reference" }),
  ),
  rejects(
    "a lettering span without text",
    (r) => (r.items[0].input.lettering = [{ textId: "t" }]),
    () => build({ kind: "reference" }),
  ),
  rejects("panel id differs", (r) =>
    spec(r, (x) => (x.panels[0].id = "panel-9")),
  ),
  rejects("panel lettering differs", (r) =>
    spec(r, (x) => (x.panels[0].lettering = [text("other")])),
  ),
  rejects("panel noText differs", (r) =>
    spec(r, (x) => (x.panels[0].noText = !x.panels[0].noText)),
  ),
  rejects("panel count differs", (r) =>
    spec(r, (x) => x.panels.push({ ...x.panels[0], id: "panel-2" })),
  ),
  rejects("panel without a key", (r) =>
    spec(r, (x) => delete x.panels[0].noText),
  ),
  rejects("page specification kind", (r) =>
    spec(r, (x) => (x.kind = "image-spec")),
  ),
  rejects("style that is not an object", (r) => {
    r.items[0].input.style = "plain";
    r.sources[1].content = "plain";
    r.sources[1].contentHash = hash("plain");
  }),
  rejects(
    "a request over 262144 bytes",
    (r) => (r.constraints = { pad: "x".repeat(270000) }),
  ),
  rejects("no book-layout source on a page", (r) => r.sources.splice(2, 1)),
  rejects("two book-layout sources on a page", (r) => {
    const content = { ...r.sources[2].content, extra: 1 };
    r.sources.push({
      artifactId: "source-9",
      revisionId: "revision-9",
      contentHash: hash(content),
      content,
    });
  }),
  rejects(
    "canvas mismatch",
    (r) => (r.items[0].input.settings.canvas = { width: 2, height: 2 }),
  ),
  rejects(
    "settings without a mode",
    (r) => delete r.items[0].input.settings.mode,
  ),
  rejects("lone surrogate in lettering", (r) =>
    lettering(r, text("broken \ud800 text")),
  ),
];
const more: [string, any][] = [
  [
    "references with a url and extra keys",
    (() => {
      const r = build({ refs: 2 });
      r.references[0].url = "https://example.test/a.png";
      r.references[1].role = "character";
      return r;
    })(),
  ],
  [
    "an imageKind other than page is checked as a non-page kind",
    (() => {
      const r = build({ kind: "reference" });
      r.items[0].input.imageKind = "weird";
      return r;
    })(),
  ],
  ["lettering [] on a reference kind", withLettering([])],
  ["lettering empty text on a reference kind", withLettering("")],
  ["lettering {} on a reference kind", withLettering({})],
  [
    "revise intent with feedback",
    build({ intent: "revise", refs: 2, lettering: [text("Again")] }),
  ],
  ["eight originals", build({ refs: 8, settings: { count: 1 } })],
];
accepts.push(...more);

for (const [name, request] of accepts)
  test("app Prepare equals the package's: " + name, () => {
    const expected = packagePrepare(request);
    assert.ok(expected !== null, "the package accepts this request");
    const actual = prepareResult(registered(request));
    // Byte-identical canonical content, and the same stored object.
    assert.equal(hash(actual), hash(JSON.parse(expected)));
    assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(expected));
    const prepared = (actual.items as any[])[0].prepared;
    const { requestHash, ...body } = prepared;
    assert.equal(requestHash, hash(body));
  });
for (const [name, request] of refusals)
  test("app Prepare refuses what the package refuses: " + name, () => {
    assert.equal(packagePrepare(request), null, "the package refuses");
    assert.throws(() => prepareResult(registered(request)));
  });

// Knowingly stricter than the package: a page whose layout and specification both carry an
// empty string where a list of panels belongs. Python compares two empty strings as equal
// and goes on; the port wants lists. This is safe because registration parses the page
// specification and the layout with the content schema, which requires a list of panels,
// so no registered request can reach this case.
test("app Prepare is stricter than the package for non-list panels (safe: registration requires lists)", () => {
  const r = build({ lettering: [] });
  r.sources[2].content = structuredClone(r.sources[2].content);
  r.sources[0].content.panels = "";
  r.sources[2].content.pages[0].panels = "";
  r.sources[0].contentHash = hash(r.sources[0].content);
  r.sources[2].contentHash = hash(r.sources[2].content);
  assert.notEqual(packagePrepare(r), null, "the package accepts it");
  assert.throws(() => prepareResult(registered(r)));
});

test("a page's request keeps quote marks out and follows the book's reading direction (#251)", () => {
  const promptOf = (direction?: string, lettering?: any[]) => {
    const r = build({ lettering });
    if (direction) {
      r.sources[2].content.direction = direction;
      r.sources[2].contentHash = hash(r.sources[2].content);
    }
    const expected = packagePrepare(r);
    assert.ok(expected !== null);
    const actual = prepareResult(registered(r));
    assert.equal(hash(actual), hash(JSON.parse(expected)));
    return (actual.items as any[])[0].prepared.prompt as string;
  };
  assert.match(promptOf("rtl"), /top to bottom and right to left, and/);
  for (const prompt of [promptOf("ltr"), promptOf()])
    assert.match(
      prompt,
      /Add no quotation marks[^\n]*top to bottom and left to right, and put only dialogue in a bubble/,
    );
  assert.doesNotMatch(promptOf("ltr", []), /quotation marks/);
});

test("app Prepare equals the package's for matched reference labels and BOM-edged revise feedback (#251)", () => {
  const r = build({ lettering: [], mode: "edit", intent: "revise", refs: 1 });
  const ref = r.references[0];
  r.items[0].feedback = "\ufeff Fix Mia's hat. \u0085";
  const refContent = {
    kind: "reference",
    asset: { assetId: ref.assetId, sha256: ref.sha256 },
  };
  r.sources.push({
    artifactId: "char-nour-reference",
    revisionId: "rev-nour-ref",
    contentHash: hash(refContent),
    content: refContent,
  });
  const expected = packagePrepare(r);
  assert.ok(expected !== null);
  const actual = prepareResult(registered(r));
  assert.equal(hash(actual), hash(JSON.parse(expected)));
  const promptText = (actual.items as any[])[0].prepared.prompt as string;
  assert.match(promptText, /Attached picture 0 shows char-nour-reference\./);
  // Leo lost his new hat on two pages: Nora's own picture also showed him, in his old clothes.
  assert.match(
    promptText,
    /char-nour-reference\.\nUnless the specification or a correction asks otherwise, copy the look of anyone with a picture of their own only from that picture,/,
  );
  assert.match(promptText, /Correct this:\n\ufeff Fix Mia's hat\. \u0085\n/);
});
