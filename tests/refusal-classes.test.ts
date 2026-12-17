import assert from "node:assert/strict";
import { test } from "node:test";
import * as classes from "../scripts/dify/refusal-classes.mjs";

const classify = classes.classifyRefusal as (reason: string) => string;

// #64, P3: the scan's rules put the audit's refusals in the audit's classes.
test("refusal reasons fall in the audit's classes", () => {
  const cases: [string, string][] = [
    [
      "items.0.input: Invalid input: expected object, received undefined",
      "shape",
    ],
    ["items must be a list of objects, each with a string itemId.", "shape"],
    [
      "request_json must be one JSON object holding this action's arguments.",
      "shape",
    ],
    ['pageRole: Invalid option: expected one of "cover"|"story"', "known-set"],
    ["Unsupported action; choose one of the allowed actions.", "known-set"],
    ["Acceptance identity mismatch.", "identity"],
    ["Revision 3f2a not found", "identity"],
    ["The cited source differs from its revision", "identity"],
    [
      "Everything in this index request is already indexed (see context.index).",
      "state",
    ],
    ["Durable correction allowance exhausted for this target.", "state"],
    ["The style copy has words added to the stored text", "copied"],
    ["Something nobody classified", "other"],
    ["", "other"],
  ];
  for (const [reason, expected] of cases)
    assert.equal(classify(reason), expected, reason);
});

test("counts, formatting and the median", () => {
  const counts = classes.countByClass([
    "items must be a list of objects",
    "Acceptance identity mismatch.",
    "Acceptance identity mismatch.",
  ]);
  assert.equal(counts.identity, 2);
  assert.equal(counts.shape, 1);
  assert.equal(classes.formatCounts(counts), "identity 2, shape 1");
  assert.equal(classes.formatCounts(classes.countByClass([])), "none");
  assert.equal(classes.median([3, 1, 2]), 2);
  assert.equal(classes.median([4, 1, 2, 3]), 2.5);
  assert.equal(classes.median([]), null);
});
