import assert from "node:assert/strict";
import { test } from "node:test";
import { NextIntlClientProvider } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ar from "../messages/ar.json";
import en from "../messages/en.json";
import type { BookletEntry } from "../src/project/booklets/application-contract";
import { NewVersionQuote } from "../src/project/booklets/new-version";
import {
  BookEntryConsentCard,
  resolveBookEntryChoice,
  type BookEntryProblem,
} from "../src/project/booklets/conversation/book-entry";

function makePack(
  catalogId: string,
  storyPages: number,
  credits: number,
  hashChar: string,
): NonNullable<BookletEntry["package"]> {
  return {
    catalogId,
    revision: 1,
    quoteHash: hashChar.repeat(64),
    credits,
    entitlementDays: null,
    storyPages,
    includeCover: true,
    maxCharacters: 3,
    maxLocations: 2,
    maxPanelsPerPage: 3,
    styleSamples: 1,
    languages: [
      { tag: "en", direction: "ltr" },
      { tag: "ar", direction: "rtl" },
    ],
    allowances: [],
    available: true,
  };
}

const pack4 = makePack("consumption:fixture-short", 4, 20, "a");
const pack8 = makePack("consumption:fixture-long", 8, 35, "b");
const pack12 = makePack("consumption:fixture-large", 12, 50, "c");

function renderCard(
  locale: "en" | "ar",
  entry: BookletEntry | null,
  options: {
    chosen?: string | null;
    problem?: BookEntryProblem | null;
    hasPendingStart?: boolean;
  } = {},
) {
  const state = resolveBookEntryChoice({
    entry,
    chosen: options.chosen ?? null,
    problem: options.problem ?? null,
    hasPendingStart: options.hasPendingStart ?? false,
  });
  const card = React.createElement(BookEntryConsentCard, {
    entry,
    sizes: state.sizes,
    pack: state.pack,
    available: state.available,
    missing: state.missing,
    showCoverageLine: state.showCoverageLine,
    loadFailed: false,
    retrying: false,
    starting: false,
    visibleProblem: state.visibleProblem,
    onRetryLoad: () => {},
    onChoose: () => {},
    onStart: () => {},
  });
  const html = renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider,
      {
        locale,
        timeZone: "UTC",
        messages: locale === "en" ? en : ar,
      } as React.ComponentProps<typeof NextIntlClientProvider>,
      card,
    ),
  );
  return { state, html };
}

test("multi-size low-balance browse shows only the size shortfall line", () => {
  const entry: BookletEntry = {
    package: pack4,
    packages: [pack4, pack8, pack12],
    availableCredits: 25,
  };
  const { state, html } = renderCard("en", entry, { chosen: pack12.catalogId });
  assert.equal(state.missing, 25);
  assert.equal(state.canStart, false);
  assert.equal(state.showCoverageLine, true);
  assert.match(html, /You need 25 more credits for this size\./);
  assert.doesNotMatch(html, /to start this book\./);
  assert.match(html, /Get credits/);
});

test("credit-refused start with multiple sizes renders one shortfall message", () => {
  const entry: BookletEntry = {
    package: pack4,
    packages: [pack4, pack8, pack12],
    availableCredits: 25,
  };
  const { state, html } = renderCard("en", entry, {
    chosen: pack12.catalogId,
    problem: "credits",
  });
  assert.equal(state.visibleProblem, "credits");
  assert.equal(state.showCoverageLine, false);
  assert.match(html, /You need 25 more credits to start this book\./);
  assert.doesNotMatch(html, /for this size\./);
  assert.match(html, /Get credits/);

  const arabic = renderCard("ar", entry, {
    chosen: pack12.catalogId,
    problem: "credits",
  });
  assert.match(arabic.html, /تحتاج إلى 25 رصيدًا إضافيًا لبدء هذا الكتاب\./);
  assert.doesNotMatch(arabic.html, /ينقصك/);
});

test("credit-refused start with one size renders the start-refusal notice once", () => {
  const entry: BookletEntry = {
    package: pack4,
    packages: [pack4],
    availableCredits: 5,
  };
  const { state, html } = renderCard("en", entry, { problem: "credits" });
  assert.equal(state.visibleProblem, "credits");
  assert.equal(state.showCoverageLine, false);
  assert.match(html, /You need 15 more credits to start this book\./);
  assert.doesNotMatch(html, /for this size\./);
});

test("returning with enough credits clears the prior credit-refusal notice", () => {
  const entry: BookletEntry = {
    package: pack4,
    packages: [pack4, pack8, pack12],
    availableCredits: 100,
  };
  const { state, html } = renderCard("en", entry, {
    chosen: pack12.catalogId,
    problem: "credits",
  });
  assert.equal(state.visibleProblem, null);
  assert.equal(state.canStart, true);
  assert.equal(state.showCoverageLine, true);
  assert.match(html, /Your credits cover 2 books of this size\./);
  assert.match(html, /Start my book/);
  assert.doesNotMatch(html, /more credits/);
});

test("unavailable notice renders once when no package or no single-package default is available", () => {
  const noneOnSale: BookletEntry = {
    package: null,
    packages: [],
    availableCredits: 100,
  };
  const oneWithoutDefault: BookletEntry = {
    package: null,
    packages: [pack4],
    availableCredits: 100,
  };
  const multiProblem: BookletEntry = {
    package: pack4,
    packages: [pack4, pack8],
    availableCredits: 100,
  };

  for (const [entry, problem] of [
    [noneOnSale, null],
    [oneWithoutDefault, null],
    [multiProblem, "unavailable"],
  ] as const) {
    const { html } = renderCard("en", entry, { problem });
    const matches = html.match(
      /Books aren’t available right now\. Please try again later\./g,
    );
    assert.equal(matches?.length, 1);
  }
});

test("the start card names the language the book will be made in", () => {
  const entry: BookletEntry = {
    package: pack4,
    packages: [pack4],
    availableCredits: 25,
  };
  assert.match(renderCard("en", entry).html, /Your book will be in English\./);
  assert.match(renderCard("ar", entry).html, /سيكون كتابك باللغة العربية\./);

  // A package without the page's language starts in its first one, as the server does.
  const arabicOnly = { ...pack4, languages: [pack4.languages[1]] };
  assert.match(
    renderCard("en", { ...entry, package: arabicOnly, packages: [arabicOnly] })
      .html,
    /Your book will be in Arabic\./,
  );
});

test("a new version can be cancelled with and without enough credits", () => {
  for (const available of [0, 25]) {
    const html = renderToStaticMarkup(
      React.createElement(
        NextIntlClientProvider,
        { locale: "en", timeZone: "UTC", messages: en } as React.ComponentProps<
          typeof NextIntlClientProvider
        >,
        React.createElement(NewVersionQuote, {
          state: {
            quote: { pack: pack4, available, key: "key", change: "A new hat" },
            missing: pack4.credits - available,
            starting: false,
          } as React.ComponentProps<typeof NewVersionQuote>["state"],
          onCancel: () => {},
        }),
      ),
    );
    assert.match(html, />Cancel<\/button>/, `${available} credits`);
  }
});
