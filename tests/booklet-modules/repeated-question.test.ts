/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  recordAnswers,
  updatedFinishChoice,
} from "../../src/lib/server/booklets/exchange-v2";
import {
  answeredIdRefusal,
  checkpointAfterFinish,
  earlierAnswerRefusal,
  finishCheckpointRefusal,
  guardMain,
  repeatedQuestionRefusal,
  repeatsAnswered,
  repeatsAnsweredId,
  repeatsEarlierAnswer,
  shownHashOf,
  turnHashOf,
} from "../../src/lib/server/booklets/guard-v2";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";
import { fingerprint } from "../../src/lib/server/foundation/canonical";

// Staging journey 5 (2026-12-20): the decision carrying the creator's answer asked the same
// story checkpoint again. Only an identical repeat of the answered question is refused.

const question = (
  id: string | undefined,
  options = ["continue", "finish"],
  prompt = "Carry on?",
  kind = "single",
) => ({
  type: "question",
  ...(id ? { id } : {}),
  kind,
  prompt,
  options: options.map((o) => ({ id: o, label: "L " + o })),
  freeText: true,
});
const request = (...parts: object[]) => ({
  question: "q",
  targets: [],
  responseContract: { mode: "raw-v1" },
  presentation: { version: 1, cards: [] },
  turn: { version: 1, parts: [{ type: "prose", text: "So far." }, ...parts] },
});
const reply = (choices: string[], text = "") =>
  JSON.stringify({ version: 1, kind: "answer", choices, text });
const answered = (part: object, response: unknown = reply(["continue"])) => ({
  requestId: "r1",
  part,
  response,
});

test("an identical repeat of the answered question is recognised", () => {
  const asked = question("story-checkpoint");
  // Wording, labels and other parts are ignored.
  assert.equal(
    repeatsAnswered(
      answered(asked),
      request(question("story-checkpoint", undefined, "Shall we go on?")),
    ),
    true,
  );
  // The response may be stored as an object too.
  assert.equal(
    repeatsAnswered(
      answered(asked, { kind: "answer", choices: [], text: "go on" }),
      request(asked),
    ),
    true,
  );
  // A question without an ID is identified by its exact prompt.
  const free = question(undefined, [], "Who is it for?", "text");
  assert.equal(repeatsAnswered(answered(free), request(free)), true);
  assert.equal(
    repeatsAnswered(
      answered(free),
      request(question(undefined, [], "Who is the book for?", "text")),
    ),
    false,
  );
  // Several questions compare as a set.
  const a = question("a"),
    b = question("b", ["x", "y"]);
  const both = {
    requestId: "r1",
    part: a,
    questions: [a, b],
    response: JSON.stringify({
      kind: "answers",
      items: [
        { id: "a", reply: { kind: "answer", choices: ["continue"], text: "" } },
        { id: "b", reply: { kind: "answer", choices: ["x"], text: "" } },
      ],
    }),
  };
  assert.equal(repeatsAnswered(both, request(b, a)), true);
  assert.equal(repeatsAnswered(both, request(a)), false);
});

test("a different question, a later one or another kind of reply is not refused", () => {
  const asked = question("story-checkpoint");
  const same = request(asked);
  // Another ID, other or reordered options, another kind.
  for (const other of [
    question("next"),
    question("story-checkpoint", ["continue", "finish", "change"]),
    question("story-checkpoint", ["finish", "continue"]),
    question("story-checkpoint", undefined, undefined, "multiple"),
  ])
    assert.equal(repeatsAnswered(answered(asked), request(other)), false);
  // Not answered yet, already acted on, or a change the app started.
  assert.equal(repeatsAnswered({ requestId: "r1", part: asked }, same), false);
  assert.equal(
    repeatsAnswered({ ...answered(asked), acted: true }, same),
    false,
  );
  assert.equal(
    repeatsAnswered(
      { ...answered(asked), change: { category: "story", subjects: [] } },
      same,
    ),
    false,
  );
  // An empty answer, an approval reply or an unreadable one.
  assert.equal(repeatsAnswered(answered(asked, reply([])), same), false);
  assert.equal(
    repeatsAnswered(answered(asked, JSON.stringify({ kind: "approve" })), same),
    false,
  );
  assert.equal(repeatsAnswered(answered(asked, "Yes, keep it."), same), false);
  // An approval or styles turn is never compared.
  assert.equal(
    repeatsAnswered(
      answered({ type: "approval", target: {}, subject: "the story" }),
      request({ type: "approval", target: {}, subject: "the story" }),
    ),
    false,
  );
  assert.equal(repeatsAnswered(null, same), false);
});

test("the guard refuses the repeat with its reason, and pauses when it is sent again", () => {
  const asked = question("story-checkpoint");
  const decision = {
    action: "request_human",
    request_json: JSON.stringify(request(asked)),
    reason: "r",
  };
  const context = (checkpoint: object) => ({
    checkpoint,
    checkpointVersion: 1,
    fence: 1,
  });
  const first = guardMain(
    context({ humanInteraction: answered(asked) }),
    decision,
  );
  assert.equal(first.action, "rejected");
  assert.equal(first.reason, repeatedQuestionRefusal);
  const pending = first.checkpoint.state.pending as { requestHash: string };
  const second = guardMain(
    context({
      humanInteraction: answered(asked),
      lastResult: {
        refused: true,
        action: "request_human",
        requestHash: pending.requestHash,
      },
    }),
    decision,
  );
  assert.equal(second.action, "pause");
  assert.equal(second.code, "app_refused");
});

// The full journey trace: the checkpoint was also asked again later, after style work, with
// an unchanged synopsis. The answered list now names each question and keeps the turn's hash.
test("answered entries carry the question ID, and a plain answer keeps its turn's hash", () => {
  const asked = question("story-checkpoint");
  const shown = {
    type: "synopsis",
    target: { artifactId: "concept", revisionId: "rev-1", contentHash: "h1" },
    title: "T",
    body: "B",
  };
  const turnHash = turnHashOf(request(shown, asked))!;
  // The same filled parts hash the same on every ask; another revision does not.
  assert.equal(turnHashOf(request(shown, asked)), turnHash);
  assert.notEqual(
    turnHashOf(
      request(
        { ...shown, target: { ...shown.target, revisionId: "rev-2" } },
        asked,
      ),
    ),
    turnHash,
  );
  const shownHash = shownHashOf(request(shown, asked));
  // The shown work is the sorted list of shown revisions.
  assert.equal(shownHash, fingerprint(["rev-1"]));
  assert.equal(shownHashOf(request(asked)), fingerprint([]));
  const interaction = { requestId: "r1", part: asked, turnHash, shownHash };
  const [entry] = recordAnswers([], interaction, reply(["continue"]));
  assert.deepEqual(entry, {
    requestId: "r1",
    prompt: "Carry on?",
    choices: ["continue"],
    labels: ["L continue"],
    text: "",
    id: "story-checkpoint",
    turnHash,
    shownHash,
  });
  // A change the app started, or an empty answer, keeps no hash; the ID stays.
  const [changed] = recordAnswers(
    [],
    { ...interaction, change: { category: "story", subjects: [] } },
    reply(["continue"], "Make it rain"),
  );
  assert.equal(changed.turnHash, undefined);
  assert.equal(changed.shownHash, undefined);
  assert.equal(changed.id, "story-checkpoint");
  assert.equal(
    recordAnswers([], interaction, reply([]))[0].turnHash,
    undefined,
  );
  // The Manager's view keeps the ID and hides the hash.
  const seen = managerView({ checkpoint: { answered: [entry] } }).checkpoint;
  assert.deepEqual(seen.answered, [
    {
      requestId: "r1",
      prompt: "Carry on?",
      choices: ["continue"],
      labels: ["L continue"],
      text: "",
      id: "story-checkpoint",
    },
  ]);
});

test("an exact later repeat of an answered turn is refused, with its answer", () => {
  const asked = question("story-checkpoint");
  const same = request(asked);
  const answered = [
    {
      requestId: "r0",
      prompt: "Carry on?",
      choices: ["continue"],
      text: "",
      turnHash: turnHashOf(same),
    },
  ];
  // Answered and acted on long ago; another question is open now.
  const open = { requestId: "r5", part: question("style"), acted: true };
  const hit = repeatsEarlierAnswer(answered, open, same);
  assert.equal(hit?.requestId, "r0");
  assert.equal(
    earlierAnswerRefusal(hit!),
    "The creator already answered this exact question (answer: continue). Nothing it shows has changed: do not ask it again; carry on from that answer.",
  );
  assert.match(earlierAnswerRefusal({ choices: [] }), /\(answer: typed text\)/);
  // Reworded, or showing something else: not the same turn.
  assert.equal(
    repeatsEarlierAnswer(
      answered,
      open,
      request(question("story-checkpoint", undefined, "Go on?")),
    ),
    null,
  );
  // An entry whose question then started a change is not compared.
  assert.equal(
    repeatsEarlierAnswer(
      answered,
      { requestId: "r0", change: { category: "story", subjects: [] } },
      same,
    ),
    null,
  );
  // Through the guard: refused, then a pause when sent again unchanged.
  const decision = {
    action: "request_human",
    request_json: JSON.stringify(same),
    reason: "r",
  };
  const first = guardMain(
    {
      checkpoint: { answered, humanInteraction: open },
      checkpointVersion: 1,
      fence: 1,
    },
    decision,
  );
  assert.equal(first.action, "rejected");
  assert.match(first.reason, /already answered this exact question/);
});

// A paid replay of the revised prompt re-asked the story checkpoint, reworded, after it was
// acted on: the same question ID offering the options already chosen from is refused.
test("the same question ID asked again later is refused while it offers the chosen options", () => {
  const reworded = request(
    question("story-checkpoint", ["continue", "finish"], "Shall we go on?"),
  );
  const entry = {
    requestId: "r0",
    prompt: "Carry on?",
    choices: ["continue"],
    text: "",
    id: "story-checkpoint",
    turnHash: "0".repeat(64),
    shownHash: shownHashOf(reworded),
  };
  const open = { requestId: "r5", part: question("style"), acted: true };
  const hit = repeatsAnsweredId([entry], open, reworded);
  assert.deepEqual(hit, { id: "story-checkpoint", choices: ["continue"] });
  assert.equal(
    answeredIdRefusal(hit!),
    'The creator already answered question "story-checkpoint" (answer: continue). Nothing it shows has changed: do not ask it again; carry on from that answer.',
  );
  // The shown work: the same revision is refused, another revision passes.
  const story = (revisionId: string) => ({
    type: "synopsis",
    target: { artifactId: "story", revisionId, contentHash: "h" },
    title: "T",
    body: "B",
  });
  const showing = (revisionId: string) =>
    request(story(revisionId), question("story-checkpoint"));
  const shownEntry = { ...entry, shownHash: shownHashOf(showing("rev-1")) };
  assert.notEqual(
    repeatsAnsweredId([shownEntry], open, showing("rev-1")),
    null,
  );
  assert.equal(repeatsAnsweredId([shownEntry], open, showing("rev-2")), null);
  assert.equal(repeatsAnsweredId([entry], open, showing("rev-1")), null);
  // An entry recorded without the shown work's hash never matches.
  const { shownHash: _shown, ...unshown } = entry;
  void _shown;
  assert.equal(repeatsAnsweredId([unshown], open, reworded), null);
  // A new ID passes.
  assert.equal(
    repeatsAnsweredId([entry], open, request(question("story-checkpoint-2"))),
    null,
  );
  // A typed-text-only answer never blocks.
  assert.equal(
    repeatsAnsweredId(
      [{ ...entry, choices: [], text: "go on" }],
      open,
      reworded,
    ),
    null,
  );
  // The chosen option is no longer offered.
  assert.equal(
    repeatsAnsweredId(
      [entry],
      open,
      request(question("story-checkpoint", ["finish", "change"])),
    ),
    null,
  );
  // An answer that started a change: no turn hash, or the current changed interaction.
  const { turnHash: _hash, ...withoutHash } = entry;
  void _hash;
  assert.equal(repeatsAnsweredId([withoutHash], open, reworded), null);
  assert.equal(
    repeatsAnsweredId(
      [entry],
      { requestId: "r0", change: { category: "story", subjects: [] } },
      reworded,
    ),
    null,
  );
  // Through the guard.
  const step = guardMain(
    {
      checkpoint: { answered: [entry], humanInteraction: open },
      checkpointVersion: 1,
      fence: 1,
    },
    {
      action: "request_human",
      request_json: JSON.stringify(reworded),
      reason: "r",
    },
  );
  assert.equal(step.action, "rejected");
  assert.match(step.reason, /already answered question "story-checkpoint"/);
});

test("a corrections question is asked again until its version is kept, and always alone (#251, decision 3)", async () => {
  const { consumeSuccess, withGuardOptions } =
    await import("../../src/lib/server/booklets/guard-v2");
  const guard = (context: any, decision: any) =>
    withGuardOptions({ batchedQuestions: true }, () =>
      guardMain(context, decision),
    );
  const ask = (revisionId: string, extra: any = {}, more: any[] = []) => ({
    question: "Keep it?",
    targets: [],
    responseContract: { mode: "raw-v1" },
    presentation: { version: 1, cards: [] },
    turn: {
      version: 1,
      parts: [
        {
          type: "overview",
          target: { artifactId: "page-3-spec", revisionId },
          title: "Page 3",
          facts: [{ label: "Still wrong", value: "The bell comes early." }],
        },
        {
          type: "question",
          id: "corrections",
          kind: "single",
          prompt: "Keep it?",
          options: [
            { id: "keep", label: "Keep" },
            { id: "change", label: "Change" },
          ],
          freeText: true,
          ...extra,
        },
        ...more,
      ],
    },
  });
  const step = (
    choices: string[],
    text: string,
    kept: any[],
    request: any,
    acted = false,
  ) => {
    const response = JSON.stringify({
      version: 1,
      kind: "answer",
      choices,
      text,
    });
    const state = consumeSuccess(
      {},
      "request_human",
      ask("rev-1"),
      { requestId: "ask-1" },
      {},
    ) as any;
    state.humanInteraction.response = response;
    state.answered = recordAnswers([], state.humanInteraction, response);
    state.kept = kept;
    if (acted) state.humanInteraction.acted = true;
    return guard(
      {
        productionId: "p",
        fence: 1,
        checkpointVersion: 1,
        checkpoint: state,
        usage: { canDispatch: true },
        work: [],
        corrections: [],
      } as any,
      {
        action: "request_human",
        request_json: JSON.stringify(request),
        reason: "Ask.",
      } as any,
    );
  };
  const kept = [{ artifactId: "page-3-spec", revisionId: "rev-1" }];
  const again = ask("rev-1", { prompt: "It cannot change here. Keep it?" });
  // "Change" that could not be made, typed words, and "keep, but...": asked again.
  for (const [choices, text] of [
    [["change"], ""],
    [[], "a red hat"],
    [["keep"], "but a red hat"],
  ] as const)
    assert.equal(
      step([...choices], text, [], again).action,
      "request_human",
      JSON.stringify([choices, text]),
    );
  // Kept: not asked again for that version, but for another one.
  assert.equal(step(["keep"], "", kept, again).action, "rejected");
  assert.equal(step(["keep"], "", kept, ask("rev-2")).action, "request_human");
  // Once reviewed again with a finding still standing, it is asked again.
  assert.equal(step(["keep"], "", kept, again, true).action, "request_human");
  // Asking again ends the earlier keep, so a later "change" is not overruled by it.
  const asking = (id: string, revisionId: string) =>
    consumeSuccess(
      { kept: [...kept, { artifactId: "other", revisionId: "rev-9" }] },
      "request_human",
      ask(revisionId, { id }),
      { requestId: "ask-2" },
      {},
    ).kept;
  assert.deepEqual(asking("corrections", "rev-1"), [
    { artifactId: "other", revisionId: "rev-9" },
  ]);
  assert.equal((asking("corrections", "rev-2") as any[]).length, 2);
  assert.equal((asking("story", "rev-1") as any[]).length, 2);
  // Asking settles the used-up refusals that led to it, and no others.
  const other = { action: "begin_work", note: "Send a callId." };
  const usedUp = {
    action: "begin_work",
    note: "Ask the creator what to do with this item: used up.",
  };
  const after = (id: string) =>
    consumeSuccess(
      { refusals: [usedUp, other] },
      "request_human",
      ask("rev-1", { id }),
      { requestId: "ask-3" },
      {},
    ).refusals;
  assert.deepEqual(after("corrections"), [other]);
  assert.deepEqual(after("story"), [usedUp, other]);
  // "Keep" needs exactly one version shown, or it would be lost.
  const none = ask("rev-1");
  none.turn.parts.shift();
  const two = ask("rev-1");
  two.turn.parts.unshift(ask("rev-2").turn.parts[0]);
  for (const unclear of [none, two]) {
    const refused = step(["change"], "", [], unclear);
    assert.equal(refused.action, "rejected");
    assert.match(refused.reason, /exactly one version/);
  }
  // The very same turn too: the same change may be refused twice.
  assert.equal(step(["change"], "", [], ask("rev-1")).action, "request_human");
  // After "keep", an unsafe finding still asks what to change.
  assert.equal(
    step(
      ["keep"],
      "",
      kept,
      ask("rev-1", {
        kind: "text",
        options: [],
        prompt: "What should change?",
      }),
    ).action,
    "request_human",
  );
  const mixed = step(
    ["change"],
    "",
    [],
    ask("rev-1", {}, [
      {
        type: "question",
        id: "b",
        kind: "text",
        prompt: "B?",
        options: [],
        freeText: true,
      },
    ]),
  );
  assert.equal(mixed.action, "rejected");
  assert.match(mixed.reason, /alone in its turn/);
});

test("words typed at a corrections question are a change, unless it is kept (#251)", async () => {
  const { typedChange } =
    await import("../../src/project/booklets/turn-contract");
  const question = (id: string, options: string[]): any => ({
    type: "question",
    id,
    options: options.map((o) => ({ id: o, label: o })),
  });
  const reply = (choices: string[], text: string): any => ({
    version: 1,
    kind: "answer",
    choices,
    text,
  });
  const chips = question("corrections", ["keep", "change"]);
  assert.equal(typedChange(chips, reply([], "a red hat")), true);
  assert.equal(typedChange(chips, reply(["change"], "a red hat")), true);
  assert.equal(typedChange(chips, reply(["change"], "")), false);
  assert.equal(typedChange(chips, reply(["keep"], "thanks")), false);
  assert.equal(
    typedChange(question("corrections", []), reply([], "a red hat")),
    true,
  );
  // Every other question is as before.
  const other = question("story", ["continue", "finish"]);
  assert.equal(typedChange(other, reply([], "a red hat")), true);
  assert.equal(typedChange(other, reply(["continue"], "a red hat")), false);
  assert.equal(typedChange(question("name", []), reply([], "Nour")), false);
  assert.equal(typedChange(null, reply([], "Nour")), false);
  assert.equal(
    typedChange(
      { type: "approval" } as any,
      { version: 1, kind: "changes" } as any,
    ),
    true,
  );
});

test("after finish on a checkpoint, later checkpoints are refused while corrections and brief questions stay allowed (#271)", () => {
  const finished = [
    {
      requestId: "r-story",
      id: "story",
      prompt: "Does the story look right?",
      choices: ["finish"],
      text: "",
    },
    {
      requestId: "r-corr",
      id: "corrections",
      prompt: "Keep or change?",
      choices: ["keep"],
      text: "",
    },
  ];
  // Style and characters checkpoints are blocked after "finish" on story.
  const styleHit = checkpointAfterFinish(finished, request(question("style")));
  assert.deepEqual(styleHit, { id: "style", from: "story" });
  assert.match(
    finishCheckpointRefusal(styleHit!),
    /^Continue without asking the "style" checkpoint: the creator chose "Make the rest without asking me" \(finish\) at "story"\./,
  );
  assert.deepEqual(
    checkpointAfterFinish(finished, request(question("characters"))),
    { id: "characters", from: "story" },
  );
  // Multi-sample styles part (no question id) is blocked after "finish".
  const stylesTurn = {
    version: 1,
    parts: [
      {
        type: "styles",
        prompt: "Pick a style",
        options: [
          {
            id: "s1",
            label: "One",
            target: { artifactId: "a", revisionId: "r", contentHash: "h" },
            assetId: "asset-1",
          },
          {
            id: "s2",
            label: "Two",
            target: { artifactId: "a", revisionId: "r", contentHash: "h" },
            assetId: "asset-2",
          },
        ],
      },
    ],
  };
  assert.deepEqual(checkpointAfterFinish(finished, { turn: stylesTurn }), {
    id: "styles",
    from: "story",
  });
  // Missing-fact brief questions and corrections remain allowed.
  assert.equal(
    checkpointAfterFinish(finished, request(question("audience"))),
    null,
  );
  assert.equal(
    checkpointAfterFinish(
      finished,
      request(question("corrections", ["keep", "change"])),
    ),
    null,
  );
  // An answer that started a creator change does not count as "finish", and a later
  // creator change clears an earlier "finish" so changed work can be shown again.
  assert.equal(
    checkpointAfterFinish(
      [{ ...finished[0], change: true }],
      request(question("style")),
    ),
    null,
  );
  assert.equal(
    checkpointAfterFinish(
      [
        finished[0],
        {
          requestId: "r-change",
          id: "corrections",
          prompt: "Change it",
          choices: ["change"],
          text: "make Sam bigger",
          change: true,
        },
      ],
      request(question("style")),
    ),
    null,
  );
  assert.equal(
    checkpointAfterFinish([finished[0]], { turn: stylesTurn }, null),
    null,
  );
  // Whole-book persistence: updatedFinishChoice keeps "finish" across plain answers
  // even after it leaves the 6-answer rolling window, and clears on a creator change.
  const finishStored = updatedFinishChoice(
    undefined,
    { requestId: "r-story", part: question("story") },
    { kind: "answer", choices: ["finish"], text: "" },
  );
  assert.deepEqual(finishStored, { from: "story", requestId: "r-story" });
  const evictedAnswered = Array.from({ length: 8 }, (_, i) => ({
    requestId: `r-brief-${i}`,
    id: `brief-${i}`,
    prompt: "p",
    choices: ["ok"],
    text: "",
  }));
  assert.deepEqual(
    checkpointAfterFinish(
      evictedAnswered,
      request(question("characters")),
      finishStored,
    ),
    { id: "characters", from: "story" },
  );
  assert.equal(
    updatedFinishChoice(
      finishStored,
      { requestId: "r-later-brief", part: question("audience") },
      { kind: "answer", choices: ["6-8"], text: "" },
    ),
    undefined,
  );
  assert.equal(
    updatedFinishChoice(
      finishStored,
      {
        requestId: "r-later-change",
        part: question("corrections", ["keep", "change"]),
        change: { requested: true },
      },
      { kind: "answer", choices: ["change"], text: "redraw Mira" },
    ),
    null,
  );
  // Through guardMain: rejected with the clear reason for both checkpoints and styles.
  const res = guardMain(
    {
      checkpoint: { answered: evictedAnswered, finish: finishStored },
      checkpointVersion: 1,
      fence: 1,
    },
    {
      action: "request_human",
      request_json: JSON.stringify(request(question("characters"))),
      reason: "r",
    },
  );
  assert.equal(res.action, "rejected");
  assert.match(
    res.reason,
    /^Continue without asking the "characters" checkpoint/,
  );
  const stylesRes = guardMain(
    {
      checkpoint: { answered: evictedAnswered, finish: finishStored },
      checkpointVersion: 1,
      fence: 1,
    },
    {
      action: "request_human",
      request_json: JSON.stringify({
        turn: stylesTurn,
        presentation: { version: 1, cards: [] },
      }),
      reason: "r",
    },
  );
  assert.equal(stylesRes.action, "rejected");
  assert.match(
    stylesRes.reason,
    /^Continue without asking the "styles" checkpoint/,
  );
  // Cleared finish allows showing checkpoints again.
  const afterChange = guardMain(
    {
      checkpoint: { answered: finished, finish: null },
      checkpointVersion: 1,
      fence: 1,
    },
    {
      action: "request_human",
      request_json: JSON.stringify(request(question("style"))),
      reason: "r",
    },
  );
  assert.notEqual(afterChange.action, "rejected");
});
