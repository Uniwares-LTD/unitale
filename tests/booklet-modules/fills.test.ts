/* eslint-disable @typescript-eslint/no-explicit-any -- Actions and stored records are untyped JSON here, as the exchange reads them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askedForInput,
  askedForInputAbout,
  failedBeforeAnswers,
  keptContent,
  newSubjects,
} from "../../src/lib/server/booklets/documents-v2";
import { fingerprint } from "../../src/lib/server/foundation/canonical";
import { recordAnswers } from "../../src/lib/server/booklets/exchange-v2";
import {
  madeFromOlder,
  reviseAll,
} from "../../src/lib/server/booklets/staleness-v2";
import { unmadeItems } from "../../src/lib/server/booklets/mcp-tools-v2";
import {
  FillRefusal,
  creatorFacts,
  defaultImageModel,
  fillAction,
  withAppIndexes,
  type FillRevision,
  type FillStore,
  type FillWork,
} from "../../src/lib/server/booklets/fills-v2";

// One-package P1a: the exchange fills in what it knows before the guard checks an action.
// The refused requests of staging journeys r2-after-1 and r3-fix1-1 (2026-12-16/17),
// rewritten with only artifact and subject IDs, become complete requests here.

const revision = (
  _id: string,
  artifactId: string,
  subjectId: string,
  content: any,
  assets: FillRevision["assets"] = [],
): FillRevision => ({
  _id,
  artifactId,
  subjectId,
  kind: content.kind,
  contentHash: fingerprint(content),
  content,
  assets,
});
const style = {
  kind: "style",
  direction: "Soft watercolour shapes, warm evening light and gentle blues.",
  letteringDirection: "Large rounded lettering, easy for early readers.",
  exclusions: [],
};
const sampleSpec = {
  kind: "image-spec",
  purpose: "A style sample: the main character in their world.",
  requiredFeatures: [],
  style,
};
const description = {
  kind: "description",
  name: "Nour",
  subjectKind: "character",
  description: "A curious owl.",
  establishedFacts: [],
  continuityConstraints: [],
};
const span = {
  textId: "t1",
  kind: "narration",
  text: "Hoot",
  start: 0,
  end: 4,
};
const layout = {
  kind: "book-layout",
  canvas: { width: 1024, height: 1536 },
  direction: "ltr",
  pages: [
    {
      id: "page-1",
      role: "story",
      panels: [{ id: "p1", lettering: [span], noText: false }],
    },
  ],
};
const pageSpec = {
  kind: "page-spec",
  pageId: "page-1",
  panels: [{ id: "p1", lettering: [span], noText: false }],
};
const picture = {
  kind: "reference",
  asset: { assetId: "asset-1", sha256: "a".repeat(64) },
};
const olderStyle = { ...style, direction: "Ink and wash." };
const rows = [
  revision("rev-style", "book-style", "book", style),
  revision("rev-style-0", "book-style", "book", olderStyle),
  revision(
    "rev-sample-spec",
    "style-sample-1-spec",
    "style-sample-1",
    sampleSpec,
  ),
  revision("rev-description", "char-nour-description", "nour", description),
  revision("rev-layout", "book-layout", "book", layout),
  revision("rev-page-spec", "page-1-spec", "page-1", pageSpec),
  revision(
    "rev-sample-picture",
    "style-sample-1-reference",
    "style-sample-1",
    picture,
    [picture.asset],
  ),
];
const artifact = (
  id: string,
  kind: string,
  currentRevisionId: string | null = null,
) => ({
  id,
  kind,
  currentRevisionId,
  acceptedRevisionId: null,
});
const production = {
  _id: "production",
  brief: { language: { tag: "en", direction: "ltr" } },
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
        artifact("book-concept", "concept"),
        artifact("book-style", "style", "rev-style"),
        artifact("book-roster", "roster"),
        artifact("book-layout", "book-layout", "rev-layout"),
      ],
    },
    {
      id: "style-sample-1",
      kind: "style-sample",
      artifacts: [
        artifact("style-sample-1-spec", "image-spec", "rev-sample-spec"),
        artifact("style-sample-1-reference", "reference", "rev-sample-picture"),
      ],
    },
    {
      id: "nour",
      kind: "character",
      artifacts: [
        artifact("char-nour-description", "description", "rev-description"),
        artifact("nour-image-spec", "image-spec"),
      ],
    },
    {
      id: "page-1",
      kind: "page",
      pageRole: "story",
      artifacts: [
        artifact("page-1-spec", "page-spec", "rev-page-spec"),
        artifact("page-1-image", "page-image"),
      ],
    },
  ],
};
// The originals kept so far, by asset ID (the exchange derives the ID from the output).
const assets = new Map<string, { assetId: string; sha256: string }>();
// Confirmed findings by review: what each review reviewed and found.
const reviews: {
  reviewed: { artifactId: string; revisionId: string }[];
  findings: any[];
}[] = [];
function store(work: FillWork[] = [], facts: any = null) {
  const reads: string[][] = [];
  const workReads: string[] = [];
  const s: FillStore & { reads: string[][]; workReads: string[] } = {
    reads,
    workReads,
    production,
    facts,
    async revisions(ids) {
      reads.push(ids);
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
      workReads.push(callId);
      return work.find((row) => row.callId === callId) ?? null;
    },
    async findings(ids) {
      return reviews.flatMap((r) =>
        r.findings.filter((f) => ids.includes(f.id)),
      );
    },
    async reviewed(ids) {
      return reviews
        .filter((r) => r.findings.some((f) => ids.includes(f.id)))
        .flatMap((r) => r.reviewed);
    },
    ownerId: "owner",
    async asset(assetId) {
      return assets.get(assetId) ?? null;
    },
  };
  return s;
}
const tuple = (id: string) => {
  const row = rows.find((r) => r._id === id)!;
  return {
    artifactId: row.artifactId,
    revisionId: row._id,
    contentHash: row.contentHash,
  };
};
const tupleOf = (row: FillRevision) => ({
  artifactId: row.artifactId,
  revisionId: row._id,
  contentHash: row.contentHash,
});
/** The first clause of a refusal is what to do, within 100 characters. */
async function refused(run: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof FillRefusal, String(error));
    assert.match(error.message, pattern);
    assert.ok(error.message.split(": ")[0].length <= 100, error.message);
    return true;
  });
}

test("r2-after-1: a style sample prepared from artifact IDs only", async () => {
  const s = store();
  const filled = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "call-sample-image-1",
      operation: "prepare",
      items: [{ targetId: "style-sample-1" }],
      sources: ["style-sample-1-spec", "book-style"],
    },
    s,
  );
  assert.deepEqual(filled.sources, [
    tuple("rev-sample-spec"),
    tuple("rev-style"),
  ]);
  assert.deepEqual(filled.registration.targets, ["style-sample-1-reference"]);
  assert.equal(filled.invocationId, "inv-call-sample-image-1");
  assert.equal(filled.items[0].itemId, "style-sample-1.prepare");
  assert.equal(filled.items[0].input.imageKind, "style-sample");
  assert.deepEqual(filled.items[0].input.settings, {
    mode: "generate",
    model: defaultImageModel,
    count: 1,
    quality: "high",
    background: "opaque",
    canvas: { width: 1024, height: 1024 },
    format: "png",
  });
  assert.equal(s.reads.length, 1, "one revision read");
  // Sources left out: the subject's specification and the book's style are cited.
  const bare = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "c",
      operation: "prepare",
      items: [{ targetId: "style-sample-1" }],
    },
    store(),
  );
  assert.deepEqual(bare.sources, filled.sources);
});

test("r2-after-1: a spliced revisionId resolves by its hash, or is refused with the fix first", async () => {
  const spliced = {
    artifactId: "book-style",
    revisionId: "33ff5cdc-96e0-4d1f-986d-e1b753e07ce5",
  };
  const ok = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "c",
      operation: "prepare",
      items: [{ targetId: "style-sample-1" }],
      sources: [
        "style-sample-1-spec",
        { ...spliced, contentHash: tuple("rev-style").contentHash },
      ],
    },
    store(),
  );
  assert.deepEqual(ok.sources[1], tuple("rev-style"));
  await refused(
    fillAction(
      "service",
      {
        service: "image-executor",
        callId: "c",
        operation: "prepare",
        items: [{ targetId: "style-sample-1" }],
        sources: [spliced],
      },
      store(),
    ),
    /^Omit revisionId in sources\.0 to cite the current revision: .* \(current: "rev-style"\)\.$/,
  );
  // An older revision is cited on purpose; a supplied hash or content is replaced.
  const older = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "c",
      operation: "prepare",
      items: [{ targetId: "style-sample-1" }],
      sources: [
        "style-sample-1-spec",
        {
          artifactId: "book-style",
          revisionId: "rev-style-0",
          contentHash: "f".repeat(64),
          content: {},
        },
      ],
    },
    store(),
  );
  assert.deepEqual(older.sources[1], tuple("rev-style-0"));
});

test("r3-fix1-1: a review chooses its mode, hash and sources from what it reviews", async () => {
  const filled = await fillAction(
    "service",
    {
      service: "quality-reviewer",
      operation: "create",
      callId: "review-nour-desc-call-1",
      items: [{ input: { targetIds: ["char-nour-description"] } }],
    },
    store(),
  );
  assert.equal(filled.operation, "text");
  assert.deepEqual(filled.sources, [tuple("rev-description")]);
  assert.equal(
    filled.items[0].input.targetHash,
    tuple("rev-description").contentHash,
  );
  assert.deepEqual(filled.items[0].input.referencePositions, []);
  assert.deepEqual(filled.registration.targets, ["char-nour-description"]);
  assert.equal(filled.items[0].itemId, "char-nour-description.text");
  // A picture's review carries exactly its originals.
  const image = await fillAction(
    "service",
    {
      service: "quality-reviewer",
      callId: "review-picture",
      items: [
        {
          input: {
            targetIds: ["style-sample-1-reference"],
            referencePositions: [0, 1, 2],
          },
        },
      ],
    },
    store(),
  );
  assert.equal(image.operation, "image");
  assert.deepEqual(image.references, [picture.asset]);
  assert.deepEqual(image.items[0].input.referencePositions, [0]);
  // A picture's request check reviews the prepared request: the unsaved picture is not cited.
  const prepared = { requestHash: "h".repeat(64) };
  const request = await fillAction(
    "service",
    {
      service: "quality-reviewer",
      operation: "image_request",
      callId: "preflight",
      sources: ["style-sample-1-spec"],
      items: [
        {
          input: {
            targetIds: ["nour-image-spec"],
            prepared,
            targetHash: "wrong",
          },
        },
      ],
    },
    store(),
  );
  assert.deepEqual(request.sources, [tuple("rev-sample-spec")]);
  assert.equal(request.items[0].input.targetHash, prepared.requestHash);
});

test("a malformed action is refused with what to correct, never thrown", async () => {
  await refused(
    fillAction(
      "service",
      { service: "story-planner", operation: "cast", items: ["x"] },
      store(),
    ),
    /^Send each item in service\.items as an object/,
  );
  await refused(
    // Any shape the fills do not expect fails as a refusal, as the guard's own did.
    fillAction(
      "save_revision",
      { artifactId: "book-style", content: { kind: "style" } },
      {
        ...store(),
        get production(): any {
          throw new TypeError("Cannot read properties of null");
        },
      },
    ),
    /^Check every field of save_revision against its documented shape/,
  );
});

test("r3-fix1-1: a picture's format and canvas are the purchased ones; a page's are its layout's", async () => {
  const sample = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "c",
      operation: "prepare",
      items: [
        {
          targetId: "style-sample-1",
          input: {
            settings: {
              model: "default",
              count: 12,
              canvas: { width: 1, height: 1 },
              format: "image/png",
            },
            lettering: [span],
          },
        },
      ],
    },
    store([], { usage: { workAttempts: { paidImage: 7 } } }),
  );
  assert.equal(sample.items[0].input.settings.format, "png");
  assert.deepEqual(sample.items[0].input.settings.canvas, {
    width: 1024,
    height: 1024,
  });
  assert.equal(sample.items[0].input.settings.model, defaultImageModel);
  assert.equal(
    sample.items[0].input.settings.count,
    3,
    "capped to the pictures left",
  );
  assert.equal(
    sample.items[0].input.lettering,
    undefined,
    "no invented lettering",
  );
  const page = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "c",
      operation: "prepare",
      items: [{ targetId: "page-1" }],
    },
    store(),
  );
  assert.deepEqual(page.sources, [
    tuple("rev-page-spec"),
    tuple("rev-style"),
    tuple("rev-layout"),
  ]);
  assert.deepEqual(page.items[0].input.settings.canvas, layout.canvas);
  assert.deepEqual(page.items[0].input.lettering, [span]);
  assert.deepEqual(page.registration.targets, ["page-1-image"]);
});

test("Generate draws its preparation, named by callId", async () => {
  const prepared = {
    callId: "prep",
    imageKind: "style-sample",
    sources: [tuple("rev-sample-spec")],
    references: [],
    requestHash: "h",
  };
  const work: FillWork = {
    callId: "prep",
    service: "image-executor",
    operation: "prepare",
    status: "succeeded",
    targetIds: ["style-sample-1-reference"],
    sources: [tuple("rev-sample-spec")],
    resultPayload: { items: [{ prepared }] },
  };
  const generating = store([work]);
  const filled = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "gen",
      operation: "generate",
      items: [
        { targetId: "style-sample-1", input: { prepared: { callId: "prep" } } },
      ],
      constraints: { creatorAnswers: [{ question: "Old", answer: "Old" }] },
    },
    generating,
  );
  // Ceiling: one work read and no revision read.
  assert.deepEqual(
    [generating.workReads.length, generating.reads.length],
    [1, 0],
  );
  assert.deepEqual(filled.items[0].input.prepared, prepared);
  assert.deepEqual(filled.sources, prepared.sources);
  assert.deepEqual(filled.registration.targets, ["style-sample-1-reference"]);
  // An invented answer would let a lost picture be drawn, and paid for, again.
  assert.equal(filled.constraints.creatorAnswers, undefined);
  await refused(
    fillAction(
      "service",
      {
        service: "image-executor",
        callId: "gen",
        operation: "generate",
        items: [{ input: { prepared: "missing" } }],
      },
      store([work]),
    ),
    /^Prepare the picture first: /,
  );
});

test("the purchase's constraints win, and a maximum takes the smaller value", async () => {
  const paginate = await fillAction(
    "service",
    {
      service: "page-composer",
      callId: "c",
      operation: "paginate",
      constraints: {
        canvas: { width: 1, height: 1 },
        storyPages: 40,
        maxPanelsPerPage: 2,
        attempt: 2,
      },
      fence: 3,
      registration: { fence: 3 },
    },
    store(),
  );
  assert.deepEqual(paginate.constraints, {
    canvas: { width: 1024, height: 1024 },
    direction: "ltr",
    storyPages: 4,
    includeCover: true,
    maxPanelsPerPage: 2,
    attempt: 2,
  });
  assert.equal(paginate.fence, undefined);
  assert.equal(paginate.registration.fence, undefined);
  assert.deepEqual(paginate.registration.targets, ["book-layout"]);
  assert.equal(paginate.items[0].targetId, "book");
  const cast = await fillAction(
    "service",
    {
      service: "story-planner",
      callId: "c",
      operation: "cast",
      constraints: { maxCharacters: 9 },
    },
    store(),
  );
  assert.equal(cast.constraints.maxCharacters, 3);
  assert.deepEqual(cast.registration.targets, ["book-roster"]);
});

test("the concept and the outline are given the package's limits, so they plan no more than the book can hold (#251)", async () => {
  // Staging 2026-12-22: only the cast was told its limit, so the concept promised seven
  // friends in a package of two and the question offered to keep them all.
  for (const operation of ["concept", "outline"]) {
    const send = (constraints?: object) =>
      fillAction(
        "service",
        {
          service: "story-planner",
          callId: "c",
          operation,
          items: [{ targetId: "book" }],
          ...(constraints ? { constraints } : {}),
        },
        {
          ...store(),
          production: {
            ...production,
            subjects: [
              {
                id: "book",
                kind: "book",
                artifacts: [
                  artifact("book-concept", "concept"),
                  artifact("book-outline", "outline"),
                ],
              },
            ],
          },
        },
      );
    const limits = ({ constraints }: any) => [
      constraints.maxCharacters,
      constraints.maxLocations,
    ];
    assert.deepEqual(limits(await send()), [3, 2], operation);
    // The purchase wins over a larger number; a smaller one the Manager chose stays.
    assert.deepEqual(
      limits(await send({ maxCharacters: 7, maxLocations: 1 })),
      [3, 1],
      operation,
    );
  }
});

test("a cast made again is given the book's subjects of its kind, so they keep their IDs", async () => {
  // Staging 2026-12-21 (run e9826d88): a cast remade from the concept and outline alone
  // proposed new subject IDs, and indexing them exceeded the capacity.
  const send = (operation: string) =>
    fillAction(
      "service",
      {
        service: "story-planner",
        callId: "c",
        operation,
        items: [{ targetId: "book" }],
      },
      store(),
    );
  const cast = await send("cast");
  assert.deepEqual(cast.items[0].input.existingSubjects, [
    { id: "nour", label: null },
  ]);
  // Not a cited roster: the one roster holds both kinds.
  assert.deepEqual(cast.sources, []);
  assert.deepEqual(cast.registration.targets, ["book-roster"]);
  // No location yet: a first locations work is given none.
  const locations = await send("locations");
  assert.equal(locations.items[0].input.existingSubjects, undefined);
});

test("a cast revised after a story change leaves out a manuscript still to be revised (#251)", async () => {
  // reviseNext sends the cast before the manuscript; citing the old manuscript had the
  // dispatch refuse the cast and ask for the manuscript first.
  const content = { kind: "manuscript", units: [] };
  const added = [
    revision("rev-concept-2", "book-concept", "book", { kind: "concept" }),
    {
      ...revision("rev-ms-old", "book-manuscript", "book", content),
      sources: [{ artifactId: "book-concept", revisionId: "rev-concept-1" }],
    },
    {
      ...revision("rev-ms-new", "book-manuscript", "book", content),
      sources: [{ artifactId: "book-concept", revisionId: "rev-concept-2" }],
    },
  ];
  rows.push(...added);
  const send = async (operation: string, manuscript: string, source: unknown) =>
    (
      await fillAction(
        "service",
        {
          service: "story-planner",
          callId: "c",
          operation,
          items: [{ targetId: "book" }],
          sources: ["book-concept", source],
        },
        Object.assign(store(), {
          production: {
            ...production,
            subjects: [
              {
                id: "book",
                kind: "book",
                artifacts: [
                  {
                    ...artifact("book-concept", "concept", "rev-concept-2"),
                    acceptedRevisionId: "rev-concept-2",
                  },
                  {
                    ...artifact("book-manuscript", "manuscript", manuscript),
                    acceptedRevisionId: manuscript,
                  },
                  artifact("book-roster", "roster", "rev-style"),
                ],
              },
            ],
          },
        }),
      )
    ).sources.map((s: any) => s.artifactId);
  try {
    for (const operation of ["cast", "locations"]) {
      for (const source of [
        "book-manuscript",
        { artifactId: "book-manuscript" },
      ])
        assert.deepEqual(await send(operation, "rev-ms-old", source), [
          "book-concept",
        ]);
      assert.deepEqual(await send(operation, "rev-ms-new", "book-manuscript"), [
        "book-concept",
        "book-manuscript",
      ]);
    }
  } finally {
    for (const row of added) rows.splice(rows.indexOf(row), 1);
  }
});

test("an outline revised after a story change leaves out later work still to be revised (#251)", async () => {
  // reviseNext sends the outline first; citing the old cast or text would have the dispatch
  // ask for those first, and the book would pause between the two.
  const stale = (id: string, artifactId: string, content: unknown) => ({
    ...revision(id, artifactId, "book", content),
    sources: [{ artifactId: "book-concept", revisionId: "rev-concept-1" }],
  });
  const added = [
    revision("rev-concept-2", "book-concept", "book", { kind: "concept" }),
    stale("rev-outline-old", "book-outline", { kind: "outline" }),
    stale("rev-roster-old", "book-roster", { kind: "roster" }),
    stale("rev-ms-old", "book-manuscript", { kind: "manuscript", units: [] }),
    stale("rev-pond-old", "pond-description", description),
  ];
  rows.push(...added);
  const saved = (id: string, kind: string, rev: string) => ({
    ...artifact(id, kind, rev),
    acceptedRevisionId: rev,
  });
  try {
    const filled = await fillAction(
      "service",
      {
        service: "story-planner",
        callId: "c",
        operation: "outline",
        intent: "revise",
        items: [{ targetId: "book" }],
        sources: [
          "book-concept",
          "book-roster",
          { artifactId: "book-manuscript" },
          "pond-description",
        ],
      },
      Object.assign(store(), {
        production: {
          ...production,
          subjects: [
            {
              id: "book",
              kind: "book",
              artifacts: [
                saved("book-concept", "concept", "rev-concept-2"),
                saved("book-outline", "outline", "rev-outline-old"),
                saved("book-roster", "roster", "rev-roster-old"),
                saved("book-manuscript", "manuscript", "rev-ms-old"),
              ],
            },
            {
              id: "pond",
              kind: "location",
              label: "Pond",
              artifacts: [
                saved("pond-description", "description", "rev-pond-old"),
              ],
            },
          ],
        },
      }),
    );
    const targets: string[] = filled.registration.targets;
    assert.deepEqual(
      filled.sources
        .map((source: any) => source.artifactId)
        .filter((id: string) => !targets.includes(id)),
      ["book-concept"],
    );
  } finally {
    for (const row of added) rows.splice(rows.indexOf(row), 1);
  }
});

test("after a changed concept, each step reviseNext names reads nothing still to be revised (#251)", async () => {
  // Staging 2026-12-26 (run 8cf8575b): the roster was named first, the cast cited the old
  // outline, and the dispatch asked for the outline instead: the book paused. This walks
  // the whole chain with the sources the app fills in, as the dispatch then checks them.
  const steps = {
    outline: ["story-planner", "outline", "book"],
    roster: ["story-planner", "cast", "book"],
    description: ["story-planner", "locations", "pond"],
    manuscript: ["manuscript", "write", "book"],
    style: ["art-director", "style", "book"],
  } as const;
  const kinds = new Map([
    ["book-concept", "concept"],
    ["book-roster", "roster"],
    ["book-manuscript", "manuscript"],
    ["book-style", "style"],
    ["book-outline", "outline"],
    ["char-nour-description", "description"],
    ["pond-description", "description"],
  ]);
  const contents: Record<string, any> = { style, description };
  const made = (id: string, version: string, sources: any[]) => ({
    ...revision(
      `${id}-${version}`,
      id,
      id === "char-nour-description"
        ? "nour"
        : id === "pond-description"
          ? "pond"
          : "book",
      contents[kinds.get(id)!] ?? { kind: kinds.get(id) },
    ),
    sources,
  });
  const at = (id: string, version: string) => ({
    artifactId: id,
    revisionId: `${id}-${version}`,
  });
  // The first version of everything, then a new concept.
  const added: any[] = [...kinds.keys()].map((id) =>
    made(
      id,
      "old",
      id === "book-concept"
        ? []
        : [
            at("book-concept", "old"),
            ...(id === "book-outline" ? [] : [at("book-outline", "old")]),
          ],
    ),
  );
  added.push(made("book-concept", "new", []));
  rows.push(...added);
  const current = new Map(
    [...kinds.keys()].map((id) => [
      id,
      `${id}-${id === "book-concept" ? "new" : "old"}`,
    ]),
  );
  const sent: string[] = [];
  try {
    for (;;) {
      const entry = (id: string) => ({
        ...artifact(id, kinds.get(id)!, current.get(id)!),
        acceptedRevisionId: current.get(id)!,
      });
      const book = [...kinds.keys()].filter((id) => id.startsWith("book-"));
      const now = {
        ...production,
        subjects: [
          { id: "book", kind: "book", artifacts: book.map(entry) },
          {
            id: "nour",
            kind: "character",
            label: "Nour",
            artifacts: [entry("char-nour-description")],
          },
          {
            id: "pond",
            kind: "location",
            label: "Pond",
            artifacts: [entry("pond-description")],
          },
        ],
      };
      const older = new Map<string, string[]>();
      for (const [id, revisionId] of current) {
        const from = madeFromOlder(
          now as never,
          rows.find((row) => row._id === revisionId) as never,
        );
        if (from.length) older.set(id, from);
      }
      if (!older.size) break;
      const asked = reviseAll(older, kinds);
      const next = /^Revise (\S+) first/.exec(asked)![1];
      // A reconcile step would read the old manuscript: the app names the step instead.
      if (kinds.get(next) === "description")
        assert.match(asked, /with story-planner cast .* or locations /);
      assert.ok(!sent.includes(next), `${next} is asked for once`);
      sent.push(next);
      const [service, operation, targetId] =
        steps[kinds.get(next) as keyof typeof steps];
      const filled = await fillAction(
        "service",
        {
          service,
          callId: "c",
          operation,
          intent: "revise",
          items: [{ targetId }],
        },
        Object.assign(store(), { production: now }),
      );
      const targets: string[] = filled.registration.targets;
      const cited = filled.sources.filter(
        (source: any) => !targets.includes(source.artifactId),
      );
      for (const source of cited)
        assert.ok(
          !older.has(source.artifactId),
          `${next} reads ${source.artifactId}, which is still to be revised`,
        );
      for (const id of targets) {
        const row = made(id, "new", cited);
        added.push(row);
        rows.push(row);
        current.set(id, row._id);
      }
    }
  } finally {
    for (const row of added) rows.splice(rows.indexOf(row), 1);
  }
  // The cast remakes the roster together with the characters' descriptions.
  assert.deepEqual(sent, [
    "book-outline",
    "book-roster",
    "pond-description",
    "book-manuscript",
    "book-style",
  ]);
});

test("a cast or locations revised through the book targets its existing subjects (#251)", async () => {
  // Staging run 3bf40527: the item named only the book, the planner returned the existing
  // characters' descriptions, and its pack failed four tries with "Revision escaped target".
  const concept = {
    kind: "concept",
    title: "T",
    premise: "P",
    audience: "A",
    tone: "W",
    constraints: [],
  };
  const owl = { ...description, name: "Sami" };
  const forest = { ...description, name: "Forest", subjectKind: "location" };
  const roster = { kind: "roster", subjectIds: ["nour", "sami", "forest"] };
  const added = [
    revision("rev-roster", "book-roster", "book", roster),
    {
      ...revision("rev-sami", "sami-description", "sami", owl),
      sources: [{ artifactId: "book-concept", revisionId: "rev-concept-1" }],
    },
    revision("rev-forest", "forest-description", "forest", forest),
    revision("rev-concept-2", "book-concept", "book", concept),
  ];
  const accepted = (id: string, kind: string, revisionId: string) => ({
    ...artifact(id, kind, revisionId),
    acceptedRevisionId: revisionId,
  });
  const book = {
    ...production,
    subjects: [
      {
        id: "book",
        kind: "book",
        artifacts: [
          accepted("book-concept", "concept", "rev-concept-2"),
          artifact("book-roster", "roster", "rev-roster"),
        ],
      },
      {
        id: "nour",
        kind: "character",
        artifacts: [
          accepted("char-nour-description", "description", "rev-description"),
        ],
      },
      {
        id: "sami",
        kind: "character",
        artifacts: [accepted("sami-description", "description", "rev-sami")],
      },
      // Its description is not indexed: registration would refuse it.
      { id: "extra", kind: "character", artifacts: [] },
      {
        id: "forest",
        kind: "location",
        artifacts: [
          accepted("forest-description", "description", "rev-forest"),
        ],
      },
    ],
  };
  const send = (
    operation: string,
    item: any,
    { intent = "revise", registration = {}, locked = false }: any = {},
  ) =>
    fillAction(
      "service",
      {
        service: "story-planner",
        callId: "c",
        operation,
        intent,
        items: [{ feedback: "Set it in a forest.", ...item }],
        registration,
      },
      Object.assign(store(), {
        production: locked
          ? { ...book, stageLocks: { story: { operationId: "p" } } }
          : book,
      }),
    );
  rows.push(...added);
  reviews.push({
    reviewed: [{ artifactId: "sami-description", revisionId: "rev-sami" }],
    findings: [
      {
        id: "finding-sami",
        classification: "confirmed",
        targetId: "sami-description",
      },
    ],
  });
  try {
    const cast = await send("cast", { targetId: "book" });
    assert.deepEqual(cast.items[0].targetIds, ["book", "nour", "sami"]);
    assert.deepEqual([...cast.registration.targets].sort(), [
      "book-roster",
      "char-nour-description",
      "sami-description",
    ]);
    // The roster is still what the item revises, under the same item ID.
    assert.equal(cast.items[0].baseline, "rev-roster");
    assert.equal(cast.items[0].itemId, "book.cast");

    const locations = await send("locations", { targetIds: ["book"] });
    assert.deepEqual(locations.items[0].targetIds, ["book", "forest"]);
    assert.deepEqual([...locations.registration.targets].sort(), [
      "book-roster",
      "forest-description",
    ]);

    // Named targets come first, once each.
    const both = await send("cast", { targetIds: ["sami", "book"] });
    assert.deepEqual(both.items[0].targetIds, ["sami", "book", "nour"]);

    // Targets the Manager registered itself cover the added subjects too.
    const registered = await send(
      "cast",
      { targetId: "book" },
      { registration: { targets: ["book-roster"] } },
    );
    assert.deepEqual(registered.registration.targets, [
      "book-roster",
      "char-nour-description",
      "sami-description",
    ]);

    // One character stays one character.
    const one = await send("cast", { targetId: "nour" });
    assert.equal(one.items[0].targetId, "nour");
    assert.equal(one.items[0].targetIds, undefined);
    assert.ok(!one.registration.targets.includes("sami-description"));

    // New work is given the existing subjects as input only.
    const create = await send(
      "cast",
      { targetId: "book" },
      { intent: "create" },
    );
    assert.equal(create.items[0].targetIds, undefined);
    assert.deepEqual(create.registration.targets, ["book-roster"]);
    assert.deepEqual(
      create.items[0].input.existingSubjects.map((s: any) => s.id),
      ["nour", "sami", "extra"],
    );

    // Under #309, the story lock keeps accepted work even when made from an earlier
    // concept, so neither accepted nour nor accepted sami is added to targets.
    const locked = await send("cast", { targetId: "book" }, { locked: true });
    assert.equal(locked.items[0].targetIds, undefined);
    assert.ok(!locked.registration.targets.includes("char-nour-description"));
    assert.ok(!locked.registration.targets.includes("sami-description"));

    // A correction needs a finding for every target.
    const corrected = await send(
      "cast",
      { targetId: "book" },
      { registration: { correction: { findingIds: ["finding-sami"] } } },
    );
    // Sent for the book, it is still that character's: the roster has no finding.
    assert.equal(corrected.items[0].targetId, "sami");
    assert.equal(corrected.items[0].targetIds, undefined);
    assert.equal(corrected.items[0].baseline, "rev-sami");
    assert.deepEqual(corrected.registration.targets, ["sami-description"]);

    // On revise, existingSubjects carries current descriptions as input (never cited
    // as sources, so accepting sibling outputs never triggers madeFromOlder).
    const withDesc = cast.items[0].input.existingSubjects.find(
      (s: any) => s.id === "nour",
    );
    assert.ok(withDesc?.description);
    assert.ok(
      !cast.sources.some((s: any) => s.artifactId === "char-nour-description"),
    );
    assert.ok(
      !cast.sources.some((s: any) => s.artifactId === "sami-description"),
    );

    // Sibling items naming a character keep it out of the book item's targets.
    const split = await fillAction(
      "service",
      {
        service: "story-planner",
        callId: "cast-split",
        operation: "cast",
        intent: "revise",
        items: [
          { targetId: "book", feedback: "Move to a forest." },
          { targetId: "nour", feedback: "Give Nour a scarf." },
        ],
      },
      Object.assign(store(), { production: book }),
    );
    assert.ok(split.items[0].targetIds.includes("sami"));
    assert.ok(!split.items[0].targetIds.includes("nour"));
    assert.equal(split.items[1].targetId, "nour");
  } finally {
    reviews.pop();
    for (const row of added) rows.splice(rows.indexOf(row as never), 1);
  }
});

test("paginate takes its pages and roles from the indexed page subjects", async () => {
  const withCover = (): FillStore & { reads: string[][] } => {
    const s = store();
    return Object.assign(s, {
      production: {
        ...production,
        subjects: [
          ...production.subjects,
          { id: "page-0", kind: "page", pageRole: "cover", artifacts: [] },
        ],
      },
    });
  };
  const pages = [
    { id: "page-0", role: "cover" },
    { id: "page-1", role: "story" },
  ];
  const send = (input?: any) =>
    fillAction(
      "service",
      {
        service: "page-composer",
        callId: "c",
        operation: "paginate",
        items: [{ targetId: "book", ...(input ? { input } : {}) }],
      },
      withCover(),
    );
  // Absent: filled, cover first although it is indexed last.
  assert.deepEqual((await send()).items[0].input.pages, pages);
  // Equal: kept. Different: replaced by the indexed subjects.
  assert.deepEqual((await send({ pages })).items[0].input.pages, pages);
  assert.deepEqual(
    (await send({ pages: [{ id: "page-9", role: "story" }] })).items[0].input
      .pages,
    pages,
  );
  // No page subject indexed: the item stays as the Manager sent it.
  const none = await fillAction(
    "service",
    {
      service: "page-composer",
      callId: "c",
      operation: "paginate",
      items: [{ targetId: "book" }],
    },
    Object.assign(store(), {
      production: {
        ...production,
        subjects: production.subjects.filter((x) => x.kind !== "page"),
      },
    }),
  );
  assert.deepEqual(none.items[0].input, {});
});

test("the story checkpoint's synopsis part takes its title and body from the concept", async () => {
  const concept = {
    kind: "concept",
    title: "The Lantern Trail",
    premise: "A child follows a trail of lanterns home.",
    audience: "Ages 4 to 6",
    tone: "Gentle",
    constraints: [],
  };
  const conceptRow = revision("rev-concept", "book-concept", "book", concept);
  const s = store();
  const open = Object.assign(s, {
    production: {
      ...production,
      subjects: production.subjects.map((subject) =>
        subject.id === "book"
          ? {
              ...subject,
              artifacts: subject.artifacts.map((a) =>
                a.id === "book-concept"
                  ? { ...a, currentRevisionId: "rev-concept" }
                  : a,
              ),
            }
          : subject,
      ),
    },
    async revisions(ids: string[]) {
      return [...rows, conceptRow].filter((row) => ids.includes(row._id));
    },
  });
  // The Manager names the concept; a title or body it writes is replaced by the stored one.
  const asked = await fillAction(
    "request_human",
    {
      question: "Story",
      targets: [],
      turn: {
        version: 1,
        parts: [
          { type: "synopsis", target: "book-concept", title: "x", body: "y" },
          { type: "synopsis", target: "book-concept" },
        ],
      },
    },
    open,
  );
  for (const part of asked.turn.parts) {
    assert.equal(part.title, "The Lantern Trail");
    assert.equal(part.body, "A child follows a trail of lanterns home.");
    assert.deepEqual(part.target, tupleOf(conceptRow));
  }
});

test("compose and character specifications name stored subjects and revisions", async () => {
  await refused(
    fillAction(
      "service",
      {
        service: "page-composer",
        callId: "c",
        operation: "compose",
        items: [{ targetId: "page-1", input: { pageIds: ["page-9"] } }],
      },
      store(),
    ),
    /^Use page subject IDs in compose pageIds \(page-1\): "page-9"\.$/,
  );
  const spec = await fillAction(
    "service",
    {
      service: "art-director",
      callId: "c",
      operation: "character_spec",
      items: [{ targetId: "nour" }],
    },
    store(),
  );
  assert.equal(spec.items[0].input.descriptionRevisionId, "rev-description");
  assert.deepEqual(spec.sources, [
    tuple("rev-style"),
    tuple("rev-description"),
  ]);
  assert.deepEqual(spec.registration.targets, ["nour-image-spec"]);
});

test("a re-run of the same action fills the same request", async () => {
  const action = {
    service: "image-executor",
    callId: "call-sample-image-1",
    invocationId: "made-up-1",
    operation: "prepare",
    items: [{ targetId: "style-sample-1" }],
    sources: ["book-style"],
  };
  const first = await fillAction("service", action, store());
  const again = await fillAction(
    "service",
    { ...action, invocationId: "made-up-2" },
    store(),
  );
  assert.equal(fingerprint(first), fingerprint(again));
});

test("questions, acceptance, completion and retention take stored identities", async () => {
  const ask = await fillAction(
    "request_human",
    {
      question: "Which style?",
      turn: {
        version: 1,
        parts: [
          {
            type: "styles",
            prompt: "Pick",
            options: [
              { id: "a", label: "A", target: "style-sample-1-reference" },
            ],
          },
        ],
      },
    },
    store(),
  );
  assert.deepEqual(ask.targets, [tuple("rev-sample-picture")]);
  assert.deepEqual(
    ask.turn.parts[0].options[0].target,
    tuple("rev-sample-picture"),
  );
  assert.equal(ask.turn.parts[0].options[0].assetId, "asset-1");
  assert.deepEqual(ask.presentation, { version: 1, cards: [] });
  const review = {
    revisionId: "rev-style",
    contentHash: tuple("rev-style").contentHash,
    targetIds: ["book-style", "book"],
    assetIds: [],
  };
  assert.deepEqual(
    await fillAction(
      "record_acceptance",
      { artifactId: "book-style" },
      store([], { acceptanceReview: review }),
    ),
    review,
  );
  await refused(
    fillAction(
      "complete",
      { manifestRevisionId: "old" },
      {
        ...store(),
        production: {
          ...production,
          subjects: [
            {
              id: "book",
              kind: "book",
              artifacts: [artifact("book-manifest", "book-manifest", "now")],
            },
          ],
        },
      },
    ),
    /^Complete the current manifest "now": "old" is an older revision\.$/,
  );
  const generate: FillWork = {
    callId: "gen",
    service: "image-executor",
    operation: "generate",
    status: "succeeded",
    targetIds: [],
    sources: [],
    resultPayload: { items: [{ outputs: [{ outputKey: "gen:0" }] }] },
  };
  assert.equal(
    (await fillAction("retain_original", { callId: "gen" }, store([generate])))
      .outputKey,
    "gen:0",
  );
});

test("refusals start with what to do", async () => {
  await refused(
    fillAction(
      "service",
      { service: "manuscript", callId: "c", operation: "draft" },
      store(),
    ),
    /^Use an operation of manuscript: write, reconcile_characters, reconcile_locations \(not "draft"\)\.$/,
  );
  await refused(
    fillAction(
      "service",
      {
        service: "manuscript",
        callId: "c",
        operation: "write",
        sources: ["nowhere"],
      },
      store(),
    ),
    /^Index the artifact write writes, then name its subject: no target \(book manuscript\)\.$/,
  );
  await refused(
    fillAction(
      "service",
      {
        service: "image-executor",
        callId: "c",
        operation: "prepare",
        items: [{ targetId: "style-sample-1" }],
        sources: ["book-concept"],
      },
      store(),
    ),
    /^Save "book-concept" before citing it: sources\.0 has no saved revision yet\.$/,
  );
});

test("indexing a story planner's proposals uses their subject IDs, in one work read", async () => {
  const cast: FillWork = {
    callId: "cast-1",
    service: "story-planner",
    operation: "cast",
    status: "succeeded",
    targetIds: ["book-roster"],
    sources: [],
    resultPayload: {
      items: [
        {
          proposals: [
            { kind: "description", subjectId: "char-mira" },
            { kind: "roster", subjectId: "book" },
          ],
        },
      ],
    },
  };
  const s = store([cast]);
  const ok = await fillAction(
    "index",
    {
      callId: "cast-1",
      subjects: [
        { id: "char-mira", kind: "character", label: "Mira", pageRole: null },
      ],
      artifacts: [],
    },
    s,
  );
  assert.equal(ok.callId, undefined, "the callId only selects the proposals");
  assert.deepEqual([s.workReads.length, s.reads.length], [1, 0]);
  await refused(
    fillAction(
      "index",
      {
        callId: "cast-1",
        subjects: [
          { id: "mira", kind: "character", label: "Mira", pageRole: null },
        ],
        artifacts: [],
      },
      store([cast]),
    ),
    /^Index the proposal's own subject ID \(char-mira\), not "mira"\.$/,
  );
});

test("a Generate's picture is saved by its callId, as the exchange saves it", async () => {
  const generated: FillWork = {
    callId: "generate-1",
    service: "image-executor",
    operation: "generate",
    status: "succeeded",
    targetIds: ["page-1-image"],
    sources: [tuple("rev-page-spec"), tuple("rev-style")],
    evidenceIds: ["evidence-1"],
    resultPayload: { items: [{ outputs: [{ outputKey: "generate-1:0" }] }] },
  };
  const save = (s: FillStore) =>
    fillAction("save_revision", { content: { callId: "generate-1" } }, s);
  // Not kept yet: keep the original first.
  await refused(save(store([generated])), /^Retain the original first/);
  const assetId = fingerprint([
    "owner",
    "production",
    "generate-1",
    "generate-1:0",
    null,
  ]);
  assets.set(assetId, { assetId, sha256: "b".repeat(64) });
  try {
    const filled = await save(store([generated]));
    assert.deepEqual(filled, {
      artifactId: "page-1-image",
      content: { kind: "page-image", asset: assets.get(assetId) },
      assets: [assets.get(assetId)],
      sources: generated.sources,
      evidence: ["evidence-1"],
      mutationKey: fingerprint([
        "exchange-picture",
        "generate-1",
        "generate-1:0",
      ]),
    });
    await refused(
      fillAction(
        "save_revision",
        { artifactId: "book-style", content: { callId: "generate-1" } },
        store([generated]),
      ),
      /^Save the picture to its target/,
    );
  } finally {
    assets.delete(assetId);
  }
});

test("a question's character part shows the stored description, not the Manager's copy", async () => {
  const filled = await fillAction(
    "request_human",
    {
      turn: {
        version: 1,
        parts: [
          {
            type: "character",
            target: "char-nour-description",
            name: "Noor",
            description: "An owl who is shy.",
            assetId: null,
          },
          {
            type: "approval",
            target: "char-nour-description",
            subject: "Nour",
          },
        ],
      },
    },
    store(),
  );
  const part = filled.turn.parts[0];
  assert.equal(part.name, "Nour");
  assert.equal(part.description, "A curious owl.");
  assert.deepEqual(part.target, tuple("rev-description"));
  assert.deepEqual(filled.targets, [tuple("rev-description")]);
});

test("a book manifest cites its pages' pictures: the Manager names pages and assetIds only", async () => {
  const picture = {
    kind: "page-image",
    asset: { assetId: "asset-page-1", sha256: "b".repeat(64) },
  };
  rows.push(
    revision("rev-page-image", "page-1-image", "page-1", picture, [
      picture.asset,
    ]),
  );
  try {
    const s = store();
    const pageImage = production.subjects[3].artifacts[1];
    const withPicture = {
      ...production,
      subjects: production.subjects.map((subject) =>
        subject.id === "book"
          ? {
              ...subject,
              artifacts: [
                ...subject.artifacts,
                artifact("book-manifest", "book-manifest"),
              ],
            }
          : subject,
      ),
    };
    pageImage.currentRevisionId = "rev-page-image";
    const filled = await fillAction(
      "save_revision",
      {
        artifactId: "book-manifest",
        content: {
          kind: "book-manifest",
          pages: [{ pageId: "page-1", assetId: "asset-page-1" }],
          continuityPairs: [],
        },
      },
      { ...s, production: withPicture },
    );
    assert.deepEqual(filled.sources, [tuple("rev-page-image")]);
    // A page named without its assetId takes its picture's.
    const bare = await fillAction(
      "save_revision",
      {
        artifactId: "book-manifest",
        content: {
          kind: "book-manifest",
          pages: [{ pageId: "page-1" }],
          continuityPairs: [],
        },
      },
      { ...s, production: withPicture },
    );
    assert.deepEqual(bare.content.pages, [
      { pageId: "page-1", assetId: "asset-page-1" },
    ]);
    // G: a manifest that names no pages lists the page subjects, and its continuity pairs default to none.
    const derived = await fillAction(
      "save_revision",
      { artifactId: "book-manifest", content: { kind: "book-manifest" } },
      { ...s, production: withPicture },
    );
    assert.deepEqual(derived.content.pages, [
      { pageId: "page-1", assetId: "asset-page-1" },
    ]);
    assert.deepEqual(derived.content.continuityPairs, []);
    assert.deepEqual(filled.assets, [picture.asset]);
    assert.deepEqual(filled.evidence, []);
    assert.match(filled.mutationKey, /^save-[a-f0-9]{48}$/);
    // A page whose picture is not indexed is refused with what to do first.
    await refused(
      fillAction(
        "save_revision",
        {
          artifactId: "book-manifest",
          content: {
            kind: "book-manifest",
            pages: [{ pageId: "nour", assetId: "x" }],
            continuityPairs: [],
          },
        },
        { ...s, production: withPicture },
      ),
      /^Index and save the picture of page "nour" first: /,
    );
  } finally {
    rows.pop();
    production.subjects[3].artifacts[1].currentRevisionId = null;
  }
});

test("a correction names its findings: the app adds the task's family and rootId", async () => {
  const filled = await fillAction(
    "service",
    {
      service: "art-director",
      callId: "fix-style",
      operation: "style",
      intent: "revise",
      items: [{ targetId: "book", feedback: "Softer colours." }],
      registration: { correction: { findingIds: ["finding-1"], rootId: "x" } },
    },
    store(),
  );
  // The task's identity: production, service, operation, sorted targets and funding.
  assert.deepEqual(filled.registration.correction, {
    findingIds: ["finding-1"],
    family: "llm",
    rootId: fingerprint([
      "production",
      "art-director",
      "style",
      ["book-style"],
      "platform",
    ]),
  });
  const picture = await fillAction(
    "service",
    {
      service: "image-executor",
      callId: "fix-picture",
      operation: "prepare",
      items: [{ targetId: "style-sample-1" }],
      registration: { correction: { findingIds: ["finding-2"] } },
    },
    store(),
  );
  assert.equal(picture.registration.correction.family, "image");
  assert.match(picture.registration.correction.rootId, /^[a-f0-9]{64}$/);
});

test("a correction cites the revision its findings were confirmed on, without the Manager naming it", async () => {
  // P7 real journey 3: a picture correction that cited only its specification and references
  // was refused for want of its baseline, twice, and the booklet paused.
  reviews.push({
    reviewed: [{ artifactId: "book-style", revisionId: "rev-style-0" }],
    findings: [{ id: "finding-base", classification: "confirmed" }],
  });
  try {
    const filled = await fillAction(
      "service",
      {
        service: "art-director",
        callId: "fix-style-baseline",
        operation: "style",
        intent: "revise",
        items: [{ targetId: "book", feedback: "Softer colours." }],
        registration: { correction: { findingIds: ["finding-base"] } },
      },
      store(),
    );
    assert.ok(
      filled.sources.some(
        (s: any) =>
          s.artifactId === "book-style" && s.revisionId === "rev-style-0",
      ),
      JSON.stringify(filled.sources),
    );
  } finally {
    reviews.pop();
  }
});

test("a picture's correction cites the picture its finding was confirmed on", async () => {
  reviews.push({
    reviewed: [
      {
        artifactId: "style-sample-1-reference",
        revisionId: "rev-sample-picture",
      },
    ],
    findings: [{ id: "finding-pic", classification: "confirmed" }],
  });
  try {
    const filled = await fillAction(
      "service",
      {
        service: "image-executor",
        callId: "fix-picture-baseline",
        operation: "prepare",
        intent: "revise",
        items: [{ targetId: "style-sample-1", feedback: "One owl only." }],
        sources: ["style-sample-1-spec", "book-style"],
        registration: { correction: { findingIds: ["finding-pic"] } },
      },
      store(),
    );
    assert.ok(
      filled.sources.some((s: any) => s.revisionId === "rev-sample-picture"),
      JSON.stringify({ sources: filled.sources, reg: filled.registration }),
    );
    // A revise item keeps the target, baseline and feedback its work check requires.
    const item = filled.items[0];
    assert.ok(
      (item.targetId || item.targetIds?.length) &&
        item.baseline === "rev-sample-picture" &&
        item.feedback,
      JSON.stringify(item),
    );
  } finally {
    reviews.pop();
  }
});

test("a correction review names its findings: the app adds the baseline they were found on", async () => {
  const finding = {
    id: "finding-1",
    classification: "confirmed",
    note: "Too dark.",
  };
  reviews.push({
    reviewed: [{ artifactId: "book-style", revisionId: "rev-style-0" }],
    findings: [finding],
  });
  try {
    const correction = (findingIds: string[]) =>
      fillAction(
        "service",
        {
          service: "quality-reviewer",
          callId: "review-fix",
          operation: "correction",
          items: [{ input: { targetIds: ["book-style"], findingIds } }],
        },
        store(),
      );
    const filled = await correction(["finding-1"]);
    const input = filled.items[0].input;
    assert.deepEqual(input.before, olderStyle);
    assert.deepEqual(input.after, style);
    assert.deepEqual(input.findings, [finding]);
    assert.deepEqual(
      filled.sources.map((s: any) => s.revisionId),
      ["rev-style", "rev-style-0"],
    );
    // A second round: the failed correction review of an in-between revision also
    // named finding-1. The newest review holding it is the one meant.
    reviews.unshift({
      reviewed: [{ artifactId: "book-style", revisionId: "rev-style-1" }],
      findings: [finding],
    });
    rows.push(
      revision("rev-style-1", "book-style", "book", {
        ...style,
        direction: "Pastel.",
      }),
    );
    try {
      const second = await correction(["finding-1"]);
      assert.deepEqual(second.items[0].input.before, {
        ...style,
        direction: "Pastel.",
      });
    } finally {
      reviews.shift();
      rows.pop();
    }
    // Findings on the current revision: nothing is corrected yet.
    reviews.unshift({
      reviewed: [{ artifactId: "book-style", revisionId: "rev-style" }],
      findings: [{ ...finding, id: "finding-now" }],
    });
    try {
      await refused(
        correction(["finding-now"]),
        /^The findings are on "book-style"'s current revision: correct it first/,
      );
    } finally {
      reviews.shift();
    }
    await refused(
      correction(["finding-9"]),
      /^Name the findings the review of "book-style"'s earlier revision confirmed/,
    );
  } finally {
    reviews.pop();
  }
});

test("a picture's review attaches its cited reference pictures after its own, and reviews only its own (real journey 2)", async () => {
  const nour = {
    kind: "reference",
    asset: { assetId: "asset-nour", sha256: "d".repeat(64) },
  };
  rows.push(
    revision("rev-nour-picture", "nour-reference", "nour", nour, [nour.asset]),
  );
  const subject = production.subjects.find((s) => s.id === "nour")!;
  subject.artifacts.push(
    artifact("nour-reference", "reference", "rev-nour-picture"),
  );
  try {
    const filled = await fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-sample-picture",
        operation: "image",
        items: [{ input: { targetIds: ["style-sample-1-reference"] } }],
        sources: ["style-sample-1-reference", "nour-reference"],
      },
      store(),
    );
    assert.deepEqual(
      filled.references.map((r: any) => r.assetId),
      [picture.asset.assetId, "asset-nour"],
    );
    assert.deepEqual(filled.items[0].input.referencePositions, [0]);
  } finally {
    subject.artifacts.pop();
    rows.pop();
  }
});

test("a page picture's review always carries the page it was drawn from (#251)", async () => {
  const drawn = {
    kind: "page-image",
    asset: { assetId: "asset-page-1", sha256: "e".repeat(64) },
  };
  const page = production.subjects.find((s) => s.id === "page-1")!;
  const image = page.artifacts.find((a) => a.id === "page-1-image")!;
  rows.push(
    {
      ...revision("rev-page-1-image", "page-1-image", "page-1", drawn, [
        drawn.asset,
      ]),
      sources: [tuple("rev-page-spec"), tuple("rev-style")],
    } as FillRevision,
    revision("rev-page-2-spec", "page-2-spec", "page-2", {
      ...pageSpec,
      pageId: "page-2",
    }),
  );
  image.currentRevisionId = "rev-page-1-image";
  production.subjects.push({
    id: "page-2",
    kind: "page",
    pageRole: "story",
    artifacts: [artifact("page-2-spec", "page-spec", "rev-page-2-spec")],
  });
  const review = async (sources?: string[]) => {
    const filled = await fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-page-1",
        operation: "image",
        items: [{ input: { targetIds: ["page-1-image"] } }],
        ...(sources ? { sources } : {}),
      },
      store(),
    );
    // The picture alone is reviewed, whatever travels beside it.
    assert.equal(
      filled.items[0].input.targetHash,
      tuple("rev-page-1-image").contentHash,
    );
    assert.deepEqual(filled.items[0].input.referencePositions, [0]);
    return filled.sources.map((s: any) => s.artifactId);
  };
  try {
    assert.deepEqual(await review(), ["page-1-image", "page-1-spec"]);
    // Already cited: once only.
    assert.deepEqual(await review(["page-1-image", "page-1-spec"]), [
      "page-1-image",
      "page-1-spec",
    ]);
    // Another page alone would let the reviewer match a finding to the wrong picture.
    assert.deepEqual(await review(["page-1-image", "page-2-spec"]), [
      "page-1-image",
      "page-2-spec",
      "page-1-spec",
    ]);
  } finally {
    production.subjects.pop();
    image.currentRevisionId = null;
    rows.splice(-2);
  }
});

test("a picture's correction review compares both originals, the baseline's first", async () => {
  const older = {
    kind: "reference",
    asset: { assetId: "asset-sample-0", sha256: "c".repeat(64) },
  };
  rows.push(
    revision(
      "rev-sample-picture-0",
      "style-sample-1-reference",
      "style-sample-1",
      older,
      [older.asset],
    ),
  );
  reviews.push({
    reviewed: [
      {
        artifactId: "style-sample-1-reference",
        revisionId: "rev-sample-picture-0",
      },
    ],
    findings: [{ id: "finding-2", classification: "confirmed" }],
  });
  try {
    const filled = await fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-picture-fix",
        operation: "correction",
        items: [
          {
            input: {
              targetIds: ["style-sample-1-reference"],
              findingIds: ["finding-2"],
            },
          },
        ],
      },
      store(),
    );
    const input = filled.items[0].input;
    assert.equal(input.visual, true);
    assert.deepEqual(
      input.referencePositions.map((i: number) => filled.references[i].assetId),
      ["asset-sample-0", picture.asset.assetId],
    );
  } finally {
    reviews.pop();
    rows.pop();
  }
});

test("a whole-book review names its pages only: pageIds become its targets (#64 P6)", async () => {
  const picture = {
    kind: "page-image",
    asset: { assetId: "asset-page-1", sha256: "b".repeat(64) },
  };
  const manifest = {
    kind: "book-manifest",
    pages: [{ pageId: "page-1", assetId: "asset-page-1" }],
    continuityPairs: [],
  };
  rows.push(
    revision("rev-page-image", "page-1-image", "page-1", picture, [
      picture.asset,
    ]),
    revision("rev-manifest", "book-manifest", "book", manifest),
  );
  const pageImage = production.subjects[3].artifacts[1];
  pageImage.currentRevisionId = "rev-page-image";
  // The book's character reference pictures travel with the pages (P7 real journey 3).
  const nour = {
    kind: "reference",
    asset: { assetId: "asset-nour-book", sha256: "e".repeat(64) },
  };
  rows.push(
    revision("rev-nour-book", "nour-reference", "nour", nour, [nour.asset]),
  );
  const character = production.subjects.find((s) => s.id === "nour")!;
  character.artifacts.push(
    artifact("nour-reference", "reference", "rev-nour-book"),
  );
  const withManifest = {
    ...production,
    subjects: production.subjects.map((subject) =>
      subject.id === "book"
        ? {
            ...subject,
            artifacts: [
              ...subject.artifacts,
              artifact("book-manifest", "book-manifest", "rev-manifest"),
            ],
          }
        : subject,
    ),
  };
  try {
    const filled = await fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-book",
        operation: "whole_book",
        final: false,
        items: [{ input: { pageIds: ["page-1"] } }],
      },
      { ...store(), production: withManifest },
    );
    assert.deepEqual(filled.items[0].input.targetIds, ["page-1"]);
    assert.deepEqual(filled.registration.targets, ["page-1"]);
    assert.deepEqual(
      filled.sources.map((s: any) => s.artifactId),
      ["book-manifest", "page-1-image", "nour-reference"],
    );
    assert.deepEqual(filled.items[0].input.referencePositions, [0]);
    assert.deepEqual(
      filled.references.map((r: any) => r.assetId),
      ["asset-page-1", "asset-nour-book"],
    );
  } finally {
    rows.pop();
    rows.pop();
    rows.pop();
    character.artifacts.pop();
    pageImage.currentRevisionId = null;
  }
});

test("continuity pairs name a reference: the app stores its original, and a whole-book review attaches it (P7 real journey 3)", async () => {
  const picture = {
    kind: "page-image",
    asset: { assetId: "asset-page-1", sha256: "b".repeat(64) },
  };
  const nour = {
    kind: "reference",
    asset: { assetId: "asset-nour-pair", sha256: "e".repeat(64) },
  };
  rows.push(
    revision("rev-page-image", "page-1-image", "page-1", picture, [
      picture.asset,
    ]),
    revision("rev-nour-pair", "nour-reference", "nour", nour, [nour.asset]),
  );
  const pageImage = production.subjects[3].artifacts[1];
  pageImage.currentRevisionId = "rev-page-image";
  const character = production.subjects.find((s) => s.id === "nour")!;
  character.artifacts.push(
    artifact("nour-reference", "reference", "rev-nour-pair"),
  );
  const withBook = (manifestRevision: string | null) => ({
    ...production,
    subjects: production.subjects.map((subject) =>
      subject.id === "book"
        ? {
            ...subject,
            artifacts: [
              ...subject.artifacts,
              artifact("book-manifest", "book-manifest", manifestRevision),
            ],
          }
        : subject,
    ),
  });
  const save = (continuityPairs: unknown) =>
    fillAction(
      "save_revision",
      {
        artifactId: "book-manifest",
        content: { kind: "book-manifest", continuityPairs },
      },
      { ...store(), production: withBook(null) },
    );
  const review = () =>
    fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-pairs",
        operation: "whole_book",
        final: false,
        items: [{ input: { pageIds: ["page-1"] } }],
      },
      { ...store(), production: withBook("rev-manifest-pairs") },
    );
  try {
    // The reference's artifact, subject or original all name the same picture.
    for (const named of [
      { referenceAssetId: "nour-reference" },
      { referenceId: "nour" },
      { referenceAssetId: "asset-nour-pair" },
    ]) {
      const saved = await save([{ pageId: "page-1", ...named }]);
      assert.deepEqual(saved.content.continuityPairs, [
        { pageId: "page-1", referenceAssetId: "asset-nour-pair" },
      ]);
    }
    await refused(
      save([{ pageId: "page-1", referenceAssetId: "page-1-image" }]),
      /^Name a character or location reference in content\.continuityPairs\.0\.referenceId: "nour-reference", or leave/,
    );
    await refused(
      save([{ pageId: "page-9", referenceId: "nour" }]),
      /^Name a manifest page in content\.continuityPairs\.0\.pageId/,
    );
    // A manifest saved before pairs were resolved is saved again.
    const legacy = {
      kind: "book-manifest",
      pages: [{ pageId: "page-1", assetId: "asset-page-1" }],
      continuityPairs: [
        { pageId: "page-1", referenceAssetId: "nour-reference" },
      ],
    };
    rows.push(revision("rev-manifest-pairs", "book-manifest", "book", legacy));
    await refused(
      review(),
      /^Save the book manifest again, .*"nour-reference", which is not a current reference original\.$/,
    );
    rows.pop();
    const resolved = {
      ...legacy,
      continuityPairs: [
        { pageId: "page-1", referenceAssetId: "asset-nour-pair" },
      ],
    };
    rows.push(
      revision("rev-manifest-pairs", "book-manifest", "book", resolved),
    );
    const filled = await review();
    assert.deepEqual(
      filled.items[0].input.continuityPairs,
      resolved.continuityPairs,
    );
    assert.deepEqual(
      filled.references.map((r: any) => r.assetId),
      ["asset-page-1", "asset-nour-pair"],
    );
    rows.pop();
  } finally {
    rows.pop();
    rows.pop();
    character.artifacts.pop();
    pageImage.currentRevisionId = null;
  }
});

test("the manifest is accepted by naming its artifact: the app takes the revision, hash and originals its whole-book review covers (#64 P6)", async () => {
  const picture = {
    kind: "page-image",
    asset: { assetId: "asset-page-1", sha256: "b".repeat(64) },
  };
  const manifest = revision(
    "rev-manifest",
    "book-manifest",
    "book",
    {
      kind: "book-manifest",
      pages: [{ pageId: "page-1", assetId: "asset-page-1" }],
      continuityPairs: [],
    },
    [picture.asset],
  );
  rows.push(manifest);
  const withManifest = {
    ...production,
    subjects: production.subjects.map((subject) =>
      subject.id === "book"
        ? {
            ...subject,
            artifacts: [
              ...subject.artifacts,
              artifact("book-manifest", "book-manifest", "rev-manifest"),
            ],
          }
        : subject,
    ),
  };
  try {
    const filled = await fillAction(
      "record_acceptance",
      { artifactId: "book-manifest" },
      {
        ...store([], {
          manifestReview: {
            manifestRevisionId: "rev-manifest",
            manifestHash: manifest.contentHash,
          },
        }),
        production: withManifest,
      },
    );
    assert.deepEqual(filled, {
      revisionId: "rev-manifest",
      contentHash: manifest.contentHash,
      targetIds: ["book-manifest"],
      assetIds: ["asset-page-1"],
    });
  } finally {
    rows.pop();
  }
});

test("a whole-book review of an accepted, fully reviewed book names the part left to accept (#251)", async () => {
  // Staging Book A, Dify run e79b16d1: only moon-description was not accepted, yet the
  // Manager reviewed the accepted manifest again and paused.
  const row = (id: string, kind: string, current: string, accepted: any) => ({
    id,
    kind,
    currentRevisionId: current,
    acceptedRevisionId: accepted,
  });
  const book = (manifestAccepted: any, moonAccepted: any) => ({
    ...production,
    subjects: [
      {
        id: "book",
        kind: "book",
        artifacts: [
          row(
            "book-manifest",
            "book-manifest",
            "rev-manifest",
            manifestAccepted,
          ),
        ],
      },
      {
        id: "moon",
        kind: "character",
        artifacts: [
          row("moon-description", "description", "rev-moon", moonAccepted),
        ],
      },
    ],
  });
  const facts = (covered: number) => ({
    manifestReview: {
      manifestRevisionId: "rev-manifest",
      required: { pages: 5, originals: 5, comparisons: 0 },
      covered: { pages: covered, originals: covered, comparisons: 0 },
    },
  });
  const review = (subjects: any, covered: number, input: any) =>
    fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-again",
        operation: "whole_book",
        final: false,
        items: [{ input }],
      },
      { ...store([], facts(covered)), production: subjects },
    );
  const named =
    /^Review moon-description next.*operation text.*"targetIds":\["moon-description"\]/;
  // Both requests of the staging run: the manifest by name, then one page window.
  await refused(
    review(book("rev-manifest", null), 5, { targetIds: ["book-manifest"] }),
    named,
  );
  await refused(
    review(book("rev-manifest", "rev-old"), 5, { pageIds: ["page-4"] }),
    named,
  );
  // A failed review of the part is corrected, not bought again.
  await refused(
    review(book("rev-manifest", null), 5, { pageIds: ["page-4"] }),
    /already ran and confirmed findings, correct them first \(intent revise\)/,
  );
  // The part's pass already waits: accept it, and pay for no second review.
  await refused(
    fillAction(
      "service",
      {
        service: "quality-reviewer",
        callId: "review-again",
        operation: "whole_book",
        final: false,
        items: [{ input: { pageIds: ["page-4"] } }],
      },
      {
        ...store([], {
          ...facts(5),
          acceptanceReview: { revisionId: "rev-moon" },
        }),
        production: book("rev-manifest", null),
      },
    ),
    /^Record_acceptance of moon-description next: its review already passed/,
  );
  // Any other book reaches the review as before (these fixtures store no manifest text).
  for (const [subjects, covered] of [
    [book("rev-manifest", "rev-moon"), 5],
    [book(null, null), 5],
    [book("rev-manifest", null), 4],
  ] as const)
    await assert.rejects(
      review(subjects, covered, { pageIds: ["page-4"] }),
      (error: Error) => !named.test(error.message),
    );
});

test("a service writing an artifact index lacks gets the app's index just before it", () => {
  const subjects = [
    {
      id: "book",
      kind: "book",
      artifacts: [{ id: "book-style", kind: "style" }],
    },
    { id: "nour", kind: "character", artifacts: [] },
  ];
  const concept = {
    action: "service",
    service: "story-planner",
    operation: "concept",
    items: [{ targetId: "book" }],
  };
  assert.deepEqual(withAppIndexes(subjects, [concept]), [
    {
      item: {
        action: "index",
        subjects: [],
        artifacts: [
          { subjectId: "book", artifactId: "book-concept", kind: "concept" },
        ],
      },
      origin: null,
    },
    { item: concept, origin: 0 },
  ]);
  // Indexed earlier in the decision, registered by the Manager, or already listed: none added.
  const indexed = {
    action: "index",
    subjects: [],
    artifacts: [
      { subjectId: "book", artifactId: "my-concept", kind: "concept" },
    ],
  };
  assert.equal(withAppIndexes(subjects, [indexed, concept]).length, 2);
  assert.equal(
    withAppIndexes(subjects, [{ ...concept, registration: { targets: ["x"] } }])
      .length,
    1,
  );
  assert.equal(
    withAppIndexes(subjects, [{ ...concept, operation: "style" }]).length,
    1,
  );
  // A composition of several pages: each page's specification.
  const pages = [
    ...subjects,
    { id: "page-1", kind: "page", artifacts: [] },
    { id: "page-2", kind: "page", artifacts: [] },
  ];
  const compose = withAppIndexes(pages, [
    {
      action: "service",
      service: "page-composer",
      operation: "compose",
      items: [
        {
          targetIds: ["page-1", "page-2"],
          input: { pageIds: ["page-1", "page-2"] },
        },
      ],
    },
  ]);
  assert.deepEqual(
    compose[0].item.artifacts.map((a: any) => a.artifactId),
    ["page-1-page-spec", "page-2-page-spec"],
  );
  // Cast: the book's roster; a new character's description comes from its proposal.
  const cast = withAppIndexes(subjects, [
    { ...concept, operation: "cast", items: [{ targetId: "book" }] },
  ]);
  assert.deepEqual(cast[0].item.artifacts, [
    { subjectId: "book", artifactId: "book-roster", kind: "roster" },
  ]);
});

test("a whole-book review without a page list gets it indexed and saved just before it", () => {
  const book = (
    artifacts: { id: string; kind: string; currentRevisionId?: string }[],
  ) => [{ id: "book", kind: "book", artifacts }];
  const review = {
    action: "service",
    service: "quality-reviewer",
    operation: "whole_book",
    items: [{ input: { pageIds: ["page-1"] } }],
  };
  const index = {
    action: "index",
    subjects: [],
    artifacts: [
      {
        subjectId: "book",
        artifactId: "book-manifest",
        kind: "book-manifest",
      },
    ],
  };
  const save = {
    action: "save_revision",
    artifactId: "book-manifest",
    content: { kind: "book-manifest" },
  };
  assert.deepEqual(withAppIndexes(book([]), [review]), [
    { item: index, origin: null },
    { item: save, origin: null },
    { item: review, origin: 0 },
  ]);
  // Saved already, or saved earlier in the decision: the Manager's own actions stand.
  const list = { id: "list", kind: "book-manifest" };
  assert.equal(
    withAppIndexes(book([{ ...list, currentRevisionId: "r1" }]), [review])
      .length,
    1,
  );
  assert.equal(withAppIndexes(book([]), [index, save, review]).length, 3);
  // Listed but never saved, as after a refused save: only the save is added.
  assert.deepEqual(withAppIndexes(book([list]), [review]), [
    { item: { ...save, artifactId: "list" }, origin: null },
    { item: review, origin: 0 },
  ]);
  assert.deepEqual(withAppIndexes(book([]), [index, review]), [
    { item: index, origin: 0 },
    { item: save, origin: null },
    { item: review, origin: 1 },
  ]);
  // Any other review adds nothing.
  assert.equal(
    withAppIndexes(book([]), [{ ...review, operation: "image" }]).length,
    1,
  );
});

test("G: a manifest's pages follow the layout's order with the cover first, and its sources fill each assetId", async () => {
  const pictureOf = (n: string) => ({
    kind: "page-image",
    asset: { assetId: "asset-" + n, sha256: "c".repeat(64) },
  });
  const added = ["a", "b", "cover"].map((n) =>
    revision("rev-img-" + n, "img-" + n, "page-" + n, pictureOf(n), [
      pictureOf(n).asset,
    ]),
  );
  const layoutRow = revision("rev-layout-order", "book-layout", "book", {
    ...layout,
    pages: ["b", "a"].map((n) => ({ ...layout.pages[0], id: "page-" + n })),
  });
  rows.push(...added, layoutRow);
  try {
    const page = (n: string, role: string) => ({
      id: "page-" + n,
      kind: "page",
      pageRole: role,
      artifacts: [artifact("img-" + n, "page-image", "rev-img-" + n)],
    });
    const ordered = {
      ...production,
      subjects: [
        {
          ...production.subjects[0],
          artifacts: [
            ...production.subjects[0].artifacts.filter(
              (a) => a.kind !== "book-layout",
            ),
            artifact("book-layout", "book-layout", "rev-layout-order"),
            artifact("book-manifest", "book-manifest"),
          ],
        },
        page("a", "story"),
        page("b", "story"),
        page("cover", "cover"),
      ],
    };
    const filled = await fillAction(
      "save_revision",
      { artifactId: "book-manifest", content: { kind: "book-manifest" } },
      { ...store(), production: ordered },
    );
    assert.deepEqual(
      filled.content.pages.map((p: any) => p.pageId),
      ["page-cover", "page-b", "page-a"],
    );
    // Named sources still give every page its assetId.
    const named = await fillAction(
      "save_revision",
      {
        artifactId: "book-manifest",
        sources: ["img-a"],
        content: { kind: "book-manifest", pages: [{ pageId: "page-a" }] },
      },
      { ...store(), production: ordered },
    );
    assert.deepEqual(named.content.pages, [
      { pageId: "page-a", assetId: "asset-a" },
    ]);
    // A page whose picture the sources leave out, and a non-list of pages, are refused by name.
    await refused(
      fillAction(
        "save_revision",
        {
          artifactId: "book-manifest",
          sources: ["img-a"],
          content: { kind: "book-manifest", pages: [{ pageId: "page-b" }] },
        },
        { ...store(), production: ordered },
      ),
      /^Cite the picture of page "page-b"/,
    );
    await refused(
      fillAction(
        "save_revision",
        {
          artifactId: "book-manifest",
          content: { kind: "book-manifest", pages: "all" },
        },
        { ...store(), production: ordered },
      ),
      /^Leave content\.pages out/,
    );
  } finally {
    rows.splice(rows.length - 4, 4);
  }
});

test("a cover is drawn beside the references of the characters its specification names (#251)", async () => {
  // Staging 2026-12-22: a cover prints only the title, so it was given the characters of
  // the title's unit alone, and one who joins the story later was drawn without a reference.
  const people = [
    { id: "char-nour", label: "Nour", kind: "character" },
    { id: "char-ann", label: "Ann", kind: "character" },
    { id: "harbour", label: "Old Harbour", kind: "location" },
    { id: "char-hazel", label: "Hazel", kind: "character" },
    { id: "char-huda", label: "هدى", kind: "character" },
  ];
  const asset = (id: string) => ({
    assetId: "asset-" + id,
    sha256: "e".repeat(64),
  });
  const title = {
    textId: "title",
    kind: "title",
    text: "Home",
    start: 0,
    end: 4,
  };
  const manuscript = {
    kind: "manuscript",
    units: [
      {
        id: "u1",
        subjects: ["char-nour"],
        texts: [{ id: "title", kind: "title", text: "Home" }],
      },
      {
        id: "u2",
        subjects: ["char-hazel"],
        texts: [{ id: "t2", kind: "narration", text: "Hazel arrives." }],
      },
    ],
  };
  const fill = async (
    composition: string,
    pageRole = "cover",
    lettering: object[] = [title],
    more: object = {},
  ) => {
    const spec = {
      kind: "page-spec",
      pageId: "page-c",
      composition,
      ...more,
      panels: [{ id: "p1", lettering, noText: !lettering.length }],
    };
    const added = [
      revision("rev-cover-spec", "page-c-spec", "page-c", spec),
      revision("rev-cover-script", "book-manuscript", "book", manuscript),
      ...people.map(({ id }) =>
        revision(
          "rev-ref-" + id,
          id + "-reference",
          id,
          { kind: "reference", asset: asset(id) },
          [asset(id)],
        ),
      ),
    ];
    rows.push(...added);
    try {
      const s = store();
      const filled = await fillAction(
        "service",
        {
          service: "image-executor",
          callId: "c",
          operation: "prepare",
          items: [{ targetId: "page-c" }],
        },
        {
          ...s,
          production: {
            ...production,
            subjects: [
              {
                id: "book",
                kind: "book",
                artifacts: [
                  artifact("book-style", "style", "rev-style"),
                  artifact("book-layout", "book-layout", "rev-layout"),
                  artifact("book-manuscript", "manuscript", "rev-cover-script"),
                ],
              },
              ...people.map((subject) => ({
                ...subject,
                artifacts: [
                  artifact(
                    subject.id + "-reference",
                    "reference",
                    "rev-ref-" + subject.id,
                  ),
                ],
              })),
              {
                id: "page-c",
                kind: "page",
                pageRole,
                artifacts: [
                  artifact("page-c-spec", "page-spec", "rev-cover-spec"),
                  artifact("page-c-image", "page-image"),
                ],
              },
            ],
          },
        },
      );
      assert.equal(s.reads.length, 1, "still one read");
      const references = filled.references.map((r: any) => r.assetId);
      // Every reference is cited, so the cover's review sees it.
      assert.deepEqual(
        filled.sources
          .map((source: any) => source.artifactId)
          .filter((id: string) => id.endsWith("-reference")),
        references.map(
          (id: string) => id.slice("asset-".length) + "-reference",
        ),
      );
      return references;
    } finally {
      rows.splice(rows.length - added.length, added.length);
    }
  };
  // Named characters come first, then the title's unit, then named places. "Ann" is not
  // found inside "planned", and an ID, another case or another script is found too.
  assert.deepEqual(
    await fill("At the old\nharbour, HAZEL waves as planned.\nهدى beside her."),
    ["asset-char-hazel", "asset-char-huda", "asset-char-nour", "asset-harbour"],
  );
  assert.deepEqual(await fill("char-hazel alone.", "cover", []), [
    "asset-char-hazel",
  ]);
  // A named place never takes the slot of a character of the title's unit.
  assert.deepEqual(await fill("Hazel, Ann وهدى at the Old Harbour."), [
    "asset-char-ann",
    "asset-char-hazel",
    "asset-char-huda",
    "asset-char-nour",
  ]);
  // The composer's own keys may list who is there by ID.
  assert.deepEqual(
    await fill("A quiet street.", "cover", [title], {
      figures: [{ id: "char-hazel", pose: "waving" }],
    }),
    ["asset-char-hazel", "asset-char-nour"],
  );
  assert.deepEqual(
    await fill("A quiet street.", "cover", [title], {
      figures: { "char-hazel": "waving" },
    }),
    ["asset-char-hazel", "asset-char-nour"],
  );
  // Vowel marks and joined Arabic words do not hide a name, nor make one of another word.
  for (const text of ["هُدى تلوّح.", "ولهدى ابتسامة."])
    assert.deepEqual(await fill(text), ["asset-char-huda", "asset-char-nour"]);
  assert.deepEqual(await fill("مَهدى"), ["asset-char-nour"]);
  // One that names nobody keeps the title's unit, as before.
  assert.deepEqual(await fill("A quiet street."), ["asset-char-nour"]);
  // A story page naming a character in its specification also gets that reference (#251),
  // ranked after the page's own text-unit subjects so it cannot displace them.
  assert.deepEqual(await fill("Hazel waves.", "story"), [
    "asset-char-nour",
    "asset-char-hazel",
  ]);
});

test("manuscript:write is not given a character an earlier change took out of the book", async () => {
  const roster = revision("rev-roster-less", "book-roster", "book", {
    kind: "roster",
    subjectIds: ["nour"],
  });
  rows.push(roster);
  try {
    const dog = artifact(
      "char-dog-description",
      "description",
      "rev-nour-desc",
    );
    const write = await fillAction(
      "service",
      {
        service: "manuscript",
        callId: "ms-write-less",
        operation: "write",
        items: [{ targetId: "book" }],
      },
      Object.assign(store(), {
        production: {
          ...production,
          subjects: [
            ...production.subjects,
            {
              id: "book",
              kind: "book",
              artifacts: [
                artifact("book-roster", "roster", "rev-roster-less"),
                artifact("book-manuscript", "manuscript"),
              ],
            },
            // Taken out: its accepted description stays saved, the roster leaves it out.
            {
              id: "dog",
              kind: "character",
              label: "Rex",
              artifacts: [
                { ...dog, acceptedRevisionId: dog.currentRevisionId },
              ],
            },
            // Added and not described yet: no roster can list it.
            { id: "new-char", kind: "character", label: "Pip", artifacts: [] },
          ],
        },
      }),
    );
    const ids = write.items[0].input.existingSubjects.map((s: any) => s.id);
    assert.ok(!ids.includes("dog"));
    assert.ok(ids.includes("nour") && ids.includes("new-char"));
  } finally {
    rows.splice(rows.indexOf(roster), 1);
  }
});

test("manuscript:write receives existing descriptions as input (never sources) and reconcile_characters adds manuscript", async () => {
  const msRev = revision("rev-ms-a1", "book-manuscript", "book", {
    kind: "manuscript",
    units: [],
  });
  const staleDescRev = {
    ...revision("rev-stale-desc", "char-stale-description", "stale-char", {
      ...description,
      name: "Mia",
    }),
    sources: [{ artifactId: "book-outline", revisionId: "rev-outline-old" }],
  };
  rows.push(msRev, staleDescRev);
  try {
    const prod = {
      ...production,
      subjects: [
        ...production.subjects,
        {
          id: "book",
          kind: "book",
          artifacts: [
            artifact("book-manuscript", "manuscript", "rev-ms-a1"),
            {
              ...artifact("book-outline", "outline", "rev-outline-new"),
              acceptedRevisionId: "rev-outline-new",
            },
          ],
        },
        {
          id: "new-char",
          kind: "character",
          label: "Pip",
          artifacts: [],
        },
        {
          id: "stale-char",
          kind: "character",
          label: "Maya",
          artifacts: [
            artifact("char-stale-description", "description", "rev-stale-desc"),
          ],
        },
      ],
    };
    const write = await fillAction(
      "service",
      {
        service: "manuscript",
        callId: "ms-write-1",
        operation: "write",
        items: [{ targetId: "book" }],
        // Even if the Manager cites a description, it is stripped from sources.
        sources: ["char-nour-description"],
      },
      Object.assign(store(), { production: prod }),
    );
    assert.ok(
      !write.sources.some((s: any) => s.artifactId === "char-nour-description"),
    );
    const existing = write.items[0].input.existingSubjects;
    assert.ok(
      existing.some(
        (s: any) => s.id === "nour" && s.description?.name === "Nour",
      ),
    );
    // A freshly added character without a description still reaches the writer with its label.
    assert.deepEqual(
      existing.find((s: any) => s.id === "new-char"),
      { id: "new-char", kind: "character", label: "Pip" },
    );
    // A stale description leaves out its outdated body but keeps the character's current
    // name, also as its label: the writer never sees the first name (Maya to Mia).
    assert.deepEqual(
      existing.find((s: any) => s.id === "stale-char"),
      { id: "stale-char", kind: "character", label: "Mia", name: "Mia" },
    );

    const reconcile = await fillAction(
      "service",
      {
        service: "manuscript",
        callId: "ms-rec-1",
        operation: "reconcile_characters",
        items: [{ targetIds: ["nour", "stale-char"] }],
      },
      Object.assign(store(), { production: prod }),
    );
    assert.ok(
      reconcile.sources.some((s: any) => s.artifactId === "book-manuscript"),
    );
    assert.ok(
      reconcile.sources.some(
        (s: any) => s.artifactId === "char-nour-description",
      ),
    );
    // Grouped reconcile items cite every target's description, not just the first (#251).
    assert.ok(
      reconcile.sources.some(
        (s: any) => s.artifactId === "char-stale-description",
      ),
    );
  } finally {
    rows.splice(rows.indexOf(msRev), 1);
    rows.splice(rows.indexOf(staleDescRev), 1);
  }
});

test("reconcile_characters correction keeps the finding's baseline revision over current description", async () => {
  const msRev = revision("rev-ms-rec", "book-manuscript", "book", {
    kind: "manuscript",
    units: [],
  });
  const d1 = revision("rev-desc-1", "char-nour-description", "nour", {
    ...description,
    name: "Nour v1",
  });
  const d2 = revision("rev-desc-2", "char-nour-description", "nour", {
    ...description,
    name: "Nour v2",
  });
  rows.push(msRev, d1, d2);
  reviews.push({
    reviewed: [
      { artifactId: "char-nour-description", revisionId: "rev-desc-1" },
    ],
    findings: [
      {
        id: "finding-d1",
        classification: "confirmed",
        targetId: "char-nour-description",
      },
    ],
  });
  try {
    const prod = {
      ...production,
      subjects: production.subjects.map((s) =>
        s.id === "book"
          ? {
              ...s,
              artifacts: [
                ...s.artifacts,
                artifact("book-manuscript", "manuscript", "rev-ms-rec"),
              ],
            }
          : s.id === "nour"
            ? {
                ...s,
                artifacts: [
                  artifact(
                    "char-nour-description",
                    "description",
                    "rev-desc-2",
                  ),
                  artifact("nour-image-spec", "image-spec"),
                ],
              }
            : s,
      ),
    };
    const reconcile = await fillAction(
      "service",
      {
        service: "manuscript",
        callId: "ms-rec-corr-1",
        operation: "reconcile_characters",
        items: [{ targetId: "nour" }],
        registration: {
          targets: ["char-nour-description"],
          correction: { findingIds: ["finding-d1"] },
        },
      },
      Object.assign(store(), { production: prod }),
    );
    const citedDesc = reconcile.sources.filter(
      (s: any) => s.artifactId === "char-nour-description",
    );
    assert.deepEqual(
      citedDesc.map((s: any) => s.revisionId),
      ["rev-desc-1"],
    );
  } finally {
    reviews.pop();
    rows.splice(rows.indexOf(msRev), 1);
    rows.splice(rows.indexOf(d1), 1);
    rows.splice(rows.indexOf(d2), 1);
  }
});

test("page-composer:compose adds style, manuscript, and lettering-referenced descriptions", async () => {
  const msRev = revision("rev-ms-comp", "book-manuscript", "book", {
    kind: "manuscript",
    units: [
      {
        id: "u1",
        subjects: ["nour"],
        texts: [{ id: "t1", kind: "narration", text: "Hoot" }],
      },
    ],
  });
  rows.push(msRev);
  try {
    const prod = {
      ...production,
      subjects: production.subjects.map((s) =>
        s.id === "book"
          ? {
              ...s,
              artifacts: [
                ...s.artifacts,
                artifact("book-manuscript", "manuscript", "rev-ms-comp"),
              ],
            }
          : s,
      ),
    };
    const composed = await fillAction(
      "service",
      {
        service: "page-composer",
        callId: "comp-1",
        operation: "compose",
        items: [{ targetId: "page-1", input: { pageIds: ["page-1"] } }],
      },
      Object.assign(store(), { production: prod }),
    );
    const ids = composed.sources.map((s: any) => s.artifactId);
    assert.ok(ids.includes("book-layout"));
    assert.ok(ids.includes("book-style"));
    assert.ok(ids.includes("book-manuscript"));
    assert.ok(ids.includes("char-nour-description"));
  } finally {
    rows.splice(rows.indexOf(msRev), 1);
  }
});

test("a page is drawn beside the references of the subjects it shows, at most four, in one read (K10)", async () => {
  const names = ["nour", "sami", "lina", "omar", "huda", "forest"];
  const reference = (name: string) => ({
    kind: "reference",
    asset: { assetId: "asset-" + name, sha256: "e".repeat(64) },
  });
  // The page's lettering: one span each for nour, lina, omar, huda (in that order).
  const spans = ["nour", "lina", "omar", "huda"].map((speaker, n) => ({
    textId: "t" + n,
    kind: "speech",
    text: "Hi",
    start: 0,
    end: 2,
    speaker,
  }));
  const spec = {
    kind: "page-spec",
    pageId: "page-1",
    panels: [{ id: "p1", lettering: spans, noText: false }],
  };
  const pageLayout = {
    ...layout,
    pages: [
      {
        id: "page-1",
        role: "story",
        panels: [{ id: "p1", lettering: spans, noText: false }],
      },
    ],
  };
  // The manuscript unit the lettering comes from names the forest as its subject.
  const manuscript = {
    kind: "manuscript",
    units: [
      {
        id: "u1",
        subjects: ["forest"],
        texts: spans.map((span) => ({
          id: span.textId,
          kind: "speech",
          text: "Hi",
        })),
      },
      {
        id: "u2",
        subjects: ["sami"],
        texts: [{ id: "other", kind: "narration", text: "Elsewhere" }],
      },
    ],
  };
  const added = [
    revision("rev-k10-spec", "page-1-spec", "page-1", spec),
    revision("rev-k10-layout", "book-layout", "book", pageLayout),
    revision("rev-k10-manuscript", "book-manuscript", "book", manuscript),
    ...names.map((name) =>
      revision("rev-ref-" + name, name + "-reference", name, reference(name), [
        reference(name).asset,
      ]),
    ),
  ];
  rows.push(...added);
  try {
    const subjects = [
      {
        id: "book",
        kind: "book",
        artifacts: [
          artifact("book-style", "style", "rev-style"),
          artifact("book-layout", "book-layout", "rev-k10-layout"),
          artifact("book-manuscript", "manuscript", "rev-k10-manuscript"),
        ],
      },
      ...names.map((name) => ({
        id: name,
        kind: name === "forest" ? "location" : "character",
        artifacts: [
          artifact(name + "-reference", "reference", "rev-ref-" + name),
        ],
      })),
      {
        id: "page-1",
        kind: "page",
        pageRole: "story",
        artifacts: [
          artifact("page-1-spec", "page-spec", "rev-k10-spec"),
          artifact("page-1-image", "page-image"),
        ],
      },
    ];
    const s = store();
    const filled = await fillAction(
      "service",
      {
        service: "image-executor",
        callId: "c",
        operation: "prepare",
        items: [{ targetId: "page-1" }],
        // The Manager cites one reference: it comes first.
        sources: ["sami-reference"],
      },
      { ...s, production: { ...production, subjects } },
    );
    // The Manager's, then the speakers in reading order; the forest (the unit's subject)
    // and huda are past the limit of four.
    assert.deepEqual(
      filled.references.map((r: any) => r.assetId),
      ["asset-sami", "asset-nour", "asset-lina", "asset-omar"],
    );
    assert.equal(filled.items[0].input.settings.mode, "edit");
    // Each reference is a source, so the page's review sees it.
    assert.deepEqual(
      filled.sources.map((source: any) => source.artifactId),
      [
        "sami-reference",
        "page-1-spec",
        "book-style",
        "book-layout",
        "nour-reference",
        "lina-reference",
        "omar-reference",
      ],
    );
    // One read for the page: specification, manuscript, style, layout and the references.
    assert.equal(s.reads.length, 1, JSON.stringify(s.reads));
    // Without speakers the unit's subjects are used; without any, nothing is added.
    const quiet = {
      ...spec,
      panels: [
        {
          id: "p1",
          lettering: [
            { textId: "t0", kind: "speech", text: "Hi", start: 0, end: 2 },
          ],
          noText: false,
        },
      ],
    };
    rows.push(revision("rev-k10-quiet", "page-1-spec", "page-1", quiet));
    const unit = await fillAction(
      "service",
      {
        service: "image-executor",
        callId: "c",
        operation: "prepare",
        items: [{ targetId: "page-1" }],
      },
      {
        ...store(),
        production: {
          ...production,
          subjects: subjects.map((subject) =>
            subject.id === "page-1"
              ? {
                  ...subject,
                  artifacts: [
                    artifact("page-1-spec", "page-spec", "rev-k10-quiet"),
                    artifact("page-1-image", "page-image"),
                  ],
                }
              : subject,
          ),
        },
      },
    );
    assert.deepEqual(
      unit.references.map((r: any) => r.assetId),
      ["asset-forest"],
    );
    rows.pop();
    // A style sample is not a page: it is drawn from nothing.
    const sample = await fillAction(
      "service",
      {
        service: "image-executor",
        callId: "c",
        operation: "prepare",
        items: [{ targetId: "style-sample-1" }],
      },
      store(),
    );
    assert.deepEqual(sample.references, []);
    assert.equal(sample.items[0].input.settings.mode, "generate");
    const fill = async (
      sizes: Record<string, number> | null,
      subjectsNow = subjects,
    ) =>
      fillAction(
        "service",
        {
          service: "image-executor",
          callId: "c",
          operation: "prepare",
          items: [{ targetId: "page-1" }],
          sources: ["sami-reference"],
        },
        {
          ...store(),
          production: { ...production, subjects: subjectsNow },
          ...(sizes
            ? {
                async sizes(ids: string[]) {
                  return new Map(
                    ids
                      .filter((id) => sizes[id] !== undefined)
                      .map((id) => [id, sizes[id]] as [string, number]),
                  );
                },
              }
            : {}),
        },
      );
    const MiB = 1024 * 1024;
    // The 8 MiB transfer: the app adds a reference only while all fit; one left out is
    // not cited either. The Manager's own (sami) is kept.
    const trimmed = await fill({
      "asset-sami": 3 * MiB,
      "asset-nour": 3 * MiB,
      "asset-lina": 3 * MiB,
      "asset-omar": 1 * MiB,
    });
    assert.deepEqual(
      trimmed.references.map((r: any) => r.assetId),
      ["asset-sami", "asset-nour", "asset-omar", "asset-huda"],
    );
    assert.ok(
      !trimmed.sources.some((s: any) => s.artifactId === "lina-reference"),
    );
    assert.equal(trimmed.items[0].input.settings.mode, "edit");
    // The Manager's own over the transfer is refused with what to do, never trimmed.
    await refused(
      fill({ "asset-sami": 9 * MiB }),
      /^Send fewer reference pictures for this page/,
    );
    // A subject without a stored reference adds nothing.
    const unstored = await fill(
      null,
      subjects.map((subject) =>
        subject.id === "nour"
          ? {
              ...subject,
              artifacts: [artifact("nour-reference", "reference")],
            }
          : subject,
      ),
    );
    assert.deepEqual(
      unstored.references.map((r: any) => r.assetId),
      ["asset-sami", "asset-lina", "asset-omar", "asset-huda"],
    );
    // A page that shows no subject, and cites none, is drawn from nothing.
    const bare = {
      ...spec,
      panels: [
        {
          id: "p1",
          lettering: [
            { textId: "zz", kind: "speech", text: "Hi", start: 0, end: 2 },
          ],
          noText: false,
        },
      ],
    };
    rows.push(revision("rev-k10-bare", "page-1-spec", "page-1", bare));
    const empty = await fillAction(
      "service",
      {
        service: "image-executor",
        callId: "c",
        operation: "prepare",
        items: [{ targetId: "page-1" }],
      },
      {
        ...store(),
        production: {
          ...production,
          subjects: subjects.map((subject) =>
            subject.id === "page-1"
              ? {
                  ...subject,
                  artifacts: [
                    artifact("page-1-spec", "page-spec", "rev-k10-bare"),
                    artifact("page-1-image", "page-image"),
                  ],
                }
              : subject,
          ),
        },
      },
    );
    rows.pop();
    assert.deepEqual(empty.references, []);
    assert.equal(empty.items[0].input.settings.mode, "generate");
  } finally {
    rows.splice(rows.length - added.length, added.length);
  }
});

test("a revise of work never saved is refused with what to send instead (staging 2026-12-21)", async () => {
  // A first concept came back needs_input, so nothing was saved; the Manager sent the
  // creator's answer as a revise, was refused with a vague baseline message three times
  // and paused.
  await refused(
    fillAction(
      "service",
      {
        service: "story-planner",
        callId: "concept-after-answer",
        operation: "concept",
        intent: "revise",
        items: [{ targetId: "book", feedback: "The crew of the ship." }],
      },
      store(),
    ),
    /^Send "book-concept" as new work without intent "revise": it has no saved revision/,
  );
});

test("a specialist reads the creator's typed answers to earlier questions too, oldest first", async () => {
  const s = store();
  s.production = {
    ...production,
    checkpoint: {
      answered: [
        {
          requestId: "q-1",
          prompt: "Which crew do you mean?",
          choices: [],
          text: "The crew of the ship.",
        },
        {
          requestId: "q-2",
          prompt: "The story",
          choices: ["approve"],
          text: "",
        },
        {
          requestId: "q-3",
          prompt: "Which style?",
          choices: ["s-2"],
          text: "",
        },
        {
          requestId: "q-4",
          prompt: "How old is she?",
          choices: [],
          text: "Six",
        },
        {
          requestId: "q-5",
          prompt: "What should I prioritize?",
          choices: ["two"],
          labels: ["Keep the two-character limit and focus on two friends"],
          text: "",
        },
      ],
      humanInteraction: {
        requestId: "q-4",
        part: { type: "question", prompt: "How old is she?" },
        response: { kind: "answer", choices: [], text: "Six" },
      },
    },
  } as never;
  const filled = await fillAction(
    "service",
    {
      service: "art-director",
      callId: "style-after-answers",
      operation: "style",
      items: [{ targetId: "book" }],
    },
    s,
  );
  assert.deepEqual(filled.constraints.creatorAnswers, [
    { question: "Which crew do you mean?", answer: "The crew of the ship." },
    {
      question: "What should I prioritize?",
      answer: "Keep the two-character limit and focus on two friends",
    },
    { question: "How old is she?", answer: "Six" },
  ]);
  // So is the page composer, whose descriptions an answer may have overtaken (#251).
  const composed = await fillAction(
    "service",
    {
      service: "page-composer",
      callId: "compose-after-answers",
      operation: "compose",
      items: [{ targetId: "page-1" }],
      constraints: { creatorAnswers: [{ question: "Old", answer: "Old" }] },
    },
    s,
  );
  assert.deepEqual(
    composed.constraints.creatorAnswers,
    filled.constraints.creatorAnswers,
  );
  // Only the app says what was answered: the Manager's own version is dropped, or an
  // invented answer would let failed work be tried again without end (review of #369).
  const paginated = await fillAction(
    "service",
    {
      service: "page-composer",
      callId: "paginate-invented-answer",
      operation: "paginate",
      items: [{ targetId: "book" }],
      constraints: { creatorAnswers: [{ question: "Old", answer: "Old" }] },
    },
    s,
  );
  assert.equal(paginated.constraints.creatorAnswers, undefined);
  // The reviewer judges against them too (staging 2026-12-21, run d6c185b9: a review
  // without them confirmed "the crew" as an unsupported reading, and the Manager paused).
  const review = await fillAction(
    "service",
    {
      service: "quality-reviewer",
      callId: "review-after-answers",
      items: [{ input: { targetIds: ["char-nour-description"] } }],
    },
    s,
  );
  assert.deepEqual(
    review.constraints.creatorAnswers,
    filled.constraints.creatorAnswers,
  );
  assert.deepEqual(review.constraints.brief, filled.constraints.brief);
});

// #271: the latest answer wins over the concept, so a change typed on an approval has to be
// the latest one, not wait until a newer question replaces the approval.
test("a change typed on an approval reaches the specialists at once, after the older answers", () => {
  const facts = (interaction: object, answered: unknown[]) =>
    creatorFacts({
      brief: { idea: "A walk" },
      checkpoint: { humanInteraction: interaction, answered },
    }).creatorAnswers;
  const place = {
    requestId: "q-1",
    part: { type: "question", prompt: "Where does it happen?" },
  };
  const before = recordAnswers([], place, {
    kind: "answer",
    choices: [],
    text: "At the beach",
  });
  const approval = {
    requestId: "q-2",
    part: { type: "approval", subject: "The concept" },
  };
  const reply = { kind: "changes", text: "Make it a forest instead" };
  const said = [
    { question: "Where does it happen?", answer: "At the beach" },
    { question: "The concept", answer: "Make it a forest instead" },
  ];
  // Recorded in the same exchange: once, and the same once a newer question replaces it.
  const after = recordAnswers(before, approval, reply);
  assert.deepEqual(facts({ ...approval, response: reply }, after), said);
  assert.deepEqual(facts({ requestId: "q-3" }, after), said);
  // A plain approval or a chosen style has no words to pass on.
  for (const response of [
    { kind: "approve" },
    { kind: "answer", choices: ["s-2"], text: "" },
  ])
    assert.deepEqual(facts({ ...approval, response }, before), [said[0]]);
});

test("a revision of work made from older work gets its reason when the Manager gave none", async () => {
  // Staging 2026-12-21 (run f54f096f): a style revision without feedback was refused and
  // the Manager paused.
  const concept = {
    kind: "concept",
    title: "T",
    premise: "P",
    audience: "A",
    tone: "W",
    constraints: [],
  };
  const added = [
    revision("rev-concept-2", "book-concept", "book", concept),
    {
      ...revision("rev-style-made-early", "book-style", "book", {
        ...style,
        direction: "Older direction",
      }),
      sources: [{ artifactId: "book-concept", revisionId: "rev-concept-1" }],
    },
  ];
  rows.push(...added);
  const s = Object.assign(store(), {
    production: {
      ...production,
      subjects: production.subjects.map((subject) =>
        subject.id === "book"
          ? {
              ...subject,
              artifacts: subject.artifacts.map((a) =>
                a.id === "book-concept"
                  ? {
                      ...a,
                      currentRevisionId: "rev-concept-2",
                      acceptedRevisionId: "rev-concept-2",
                    }
                  : a.id === "book-style"
                    ? { ...a, currentRevisionId: "rev-style-made-early" }
                    : a,
              ),
            }
          : subject,
      ),
    },
  });
  try {
    const send = (feedback?: unknown) =>
      fillAction(
        "service",
        {
          service: "art-director",
          callId: "refresh-style",
          operation: "style",
          intent: "revise",
          items: [{ targetId: "book", ...(feedback ? { feedback } : {}) }],
        },
        s,
      );
    const filled = await send();
    assert.equal(filled.items[0].baseline, "rev-style-made-early");
    assert.match(filled.items[0].feedback, /made from an earlier book-concept/);
    // The revision reads what it revises (run bd58ed86: the art-director answered
    // needs_input without the style it was asked to revise).
    assert.ok(
      filled.sources.some(
        (source: { artifactId: string; revisionId: string }) =>
          source.artifactId === "book-style" &&
          source.revisionId === "rev-style-made-early",
      ),
    );
    // The Manager's own feedback is kept.
    assert.equal(
      (await send("Warmer light")).items[0].feedback,
      "Warmer light",
    );
    assert.deepEqual((await send({ light: "warmer" })).items[0].feedback, {
      light: "warmer",
    });
  } finally {
    for (const row of added) rows.splice(rows.indexOf(row as never), 1);
  }
});

test("a text question without its choices or typed-answer flag is completed, not refused", async () => {
  // Staging 2026-12-21 (run bd58ed86): the prompt says a text question has no options, the
  // Manager left the field out, the turn contract refused it and the book paused.
  const filled = await fillAction(
    "request_human",
    {
      turn: {
        version: 1,
        parts: [
          {
            type: "question",
            id: "style-guidance",
            kind: "text",
            prompt: "What look should the booklet keep?",
          },
          {
            type: "question",
            id: "pick",
            kind: "single",
            prompt: "Which one?",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
            freeText: false,
          },
        ],
      },
    },
    store(),
  );
  assert.deepEqual(filled.turn.parts[0].options, []);
  assert.equal(filled.turn.parts[0].freeText, true);
  // A choice question is left as sent.
  assert.equal(filled.turn.parts[1].freeText, false);
  assert.equal(filled.turn.parts[1].options.length, 2);
});

test("a correction with its registration inside the item, naming an artifact, is filled", async () => {
  // Staging 2026-12-22 (run c23fb00c): a page correction sent its registration inside the
  // item and was refused; resent naming "page-3-page-spec" it was refused for want of a
  // target, and the book paused.
  const filled = await fillAction(
    "service",
    {
      service: "page-composer",
      callId: "fix-page-1-spec",
      operation: "compose",
      intent: "revise",
      items: [
        {
          targetIds: ["page-1-spec"],
          feedback: "Show the crew gone.",
          registration: { retryOf: "earlier-call", fence: 9 },
        },
      ],
    },
    store(),
  );
  assert.deepEqual(filled.items[0].targetIds, ["page-1"]);
  assert.equal(filled.items[0].registration, undefined);
  assert.equal(filled.registration.retryOf, "earlier-call");
  assert.equal(filled.registration.fence, undefined);
  assert.ok(filled.registration.targets.includes("page-1-spec"));
});

test("only a result that made nothing is marked as asking for input (#251)", () => {
  const item = (
    status: string,
    proposals: unknown[],
    limitations: string[],
  ) => ({
    itemId: status,
    status,
    proposals,
    limitations,
  });
  assert.deepEqual(
    askedForInput({ items: [item("needs_input", [], ["Seven friends."])] }),
    { proposals: 0, limitations: ["Seven friends."] },
  );
  // Something was made: it stays a plain partial result.
  assert.equal(
    askedForInput({
      items: [item("succeeded", [{}], []), item("needs_input", [], ["Age."])],
    }),
    null,
  );
  assert.equal(askedForInput(undefined), null);
  // Long or many reasons cannot push other work out of the bounded facts.
  const long = askedForInput({
    items: [item("needs_input", [], Array(9).fill("x".repeat(5000)))],
  })!;
  assert.equal(long.limitations.length, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < 700);
});

// Review of #329: one item may make several subjects, so an item that only asked does not
// show that nothing was made for the subject it names.
test("a subject a sibling item made is not counted as only asked about", () => {
  const work = (
    requested: [itemId: string, targetId: string, pageIds?: string[]][],
    returned: [itemId: string, status: string, made: string[]][],
  ) => ({
    requestPayload: {
      items: requested.map(([itemId, targetId, pageIds]) => ({
        itemId,
        targetId,
        input: pageIds ? { pageIds } : {},
      })),
    },
    resultPayload: {
      items: returned.map(([itemId, status, made]) => ({
        itemId,
        status,
        proposals: made.map((subjectId) => ({ subjectId, content: {} })),
        limitations: [],
      })),
    },
  });
  // A composition: the first item covers both pages, the second names page 2 again.
  const pages = [
    ["a", "page-1", ["page-1", "page-2"]],
    ["b", "page-2", ["page-2"]],
  ] as [string, string, string[]][];
  const both = work(pages, [
    ["a", "succeeded", ["page-1", "page-2"]],
    ["b", "needs_input", []],
  ]);
  assert.equal(askedForInputAbout(both, ["page-2"]), false);
  assert.equal(askedForInputAbout(both, ["page-1"]), false);
  // The first item failed on both pages: page 2 was attempted, not only asked about.
  const failed = work(pages, [
    ["a", "failed", []],
    ["b", "needs_input", []],
  ]);
  assert.equal(askedForInputAbout(failed, ["page-2"]), false);
  // A cast: the character's item also returned the book's roster.
  const cast = work(
    [
      ["a", "pip"],
      ["b", "book"],
    ],
    [
      ["a", "succeeded", ["pip", "book"]],
      ["b", "needs_input", []],
    ],
  );
  assert.equal(askedForInputAbout(cast, ["book"]), false);
  // Nothing was made for the second page: it may be sent again, the first may not.
  const apart = work(
    [
      ["a", "page-1", ["page-1"]],
      ["b", "page-2", ["page-2"]],
    ],
    [
      ["a", "succeeded", ["page-1"]],
      ["b", "needs_input", []],
    ],
  );
  assert.equal(askedForInputAbout(apart, ["page-2"]), true);
  assert.equal(askedForInputAbout(apart, ["page-1"]), false);
  assert.equal(askedForInputAbout(apart, ["page-1", "page-2"]), false);
});

// Review of #369: a page that failed is tried again once the creator answered something
// else, also when a sibling page of the same request was made.
test("failed work is a first attempt again only after the creator's answers changed", () => {
  const request = (answer?: string) => ({
    constraints: answer
      ? { creatorAnswers: [{ question: "Where?", answer }] }
      : {},
    items: [
      { itemId: "a", targetId: "page-1", input: {} },
      { itemId: "b", targetId: "page-2", input: {} },
    ],
  });
  const work = (status: string, first: string) => ({
    status,
    requestPayload: request("Forest"),
    resultPayload: {
      items: [
        {
          itemId: "a",
          status: first,
          proposals:
            first === "succeeded" ? [{ subjectId: "page-1", content: {} }] : [],
        },
        { itemId: "b", status: "failed", proposals: [] },
      ],
    },
  });
  const after = (
    previous: ReturnType<typeof work>,
    page: string,
    answer?: string,
  ) =>
    failedBeforeAnswers(previous, { requestPayload: request(answer) }, [page]);
  const failed = work("failed", "failed");
  assert.equal(after(failed, "page-1", "Beach"), true);
  assert.equal(after(failed, "page-1"), true);
  assert.equal(after(failed, "page-1", "Forest"), false);
  const beside = work("partial", "succeeded");
  assert.equal(after(beside, "page-2", "Beach"), true);
  assert.equal(after(beside, "page-2", "Forest"), false);
  // The page that was made is still corrected, not made again.
  assert.equal(after(beside, "page-1", "Beach"), false);
});

// The Manager's prompt teaches a composition as targetIds with pageIds; a stored item may
// also carry targetIds alone, or pageIds alone.
test("an item's subjects are read from targetId, targetIds and pageIds", () => {
  const work = (
    requested: object[],
    second: { status: string; made?: string[] },
  ) => ({
    requestPayload: {
      items: requested.map((item, n) => ({
        itemId: "item-" + (n + 1),
        input: {},
        ...item,
      })),
    },
    resultPayload: {
      items: [
        { status: "succeeded", made: ["page-1"] },
        { made: [] as string[], ...second },
      ].map(({ status, made }, n) => ({
        itemId: "item-" + (n + 1),
        status,
        proposals: made.map((subjectId) => ({ subjectId, content: {} })),
        limitations: [],
      })),
    },
  });
  const asked = { status: "needs_input" };
  const shapes: ((id: string) => object)[] = [
    (id) => ({ targetId: id }),
    (id) => ({ targetIds: [id] }),
    (id) => ({ input: { pageIds: [id] } }),
    (id) => ({ targetIds: [id], input: { pageIds: [id] } }),
  ];
  // Each shape beside each other shape: the one that asked is open, the made one is not.
  for (const first of shapes)
    for (const second of shapes) {
      const items = [first("page-1"), second("page-2")];
      const about = (result: { status: string; made?: string[] }, id: string) =>
        askedForInputAbout(work(items, result), [id]);
      assert.equal(about(asked, "page-2"), true, JSON.stringify(items));
      assert.equal(about(asked, "page-1"), false);
      assert.equal(about({ status: "failed" }, "page-2"), false);
      assert.equal(
        about({ status: "succeeded", made: ["page-2"] }, "page-2"),
        false,
      );
      // Not named by any item.
      assert.equal(about(asked, "page-3"), false);
    }
  // One asking item with several subjects: all are open, unless a sibling made one.
  const several = [
    { targetIds: ["page-1"] },
    { targetIds: ["page-2", "page-3"] },
  ];
  assert.equal(
    askedForInputAbout(work(several, asked), ["page-2", "page-3"]),
    true,
  );
  const overlapping = [
    { targetIds: ["page-1"] },
    { targetIds: ["page-1", "page-2"] },
  ];
  assert.equal(askedForInputAbout(work(overlapping, asked), ["page-1"]), false);
  // An item that names nothing may have been for the subject.
  assert.equal(
    askedForInputAbout(work([{}, { targetIds: ["page-2"] }], asked), [
      "page-2",
    ]),
    false,
  );
});

// A final step saves what its items made: only a subject whose items made nothing is left
// out, so a succeeded item that cannot be saved is still refused.
test("a failed item counts as making nothing only when saving asks", () => {
  const work = (status: string, made: string[]) => ({
    requestPayload: {
      items: [
        { itemId: "a", targetIds: ["sample-1"], input: {} },
        { itemId: "b", targetIds: ["sample-2"], input: {} },
      ],
    },
    resultPayload: {
      items: [
        {
          itemId: "a",
          status: "succeeded",
          proposals: [{ subjectId: "sample-1", content: {} }],
        },
        {
          itemId: "b",
          status,
          proposals: made.map((subjectId) => ({ subjectId, content: {} })),
        },
      ],
    },
  });
  const skipped = (status: string, made: string[], subjectId: string) =>
    askedForInputAbout(work(status, made), [subjectId], { orFailed: true });
  assert.equal(skipped("needs_input", [], "sample-2"), true);
  assert.equal(skipped("failed", [], "sample-2"), true);
  assert.equal(askedForInputAbout(work("failed", []), ["sample-2"]), false);
  // The made sibling is saved, and so is anything a proposal names.
  assert.equal(skipped("failed", [], "sample-1"), false);
  assert.equal(skipped("succeeded", ["sample-2"], "sample-2"), false);
  assert.equal(skipped("failed", ["sample-2"], "sample-2"), false);
  // Succeeded without its proposal, or never named: the save is tried and refused.
  assert.equal(skipped("succeeded", [], "sample-2"), false);
  assert.equal(skipped("failed", [], "sample-3"), false);
});

// Once the made sibling is saved, its row is all that says why the others have no version.
test("a mixed result's row names the items that made nothing, until something newer (#251)", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 9, minute));
  const samples = Array.from({ length: 16 }, (_, n) => "sample-" + (n + 1));
  const subjects = samples.map((id) => ({
    id,
    artifacts: [{ id: id + "-spec" }],
  })) as any;
  const row = (results: [status: string, limitations: string[]][]) =>
    ({
      status: "partial",
      service: "art-director",
      createdAt: at(10),
      targetIds: results.map((_, n) => samples[n] + "-spec"),
      requestPayload: {
        items: results.map((_, n) => ({
          itemId: "item-" + n,
          targetIds: [samples[n]],
        })),
      },
      resultPayload: {
        items: results.map(([status, limitations], n) => ({
          itemId: "item-" + n,
          status,
          proposals: status === "succeeded" ? [{ subjectId: samples[n] }] : [],
          limitations,
        })),
      },
    }) as any;
  const mixed = row([
    ["succeeded", []],
    ["needs_input", ["Which time of day?"]],
    ["failed", ["contract: a note", "contract: style is missing"]],
  ]);
  const asked = {
    targetIds: ["sample-2-spec"],
    status: "needs_input",
    limitations: ["Which time of day?"],
  };
  const failed = {
    targetIds: ["sample-3-spec"],
    status: "failed",
    failureReason: "contract: style is missing",
  };
  const none = new Map<string, Date>();
  assert.deepEqual(unmadeItems(mixed, subjects, [], none), [asked, failed]);
  // A newer result for a target settles that target only; a review or open work does not.
  const newer = (service: string, status: string) =>
    [{ service, status, targetIds: ["sample-2-spec"] }] as any;
  for (const status of ["succeeded", "partial", "failed"])
    assert.deepEqual(
      unmadeItems(mixed, subjects, newer("art-director", status), none),
      [failed],
    );
  for (const other of [
    newer("quality-reviewer", "succeeded"),
    newer("art-director", "dispatching"),
  ])
    assert.deepEqual(unmadeItems(mixed, subjects, other, none), [
      asked,
      failed,
    ]);
  // So does a newer version, but not the one a revision started from.
  const saved = (minute: number) => new Map([["sample-2-spec", at(minute)]]);
  assert.deepEqual(unmadeItems(mixed, subjects, [], saved(20)), [failed]);
  assert.deepEqual(unmadeItems(mixed, subjects, [], saved(5)), [asked, failed]);
  // Only asked: the row keeps its `needs_input`. Asked and failed, nothing made: both named.
  assert.equal(
    unmadeItems(row([["needs_input", ["Age?"]]]), subjects, [], none),
    null,
  );
  assert.equal(
    unmadeItems(
      row([
        ["needs_input", ["Age?"]],
        ["failed", ["Broken."]],
      ]),
      subjects,
      [],
      none,
    )?.length,
    2,
  );
  // Many long reasons in a script of several bytes a letter leave room for other rows.
  const long = unmadeItems(
    row(
      samples.map((_, n) => [
        n ? "needs_input" : "succeeded",
        Array(3).fill("سؤال ".repeat(500)),
      ]),
    ),
    subjects,
    [],
    none,
  )!;
  assert.equal(long.length, 15);
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < 4096);
});

// Staging 2026-12-22 (#251): a button answer reached the cast specialist as its option ID,
// "two", so it asked again which characters may be left out, and the book paused.
test("a chosen option reaches the specialists as the words the creator chose", () => {
  const part = {
    type: "question",
    id: "cast-choice",
    kind: "single",
    prompt: "What would you like me to prioritize?",
    options: [
      { id: "two", label: "Keep two friends" },
      { id: "seven", label: "Keep all seven friends" },
    ],
  };
  const facts = (interaction: object, answered: unknown[] = []) =>
    creatorFacts({
      brief: { idea: "Seven friends" },
      checkpoint: { humanInteraction: interaction, answered },
    }).creatorAnswers;
  const response = { kind: "answer", choices: ["two"], text: "Mina and Sam" };
  const asked = { requestId: "q-1", part, response };
  const said = [
    { question: part.prompt, answer: "Keep two friends; Mina and Sam" },
  ];
  assert.deepEqual(facts(asked), said);
  // Several questions in one turn.
  assert.deepEqual(
    facts({
      requestId: "q-1",
      part,
      questions: [part, { type: "question", prompt: "How old?" }],
      response: {
        kind: "answers",
        items: [
          { reply: response },
          { reply: { kind: "answer", choices: [], text: "Six" } },
        ],
      },
    }),
    [...said, { question: "How old?", answer: "Six" }],
  );
  // An ID the question does not offer is passed on as it is.
  assert.deepEqual(
    facts({ ...asked, response: { choices: ["other"], text: "" } }),
    [{ question: part.prompt, answer: "other" }],
  );
  // The answer outlives its question: the next question replaces humanInteraction.
  const kept = recordAnswers([], asked, response);
  assert.deepEqual(kept[0].choices, ["two"]);
  assert.deepEqual(kept[0].labels, ["Keep two friends"]);
  assert.deepEqual(
    facts(
      { requestId: "q-2", part: { type: "approval", subject: "Story" } },
      kept,
    ),
    said,
  );
  // An entry recorded before labels were kept still gives only its typed words.
  assert.equal(
    facts({ requestId: "q-2" }, [
      { requestId: "q-0", prompt: "Old?", choices: ["two"], text: "" },
    ]),
    undefined,
  );
});

test("a review is told what the creator kept: their own plain choice, for the version still current (#251, decision 3)", async () => {
  const { creatorKeeps, reviewFacts, creatorFacts } =
    await import("../../src/lib/server/booklets/fills-v2");
  const { keptOffer } =
    await import("../../src/lib/server/booklets/exchange-v2");
  const { consumeSuccess } =
    await import("../../src/lib/server/booklets/guard-v2");
  const page = { artifactId: "page-3-spec", revisionId: "rev-p3-1" };
  const ask = (parts: any[], question: any = {}) =>
    consumeSuccess(
      {},
      "request_human",
      {
        turn: {
          version: 1,
          parts: [
            ...parts,
            {
              type: "question",
              id: "corrections",
              kind: "single",
              prompt: "Keep it?",
              options: [{ id: "keep" }, { id: "change" }],
              freeText: true,
              ...question,
            },
          ],
        },
      },
      { requestId: "ask-1" },
      {},
    ).humanInteraction as any;
  const shown = [{ type: "overview", target: page }];
  assert.deepEqual(ask(shown).keepOffer, page);
  // Nothing shown, two versions shown, another question, or no "keep" offered: nothing to keep.
  assert.equal(ask([]).keepOffer, undefined);
  assert.equal(
    ask([
      ...shown,
      { type: "overview", target: { ...page, revisionId: "rev-p3-2" } },
    ]).keepOffer,
    undefined,
  );
  assert.equal(ask(shown, { id: "story" }).keepOffer, undefined);
  assert.equal(
    ask(shown, { options: [{ id: "a" }, { id: "b" }] }).keepOffer,
    undefined,
  );

  const reply = (choices: string[], text = "") =>
    JSON.stringify({ version: 1, kind: "answer", choices, text });
  const answered = (response: unknown, extra: any = {}) =>
    keptOffer({ ...ask(shown), response, ...extra });
  assert.deepEqual(answered(reply(["keep"])), page);
  assert.equal(answered(reply(["change"])), null);
  assert.equal(answered(reply(["keep"], "but a red hat")), null);
  assert.equal(answered("keep"), null);
  assert.equal(answered(undefined), null);
  assert.equal(
    answered(reply(["keep"]), { change: { category: "page", subjects: [] } }),
    null,
  );

  const at = (currentRevisionId: string, kept: unknown) => ({
    ...production,
    checkpoint: { kept },
    subjects: [
      {
        id: "page-3",
        kind: "page",
        artifacts: [{ id: "page-3-spec", currentRevisionId }],
      },
    ],
  });
  const kept = [{ ...page, findings: [] }];
  assert.deepEqual(reviewFacts(at("rev-p3-1", kept)).creatorKeeps, kept);
  // A newer version ends the choice; the makers of new work are never told of it.
  assert.deepEqual(creatorKeeps(at("rev-p3-2", kept)), []);
  assert.equal("creatorKeeps" in reviewFacts(at("rev-p3-2", kept)), false);
  assert.equal("creatorKeeps" in creatorFacts(at("rev-p3-1", kept)), false);
  assert.deepEqual(creatorKeeps(at("rev-p3-1", "forged")), []);

  // The Manager cannot claim one.
  const review = await fillAction(
    "service",
    {
      service: "quality-reviewer",
      callId: "r-keep",
      operation: "text",
      items: [{ input: { targetIds: ["char-nour-description"] } }],
      constraints: { creatorKeeps: kept },
    },
    store(),
  );
  assert.equal(review.constraints.creatorKeeps, undefined);
});

test("reviews carry lockedText only when the story lock holds an accepted current manuscript (#251, Book C)", async () => {
  const { lockedManuscript, reviewFacts } =
    await import("../../src/lib/server/booklets/fills-v2");
  const withStory = (overrides: any = {}) => ({
    ...production,
    stageLocks: { story: { operationId: "lock-1" } },
    subjects: [
      ...production.subjects,
      {
        id: "book",
        kind: "book",
        artifacts: [
          {
            id: "book-manuscript",
            kind: "manuscript",
            currentRevisionId: "rev-ms-1",
            acceptedRevisionId: "rev-ms-1",
            ...overrides,
          },
        ],
      },
    ],
  });
  assert.deepEqual(lockedManuscript(withStory()), {
    artifactId: "book-manuscript",
    revisionId: "rev-ms-1",
  });
  assert.deepEqual(reviewFacts(withStory()).lockedText, {
    artifactId: "book-manuscript",
    revisionId: "rev-ms-1",
  });
  // Unlocked, unaccepted, or stale accepted manuscript carries no lockedText.
  assert.equal(
    lockedManuscript({ ...withStory(), stageLocks: { story: null } }),
    null,
  );
  assert.equal(lockedManuscript(withStory({ acceptedRevisionId: null })), null);
  assert.equal(
    lockedManuscript(withStory({ currentRevisionId: "rev-ms-2" })),
    null,
  );
  // A Manager-supplied lockedText is stripped when the story is unlocked.
  const review = await fillAction(
    "service",
    {
      service: "quality-reviewer",
      callId: "r-lock",
      operation: "text",
      items: [{ input: { targetIds: ["char-nour-description"] } }],
      constraints: {
        lockedText: { artifactId: "forged", revisionId: "forged" },
      },
    },
    store(),
  );
  assert.equal(review.constraints.lockedText, undefined);

  // When the story lock holds an accepted current manuscript, a forged lockedText
  // is replaced with the real one and the cited manuscript is added to sources.
  const msOld = revision("rev-ms-0", "book-manuscript", "book", {
    kind: "manuscript",
    units: [],
  });
  const msRev = revision("rev-ms-1", "book-manuscript", "book", {
    kind: "manuscript",
    units: [],
  });
  const p3Rev = {
    ...revision("rev-p3-1", "page-3-spec", "page-3", {
      kind: "page-spec",
      pageId: "page-3",
      panels: [],
    }),
    sources: [{ artifactId: "book-manuscript", revisionId: "rev-ms-1" }],
  };
  rows.push(msOld, msRev, p3Rev);
  try {
    const lockedProd = {
      ...production,
      stageLocks: { story: { operationId: "lock-1" } },
      subjects: [
        ...production.subjects,
        {
          id: "book",
          kind: "book",
          artifacts: [
            {
              id: "book-manuscript",
              kind: "manuscript",
              currentRevisionId: "rev-ms-1",
              acceptedRevisionId: "rev-ms-1",
            },
          ],
        },
        {
          id: "page-3",
          kind: "page",
          pageRole: "story",
          artifacts: [
            {
              id: "page-3-spec",
              kind: "page-spec",
              currentRevisionId: "rev-p3-1",
              acceptedRevisionId: null,
            },
          ],
        },
      ],
    };
    const sendLocked = (extra: any = {}) =>
      fillAction(
        "service",
        {
          service: "quality-reviewer",
          callId: "r-lock-2",
          operation: "specification",
          items: [{ input: { targetIds: ["page-3-spec"] } }],
          constraints: {
            lockedText: { artifactId: "forged", revisionId: "forged" },
          },
          ...extra,
        },
        Object.assign(store(), { production: lockedProd }),
      );
    const hasLockedMs = (r: any) =>
      r.sources.filter((s: any) => s.artifactId === "book-manuscript")
        .length === 1 &&
      r.sources.some(
        (s: any) =>
          s.artifactId === "book-manuscript" && s.revisionId === "rev-ms-1",
      );

    const lockedReview = await sendLocked();
    assert.deepEqual(lockedReview.constraints.lockedText, {
      artifactId: "book-manuscript",
      revisionId: "rev-ms-1",
    });
    assert.ok(hasLockedMs(lockedReview));
    assert.equal(lockedReview.items[0].input.targetHash, p3Rev.contentHash);

    // Also works when the target itself is cited in sources, named by subject ID, or
    // accompanied by an older manuscript revision (replaced without duplicates).
    assert.ok(hasLockedMs(await sendLocked({ sources: ["page-3-spec"] })));
    assert.ok(
      hasLockedMs(
        await sendLocked({
          items: [{ input: { targetIds: ["page-3"] } }],
          sources: ["page-3-spec"],
        }),
      ),
    );
    assert.ok(
      hasLockedMs(
        await sendLocked({
          sources: [
            "page-3-spec",
            { artifactId: "book-manuscript", revisionId: "rev-ms-0" },
          ],
        }),
      ),
    );
  } finally {
    rows.splice(rows.indexOf(msOld), 1);
    rows.splice(rows.indexOf(msRev), 1);
    rows.splice(rows.indexOf(p3Rev), 1);
  }
});

test("a cast made again keeps what it left out, and only then (#251)", () => {
  const subjects = [
    { id: "book", kind: "book" },
    { id: "nour", kind: "character" },
    { id: "sami", kind: "character" },
    { id: "pond", kind: "location" },
  ];
  const roster = { kind: "roster", subjectIds: ["nour", "pond"] };
  const work = (over: object = {}) => ({
    operation: "cast",
    status: "succeeded",
    requestPayload: {
      items: [{ itemId: "all", targetIds: ["book", "nour", "sami"] }],
    },
    ...over,
  });
  const keep = (
    w: ReturnType<typeof work>,
    proposals: { kind: string; subjectId: string }[],
    subjectId = "nour",
    current: object = description,
  ) =>
    keptContent(
      w,
      proposals,
      { subjectId, kind: (current as any).kind },
      current,
      subjects,
    );
  assert.deepEqual(keep(work(), []), description);
  // The roster keeps its own kind, and a subject described for the first time joins it.
  assert.deepEqual(
    keep(work(), [{ kind: "description", subjectId: "sami" }], "book", roster),
    { kind: "roster", subjectIds: ["nour", "sami"] },
  );
  // One taken out by an earlier change does not rejoin by being described again; one whose
  // first description is not accepted yet does (review of #393).
  const withSami = (acceptedRevisionId: string | null) =>
    keptContent(
      work(),
      [{ kind: "description", subjectId: "sami" }],
      { subjectId: "book", kind: "roster" },
      roster,
      subjects.map((s) =>
        s.id === "sami"
          ? { ...s, artifacts: [{ kind: "description", acceptedRevisionId }] }
          : s,
      ),
    );
  assert.deepEqual(withSami("rev-sami"), {
    kind: "roster",
    subjectIds: ["nour"],
  });
  assert.deepEqual(withSami(null), {
    kind: "roster",
    subjectIds: ["nour", "sami"],
  });
  // A roster the planner did send is never replaced.
  assert.equal(
    keep(work(), [{ kind: "roster", subjectId: "book" }], "book", roster),
    null,
  );
  // A place is not the cast's, and other work keeps nothing.
  assert.equal(keep(work({ operation: "locations" }), []), null);
  assert.equal(keep(work({ operation: "outline" }), []), null);
  assert.equal(keep(work({ status: "failed" }), []), null);
  // A change asked of one character by itself is never dropped silently.
  assert.equal(
    keep(
      work({
        requestPayload: { items: [{ itemId: "one", targetId: "nour" }] },
      }),
      [],
    ),
    null,
  );
  // Nor when it was merged into a cast made afresh for the whole book (review of #393).
  const merged = work({
    requestPayload: {
      items: [{ itemId: "all", targetIds: ["book", "nour", "sami"] }],
      constraints: { mustDescribe: ["nour"] },
    },
  });
  assert.equal(keep(merged, []), null);
  assert.deepEqual(keep(merged, [], "sami"), description);
  // One item asked a question: its character is not kept, its sibling is.
  const partial = work({
    status: "partial",
    requestPayload: {
      items: [
        { itemId: "a", targetIds: ["book", "nour"] },
        { itemId: "b", targetIds: ["book", "sami"] },
      ],
    },
    resultPayload: {
      items: [
        { itemId: "a", status: "succeeded", proposals: [], limitations: [] },
        {
          itemId: "b",
          status: "needs_input",
          proposals: [],
          limitations: ["Who is Sami?"],
        },
      ],
    },
  });
  assert.deepEqual(keep(partial, []), description);
  assert.equal(keep(partial, [], "sami"), null);
});

test("a cast's new subjects are found with their names (#251)", () => {
  const found = (operation: string, proposals: object[]) => [
    ...newSubjects({ operation, resultPayload: { items: [{ proposals }] } }, [
      { id: "book" },
      { id: "nour" },
    ]),
  ];
  const roster = (...subjectIds: string[]) => ({
    subjectId: "book",
    content: { subjectIds },
  });
  const dog = { subjectId: "dog", content: { name: "Rex" } };
  assert.deepEqual(found("cast", [roster("nour")]), []);
  assert.deepEqual(found("cast", [roster("nour", "dog"), dog]), [
    ["dog", "Rex"],
  ]);
  assert.deepEqual(found("cast", [dog, roster("nour", "dog")]), [
    ["dog", "Rex"],
  ]);
  // Only listed, it may be a place: nothing is indexed for it.
  assert.deepEqual(found("cast", [roster("dog")]), []);
  assert.deepEqual(found("outline", [dog]), []);
});

test("a cast refused for a new name is made afresh next, a correction never (#251)", async () => {
  const send = async (escaped: boolean, over: object = {}) =>
    fillAction(
      "service",
      {
        service: "story-planner",
        callId: "again",
        operation: "cast",
        intent: "revise",
        items: [
          {
            targetId: "book",
            baseline: "rev-description",
            feedback: "Add a dog.",
          },
        ],
        ...over,
      },
      { ...store(), escaped: async () => escaped },
    );
  assert.equal((await send(false)).intent, "revise");
  const whole = await send(true, { constraints: { mustDescribe: ["nour"] } });
  assert.equal(whole.intent, "create");
  // Asked of the whole book, nothing is named by itself, whatever the Manager sent.
  assert.equal(whole.constraints.mustDescribe, undefined);
  assert.equal(whole.items[0].feedback, "Add a dog.");
  // A change asked only of some characters still says so (review of #393).
  const sami = {
    id: "sami",
    kind: "character",
    artifacts: [artifact("sami-description", "description")],
  };
  const ask = (names: string[], listed?: string[]) => {
    if (listed)
      rows.push(
        revision("rev-roster", "book-roster", "book", {
          kind: "roster",
          subjectIds: listed,
        }),
      );
    return fillAction(
      "service",
      {
        service: "story-planner",
        callId: "again",
        operation: "cast",
        intent: "revise",
        items: names.map((targetId) => ({
          targetId,
          baseline: "rev-description",
          feedback: targetId + " in red.",
        })),
      },
      {
        ...store(),
        escaped: async () => true,
        production: {
          ...production,
          subjects: [
            ...production.subjects.map((s) =>
              s.id === "book" && listed
                ? {
                    ...s,
                    artifacts: s.artifacts.map((a) =>
                      a.kind === "roster"
                        ? { ...a, currentRevisionId: "rev-roster" }
                        : a,
                    ),
                  }
                : s,
            ),
            sami,
          ],
        },
      },
    ).finally(() => {
      if (listed) rows.pop();
    });
  };
  const one = await ask(["nour"]);
  assert.equal(one.intent, "create");
  assert.deepEqual(one.constraints.mustDescribe, ["nour"]);
  assert.equal(one.items[0].feedback, "nour in red.");
  assert.deepEqual(
    (await ask(["nour"], ["nour", "sami"])).constraints.mustDescribe,
    ["nour"],
  );
  // Every character on the roster, or the book beside one, is a story change: it may
  // leave one of them as it is. One no longer on the roster does not count.
  const every = await ask(["nour", "sami"]);
  assert.equal(every.items.length, 1);
  assert.equal(every.constraints.mustDescribe, undefined);
  assert.equal(
    every.items[0].feedback,
    "nour: nour in red. sami: sami in red.",
  );
  assert.equal(
    (await ask(["nour"], ["nour"])).constraints.mustDescribe,
    undefined,
  );
  assert.equal(
    (await ask(["book", "nour"])).constraints.mustDescribe,
    undefined,
  );
  reviews.push({
    reviewed: [
      { artifactId: "char-nour-description", revisionId: "rev-description" },
    ],
    findings: [
      {
        id: "finding-nour",
        classification: "confirmed",
        targetId: "char-nour-description",
      },
    ],
  });
  try {
    const fix = await send(true, {
      items: [{ targetId: "nour", feedback: "An owl, not a cat." }],
      registration: { correction: { findingIds: ["finding-nour"] } },
    });
    assert.equal(fix.intent, "revise");
    // Registration wants a finding on every target, so the roster is not one here.
    assert.deepEqual(fix.registration.targets, ["char-nour-description"]);
  } finally {
    reviews.pop();
  }
});

test("#251: a retry of the same request reads the failed call's sources, whatever the Manager lists", async () => {
  // Local run 2026-12-27: a page composition timed out, and its retry was refused seven
  // times because the Manager, never shown the failed call's sources, listed others.
  const compose = (change: any = {}) => ({
    service: "page-composer",
    callId: "compose-2",
    operation: "compose",
    items: [{ targetIds: ["page-1"], input: { pageIds: ["page-1"] } }],
    sources: ["char-nour-description", "book-style"],
    registration: { retryOf: "compose-1" },
    ...change,
  });
  const first = await fillAction(
    "service",
    compose({
      callId: "compose-1",
      sources: ["book-layout"],
      registration: undefined,
    }),
    store(),
  );
  const failed = {
    callId: "compose-1",
    service: "page-composer",
    operation: "compose",
    status: "failed",
    targetIds: first.registration.targets,
    sources: first.sources,
    requestPayload: first,
    resultPayload: { status: "failed" },
  };
  const sourcesOf = async (change: any = {}, row: any = {}) =>
    (
      await fillAction(
        "service",
        compose(change),
        store([{ ...failed, ...row }]),
      )
    ).sources;
  assert.deepEqual(await sourcesOf(), failed.sources);
  assert.deepEqual(await sourcesOf({ sources: undefined }), failed.sources);
  // Left as sent: other work, a failure without a result, one that did not fail, a
  // correction, and a source that has a newer version.
  const sent = await sourcesOf({ registration: undefined });
  assert.notDeepEqual(sent, failed.sources);
  const changed = [{ ...compose().items[0], feedback: "Use one panel." }];
  assert.deepEqual(await sourcesOf({ items: changed }), sent);
  assert.deepEqual(await sourcesOf({}, { resultPayload: undefined }), sent);
  assert.deepEqual(await sourcesOf({}, { status: "succeeded" }), sent);
  assert.deepEqual(
    await sourcesOf({
      registration: {
        retryOf: "compose-1",
        correction: { family: "llm", findingIds: [] },
      },
    }),
    sent,
  );
  const older = [tuple("rev-layout"), tuple("rev-style-0")];
  assert.deepEqual(await sourcesOf({}, { sources: older }), sent);
});

test("#271: characters checkpoint with images auto-adds missing active character pictures (including unaccepted redraws)", async () => {
  const withAsset = (row: any, assetId: string) => ({
    ...row,
    assets: [{ assetId, sha256: "0".repeat(64) }],
  });
  const added = [
    revision("rev-roster-chars", "book-roster", "book", {
      kind: "roster",
      subjectIds: ["leo", "mira", "unaccepted"],
    }),
    withAsset(
      revision("rev-leo-ref", "leo-reference", "leo", {
        kind: "reference",
        role: "character",
      }),
      "asset-leo",
    ),
    withAsset(
      revision("rev-mira-ref-old", "mira-reference", "mira", {
        kind: "reference",
        role: "character",
      }),
      "asset-mira-old",
    ),
    withAsset(
      revision("rev-mira-ref", "mira-reference", "mira", {
        kind: "reference",
        role: "character",
      }),
      "asset-mira-new",
    ),
    withAsset(
      revision("rev-unaccepted-ref", "unaccepted-reference", "unaccepted", {
        kind: "reference",
        role: "character",
      }),
      "asset-unacc",
    ),
    withAsset(
      revision("rev-old-ref", "old-reference", "old", {
        kind: "reference",
        role: "character",
      }),
      "asset-old",
    ),
  ];
  rows.push(...added);
  const ref = (id: string, rev: string, acceptedRev: string | null = rev) => ({
    ...artifact(id, "reference", rev),
    ...(acceptedRev ? { acceptedRevisionId: acceptedRev } : {}),
  });
  const customStore = Object.assign(store(), {
    production: {
      ...production,
      subjects: [
        {
          id: "book",
          kind: "book",
          artifacts: [artifact("book-roster", "roster", "rev-roster-chars")],
        },
        {
          id: "leo",
          kind: "character",
          label: "Leo",
          artifacts: [ref("leo-reference", "rev-leo-ref")],
        },
        {
          id: "mira",
          kind: "character",
          label: "Mira",
          artifacts: [
            ref("mira-reference", "rev-mira-ref", "rev-mira-ref-old"),
          ],
        },
        {
          id: "unaccepted",
          kind: "character",
          label: "PendingChar",
          artifacts: [ref("unaccepted-reference", "rev-unaccepted-ref", null)],
        },
        {
          id: "old",
          kind: "character",
          label: "Old",
          artifacts: [ref("old-reference", "rev-old-ref")],
        },
      ],
    },
  });
  const ask = (parts: any[]) =>
    fillAction(
      "request_human",
      {
        question: "Do these character references look right?",
        turn: {
          version: 1,
          parts: [
            ...parts,
            {
              type: "question",
              id: "characters",
              kind: "single",
              prompt: "Do these look right?",
              options: [{ id: "continue", label: "Looks good" }],
              freeText: true,
            },
          ],
        },
      },
      customStore,
    );
  try {
    // Missing Mira (with newer current redraw than accepted) + unaccepted character are auto-added; retired "old" is skipped.
    const filled = await ask([
      {
        type: "image",
        target: "leo-reference",
        assetId: "asset-leo",
        alt: "Leo",
      },
    ]);
    const imgs = filled.turn.parts.filter((p: any) => p.type === "image");
    assert.deepEqual(
      imgs.map((p: any) => [
        p.target.artifactId,
        p.target.revisionId,
        p.assetId,
      ]),
      [
        ["leo-reference", "rev-leo-ref", "asset-leo"],
        ["mira-reference", "rev-mira-ref", "asset-mira-new"],
        ["unaccepted-reference", "rev-unaccepted-ref", "asset-unacc"],
      ],
    );
    assert.equal(filled.turn.parts.at(-1).type, "question");
    // Text-only question with id "characters" (no image parts) stays untouched.
    const textOnly = await ask([]);
    assert.equal(textOnly.targets.length, 0);
  } finally {
    for (const row of added) rows.splice(rows.indexOf(row), 1);
  }
});

test("#271: sample_spec includes active character descriptions and skips characters removed from the roster", async () => {
  const added = [
    revision("rev-roster-sample", "book-roster", "book", {
      kind: "roster",
      subjectIds: ["leo", "sam"],
    }),
    revision("rev-leo-desc", "leo-description", "leo", {
      ...description,
      name: "Leo",
    }),
    revision("rev-sam-desc", "sam-description", "sam", {
      ...description,
      name: "Sam",
      establishedFacts: ["Sam is a small brown dog."],
    }),
    revision("rev-retired-desc", "old-description", "old", {
      ...description,
      name: "Old",
    }),
    {
      ...revision("rev-stale-desc", "stale-description", "stale", {
        ...description,
        name: "Stale",
      }),
      sources: [{ artifactId: "book-concept", revisionId: "rev-concept-0" }],
    },
    revision("rev-concept-1", "book-concept", "book", { kind: "concept" }),
  ];
  rows.push(...added);
  const customStore = Object.assign(store(), {
    production: {
      ...production,
      subjects: [
        {
          id: "book",
          kind: "book",
          artifacts: [
            {
              ...artifact("book-concept", "concept", "rev-concept-1"),
              acceptedRevisionId: "rev-concept-1",
            },
            artifact("book-style", "style", "rev-style"),
            artifact("book-roster", "roster", "rev-roster-sample"),
          ],
        },
        {
          id: "leo",
          kind: "character",
          label: "Leo",
          artifacts: [
            artifact("leo-description", "description", "rev-leo-desc"),
          ],
        },
        {
          id: "sam",
          kind: "character",
          label: "Sam",
          artifacts: [
            artifact("sam-description", "description", "rev-sam-desc"),
          ],
        },
        {
          id: "old",
          kind: "character",
          label: "Old",
          artifacts: [
            artifact("old-description", "description", "rev-retired-desc"),
          ],
        },
        {
          id: "stale",
          kind: "character",
          label: "Stale",
          artifacts: [
            artifact("stale-description", "description", "rev-stale-desc"),
          ],
        },
        {
          id: "sample-1",
          kind: "style-sample",
          artifacts: [artifact("sample-1-spec", "image-spec", "rev-spec")],
        },
      ],
    },
  });
  try {
    (added[0].content as any).subjectIds.push("stale");
    const filled = await fillAction(
      "service",
      {
        service: "art-director",
        callId: "sample-spec-1",
        operation: "sample_spec",
        items: [{ targetId: "sample-1" }],
        sources: [],
      },
      customStore,
    );
    const sourceIds = filled.sources.map((s: any) => s.artifactId);
    assert.ok(sourceIds.includes("book-style"));
    assert.ok(sourceIds.includes("leo-description"));
    assert.ok(sourceIds.includes("sam-description"));
    assert.ok(!sourceIds.includes("old-description"));
    assert.ok(!sourceIds.includes("stale-description"));
    assert.ok(!sourceIds.includes("book-roster"));
  } finally {
    for (const row of added) rows.splice(rows.indexOf(row), 1);
  }
});
