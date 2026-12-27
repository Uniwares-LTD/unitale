/* eslint-disable @typescript-eslint/no-explicit-any -- The context is untyped JSON, as the Manager reads it. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  boundContents,
  contextLimits,
  documentBytes,
  excerptOf,
  managerContext,
  answeredBytesMax,
  answeredLimit,
  answeredTotalLimit,
  pinnedChangeLimit,
  pinnedChangeTextMax,
  recordAnswers,
} from "../../src/lib/server/booklets/exchange-v2";
import { fitCheckpoint } from "../../src/lib/server/booklets/guard-v2";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";

// #64 P1b. The long fixture is the largest context staging's Manager read (journey
// r3-fix1-1, 2026-12-17: 37,160 bytes, four story pages specified, 14 saved artifacts),
// in the shape the app sent then. Its contents are cut to excerpts as the app cuts them now,
// and its stand-in `latest` (the Manager's own reasoning row, no longer chosen) is dropped.
const long = (): any => {
  const context = JSON.parse(
    readFileSync(
      new URL("./fixtures/long-context-r3-fix1-1.json", import.meta.url),
      "utf8",
    ),
  );
  context.contents = Object.fromEntries(
    Object.entries(context.contents).map(([id, content]: [string, any]) => {
      const text = JSON.stringify(content);
      return [
        id,
        {
          kind: content.kind,
          revisionId: "rev-" + id,
          bytes: Buffer.byteLength(text),
          excerpt: excerptOf(text, contextLimits.excerpt),
        },
      ];
    }),
  );
  context.latest = null;
  return context;
};
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** Every key at any depth, skipping a work result's own payload. */
function keys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keys(v, out);
  else if (value && typeof value === "object")
    for (const [key, v] of Object.entries(value)) {
      out.push(key);
      if (key !== "result") keys(v, out);
    }
  return out;
}

test("the long fixture's view fits the 24 KiB cap with every fact the Manager chooses with", () => {
  const context = long();
  const view = managerView(context);
  // Measured 2026-12-17: 37,160 bytes as sent, 19,711 as the view (before latest).
  assert.ok(size(view) <= contextLimits.total, String(size(view)));
  assert.ok(size(view) < size(context) * 0.8);
  // No hash, binding, fence or document handle reaches the Manager.
  const hidden = keys(view).filter(
    (key) =>
      /(Hash|Binding|Document)$/.test(key) ||
      ["contentHash", "sha256", "fence", "requestKeys"].includes(key),
  );
  assert.deepEqual(hidden, []);
  assert.ok(view.work.every((row: any) => !("document" in row)));
  for (const flag of Object.keys(view))
    assert.ok(!flag.endsWith("Complete"), flag);
  // Every fact the guard keeps for the Manager's choices is still there.
  for (const fact of [
    "usage",
    "state",
    "index",
    "work",
    "assessments",
    "production",
  ])
    assert.ok(fact in view, fact);
  assert.deepEqual(view.usage, context.usage);
});

test("each current revision appears once, in sources, in index order", () => {
  const context = long();
  const view = managerView(context);
  const expected = context.index.flatMap((subject: any) =>
    subject.artifacts
      .filter((a: any) => typeof a.currentRevisionId === "string")
      .map((a: any) => ({ artifactId: a.id, revisionId: a.currentRevisionId })),
  );
  assert.deepEqual(view.sources, expected);
  const text = JSON.stringify({ ...view, sources: [], latest: null });
  for (const { revisionId } of view.sources)
    assert.ok(!text.includes(revisionId), revisionId);
  // The index says what is saved and accepted, without the IDs.
  const concept = view.index[0].artifacts.find(
    (a: any) => a.id === "book-concept",
  );
  assert.deepEqual(concept, {
    id: "book-concept",
    kind: "concept",
    saved: true,
    accepted: "current",
  });
  const manifest = view.index[0].artifacts.find(
    (a: any) => a.id === "book-manifest",
  );
  assert.deepEqual([manifest.saved, manifest.accepted], [false, null]);
  // A reviewed revision is named once, by its review.
  const reviewed = view.assessments[0];
  assert.deepEqual(Object.keys(reviewed).sort(), [
    "assessmentId",
    "complete",
    "disposition",
    "findings",
    "limitations",
    "mode",
    "reviewed",
    "targetIds",
  ]);
});

test("what the bounded facts left out is listed, not flagged", () => {
  const view = managerView({
    ...long(),
    indexOmitted: ["page-9"],
    contentsOmitted: ["book-manuscript"],
    workOmitted: 3,
    assessmentsOmitted: 1,
    correctionsOmitted: 0,
  });
  assert.deepEqual(view.indexOmitted, ["page-9"]);
  assert.deepEqual(view.contentsOmitted, ["book-manuscript"]);
  assert.deepEqual(
    [view.workOmitted, view.assessmentsOmitted, view.correctionsOmitted],
    [3, 1, 0],
  );
  const empty = managerView({});
  assert.deepEqual(
    [empty.indexOmitted, empty.contentsOmitted, empty.workOmitted],
    [[], [], 0],
  );
});

test("the book's language is named in words, after the facts (#251)", () => {
  const named = (tag?: string) => {
    const context = long();
    context.production = {
      ...context.production,
      brief: { ...context.production?.brief, language: { tag } },
    };
    return managerContext(context);
  };
  const english = named("en");
  assert.equal(
    JSON.parse(english).bookletLanguage,
    "English. Write every question, label and reason for the creator in English, even when an earlier question shown here is in another language.",
  );
  // In a context under the cap, only what to do next follows it.
  const keys = Object.keys(JSON.parse(english));
  assert.deepEqual(
    keys
      .slice(keys.indexOf("bookletLanguage") + 1)
      .filter((key) => !/Next$/.test(key)),
    [],
  );
  assert.match(
    JSON.parse(named("ar")).bookletLanguage,
    /^Arabic\. .* in Arabic, even when /,
  );
  assert.match(JSON.parse(named("not a tag")).bookletLanguage, /^not a tag\./);
  assert.ok(!("bookletLanguage" in JSON.parse(named())));
});

test("a stand-in latest stays marked, and its result is sent without hashes", () => {
  const latest = {
    callId: "cast-1",
    service: "story-planner",
    operation: "cast",
    status: "succeeded",
    result: { items: [{ itemId: "i", contentHash: "kept" }] },
    standIn: true,
  };
  const view = managerView({ ...long(), latest });
  assert.deepEqual(view.latest, {
    ...latest,
    result: { items: [{ itemId: "i" }] },
  });
  // A correction's registration names the work's correction root.
  const work = managerView({
    ...long(),
    work: [{ callId: "w", correctionRootId: "root-1", requestHash: "h" }],
  }).work;
  assert.deepEqual(work, [{ callId: "w", correctionRootId: "root-1" }]);
});

// Package review K3: the checkpoint keeps the creator's last answers as data, and the view
// carries them; K2: a change the app started with a question is carried the same way.
test("the checkpoint keeps the last six answers, cut to length, and the Manager reads them", () => {
  const ask = (n: number, part: any) => ({ requestId: "q" + n, part });
  let answered: any = undefined;
  // Two questions answered in sequence: both are kept, in order.
  answered = recordAnswers(
    answered,
    ask(1, { type: "question", id: "a", prompt: "Carry on?" }),
    { version: 1, kind: "answer", choices: ["finish"], text: "" },
  );
  answered = recordAnswers(
    answered,
    ask(2, { type: "question", id: "b", prompt: "x".repeat(300) }),
    { version: 1, kind: "answer", choices: [], text: "y".repeat(500) },
  );
  assert.deepEqual(
    answered.map((r: any) => [r.requestId, r.prompt.length, r.text.length]),
    [
      ["q1", 9, 0],
      ["q2", 160, 200],
    ],
  );
  assert.deepEqual(answered[0].choices, ["finish"]);
  // The same answer read again is not recorded twice.
  assert.equal(
    recordAnswers(answered, ask(2, { prompt: "x" }), {
      version: 1,
      kind: "answer",
      choices: [],
      text: "z",
    }).length,
    2,
  );
  // An approval and several answers at once.
  answered = recordAnswers(
    answered,
    ask(3, { type: "approval", subject: "the story" }),
    { version: 1, kind: "approve", target: {} },
  );
  answered = recordAnswers(
    answered,
    {
      requestId: "q4",
      part: { type: "question", prompt: "one" },
      questions: [
        { type: "question", prompt: "one" },
        { type: "question", prompt: "two" },
      ],
    },
    {
      version: 1,
      kind: "answers",
      items: [
        {
          partId: "a",
          reply: { version: 1, kind: "answer", choices: ["p"], text: "" },
        },
        {
          partId: "b",
          reply: { version: 1, kind: "answer", choices: [], text: "free" },
        },
      ],
    },
  );
  assert.deepEqual(
    answered.slice(-3).map((r: any) => [r.prompt, r.choices, r.text]),
    [
      ["the story", ["approve"], ""],
      ["one", ["p"], ""],
      ["two", [], "free"],
    ],
  );
  // Capped at six: the oldest go first.
  for (let n = 5; n < 12; n++)
    answered = recordAnswers(answered, ask(n, { prompt: "p" + n }), {
      version: 1,
      kind: "answer",
      choices: [],
      text: "t",
    });
  assert.equal(answered.length, 6);
  assert.equal(answered.at(-1).requestId, "q11");
  // The Manager's view carries the list and a started change, and no change otherwise.
  const context = {
    checkpoint: {
      answered,
      humanInteraction: {
        requestId: "q11",
        change: { category: "story", subjects: [] },
      },
    },
  };
  const seen = managerView(context).checkpoint;
  assert.deepEqual(seen.answered, answered);
  assert.deepEqual(seen.humanInteraction.change, {
    category: "story",
    subjects: [],
  });
  assert.equal(
    "change" in
      managerView({ checkpoint: { humanInteraction: { requestId: "q" } } })
        .checkpoint.humanInteraction,
    false,
  );
});

test("a picture queue is the app's own: the Manager reads only what is left undrawn (K11)", () => {
  const view = managerView({
    checkpoint: {
      journal: [],
      pictures: {
        runId: "run-1",
        current: ["page-2"],
        drawn: true,
        shared: { service: "image-executor" },
        queue: [{ callId: "draw.2", items: [{ targetId: "page-3" }] }],
      },
      undrawn: ["page-4"],
    },
  });
  assert.equal(view.checkpoint.pictures, undefined);
  assert.deepEqual(view.checkpoint.undrawn, ["page-4"]);
});

test("while work made from older work remains, the view names the revision to send now", () => {
  // Staging 2026-12-21 (run 23194c5f): the Manager paused, taking the style's stage lock
  // to stop its revision.
  const context = long();
  assert.equal(managerView(context).reviseNext, undefined);
  const artifacts = context.index.flatMap((subject: any) => subject.artifacts);
  artifacts[0].madeFromOlder = ["book-outline"];
  artifacts[1].madeFromOlder = [artifacts[0].id];
  const next = managerView(context).reviseNext;
  assert.match(
    next,
    new RegExp(`^Revise ${artifacts[0].id} first \\(intent revise\\)`),
  );
  assert.match(next, /Nothing else is built or reviewed until then/);
  assert.doesNotMatch(next, /locked stage/);
  assert.match(
    next,
    new RegExp(
      `Still to revise after it, one per decision: ${artifacts[1].id}\\.`,
    ),
  );
});

test("the app's reviseNext, built over the whole book, wins over the bounded index's", () => {
  // Review 2026-12-21: an earlier flagged artifact can be left out of the bounded index.
  const context = long();
  context.index[0].artifacts[0].madeFromOlder = ["book-outline"];
  context.reviseNext = "Revise left-out-artifact first (intent revise): …";
  assert.equal(managerView(context).reviseNext, context.reviseNext);
});

// #251, staging Book B (Dify run 66058540): over the cap, every excerpt was cut to 256
// bytes, the character descriptions (453 B) and image-specs (2,909-3,117 B) of the
// references about to be drawn too, and the Manager paused. A context in that shape.
const bookB = (): any => {
  const text = (kind: string, bytes: number) => {
    const base = { kind, text: "" };
    const room = bytes - Buffer.byteLength(JSON.stringify(base));
    return { ...base, text: "x".repeat(room) };
  };
  const entry = (content: any) => {
    const json = JSON.stringify(content);
    return {
      kind: content.kind,
      revisionId: "rev",
      bytes: Buffer.byteLength(json),
      excerpt: excerptOf(json, contextLimits.excerpt),
    };
  };
  const index: any[] = [];
  const contents: any = {};
  const add = (
    subject: any,
    artifacts: [string, string, number, boolean][],
  ) => {
    index.push({
      ...subject,
      pageRole: subject.pageRole ?? null,
      artifacts: artifacts.map(([id, kind, bytes, saved]) => {
        if (saved) contents[id] = entry(text(kind, bytes));
        return saved
          ? {
              id,
              kind,
              currentRevisionId: "r-" + id,
              acceptedRevisionId: "r-" + id,
            }
          : { id, kind };
      }),
    });
  };
  add({ id: "book", kind: "book", label: "Book" }, [
    ["book-concept", "concept", 1800, true],
    ["book-outline", "outline", 2600, true],
    ["book-roster", "roster", 900, true],
    ["book-manuscript", "manuscript", 6000, true],
    ["book-style", "style", 1200, true],
    ["book-layout", "book-layout", 2400, true],
    ["book-manifest", "book-manifest", 0, false],
  ]);
  for (const [n, spec] of [
    ["a", 2909],
    ["b", 3010],
    ["c", 3117],
  ] as const)
    add({ id: "char-" + n, kind: "character", label: n }, [
      ["char-" + n + "-description", "description", 453, true],
      ["char-" + n + "-image-spec", "image-spec", spec, true],
      ["char-" + n + "-reference", "reference", 0, false],
    ]);
  for (let page = 1; page <= 10; page++)
    add(
      {
        id: "page-" + page,
        kind: "page",
        label: "Page " + page,
        pageRole: "story",
      },
      [
        ["page-" + page + "-spec", "page-spec", 1500, true],
        ["page-" + page + "-image", "page-image", 0, false],
      ],
    );
  return {
    productionId: "book-b",
    version: 40,
    state: "in-progress",
    checkpointVersion: 20,
    checkpoint: { lastAction: "record_acceptance", pending: null, journal: [] },
    index,
    contents,
    contentsOmitted: [],
    work: Array.from({ length: 12 }, (_, i) => ({
      callId: "call-" + i,
      service: "writer",
      status: "succeeded",
      note: "y".repeat(300),
    })),
    latest: null,
  };
};

test("over the cap, the pictures about to be drawn keep their excerpts and the cut ones are named (#251)", () => {
  const input = bookB();
  assert.ok(
    size(managerView(input)) > contextLimits.total,
    "Book B is over the cap",
  );
  const text = managerContext(input);
  const context = JSON.parse(text);
  assert.ok(Buffer.byteLength(text) <= contextLimits.total);
  assert.deepEqual(context.contextTrimmed, ["excerpts-cut"]);
  for (const n of ["a", "b", "c"])
    for (const id of [
      "char-" + n + "-description",
      "char-" + n + "-image-spec",
    ]) {
      const kept = context.contents[id];
      assert.equal(
        kept.excerpt,
        input.contents[id].excerpt,
        id + " keeps its excerpt",
      );
      assert.equal(
        Buffer.byteLength(kept.excerpt),
        Math.min(kept.bytes, contextLimits.excerpt),
        id,
      );
    }
  // What was cut is named, settled work first, and nothing kept is listed.
  assert.ok(context.excerptsCut.length > 0);
  assert.equal(context.excerptsCut[0], "book-concept");
  for (const id of Object.keys(context.contents))
    assert.equal(
      context.excerptsCut.includes(id),
      context.contents[id].excerpt !== input.contents[id].excerpt,
      id,
    );
  // Settled work first, oldest first; then the needed, later subjects first.
  const order = [
    ...input.index[0].artifacts.map((a: any) => a.id),
    ...[...input.index.slice(1)]
      .reverse()
      .flatMap((subject: any) =>
        [...subject.artifacts].reverse().map((a: any) => a.id),
      ),
  ];
  const at = context.excerptsCut.map((id: string) => order.indexOf(id));
  assert.deepEqual(
    at,
    [...at].sort((x, y) => x - y),
    "cut in order",
  );
  assert.ok(context.excerptsCut.includes("page-10-spec"));
  // The hint is one fixed sentence; the IDs are listed once.
  assert.doesNotMatch(context.contextHint, /book-concept|page-/);
});

test("a 6-character book over every limit still gives the Manager each picture's asset ID (#251)", () => {
  // Staging, 2026-12-27: a book with four characters lost every excerpt, and the Manager
  // paused because it had no asset ID to show the redrawn character with.
  const byId = new Map<string, unknown>();
  const assetIds: Record<string, string> = {};
  const index: any[] = [];
  const add = (id: string, kind: string, kinds: [string, number][]) => {
    const artifacts = kinds.map(([name, bytes]) => {
      const artifact = id + "-" + name;
      const revision = "r-" + artifact;
      const picture = name === "reference" || name === "page-image";
      if (picture)
        assetIds[artifact] = String(Object.keys(assetIds).length)
          .padStart(2, "0")
          .repeat(32);
      byId.set(
        revision,
        picture
          ? {
              kind: name,
              asset: { assetId: assetIds[artifact], sha256: "f".repeat(64) },
            }
          : { kind: name, text: "x".repeat(bytes) },
      );
      return {
        id: artifact,
        kind: name,
        currentRevisionId: revision,
        acceptedRevisionId: revision,
      };
    });
    index.push({ id, kind, label: id, pageRole: null, artifacts });
  };
  add("book", "book", [
    ["concept", 1800],
    ["outline", 2600],
    ["roster", 900],
    ["manuscript", 6000],
    ["style", 1200],
    ["book-layout", 2400],
  ]);
  for (let n = 1; n <= 6; n++)
    add("char-" + n, "character", [
      ["description", 1100],
      ["image-spec", 3000],
      ["reference", 0],
    ]);
  for (let n = 1; n <= 16; n++)
    add("page-" + n, "page", [
      ["page-spec", 1500],
      ["page-image", 0],
    ]);
  const artifacts = index.flatMap((subject) => subject.artifacts);
  const read = (workBytes: number) => {
    const { contents, omitted } = boundContents(artifacts, byId);
    const text = managerContext({
      productionId: "six",
      version: 1,
      state: "in-progress",
      checkpointVersion: 1,
      checkpoint: { journal: [] },
      index,
      contents,
      contentsOmitted: omitted,
      work: [{ callId: "work", note: "w".repeat(workBytes) }],
      latest: null,
    });
    return JSON.parse(text);
  };
  const shown = (context: any) =>
    Object.fromEntries(
      Object.entries(context.contents)
        .filter(([, entry]: any) => "assetId" in entry)
        .map(([id, entry]: any) => [id, entry.assetId]),
    );
  assert.equal(Object.keys(assetIds).length, 22);

  // Every excerpt dropped, and the context fits.
  const dropped = read(5_000);
  assert.ok(dropped.contextTrimmed.includes("excerpts-dropped"));
  assert.ok(size(dropped) <= contextLimits.total, String(size(dropped)));
  assert.deepEqual(shown(dropped), assetIds);
  for (const entry of Object.values(dropped.contents) as any[])
    assert.ok(!("excerpt" in entry));
  // A picture has nothing to cut, so it is never listed as cut.
  for (const id of dropped.excerptsCut ?? []) assert.ok(!(id in assetIds), id);

  // The facts alone pass the cap: that is said, and the asset IDs stay.
  const over = read(contextLimits.total);
  assert.equal(over.contextOverCap, true);
  assert.deepEqual(shown(over), assetIds);

  // The limit on all contents leaves out texts, never a picture.
  const limit = documentBytes.contents;
  documentBytes.contents = 8 * 1024;
  try {
    const bounded = read(0);
    assert.ok(bounded.contentsOmitted.includes("page-16-page-spec"));
    assert.deepEqual(shown(bounded), assetIds);
  } finally {
    documentBytes.contents = limit;
  }
});

test("a subject named in undrawn keeps its excerpts though its picture is accepted (#251)", () => {
  const input = bookB();
  for (const subject of input.index.filter((s: any) => s.kind === "character"))
    for (const artifact of subject.artifacts)
      if (artifact.kind === "reference")
        Object.assign(artifact, {
          currentRevisionId: "r-" + artifact.id,
          acceptedRevisionId: "r-" + artifact.id,
        });
  input.checkpoint.undrawn = ["char-a-reference"];
  // Pages settled too, so only the undrawn character is needed.
  for (const subject of input.index.filter((s: any) => s.kind === "page"))
    subject.artifacts[1] = {
      ...subject.artifacts[1],
      currentRevisionId: "r",
      acceptedRevisionId: "r",
    };
  input.work.push(...input.work);
  const context = JSON.parse(managerContext(input));
  for (const id of ["char-a-description", "char-a-image-spec"])
    assert.equal(context.contents[id].excerpt, input.contents[id].excerpt, id);
  assert.ok(context.excerptsCut.includes("char-b-image-spec"));
});

test("a context that cutting every excerpt fits is never dropped, however many are cut (#251)", () => {
  // 40 settled 300-byte excerpts: each cut saves about 44 bytes, close to what listing it costs.
  const build = (bytes: number, pad: number): any => {
    const index: any[] = [];
    const contents: any = {};
    for (let n = 0; n < 40; n++) {
      const id = "place-" + n + "-description";
      index.push({
        id: "place-" + n,
        kind: "location",
        label: "Place " + n,
        pageRole: null,
        artifacts: [
          {
            id,
            kind: "description",
            currentRevisionId: "r",
            acceptedRevisionId: "r",
          },
        ],
      });
      const json = JSON.stringify({
        kind: "description",
        text: "z".repeat(bytes),
      });
      contents[id] = {
        kind: "description",
        revisionId: "r",
        bytes: Buffer.byteLength(json),
        excerpt: excerptOf(json, contextLimits.excerpt),
      };
    }
    return {
      productionId: "many",
      version: 1,
      state: "in-progress",
      checkpointVersion: 1,
      checkpoint: { journal: [] },
      index,
      contents,
      contentsOmitted: [],
      work: [{ callId: "pad", note: "p".repeat(pad) }],
      latest: null,
    };
  };
  // The padding that leaves every excerpt cut 40 bytes under the cap.
  const base = size(managerView(build(225, 0)));
  const input = build(270, contextLimits.total - base - 40);
  assert.ok(size(managerView(input)) > contextLimits.total);
  const text = managerContext(input);
  const context = JSON.parse(text);
  assert.ok(Buffer.byteLength(text) <= contextLimits.total);
  assert.deepEqual(context.contextTrimmed, ["excerpts-cut"]);
  for (const entry of Object.values(context.contents) as any[])
    assert.ok(typeof entry.excerpt === "string" && entry.excerpt.length > 0);
});

test("the first excerpt in order is cut though it saves less than the hint costs (#251)", () => {
  const input = bookB();
  // The oldest settled excerpt: 450 bytes, so its cut saves less than the hint's text.
  const json = JSON.stringify({ kind: "concept", text: "c".repeat(420) });
  input.contents["book-concept"] = {
    kind: "concept",
    revisionId: "rev",
    bytes: Buffer.byteLength(json),
    excerpt: excerptOf(json, contextLimits.excerpt),
  };
  const context = JSON.parse(managerContext(input));
  assert.deepEqual(context.contextTrimmed, ["excerpts-cut"]);
  assert.equal(context.excerptsCut[0], "book-concept");
});

test("a context under the cap carries no cut list or hint (#251)", () => {
  const input = bookB();
  input.work = [];
  input.contents = Object.fromEntries(
    Object.entries(input.contents).filter(([id]) => id.startsWith("char-")),
  );
  const context = JSON.parse(managerContext(input));
  assert.equal(context.contextTrimmed, undefined);
  assert.equal(context.excerptsCut, undefined);
  assert.equal(context.contextHint, undefined);
});

test("what is saved but not accepted is listed by artifact, with why (#251)", () => {
  // Staging Book A: moon-description was saved, never accepted, and the Manager read the
  // null acceptanceReview as the manifest's and paused instead of reviewing it.
  const context = long();
  for (const subject of context.index)
    for (const artifact of subject.artifacts)
      artifact.acceptedRevisionId = artifact.currentRevisionId ?? null;
  assert.equal(managerView(context).unaccepted, undefined);
  const saved = context.index
    .flatMap((subject: any) => subject.artifacts)
    .filter((artifact: any) => typeof artifact.currentRevisionId === "string");
  saved[0].acceptedRevisionId = null;
  saved[1].acceptedRevisionId = "an-older-revision";
  assert.deepEqual(managerView(context).unaccepted, [
    { artifactId: saved[0].id, kind: saved[0].kind, reason: "never-accepted" },
    { artifactId: saved[1].id, kind: saved[1].kind, reason: "newer-revision" },
  ]);
  assert.equal(managerView(context).unacceptedOmitted, 0);
  // The app's list, built over the whole book, wins over the bounded index's.
  context.unaccepted = [
    {
      artifactId: "moon-description",
      kind: "description",
      reason: "never-accepted",
    },
  ];
  context.unacceptedOmitted = 2;
  const view = managerView(context);
  assert.deepEqual(view.unaccepted, context.unaccepted);
  assert.equal(view.unacceptedOmitted, 2);
});

test("a finished book with one part not accepted says which part to review next (#251)", () => {
  const context: any = {
    index: [
      {
        id: "book",
        kind: "book",
        artifacts: [
          {
            id: "book-manifest",
            kind: "book-manifest",
            currentRevisionId: "rev-manifest",
            acceptedRevisionId: "rev-manifest",
          },
        ],
      },
    ],
    unaccepted: [
      {
        artifactId: "moon-description",
        kind: "description",
        reason: "never-accepted",
      },
    ],
    acceptanceReview: null,
    manifestReview: {
      manifestRevisionId: "rev-manifest",
      required: { pages: 5, originals: 5, comparisons: 0 },
      covered: { pages: 5, originals: 5, comparisons: 0 },
    },
  };
  assert.match(
    managerView(context).acceptNext,
    /^Review moon-description next.*operation text/,
  );
  // Not while the pages still need reviewing, a pass waits to be accepted, older work
  // must be revised first, or nothing is left.
  for (const change of [
    { manifestReview: { ...context.manifestReview, covered: { pages: 4 } } },
    { acceptanceReview: { revisionId: "rev-moon" } },
    { reviseNext: "Revise book-outline first" },
    { unaccepted: [] },
  ])
    assert.equal(managerView({ ...context, ...change }).acceptNext, undefined);
});

test("a fully accepted and reviewed book tells the Manager to call complete (#251)", () => {
  const context: any = {
    index: [
      {
        id: "book",
        kind: "book",
        artifacts: [
          {
            id: "book-manifest",
            kind: "book-manifest",
            currentRevisionId: "rev-manifest",
            acceptedRevisionId: "rev-manifest",
          },
        ],
      },
    ],
    unaccepted: [],
    unacceptedOmitted: 0,
    acceptanceReview: null,
    manifestReview: {
      manifestRevisionId: "rev-manifest",
      required: { pages: 5, originals: 5, comparisons: 0 },
      covered: { pages: 5, originals: 5, comparisons: 0 },
    },
  };
  assert.match(
    managerView(context).completeNext,
    /^Every part and the page list are accepted and fully reviewed: call complete now\./,
  );
  // Stays omitted while anything remains unaccepted, omitted, unreviewed, pending
  // acceptance, or made from older work.
  for (const change of [
    { unacceptedOmitted: 1 },
    {
      unaccepted: [
        {
          artifactId: "moon-description",
          kind: "description",
          reason: "never-accepted",
        },
      ],
    },
    { manifestReview: { ...context.manifestReview, covered: { pages: 4 } } },
    { acceptanceReview: { revisionId: "rev-moon" } },
    { reviseNext: "Revise book-outline first" },
    { currentManifestRevisionId: "rev-manifest" },
    { hasOpenChange: true },
    {
      currentManifestRevisionId: "rev-older-manifest",
      hasOpenChange: true,
    },
  ])
    assert.equal(
      managerView({ ...context, ...change }).completeNext,
      undefined,
    );
  // Once no open change remains and a newer manifest is accepted, the hint returns.
  assert.match(
    managerView({
      ...context,
      currentManifestRevisionId: "rev-older-manifest",
    }).completeNext,
    /^Every part and the page list are accepted and fully reviewed: call complete now\./,
  );
  // The internal open-change flag never leaks into the Manager's view.
  assert.equal(
    "hasOpenChange" in managerView({ ...context, hasOpenChange: true }),
    false,
  );
  assert.equal(
    "currentManifestRevisionId" in
      managerView({ ...context, currentManifestRevisionId: "rev-manifest" }),
    false,
  );
});

test("a pinned change never outlives an answer given after it (#251)", () => {
  const answer = (
    list: any[],
    requestId: string,
    text: string,
    change = false,
  ) =>
    recordAnswers(
      list,
      {
        requestId,
        part: { type: "question", prompt: requestId + "?" },
        ...(change ? { change: { category: "story", subjects: [] } } : {}),
      },
      { version: 1, kind: "answer", choices: [], text },
    );
  const ids = (list: any[]) => list.map((r) => r.requestId);
  let answered: any[] = answer([], "early", "For my daughter.");
  answered = answer(answered, "beach", "Move it to the beach.", true);
  answered = answer(answered, "forest", "No, a forest after all.");
  for (let i = 0; i < 8; i++) answered = answer(answered, "plain-" + i, "Yes.");
  // The older change and the newer answer that replaced it are both there, in order.
  assert.deepEqual(ids(answered).slice(0, 3), ["beach", "forest", "plain-0"]);
  // At the total, the change goes before the answer that replaced it.
  for (let i = 8; i < 17; i++)
    answered = answer(answered, "plain-" + i, "Yes.");
  assert.equal(answered.length, answeredTotalLimit);
  assert.equal(ids(answered)[0], "forest");
  // With no change left, only the last plain answers stay.
  answered = answer(answered, "last", "Yes.");
  assert.equal(answered.length, 6);
});

test("kept answers stay within their size, and the newest six always stay (#251)", () => {
  const prompt = "کدام پایان را برای داستان دوست دارید؟ ".repeat(8);
  const text = "تغییر داستان به جنگل سبز و آرام با دو دوست صمیمی. ".repeat(60);
  const size = (rows: any[]) => Buffer.byteLength(JSON.stringify(rows), "utf8");
  let answered: any[] = [];
  for (let i = 0; i < 24; i++) {
    answered = recordAnswers(
      answered,
      {
        requestId: `q-${i}`,
        part: { type: "question", prompt },
        ...(i < 6 ? { change: { category: "story", subjects: [] } } : {}),
      },
      { version: 1, kind: "answer", choices: [], text },
    );
    assert.ok(size(answered) <= answeredBytesMax);
    assert.equal(answered.at(-1).requestId, `q-${i}`);
    assert.ok(answered.length >= Math.min(i + 1, answeredLimit));
    // Within the count limit of 18, it is the size that drops the oldest.
    if (i === answeredTotalLimit - 1)
      assert.ok(answered.length < answeredTotalLimit);
    // Only the oldest go: what stays is an unbroken run up to the newest.
    assert.deepEqual(
      answered.map((r) => r.requestId),
      Array.from(
        { length: answered.length },
        (_, n) => `q-${i - answered.length + 1 + n}`,
      ),
    );
  }
});

test("pinned change answers stay bounded with long Persian replies and fit in the checkpoint", () => {
  const longPersian =
    "تغییر داستان به جنگل سبز و آرام با دو دوست صمیمی. ".repeat(60);
  let answered: any[] = [];
  for (let i = 0; i < 25; i++) {
    answered = recordAnswers(
      answered,
      {
        requestId: `chg-${i}`,
        part: { type: "question", prompt: `Change ${i}?` },
        change: { category: "story", subjects: [] },
      },
      { version: 1, kind: "answer", choices: [], text: longPersian },
    );
  }
  assert.equal(answered.length, pinnedChangeLimit);
  assert.equal(answered[0].requestId, "chg-19");
  assert.equal(answered.at(-1).requestId, "chg-24");
  for (const row of answered) {
    assert.equal(row.change, true);
    assert.ok(Array.from(row.text).length <= pinnedChangeTextMax);
  }
  // Plain answers given after the changes stay beside them, without overflowing 64 KiB.
  for (let i = 0; i < 12; i++) {
    answered = recordAnswers(
      answered,
      {
        requestId: `plain-${i}`,
        part: { type: "question", prompt: `Question ${i}?` },
      },
      { version: 1, kind: "answer", choices: [], text: longPersian },
    );
  }
  assert.equal(answered.filter((r) => r.change === true).length, 6);
  assert.equal(answered.filter((r) => r.change !== true).length, 12);
  assert.equal(answered.length, answeredTotalLimit);
  const fitted = fitCheckpoint(1, 1, { answered });
  assert.ok(Buffer.byteLength(JSON.stringify(fitted), "utf8") < 64 * 1024);
});

test("reviewNext takes precedence over acceptNext and completeNext, but yields to reviseNext and acceptanceReview (#251, Book C)", () => {
  const base: any = {
    index: [
      {
        id: "book",
        kind: "book",
        artifacts: [
          {
            id: "book-manifest",
            kind: "book-manifest",
            currentRevisionId: "rev-manifest",
            acceptedRevisionId: "rev-manifest",
          },
        ],
      },
    ],
    unaccepted: [],
    acceptanceReview: null,
    manifestReview: {
      manifestRevisionId: "rev-manifest",
      required: { pages: 5, originals: 5, comparisons: 0 },
      covered: { pages: 5, originals: 5, comparisons: 0 },
    },
    reviewNext:
      "Review page-3-spec again before correcting it: its last review did not know the manuscript is locked.",
  };
  const view = managerView(base);
  assert.equal(view.reviewNext, base.reviewNext);
  assert.equal(view.acceptNext, undefined);
  assert.equal(view.completeNext, undefined);
  // Yields to reviseNext and acceptanceReview.
  assert.equal(
    managerView({ ...base, reviseNext: "Revise book-outline first" })
      .reviewNext,
    undefined,
  );
  assert.equal(
    managerView({ ...base, acceptanceReview: { revisionId: "rev-p3" } })
      .reviewNext,
    undefined,
  );
});

test("a text or plan review that a newer pass of the same words answered is left out, and no other", () => {
  const review = (id: string, change: any = {}) => ({
    assessmentId: id,
    mode: "specification",
    disposition: "repair",
    complete: true,
    targetHash: "hash-1",
    coverage: { targetIds: ["page-3-plan"] },
    sources: [],
    findings: [{ id: id + "-finding", classification: "confirmed" }],
    limitations: [],
    ...change,
  });
  const pass = (change: any = {}) =>
    review("pass", { disposition: "pass", findings: [], ...change });
  const left = (...assessments: any[]) => {
    const view = managerView({ assessments, assessmentsOmitted: 4 });
    return [
      view.assessments.map((row: any) => row.assessmentId),
      view.assessmentsOmitted,
    ];
  };
  assert.deepEqual(left(pass(), review("old")), [["pass"], 5]);
  const text = { mode: "text" };
  assert.deepEqual(left(pass(text), review("old", text)), [["pass"], 5]);

  // Newest first: a repair after the pass stands.
  assert.deepEqual(left(review("new"), pass()), [["new", "pass"], 4]);
  // So does one the pass does not speak for.
  for (const change of [
    { complete: false },
    { targetHash: "hash-2" },
    { mode: "whole_book" },
    { coverage: { targetIds: ["page-4-plan"] } },
  ])
    assert.deepEqual(
      left(pass(change), review("old")),
      [["pass", "old"], 4],
      JSON.stringify(change),
    );
  // A picture's two checks share its version: neither answers the other.
  for (const mode of ["image", "whole_book", "correction"])
    assert.deepEqual(
      left(pass({ mode }), review("old", { mode })),
      [["pass", "old"], 4],
      mode,
    );
});
