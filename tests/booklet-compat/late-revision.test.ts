/* eslint-disable @typescript-eslint/no-explicit-any -- Requests and stored records are untyped JSON here, as the exchange and the specialists read them. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import {
  fillAction,
  type FillRevision,
  type FillStore,
} from "../../src/lib/server/booklets/fills-v2";
import { fingerprint } from "../../src/lib/server/foundation/canonical";

// A late story change sends the work built on the old story back through revise
// (staging 2026-12-21: five pauses in a row on one book, each a different gap on that path).
// Each revision is sent the way the Manager sent it there, filled by the app, and checked
// by the specialist's own validate step, so a missing baseline, feedback or source fails
// here instead of on staging.
const root = resolve("docs/features/booklet-generation/workflow-package");
const python =
  process.env.BOOKLET_PYTHON ??
  (existsSync("output/tooling/python312/python.exe")
    ? resolve("output/tooling/python312/python.exe")
    : "python3");
function validate(role: string, request: object) {
  const app = parse(readFileSync(resolve(root, role, "workflow.yaml"), "utf8"));
  const code = app.workflow.graph.nodes.find((n: any) => n.id === "validate")
    .data.code;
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
          references: [],
          execution_ready: "true",
        },
      }),
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}

const revision = (
  _id: string,
  artifactId: string,
  content: any,
  sources: { artifactId: string; revisionId: string }[] = [],
): FillRevision =>
  ({
    _id,
    artifactId,
    subjectId: "book",
    kind: content.kind,
    contentHash: fingerprint(content),
    content,
    assets: [],
    sources,
  }) as FillRevision;
const concept = (premise: string) => ({
  kind: "concept",
  title: "The Hungry Boy and the Ship",
  premise,
  audience: "Early readers.",
  tone: "Whimsical.",
  constraints: [],
});
const outline = (summary: string) => ({
  kind: "outline",
  summary,
  beats: [{ id: "beat-1", summary }],
});
const rows: FillRevision[] = [
  revision("concept-1", "book-concept", concept("He eats the navies.")),
  revision("concept-2", "book-concept", concept("He eats the crew.")),
  revision("outline-1", "book-outline", outline("The navies are eaten.")),
  revision("outline-2", "book-outline", outline("The crew is eaten.")),
  revision(
    "manuscript-1",
    "book-manuscript",
    { kind: "manuscript", units: [{ id: "unit-1", text: "The navies." }] },
    [
      { artifactId: "book-concept", revisionId: "concept-1" },
      { artifactId: "book-outline", revisionId: "outline-1" },
    ],
  ),
  revision(
    "manuscript-2",
    "book-manuscript",
    { kind: "manuscript", units: [{ id: "unit-1", text: "The crew." }] },
    [
      { artifactId: "book-concept", revisionId: "concept-2" },
      { artifactId: "book-outline", revisionId: "outline-2" },
    ],
  ),
  revision(
    "style-1",
    "book-style",
    {
      kind: "style",
      direction: "Warm watercolour.",
      letteringDirection: "Rounded.",
      exclusions: [],
    },
    [
      { artifactId: "book-concept", revisionId: "concept-1" },
      { artifactId: "book-outline", revisionId: "outline-1" },
      { artifactId: "book-manuscript", revisionId: "manuscript-1" },
    ],
  ),
];
const accepted = (id: string, kind: string, revisionId: string) => ({
  id,
  kind,
  currentRevisionId: revisionId,
  acceptedRevisionId: revisionId,
});
const production = {
  _id: "production",
  brief: { language: { tag: "en", direction: "ltr" }, text: "A hungry boy." },
  creativeConfigSnapshot: {
    storyPages: 4,
    includeCover: true,
    maxCharacters: 3,
    maxLocations: 2,
    maxPanelsPerPage: 3,
    canvas: { width: 1024, height: 1024, mime: "image/png" },
    execution: { maxImageCalls: 10 },
  },
  subjects: [
    {
      id: "book",
      kind: "book",
      artifacts: [
        accepted("book-concept", "concept", "concept-2"),
        accepted("book-outline", "outline", "outline-2"),
        accepted("book-manuscript", "manuscript", "manuscript-2"),
        accepted("book-style", "style", "style-1"),
      ],
    },
  ],
};
const store: FillStore = {
  production,
  facts: null,
  async revisions(ids) {
    return rows.filter((row) => ids.includes(row._id));
  },
  async revisionsWithHash(artifactId, contentHash) {
    return rows
      .filter(
        (row) =>
          row.artifactId === artifactId && row.contentHash === contentHash,
      )
      .map((row) => row._id);
  },
  async work() {
    return null;
  },
  async findings() {
    return [];
  },
  async reviewed() {
    return [];
  },
  ownerId: "owner",
  async asset() {
    return null;
  },
};
/** The child request the exchange sends: the filled action, its sources with content. */
function childRequest(filled: any) {
  return {
    contractVersion: 2,
    invocationId: "inv-" + filled.callId,
    callId: filled.callId,
    service: filled.service,
    operation: filled.operation,
    intent: filled.intent,
    items: filled.items,
    sources: filled.sources.map((source: any) => ({
      ...source,
      content: rows.find((row) => row._id === source.revisionId)!.content,
    })),
    references: filled.references ?? [],
    constraints: filled.constraints ?? {},
  };
}

test("a style made from the old story is revised with what the art-director needs", async () => {
  // As run bd58ed86 sent it: only the target, citing the story.
  const filled = await fillAction(
    "service",
    {
      service: "art-director",
      callId: "revise-book-style-1",
      operation: "style",
      intent: "revise",
      items: [{ targetId: "book" }],
      sources: ["book-concept", "book-outline", "book-manuscript"],
    },
    store,
  );
  const request = childRequest(filled);
  assert.equal(request.items[0].baseline, "style-1");
  assert.match(request.items[0].feedback, /made from an earlier book-concept/);
  assert.ok(
    request.sources.some((s: any) => s.revisionId === "style-1"),
    "the style it revises is a source",
  );
  assert.doesNotThrow(() => validate("art-director", request));
});

test("a revision with the Manager's own feedback still reads what it revises", async () => {
  // The manuscript before it in that book was rewritten from the story alone.
  const filled = await fillAction(
    "service",
    {
      service: "manuscript",
      callId: "refresh-manuscript",
      operation: "write",
      intent: "revise",
      items: [{ targetId: "book", feedback: "The navies are the crew." }],
      sources: ["book-concept", "book-outline"],
    },
    store,
  );
  const request = childRequest(filled);
  assert.equal(request.items[0].baseline, "manuscript-2");
  assert.equal(request.items[0].feedback, "The navies are the crew.");
  assert.ok(request.sources.some((s: any) => s.revisionId === "manuscript-2"));
  assert.doesNotThrow(() => validate("manuscript", request));
});
