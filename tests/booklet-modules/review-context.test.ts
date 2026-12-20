import assert from "node:assert/strict";
import test from "node:test";
import {
  trimReviewContext,
  withoutDroppedContext,
} from "../../src/lib/server/booklets/work-v2";

const MiB = 1024 * 1024;
const ref = (assetId: string, bytes: number) => ({
  assetId,
  sha256: "a".repeat(64),
  bytes,
});

test("a review over the transfer leaves out trailing context pictures, never targets or paired references (P7 real journey 3)", () => {
  const child = {
    service: "quality-reviewer",
    items: [
      {
        input: {
          referencePositions: [0, 1],
          continuityPairs: [{ pageId: "page-1", referenceAssetId: "paired" }],
        },
      },
    ],
    references: [
      ref("page-1", 2 * MiB),
      ref("page-2", 2 * MiB),
      ref("paired", 2 * MiB),
      ref("extra-1", 1 * MiB),
      ref("extra-2", 2 * MiB),
    ],
  };
  trimReviewContext(child);
  assert.deepEqual(
    child.references.map((r) => r.assetId),
    ["page-1", "page-2", "paired", "extra-1"],
  );

  // A left-out picture's reference revision is no longer cited; the others stay.
  const source = (artifactId: string, content: object) => ({
    artifactId,
    revisionId: "rev-" + artifactId,
    contentHash: "c".repeat(64),
    content,
  });
  const reference = (assetId: string) => ({
    kind: "reference",
    asset: { assetId, sha256: "a".repeat(64) },
  });
  const cited = withoutDroppedContext({
    childRequest: {
      ...child,
      sources: [
        source("manifest", { kind: "book-manifest" }),
        source("paired-reference", reference("paired")),
        source("extra-1-reference", reference("extra-1")),
        source("extra-2-reference", reference("extra-2")),
      ],
    },
  }) as { childRequest: { sources: { artifactId: string }[] } };
  assert.deepEqual(
    cited.childRequest.sources.map((s) => s.artifactId),
    ["manifest", "paired-reference", "extra-1-reference"],
  );

  // Within the transfer nothing is left out.
  const fits = { ...child, references: [ref("page-1", MiB), ref("x", MiB)] };
  trimReviewContext(fits);
  assert.equal(fits.references.length, 2);

  // Targets alone over the transfer stay, so the request is refused with what to do.
  const targets = {
    ...child,
    references: [ref("page-1", 5 * MiB), ref("page-2", 5 * MiB)],
  };
  trimReviewContext(targets);
  assert.equal(targets.references.length, 2);

  // Other services' references are untouched.
  const other = {
    ...child,
    service: "image-executor",
    references: [ref("a", 5 * MiB), ref("b", 5 * MiB)],
  };
  trimReviewContext(other);
  assert.equal(other.references.length, 2);
});
