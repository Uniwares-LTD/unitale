import assert from "node:assert/strict";
import { test } from "node:test";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";
import {
  madeFromOlder,
  reviseAll,
  reviseFirst,
} from "../../src/lib/server/booklets/staleness-v2";
import { withoutSiblingSources } from "../../src/lib/server/booklets/repository-v2";

// Staging 2026-12-21 (book 52d33945…): a story change revised and accepted the concept
// and outline; the cast and text written from the old outline stayed, and completion
// refused the finished book. The app now shows such work and refuses to build on it.
const production = {
  subjects: [
    {
      kind: "book",
      artifacts: [
        {
          id: "book-concept",
          kind: "concept",
          currentRevisionId: "c2",
          acceptedRevisionId: "c2",
        },
        {
          id: "book-outline",
          kind: "outline",
          currentRevisionId: "o2",
          acceptedRevisionId: "o2",
        },
        {
          id: "book-roster",
          kind: "roster",
          currentRevisionId: "r1",
          acceptedRevisionId: "r1",
        },
        // A newer style saved but not accepted yet: work citing the accepted one is fine.
        {
          id: "book-style",
          kind: "style",
          currentRevisionId: "s2",
          acceptedRevisionId: "s1",
        },
      ],
    },
  ],
};

test("work citing another artifact at an older revision is made from older work", () => {
  assert.deepEqual(
    madeFromOlder(production, {
      artifactId: "book-manuscript",
      sources: [
        { artifactId: "book-concept", revisionId: "c1" },
        { artifactId: "book-outline", revisionId: "o1" },
        { artifactId: "book-roster", revisionId: "r1" },
        { artifactId: "book-outline", revisionId: "o1" },
      ],
    }),
    ["book-concept", "book-outline"],
  );
  // Its own earlier revision is lineage; a predecessor's artifact is not checked;
  // the accepted and the current revision both count as current.
  assert.deepEqual(
    madeFromOlder(production, {
      artifactId: "book-roster",
      sources: [
        { artifactId: "book-roster", revisionId: "r0" },
        { artifactId: "elsewhere", revisionId: "x1" },
        { artifactId: "book-style", revisionId: "s1" },
        { artifactId: "book-style", revisionId: "s2" },
        { artifactId: "book-concept", revisionId: "c2" },
      ],
    }),
    [],
  );
  assert.deepEqual(madeFromOlder(production, { artifactId: "x" }), []);
  assert.match(
    reviseFirst("book-manuscript", ["book-outline"]),
    /^Revise book-manuscript first: it was made from an earlier book-outline\. Then send this again\.$/,
  );
});

test("work in a locked stage is kept, work in an open stage is still flagged (#309)", () => {
  const lock = { operationId: "first-picture" };
  const sheet = (id: string, kind: string) => ({
    id,
    kind,
    currentRevisionId: id + "-1",
    acceptedRevisionId: id + "-1",
  });
  const book = {
    subjects: [
      ...production.subjects,
      { kind: "character", artifacts: [sheet("mira-sheet", "reference")] },
      { kind: "style-sample", artifacts: [sheet("sample", "reference")] },
      { kind: "page", artifacts: [sheet("page-1-image", "page-image")] },
    ],
  };
  const all = [
    "book-roster",
    "book-style",
    "sample",
    "mira-sheet",
    "page-1-image",
  ];
  const flagged = (stageLocks?: Record<string, unknown> | null) =>
    all.filter(
      (artifactId) =>
        madeFromOlder(
          { ...book, stageLocks },
          {
            artifactId,
            sources: [{ artifactId: "book-concept", revisionId: "c1" }],
          },
        ).length,
    );
  // Missing, empty or open locks: as before.
  for (const open of [
    undefined,
    null,
    {},
    { story: null, style: null, references: null },
  ])
    assert.deepEqual(flagged(open), all);
  assert.deepEqual(flagged({ story: lock, style: null, references: null }), [
    "book-style",
    "sample",
    "mira-sheet",
    "page-1-image",
  ]);
  assert.deepEqual(flagged({ story: lock, style: lock, references: null }), [
    "mira-sheet",
    "page-1-image",
  ]);
  // Pages have no lock of their own.
  assert.deepEqual(flagged({ story: lock, style: lock, references: lock }), [
    "page-1-image",
  ]);
});

test("the Manager's index shows work made from older work only when there is some", () => {
  const view = managerView({
    index: [
      {
        id: "book",
        kind: "book",
        artifacts: [
          {
            id: "book-manuscript",
            kind: "manuscript",
            currentRevisionId: "m1",
            acceptedRevisionId: "m1",
            madeFromOlder: ["book-outline"],
          },
          {
            id: "book-outline",
            kind: "outline",
            currentRevisionId: "o2",
            acceptedRevisionId: "o2",
          },
        ],
      },
    ],
  });
  assert.deepEqual(view.index[0].artifacts, [
    {
      id: "book-manuscript",
      kind: "manuscript",
      saved: true,
      accepted: "current",
      madeFromOlder: ["book-outline"],
    },
    { id: "book-outline", kind: "outline", saved: true, accepted: "current" },
  ]);
});

test("while older work remains, the refusal names one revision to send now", () => {
  // The manuscript was made from the flagged roster: the roster comes first.
  assert.equal(
    reviseAll(
      new Map([
        ["book-manuscript", ["book-outline", "book-roster"]],
        ["book-roster", ["book-concept", "book-outline"]],
        ["book-style", ["book-concept"]],
      ]),
    ),
    "Revise book-roster first (intent revise): it was made from an earlier book-concept and an earlier book-outline. Nothing else is built or reviewed until then. Still to revise after it, one per decision: book-manuscript, book-style.",
  );
  const many = new Map(
    ["a", "b", "c", "d", "e", "f", "g"].map(
      (id) => [id, ["outline"]] as [string, string[]],
    ),
  );
  assert.match(
    reviseAll(many),
    /^Revise a first \(intent revise\): .* one per decision: b, c, d, e, f and more listed madeFromOlder\.$/,
  );
});

test("multi-target cast revision drops sibling targets from saved sources so none turns stale (#355)", () => {
  const targetIds = [
    "book-roster",
    "char-nour-description",
    "sami-description",
  ];
  const observedSources = [
    { artifactId: "book-concept", revisionId: "c2" },
    { artifactId: "book-roster", revisionId: "r1" },
    { artifactId: "char-nour-description", revisionId: "n1" },
    { artifactId: "sami-description", revisionId: "s1" },
  ];
  // Save and accept roster + both descriptions from the same multi-target work.
  const saved = {
    subjects: [
      {
        kind: "book",
        artifacts: [
          {
            id: "book-concept",
            kind: "concept",
            currentRevisionId: "c2",
            acceptedRevisionId: "c2",
          },
          {
            id: "book-roster",
            kind: "roster",
            currentRevisionId: "r2",
            acceptedRevisionId: "r2",
          },
          {
            id: "char-nour-description",
            kind: "description",
            currentRevisionId: "n2",
            acceptedRevisionId: "n2",
          },
          {
            id: "sami-description",
            kind: "description",
            currentRevisionId: "s2",
            acceptedRevisionId: "s2",
          },
        ],
      },
    ],
  };
  for (const id of targetIds) {
    const kept = withoutSiblingSources(observedSources, id, targetIds);
    assert.deepEqual(
      madeFromOlder(saved, { artifactId: id, sources: kept }),
      [],
    );
    assert.ok(kept.some((source) => source.artifactId === "book-concept"));
    for (const sibling of targetIds)
      if (sibling !== id)
        assert.ok(!kept.some((source) => source.artifactId === sibling));
  }
  // Single-target work keeps all its sources unchanged.
  assert.deepEqual(
    withoutSiblingSources(observedSources, "book-roster", ["book-roster"]),
    observedSources,
  );
});

test("reviseAll orders roster and descriptions before the manuscript when both are ready (#251)", () => {
  const older = new Map([
    ["book-manuscript", ["book-outline"]],
    ["friend-1-description", ["book-outline"]],
    ["book-roster", ["book-outline"]],
  ]);
  const kinds = new Map([
    ["book-manuscript", "manuscript"],
    ["friend-1-description", "description"],
    ["book-roster", "roster"],
  ]);
  assert.match(
    reviseAll(older, kinds),
    /^Revise (friend-1-description|book-roster) first/,
  );
});

test("reviseAll sends the outline before the roster and descriptions a changed concept leaves old (#251)", () => {
  // Staging 2026-12-26 (run 8cf8575b): the roster was named first, but a cast reads the
  // outline, so its dispatch asked for the outline and the book paused between the two.
  const kinds = new Map([
    ["book-roster", "roster"],
    ["pim-description", "description"],
    ["book-manuscript", "manuscript"],
    ["book-style", "style"],
    ["book-outline", "outline"],
  ]);
  const older = new Map(
    [...kinds.keys()].map((id) => [id, ["book-concept"]] as const),
  ) as unknown as Map<string, string[]>;
  const sent: string[] = [];
  while (older.size) {
    const next = /^Revise (\S+) first/.exec(reviseAll(older, kinds))![1];
    sent.push(next);
    older.delete(next);
  }
  assert.deepEqual(sent, [
    "book-outline",
    "book-roster",
    "pim-description",
    "book-manuscript",
    "book-style",
  ]);
});
