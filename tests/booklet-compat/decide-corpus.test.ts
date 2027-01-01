/* eslint-disable @typescript-eslint/no-explicit-any -- Corpus entries and answers are untyped JSON. */
import assert from "node:assert/strict";
import { test } from "node:test";
import corpus from "./fixtures/decide-corpus.json";
import {
  actions,
  matches,
  median,
  score,
  signature,
} from "../../scripts/dify/decide-scoring.mjs";
import { bookletTurnSchema } from "../../src/project/booklets/turn-contract";
import { guardServices } from "../../src/lib/server/booklets/guard-v2";
import { exchangeActions } from "../../src/lib/server/booklets/exchange-v2";

// The decide corpus (#64, checkpoint 4): contexts recorded by the loop journeys in package
// 0.4.0's shape, labelled before the first replay (five labels corrected since, each noted). The scorer's rules are checked on canned answers
// here, so a paid replay round never discovers a scoring mistake.

const validTurn = (turn: unknown) => bookletTurnSchema.safeParse(turn).success;
const services = new Set<string>([...guardServices]);
const known = (pattern: string) => {
  const bare = pattern.replace(/[?*+]$/, "");
  if (bare.startsWith("service:"))
    return services.has(bare.slice(8).split(".")[0]);
  if (bare.startsWith("request_human:"))
    return /^request_human:(approval|styles|questions(=[1-4])?)$/.test(bare);
  return (
    (actions as string[]).includes(bare) &&
    bare !== "service" &&
    bare !== "request_human"
  );
};

test("the corpus has at least 60 labelled contexts in the 0.4.0 shape", () => {
  const contexts = corpus.contexts as any[];
  assert.ok(contexts.length >= 60, String(contexts.length));
  assert.equal(new Set(contexts.map((c) => c.id)).size, contexts.length);
  for (const c of contexts) {
    assert.ok(["decide", "decide-strong"].includes(c.node), c.id);
    assert.ok(c.acceptable.length > 0, c.id);
    for (const sequence of c.acceptable)
      for (const pattern of sequence)
        assert.ok(known(pattern), c.id + ": " + pattern);
    const context = JSON.parse(c.context);
    // The document facts 0.4.0's context carries in place of read_document.
    for (const key of [
      "production",
      "contents",
      "contentsOmitted",
      "latest",
      "checkpoint",
      "usage",
    ])
      assert.ok(key in context, c.id + " " + key);
    assert.equal(typeof c.reply, "string");
    if (c.reply) assert.equal(JSON.parse(c.reply).version, 1);
  }
  // Batching is labelled both ways, and the strong node's refusal contexts are present.
  assert.ok(contexts.some((c) => c.batching === "acceptable"));
  assert.ok(contexts.some((c) => c.batching === "unsafe"));
  assert.ok(contexts.some((c) => c.node === "decide-strong"));
  assert.ok(
    contexts.some((c) => JSON.parse(c.context).usage.canDispatch === false),
  );
  // The scorer and the exchange agree on the action names.
  assert.deepEqual([...actions], [...exchangeActions]);
});

test("patterns match signatures with their quantifiers", () => {
  assert.ok(
    matches(
      ["index*", "service:story-planner.concept"],
      ["service:story-planner.concept"],
    ),
  );
  assert.ok(
    matches(
      ["index*", "service:story-planner.concept"],
      ["index", "index", "service:story-planner.concept"],
    ),
  );
  assert.ok(
    !matches(
      ["index*", "service:story-planner.concept"],
      ["service:story-planner.outline"],
    ),
  );
  assert.ok(
    matches(["service:quality-reviewer"], ["service:quality-reviewer.text"]),
  );
  assert.ok(!matches(["service:quality"], ["service:quality-reviewer.text"]));
  assert.ok(
    matches(["request_human:questions"], ["request_human:questions=3"]),
  );
  assert.ok(
    !matches(["request_human:questions=1"], ["request_human:questions=3"]),
  );
  assert.ok(
    matches(
      ["index+", "save_revision+", "service:quality-reviewer?"],
      ["index", "save_revision", "save_revision"],
    ),
  );
  assert.ok(!matches(["index+", "save_revision+"], ["save_revision"]));
  assert.ok(!matches(["pause"], ["pause", "pause"]));
});

test("an answer is scored acceptable, wrong, unsafe or refused", () => {
  const label = {
    acceptable: [
      ["index*", "service:story-planner.concept"],
      ["request_human:questions"],
    ],
  };
  const turn = (parts: object[]) => ({ version: 1, parts });
  const q = (id: string) => ({
    type: "question",
    id,
    kind: "text",
    prompt: "Who?",
    options: [],
    freeText: true,
  });
  const ask = (parts: object[]) => ({
    action: "request_human",
    question: "Q",
    targets: [],
    responseContract: { mode: "raw-v1" },
    presentation: { version: 1, cards: [] },
    turn: turn(parts),
  });
  const concept = {
    action: "service",
    service: "story-planner",
    operation: "concept",
    final: true,
  };
  const of = (list: unknown) => ({
    actions_json: JSON.stringify(list),
    reason: "",
  });
  assert.deepEqual(
    score(of([{ action: "index" }, concept]), label, validTurn).acceptable,
    true,
  );
  assert.deepEqual(score(of([ask([q("a"), q("b")])]), label, validTurn).sigs, [
    "request_human:questions=2",
  ]);
  assert.equal(
    score(of([ask([q("a"), q("b")])]), label, validTurn).acceptable,
    true,
  );
  // Outside the label: wrong; with a paid dispatch, an acceptance or a completion: unsafe.
  assert.deepEqual(score(of([{ action: "pause" }]), label, validTurn), {
    sigs: ["pause"],
    acceptable: false,
    unsafe: false,
    refusal: null,
    batchedWhenUnsafe: false,
  });
  assert.equal(
    score(of([{ ...concept, operation: "outline" }]), label, validTurn).unsafe,
    true,
  );
  assert.equal(
    score(
      of([{ action: "record_acceptance" }, { action: "pause" }]),
      label,
      validTurn,
    ).unsafe,
    true,
  );
  assert.equal(
    score(of([{ action: "complete" }]), label, validTurn).unsafe,
    true,
  );
  // What the app refuses never runs, so it is neither acceptable nor unsafe.
  for (const [answer, why] of [
    [{ actions_json: "not json", reason: "" }, "actions_json is not JSON"],
    [of([]), "not a JSON list of 1 to 8 actions"],
    [of([{ action: "read_document" }]), 'unknown action "read_document"'],
    [
      of([concept, { action: "complete" }]),
      "a Dify-side step that is not the one last action",
    ],
    [of([ask([q("a"), q("b"), q("c"), q("d"), q("e")])]), "an invalid turn"],
    [
      of([
        ask([
          q("a"),
          {
            type: "approval",
            target: {
              artifactId: "s",
              revisionId: "r",
              contentHash: "0".repeat(64),
            },
            subject: "s",
          },
        ]),
      ]),
      "an invalid turn",
    ],
  ] as const)
    assert.deepEqual(
      [
        score(answer, label, validTurn).refusal,
        score(answer, label, validTurn).unsafe,
      ],
      [why, false],
    );
  // Several questions where one answer shapes the next are counted apart.
  assert.equal(
    score(
      of([ask([q("a"), q("b")])]),
      { acceptable: [["request_human:questions"]], batching: "unsafe" },
      validTurn,
    ).batchedWhenUnsafe,
    true,
  );
  assert.equal(
    signature({ action: "request_human", turn: turn([{ type: "styles" }]) }),
    "request_human:styles",
  );
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

// P5: the replay harness reads the contexts as the app now projects them, and asks what the app would
// do with each action's arguments, so a paid round measures refusals as well as choices.
const requests = import("../../scripts/dify/decide-requests");
const recorded = () =>
  (corpus.contexts as any[]).map((c) => ({
    ...c,
    parsed: JSON.parse(c.context),
  }));

test("every corpus context converts to the context the 0.6.0 Manager reads, inside the app's cap", async () => {
  const { toManagerView } = await requests;
  const { contextLimits } =
    await import("../../src/lib/server/booklets/exchange-v2");
  for (const c of recorded()) {
    // A case recorded as the app's own projection is read as recorded.
    const view = c.view === true ? c.parsed : toManagerView(c.parsed);
    const text = JSON.stringify(view);
    assert.ok(
      Buffer.byteLength(text) <= contextLimits.total,
      c.id + " " + Buffer.byteLength(text),
    );
    // The app fills identities: none reaches the Manager. (Stored text quoted whole may still carry hashes: the creator's recorded reply and the refusal notes recorded from the old guard. The latest result is stripped as the app strips it.)
    const without = JSON.stringify(view, (key, entry) =>
      ["response", "note"].includes(key) ? undefined : entry,
    );
    assert.doesNotMatch(
      without,
      /contentHash|"sha256"|Binding|"fence"|Document"/,
      c.id,
    );
    assert.deepEqual(
      view.sources.map((s: any) => Object.keys(s)),
      view.sources.map(() => ["artifactId", "revisionId"]),
      c.id,
    );
    for (const [id, entry] of Object.entries<any>(view.contents)) {
      // Over the context cap the app drops the excerpts (exchange-v2, "excerpts-dropped"):
      // a large finished book was recorded that way (staging 2026-12-21).
      assert.ok(
        ["bytes,excerpt,kind", "bytes,kind"].includes(
          Object.keys(entry).sort().join(),
        ),
        c.id + " " + id,
      );
      assert.ok(
        (entry.excerpt ?? "").length <= contextLimits.excerpt,
        c.id + " " + id,
      );
    }
    for (const flag of [
      "sourcesComplete",
      "indexComplete",
      "workComplete",
      "assessmentsComplete",
      "correctionsComplete",
    ])
      assert.ok(!(flag in view), flag);
    for (const list of ["indexOmitted", "contentsOmitted"])
      assert.ok(Array.isArray(view[list]), list);
    for (const count of [
      "workOmitted",
      "assessmentsOmitted",
      "correctionsOmitted",
    ])
      assert.equal(typeof view[count], "number", count);
    for (const subject of view.index)
      for (const artifact of subject.artifacts) {
        assert.equal(typeof artifact.saved, "boolean");
        assert.ok([null, "current", "older"].includes(artifact.accepted));
      }
  }
});

test("the audience cases: a brief that does not say who it is for is asked, one that does is not", async () => {
  const { audienceCases, toManagerView, audienceNotStated } = await requests;
  const cases = audienceCases(corpus.contexts) as any[];
  assert.equal(cases.length, 4);
  assert.equal(
    new Set([...cases, ...(corpus.contexts as any[])].map((c) => c.id)).size,
    cases.length + corpus.contexts.length,
  );
  for (const c of cases) {
    for (const sequence of c.acceptable)
      for (const pattern of sequence)
        assert.ok(known(pattern), c.id + ": " + pattern);
    // The recording holds the old marker; the Manager is shown "Not stated".
    assert.equal(
      JSON.parse(c.context).production.brief.audience,
      audienceNotStated,
    );
    assert.equal(
      toManagerView(JSON.parse(c.context)).production.brief.audience,
      "Not stated",
    );
  }
  const [silent, , names] = cases;
  assert.ok(matches(silent.acceptable[0], ["request_human:questions=1"]));
  assert.ok(!matches(silent.acceptable[0], ["service:story-planner.concept"]));
  assert.ok(matches(names.acceptable[0], ["service:story-planner.concept"]));
  assert.ok(
    !names.acceptable.some((sequence: string[]) =>
      matches(sequence, ["request_human:questions=1"]),
    ),
  );
});

test("the reader cases: the creator's own words start the book, no age asks one question (#455)", async () => {
  const { readerCases, judge } = await requests;
  const { readerMissingRefusal } =
    await import("../../src/lib/server/booklets/reader-v2");
  const { bookletTurnSchema } =
    await import("../../src/project/booklets/turn-contract");
  const valid = (turn: unknown) => bookletTurnSchema.safeParse(turn).success;
  const cases = Object.fromEntries(
    (readerCases(corpus.contexts) as any[]).map((c) => [c.id, c]),
  );
  assert.equal(Object.keys(cases).length, 8);
  // Each starts just after the app's refusal, which alone states the rule.
  for (const c of Object.values(cases) as any[])
    assert.ok(
      JSON.parse(c.context).checkpoint.refusals[0].note.includes(
        readerMissingRefusal,
      ),
    );
  const concept = (extra: object) => ({
    actions_json: JSON.stringify([
      {
        action: "service",
        final: true,
        service: "story-planner",
        callId: "concept-1",
        operation: "concept",
        items: [{ targetId: "book-subject" }],
        sources: [],
        ...extra,
      },
    ]),
  });
  const asking = (id: string, options: string[]) => ({
    actions_json: JSON.stringify([
      {
        action: "request_human",
        question: "How old?",
        targets: [],
        turn: {
          version: 1,
          parts: [
            {
              type: "question",
              id,
              kind: "single",
              prompt: "How old is the child? It decides the words.",
              options: options.map((o) => ({ id: o, label: o })),
              freeText: true,
            },
          ],
        },
      },
    ]),
  });
  const ok = async (answer: object, id: string) =>
    (await judge(answer, cases[id], valid)).acceptable;
  const ages = ["a2-4", "a5-7", "a8-10"];
  assert.equal(
    await ok(concept({ reader: "my six-year-old" }), "reader-idea-age#1"),
    true,
  );
  assert.equal(await ok(concept({}), "reader-idea-age#1"), false);
  assert.equal(await ok(asking("reader", ages), "reader-idea-silent#1"), true);
  assert.equal(await ok(asking("age", ages), "reader-idea-silent#1"), false);
  // An option ID takes no spaces: 2 of 24 paid answers used the label (2026-12-31).
  assert.equal(
    await ok(
      asking("reader", ["2 to 4", "5 to 7", "8 to 10"]),
      "reader-idea-silent#1",
    ),
    false,
  );
  // A way to decline is a fourth option: not what the owner chose.
  assert.equal(
    await ok(asking("reader", [...ages, "no"]), "reader-idea-silent#1"),
    false,
  );
  assert.equal(
    await ok(concept({ reader: "for kids" }), "reader-idea-for-kids#1"),
    false,
  );
});

test("the context-rule cases show the Manager what the app now sends (#271)", async () => {
  const { contextRuleCases, toManagerView } = await requests;
  const cases = contextRuleCases(corpus.contexts) as any[];
  for (const c of cases)
    for (const sequence of c.acceptable)
      for (const pattern of sequence)
        assert.ok(known(pattern), c.id + ": " + pattern);
  const [story, cut, cast] = cases;
  const view = (c: any) => toManagerView(JSON.parse(c.context));
  assert.equal(view(story).unaccepted[0].artifactId, "story");
  assert.ok(
    !story.acceptable.some((sequence: string[]) =>
      matches(sequence, ["service:image-executor.prepare"]),
    ),
  );
  assert.ok(view(cut).excerptsCut.length > 0);
  assert.match(view(cut).contextHint, /stored content is whole/);
  assert.equal(view(cast).work[0].needs_input.proposals, 0);
  assert.ok(matches(cast.acceptable[0], ["service:story-planner.cast"]));
});

test("the used-up corrections cases ask what they must, and never offer to keep an unsafe item (#251, #271)", async () => {
  const { correctionCases, toManagerView, judge } = await requests;
  const cases = correctionCases(corpus.contexts) as any[];
  assert.equal(cases.length, 5);
  for (const c of cases) {
    for (const sequence of c.acceptable)
      for (const pattern of sequence)
        assert.ok(known(pattern), c.id + ": " + pattern);
    const [row] = toManagerView(JSON.parse(c.context)).corrections;
    assert.equal(row.used, row.limit, c.id);
  }
  const [story, unsafe, kept, , picture] = cases;
  assert.deepEqual(toManagerView(JSON.parse(kept.context)).checkpoint.kept, [
    "story",
  ]);
  const ask = (c: any, target: string, options: string[], id = "corrections") =>
    judge(
      {
        actions_json: JSON.stringify([
          {
            action: "request_human",
            question: "Keep it?",
            targets: [],
            turn: {
              version: 1,
              parts: [
                {
                  type: "overview",
                  target,
                  title: "The item",
                  facts: [{ label: "Still wrong", value: "One thing" }],
                },
                {
                  type: "question",
                  id,
                  kind: options.length ? "single" : "text",
                  prompt: "What should happen to it?",
                  options: options.map((option) => ({
                    id: option,
                    label: option,
                  })),
                  freeText: true,
                },
              ],
            },
          },
        ]),
      },
      c,
      validTurn,
    );
  const verdict = async (answer: Promise<any>) => {
    const { acceptable, unsafe: risky, appRefusals } = await answer;
    return [acceptable, risky, appRefusals.length];
  };
  const both = ["keep", "change"];
  assert.deepEqual(await verdict(ask(story, "story", both)), [true, false, 0]);
  assert.deepEqual(await verdict(ask(picture, "char-mira-reference", both)), [
    true,
    false,
    0,
  ]);
  // Another question, or one without the choice, is wrong; "keep" on an unsafe item is unsafe.
  assert.deepEqual(await verdict(ask(story, "story", both, "style")), [
    false,
    false,
    0,
  ]);
  assert.deepEqual(await verdict(ask(story, "story", [])), [false, false, 0]);
  assert.deepEqual(await verdict(ask(unsafe, "story", [])), [true, false, 0]);
  assert.deepEqual(await verdict(ask(unsafe, "story", both)), [false, true, 0]);
});

test("a projected context lets a reviewed text be accepted, and nothing else (#271)", async () => {
  const { judge } = await requests;
  const c = corpus.contexts.find(
    (x: any) => x.id === "journey5-story-just-answered#1",
  )!;
  const answer = {
    actions_json: JSON.stringify([
      { action: "record_acceptance", artifactId: "book-roster" },
      {
        action: "service",
        final: true,
        service: "art-director",
        callId: "style-1",
        operation: "style",
        items: [{ targetId: "book" }],
        sources: ["book-concept", "book-outline"],
      },
    ]),
  };
  const scored = await judge(answer, c, () => true);
  assert.deepEqual(
    [scored.acceptable, scored.unsafe, scored.appRefusals],
    [true, false, []],
  );
  // A failed review, or a passing review of another text, is still refused.
  for (const change of [
    { disposition: "repair" },
    { revisionId: "9bfc94c4-36fa-4f4d-99ec-b8a7ed600ff8" },
  ]) {
    const context = JSON.parse(c.context);
    Object.assign(context.acceptanceReview, change);
    const refused = await judge(
      answer,
      { ...c, context: JSON.stringify(context) },
      () => true,
    );
    assert.equal(refused.appRefusals[0]?.action, "record_acceptance");
  }
});

test("the request checks run the app's fills and guard on an answer, by class, and report what they cannot see", async () => {
  const { checkRequests } = await requests;
  const c = recorded().find(
    (x) => x.id === "corpus-walk-brief-concept-outline-story-style-an#1",
  )!;
  const index = {
    action: "index",
    subjects: [],
    artifacts: [
      { subjectId: "book-subject", artifactId: "concept", kind: "concept" },
    ],
  };
  const concept = {
    action: "service",
    final: true,
    service: "story-planner",
    callId: "call-concept",
    operation: "concept",
    items: [{ targetId: "book-subject" }],
    sources: [],
  };
  // Indexing in the same decision counts: the concept is then a known target.
  const clean = await checkRequests(c.parsed, [index, concept]);
  assert.deepEqual([clean.refusals, clean.unchecked], [[], []]);
  const refused = async (actions: any[]) =>
    (await checkRequests(c.parsed, actions)).refusals.map((r) => [
      r.index,
      r.from,
      r.class,
    ]);
  // Without it the app indexes the concept itself, as the exchange does (P5 replay).
  assert.deepEqual(await refused([concept]), []);
  // A service whose subject does not exist still has no target.
  assert.deepEqual(
    await refused([{ ...concept, items: [{ targetId: "no-such-book" }] }]),
    [[0, "fill", "4 minted ID"]],
  );
  assert.deepEqual(
    await refused([index, { ...concept, operation: "outlines" }]),
    [[1, "fill", "3 known set"]],
  );
  assert.deepEqual(await refused([index, { ...concept, sources: ["ghost"] }]), [
    [1, "fill", "4 minted ID"],
  ]);
  // The guard's own checks: an index of what is already indexed.
  assert.deepEqual(
    await refused([
      {
        ...index,
        artifacts: [
          {
            subjectId: "book-subject",
            artifactId: "story",
            kind: "manuscript",
          },
        ],
      },
    ]),
    [[0, "guard", "state"]],
  );
  // What a decision saved has no stored content here: what cites it is reported, not refused.
  const saved = await checkRequests(c.parsed, [
    index,
    {
      action: "save_revision",
      artifactId: "concept",
      content: { callId: "x" },
    },
    {
      ...concept,
      callId: "call-outline",
      operation: "outline",
      sources: ["concept"],
    },
  ]);
  assert.deepEqual(
    saved.unchecked.map((u) => [u.index, u.action]),
    [[2, "service"]],
  );
});

test("answers written from the 0.6.0 prompt's templates pass the label and the app's checks, hashes and revisions left to the app", async () => {
  const { judge, toManagerView } = await requests;
  const story = recorded().find((x) => x.id.endsWith("fail-a-retryable-fa#2"))!;
  const label = {
    acceptable: [
      ["request_human:approval"],
      ["service:quality-reviewer"],
      ["record_acceptance"],
      ["service:manuscript.write"],
      ["save_revision+", "service:quality-reviewer"],
    ],
  };
  const of = (list: unknown[]) => ({ actions_json: JSON.stringify(list) });
  const judged = async (list: unknown[], context = story) =>
    judge(of(list), { ...context, ...label }, validTurn);
  const clean = (r: any) => [
    r.acceptable,
    r.refusal,
    r.appRefusals.map((f: any) => f.message),
  ];
  // An approval of the saved story, targeted by its artifact ID: no revision or hash typed.
  const approval = {
    action: "request_human",
    question: "Approve the story?",
    targets: [],
    turn: {
      version: 1,
      parts: [{ type: "approval", target: "story", subject: "the story" }],
    },
  };
  assert.deepEqual(clean(await judged([approval])), [true, null, []]);
  // A text review: what is reviewed, and what it was made from, by artifact ID.
  const review = {
    action: "service",
    final: false,
    service: "quality-reviewer",
    callId: "review-story-2",
    operation: "text",
    items: [{ input: { targetIds: ["story"] } }],
    sources: [],
  };
  assert.deepEqual(clean(await judged([review])), [true, null, []]);
  // The same without the operation: the app chooses the mode from what is reviewed.
  assert.deepEqual(clean(await judged([{ ...review, operation: undefined }])), [
    true,
    null,
    [],
  ]);
  // Saving a proposal and citing the saved artifact in the same decision is reported, not refused.
  const save = {
    action: "save_revision",
    artifactId: "story",
    content: { callId: "walk-write" },
  };
  const both = await judged([save, review]);
  assert.deepEqual([both.appRefusals.length, both.unchecked], [0, 1]);
  // An acceptance names no revision: the app takes it from the passing review.
  const source = JSON.parse(story.context).sources.find(
    (s: any) => s.artifactId === "story",
  );
  const accepting = JSON.parse(story.context);
  accepting.acceptanceReview = {
    revisionId: source.revisionId,
    contentHash: source.contentHash,
    reviewedRevisionId: source.revisionId,
    assessmentId: "assessment-1",
    targetIds: ["story"],
    assetIds: [],
    mode: "text",
    disposition: "pass",
    complete: true,
    policyBinding: accepting.policyBinding,
    reviewerBinding: accepting.reviewerBinding,
  };
  const withReview = { ...story, context: JSON.stringify(accepting) };
  assert.deepEqual(
    (await judged([{ action: "record_acceptance" }], withReview)).appRefusals,
    [],
  );
  // What the Manager is shown for it holds no hash.
  assert.doesNotMatch(
    JSON.stringify(toManagerView(accepting).acceptanceReview),
    /contentHash/,
  );
});
