import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autoContinuing,
  conversationPaused,
  shownPause,
  replyBoxShown,
  type BookletConversation,
} from "../src/project/booklets/application-contract";

const base = {
  completed: false,
  working: false,
  activity: null,
  turns: [],
} as unknown as BookletConversation;
const turn = (status: string) =>
  ({ status }) as BookletConversation["turns"][number];

test("library and page agree on when a book is paused", () => {
  assert.equal(conversationPaused(base), true, "nothing running or asking");
  assert.equal(conversationPaused({ ...base, working: true }), false);
  assert.equal(conversationPaused({ ...base, completed: true }), false);
  assert.equal(conversationPaused({ ...base, turns: [turn("open")] }), false);
  assert.equal(conversationPaused({ ...base, turns: [turn("stale")] }), false);
  assert.equal(
    conversationPaused({ ...base, working: true, turns: [turn("expired")] }),
    true,
    "an expired question pauses even while the job still runs",
  );
});

test("the administrator's pause notice follows the owner's page", () => {
  const book = {
    ...base,
    state: "in-progress",
    charge: null,
    autoContinue: false,
    // The server also fills the message in for a Run that simply ended well.
    pause: "general",
    pauseReason: null,
  } as BookletConversation;
  assert.equal(
    shownPause({ ...book, state: "completed", completed: true }),
    null,
    "a finished book",
  );
  assert.equal(
    shownPause({ ...book, working: true, pause: null }),
    null,
    "a working book",
  );
  assert.equal(
    shownPause({ ...book, turns: [turn("open")] }),
    null,
    "a book waiting for an answer",
  );
  assert.equal(
    shownPause({ ...book, autoContinue: true }),
    null,
    "a book the server carries on by itself",
  );
  assert.deepEqual(
    shownPause({
      ...book,
      pause: "step-refused",
      pauseReason: "The cast result is not shown here.",
    }),
    { message: "step-refused", reason: "The cast result is not shown here." },
    "a paused book keeps its message and reason",
  );
  // An expired question pauses the book whatever its Run does, without a Run message.
  assert.deepEqual(
    shownPause({
      ...book,
      working: true,
      autoContinue: true,
      pause: null,
      pauseReason: "Not shown by the owner's page either.",
      turns: [turn("expired")],
    }),
    { message: "expired", reason: null },
  );
  assert.deepEqual(shownPause({ ...book, state: "closed" }), {
    message: "stopped",
    reason: null,
  });
  // The owner's page puts a charge problem before everything else, also on a finished book.
  const chargeFailed = { message: "charge-failed", reason: null };
  assert.deepEqual(
    shownPause({
      ...book,
      state: "completed",
      completed: true,
      charge: "failed",
    }),
    chargeFailed,
  );
  assert.deepEqual(
    shownPause({
      ...book,
      charge: "failed",
      pause: "step-too-long",
      turns: [turn("expired")],
    }),
    chargeFailed,
  );
  assert.equal(
    shownPause({ ...book, charge: "confirming", turns: [turn("expired")] }),
    null,
  );
  assert.equal(
    shownPause({ ...book, activity: "confirming", turns: [turn("expired")] }),
    null,
  );
});

test("a stopped change on a finished book pauses it (G23)", () => {
  const reopened = { ...base, completed: true, state: "in-progress" } as const;
  assert.equal(conversationPaused(reopened), true);
  assert.equal(conversationPaused({ ...reopened, working: true }), false);
  assert.equal(
    conversationPaused({ ...base, completed: true, state: "completed" }),
    false,
  );
});

test("a book the server is about to continue is not paused (G22)", () => {
  const due = { ...base, state: "in-progress", autoContinue: true } as const;
  assert.equal(conversationPaused(due), false);
  assert.equal(autoContinuing(due), true);
  // An open question waits for its answer; an expired one still pauses.
  assert.equal(autoContinuing({ ...due, turns: [turn("open")] }), false);
  assert.equal(conversationPaused({ ...due, turns: [turn("expired")] }), true);
  assert.equal(autoContinuing({ ...due, state: "completed" }), false);
});

test("the reply box shows at an expired question, also on a finished book (G23)", () => {
  const page = {
    completed: false,
    paused: false,
    expired: false,
    active: false,
  };
  assert.equal(replyBoxShown(page), true);
  assert.equal(replyBoxShown({ ...page, paused: true }), false);
  assert.equal(replyBoxShown({ ...page, paused: true, expired: true }), true);
  const finished = { ...page, completed: true };
  assert.equal(replyBoxShown(finished), false);
  assert.equal(replyBoxShown({ ...finished, active: true }), true);
  // An old expired question on a finished book that no change reopened.
  assert.equal(replyBoxShown({ ...finished, expired: true }), false);
  assert.equal(
    replyBoxShown({ ...finished, paused: true, expired: true }),
    true,
    "the notice says to write the answer below",
  );
});
