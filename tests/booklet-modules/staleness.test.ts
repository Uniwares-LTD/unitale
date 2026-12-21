import assert from "node:assert/strict";
import { test } from "node:test";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";
import {
  madeFromOlder,
  reviseFirst,
} from "../../src/lib/server/booklets/staleness-v2";

// Staging 2026-12-21 (book 52d33945…): a story change revised and accepted the concept
// and outline; the cast and text written from the old outline stayed, and completion
// refused the finished book. The app now shows such work and refuses to build on it.
const production = {
  subjects: [
    {
      artifacts: [
        {
          id: "book-concept",
          currentRevisionId: "c2",
          acceptedRevisionId: "c2",
        },
        {
          id: "book-outline",
          currentRevisionId: "o2",
          acceptedRevisionId: "o2",
        },
        {
          id: "book-roster",
          currentRevisionId: "r1",
          acceptedRevisionId: "r1",
        },
        // A newer style saved but not accepted yet: work citing the accepted one is fine.
        { id: "book-style", currentRevisionId: "s2", acceptedRevisionId: "s1" },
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
