import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeRecord, summaryText } from "../src/lib/record-summary";

test("summarizeRecord labels values, formats money and tabulates allowances", () => {
  const summary = summarizeRecord({
    kind: "consumption",
    terms: {
      price: { amountMinor: 1999, currency: "USD" },
      offerId: null,
      allowances: [
        { category: "text", unit: "request", included: 2, extraCredits: null },
      ],
      offerIds: ["a", "b"],
    },
  });
  assert.equal(summary.kind, "fields");
  if (summary.kind !== "fields") return;
  assert.deepEqual(summary.items[0], {
    key: "kind",
    label: "Kind",
    value: { kind: "text", text: "consumption" },
  });
  const terms = summary.items[1].value;
  assert.equal(terms.kind, "fields");
  if (terms.kind !== "fields") return;
  const [price, offerId, allowances, offerIds] = terms.items;
  assert.equal(price.label, "Price");
  assert.equal(price.value.kind, "fields");
  if (price.value.kind !== "fields") return;
  assert.equal(price.value.items[0].label, "Amount (minor units)");
  assert.match(
    JSON.stringify(price.value.items[0].value),
    /"1999 \(USD\s19\.99\)"/,
  );
  assert.equal(price.value.items[1].label, "Currency (ISO 4217)");
  assert.deepEqual(offerId.value, { kind: "text", text: "None" });
  assert.deepEqual(allowances.value, {
    kind: "table",
    columns: [
      "Revision category",
      "Counted per",
      "Included revisions",
      "Credits per extra revision",
    ],
    rows: [["text", "request", "2", "None"]],
  });
  assert.deepEqual(offerIds.value, { kind: "text", text: "a, b" });
  assert.equal(summaryText(undefined), "—");
  assert.equal(summaryText(true), "Yes");
  assert.deepEqual(summarizeRecord([]), { kind: "text", text: "None" });
});

test("summary labels follow the holding object and sentence case", () => {
  const summary = summarizeRecord({
    terms: { productType: "booklet", productSchemaVersion: 1 },
    fields: { executionProfileId: "x", includeCover: true },
  });
  assert.equal(summary.kind, "fields");
  if (summary.kind !== "fields") return;
  const labels = (v: (typeof summary.items)[number]["value"]) =>
    v.kind === "fields" ? v.items.map((i) => i.label) : [];
  assert.deepEqual(labels(summary.items[0].value), [
    "Product type",
    "Product schema version",
  ]);
  assert.deepEqual(labels(summary.items[1].value), [
    "Execution profile ID",
    "Include cover",
  ]);
});
