import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bookletTurnSchema,
  checkReply,
  encodeReply,
  heldChangeReply,
  readTurn,
  replyTextLimit,
  turnReferences,
  type BookletTurn,
} from "../src/project/booklets/turn-contract";
import { rawResponseText } from "../src/lib/contracts/runs";
import { galleryChoiceIds } from "../src/project/booklets/style-gallery";

const target = {
  artifactId: "story",
  revisionId: "rev-1",
  contentHash: "a".repeat(64),
};
const other = { ...target, revisionId: "rev-2" };
const question = (kind: "text" | "single" | "multiple", freeText = true) => ({
  type: "question" as const,
  kind,
  prompt: "Who is the book for?",
  options:
    kind === "text"
      ? []
      : [
          { id: "a", label: "My daughter" },
          { id: "b", label: "My son" },
        ],
  freeText,
});
const turn = (...parts: unknown[]) =>
  bookletTurnSchema.parse({ version: 1, parts });
const answer = (choices: string[], text = "") => ({
  version: 1,
  kind: "answer",
  choices,
  text,
});

test("turns accept Manager-chosen parts in any order with one interaction", () => {
  const parsed = turn(
    { type: "prose", text: "Lovely idea." },
    {
      type: "synopsis",
      target,
      title: "Outline",
      body: "A dragon learns to share.",
    },
    {
      type: "character",
      target,
      name: "Nika",
      description: "Six, loves stars.",
      assetId: "img-1",
    },
    { type: "milestone", label: "Story" },
    { type: "approval", target, subject: "the story outline" },
  );
  assert.deepEqual(
    turnReferences(parsed).map((r) => r.assetId),
    [null, "img-1", null],
  );
  assert.equal(
    turn(question("single"), { type: "prose", text: "Second." }).parts.length,
    2,
  );
});

test("turns reject malformed, foreign and ambiguous parts", () => {
  const bad = [
    { version: 1, parts: [] },
    { version: 2, parts: [question("text")] },
    { version: 1, parts: [{ type: "prose", text: "No question." }] },
    { version: 1, parts: [question("text"), question("single")] },
    {
      version: 1,
      parts: [question("single"), { type: "approval", target, subject: "x" }],
    },
    {
      version: 1,
      parts: [{ ...question("single"), options: [{ id: "a", label: "A" }] }],
    },
    {
      version: 1,
      parts: [
        {
          ...question("text"),
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
        },
      ],
    },
    { version: 1, parts: [question("text", false)] },
    {
      version: 1,
      parts: [
        {
          ...question("single"),
          options: [
            { id: "a", label: "A" },
            { id: "a", label: "B" },
          ],
        },
      ],
    },
    {
      version: 1,
      parts: [question("text"), { type: "html", text: "<b>x</b>" }],
    },
    {
      version: 1,
      parts: [
        question("text"),
        { type: "prose", text: "x", url: "https://example.com" },
      ],
    },
    {
      version: 1,
      parts: [
        question("text"),
        { type: "milestone", label: "A" },
        { type: "milestone", label: "B" },
      ],
    },
    {
      version: 1,
      parts: [
        question("text"),
        { type: "image", target, assetId: "../x", alt: "x" },
      ],
    },
  ];
  for (const value of bad)
    assert.equal(
      bookletTurnSchema.safeParse(value).success,
      false,
      JSON.stringify(value),
    );
});

test("replies must answer the turn's interaction", () => {
  const ok = (t: BookletTurn, reply: unknown) => checkReply(t, reply).ok;
  assert.equal(ok(turn(question("text")), answer([], "For Nika")), true);
  assert.equal(ok(turn(question("text")), answer([])), false);
  assert.equal(ok(turn(question("text")), answer(["a"], "x")), false);
  assert.equal(ok(turn(question("single")), answer(["a"])), true);
  assert.equal(ok(turn(question("single")), answer(["a", "b"])), false);
  assert.equal(ok(turn(question("single")), answer(["a"], "and more")), true);
  assert.equal(
    ok(turn(question("single", false)), answer(["a"], "and more")),
    false,
  );
  assert.equal(ok(turn(question("single")), answer([], "")), false);
  assert.equal(ok(turn(question("single")), answer([], "Someone else")), true);
  assert.equal(
    ok(turn(question("single", false)), answer([], "Someone else")),
    false,
  );
  assert.equal(ok(turn(question("single")), answer(["z"])), false);
  assert.equal(ok(turn(question("multiple")), answer(["a", "b"])), true);
  assert.equal(ok(turn(question("multiple")), answer(["a", "a"])), false);
  assert.equal(ok(turn(question("multiple")), answer([])), false);
  const styles = turn({
    type: "styles",
    prompt: "Pick a style",
    options: [
      { id: "s1", label: "Watercolour", target, assetId: "img-1" },
      { id: "s2", label: "Crayon", target: other, assetId: "img-2" },
    ],
  });
  assert.equal(ok(styles, answer(["s2"])), true);
  assert.equal(ok(styles, answer([], "Something else")), false);
  const approval = turn({ type: "approval", target, subject: "the outline" });
  assert.equal(ok(approval, { version: 1, kind: "approve", target }), true);
  assert.equal(
    ok(approval, { version: 1, kind: "approve", target: other }),
    false,
  );
  assert.equal(
    ok(approval, {
      version: 1,
      kind: "changes",
      target,
      text: "Make it longer",
    }),
    true,
  );
  assert.equal(
    ok(approval, { version: 1, kind: "changes", target, text: " " }),
    false,
  );
  assert.equal(ok(approval, answer([], "Approve")), false);
  assert.equal(
    ok(turn(question("text")), { version: 1, kind: "approve", target }),
    false,
  );
  assert.equal(
    ok(turn(question("text")), { ...answer([], "x"), extra: 1 }),
    false,
  );
});

test("encoded replies fit the raw-v1 response and turns round-trip from form content", () => {
  const longest = encodeReply({
    version: 1,
    kind: "answer",
    choices: Array.from(
      { length: 12 },
      (_, i) => "x".repeat(63) + i.toString(16),
    ),
    text: "ي".repeat(2000),
  });
  assert.ok(longest.length <= 4000);
  const t = turn(question("text"));
  const form =
    "```unibase-ui\n{}\n```\n```booklet-turn\n" +
    JSON.stringify(t) +
    "\n```\n{{#$output.response#}}";
  assert.deepEqual(readTurn(form), t);
  assert.equal(
    readTurn(form + "\n```booklet-turn\n" + JSON.stringify(t) + "\n```"),
    null,
  );
  assert.equal(readTurn("```booklet-turn\n{not json}\n```"), null);
  assert.equal(readTurn("no turn"), null);
});

test("a page edit's text waits for a turn that takes free text", () => {
  const held = { text: "Make the fox orange.", known: new Set(["old"]) };
  const choiceOnly = {
    requestId: "first",
    turn: turn(question("single", false)),
  };
  const typed = { requestId: "second", turn: turn(question("text")) };
  assert.equal(heldChangeReply(held, { ...typed, requestId: "old" }), null);
  // A choice-only turn rejects the text, so it is kept, not dropped.
  assert.equal(heldChangeReply(held, choiceOnly), null);
  assert.ok(held.known.has("first"));
  assert.deepEqual(
    heldChangeReply(held, typed),
    answer([], "Make the fox orange."),
  );
});

test("a turn asks up to four independent questions, and one reply answers each in order", () => {
  const ask = (
    id: string,
    kind: "text" | "single" | "multiple" = "single",
  ) => ({ ...question(kind), id });
  for (const count of [1, 2, 3, 4])
    assert.ok(
      bookletTurnSchema.safeParse({
        version: 1,
        parts: [
          { type: "prose", text: "A few things." },
          ...Array.from({ length: count }, (_, i) => ask("q" + i)),
        ],
      }).success,
      String(count),
    );
  for (const parts of [
    // Five questions; a question with an approval or a style choice; a missing or duplicate id.
    Array.from({ length: 5 }, (_, i) => ask("q" + i)),
    [ask("q1"), { type: "approval", target, subject: "the outline" }],
    [
      ask("q1"),
      {
        type: "styles",
        prompt: "Pick one.",
        options: [
          { id: "s1", label: "One", target, assetId: "asset-1" },
          { id: "s2", label: "Two", target, assetId: "asset-2" },
        ],
      },
    ],
    [ask("q1"), question("text")],
    [ask("q1"), ask("q1", "text")],
  ])
    assert.equal(
      bookletTurnSchema.safeParse({ version: 1, parts }).success,
      false,
      JSON.stringify(parts.map((p) => ("id" in p ? p.id : p.type))),
    );
  const three = turn(ask("who"), ask("where", "text"), ask("what", "multiple"));
  const answers = (items: [string, unknown][]) => ({
    version: 1,
    kind: "answers",
    items: items.map(([partId, reply]) => ({ partId, reply })),
  });
  const good = answers([
    ["who", answer(["a"])],
    ["where", answer([], "By the sea")],
    ["what", answer(["a", "b"])],
  ]);
  assert.deepEqual(checkReply(three, good), { ok: true, reply: good });
  // Every question answered once, in turn order, each by its own rule.
  assert.deepEqual(checkReply(three, answer(["a"])), {
    ok: false,
    reason: "answer-each",
  });
  assert.deepEqual(
    checkReply(
      three,
      answers([
        ["who", answer(["a"])],
        ["where", answer([], "x")],
      ]),
    ),
    { ok: false, reason: "answer-each" },
  );
  assert.deepEqual(
    checkReply(
      three,
      answers([
        ["where", answer([], "x")],
        ["who", answer(["a"])],
        ["what", answer(["a"])],
      ]),
    ),
    { ok: false, reason: "answer-each" },
  );
  assert.deepEqual(
    checkReply(
      three,
      answers([
        ["who", answer(["a", "b"])],
        ["where", answer([], "x")],
        ["what", answer(["a"])],
      ]),
    ),
    { ok: false, reason: "choose-one" },
  );
  assert.deepEqual(
    checkReply(
      three,
      answers([
        ["who", answer(["a"])],
        ["where", answer(["a"])],
        ["what", answer(["a"])],
      ]),
    ),
    { ok: false, reason: "offered-only" },
  );
  // A single question keeps today's answer reply.
  assert.deepEqual(
    checkReply(
      turn(ask("only")),
      answers([
        ["only", answer(["a"])],
        ["only", answer(["b"])],
      ]),
    ),
    { ok: false, reason: "answer-question" },
  );
  assert.equal(checkReply(turn(ask("only")), answer(["a"])).ok, true);
  // The encoded reply must fit one raw-v1 response, or the Run refuses it after it is
  // held: long answers together are refused before that.
  const two = turn(ask("one", "text"), ask("two", "text"));
  const long = answers([
    ["one", answer([], "a".repeat(2000))],
    ["two", answer([], "b".repeat(2000))],
  ]);
  assert.deepEqual(checkReply(two, long), { ok: false, reason: "too-long" });
  assert.throws(() => rawResponseText(encodeReply(long as never)));
  const fits = answers([
    ["one", answer([], "a".repeat(1900))],
    ["two", answer([], "b".repeat(1900))],
  ]);
  assert.equal(checkReply(two, fits).ok, true);
  assert.ok(encodeReply(fits as never).length <= replyTextLimit);
  assert.equal(
    rawResponseText(encodeReply(fits as never)),
    encodeReply(fits as never),
  );
  // A page edit's text never answers a batched turn; it waits for one that takes it.
  assert.equal(
    heldChangeReply(
      { text: "Make it shorter.", known: new Set() },
      { requestId: "r", turn: three },
    ),
    null,
  );
});

test("a gallery turn offers the app's style catalog and takes one id, the director or a typed style (#257)", () => {
  const gallery = {
    type: "gallery",
    prompt: "Which style should the pictures have?",
  };
  assert.equal(galleryChoiceIds.length, 10);
  assert.equal(new Set(galleryChoiceIds).size, 10);
  assert.ok(
    bookletTurnSchema.safeParse({
      version: 1,
      parts: [{ type: "prose", text: "Now the look." }, gallery],
    }).success,
  );
  // The Manager sends only the prompt: options, an empty prompt or extra keys are refused.
  for (const part of [
    { ...gallery, prompt: " " },
    { ...gallery, options: [] },
    { type: "gallery" },
  ])
    assert.equal(
      bookletTurnSchema.safeParse({ version: 1, parts: [part] }).success,
      false,
    );
  // The single interactive part of its turn, like a style choice or approval.
  for (const parts of [
    [gallery, gallery],
    [gallery, question("single")],
    [gallery, { type: "approval", target, subject: "the outline" }],
  ])
    assert.equal(
      bookletTurnSchema.safeParse({ version: 1, parts }).success,
      false,
    );
  const asked = turn(gallery);
  for (const id of ["director", "clay", "manga", "black-and-white"])
    assert.equal(checkReply(asked, answer([id])).ok, true, id);
  assert.equal(
    checkReply(asked, answer([], "Pastel crayons, please")).ok,
    true,
  );
  assert.equal(checkReply(asked, answer(["clay"], "but brighter")).ok, true);
  assert.deepEqual(checkReply(asked, answer(["pixel-art"])), {
    ok: false,
    reason: "offered-only",
  });
  assert.deepEqual(checkReply(asked, answer(["clay", "manga"])), {
    ok: false,
    reason: "choose-one",
  });
  assert.deepEqual(checkReply(asked, answer([])), {
    ok: false,
    reason: "choose-one",
  });
  assert.deepEqual(checkReply(asked, { version: 1, kind: "approve", target }), {
    ok: false,
    reason: "answer-question",
  });
  // No revision is shown: the samples are app files, not retained assets.
  assert.deepEqual(turnReferences(asked), []);
});
