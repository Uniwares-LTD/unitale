import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { continuable } from "../src/project/booklets/conversation/page-messages";
import {
  forwardStage,
  jobStatuses,
  pauseCauses,
  pauseCodes,
  pauseMessageFor,
  pauseMessages,
  picturesOf,
  providerFailures,
  stepOf,
  stopKeyOf,
  storyboardOf,
  usageReasonOf,
  usageReasons,
  workerFailures,
} from "../src/project/booklets/page-progress";
import {
  afterRead,
  FALLBACK_MS,
} from "../src/project/booklets/conversation/delivery";

const source = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const all = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map((m) => m[1]);

// #64, checkpoint 7: every finish code and refusal reason maps to a drafted message.
test("every finish value, status, usage reason and pause code maps to a message", () => {
  const inputs = [
    ...workerFailures.map((failure) => ({ failure })),
    ...providerFailures.map((failure) => ({ failure })),
    ...jobStatuses.map((status) => ({ status })),
    ...usageReasons.map((usageReason) => ({ code: "usage_gate", usageReason })),
    ...pauseCodes.map((code) => ({ code })),
    { stopped: "retryable" as const },
    { stopped: "final" as const },
    {},
  ];
  for (const input of inputs)
    assert.ok(
      pauseMessages.includes(pauseMessageFor(input)),
      JSON.stringify(input),
    );
  assert.equal(pauseMessageFor({ stopped: "retryable" }), "step-too-long");
  assert.equal(pauseMessageFor({ stopped: "final" }), "step-cannot-retry");
  assert.equal(
    pauseMessageFor({ code: "stopped_step_retries_on_hold" }),
    "retries-on-hold",
  );
  assert.equal(
    pauseMessageFor({
      code: "usage_gate",
      usageReason: "production_usage_bound_reached",
    }),
    "book-limit",
  );
  assert.equal(
    pauseMessageFor({
      code: "usage_gate",
      usageReason: "ai_modes_unavailable",
    }),
    "ai-unavailable",
  );
  assert.equal(
    pauseMessageFor({ status: "failed", failure: "timeout" }),
    "service-busy",
  );
  // #251: only a failure that passes by itself says to wait; the rest say the cause is unknown.
  for (const failure of ["rate-limit", "timeout"])
    assert.equal(
      pauseMessageFor({ status: "failed", failure }),
      "service-busy",
      failure,
    );
  for (const failure of [
    null,
    "authentication",
    "invalid-output",
    "unavailable",
    "transport",
  ])
    assert.equal(
      pauseMessageFor({ status: "failed", failure }),
      "provider-error",
      String(failure),
    );
  // #271 (2026-12-23): the cause a Manager's own pause names picks the message.
  for (const [cause, message] of Object.entries(pauseCauses)) {
    assert.equal(pauseMessageFor({ code: "paused", cause }), message);
    assert.equal(
      pauseMessageFor({ code: "paused", cause, textSpent: true }),
      "book-limit",
    );
    // Only the Manager's own pause carries one.
    assert.equal(
      pauseMessageFor({ code: "app_refused", cause }),
      "step-refused",
    );
  }
  for (const cause of ["toString", "other", 3, null])
    assert.equal(pauseMessageFor({ code: "paused", cause }), "general");
  assert.equal(
    pauseMessageFor({ failure: "settlement-failed" }),
    "charge-failed",
  );
  assert.equal(
    pauseMessageFor({ status: "settlement-blocked" }),
    "charge-failed",
  );
  // P3: a guard stop names its kind; a repeat says the step keeps stopping.
  assert.equal(pauseMessageFor({ code: "loop_guard" }), "no-progress");
  assert.equal(pauseMessageFor({ code: "app_refused" }), "step-refused");
  assert.equal(pauseMessageFor({ code: "invalid_request" }), "step-refused");
  assert.equal(
    pauseMessageFor({ code: "retention_failed" }),
    "picture-not-kept",
  );
  for (const code of [
    "app_refused",
    "invalid_request",
    "loop_guard",
    "retention_failed",
  ])
    assert.equal(
      pauseMessageFor({ status: "failed", code, repeated: true }),
      "keeps-stopping",
    );
  // A charge problem and a stopped step still win; a repeat of another code does not apply.
  assert.equal(
    pauseMessageFor({
      code: "app_refused",
      repeated: true,
      failure: "settlement-failed",
    }),
    "charge-failed",
  );
  assert.equal(pauseMessageFor({ code: "paused", repeated: true }), "general");
  // The guard's stops are recorded failed too (r2-after-1); they are pauses, not errors.
  for (const code of ["app_refused", "loop_guard"])
    assert.notEqual(
      pauseMessageFor({ status: "failed", code }),
      "provider-error",
    );
  // A turn-budget stop is recorded failed but reads as a pause to continue.
  assert.equal(
    pauseMessageFor({ status: "failed", code: "step_budget" }),
    "run-length",
  );
  // So does the Manager's own pause; the page shows its reason under the message.
  assert.equal(
    pauseMessageFor({ status: "failed", code: "paused" }),
    "general",
  );
  // A charge problem still wins over it.
  assert.equal(
    pauseMessageFor({
      status: "failed",
      code: "step_budget",
      failure: "settlement-failed",
    }),
    "charge-failed",
  );
  assert.equal(
    usageReasonOf("blocked: manager_turn_bound_reached"),
    "manager_turn_bound_reached",
  );
  assert.equal(usageReasonOf(null), null);
});

test("a guard stop's identity is its code and the refused action", () => {
  const refused = (action: string) =>
    `The booklet manager repeated a ${action} request that had just been refused: x`;
  assert.equal(
    stopKeyOf("app_refused", refused("begin_work")),
    "app_refused:begin_work",
  );
  assert.equal(
    stopKeyOf(
      "app_refused",
      "The booklet manager's image-executor requests were refused three times; the last reason: y",
    ),
    "app_refused:image-executor",
  );
  assert.equal(
    stopKeyOf(
      "app_refused",
      "The app refused the same complete request 2 times: z",
    ),
    "app_refused:complete",
  );
  assert.notEqual(
    stopKeyOf("app_refused", refused("begin_work")),
    stopKeyOf("app_refused", refused("complete")),
  );
  assert.notEqual(
    stopKeyOf("app_refused", refused("begin_work")),
    stopKeyOf("invalid_request", refused("begin_work")),
  );
  assert.equal(stopKeyOf("loop_guard", "no progress"), "loop_guard:");
  assert.equal(stopKeyOf("paused", "anything"), null);
  assert.equal(stopKeyOf(undefined, "anything"), null);
});

// The lists above are the code's values; a new value must be added to them.
test("the mapped lists hold every value the worker, provider and exchange use", () => {
  const worker = source("src/lib/server/ai/worker.ts");
  const workerValues = [
    ...all(worker, /defer\(\s*"([a-z]+(?:-[a-z]+)+)"/g),
    ...all(worker, /failure:\s*"([a-z]+(?:-[a-z]+)+)"/g),
    ...all(
      worker.slice(
        worker.indexOf("failure: job.responder"),
        worker.indexOf("failure: job.responder") + 600,
      ),
      /"([a-z]+(?:-[a-z]+)+)"/g,
    ),
  ];
  assert.ok(workerValues.length > 10);
  for (const value of workerValues)
    assert.ok((workerFailures as readonly string[]).includes(value), value);
  const types = source("src/lib/server/ai/types.ts");
  const union = types.slice(
    types.indexOf("export type ProviderFailure ="),
    types.indexOf(";", types.indexOf("export type ProviderFailure =")),
  );
  assert.deepEqual(
    all(union, /"([a-z-]+)"/g).sort(),
    [...providerFailures].sort(),
  );
  const codes = [
    ...all(
      source("src/lib/server/booklets/guard-v2.ts"),
      /(?:GuardPause|guardPaused)\([^;]*?,\s*"([a-z]+(?:_[a-z]+)*)"\);/g,
    ),
    ...all(
      source("src/lib/server/booklets/exchange-v2.ts"),
      /,\s*"([a-z]+(?:_[a-z]+)+)",\s*(?:null|p\.version|reply\.version)/g,
    ),
    ...all(
      source("src/lib/server/booklets/exchange-v2.ts"),
      /code: "([a-z]+(?:_[a-z]+)*)"/g,
    ),
  ];
  assert.ok(codes.length > 5);
  for (const code of codes)
    assert.ok((pauseCodes as readonly string[]).includes(code), code);
});

const subjects = [
  {
    id: "s1",
    kind: "style-sample",
    artifacts: [{ id: "a-sample", kind: "reference" }],
  },
  {
    id: "c1",
    kind: "character",
    artifacts: [{ id: "a-c1", kind: "reference" }],
  },
  {
    id: "l1",
    kind: "location",
    artifacts: [{ id: "a-l1", kind: "reference" }],
  },
  { id: "p1", kind: "page", artifacts: [{ id: "a-p1", kind: "page-image" }] },
  {
    id: "p2",
    kind: "page",
    artifacts: [
      { id: "a-p2", kind: "page-image" },
      { id: "a-p2s", kind: "page-spec" },
    ],
  },
  {
    id: "book",
    kind: "book",
    artifacts: [
      { id: "a-concept", kind: "concept" },
      { id: "a-style", kind: "style" },
    ],
  },
];

test("a step names its line, its stage and its picture's place", () => {
  assert.deepEqual(
    stepOf(
      {
        service: "story-planner",
        operation: "concept",
        targetIds: ["a-concept"],
      },
      subjects,
    ),
    {
      stage: "story",
      line: "concept",
      index: null,
      total: null,
    },
  );
  assert.equal(
    stepOf(
      { service: "manuscript", operation: "write", targetIds: [] },
      subjects,
    ).line,
    "manuscript",
  );
  assert.equal(
    stepOf(
      { service: "art-director", operation: "style", targetIds: [] },
      subjects,
    ).line,
    "style",
  );
  assert.equal(
    stepOf(
      { service: "art-director", operation: "page_spec", targetIds: [] },
      subjects,
    ).line,
    "plan-pictures",
  );
  assert.deepEqual(
    stepOf(
      { service: "page-composer", operation: "compose", targetIds: [] },
      subjects,
    ),
    {
      stage: "layout",
      line: "plan-pictures",
      index: null,
      total: null,
    },
  );
  // An operation without a drafted line keeps the stage text.
  assert.deepEqual(
    stepOf(
      { service: "story-planner", operation: "roster", targetIds: [] },
      subjects,
    ),
    {
      stage: "story",
      line: null,
      index: null,
      total: null,
    },
  );
  assert.deepEqual(
    stepOf(
      { service: "image-executor", operation: "generate", targetIds: ["a-p2"] },
      subjects,
    ),
    {
      stage: "images",
      line: "picture",
      index: 2,
      total: 2,
      group: "page",
    },
  );
  assert.deepEqual(
    stepOf(
      { service: "image-executor", operation: "generate", targetIds: ["a-l1"] },
      subjects,
    ),
    {
      stage: "images",
      line: "picture",
      index: 2,
      total: 2,
      group: "character",
    },
  );
  // A review shows inside its artifact's stage.
  assert.deepEqual(
    stepOf(
      {
        service: "quality-reviewer",
        operation: "review",
        targetIds: ["a-concept"],
      },
      subjects,
    ),
    {
      stage: "story",
      line: "check-concept",
      index: null,
      total: null,
    },
  );
  assert.deepEqual(
    stepOf(
      { service: "quality-reviewer", operation: "review", targetIds: ["a-p1"] },
      subjects,
    ),
    {
      stage: "images",
      line: "check-picture",
      index: 1,
      total: 2,
      group: "page",
    },
  );
  assert.equal(
    stepOf(
      {
        service: "quality-reviewer",
        operation: "review",
        targetIds: ["missing"],
      },
      subjects,
    ).line,
    null,
  );
});

test("the stage indicator never moves back within a Run", () => {
  assert.equal(forwardStage(null, "r1", 1), 1);
  assert.equal(forwardStage({ runId: "r1", stage: 2 }, "r1", 0), 2);
  assert.equal(forwardStage({ runId: "r1", stage: 2 }, "r1", 3), 3);
  assert.equal(forwardStage({ runId: "r1", stage: 2 }, "r1", -1), 2);
  // A new Run starts from its own stage.
  assert.equal(forwardStage({ runId: "r1", stage: 3 }, "r2", 0), 0);
  assert.equal(forwardStage({ runId: "r1", stage: 3 }, "r2", -1), -1);
});

// From checkpoint 2b: a change whose read failed moves to the 2 s poll.
test("a failed read after a change falls back to the 2 s poll", () => {
  const state = { fallbackUntil: 0 };
  assert.equal(afterRead(state, true, 5_000), state);
  assert.deepEqual(afterRead(state, false, 5_000), {
    fallbackUntil: 5_000 + FALLBACK_MS,
  });
});

test("finished artifacts list one line each, in the order a book is made, accepted only", async () => {
  const { finishedOf } = await import("../src/project/booklets/page-progress");
  const art = (kind: string, accepted: boolean) => ({
    kind,
    acceptedRevisionId: accepted ? "rev" : null,
  });
  const subject = (
    id: string,
    kind: string,
    pageRole: string | null,
    artifacts: ReturnType<typeof art>[],
  ) => ({ id, kind, label: id, pageRole, artifacts });
  assert.deepEqual(
    finishedOf([
      subject("page-2", "page", "story", [art("page-image", true)]),
      subject("page-1", "page", "story", [art("page-image", false)]),
      subject("cover", "page", "cover", [art("page-image", true)]),
      subject("Leo", "character", null, [
        art("description", true),
        art("reference", true),
      ]),
      subject("Rex", "character", null, [art("reference", false)]),
      subject("sample", "style-sample", null, [art("reference", true)]),
      subject("book", "book", null, [
        art("book-layout", true),
        art("manuscript", true),
        art("outline", false),
        art("concept", true),
      ]),
    ]),
    [
      { line: "concept", label: null, index: null },
      { line: "manuscript", label: null, index: null },
      { line: "sample", label: null, index: null },
      { line: "layout", label: null, index: null },
      { line: "character", label: "Leo", index: null },
      { line: "cover", label: null, index: null },
      { line: "page", label: null, index: 1 },
    ],
  );
  assert.deepEqual(finishedOf([]), []);
});

test("the style line waits until the style is settled (#251)", async () => {
  const { finishedOf } = await import("../src/project/booklets/page-progress");
  const subject = (id: string, kind: string, artifact: string) => ({
    id,
    kind,
    label: id,
    pageRole: null,
    artifacts: [{ kind: artifact, acceptedRevisionId: "rev" }],
  });
  const lines = (...args: Parameters<typeof finishedOf>) =>
    finishedOf(...args).map((done) => done.line);
  const drafted = [
    subject("book", "book", "style"),
    subject("sample", "style-sample", "reference"),
  ];
  // The Manager accepted the style's text; the creator has not chosen the look yet.
  assert.deepEqual(lines(drafted), ["sample"]);
  // The first character or page picture locks the style.
  assert.deepEqual(lines(drafted, { styleLocked: true }), ["sample", "style"]);
  // A new version starts unlocked and keeps the pictures already drawn in the style.
  assert.deepEqual(
    lines([...drafted, subject("Leo", "character", "reference")]),
    ["sample", "style", "character"],
  );
});

// K1 (#64, C1, C2): the message and the offered Continue for every pause the exchange,
// its guard and the page can produce. A message that offers Continue is one the Continue
// can carry on; the others name their one next action in the text.
test("every pause code, usage reason and stop reason maps to its message and control", () => {
  const stopReasons =
    /stopRequested: z[\s\S]*?reason: z\.enum\(\[([^\]]*)\]\)/
      .exec(source("src/lib/server/booklets/documents-v2.ts"))?.[1]
      .split(",")
      .map((value) => value.trim().replaceAll('"', ""))
      .filter(Boolean) ?? [];
  assert.deepEqual(stopReasons, ["account", "run", "change"]);
  const general = { message: "general", continues: true };
  // Codes that show the general pause on purpose; a new code is in neither list and fails.
  const showsGeneral = [
    "paused",
    "usage_gate",
    "stop_requested", // its flag is gone: the book continues
    "stale_fence",
    "changed_exchange",
    "reply_too_large",
    "image_request",
    "app_error",
    "human_response",
    "uncertain",
  ];
  const keys = [
    ...pauseCodes.map((code) => code as string),
    ...usageReasons.map((reason) => `usage_gate:${reason}`),
    ...stopReasons.map((reason) => `stop_requested:${reason}`),
  ];
  const expected: Record<string, { message: string; continues: boolean }> = {
    loop_guard: { message: "no-progress", continues: true },
    "usage_gate:ai_modes_unavailable": {
      message: "ai-unavailable",
      continues: true,
    },
    "usage_gate:manager_turn_bound_reached": {
      message: "book-limit",
      continues: false,
    },
    "usage_gate:production_usage_bound_reached": {
      message: "book-limit",
      continues: false,
    },
    app_refused: { message: "step-refused", continues: true },
    invalid_request: { message: "step-refused", continues: true },
    retention_failed: { message: "picture-not-kept", continues: true },
    child_failed: { message: "provider-error", continues: true },
    step_budget: { message: "run-length", continues: true },
    stopped_step_retries_on_hold: {
      message: "retries-on-hold",
      continues: true,
    },
    // Continue is kept so a restored account, or a change that did not start, can go on.
    "stop_requested:account": { message: "account-stopped", continues: true },
    "stop_requested:change": { message: "change-starting", continues: true },
    // A cancelled Run: Continue starts a new one and clears the flag.
    "stop_requested:run": { message: "run-cancelled", continues: true },
  };
  for (const key of keys) {
    const [code, reason] = key.split(":");
    const message = pauseMessageFor({
      code,
      usageReason: code === "usage_gate" ? reason : null,
      stopReason:
        code === "stop_requested"
          ? (reason as "account" | "run" | "change")
          : null,
    });
    assert.ok(
      key in expected || showsGeneral.includes(key),
      `unmapped: ${key}`,
    );
    const want = expected[key] ?? general;
    assert.equal(message, want.message, key);
    assert.equal(continuable.includes(message), want.continues, key);
  }
  // The flag is gone (Continue, a revision or a page edit cleared it): the book continues.
  assert.equal(pauseMessageFor({ code: "stop_requested" }), "general");
  const noContinue = pauseMessages.filter(
    (message) => !continuable.includes(message),
  );
  assert.deepEqual(noContinue.sort(), ["book-limit", "step-cannot-retry"]);
});

// #64, K6: the storyboard strip shows only what the page data says.
const sample = (n: number, done: number) =>
  Array.from({ length: n }, (_, i) => ({
    done: i < done,
    assetId: i < done ? `a${i}` : null,
    source: null,
  }));
const drawing = (
  index: number | null,
  total: number | null,
  group: "style-sample" | "character" | "page" | null = "page",
  line: "picture" | "check-picture" = "picture",
) => ({ stage: "images" as const, line, index, total, group });
const states = (board: ReturnType<typeof storyboardOf>) =>
  board?.tiles.map((t) => t.state);

test("storyboard: finished, current and pending tiles of the stage", () => {
  const board = storyboardOf(
    [{ group: "page", tiles: sample(5, 2) }],
    drawing(3, 5),
    "images",
  );
  assert.deepEqual(states(board), [
    "done",
    "done",
    "current",
    "pending",
    "pending",
  ]);
  assert.equal(board?.done, 2);
  assert.equal(board?.total, 5);
  assert.equal(board?.current, 3);
  assert.equal(board?.tiles[0].assetId, "a0");
  assert.equal(board?.tiles[2].assetId, null);
});

test("storyboard: the step's group is used even when groups have equal size", () => {
  // A revision redraws page 2 of 3 while the 3 style samples are all accepted.
  const pictures = [
    { group: "style-sample" as const, tiles: sample(3, 3) },
    { group: "page" as const, tiles: sample(3, 3) },
  ];
  const board = storyboardOf(pictures, drawing(2, 3, "page"), "images");
  assert.deepEqual(states(board), ["done", "current", "done"]);
  const samples = storyboardOf(
    pictures,
    drawing(1, 3, "style-sample"),
    "images",
  );
  assert.deepEqual(states(samples), ["current", "done", "done"]);
});

test("storyboard: a picture drawn again is current, uncounted, and keeps its old one", () => {
  const board = storyboardOf(
    [{ group: "page", tiles: sample(3, 3) }],
    drawing(2, 3),
    "images",
  );
  assert.deepEqual(states(board), ["done", "current", "done"]);
  assert.equal(board?.done, 2);
  assert.equal(board?.current, 2);
  assert.equal(board?.tiles[1].assetId, "a1");
});

test("storyboard: an inherited picture keeps the production that owns it", () => {
  const board = storyboardOf(
    [
      {
        group: "page",
        tiles: [
          { done: true, assetId: "x", source: "old-production" },
          { done: false, assetId: null, source: null },
        ],
      },
    ],
    drawing(2, 2),
    "images",
  );
  assert.equal(board?.tiles[0].source, "old-production");
});

test("storyboard: a check of a picture shows the same tile as drawing it", () => {
  const pictures = [{ group: "page" as const, tiles: sample(4, 1) }];
  assert.deepEqual(
    states(
      storyboardOf(pictures, drawing(2, 4, "page", "check-picture"), "images"),
    ),
    ["done", "current", "pending", "pending"],
  );
});

test("storyboard: between steps and without an index, the next unfinished picture", () => {
  const pictures = [
    { group: "style-sample" as const, tiles: sample(3, 3) },
    { group: "page" as const, tiles: sample(5, 1) },
  ];
  const between = storyboardOf(pictures, null, "images");
  assert.equal(between?.total, 5);
  assert.equal(between?.current, null);
  const noIndex = storyboardOf(pictures, drawing(null, null), "images");
  assert.equal(noIndex?.total, 5);
  assert.equal(noIndex?.current, 2);
  assert.deepEqual(states(noIndex), [
    "done",
    "current",
    "pending",
    "pending",
    "pending",
  ]);
});

test("storyboard: an unknown total shows only the picture being drawn", () => {
  const board = storyboardOf([], drawing(null, null, null), "images");
  assert.deepEqual(states(board), ["current"]);
  assert.equal(board?.total, null);
  const known = storyboardOf([], drawing(2, 4), "images");
  assert.deepEqual(states(known), ["pending", "current", "pending", "pending"]);
  // A group that disagrees with the step's total is not guessed at.
  assert.equal(
    storyboardOf(
      [{ group: "page", tiles: sample(5, 0) }],
      drawing(1, 3),
      "images",
    )?.total,
    3,
  );
});

test("storyboard: nothing for text stages or before pictures are made", () => {
  const pictures = [{ group: "page" as const, tiles: sample(5, 5) }];
  assert.equal(storyboardOf(pictures, null, "story"), null);
  assert.equal(storyboardOf(pictures, null, "art"), null);
  assert.equal(storyboardOf(pictures, null, "layout"), null);
  assert.equal(storyboardOf([], null, "images"), null);
  assert.equal(
    storyboardOf(
      pictures,
      { stage: "story", line: "outline", index: null, total: null },
      "story",
    ),
    null,
  );
});

test("storyboard: groups come from the subjects, in step order", () => {
  const subject = (
    kind: string,
    accepted: string | null,
    artifacts = [
      {
        kind: kind === "page" ? "page-image" : "reference",
        acceptedRevisionId: accepted,
      },
    ],
  ) => ({ kind, artifacts });
  const groups = picturesOf(
    [
      subject("book", null),
      subject("style-sample", "r1"),
      subject("character", null),
      subject("location", "r2"),
      subject("page", "r3"),
      // No artifact yet, and several reference artifacts of which one is accepted.
      subject("page", null, []),
      subject("page", null, [
        { kind: "reference", acceptedRevisionId: null },
        { kind: "reference", acceptedRevisionId: "r4" },
      ]),
    ],
    (id) =>
      id === "r2"
        ? null
        : { assetId: `asset-${id}`, source: id === "r3" ? "old" : null },
  );
  assert.deepEqual(
    groups.map((g) => g.group),
    ["style-sample", "character", "page"],
  );
  assert.deepEqual(groups[1].tiles, [
    { done: false, assetId: null, source: null },
    { done: true, assetId: null, source: null },
  ]);
  assert.deepEqual(groups[2].tiles[0], {
    done: true,
    assetId: "asset-r3",
    source: "old",
  });
  assert.deepEqual(groups[2].tiles[1], {
    done: false,
    assetId: null,
    source: null,
  });
  assert.equal(groups[2].tiles[2].assetId, "asset-r4");
});

test("a pause the Manager chose after the book used all its text calls is the book's limit", () => {
  // Staging 2026-12-22: Continue only paused again, so the page offers finishing instead.
  assert.equal(
    pauseMessageFor({ code: "paused", textSpent: true }),
    "book-limit",
  );
  assert.equal(pauseMessageFor({ code: "paused" }), "general");
  // Anything that takes precedence over a Manager pause still does.
  assert.equal(
    pauseMessageFor({
      code: "stop_requested",
      stopReason: "run",
      textSpent: true,
    }),
    "run-cancelled",
  );
  assert.equal(
    pauseMessageFor({ code: "step_budget", textSpent: true }),
    "run-length",
  );
});
