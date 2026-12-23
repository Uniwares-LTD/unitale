import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autoContinuing,
  conversationPaused,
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
