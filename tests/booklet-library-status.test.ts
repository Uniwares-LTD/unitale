import assert from "node:assert/strict";
import { test } from "node:test";
import {
  libraryStatus,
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

test("library cards tell a waiting question from work in progress", () => {
  const status = (c: Partial<BookletConversation>) =>
    libraryStatus({ ...base, ...c });
  assert.equal(
    status({ working: true, turns: [turn("answered"), turn("open")] }),
    "needs-answer",
  );
  assert.equal(status({ working: true }), "working");
  assert.equal(status({ activity: "queued" }), "working");
  assert.equal(status({ turns: [turn("preparing")] }), "working");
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
