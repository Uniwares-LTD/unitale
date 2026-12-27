/* eslint-disable @typescript-eslint/no-explicit-any -- Checkpoints and requests are untyped JSON. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { recordAnswers } from "../../src/lib/server/booklets/exchange-v2";
import {
  consumeSuccess,
  guardMain,
  repeatsAnsweredId,
  shownHashOf,
  turnHashOf,
} from "../../src/lib/server/booklets/guard-v2";
import {
  FillRefusal,
  creatorFacts,
  fillAction,
  freeRevisionRefusal,
  reviseNeedsChange,
  type FillStore,
} from "../../src/lib/server/booklets/fills-v2";
import {
  changeEffect,
  changeProblemReasons,
  proposalCategory,
  proposalScope,
  redoneItems,
} from "../../src/lib/server/booklets/change-scope";
import {
  callLimits,
  changeAllowance,
} from "../../src/lib/server/booklets/change-allowance";

// G21 (priced-change-plan.md, checkpoint 1): the Manager proposes a typed change as a
// `change` part; the app checks, prices and records it.

const proposal = (id = "seaside") => ({
  type: "change",
  id,
  targets: ["book-concept"],
  summary: "Set the story by the sea.",
});
const request = (...parts: object[]) => ({
  question: "Change?",
  targets: [],
  responseContract: { mode: "raw-v1" },
  presentation: { version: 1, cards: [] },
  turn: {
    version: 1,
    parts: [{ type: "prose", text: "You asked." }, ...parts],
  },
});
const decision = (...parts: object[]) => ({
  action: "request_human",
  request_json: JSON.stringify(request(...parts)),
  reason: "r",
});
const context = (checkpoint: object = {}) => ({
  checkpoint,
  checkpointVersion: 1,
  fence: 1,
});
const question = {
  type: "question",
  id: "mood",
  kind: "text",
  prompt: "Mood?",
  options: [],
  freeText: true,
};

test("a proposal is asked alone: nothing else asks beside it", () => {
  assert.equal(
    guardMain(context(), decision(proposal())).action,
    "request_human",
  );
  for (const extra of [
    question,
    proposal("again"),
    { type: "approval", target: "book-concept", subject: "the story" },
  ]) {
    const step = guardMain(context(), decision(proposal(), extra));
    assert.equal(step.action, "rejected");
    assert.match(step.reason, /approval or change part/);
  }
});

test("a proposal is the checkpoint's interaction, and a decline is answered under its id", () => {
  const asked = request(proposal());
  const state = consumeSuccess(
    {},
    "request_human",
    { ...asked, turn: { ...asked.turn } },
    { requestId: "r1" },
    {},
  ) as any;
  assert.equal(state.humanInteraction.part.type, "change");
  assert.equal(state.humanInteraction.turnHash, turnHashOf(asked));
  const declined = JSON.stringify({
    version: 1,
    kind: "answer",
    choices: ["decline"],
    text: "",
  });
  const answered = recordAnswers([], state.humanInteraction, declined);
  assert.deepEqual(answered, [
    {
      requestId: "r1",
      prompt: "Set the story by the sea.",
      choices: ["decline"],
      labels: ["decline"],
      text: "",
      id: "seaside",
      turnHash: turnHashOf(asked),
      shownHash: shownHashOf(asked),
    },
  ]);
  // The same proposal, reworded, is not proposed again (rule D keys on the part id).
  const reworded = request({ ...proposal(), summary: "Move it to the coast." });
  assert.deepEqual(repeatsAnsweredId(answered, null, reworded), {
    id: "seaside",
    choices: ["decline"],
  });
  const step = guardMain(
    context({ answered, humanInteraction: { requestId: "r2" } }),
    { ...decision(), request_json: JSON.stringify(reworded) },
  );
  assert.equal(step.action, "rejected");
  assert.match(step.reason, /already answered question "seaside"/);
  // A new proposal id passes, and a confirmed change (no turn hash) never blocks.
  assert.equal(
    repeatsAnsweredId(answered, null, request(proposal("forest"))),
    null,
  );
  const confirmed = recordAnswers(
    [],
    { ...state.humanInteraction, change: { category: "story", subjects: [] } },
    { version: 1, kind: "answer", choices: ["confirm"], text: "" },
  );
  assert.equal(repeatsAnsweredId(confirmed, null, reworded), null);
});

test("a proposal keeps every word that asked for it, for the Manager and the specialists", () => {
  const ask = (before: object, requestId: string) =>
    consumeSuccess(
      before,
      "request_human",
      request(proposal()),
      { requestId },
      {},
    ) as any;
  const reply = (choices: string[], text: string) =>
    JSON.stringify({ version: 1, kind: "answer", choices, text });
  const long = "Set it by the sea. ".repeat(50).trim() + " Keep the red boat.";
  const first = ask(
    {
      humanInteraction: {
        requestId: "q",
        part: question,
        response: reply([], long),
      },
    },
    "r1",
  );
  assert.equal(first.humanInteraction.asked, long);
  // Typing again at the proposal adds to it.
  first.humanInteraction.response = reply([], "And make it night.");
  const second = ask(first, "r2");
  assert.equal(second.humanInteraction.asked, `${long}\nAnd make it night.`);
  // The revising specialist gets the words, not "confirm" alone.
  second.humanInteraction.response = reply(["confirm"], "");
  assert.deepEqual(
    (creatorFacts({ brief: {}, checkpoint: second }) as any).creatorAnswers,
    [
      {
        question: "Set the story by the sea.",
        answer: `${long}\nAnd make it night.; confirm`,
      },
    ],
  );
  // A later question replaces it: the pinned change still carries those words (#251), and
  // a declined one still says so.
  const later = (choice: string) =>
    (
      creatorFacts({
        brief: {},
        checkpoint: {
          answered: recordAnswers(
            [],
            {
              ...second.humanInteraction,
              asked: "Make it night.",
              ...(choice === "confirm"
                ? { change: { category: "story", subjects: [] } }
                : {}),
            },
            reply([choice], ""),
          ),
          humanInteraction: { requestId: "r9", part: question },
        },
      }) as any
    ).creatorAnswers;
  assert.deepEqual(later("confirm"), [
    {
      question: "Set the story by the sea.",
      answer: "confirm; Make it night.",
    },
  ]);
  assert.deepEqual(later("decline"), [
    { question: "Set the story by the sea.", answer: "decline" },
  ]);
  // A declined proposal's words do not follow the next one, nor a plain question.
  second.humanInteraction.response = reply(["decline"], "");
  assert.equal(ask(second, "r3").humanInteraction.asked, undefined);
});

const production = {
  _id: "p",
  currentManifestRevisionId: null,
  subjects: [
    {
      id: "book",
      kind: "book",
      label: "Book",
      artifacts: [
        {
          id: "book-concept",
          kind: "concept",
          currentRevisionId: "rev-concept",
          acceptedRevisionId: "rev-concept",
        },
        {
          id: "book-style",
          kind: "style",
          currentRevisionId: null,
          acceptedRevisionId: null,
        },
      ],
    },
    {
      id: "fox",
      kind: "character",
      label: "Fox",
      artifacts: [
        {
          id: "fox-description",
          kind: "description",
          currentRevisionId: "rev-fox",
          acceptedRevisionId: null,
        },
      ],
    },
    {
      id: "owl",
      kind: "character",
      label: "Owl",
      artifacts: [
        {
          id: "owl-description",
          kind: "description",
          currentRevisionId: "rev-owl",
          acceptedRevisionId: null,
        },
      ],
    },
  ],
};
const rows = [
  ["rev-concept", "book-concept", "book"],
  ["rev-fox", "fox-description", "fox"],
].map(([_id, artifactId, subjectId]) => ({
  _id,
  artifactId,
  subjectId,
  kind: "x",
  contentHash: "c".repeat(64),
  content: {},
  assets: [],
}));
const store = (checkpoint: object | null = null): FillStore => ({
  production: { ...production, checkpoint },
  facts: null,
  ownerId: "o",
  async revisions(ids) {
    return rows.filter((row) => ids.includes(row._id));
  },
  async revisionsWithHash() {
    return [];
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
  async asset() {
    return null;
  },
});

test("a proposal's targets become the request's current revisions; others are refused", async () => {
  const filled = await fillAction(
    "request_human",
    { question: "q", turn: { version: 1, parts: [proposal()] } },
    store(),
  );
  assert.deepEqual(filled.targets, [
    {
      artifactId: "book-concept",
      revisionId: "rev-concept",
      contentHash: "c".repeat(64),
    },
  ]);
  // The part itself keeps its artifact IDs: the app derives the scope from them.
  assert.deepEqual(filled.turn.parts[0].targets, ["book-concept"]);
  for (const target of ["book-style", "missing"])
    await assert.rejects(
      fillAction(
        "request_human",
        {
          question: "q",
          turn: { version: 1, parts: [{ ...proposal(), targets: [target] }] },
        },
        store(),
      ),
      (error: unknown) =>
        error instanceof FillRefusal &&
        /^Ask which work the creator means[^:]*: .*\(change-target\)/.test(
          error.message,
        ),
    );
});

test("the app derives the category and subjects from the targets, never the Manager", () => {
  assert.deepEqual(proposalCategory(production as any, ["book-concept"]), {
    category: "story",
    subjects: [],
  });
  assert.deepEqual(
    proposalCategory(production as any, ["fox-description", "owl-description"]),
    {
      category: "reference",
      subjects: [
        { id: "fox", label: "Fox" },
        { id: "owl", label: "Owl" },
      ],
    },
  );
  // Two categories, or an unknown artifact: the Manager asks which one.
  assert.equal(
    proposalCategory(production as any, ["book-concept", "fox-description"]),
    "change-target",
  );
  assert.equal(proposalCategory(production as any, ["nope"]), "change-target");
  // Every refusal starts with what to do, within 100 characters.
  for (const reason of Object.values(changeProblemReasons))
    assert.ok(reason.length <= 100, reason);
});

test("a finished book's refusal points to its page edit, not to the package", async () => {
  const finished = { ...production, currentManifestRevisionId: "m1" };
  const problem = await proposalScope({} as any, "o", finished as any, [
    "book-concept",
  ]);
  assert.equal(problem, "change-finished");
  assert.match(changeProblemReasons["change-finished"], /edit its pages/);
});

test("decision 2: a revise of accepted work needs a confirmed change or a confirmed finding", () => {
  // Built, and off until the paid replay shows it refuses no genuine repair.
  assert.equal(reviseNeedsChange, false);
  const accepted = { targets: ["book-concept"] };
  assert.match(
    freeRevisionRefusal(production, accepted)!,
    /^Propose the change to the creator first \(a change part\): "book-concept" is accepted work\.$/,
  );
  // A subject target covers its artifacts.
  assert.match(
    freeRevisionRefusal(production, { targets: ["book"] })!,
    /"book" is accepted/,
  );
  // Open work, a confirmed change or a confirmed finding: allowed.
  assert.equal(
    freeRevisionRefusal(production, { targets: ["fox-description"] }),
    null,
  );
  assert.equal(
    freeRevisionRefusal(
      {
        ...production,
        checkpoint: {
          humanInteraction: {
            requestId: "r",
            change: { category: "story", subjects: [] },
          },
        },
      },
      accepted,
    ),
    null,
  );
  assert.equal(
    freeRevisionRefusal(production, {
      ...accepted,
      correction: { rootId: "x", family: "text", findingIds: ["f1"] },
    }),
    null,
  );
});

test("#309: a change's effect follows what was made from it, never a locked stage", async () => {
  const lock = {
    operationId: "o",
    sourceRevisionIds: [],
    lockedAt: new Date(),
  };
  const art = (id: string, kind: string, accepted = true) => ({
    id,
    kind,
    currentRevisionId: `${id}-1`,
    acceptedRevisionId: accepted ? `${id}-1` : null,
  });
  const subject = (id: string, kind: string, ...artifacts: object[]) => ({
    id,
    kind,
    label: id,
    artifacts,
  });
  const book = (locked: string[], drawn = true) => ({
    _id: "p",
    lifecycleState: "in-progress",
    currentManifestRevisionId: null,
    stageLocks: Object.fromEntries(
      ["story", "style", "references"].map((s) => [
        s,
        locked.includes(s) ? lock : null,
      ]),
    ),
    subjects: [
      subject(
        "book",
        "book",
        art("concept", "concept"),
        art("manuscript", "manuscript"),
        art("style", "style"),
      ),
      subject(
        "sample",
        "style-sample",
        art("sample-spec", "image-spec"),
        ...(drawn ? [art("sample-picture", "reference")] : []),
      ),
      subject(
        "fox",
        "character",
        art("fox-description", "description"),
        art("fox-picture", "reference"),
      ),
      subject("owl", "character", art("owl-description", "description")),
      subject("page-1", "page", art("page-1-spec", "page-spec", false)),
      subject("page-2", "page", {
        ...art("page-2-spec", "page-spec"),
        currentRevisionId: null,
      }),
    ],
  });
  const cites: Record<string, string[]> = {
    manuscript: ["concept"],
    style: ["concept"],
    "sample-spec": ["style"],
    "sample-picture": ["sample-spec"],
    "fox-description": ["concept"],
    "fox-picture": ["fox-description", "style"],
    "page-1-spec": ["fox-picture"],
  };
  // Only this book's own revisions: `reused` ones came from an earlier version.
  const db = (reused: string[] = []) => ({
    collection: () => ({
      find: (filter: any) => ({
        toArray: async () => {
          assert.deepEqual([filter.ownerId, filter.productionId], ["o", "p"]);
          return Object.entries(cites)
            .filter(
              ([id]) =>
                filter._id.$in.includes(`${id}-1`) && !reused.includes(id),
            )
            .map(([id, from]) => ({
              _id: `${id}-1`,
              sources: from.map((artifactId) => ({ artifactId })),
            }));
        },
      }),
    }),
  });
  const effect = (
    p: object,
    category: string,
    subjects: string[] = [],
    reused?: string[],
  ) =>
    changeEffect(db(reused) as any, "o", p as any, {
      category: category as any,
      subjects,
    });

  // The story: everything made from it, and what is not made from it stays.
  assert.deepEqual(await effect(book([]), "story"), {
    redo: { story: true, style: true, references: 1, pages: 1 },
    redraw: { samples: 1, references: 1, pages: 0 },
    keep: { story: false, style: false, references: 1, pages: 0 },
    locksNext: "story",
  });
  // No picture drawn yet: none is drawn again.
  assert.equal((await effect(book([], false), "story"))!.redraw.samples, 0);
  // The style, with the story locked.
  assert.deepEqual(await effect(book(["story"]), "style", ["sample"]), {
    redo: { story: false, style: true, references: 1, pages: 1 },
    redraw: { samples: 1, references: 1, pages: 0 },
    keep: { story: true, style: false, references: 1, pages: 0 },
    locksNext: "style",
  });
  // One ticked character: the other stays, and unfinished work is never promised.
  const one = await effect(book(["story", "style"]), "reference", ["owl"]);
  assert.deepEqual(one, {
    redo: { story: false, style: false, references: 1, pages: 0 },
    redraw: { samples: 0, references: 0, pages: 0 },
    keep: { story: true, style: true, references: 1, pages: 0 },
    locksNext: "references",
  });
  // A page: every other stage is locked, so nothing locks next.
  const page = await effect(book(["story", "style", "references"]), "page", [
    "page-1",
  ]);
  assert.deepEqual([page!.redo.pages, page!.locksNext], [1, null]);
  assert.equal(page!.redo.references, 0);
  // Work an earlier version made cites that version.
  assert.equal(
    (await effect(book([]), "story", [], ["fox-description", "fox-picture"]))!
      .redo.references,
    0,
  );
  // A finished book's page edit says what stays itself.
  assert.equal(
    await effect({ ...book([]), currentManifestRevisionId: "m" }, "page"),
    null,
  );

  // Its call allowance counts the same work, each thing once (story, style, sample, fox,
  // page 1), however many documents and pictures are saved for it.
  const items = (
    p: object,
    category: string,
    subjects: string[] = [],
    reused?: string[],
  ) =>
    redoneItems(db(reused) as any, "o", p as any, {
      category: category as any,
      subjects,
    });
  assert.equal(await items(book([]), "story"), 5);
  assert.equal(
    await items(book([]), "story", [], ["fox-description", "fox-picture"]),
    3,
  );
  assert.equal(await items(book(["story"]), "style", ["sample"]), 4);
  assert.equal(await items(book(["story", "style"]), "reference", ["owl"]), 1);
  // Nothing saved for that page, or its stage is locked: nothing to redo.
  assert.equal(await items(book([]), "page", ["page-2"]), 0);
  assert.equal(await items(book(["story"]), "story"), 0);
  // A finished book redoes only the pages the change names.
  const finished = {
    ...book(["story", "style", "references"]),
    currentManifestRevisionId: "m",
  };
  assert.equal(await items(finished, "page", ["page-1"]), 1);
});

test("a change adds 8 text and 2 image calls per redone item to the book's limits", () => {
  const creativeConfigSnapshot = {
    execution: { maxTextCalls: 40, maxImageCalls: 10 },
  };
  assert.deepEqual(changeAllowance("c1", 3), {
    chargeId: "c1",
    items: 3,
    textCalls: 24,
    imageCalls: 6,
  });
  // A change confirmed before allowances were saved keeps the package's limits.
  assert.deepEqual(callLimits({ creativeConfigSnapshot }), {
    maxTextCalls: 40,
    maxImageCalls: 10,
  });
  assert.deepEqual(
    callLimits({
      creativeConfigSnapshot,
      changeAllowances: [
        changeAllowance("c1", 3),
        changeAllowance("c2", 1),
        changeAllowance("c3", 0),
      ],
    }),
    { maxTextCalls: 72, maxImageCalls: 18 },
  );
});
