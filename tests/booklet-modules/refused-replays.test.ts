/* eslint-disable @typescript-eslint/no-explicit-any -- Actions and stored records are untyped JSON here, as the exchange reads them. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  defaultImageModel,
  fillAction,
  type FillRevision,
  type FillStore,
  type FillWork,
} from "../../src/lib/server/booklets/fills-v2";

// P1a's exit: the requests staging's Manager actually sent and the app refused
// (journeys r2-after-1 and r3-fix1-1, 2026-12-16/17; private Run context removed),
// replayed as sent against the records those journeys held. Each one is now filled.
const sent: Record<string, any[]> = JSON.parse(
  readFileSync(
    new URL("./fixtures/refused-staging-requests.json", import.meta.url),
    "utf8",
  ),
);

/** The action's arguments, as the exchange passes them to the fills. */
const withoutAction = (action: any) =>
  Object.fromEntries(
    Object.entries(action).filter(([key]) => key !== "action"),
  ) as any;

type Saved = { id: string; kind: string; revision?: [string, string] };
function journey(
  subjects: { id: string; kind: string; artifacts: Saved[] }[],
  work: FillWork[] = [],
): FillStore {
  const rows: FillRevision[] = subjects.flatMap((subject) =>
    subject.artifacts.flatMap((artifact) =>
      artifact.revision
        ? [
            {
              _id: artifact.revision[0],
              artifactId: artifact.id,
              subjectId: subject.id,
              kind: artifact.kind,
              contentHash: artifact.revision[1],
              content: { kind: artifact.kind },
              assets: [],
            },
          ]
        : [],
    ),
  );
  return {
    production: {
      _id: "production",
      brief: { language: { tag: "en", direction: "ltr" } },
      creativeConfigSnapshot: {
        canvas: { width: 1024, height: 1024, mime: "image/png" },
        execution: { maxImageCalls: 10 },
      },
      subjects: subjects.map((subject) => ({
        id: subject.id,
        kind: subject.kind,
        artifacts: subject.artifacts.map((artifact) => ({
          id: artifact.id,
          kind: artifact.kind,
          currentRevisionId: artifact.revision?.[0] ?? null,
          acceptedRevisionId: null,
        })),
      })),
    },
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
    async work(callId) {
      return work.find((row) => row.callId === callId) ?? null;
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
}

// r2-after-1 at its style sample: the concept, style and sample specification saved.
const styleRevision: [string, string] = [
  "33ff5cdc-96e0-4be8-a74f-cb9b9de2013f",
  "7b49b2ddab34068dbc09b2a428d3c2c8df97c96debd81e7ed543af364cc0c80d",
];
const r2 = () =>
  journey([
    {
      id: "book",
      kind: "book",
      artifacts: [
        {
          id: "book-concept",
          kind: "concept",
          revision: [
            "0751e435-2685-491b-82e3-288072e2e674",
            "64446c8290e62e3e09cdef338809df45a5cb4e41500f533244947bb51361ef78",
          ],
        },
        { id: "book-style", kind: "style", revision: styleRevision },
      ],
    },
    {
      id: "style-sample-1",
      kind: "style-sample",
      artifacts: [
        {
          id: "style-sample-1-spec",
          kind: "image-spec",
          revision: [
            "20b977f4-4ce0-4d1f-986d-e1b753e07ce5",
            "5cb5df0a9d9457fbd7386251823fe3682933896f3ed429c4a02495ab7d577498",
          ],
        },
        { id: "style-sample-1-reference", kind: "reference" },
      ],
    },
    {
      id: "nour",
      kind: "character",
      artifacts: [
        { id: "nour-image-spec", kind: "image-spec" },
        { id: "nour-reference", kind: "reference" },
      ],
    },
  ]);

/** A prepared picture request: the purchased settings and the subject's own kind. */
function assertPrepared(filled: any, imageKind: string) {
  const input = filled.items[0].input;
  assert.equal(input.imageKind, imageKind);
  assert.equal(input.settings.format, "png");
  assert.equal(input.settings.model, defaultImageModel);
  assert.deepEqual(input.settings.canvas, { width: 1024, height: 1024 });
  assert.equal(input.lettering, undefined);
}

for (const name of ["r2-after-1-45", "r2-after-1-49", "r2-after-1-53"])
  test(`${name}: the style sample's preparation, as sent, is filled`, async () => {
    const action = sent[name].find((a) => a.action === "service");
    const args = withoutAction(action);
    const filled = await fillAction("service", args, r2());
    // The spliced style revisionId (r2-after-1-49) resolves by its hash.
    const style = filled.sources.find(
      (s: any) => s.artifactId === "book-style",
    );
    assert.deepEqual([style.revisionId, style.contentHash], styleRevision);
    assert.equal(
      new Set(filled.sources.map((s: any) => s.revisionId)).size,
      filled.sources.length,
    );
    assert.deepEqual(filled.registration.targets, ["style-sample-1-reference"]);
    assertPrepared(filled, "style-sample");
  });

// r3-fix1-1: the description review and the style sample's preparation.
const r3 = () =>
  journey([
    {
      id: "book",
      kind: "book",
      artifacts: [
        {
          id: "book-style",
          kind: "style",
          revision: [
            "1e9ae905-a6bb-4394-b1df-790099e37459",
            "498701af4771cb25ea8a2628e28bea9601d90854b3388b0419729d575b45a285",
          ],
        },
      ],
    },
    {
      id: "nour",
      kind: "character",
      artifacts: [
        {
          id: "char-nour-description",
          kind: "description",
          revision: [
            "a8cfc900-a4d0-40f2-8e3b-1b7fee411cf6",
            "b99fe16b7ca50f1ddf2d7ca9320b5323f3cfb23a304f8112fdf54ec32b01e727",
          ],
        },
      ],
    },
    {
      id: "forest-style-sample",
      kind: "style-sample",
      artifacts: [
        {
          id: "forest-style-sample-spec",
          kind: "image-spec",
          revision: [
            "faf07847-3135-44b5-b183-4b3c2892897d",
            "1d730007f55c68459e2d030f1e744e171202bc5d7cd01206af4632ac0a9ed693",
          ],
        },
        { id: "forest-style-sample-reference", kind: "reference" },
      ],
    },
  ]);

test("r3-fix1-1-29: a review sent with operation create becomes a text review", async () => {
  const args = withoutAction(sent["r3-fix1-1-29"][0]);
  const filled = await fillAction("service", args, r3());
  assert.equal(filled.operation, "text");
  assert.equal(
    filled.items[0].input.targetHash,
    "b99fe16b7ca50f1ddf2d7ca9320b5323f3cfb23a304f8112fdf54ec32b01e727",
  );
  assert.deepEqual(filled.registration.targets, ["char-nour-description"]);
});

test("r3-fix1-1-69: a preparation sent with format image/png takes the purchased format", async () => {
  const args = withoutAction(sent["r3-fix1-1-69"][0]);
  const filled = await fillAction("service", args, r3());
  assertPrepared(filled, "style-sample");
  assert.deepEqual(filled.registration.targets, [
    "forest-style-sample-reference",
  ]);
});

test("r3-fix1-1-81: retaining the one output, as sent, passes unchanged", async () => {
  const args = withoutAction(sent["r3-fix1-1-81"][0]);
  const filled = await fillAction(
    "retain_original",
    args,
    journey(
      [],
      [
        {
          callId: args.callId,
          service: "image-executor",
          operation: "generate",
          status: "succeeded",
          targetIds: [],
          resultPayload: { items: [{ outputs: [{ key: args.outputKey }] }] },
        } as unknown as FillWork,
      ],
    ),
  );
  assert.equal(filled.outputKey, args.outputKey);
  assert.equal(filled.callId, args.callId);
});

test("no replayed request is refused", async () => {
  for (const [name, actions] of Object.entries(sent))
    for (const { action, ...args } of actions) {
      if (action === "index") continue;
      const store = name.startsWith("r2") ? r2() : r3();
      await fillAction(action, args, store).catch((error) =>
        assert.fail(`${name} ${action}: ${String(error)}`),
      );
    }
});

// Book 1, staging 2026-12-26 (Run 4bdc0009, Manager run 108df0e9): two characters'
// pictures sent in one decision with both specifications as sources. The app draws them
// one by one, and each kept both specifications, so neither could be prepared.
const revisionOf = (n: number): [string, string] => [
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  String(n).padStart(64, "0"),
];
const twoCharacters = () =>
  journey([
    {
      id: "book",
      kind: "book",
      artifacts: [{ id: "book-style", kind: "style", revision: revisionOf(1) }],
    },
    ...["fen", "olive"].map((id, n) => ({
      id,
      kind: "character",
      artifacts: [
        {
          id: `${id}-image-spec`,
          kind: "image-spec",
          revision: revisionOf(2 + n),
        },
        { id: `${id}-reference`, kind: "reference" },
      ],
    })),
  ]);

for (const target of ["fen", "olive"])
  test(`108df0e9: ${target}'s picture is prepared from its own specification when both are cited`, async () => {
    for (const sources of [
      ["fen-image-spec", "olive-image-spec"],
      ["fen-image-spec", "olive-image-spec", "book-style"],
      [
        {
          artifactId: "fen-image-spec",
          revisionId: revisionOf(2)[0],
          contentHash: revisionOf(2)[1],
        },
        { artifactId: "olive-image-spec" },
      ],
    ]) {
      const filled: any = await fillAction(
        "service",
        {
          service: "image-executor",
          operation: "prepare",
          callId: "prepare-character-references-1",
          items: [{ targetId: target }],
          sources,
        } as any,
        twoCharacters(),
      );
      assert.deepEqual(filled.sources.map((s: any) => s.artifactId).sort(), [
        "book-style",
        `${target}-image-spec`,
      ]);
      assertPrepared(filled, "character");
    }
  });

test("two pages' pictures sent in one decision each keep their own page specification", async () => {
  const pages = journey([
    {
      id: "book",
      kind: "book",
      artifacts: [
        { id: "book-style", kind: "style", revision: revisionOf(1) },
        { id: "book-layout", kind: "book-layout", revision: revisionOf(2) },
      ],
    },
    ...["page-1", "page-2"].map((id, n) => ({
      id,
      kind: "page",
      artifacts: [
        {
          id: `${id}-page-spec`,
          kind: "page-spec",
          revision: revisionOf(3 + n),
        },
        { id: `${id}-image`, kind: "page-image" },
      ],
    })),
  ]);
  for (const target of ["page-1", "page-2"]) {
    const filled: any = await fillAction(
      "service",
      {
        service: "image-executor",
        operation: "prepare",
        callId: "prepare-pages-1",
        items: [{ targetId: target }],
        sources: ["page-1-page-spec", "page-2-page-spec", "book-style"],
      } as any,
      pages,
    );
    assert.deepEqual(filled.sources.map((s: any) => s.artifactId).sort(), [
      "book-layout",
      "book-style",
      `${target}-page-spec`,
    ]);
  }
});
