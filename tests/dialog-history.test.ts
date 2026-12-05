import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dialogCloseStep,
  dialogLeftEntry,
  dialogOpenEntry,
} from "../src/project/components/conversation/use-dialog-history";

// Next.js keeps its router tree in history.state; the marker must keep it.
const next = { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: ["tree"] };

test("Back closes an open dialog and keeps the router state", () => {
  const opened = dialogOpenEntry(next, "reader");
  assert.equal(opened.method, "push");
  assert.deepEqual(opened.state, { ...next, unitaleDialog: "reader" });
  // On its own entry the dialog stays open; Back to the entry before closes it.
  assert.equal(dialogLeftEntry(opened.state, "reader"), false);
  assert.equal(dialogLeftEntry(next, "reader"), true);
  assert.equal(dialogLeftEntry(null, "reader"), true);
  // Closed by Back: nothing more to undo.
  assert.equal(dialogCloseStep(next, "reader", false), null);
});

test("closing with the dialog's controls steps back over its entry", () => {
  const { state } = dialogOpenEntry(next, "details");
  assert.equal(dialogCloseStep(state, "details", false), "back");
  // Another page's entry (a link was followed) is never stepped over.
  assert.equal(dialogCloseStep(next, "details", false), null);
});

test("a handoff lets the next dialog reuse the entry", () => {
  const reader = dialogOpenEntry(next, "reader").state;
  assert.equal(dialogCloseStep(reader, "reader", true), null);
  const details = dialogOpenEntry(reader, "details");
  assert.equal(details.method, "replace");
  assert.equal(details.state.unitaleDialog, "details");
  assert.equal(details.state.__NA, true);
  // So one Back from Book details returns to the book, not to the reader.
  assert.equal(dialogLeftEntry(next, "details"), true);
});

test("Forward to a closed dialog's entry leaves it closed and reusable", () => {
  const stale = dialogOpenEntry(next, "reader").state;
  // Reopening on that entry replaces it instead of stacking another one.
  assert.equal(dialogOpenEntry(stale, "reader").method, "replace");
});
