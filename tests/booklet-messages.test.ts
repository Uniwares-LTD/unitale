import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranslator } from "next-intl";
import ar from "../messages/ar.json";
import en from "../messages/en.json";

test("the book price line agrees with the number of credits", () => {
  const price = (locale: "en" | "ar", credits: number) =>
    createTranslator({
      locale,
      messages: locale === "en" ? en : (ar as typeof en),
      namespace: "ui",
    })("mcc1d89950812", { credits, available: 12 });
  assert.equal(price("en", 1), "Uses 1 credit. You have 12.");
  assert.equal(price("en", 5), "Uses 5 credits. You have 12.");
  assert.equal(price("ar", 1), "يستخدم رصيدًا واحدًا. لديك 12.");
  assert.equal(price("ar", 2), "يستخدم رصيدين. لديك 12.");
  assert.equal(price("ar", 5), "يستخدم 5 أرصدة. لديك 12.");
  assert.equal(price("ar", 12), "يستخدم 12 رصيدًا. لديك 12.");
  assert.equal(price("ar", 100), "يستخدم 100 رصيد. لديك 12.");
});

test("#325: the message after a delete names the list as its heading does", () => {
  for (const { ui } of [en, ar])
    assert.ok(ui.m501754bfa8da.includes(ui.m90a0c00f7933));
});
