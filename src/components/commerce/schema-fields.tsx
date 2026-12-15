"use client";
import { useId, useState, type ComponentProps, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Input } from "@/components/ui/input";
import { FieldLabel } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DateLabel } from "@/components/localized-value";
import { HelpTip } from "@/components/runs/admin-editors";
import {
  codeNameLabel,
  commerceFieldHelp,
  commerceFieldLabel,
  formatMinorUnits,
  unixSecondsToIso,
} from "@/lib/admin-labels";
export type FormSchema = {
  type?: string;
  title?: string;
  properties?: Record<string, FormSchema>;
  items?: FormSchema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: FormSchema[];
  oneOf?: FormSchema[];
  required?: string[];
  additionalProperties?: unknown;
  $ref?: string;
  format?: string;
  default?: unknown;
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
};
export function initialValue(schema: FormSchema): unknown {
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  const union = schema.oneOf ?? schema.anyOf;
  if (union)
    return initialValue(union.find((v) => v.type === "null") ?? union[0]);
  if (schema.enum) return schema.enum[0];
  if (schema.type === "object")
    return Object.fromEntries(
      Object.entries(schema.properties ?? {}).map(([key, value]) => [
        key,
        initialValue(value),
      ]),
    );
  if (schema.type === "array") return [];
  if (schema.type === "boolean") return false;
  if (schema.type === "null") return null;
  if (schema.type === "number" || schema.type === "integer")
    return (
      schema.minimum ??
      (schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : 0)
    );
  return "";
}
// Read-only text beside a raw stored number; the stored value never changes.
function companion(key: string, object: Record<string, unknown>) {
  if (key === "amountMinor")
    return formatMinorUnits(object[key], object.currency);
  if (key === "expiresAt") {
    const iso = unixSecondsToIso(object[key]);
    return (
      iso && (
        <>
          <DateLabel value={iso} utc /> UTC
        </>
      )
    );
  }
}
/** Convert a number-field input string to a number, keeping an empty box blank so typing does not prepend 0. */
export function parseSchemaNumber(raw: string): number | "" {
  return raw === "" ? "" : Number(raw);
}
function SchemaNumberInput({
  value,
  onChange,
  ...props
}: Omit<ComponentProps<typeof Input>, "type" | "value" | "onChange"> & {
  value: unknown;
  onChange: (value: number | "") => void;
}) {
  // Keep local text so half-typed decimals (such as "12.0") are preserved while typing.
  const [text, setText] = useState(
    typeof value === "number" || typeof value === "string" ? String(value) : "",
  );
  const empty = value === "" || value === undefined || value === null;
  const shown = empty
    ? ""
    : text !== "" && Number(text) === value
      ? text
      : String(value);
  return (
    <Input
      {...props}
      type="number"
      value={shown}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const parsed = parseSchemaNumber(raw);
        if (parsed === "" || !Number.isNaN(parsed)) onChange(parsed);
      }}
    />
  );
}
/** Index of the union variant that matches the value (kind, null or JSON type). */
export function variantIndex(choices: FormSchema[], value: unknown) {
  return Math.max(
    0,
    choices.findIndex((c) =>
      c.type === "null"
        ? value === null
        : c.properties?.kind?.const !== undefined
          ? (value as { kind?: unknown })?.kind === c.properties.kind.const
          : c.type === typeof value ||
            (c.type === "object" &&
              value !== null &&
              typeof value === "object"),
    ),
  );
}
/** Objects, unions of objects and arrays of objects get their own heading or section. */
export function isComplexSchema(schema: FormSchema): boolean {
  const union = schema.oneOf ?? schema.anyOf;
  if (union) return union.some((v) => v.type === "object");
  if (schema.type === "object") return true;
  if (schema.type === "array")
    return Boolean(schema.items && isComplexSchema(schema.items));
  return !schema.type || Boolean(schema.$ref);
}
export type SchemaSectionField = {
  /** Property names from the form's root value to this field. */
  path: string[];
  schema: FormSchema;
  required: boolean;
  /** The section heading already names this field, so it renders without its own. */
  bare: boolean;
};
export type SchemaSection = {
  key: string;
  name: string;
  fields: SchemaSectionField[];
};
/**
 * Folding sections for an object schema, derived from its properties: each nested
 * object's simple values form one section, and each of its objects, unions and lists
 * of objects gets its own. Simple root values go first under "General".
 */
export function schemaSections(
  schema: FormSchema,
  { skipKind = false }: { skipKind?: boolean } = {},
): SchemaSection[] {
  const sections: SchemaSection[] = [];
  const general: SchemaSection = {
    key: "general",
    name: "General",
    fields: [],
  };
  const needed = (parent: FormSchema, key: string) =>
    parent.required ? parent.required.includes(key) : true;
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    if (skipKind && key === "kind" && child.const !== undefined) continue;
    if (!isComplexSchema(child)) {
      if (!general.fields.length) sections.push(general);
      general.fields.push({
        path: [key],
        schema: child,
        required: needed(schema, key),
        bare: false,
      });
    } else if (child.type === "object" && child.properties) {
      let simple: SchemaSection | undefined;
      for (const [name, grand] of Object.entries(child.properties)) {
        const field = {
          path: [key, name],
          schema: grand,
          required: needed(child, name),
        };
        if (isComplexSchema(grand))
          sections.push({
            key: `${key}.${name}`,
            name,
            fields: [{ ...field, bare: true }],
          });
        else {
          if (!simple) {
            simple = { key, name: key, fields: [] };
            sections.push(simple);
          }
          simple.fields.push({ ...field, bare: false });
        }
      }
    } else
      sections.push({
        key,
        name: key,
        fields: [
          {
            path: [key],
            schema: child,
            required: needed(schema, key),
            bare: true,
          },
        ],
      });
  }
  return sections;
}
const getIn = (value: unknown, path: string[]) =>
  path.reduce<unknown>(
    (v, key) =>
      v && typeof v === "object"
        ? (v as Record<string, unknown>)[key]
        : undefined,
    value,
  );
/** A copy of `value` with the property at `path` replaced. */
export function setIn(value: unknown, path: string[], next: unknown): unknown {
  if (!path.length) return next;
  const object =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const [key, ...rest] = path;
  return { ...object, [key]: setIn(object[key], rest, next) };
}
// Name of the object holding a section's own property ("terms" for "terms.identity").
const sectionParent = (section: SchemaSection) =>
  section.key.includes(".") ? section.key.split(".")[0] : undefined;
const selectClass = "h-10 w-full rounded-md border bg-background px-3";
/**
 * A schema form split into folding sections, one open at a time. Collapsed sections
 * stay mounted, so form validation still reaches them; the caller's form opens the
 * section holding the first invalid field (see `openInvalidSection`).
 */
export function SchemaSections({
  schema,
  value,
  onChange,
  disabled = false,
  name,
  extra = [],
}: {
  schema: FormSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean;
  /** Groups the sections so opening one closes the others. */
  name: string;
  /** Caller-rendered sections appended after the generated ones. */
  extra?: { key: string; title: string; content: ReactNode }[];
}) {
  const id = useId();
  const choices = schema.oneOf ?? schema.anyOf;
  const selected = choices ? variantIndex(choices, value) : 0;
  const root = choices ? choices[selected] : schema;
  const sections = schemaSections(root, { skipKind: Boolean(choices) });
  const field = (f: SchemaSectionField) => {
    const key = f.path[f.path.length - 1];
    return (
      <div
        key={f.path.join(".")}
        className={isComplexSchema(f.schema) ? "sm:col-span-2" : undefined}
      >
        <SchemaFields
          schema={f.schema}
          value={getIn(value, f.path)}
          label={key}
          parent={f.path[f.path.length - 2]}
          bare={f.bare}
          required={f.required}
          disabled={disabled}
          note={companion(
            key,
            (getIn(value, f.path.slice(0, -1)) ?? {}) as Record<
              string,
              unknown
            >,
          )}
          onChange={(next) => onChange(setIn(value, f.path, next))}
        />
      </div>
    );
  };
  const body = (section: SchemaSection) => {
    const help =
      section.fields.length === 1 && section.fields[0].bare
        ? commerceFieldHelp(section.name, sectionParent(section))
        : undefined;
    return (
      <div className="grid gap-4 pb-4 sm:grid-cols-2">
        {help && (
          <p className="text-sm text-muted-foreground sm:col-span-2">{help}</p>
        )}
        {section.fields.map(field)}
      </div>
    );
  };
  const all = [
    ...sections.map((s) => ({
      key: s.key,
      title:
        s.key === "general"
          ? "General"
          : commerceFieldLabel(s.name, sectionParent(s)),
      content: body(s),
    })),
    ...extra.map((e) => ({
      ...e,
      content: <div className="space-y-4 pb-4">{e.content}</div>,
    })),
  ];
  return (
    <fieldset disabled={disabled} className="space-y-4">
      {choices && (
        <div className="space-y-2">
          <FieldLabel htmlFor={id}>Kind</FieldLabel>
          <select
            id={id}
            className={selectClass}
            value={selected}
            onChange={(e) =>
              onChange(initialValue(choices[Number(e.target.value)]))
            }
          >
            {choices.map((c, i) => (
              <option key={i} value={i}>
                {String(c.properties?.kind?.const ?? c.type ?? "Value")}
              </option>
            ))}
          </select>
        </div>
      )}
      {all.length === 1 ? (
        all[0].content
      ) : (
        <div className="border-t">
          {all.map((section, index) => (
            <details
              key={section.key}
              name={name}
              open={index === 0}
              className="group border-b"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 font-medium [&::-webkit-details-marker]:hidden">
                {section.title}
                <ChevronDown
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                />
              </summary>
              {section.content}
            </details>
          ))}
        </div>
      )}
    </fieldset>
  );
}
/**
 * For a form's `onInvalidCapture`: opens the collapsed section that holds the first
 * invalid field so the browser can focus it and show its message.
 */
export function openInvalidSection() {
  let opened = false;
  return (event: { target: EventTarget }) => {
    if (opened || !(event.target instanceof HTMLElement)) return;
    opened = true;
    // reportValidity fires every invalid event synchronously; the next check starts fresh.
    queueMicrotask(() => (opened = false));
    const section = event.target.closest("details");
    if (section && !section.open) section.open = true;
  };
}
export function SchemaFields({
  schema,
  value,
  onChange,
  label,
  title,
  note,
  describe = true,
  disabled = false,
  required = true,
  bare = false,
  row = false,
  compact = false,
  inUnion = false,
  parent,
}: {
  schema: FormSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  /** Property name; looked up in the commerce label and help maps. */
  label: string;
  /** Visible text that replaces the label lookup (array items). */
  title?: string;
  /** Read-only companion shown under the input, e.g. the major-unit amount. */
  note?: ReactNode;
  /** False for extension product fields, whose names the maps do not describe. */
  describe?: boolean;
  disabled?: boolean;
  /** Whether a scalar number box must be filled before saving. */
  required?: boolean;
  /** A surrounding heading already names this value: no own heading or label. */
  bare?: boolean;
  /** Lay an object's fields out side by side (list rows). */
  row?: boolean;
  /** Inside a union whose select already shows the variant's kind. */
  inUnion?: boolean;
  /** A cell of a list row: a union puts its kind select beside its value. */
  compact?: boolean;
  /** Name of the object holding this property, for labels that depend on it. */
  parent?: string;
}) {
  const id = useId();
  const noteId = `${id}-note`;
  const text =
    title ??
    (describe ? commerceFieldLabel(label, parent) : codeNameLabel(label));
  const help =
    title === undefined && describe
      ? commerceFieldHelp(label, parent)
      : undefined;
  const helpTip = help && <HelpTip label={text}>{help}</HelpTip>;
  const noteText = note && (
    <p id={noteId} className="text-sm text-muted-foreground">
      = {note}
    </p>
  );
  const child = { describe, disabled };
  const legend = !bare && (
    <legend className="mb-2 flex items-center gap-1 text-sm font-medium">
      {text}
      {helpTip}
    </legend>
  );
  const choices = schema.oneOf ?? schema.anyOf;
  if (choices) {
    const selected = variantIndex(choices, value);
    const variant = choices[selected];
    const inline = !isComplexSchema(variant);
    // In a list row the select sits beside the value, named by the heading.
    const tight = compact && inline;
    // Help is shown once, by this heading; the chosen variant renders bare.
    return (
      <fieldset disabled={disabled} className="min-w-0">
        {legend}
        <div
          className={
            tight
              ? "flex items-end gap-2"
              : inline
                ? "flex flex-wrap items-end gap-2"
                : "space-y-3"
          }
        >
          <div
            className={
              tight ? "w-24 shrink-0" : inline ? "w-36 space-y-2" : "space-y-2"
            }
          >
            {!tight && <FieldLabel htmlFor={id}>Kind</FieldLabel>}
            <select
              id={id}
              aria-label={tight ? `Kind of ${text}` : undefined}
              className={
                tight
                  ? "h-10 w-full rounded-md border bg-background px-2"
                  : selectClass
              }
              value={selected}
              onChange={(e) =>
                onChange(initialValue(choices[Number(e.target.value)]))
              }
            >
              {choices.map((c, i) => (
                <option key={i} value={i}>
                  {String(
                    c.properties?.kind?.const ??
                      (c.type === "null"
                        ? "None / no expiry"
                        : (c.type ?? "Value")),
                  )}
                </option>
              ))}
            </select>
          </div>
          <div
            className={
              tight ? "min-w-0 flex-1" : inline ? "min-w-32 flex-1" : undefined
            }
          >
            <SchemaFields
              schema={variant}
              value={value}
              onChange={onChange}
              label={label}
              title={title ?? text}
              note={note}
              bare
              inUnion
              {...child}
            />
          </div>
        </div>
      </fieldset>
    );
  }
  if (schema.const !== undefined || schema.type === "null")
    return bare ? (
      <p className="flex h-10 items-center text-sm text-muted-foreground">
        {String(schema.const ?? "None")}
      </p>
    ) : (
      <div className="flex items-center gap-1 text-sm text-muted-foreground">
        <p>
          {text}: {String(schema.const ?? "None")}
        </p>
        {helpTip}
      </div>
    );
  if (schema.type === "object" && schema.properties) {
    const object =
      value && typeof value === "object"
        ? (value as Record<string, unknown>)
        : {};
    const props = Object.values(schema.properties);
    // A row of simple values stays on one line from the small breakpoint up.
    const flat = row && !props.some(isComplexSchema);
    const cell = (item: FormSchema) =>
      isComplexSchema(item)
        ? "basis-full"
        : (item.oneOf ?? item.anyOf)
          ? "min-w-0 flex-[1.6] basis-44"
          : "min-w-0 flex-1 basis-28";
    return (
      <fieldset disabled={disabled} className="min-w-0">
        {legend}
        <div
          className={
            row
              ? `flex flex-1 flex-wrap items-end gap-2${flat ? " sm:flex-nowrap" : ""}`
              : "grid gap-4 sm:grid-cols-2"
          }
        >
          {Object.entries(schema.properties)
            // The union's select already shows and sets the variant's kind.
            .filter(
              ([key, item]) =>
                !(inUnion && key === "kind" && item.const !== undefined),
            )
            .map(([key, item]) => (
              <div
                key={key}
                className={
                  row
                    ? cell(item)
                    : isComplexSchema(item)
                      ? "col-span-full"
                      : "min-w-0"
                }
              >
                <SchemaFields
                  schema={item}
                  value={object[key]}
                  label={key}
                  parent={label}
                  compact={row}
                  note={describe ? companion(key, object) : undefined}
                  required={
                    schema.required ? schema.required.includes(key) : true
                  }
                  {...child}
                  onChange={(next) => onChange({ ...object, [key]: next })}
                />
              </div>
            ))}
        </div>
      </fieldset>
    );
  }
  if (schema.type === "array" && schema.items) {
    const items = Array.isArray(value) ? value : [];
    const objects = schema.items.type === "object" && schema.items.properties;
    return (
      <fieldset disabled={disabled} className="min-w-0 space-y-2">
        {legend}
        {items.map((item, index) => (
          <div
            role="group"
            aria-label={`${text} ${index + 1}`}
            className="flex flex-wrap items-end gap-2 border-b pb-2 sm:flex-nowrap"
            key={index}
          >
            <div className="min-w-0 flex-1">
              <SchemaFields
                schema={schema.items!}
                value={item}
                label={label}
                title={`${text} ${index + 1}`}
                bare
                row={Boolean(objects)}
                {...child}
                onChange={(next) =>
                  onChange(items.map((old, i) => (i === index ? next : old)))
                }
              />
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => onChange(items.filter((_, i) => i !== index))}
            >
              Remove {index + 1}
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          onClick={() => onChange([...items, initialValue(schema.items!)])}
        >
          Add {text}
        </Button>
      </fieldset>
    );
  }
  const labelRow = (suffix = "") =>
    !bare && (
      <div className="flex items-center gap-1">
        <FieldLabel htmlFor={id}>
          {text}
          {suffix}
        </FieldLabel>
        {helpTip}
      </div>
    );
  const named = bare ? { "aria-label": text } : {};
  if (!schema.type || schema.type === "object" || schema.$ref)
    return (
      <div className="space-y-2">
        {labelRow(" (JSON)")}
        <Textarea
          id={id}
          {...(bare ? { "aria-label": `${text} (JSON)` } : {})}
          disabled={disabled}
          key={JSON.stringify(value)}
          defaultValue={JSON.stringify(value ?? {}, null, 2)}
          onBlur={(e) => {
            try {
              onChange(JSON.parse(e.target.value));
              e.target.setCustomValidity("");
            } catch {
              e.target.setCustomValidity("Enter valid JSON.");
              e.target.reportValidity();
            }
          }}
        />
      </div>
    );
  if (schema.enum)
    return (
      <div className="space-y-2">
        {labelRow()}
        <select
          id={id}
          {...named}
          disabled={disabled}
          className={selectClass}
          value={String(value ?? "")}
          onChange={(e) => onChange(e.target.value)}
        >
          {schema.enum.map((v) => (
            <option key={String(v)} value={String(v)}>
              {String(v)}
            </option>
          ))}
        </select>
      </div>
    );
  if (schema.type === "boolean")
    return (
      <div className="flex h-10 items-center gap-1">
        <FieldLabel className="flex items-center gap-2" htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            disabled={disabled}
            checked={value === true}
            onChange={(e) => onChange(e.target.checked)}
          />
          {text}
        </FieldLabel>
        {!bare && helpTip}
      </div>
    );
  const isNumber = schema.type === "integer" || schema.type === "number";
  return (
    <div className="space-y-2">
      {labelRow()}
      {isNumber ? (
        <SchemaNumberInput
          id={id}
          {...named}
          disabled={disabled}
          required={required}
          aria-describedby={noteText ? noteId : undefined}
          min={
            schema.minimum ??
            (schema.exclusiveMinimum !== undefined
              ? schema.exclusiveMinimum + 1
              : undefined)
          }
          max={schema.maximum}
          step={schema.type === "integer" ? 1 : "any"}
          value={value}
          onChange={onChange}
        />
      ) : (
        <Input
          id={id}
          {...named}
          disabled={disabled}
          aria-describedby={noteText ? noteId : undefined}
          type="text"
          value={
            typeof value === "string" || typeof value === "number" ? value : ""
          }
          placeholder={
            schema.format === "date-time" ? "2026-11-04T00:00:00Z" : undefined
          }
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {noteText}
    </div>
  );
}
