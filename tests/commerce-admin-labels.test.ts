import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codeNameLabel,
  commerceFieldHelp,
  commerceFieldLabel,
  formatMinorUnits,
  unixSecondsToIso,
} from "../src/lib/admin-labels";

const plain = (v: string | undefined) => v?.replace(/\s/g, " ");

test("commerce labels map known names and fall back to the generated title", () => {
  assert.equal(commerceFieldLabel("amountMinor"), "Amount (minor units)");
  assert.equal(commerceFieldLabel("kind"), "Kind");
  assert.equal(commerceFieldLabel("someNewField"), "Some new field");
  assert.equal(
    commerceFieldLabel("Provider definition"),
    "Provider definition",
  );
  for (const name of ["constructor", "__proto__"]) {
    assert.equal(typeof commerceFieldLabel(name), "string");
    assert.equal(commerceFieldHelp(name), undefined);
  }
});

test("generated labels are sentence case with acronyms kept", () => {
  assert.equal(codeNameLabel("executionProfileId"), "Execution profile ID");
  assert.equal(codeNameLabel("maxPanelsPerPage"), "Max panels per page");
  assert.equal(codeNameLabel("includeCover"), "Include cover");
  assert.equal(codeNameLabel("accountUids"), "Account UIDs");
  assert.equal(codeNameLabel("mcpURL"), "MCP URL");
  assert.equal(codeNameLabel("tag"), "Tag");
});

test("the catalog's product type is not labelled as Google Play's", () => {
  assert.equal(commerceFieldLabel("productType"), "Google Play product type");
  assert.equal(commerceFieldLabel("productType", "terms"), "Product type");
  assert.equal(
    commerceFieldLabel("productSchemaVersion", "terms"),
    "Product schema version",
  );
  assert.equal(commerceFieldHelp("productType", "terms"), undefined);
  assert.ok(commerceFieldHelp("productType"));
});

test("minor units use the currency's own decimals", () => {
  assert.equal(plain(formatMinorUnits(1999, "USD")), "USD 19.99");
  assert.equal(plain(formatMinorUnits(1999, "usd")), "USD 19.99");
  assert.equal(plain(formatMinorUnits(500, "JPY")), "JPY 500");
  assert.equal(plain(formatMinorUnits(1000, "KWD")), "KWD 1.000");
  assert.equal(formatMinorUnits(1999, undefined), undefined);
  assert.equal(formatMinorUnits(1999, "zzz"), undefined);
  assert.equal(formatMinorUnits(1999, "isk"), undefined);
  assert.equal(formatMinorUnits(undefined, "USD"), undefined);
  assert.equal(formatMinorUnits("1999", "USD"), undefined);
});

test("Unix timestamps are read as seconds", () => {
  assert.equal(unixSecondsToIso(1_793_750_400), "2026-11-04T00:00:00.000Z");
  assert.equal(unixSecondsToIso(null), undefined);
  assert.equal(unixSecondsToIso(1.5), undefined);
});
