import assert from "node:assert/strict";
import test from "node:test";
import { changeStartCommand } from "../src/project/booklets/conversation/change-start";
import type { BookletProductionCommand } from "../src/project/booklets/application-contract";

const quote = {
  requestId: "quote-1",
  version: 7,
  subjects: [],
  quoteHash: "a".repeat(64),
  credits: 5,
};
const asked = {
  requestId: "question-1",
  key: "key-1",
  reply: {
    version: 1 as const,
    kind: "answer" as const,
    choices: [],
    text: "Make the fox blue.",
  },
};
const scope = { category: "story" as const, subjects: [], soldOut: false };

test("Confirm at an open question sends the accepted price for its scope", () => {
  assert.deepEqual(changeStartCommand(null, scope, quote, asked), {
    action: "start-revision",
    requestId: "quote-1",
    expectedVersion: 7,
    category: "story",
    subjects: [],
    quoteHash: "a".repeat(64),
    acceptedCredits: 5,
    question: asked,
  });
});

test("a start still pending is retried with its exact command after its question closed (#256, limit 5)", () => {
  const unsent = changeStartCommand(null, scope, quote, asked)!;
  // The waiting step ended, so the question is no longer open: no scope.
  assert.equal(changeStartCommand(unsent, null, quote, asked), unsent);
  // Without a pending start, a closed question sends nothing.
  assert.equal(changeStartCommand(null, null, quote, asked), null);
  // A retry never re-prices: the same request key and accepted credits.
  const other = { ...unsent, requestId: "other" } as BookletProductionCommand;
  assert.equal(changeStartCommand(other, scope, quote, asked), other);
});
