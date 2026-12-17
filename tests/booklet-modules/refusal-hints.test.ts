import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// One-package P1a: every refusal the booklet Manager can receive starts with what to do,
// within 100 characters, so the hint survives the 160-character journal note that
// carries "Refused <action>: " before it. This scans the refusal sites of the modules an
// exchange runs; a message without an imperative first clause fails.

const modules = [
  "guard-v2",
  "fills-v2",
  "work-v2",
  "exchange-v2",
  "mcp-tools-v2",
  "repository-v2",
  "guards",
  "media",
  "context",
  "reconcile-v2",
];
/** The verbs a hint may start with: each names an action the Manager can take. */
export const hintVerbs = [
  "Accept",
  "Add",
  "Answer",
  "Ask",
  "Assemble",
  "Check",
  "Choose",
  "Cite",
  "Complete",
  "Continue",
  "Copy",
  "Correct",
  "Create",
  "Dispatch",
  "Draw",
  "Give",
  "Include",
  "Index",
  "Keep",
  "Leave",
  "Mark",
  "Match",
  "Name",
  "Omit",
  "Pause",
  "Prepare",
  "Put",
  "Read",
  "Reconcile",
  "Record",
  "Reduce",
  "Register",
  "Remove",
  "Repartition",
  "Request",
  "Restart",
  "Retain",
  "Retry",
  "Review",
  "Revise",
  "Run",
  "Save",
  "Select",
  "Send",
  "Set",
  "Split",
  "Start",
  "Use",
  "Wait",
];
const sites =
  /\b(bookletConflict|GuardReject|FillRefusal)\(\s*(?:\n\s*)?(["'`])((?:\\.|(?!\2)[^\\])*)\2/g;

function messages(file: string) {
  const text = readFileSync(`src/lib/server/booklets/${file}.ts`, "utf8");
  const found: { message: string; line: number }[] = [];
  for (const match of text.matchAll(sites)) {
    const message = match[3]
      .replace(/\$\{[^}]*\}/g, "X")
      .replace(/\\(.)/g, "$1");
    found.push({
      message,
      line: text.slice(0, match.index).split("\n").length,
    });
  }
  return found;
}

test("every refusal an exchange can send starts with what to do", () => {
  const missing: string[] = [];
  let count = 0;
  for (const file of modules)
    for (const { message, line } of messages(file)) {
      count++;
      const first = message.split(/: |\. |; /)[0];
      const verb = first.split(/[\s,]/)[0];
      if (!hintVerbs.includes(verb) || first.length > 100)
        missing.push(
          `${file}.ts:${line} ${JSON.stringify(message.slice(0, 120))}`,
        );
    }
  assert.ok(count > 100, "refusal sites found: " + count);
  assert.deepEqual(
    missing,
    [],
    missing.length + " refusals without a hint first",
  );
});
