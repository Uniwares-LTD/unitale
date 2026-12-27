import assert from "node:assert/strict";
import { test } from "node:test";
import { NextIntlClientProvider } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ar from "../messages/ar.json";
import en from "../messages/en.json";
import {
  QuestionChangeQuote,
  type useQuestionChange,
} from "../src/project/booklets/conversation/question-change";

type State = ReturnType<typeof useQuestionChange>;
const messages = { en, ar };
type Pressable = {
  onClick?: () => void;
  children?: React.ReactNode;
  disabled?: boolean;
};

/** Renders the price and returns its buttons in order, each with what pressing it does. */
function buttons(
  locale: "en" | "ar",
  state: { credits?: number; soldOut?: boolean; starting?: boolean },
  corrections = true,
) {
  const calls: string[] = [];
  const reply = {
    version: 1 as const,
    kind: "answer" as const,
    choices: [],
    text: "Make the bell ring first",
  };
  const props = {
    state: {
      asked: { requestId: "ask-1", key: "key-1", reply },
      quote: state.soldOut
        ? null
        : { credits: state.credits, available: 5, subjects: ["page-2"] },
      soldOut: !!state.soldOut,
      starting: !!state.starting,
      problem: null,
      choices: [],
      start: async () => void calls.push("start"),
      cancel: () => void calls.push("cancel"),
    } as unknown as State,
    onDrop: () => void calls.push("drop"),
    onDecline: corrections
      ? (sent: unknown) => {
          assert.equal(sent, reply);
          calls.push("decline");
        }
      : undefined,
  };
  const found: { text: string; disabled: boolean; press: () => string[] }[] =
    [];
  const walk = (node: React.ReactNode): void =>
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement<Pressable>(child)) return;
      const { onClick, children, disabled } = child.props;
      if (onClick)
        found.push({
          text: String(children),
          disabled: !!disabled,
          press: () => {
            calls.length = 0;
            onClick();
            return [...calls];
          },
        });
      else walk(children);
    });
  // Called inside a render, so its hooks work and its elements can be read.
  function Read() {
    const tree = QuestionChangeQuote(props);
    walk(tree);
    return tree;
  }
  const html = renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider,
      {
        locale,
        timeZone: "UTC",
        messages: messages[locale],
      } as React.ComponentProps<typeof NextIntlClientProvider>,
      React.createElement(Read),
    ),
  );
  for (const button of found) assert.ok(html.includes(button.text));
  return found;
}

for (const locale of ["en", "ar"] as const) {
  const ui = messages[locale].ui;
  const confirm = ui.m3339589ca259;
  const goOn = ui.m0c58a776bd06;
  const cancel = ui.m19766ed6ccb2;

  test(`a corrections question gives a way back from its price (#251, ${locale})`, () => {
    for (const [state, expected] of [
      [{ credits: 5 }, [confirm, goOn, cancel]],
      // Credits are missing.
      [{ credits: 9 }, [goOn, cancel]],
      // No change is left.
      [{ soldOut: true }, [goOn, cancel]],
    ] as const) {
      const shown = buttons(locale, state);
      assert.deepEqual(
        shown.map((b) => b.text),
        expected,
      );
      // Cancel sends nothing and drops no words; going on sends them once.
      assert.deepEqual(shown.at(-1)!.press(), ["cancel"]);
      assert.deepEqual(shown.at(-2)!.press(), ["decline"]);
    }
    assert.ok(
      buttons(locale, { credits: 5, starting: true }).at(-1)!.disabled,
      "no way back once the change is starting",
    );
  });

  test(`other questions keep their one way out (${locale})`, () => {
    const texts = (state: Parameters<typeof buttons>[1]) =>
      buttons(locale, state, false).map((b) => b.text);
    assert.deepEqual(texts({ credits: 5 }), [confirm, cancel]);
    assert.deepEqual(texts({ credits: 9 }), [cancel]);
    assert.deepEqual(texts({ soldOut: true }), [goOn]);
  });
}
