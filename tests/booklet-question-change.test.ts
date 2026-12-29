import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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
  state: {
    credits?: number;
    soldOut?: boolean;
    starting?: boolean;
    asking?: boolean;
    refused?: boolean;
  },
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
      asking: !!state.asking,
      refused: !!state.refused,
      choose: (kind: string) => void calls.push("choose " + kind),
      quote:
        state.soldOut || state.asking || state.refused
          ? null
          : { credits: state.credits, available: 5, subjects: ["page-2"] },
      soldOut: !!state.soldOut,
      starting: !!state.starting,
      problem: null,
      choices: [],
      start: async () => void calls.push("start"),
      cancel: () => void calls.push("cancel"),
    } as unknown as State,
    onCancel: () => void calls.push("decline"),
    cancelLabel: messages[locale].ui.m1c5c33202f9c,
    onDrop: () => void calls.push("drop"),
    decline: corrections,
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
  const keep = ui.m1c5c33202f9c;

  test(`a proposed change always has a way out (#251, G21, ${locale})`, () => {
    for (const [state, expected] of [
      [{ credits: 5 }, [confirm, keep]],
      // Credits are missing.
      [{ credits: 9 }, [keep]],
      // No change is left: the book goes on without it.
      [{ soldOut: true }, [ui.m0c58a776bd06]],
    ] as const) {
      const shown = buttons(locale, state);
      assert.deepEqual(
        shown.map((b) => b.text),
        expected,
      );
      // It tells the Manager, so the question is answered and the book goes on.
      assert.deepEqual(shown.at(-1)!.press(), ["decline"]);
    }
    assert.ok(
      buttons(locale, { credits: 5, starting: true }).at(-1)!.disabled,
      "no way back once the change is starting",
    );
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
    useCallback: (callback: unknown) => callback,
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

test("a price that arrives after Cancel is not shown (#251)", async (t) => {
  const price = { quoteHash: "h", credits: 5, units: 1, availableCredits: 9 };
  let answer: (() => void) | undefined;
  let fails = false;
  const sent: string[][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/csrf")) return Response.json({ token: "a".repeat(64) });
    if (init.method !== "POST") return Response.json(view);
    sent.push(JSON.parse(String(init.body)).subjects);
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
  // Priced again with nothing ticked (a failed send), it asks for all and ticks none.
  fails = false;
  await priced(read().review(asked));
  assert.deepEqual(read().quote?.subjects, []);
  await priced(read().review(asked));
  assert.deepEqual(sent.at(-1), ["ada", "ben"]);
  assert.deepEqual(read().quote?.subjects, []);
  read().cancel();
  // The next change is priced as usual.
  fails = false;
  await priced(read().review(asked));
  assert.equal(read().quote?.credits, 5);
  // The page keeps this between questions: another question's change starts unticked,
  // whatever was ticked at the one before it.
  read().pick("ada", true);
  await priced(Promise.resolve());
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(read().quote?.subjects, ["ada"]);
  await priced(read().review({ ...asked, requestId: "ask-2" }));
  assert.deepEqual(sent.at(-1), ["ada", "ben"]);
  assert.deepEqual(read().quote?.subjects, []);
  // A start that ends after the next question opened leaves that question's price alone.
  const waiting = read().start();
  assert.equal(read().starting, true);
  for (let i = 0; !answer && i < 500; i++)
    await new Promise((done) => setTimeout(done, 2));
  const endStart = answer!;
  answer = undefined;
  read().cancel();
  await priced(read().review({ ...asked, requestId: "ask-3" }));
  fails = true;
  endStart();
  await waiting;
  const next = read();
  assert.equal(next.quote?.credits, 5);
  assert.deepEqual(
    [next.starting, next.retrying, next.problem, next.asked?.requestId],
    [false, false, null, "ask-3"],
  );
});

for (const locale of ["en", "ar"] as const) {
  const ui = messages[locale].ui;
  const [look, words] = [ui.md5e06f4ea32b, ui.m0620cc4cfa68];
  const [goOn, cancel] = [ui.m0c58a776bd06, ui.m19766ed6ccb2];

  test(`a locked story's change says what it is about, and can be refused (#309, ${locale})`, () => {
    const asking = buttons(locale, { asking: true });
    assert.deepEqual(
      asking.map((b) => b.text),
      [look, words, cancel],
    );
    assert.deepEqual(asking[0].press(), ["choose look"]);
    assert.deepEqual(asking[1].press(), ["choose words"]);
    // Refused: the change is dropped or reworded; there is nothing to confirm.
    const refused = buttons(locale, { refused: true }, false);
    assert.deepEqual(
      refused.map((b) => b.text),
      [goOn, cancel],
    );
    assert.deepEqual(refused[0].press(), ["cancel", "drop"]);
    assert.deepEqual(refused[1].press(), ["cancel"]);
    // Where the words must answer the question, the refused ones are never sent.
    const corrections = buttons(locale, { refused: true });
    assert.deepEqual(
      corrections.map((b) => b.text),
      [cancel],
    );
  });
}

test("a new name or title is refused before any price, work or charge (#309)", async (t) => {
  const { sent, fail } = page(t);
  const asked = {
    requestId: "ask-1",
    key: "key-1",
    reply: {
      version: 1 as const,
      kind: "answer" as const,
      choices: [],
      text: "Please change only the title.",
    },
  };
  const scope = (category: string) =>
    ({
      category,
      subjects: category === "story" ? [] : [{ id: "one", label: "One" }],
      soldOut: false,
    }) as unknown as Parameters<typeof useQuestionChange>[1];
  const hook = (category: string, locked: boolean) =>
    runHook(() =>
      useQuestionChange(
        "p",
        scope(category),
        () => assert.fail("nothing starts"),
        locked,
      ),
    );
  // The style sample (Mehdi's title), a character (Pim to Rolo) and a page alike.
  for (const category of ["style", "reference", "page"]) {
    sent.length = 0;
    const read = hook(category, true);
    await read().review(asked);
    assert.deepEqual([read().asking, read().refused], [true, false]);
    read().choose("words");
    assert.deepEqual([read().asking, read().refused], [false, true]);
    await read().start();
    assert.deepEqual(sent, [], "nothing was read, priced or started");
    // Reworded, it is asked about again; how it looks is priced as usual.
    read().cancel();
    assert.deepEqual([read().asking, read().refused], [false, false]);
    await read().review(asked);
    read().choose("look");
    for (let i = 0; !read().quote && i < 500; i++)
      await new Promise((done) => setTimeout(done, 2));
    assert.equal(read().quote?.credits, 5);
    assert.equal(read().asking, false);
    assert.deepEqual(sent, ["quote-revision"]);
  }
  // A failed price unlocks the text: a new name typed then is asked about, not priced.
  sent.length = 0;
  fail.next = true;
  const again = hook("reference", true);
  await again().review(asked);
  again().choose("look");
  for (let i = 0; !again().problem && i < 500; i++)
    await new Promise((done) => setTimeout(done, 2));
  assert.equal(again().problem, "failed");
  await again().review({
    ...asked,
    reply: { ...asked.reply, text: "Please rename Pim to Rolo." },
  });
  assert.deepEqual([again().asking, again().quote], [true, null]);
  assert.deepEqual(sent, ["quote-revision"], "only the failed price was asked");
  // While the story is open, a change is priced at once, as before.
  const open = hook("story", false);
  await open().review(asked);
  assert.equal(open().quote?.credits, 5);
  assert.equal(open().asking, false);
});

/** The book's page address and its server: a view, and a price of 5 credits. */
function page(t: TestContext) {
  const sent: string[] = [];
  const fail = { next: false };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/csrf")) return Response.json({ token: "a".repeat(64) });
    if (init.method !== "POST") return Response.json(view);
    sent.push(JSON.parse(String(init.body)).action);
    if (fail.next) {
      fail.next = false;
      return Response.json({ error: { code: "INTERNAL" } }, { status: 500 });
    }
    return Response.json({
      quoteHash: "h",
      credits: 5,
      units: 1,
      availableCredits: 9,
    });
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
  return { sent, fail };
}
