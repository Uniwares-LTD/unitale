import assert from "node:assert/strict";
import { test } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { NextIntlClientProvider } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import en from "../messages/en.json";
import { ManagerModelCard } from "../src/project/booklets/manager-model-card";

// No faster model has passed the decision replay (#271).
test("Fast is disabled, and Strong stays enabled when Fast is saved", () => {
  for (const value of ["fast", "strong"] as const) {
    const html = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: {} as never },
        React.createElement(
          NextIntlClientProvider,
          { locale: "en", timeZone: "UTC", messages: en } as never,
          React.createElement(ManagerModelCard, {
            initial: {
              value,
              stored: value,
              storedState: "valid",
              shipped: "strong",
              version: "0".repeat(64),
              history: [],
            },
          }),
        ),
      ),
    );
    const radio = (id: string) =>
      html.match(new RegExp(`<button[^>]*id="manager-model-${id}"[^>]*>`))![0];
    assert.match(radio("fast"), / disabled=""/);
    assert.doesNotMatch(radio("strong"), / disabled=""/);
    assert.match(radio(value), /aria-checked="true"/);
  }
});
