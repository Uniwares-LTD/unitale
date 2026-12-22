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
  changeProblemReasons,
  proposalCategory,
  proposalScope,
} from "../../src/lib/server/booklets/change-scope";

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
