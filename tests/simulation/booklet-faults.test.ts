/* eslint-disable @typescript-eslint/no-explicit-any -- Simulated contexts and contents are read as untyped JSON. */
// The booklet fault classes of #271 and #251 as whole journeys, on the simulator in
// `booklet-simulation.ts`. A test marked `todo` is a class that is still open on main: it
// fails today and says why; the change that closes the class removes its mark. For one
// journey: `ONLY=combo`.
//
// Run on demand. It is not in `test:accounts`: whole books beside those suites slow the Mac
// enough for their databases to start too late.
//   node --conditions=react-server --require ./scripts/mongo-guard.mjs --import tsx \
//     --test tests/simulation/booklet-faults.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  startSimulation,
  type Creator,
  type Faults,
  type Plan,
} from "./booklet-simulation";

const plan: Plan = {
  characters: [
    { id: "hero", name: "Mina" },
    { id: "friend", name: "Leo", facts: ["Leo wears a green hat."] },
    { id: "dog", name: "Rex" },
  ],
  places: [{ id: "hill", name: "The hill" }],
  pages: 2,
};
/** The artifacts whose current content has `word`, so a failure names the exact step. */
const holding = (contents: Record<string, { content: any }>, word: string) =>
  Object.keys(contents).filter((id) =>
    JSON.stringify(contents[id].content).includes(word),
  );
/** Where `word` is in a request, so a leak names the exact field. */
const paths = (value: unknown, word: string, at = ""): string[] =>
  typeof value === "string"
    ? value.includes(word)
      ? [at]
      : []
    : value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, inner]) =>
          paths(inner, word, at + "/" + (Array.isArray(value) ? "*" : key)),
        )
      : [];
/** The work asked of a specialist more than once, under any call name: it is paid twice. */
const madeTwice = (requests: any[]) => {
  const work = requests.map((request) =>
    JSON.stringify(request, (key, value) =>
      ["callId", "invocationId"].includes(key) ? undefined : value,
    ),
  );
  return requests
    .filter((_, i) => work.indexOf(work[i]) !== i)
    .map((request) => request.operation);
};
const reasons = (run: { decisions: { reason: string }[]; view: any }) =>
  run.decisions.map((d) => d.reason).join(" > ") + "\n" + run.view.text;

test("booklet fault simulator", async (t) => {
  const sim = await startSimulation(t);
  const only = process.env.ONLY;
  let ran = 0;
  const journey = async (
    name: string,
    run: () => Promise<void>,
    todo?: string,
  ) => {
    if (only && !name.includes(only)) return;
    ran++;
    await t.test(name, { todo }, run);
  };
  /** A Run at its own step limit is no pause: the app starts the next one itself. */
  const toTheEnd = async (
    b: Awaited<ReturnType<typeof sim.newBook>>,
    creator?: Creator,
  ) => {
    let run = await b.run(creator);
    for (let more = 0; more < 4 && /step limit/.test(run.view.text); more++) {
      const next = await b.run(creator);
      run = {
        ...next,
        questions: [...run.questions, ...next.questions],
        refusals: [...run.refusals, ...next.refusals],
        decisions: [...run.decisions, ...next.decisions],
      };
    }
    return run;
  };
  try {
    await journey(
      "an Arabic book finishes in one Run after one question, its pictures drawn together",
      async () => {
        const b = await sim.newBook({
          ...plan,
          language: "ar",
          batch: true,
          checkpoints: ["story", "characters"],
        });
        const run = await b.run(() => ({ choices: ["finish"] }));
        assert.equal(run.end, "complete", reasons(run));
        assert.deepEqual(run.refusals, []);
        assert.equal(run.questions.length, 1);
        assert.ok(
          run.decisions.some(({ actions }) =>
            actions.some(
              (a) => a.operation === "prepare" && a.items.length > 1,
            ),
          ),
          "No decision sent several pictures",
        );
        for (const request of b.requests)
          if (request.constraints?.brief)
            assert.equal(request.constraints.brief.language.tag, "ar");
      },
    );

    await journey(
      "a step that keeps failing pauses, and Continue finishes the book",
      async () => {
        const faults: Faults = {
          fail: ({ operation }) =>
            operation === "write" ? "The model timed out." : undefined,
        };
        const b = await sim.newBook(plan, faults);
        const paused = await b.run();
        assert.equal(paused.end, "partial");
        assert.match(paused.view.text, /timed out/);
        faults.fail = undefined;
        await b.pressContinue();
        const run = await b.run();
        assert.equal(run.end, "complete", reasons(run));
      },
    );

    await journey("a review that fails once is asked for again", async () => {
      let reviews = 0;
      const b = await sim.newBook(plan, {
        fail: ({ service }) =>
          service === "quality-reviewer" && ++reviews === 1
            ? "The model timed out."
            : undefined,
      });
      const run = await b.run();
      assert.equal(run.end, "complete", reasons(run));
      assert.deepEqual(run.refusals, []);
    });

    // One permanent journey through the changes that break state together: a story change
    // with a rename and a removal, a decision refused half-way, and a change to a picture.
    const playCombo = async () => {
      let refusedOnce = false;
      const faults: Faults = {
        // The page subjects are indexed; then the outline is sent again, which is refused.
        decide: (context) => {
          const drawn = context.index
            .flatMap((s: any) => s.artifacts)
            .some((a: any) => a.id === "hill-picture" && a.accepted);
          if (refusedOnce || !drawn) return undefined;
          refusedOnce = true;
          return [
            {
              action: "index",
              subjects: [
                {
                  id: "page-1",
                  kind: "page",
                  label: "Page 1",
                  pageRole: "story",
                },
              ],
              artifacts: [],
            },
            {
              action: "service",
              final: true,
              service: "story-planner",
              callId: "again",
              operation: "outline",
              items: [{ targetId: "book" }],
              sources: ["concept"],
            },
          ];
        },
      };
      const b = await sim.newBook({ ...plan, checkpoints: ["story"] }, faults);
      const first = await b.run(() => "leaves");
      assert.equal(first.questions.length, 1, reasons(first));
      await b.startChange(
        "story",
        [],
        "The kite lands in a forest. Please rename friend to Maya and remove dog.",
      );
      const sentBefore = b.requests.length;
      const run = await b.run();
      const { subjects } = await b.app.view("production");
      return {
        run,
        contents: await b.contents(),
        requests: b.requests.slice(sentBefore),
        subjects,
      };
    };
    let played: ReturnType<typeof playCombo> | undefined;
    const combo = () => (played ??= playCombo());
    await journey(
      "combo: a story change, a rename, a removal and a half-refused decision",
      async () => {
        const { run, contents } = await combo();
        assert.equal(run.end, "complete", reasons(run));
        // The half-refused decision: what came before the refusal stands, once.
        assert.equal(run.refusals.length, 1, JSON.stringify(run.refusals));
        assert.notEqual(run.refusals[0].action, "index");
        // The story change reached the text.
        assert.match(JSON.stringify(contents.concept.content), /forest/);
        assert.match(JSON.stringify(contents.story.content), /forest/);
        // The rename reached every step: this names the first one that kept the old name.
        assert.deepEqual(holding(contents, "Leo"), []);
        assert.equal(contents["friend-description"].content.name, "Maya");
        // The removed character is on no list, in no text and in no picture.
        assert.deepEqual(contents.roster.content.subjectIds, [
          "hero",
          "friend",
          "hill",
        ]);
        assert.equal(contents["dog-picture"], undefined);
        assert.doesNotMatch(JSON.stringify(contents.story.content), /Rex/);
      },
    );
    await journey(
      "combo: no later step is given the old name or the removed character",
      async () => {
        const { requests } = await combo();
        // The cast is where the change is made, a rewrite needs the old text it changes
        // (`units`), and a review reads what it reviews: none is a leak.
        const made = requests.findIndex((r) => r.operation === "cast");
        assert.ok(made >= 0, "The cast was never made again");
        const leaks = requests.slice(made + 1).flatMap((request) =>
          ["Leo", "Rex"].flatMap((name) =>
            paths(
              {
                ...request,
                sources: request.sources?.filter(
                  (source: any) =>
                    !request.items.some((item: any) =>
                      item.input?.targetIds?.includes(source.artifactId),
                    ),
                ),
              },
              name,
            )
              .filter((path) => !path.includes("/content/units/"))
              .map((path) => `${request.operation} ${path}: ${name}`),
          ),
        );
        assert.deepEqual([...new Set(leaks)], []);
      },
      "#421: the writer is sent the subject's label, which keeps the old name for good",
    );
    await journey(
      "combo: Book details shows the new name",
      async () => {
        const { subjects } = await combo();
        assert.equal(subjects.find((s) => s.id === "friend")?.label, "Maya");
      },
      "#421: a subject's label can never change after it is indexed (staging, 27 December: Biscuit)",
    );

    for (const [size, characters, places] of [
      ["4 characters and 3 places", 4, 3],
      ["6 characters and 3 places", 6, 3],
    ] as const)
      await journey(
        `trimming: a book with ${size} keeps its picture IDs, subjects and language`,
        async () => {
          const lost = new Set<string>();
          const trimmed = new Set<string>();
          const people = (kind: string, count: number) =>
            Array.from({ length: count }, (_, i) => ({
              id: `${kind}-${i + 1}`,
              name: `${kind} ${i + 1}`,
            }));
          const b = await sim.newBook(
            {
              characters: people("character", characters),
              places: people("place", places),
              pages: 4,
              language: "ar",
              checkpoints: ["characters"],
              detail: "A long line about how it looks and moves. ".repeat(12),
            },
            {
              decide: async (context) => {
                for (const note of context.contextTrimmed ?? [])
                  trimmed.add(note);
                if (context.contextOverCap) lost.add("over the cap");
                if (!/^Arabic\./.test(context.bookletLanguage ?? ""))
                  lost.add("the language");
                for (const subject of (await b.production()).subjects) {
                  if (!context.index.some((s: any) => s.id === subject.id))
                    lost.add("subject " + subject.id);
                  for (const a of subject.artifacts) {
                    if (!["reference", "page-image"].includes(a.kind)) continue;
                    if (!a.currentRevisionId) continue;
                    const { assets } = (await b.db
                      .collection("bookletRevisions")
                      .findOne({ _id: a.currentRevisionId }))!;
                    if (
                      !JSON.stringify(context.contents[a.id] ?? "").includes(
                        assets[0].assetId,
                      )
                    )
                      lost.add("picture ID of " + a.id);
                  }
                }
                return undefined;
              },
            },
          );
          const run = await toTheEnd(b);
          // Without a trim this proves nothing.
          assert.ok(trimmed.has("excerpts-dropped"), [...trimmed].join());
          assert.deepEqual([...lost], []);
          assert.equal(run.end, "complete", reasons(run));
        },
      );

    for (const { stage, category, subjects, words, lock } of [
      {
        stage: "story",
        category: "story",
        subjects: [],
        words: "The kite lands in a forest.",
        lock: "story",
      },
      {
        stage: "characters",
        category: "reference",
        subjects: ["friend"],
        words: "Give Leo a red raincoat.",
        lock: "references",
      },
    ] as const)
      await journey(
        `parity: a finished change sent again gets one answer, before and after its lock (${stage})`,
        async () => {
          const answers: Record<string, string> = {};
          let asked = "";
          const b = await sim.newBook(
            { ...plan, checkpoints: [stage] },
            {
              decide: (context) => {
                const change = context.checkpoint.humanInteraction?.change;
                const reason: string | undefined =
                  context.checkpoint.refusals?.at(-1)?.note;
                if (asked && reason) {
                  answers[asked] = reason;
                  asked = "";
                  // As on staging, 27 December: a locked stage reads as a dead end.
                  if (!/Go on with/.test(reason)) return [{ action: "pause" }];
                }
                const settled =
                  change &&
                  context.checkpoint.humanInteraction.acted &&
                  !context.reviseNext &&
                  !context.unaccepted?.length &&
                  !context.acceptanceReview;
                const state = context.stageLocks[lock] ? "locked" : "open";
                if (!settled || answers[state]) return undefined;
                asked = state;
                return [
                  {
                    action: "service",
                    final: true,
                    service:
                      stage === "story" ? "story-planner" : "art-director",
                    callId: "again-" + state + "-" + Date.now(),
                    operation: stage === "story" ? "concept" : "character_spec",
                    intent: "revise",
                    items: [
                      {
                        targetId: stage === "story" ? "book" : subjects[0],
                        feedback: words,
                      },
                    ],
                    sources: stage === "story" ? [] : ["style"],
                  },
                ];
              },
            },
          );
          await b.run(() => "leaves");
          await b.startChange(category, [...subjects], words, {
            id: stage,
            prompt: "Is this right?",
          });
          const run = await toTheEnd(b);
          const same = (text = "") => text.replace(/call-\d+/g, "a call");
          assert.match(answers.open ?? "never sent", /already made this/);
          assert.equal(same(answers.locked), same(answers.open), reasons(run));
          assert.equal(run.end, "complete", reasons(run));
        },
      );

    await journey(
      "a picture change after the story lock changes the picture, never the locked text",
      async () => {
        const b = await sim.newBook(
          { ...plan, checkpoints: ["characters"] },
          {
            // The art director names the fact the creator's words replaced (#362).
            propose: ({ operation, request, proposals }) => {
              if (operation === "character_spec" && request.items[0].feedback)
                proposals[0].content.supersededFacts = [
                  "Leo wears a green hat.",
                ];
              return proposals;
            },
          },
        );
        await b.run(() => "leaves");
        const before = await b.contents();
        assert.ok((await b.production()).stageLocks.story);
        await b.startChange(
          "reference",
          ["friend"],
          "Give Leo a red scarf, not a hat.",
          {
            id: "characters",
            prompt: "Are these right?",
          },
        );
        const run = await b.run();
        assert.equal(run.end, "complete", reasons(run));
        const after = await b.contents();
        assert.match(JSON.stringify(after["friend-spec"].content), /red scarf/);
        // The locked description still says it; the picture no longer does.
        assert.deepEqual(holding(before, "green hat"), [
          "friend-description",
          "friend-spec",
        ]);
        assert.deepEqual(holding(after, "green hat"), ["friend-description"]);
        for (const id of ["concept", "outline", "story", "friend-description"])
          assert.deepEqual(after[id].content, before[id].content);
      },
    );

    await journey(
      "a whole-book review sent before the page list costs no turn",
      async () => {
        let sent = false;
        const b = await sim.newBook(plan, {
          decide: (_context, _reply, _turn, rules) => {
            const { actions } = rules();
            const review = actions.find((a) => a.operation === "whole_book");
            if (!review || sent) return actions;
            sent = true;
            return [review];
          },
        });
        const run = await b.run();
        assert.ok(sent, "The whole book was never reviewed");
        assert.equal(run.end, "complete", reasons(run));
        assert.deepEqual(run.refusals, []);
      },
    );

    // The faults that still end a book. Each asks only that the creator can go on: the
    // book finishes, or a question says what is needed. A pause that Continue repeats is
    // neither.
    const canGoOn = async (
      b: Awaited<ReturnType<typeof sim.newBook>>,
      stop?: RegExp,
      creator?: Creator,
    ) => {
      let run = await toTheEnd(b, creator);
      if (stop) assert.match(reasons(run), stop);
      const stops: string[] = [];
      while (run.end !== "complete" && !run.questions.length) {
        // Call names change from Run to Run; the reason for the pause does not.
        const reason = run.view.text.replace(/call-\d+/g, "a call");
        assert.ok(
          !stops.includes(reason),
          "Continue pauses again: " + run.view.text,
        );
        assert.ok(
          stops.length < 5,
          "Continue keeps pausing: " + stops.join(" | "),
        );
        stops.push(reason);
        await b.pressContinue();
        run = await toTheEnd(b, creator);
      }
      return run;
    };
    let findings = 0;
    const wrong = (targetId: string) => [
      {
        id: "finding-" + ++findings,
        targetId,
        observed: "The green hat is still there",
        expected: "No green hat",
      },
    ];

    await journey(
      "corrections used up: the creator is asked, not left with a pause",
      async () => {
        const b = await sim.newBook(plan, {
          // The reviewer lets a version pass that the creator chose to keep.
          review: ({ targets, request }) =>
            targets.includes("friend-spec") &&
            !request.constraints?.creatorKeeps?.length
              ? wrong("friend-spec")
              : undefined,
        });
        const run = await canGoOn(b, undefined, () => ({ choices: ["keep"] }));
        assert.equal(run.questions.length, 1, reasons(run));
        assert.deepEqual(run.refusals, []);
        assert.equal(run.end, "complete", reasons(run));
      },
    );

    await journey(
      "a fourth correction is refused before it is registered",
      async () => {
        const b = await sim.newBook(plan, {
          review: ({ targets }) =>
            targets.includes("friend-spec") ? wrong("friend-spec") : undefined,
          decide: (context) => {
            const used = context.corrections.find(
              (c: any) => c.used >= c.limit,
            );
            const found = context.assessments.find((a: any) =>
              a.reviewed.some(
                (r: any) =>
                  r.artifactId === "friend-spec" && r.revision === "current",
              ),
            );
            if (
              !used ||
              !found ||
              context.work.some((w: any) => w.callId === "fourth")
            )
              return undefined;
            return [
              {
                action: "service",
                final: true,
                service: "art-director",
                callId: "fourth",
                operation: "character_spec",
                intent: "revise",
                items: [{ targetId: "friend", feedback: "No green hat" }],
                sources: ["style"],
                registration: {
                  correction: {
                    family: "llm",
                    findingIds: found.findings.map((f: any) => f.id),
                  },
                },
              },
            ];
          },
        });
        const run = await b.run();
        assert.ok(
          run.decisions.some(({ actions }) => actions[0].callId === "fourth"),
          "The fourth correction was never tried",
        );
        assert.equal(
          await b.db
            .collection("bookletWork")
            .countDocuments({ callId: "fourth" }),
          0,
          "Registered work that no allowance can ever send",
        );
      },
    );

    await journey(
      "a review that stays unclear does not end the book",
      async () => {
        const b = await sim.newBook(plan, {
          propose: ({ operation, proposals, request }) => {
            if (
              operation === "text" &&
              request.items[0].input.targetIds.includes("story")
            ) {
              proposals[0].content.disposition = "inconclusive";
              proposals[0].content.limitations = [
                "The text could not be judged.",
              ];
            }
            return proposals;
          },
        });
        await canGoOn(b, /stays unclear/);
      },
      "the Manager's prompt pauses after the third review; not seen on staging",
    );

    for (const [cited, sources] of [
      ["the sources it had", ["book-layout"]],
      ["other sources", ["story", "style", "roster"]],
      ["no sources", []],
    ] as const)
      await journey(
        `a retry after a failed step is never refused: the Manager cites ${cited}`,
        async () => {
          let failures = 0;
          let retries = 0;
          const b = await sim.newBook(
            { ...plan, pages: 1 },
            {
              fail: ({ operation }) =>
                operation === "compose" && failures++ < 1
                  ? "The model timed out."
                  : undefined,
              decide: (context) => {
                const work = context.work.find(
                  (w: any) => w.operation === "compose",
                );
                if (
                  work?.status !== "failed" ||
                  context.work.some((w: any) => w.status === "registered")
                )
                  return undefined;
                return [
                  {
                    action: "service",
                    final: true,
                    service: "page-composer",
                    callId: "retry-" + ++retries,
                    operation: "compose",
                    items: [
                      {
                        targetIds: ["page-1"],
                        input: { pageIds: ["page-1"] },
                      },
                    ],
                    sources: [...sources],
                    registration: { retryOf: work.callId },
                  },
                ];
              },
            },
          );
          const run = await toTheEnd(b);
          assert.ok(retries, "Nothing was tried again");
          assert.deepEqual(run.refusals, []);
          assert.equal(run.end, "complete", reasons(run));
        },
      );

    await journey(
      "an answer the app cannot read, sent again and again, stops the Run",
      async () => {
        let sent = 0;
        const b = await sim.newBook(plan, {
          model: {
            parts: ["manager"],
            // An answer cut short; after 12 it stops, so the test ends.
            ask: async () => ({
              actions_json:
                ++sent > 12 ? '[{"action":"pause"}]' : '[{"action":"pause"',
              reason: "I stop here.",
            }),
          },
        });
        const run = await b.run();
        // As the guard does for any other steps that save nothing.
        assert.ok(sent <= 9, sent + " paid decisions and nothing saved");
        assert.match(run.view.text, /made no progress/);
      },
      "#423: an unreadable answer is counted, but the stop after 8 steps without progress is never checked",
    );
    // Staging, 16 to 27 December: the 7 Runs we have logs of ended this way, after 6 slow steps and 1 error.
    for (const lost of ["done", "running", "unsaved"] as const)
      await journey(
        `a step whose answer is lost does not end the Run (the step is ${lost})`,
        async () => {
          const b = await sim.newBook(plan, {
            lose: (step) => (step % 8 === 0 ? lost : undefined),
          });
          const run = await toTheEnd(b);
          assert.equal(run.end, "complete", reasons(run));
          assert.deepEqual(run.refusals, []);
          assert.deepEqual(madeTwice(b.requests), []);
        },
        "#425: the Manager's `route` node fails on the missing `next`, so its own way out is never taken",
      );
    await journey(
      "too many lost answers stop the Run cleanly, and Continue finishes the book",
      async () => {
        // Every fourth answer: more than the ten resends a Run has.
        const b = await sim.newBook(plan, {
          lose: (step) => (step % 4 === 0 ? "done" : undefined),
        });
        let run = await b.run();
        assert.match(run.view.text, /A step did not confirm/);
        for (let more = 0; more < 4 && run.end !== "complete"; more++) {
          await b.pressContinue();
          run = await b.run();
        }
        assert.equal(run.end, "complete", reasons(run));
        assert.deepEqual(madeTwice(b.requests), []);
      },
      "#425: the Manager's `route` node fails on the missing `next`, so its own way out is never taken",
    );
    await journey(
      "a book at its text limit has a way to finish",
      async () => {
        const b = await sim.newBook({ ...plan, maxTextCalls: 20 });
        await canGoOn(b, /limits or AI mode do not allow it/);
      },
      "a product decision: nothing raises a book's limit",
    );
    assert.ok(ran, "ONLY names no journey: " + only);
  } finally {
    await sim.stop();
  }
});
