import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationState } from "../../src/lib/server/booklets/conversation-state";
import { conversationPaused } from "../../src/project/booklets/application-contract";

type Input = Parameters<typeof conversationState>[0];

const formContent =
  '```unibase-ui\n{"cards":[{"id":"request-first"}]}\n```\nWhich name?';

/** One question of Run "asker" that expired, read while `latest` is the newest Run. */
function page(latest: { _id: string; status: string; execution?: unknown }) {
  const human = {
    requestId: "first",
    runId: "asker",
    formContent,
    targets: [],
    turn: { version: 1, parts: [] },
  };
  const state = conversationState({
    production: { subjects: [] },
    asked: [{ human, createdAt: new Date(0), reply: null }],
    decisions: [
      {
        jobId: "asker",
        nodeId: "human",
        status: "expired",
        form: { form_content: `${formContent}\n{{#$output.response#}}` },
      },
    ],
    statusOf: new Map([[latest._id, latest.status]]),
    latest,
    late: new Map(),
    now: 1000,
  } as unknown as Input);
  return {
    status: state.turns[0]!.status,
    paused: conversationPaused({
      ...state,
      activity: null,
      completed: true,
      state: "in-progress",
      autoContinue: false,
    }),
  };
}

test("an expired question stops pausing once a later Run works (G23)", () => {
  assert.deepEqual(page({ _id: "asker", status: "running" }), {
    status: "expired",
    paused: true,
  });
  assert.deepEqual(page({ _id: "later", status: "running" }), {
    status: "closed",
    paused: false,
  });
  // The later Run stopped: the question takes a late answer again.
  assert.deepEqual(page({ _id: "later", status: "failed" }), {
    status: "expired",
    paused: true,
  });
});
