import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deleteBlock,
  libraryStatus,
  type BookletConversation,
} from "../src/project/booklets/application-contract";

const base = {
  completed: false,
  working: false,
  activity: null,
  charge: null,
  turns: [],
} as unknown as BookletConversation;
const turn = (status: string) =>
  ({ status }) as BookletConversation["turns"][number];

test("#325: the delete dialog tells a waiting question from running work", () => {
  assert.equal(deleteBlock("needs-answer"), "question");
  assert.equal(deleteBlock("working"), "working");
  for (const status of ["ready", "paused", "in-progress"] as const)
    assert.equal(deleteBlock(status), null, status);
});

test("library cards tell a waiting question from work in progress", () => {
  const status = (c: Partial<BookletConversation>) =>
    libraryStatus({ ...base, ...c });
  assert.equal(
    status({ working: true, turns: [turn("answered"), turn("open")] }),
    "needs-answer",
  );
  assert.equal(status({ working: true }), "working");
  assert.equal(status({ activity: "queued" }), "working");
  // A reply the owner sent (held or being submitted) is work in progress.
  assert.equal(status({ turns: [turn("sent")] }), "working");
  // A finished Run whose charge is still settling is not paused (#64).
  assert.equal(status({ completed: true, charge: "confirming" }), "working");
  assert.equal(status({ charge: "confirming" }), "working");
  assert.equal(status({ completed: true, charge: "settled" }), "ready");
  assert.equal(status({ charge: "failed" }), "paused");
  assert.equal(
    status({ activity: "confirming", turns: [turn("confirming")] }),
    "working",
  );
  // A page edit on a finished book is work in progress, not "ready".
  assert.equal(status({ completed: true, working: true }), "working");
  assert.equal(status({ completed: true }), "ready");
  assert.equal(status({}), "paused");
  assert.equal(
    status({ working: true, turns: [turn("expired")] }),
    "paused",
    "an expired question pauses even while the job still runs",
  );
  assert.equal(status({ turns: [turn("stale")] }), "in-progress");
});

test("the library agrees with the book page on auto-continue and reopened books", () => {
  const status = (c: Partial<BookletConversation>) =>
    libraryStatus({ ...base, ...c });
  // G22: the server is about to continue the book by itself.
  assert.equal(status({ state: "in-progress", autoContinue: true }), "working");
  assert.equal(status({ state: "in-progress" }), "paused");
  // G23: a change on a finished book that stopped.
  assert.equal(status({ completed: true, state: "in-progress" }), "paused");
  assert.equal(status({ completed: true, state: "completed" }), "ready");
});
