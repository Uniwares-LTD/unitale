import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SchemaFields,
  initialValue,
  parseSchemaNumber,
  schemaSections,
  setIn,
  type FormSchema,
} from "../src/components/commerce/schema-fields";

const priceSchema: FormSchema = {
  type: "object",
  properties: {
    amountMinor: { type: "integer", minimum: 0 },
    currency: { type: "string" },
  },
  required: ["amountMinor", "currency"],
};

test("parseSchemaNumber keeps cleared boxes empty instead of returning 0", () => {
  assert.equal(parseSchemaNumber(""), "");
  assert.equal(parseSchemaNumber("0"), 0);
  assert.equal(parseSchemaNumber("1999"), 1999);
  assert.equal(parseSchemaNumber("12.5"), 12.5);
});

test("SchemaFields renders cleared, zero and typed numeric amounts accurately", () => {
  const cleared = renderToStaticMarkup(
    createElement(SchemaFields, {
      schema: priceSchema,
      value: { amountMinor: "", currency: "USD" },
      label: "price",
      onChange: () => {},
    }),
  );
  assert.match(cleared, /type="number"[^>]*value=""/);
  assert.match(cleared, /type="number"[^>]*required=""/);
  assert.doesNotMatch(cleared, /= USD/);

  const zero = renderToStaticMarkup(
    createElement(SchemaFields, {
      schema: priceSchema,
      value: { amountMinor: 0, currency: "USD" },
      label: "price",
      onChange: () => {},
    }),
  );
  assert.match(zero, /type="number"[^>]*value="0"/);
  assert.match(zero, /= USD\s0\.00/);

  const typed = renderToStaticMarkup(
    createElement(SchemaFields, {
      schema: priceSchema,
      value: { amountMinor: 1999, currency: "USD" },
      label: "price",
      onChange: () => {},
    }),
  );
  assert.match(typed, /type="number"[^>]*value="1999"/);
  assert.match(typed, /= USD\s19\.99/);
});

test("SchemaFields respects optional number fields and numeric initialValue", () => {
  const optionalSchema: FormSchema = {
    type: "object",
    properties: { count: { type: "number", minimum: 1 } },
    required: [],
  };
  assert.deepEqual(initialValue(optionalSchema), { count: 1 });
  const html = renderToStaticMarkup(
    createElement(SchemaFields, {
      schema: optionalSchema,
      value: { count: "" },
      label: "extension",
      describe: false,
      onChange: () => {},
    }),
  );
  assert.match(html, /type="number"[^>]*value=""/);
  assert.doesNotMatch(html, /required=/);
});

test("schemaSections groups a catalog variant into folding sections without losing fields", () => {
  const variant: FormSchema = {
    type: "object",
    properties: {
      kind: { type: "string", const: "consumption" },
      terms: {
        type: "object",
        properties: {
          identity: {
            type: "object",
            properties: { id: { type: "string" } },
          },
          credits: { type: "integer" },
          entitlementDays: {
            anyOf: [{ type: "integer" }, { type: "null" }],
          },
          allowances: {
            type: "array",
            items: {
              type: "object",
              properties: { category: { type: "string" } },
            },
          },
          offerIds: { type: "array", items: { type: "string" } },
        },
        required: ["identity", "credits", "allowances"],
      },
      eligibility: {
        type: "object",
        properties: { firstPurchaseOnly: { type: "boolean" } },
      },
    },
  };
  const sections = schemaSections(variant, { skipKind: true });
  assert.deepEqual(
    sections.map((s) => [s.key, s.fields.map((f) => f.path.join("."))]),
    [
      ["terms.identity", ["terms.identity"]],
      ["terms", ["terms.credits", "terms.entitlementDays", "terms.offerIds"]],
      ["terms.allowances", ["terms.allowances"]],
      ["eligibility", ["eligibility.firstPurchaseOnly"]],
    ],
  );
  assert.equal(sections[1].fields[1].required, false);
  assert.equal(sections[2].fields[0].bare, true);
  // Without skipKind the kind stays reachable in a General section.
  assert.deepEqual(schemaSections(variant)[0].fields[0].path, ["kind"]);
  assert.deepEqual(setIn({ a: { b: 1, c: 2 } }, ["a", "b"], 3), {
    a: { b: 3, c: 2 },
  });
});
