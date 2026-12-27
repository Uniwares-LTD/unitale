import assert from "node:assert/strict";
import { test } from "node:test";
import { NextIntlClientProvider } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ar from "../messages/ar.json";
import en from "../messages/en.json";
import {
  QuestionChangeQuote,
  useQuestionChange,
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

/** Runs the hook outside a page: its state lives here and `read` calls it again. */
function runHook<T>(hook: () => T) {
  const slots: unknown[] = [];
  let at = 0;
  const internals = (
    React as unknown as Record<string, { H: unknown } | undefined>
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals);
  const dispatcher = {
    useState(initial: unknown) {
      const i = at++;
      if (!(i in slots)) slots[i] = initial;
      return [
        slots[i],
        (next: unknown) => {
          slots[i] = typeof next === "function" ? next(slots[i]) : next;
        },
      ];
    },
    useRef(initial: unknown) {
      const i = at++;
      return (slots[i] ??= { current: initial });
    },
  };
  return () => {
    const before = internals.H;
    internals.H = dispatcher;
    at = 0;
    try {
      return hook();
    } finally {
      internals.H = before;
    }
  };
}

test("a price that arrives after Cancel is not shown (#251)", async (t) => {
  const view = {
    productionId: "p",
    bookletId: "b",
    title: "",
    state: "in-progress",
    version: 3,
    expiresAt: null,
    completed: false,
    predecessorId: null,
    simulated: true,
    stages: { story: true, style: true, references: false },
    pages: { accepted: 0, total: 4 },
    gates: [],
    subjects: [],
    newVersion: false,
    locks: { pages: null, version: null },
    actions: {
      running: false,
      resume: false,
      continue: false,
      retry: null,
      revisions: [],
    },
  };
  const price = { quoteHash: "h", credits: 5, units: 1, availableCredits: 9 };
  let answer: (() => void) | undefined;
  let fails = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/csrf")) return Response.json({ token: "a".repeat(64) });
    if (init.method !== "POST") return Response.json(view);
    await new Promise<void>((done) => (answer = done));
    return fails ? Response.json({}, { status: 500 }) : Response.json(price);
  });
  const had = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: new URL("http://127.0.0.1/books/p"),
  });
  t.after(() => {
    if (had) Object.defineProperty(globalThis, "location", had);
    else Reflect.deleteProperty(globalThis, "location");
  });
  const read = runHook(() =>
    useQuestionChange(
      "p",
      {
        category: "reference",
        subjects: [
          { id: "ada", label: "Ada", soldOut: false },
          { id: "ben", label: "Ben", soldOut: false },
        ],
        soldOut: false,
      } as unknown as Parameters<typeof useQuestionChange>[1],
      () => assert.fail("nothing starts"),
    ),
  );
  const asked = {
    requestId: "ask-1",
    key: "key-1",
    reply: {
      version: 1 as const,
      kind: "answer" as const,
      choices: [],
      text: "x",
    },
  };
  const priced = async (run: Promise<void>, before?: () => void) => {
    for (let i = 0; !answer && i < 500; i++)
      await new Promise((done) => setTimeout(done, 2));
    assert.ok(answer, "the price was asked for");
    before?.();
    answer();
    answer = undefined;
    await run;
  };
  await priced(read().review(asked));
  assert.equal(read().quote?.credits, 5);
  for (fails of [false, true]) {
    const late = read().review(asked, ["ada"]);
    await priced(late, () => read().cancel());
    const { quote, problem, quoting, asked: open } = read();
    assert.deepEqual(
      { quote, problem, quoting, open },
      { quote: null, problem: null, quoting: false, open: null },
    );
  }
  // The next change is priced as usual.
  fails = false;
  await priced(read().review(asked));
  assert.equal(read().quote?.credits, 5);
});
