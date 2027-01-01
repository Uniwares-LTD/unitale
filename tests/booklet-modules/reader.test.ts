import assert from "node:assert/strict";
import { test } from "node:test";
import { readActions } from "../../src/lib/server/booklets/exchange-v2";
import {
  audienceNotStated,
  briefWithReader,
  readerAnswered,
  readerMissingRefusal,
  readerNamed,
  readerNeeded,
  readerWordsRefusal,
  takeReader,
} from "../../src/lib/server/booklets/reader-v2";

const book = (idea: string, rest: object = {}) => ({
  brief: { idea, audience: audienceNotStated },
  subjects: [],
  ...rest,
});

test("only a new book that has not said who it is for needs a reader", () => {
  const fresh = book("A fox.");
  assert.equal(readerNeeded(fresh, null, []), true);
  assert.equal(readerNeeded(fresh, { reader: { text: "6" } }, []), false);
  // A book in progress is never stopped, by its work or by what it has saved.
  assert.equal(readerNeeded(fresh, null, [{ callId: "w" }]), false);
  assert.equal(
    readerNeeded(
      book("A fox.", {
        subjects: [{ artifacts: [{ id: "a", currentRevisionId: "r" }] }],
      }),
      null,
      [],
    ),
    false,
  );
  assert.equal(
    readerNeeded(book("A fox.", { sourceProductionId: "p" }), null, []),
    false,
  );
  assert.equal(
    readerNeeded({ ...fresh, brief: { audience: "Ages 5" } }, null, []),
    false,
  );
});

test("the reader's words are the creator's own, whatever the keyboard wrote", () => {
  const named = (idea: string, words: unknown, checkpoint: unknown = null) =>
    readerNamed(words, book(idea), checkpoint);
  const text = (value: ReturnType<typeof named>) =>
    typeof value === "string" ? value : value.text;
  assert.equal(
    text(named("For my  Six-year-old!", "my six-year-old")),
    "my six-year-old",
  );
  // Arabic and Persian letters and digits, and the half space, are one spelling.
  assert.equal(
    text(
      named(
        "\u0628\u0631\u0627\u064a \u0643\u0648\u062f\u0643 \u06f5\u200c\u0633\u0627\u0644\u0647",
        "\u06a9\u0648\u062f\u06a9 5 \u0633\u0627\u0644\u0647",
      ),
    ),
    "\u06a9\u0648\u062f\u06a9 5 \u0633\u0627\u0644\u0647",
  );
  // Part of another word or number is not what they wrote.
  assert.equal(named("Set in 1965.", "6"), readerWordsRefusal);
  assert.equal(named("A fox.", "a five-year-old"), readerWordsRefusal);
  assert.equal(named("x ".repeat(100), "x ".repeat(100)), readerWordsRefusal);
  for (const nothing of [undefined, "", "  ", 6, null])
    assert.equal(named("For a child of 6", nothing), readerMissingRefusal);
  // An answer to another question counts as well.
  assert.equal(
    text(
      named("A fox.", "she is four", {
        answered: [{ text: "She is four and loves foxes" }],
      }),
    ),
    "she is four",
  );
});

test("the reader's words are taken from the action or its item, and never sent on", () => {
  const item = { targetId: "book" };
  const plain = { service: "story-planner", items: [item] };
  assert.deepEqual(takeReader({ ...plain, reader: "six" }), {
    words: "six",
    args: plain,
  });
  assert.deepEqual(
    takeReader({ ...plain, items: [{ ...item, reader: "six" }] }),
    { words: "six", args: plain },
  );
  assert.deepEqual(
    takeReader({
      ...plain,
      items: [{ ...item, input: { note: "n", reader: "six" } }],
    }),
    {
      words: "six",
      args: { ...plain, items: [{ ...item, input: { note: "n" } }] },
    },
  );
  assert.deepEqual(takeReader(plain), { words: undefined, args: plain });
});

test("the refusals fit the note the Manager reads, and start with what to do", () => {
  for (const reason of [readerMissingRefusal, readerWordsRefusal]) {
    assert.ok(reason.length <= 500, String(reason.length));
    assert.match(reason, /^(Say|Copy) /);
    assert.match(reason, /id "reader"/);
  }
});

test("an answer to the reader question is kept, alone or among others", () => {
  const part = {
    type: "question",
    id: "reader",
    options: [{ id: "b", label: "5 to 7" }],
  };
  const answer = (choices: string[], text = "") => ({
    version: 1,
    kind: "answer",
    choices,
    text,
  });
  assert.deepEqual(
    readerAnswered({ requestId: "r", part }, JSON.stringify(answer(["b"]))),
    { from: "answer", text: "5 to 7", requestId: "r" },
  );
  const questions = [{ type: "question", id: "theme" }, part];
  assert.equal(
    readerAnswered(
      { requestId: "r", questions },
      {
        kind: "answers",
        items: [{ reply: answer([], "Foxes") }, { reply: answer([], "Six") }],
      },
    )?.text,
    "Six",
  );
  assert.equal(
    readerAnswered({ requestId: "r", part: questions[0] }, answer([], "Six")),
    null,
  );
  assert.equal(readerAnswered({ requestId: "r", part }, answer([])), null);
});

test("the specialists get the reader as the audience; other briefs are untouched", () => {
  const { brief } = book("A fox.");
  const audience = (reader: object, of = brief) =>
    briefWithReader(of, { reader }).audience;
  assert.equal(audience({ from: "idea", text: "my toddler" }), "my toddler");
  assert.match(
    audience({ from: "answer", text: "no idea" }),
    /"no idea"\. Where that gives no age, write for ages 4 to 8/,
  );
  assert.equal(briefWithReader(brief, null), brief);
  const stated = { ...brief, audience: "Ages 5" };
  assert.equal(audience({ from: "idea", text: "x" }, stated), "Ages 5");
});

test("an action list that lacks only its last bracket is read; one cut elsewhere is not", () => {
  const list = [{ action: "request_human", turn: { version: 1, parts: [] } }];
  const text = JSON.stringify(list);
  assert.deepEqual(readActions(text), list);
  assert.deepEqual(readActions(text.slice(0, -1)), list);
  for (const cut of [2, 3, 4, 20])
    assert.equal(readActions(text.slice(0, -cut)), undefined, String(cut));
  assert.equal(readActions('{"action":"index"'), undefined);
});
