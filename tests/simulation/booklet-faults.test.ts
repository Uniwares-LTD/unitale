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
import { startSimulation, type Faults, type Plan } from "./booklet-simulation";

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

    // One permanent journey through the changes that break state together: a story change
    // with a rename and a removal, a decision refused half-way, and a change to a picture.
    await journey(
      "combo: a story change, a rename, a removal and a half-refused decision",
      async () => {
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
        const b = await sim.newBook(
          { ...plan, checkpoints: ["story"] },
          faults,
        );
        const first = await b.run(() => "leaves");
        assert.equal(first.questions.length, 1, reasons(first));
        await b.startChange(
          "story",
          [],
          "The kite lands in a forest. Please rename friend to Maya and remove dog.",
        );
        const run = await b.run();
        const contents = await b.contents();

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
      "#251: the writer is still given the removed character",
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
      "#271: refused once, then the book finishes; seven times on staging",
    );

    // The faults that still end a book. Each asks only that the creator can go on: the
    // book finishes, or a question says what is needed. A pause that Continue repeats is
    // neither.
    const canGoOn = async (
      b: Awaited<ReturnType<typeof sim.newBook>>,
      stop: RegExp,
    ) => {
      const paused = await b.run();
      assert.match(reasons(paused), stop);
      await b.pressContinue();
      const run = await b.run();
      assert.ok(
        run.end === "complete" || run.questions.length,
        "Continue pauses again: " + run.view.text,
      );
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
        const run = await b.run(() => ({ choices: ["keep"] }));
        assert.equal(run.questions.length, 1, reasons(run));
        assert.deepEqual(run.refusals, []);
        // Three corrections and a review more can reach the Run's step limit, where the
        // app starts the next Run by itself.
        const last = /step limit/.test(run.view.text) ? await b.run() : run;
        assert.equal(last.end, "complete", reasons(last));
      },
      "#251 decision 3: the Manager's prompt pauses here",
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
      "#251 decision 3: it is registered, and never sent",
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
