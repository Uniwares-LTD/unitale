import assert from "node:assert/strict";
import { test } from "node:test";
import { NextIntlClientProvider } from "next-intl";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ar from "../messages/ar.json";
import en from "../messages/en.json";
import type {
  BookletChangeEffect,
  BookletLockStage,
} from "../src/project/booklets/application-contract";
import {
  CheckpointNote,
  LockedHint,
} from "../src/project/booklets/conversation/change-notes";
import { ReplyDock } from "../src/project/booklets/conversation/book-conversation";
import {
  QuestionChangeQuote,
  type useQuestionChange,
} from "../src/project/booklets/conversation/question-change";

// #309, points 1, 4 and 5: what the reply box says about changes and locks.

const text = (locale: "en" | "ar", node: React.ReactElement) =>
  renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider,
      {
        locale,
        timeZone: "UTC",
        messages: locale === "ar" ? ar : en,
      } as React.ComponentProps<typeof NextIntlClientProvider>,
      node,
    ),
  )
    .replace(/<[^>]+>/g, "\n")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\n+/g, "\n");

const effect: BookletChangeEffect = {
  redo: { story: false, style: true, references: 2, pages: 0 },
  redraw: { samples: 1, references: 1, pages: 0 },
  keep: { story: true, style: false, references: 0, pages: 0 },
  locksNext: "style",
};
function card(
  locale: "en" | "ar",
  value: BookletChangeEffect | null,
  { subjects = ["a"], choices = [] as { id: string; label: string }[] } = {},
) {
  const state = {
    quote: { subjects, credits: 3, available: 10, effect: value },
    problem: null,
    choices,
  } as unknown as ReturnType<typeof useQuestionChange>;
  return text(locale, React.createElement(QuestionChangeQuote, { state }));
}

test("the price card says what is redone, what stays and what locks next", () => {
  const shown = card("en", effect);
  assert.match(shown, /Will be redone: Style, 1 character or place\n/);
  // A redrawn picture is named once.
  assert.match(
    shown,
    /Pictures to draw again: 1 style sample, 1 character or place\n/,
  );
  assert.match(shown, /Stays as it is: Story\n/);
  assert.match(shown, /Locks next: the style,/);
  assert.match(shown, /Uses 3 credits\. You have 10\./);
  const arabic = card("ar", effect);
  assert.match(arabic, /سيُعاد العمل على: الأسلوب/);
  assert.match(arabic, /يبقى كما هو: القصة/);
  assert.doesNotMatch(arabic, /redone|Locks|draw again/);
});

test("the card leaves out empty lines, and any effect when nothing is ticked", () => {
  const none = { story: false, style: false, references: 0, pages: 0 };
  const shown = card("en", {
    redo: { ...none, story: true },
    redraw: { samples: 0, references: 0, pages: 0 },
    keep: none,
    locksNext: null,
  });
  assert.match(shown, /Will be redone: Story\n/);
  assert.doesNotMatch(shown, /draw again|Stays|Locks/);
  assert.doesNotMatch(card("en", null), /redone/);
  const choices = [
    { id: "a", label: "Fox" },
    { id: "b", label: "Owl" },
  ];
  assert.doesNotMatch(card("en", effect, { subjects: [], choices }), /redone/);
});

test("typed text names the locked stages and the way to change them", () => {
  const hint = (locale: "en" | "ar", locked: BookletLockStage[]) =>
    text(locale, React.createElement(LockedHint, { id: "h", locked }));
  assert.equal(hint("en", []), "");
  const shown = hint("en", ["story", "style"]);
  assert.match(shown, /in this book any more: Story, Style\./);
  assert.match(shown, /ordinary answer/);
  assert.match(
    shown,
    /ask to change a page, before or after the book is finished/,
  );
  assert.match(hint("ar", ["story"]), /القصة.*نسخة جديدة مدفوعة/);
});

const checkpoint = (id: string, finish = true) => ({
  type: "question" as const,
  id,
  kind: "single" as const,
  prompt: "Right?",
  options: [
    { id: "continue", label: "Looks good, continue" },
    ...(finish
      ? [{ id: "finish", label: "Make the rest without asking me" }]
      : []),
  ],
  freeText: true,
});
const note = (
  part: React.ComponentProps<typeof CheckpointNote>["part"],
  locked: BookletLockStage[] = [],
  locale: "en" | "ar" = "en",
) => text(locale, React.createElement(CheckpointNote, { part, locked }));

test("each checkpoint says what locks, and that making the rest locks all three", () => {
  assert.match(note(checkpoint("story")), /the story locks/);
  assert.match(note(checkpoint("style"), ["story"]), /the style locks/);
  assert.match(
    note(checkpoint("characters"), ["story", "style"]),
    /the characters and places lock/,
  );
  assert.match(
    note(checkpoint("story")),
    /“Make the rest without asking me”, the story, style and characters will all lock/,
  );
  assert.doesNotMatch(note(checkpoint("story", false)), /all lock/);
  assert.match(note(checkpoint("story"), [], "ar"), /تُقفل القصة/);
  // The style gallery has no question of its own.
  assert.match(
    note({ type: "styles", prompt: "Which?", options: [] }),
    /style/,
  );
});

test("other questions, and stages already locked, get no lock line", () => {
  assert.equal(note(null), "");
  assert.equal(note({ ...checkpoint("mood") }), "");
  assert.equal(note({ ...checkpoint("story"), options: [] }), "");
  assert.equal(note(checkpoint("story"), ["story", "style", "references"]), "");
  assert.doesNotMatch(note(checkpoint("story"), ["story"]), /you continue/);
});

test("the reply box shows both: the checkpoint's line, and the hint once text is typed", () => {
  const dock = (draft: string, locked: BookletLockStage[], late = false) => {
    const turn = {
      requestId: "00000000-0000-4000-8000-000000000001",
      createdAt: "2026-12-25T00:00:00.000Z",
      status: late ? "expired" : "open",
      turn: { version: 1, parts: [checkpoint("style")] },
    };
    const props = {
      productionId: "p",
      simulatedParts: [],
      language: "en",
      turn: late ? null : turn,
      late: late ? turn : null,
      working: false,
      sending: false,
      unconfirmed: false,
      draft,
      setDraft() {},
      reviewDrafts: {},
      setReviewDrafts() {},
      onSend: async () => null,
      change: null,
      locked,
      changing: { quote: null, problem: null, starting: false, choices: [] },
      onSendLate: async () => null,
      refocusRef: { current: false },
    } as unknown as React.ComponentProps<typeof ReplyDock>;
    return text(
      "en",
      React.createElement(
        AppRouterContext.Provider,
        { value: {} as never },
        React.createElement(ReplyDock, props),
      ),
    );
  };
  const quiet = dock("", ["story"]);
  assert.match(quiet, /the style locks/);
  assert.doesNotMatch(quiet, /ordinary answer/);
  assert.match(dock("A blue fox", ["story"]), /any more: Story\. Your message/);
  assert.match(dock("A blue fox", ["story"], true), /ordinary answer/);
  assert.doesNotMatch(dock("A blue fox", []), /ordinary answer/);
});
