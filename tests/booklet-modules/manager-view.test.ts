/* eslint-disable @typescript-eslint/no-explicit-any -- The context is untyped JSON, as the Manager reads it. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  contextLimits,
  excerptOf,
} from "../../src/lib/server/booklets/exchange-v2";
import { managerView } from "../../src/lib/server/booklets/manager-view-v2";

// #64 P1b. The long fixture is the largest context staging's Manager read (journey
// r3-fix1-1, 2026-12-17: 37,160 bytes, four story pages specified, 14 saved artifacts),
// in the shape the app sent then. Its contents are cut to excerpts as the app cuts them now,
// and its stand-in `latest` (the Manager's own reasoning row, no longer chosen) is dropped.
const long = (): any => {
  const context = JSON.parse(
    readFileSync(
      new URL("./fixtures/long-context-r3-fix1-1.json", import.meta.url),
      "utf8",
    ),
  );
  context.contents = Object.fromEntries(
    Object.entries(context.contents).map(([id, content]: [string, any]) => {
      const text = JSON.stringify(content);
      return [
        id,
        {
          kind: content.kind,
          revisionId: "rev-" + id,
          bytes: Buffer.byteLength(text),
          excerpt: excerptOf(text, contextLimits.excerpt),
        },
      ];
    }),
  );
  context.latest = null;
  return context;
};
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** Every key at any depth, skipping a work result's own payload. */
function keys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keys(v, out);
  else if (value && typeof value === "object")
    for (const [key, v] of Object.entries(value)) {
      out.push(key);
      if (key !== "result") keys(v, out);
    }
  return out;
}

test("the long fixture's view fits the 24 KiB cap with every fact the Manager chooses with", () => {
  const context = long();
  const view = managerView(context);
  // Measured 2026-12-17: 37,160 bytes as sent, 19,711 as the view (before latest).
  assert.ok(size(view) <= contextLimits.total, String(size(view)));
  assert.ok(size(view) < size(context) * 0.8);
  // No hash, binding, fence or document handle reaches the Manager.
  const hidden = keys(view).filter(
    (key) =>
      /(Hash|Binding|Document)$/.test(key) ||
      ["contentHash", "sha256", "fence", "requestKeys"].includes(key),
  );
  assert.deepEqual(hidden, []);
  assert.ok(view.work.every((row: any) => !("document" in row)));
  for (const flag of Object.keys(view))
    assert.ok(!flag.endsWith("Complete"), flag);
  // Every fact the guard keeps for the Manager's choices is still there.
  for (const fact of [
    "usage",
    "state",
    "index",
    "work",
    "assessments",
    "production",
  ])
    assert.ok(fact in view, fact);
  assert.deepEqual(view.usage, context.usage);
});

test("each current revision appears once, in sources, in index order", () => {
  const context = long();
  const view = managerView(context);
  const expected = context.index.flatMap((subject: any) =>
    subject.artifacts
      .filter((a: any) => typeof a.currentRevisionId === "string")
      .map((a: any) => ({ artifactId: a.id, revisionId: a.currentRevisionId })),
  );
  assert.deepEqual(view.sources, expected);
  const text = JSON.stringify({ ...view, sources: [], latest: null });
  for (const { revisionId } of view.sources)
    assert.ok(!text.includes(revisionId), revisionId);
  // The index says what is saved and accepted, without the IDs.
  const concept = view.index[0].artifacts.find(
    (a: any) => a.id === "book-concept",
  );
  assert.deepEqual(concept, {
    id: "book-concept",
    kind: "concept",
    saved: true,
    accepted: "current",
  });
  const manifest = view.index[0].artifacts.find(
    (a: any) => a.id === "book-manifest",
  );
  assert.deepEqual([manifest.saved, manifest.accepted], [false, null]);
  // A reviewed revision is named once, by its review.
  const reviewed = view.assessments[0];
  assert.deepEqual(Object.keys(reviewed).sort(), [
    "assessmentId",
    "complete",
    "disposition",
    "findings",
    "limitations",
    "mode",
    "reviewed",
    "targetIds",
  ]);
});

test("what the bounded facts left out is listed, not flagged", () => {
  const view = managerView({
    ...long(),
    indexOmitted: ["page-9"],
    contentsOmitted: ["book-manuscript"],
    workOmitted: 3,
    assessmentsOmitted: 1,
    correctionsOmitted: 0,
  });
  assert.deepEqual(view.indexOmitted, ["page-9"]);
  assert.deepEqual(view.contentsOmitted, ["book-manuscript"]);
  assert.deepEqual(
    [view.workOmitted, view.assessmentsOmitted, view.correctionsOmitted],
    [3, 1, 0],
  );
  const empty = managerView({});
  assert.deepEqual(
    [empty.indexOmitted, empty.contentsOmitted, empty.workOmitted],
    [[], [], 0],
  );
});

test("a stand-in latest stays marked, and its result is sent without hashes", () => {
  const latest = {
    callId: "cast-1",
    service: "story-planner",
    operation: "cast",
    status: "succeeded",
    result: { items: [{ itemId: "i", contentHash: "kept" }] },
    standIn: true,
  };
  const view = managerView({ ...long(), latest });
  assert.deepEqual(view.latest, {
    ...latest,
    result: { items: [{ itemId: "i" }] },
  });
  // A correction's registration names the work's correction root.
  const work = managerView({
    ...long(),
    work: [{ callId: "w", correctionRootId: "root-1", requestHash: "h" }],
  }).work;
  assert.deepEqual(work, [{ callId: "w", correctionRootId: "root-1" }]);
});
