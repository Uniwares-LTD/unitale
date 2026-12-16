import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssessmentV2 } from "../../src/lib/server/booklets/documents-v2";
import { newestPassing } from "../../src/lib/server/booklets/mcp-tools-v2";

// The acceptance search answered from reviews the exchange just recorded (#64) applies
// every condition of the database query and its order: newest createdAt, then _id.
const hash = (c: string) => c.repeat(64);
const revision = { _id: "rev-1", artifactId: "page-1", contentHash: hash("a") };
const want = {
  ownerId: "owner",
  productionId: "production",
  policyBinding: "policy",
  reviewerBinding: "reviewer",
  revision,
  targetIds: ["page-1"],
};
const row = (
  id: string,
  at: number,
  change: (r: AssessmentV2) => void = () => {},
) => {
  const r = {
    _id: id,
    ownerId: "owner",
    productionId: "production",
    callId: "call-" + id,
    policyBinding: "policy",
    reviewerBinding: "reviewer",
    complete: true,
    evidenceIds: [],
    createdAt: new Date(at),
    assessment: {
      disposition: "pass",
      targetHash: hash("a"),
      sources: [
        { artifactId: "page-1", revisionId: "rev-1", contentHash: hash("a") },
      ],
      coverage: { targetIds: ["page-1"], referencePositions: [] },
    },
  } as unknown as AssessmentV2;
  change(r);
  return r;
};

test("only a complete pass of this revision under the same bindings matches", () => {
  for (const change of [
    (r: AssessmentV2) => (r.ownerId = "other"),
    (r: AssessmentV2) => (r.productionId = "other"),
    (r: AssessmentV2) => (r.complete = false),
    (r: AssessmentV2) => (r.policyBinding = "other"),
    (r: AssessmentV2) => (r.reviewerBinding = "other"),
    (r: AssessmentV2) => (r.assessment.disposition = "repair"),
    (r: AssessmentV2) => (r.assessment.targetHash = hash("b")),
    (r: AssessmentV2) => (r.assessment.coverage.targetIds = ["page-2"]),
    (r: AssessmentV2) => (r.assessment.sources[0].revisionId = "rev-2"),
    (r: AssessmentV2) => (r.assessment.sources[0].contentHash = hash("b")),
  ])
    assert.equal(newestPassing([row("x", 1, change)], want), undefined);
  assert.equal(newestPassing([row("x", 1)], want)?._id, "x");
});

test("the newest match wins, and _id breaks a tie as the query sorts", () => {
  assert.equal(newestPassing([row("b", 1), row("a", 2)], want)?._id, "a");
  assert.equal(
    newestPassing([row("a", 5), row("c", 5), row("b", 5)], want)?._id,
    "c",
  );
  assert.equal(newestPassing([], want), undefined);
});
