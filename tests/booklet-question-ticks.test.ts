import assert from "node:assert/strict";
import { test } from "node:test";
import { NextIntlClientProvider } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ar from "../messages/ar.json";
import en from "../messages/en.json";
import {
  firstTicked,
  QuestionChangeQuote,
  type useQuestionChange,
} from "../src/project/booklets/conversation/question-change";

const cast = ["mina", "sam", "pepper", "keeper"].map((id) => ({
  id,
  label: id,
  soldOut: false,
}));
type State = ReturnType<typeof useQuestionChange>;

function render(
  locale: "en" | "ar",
  subjects: string[],
  credits: number,
  quoting = false,
) {
  const state = {
    quote: {
      requestId: "r",
      subjects,
      version: 1,
      quoteHash: "h",
      credits,
      available: 5,
    },
    problem: null,
    soldOut: false,
    quoting,
    starting: false,
    retrying: false,
    choices: cast,
  } as unknown as State;
  return renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider,
      { locale, messages: locale === "en" ? en : ar, timeZone: "UTC" } as never,
      React.createElement(QuestionChangeQuote, { state, onDrop: () => {} }),
    ),
  );
}
const ticked = (html: string) =>
  html.match(/aria-checked="true"/g)?.length ?? 0;
// The Start button alone: the ticks can be disabled too.
const startDisabled = (html: string) => {
  const start = html
    .match(/<button.*?<\/button>/g)
    ?.find((button) =>
      [en, ar].some((m) => button.includes(m.ui.m3339589ca259)),
    );
  assert.ok(start, "the Start button is shown");
  return /^<button[^>]*\sdisabled=""/.test(start);
};

test("a change among several characters starts with none ticked (#251)", () => {
  assert.deepEqual(
    firstTicked({ category: "reference", subjects: cast, soldOut: false }),
    [],
  );
  // One character shown, or a whole stage: there is nothing to choose.
  assert.deepEqual(
    firstTicked({
      category: "reference",
      subjects: cast.slice(0, 1),
      soldOut: false,
    }),
    ["mina"],
  );
  assert.deepEqual(
    firstTicked({
      category: "style",
      subjects: cast.slice(0, 2),
      soldOut: false,
    }),
    ["mina", "sam"],
  );
});

test("nothing ticked shows no price, no shortfall, and cannot start (#251)", () => {
  for (const locale of ["en", "ar"] as const) {
    const messages = locale === "en" ? en : ar;
    // All four would cost 12 and the creator has 5.
    const none = render(locale, [], 12);
    assert.equal(ticked(none), 0);
    assert.ok(startDisabled(none));
    assert.ok(!none.includes("/credits"));
    assert.ok(!none.includes("12"));
    assert.ok(none.includes(messages.ui.me6cbf7faa1b8));
    const one = render(locale, ["sam"], 0);
    assert.equal(ticked(one), 1);
    assert.ok(!startDisabled(one));
    assert.ok(one.includes(messages.ui.mc286b09f35f1));
    assert.ok(render(locale, ["sam"], 12).includes("/credits"));
  }
});

test("a change cannot start while a new tick is being priced (#251)", () => {
  assert.ok(startDisabled(render("en", ["mina"], 0, true)));
  assert.ok(!startDisabled(render("en", ["mina"], 0)));
});
