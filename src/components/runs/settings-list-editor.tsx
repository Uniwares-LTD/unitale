"use client";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

type Column = {
  key: string;
  label: string;
  number?: boolean;
  required?: boolean;
  pattern?: string;
  title?: string;
  maxLength?: number;
  placeholder?: string;
};
type Row = Record<string, string | number>;

// Columns mirror the settings contract; the server still validates every save.
// Patterns escape - and / because browsers compile them with the v flag.
export const settingsLists: Record<
  string,
  { item: string; columns: Column[] }
> = {
  packs: {
    item: "pack",
    columns: [
      {
        key: "id",
        label: "ID",
        required: true,
        pattern: "[a-z0-9\\-]{1,64}",
        title: "Lowercase letters, digits and hyphens, up to 64 characters",
      },
      { key: "label", label: "Label", required: true, maxLength: 80 },
      { key: "credits", label: "Credits", number: true, required: true },
      { key: "amountMinor", label: "Price (minor units)", number: true },
      {
        key: "currency",
        label: "Currency",
        pattern: "[a-z]{3}",
        title: "Three lowercase letters, for example usd",
        placeholder: "usd",
      },
      {
        key: "stripePriceId",
        label: "Stripe price ID",
        pattern: "price_[A-Za-z0-9]+",
        title: "price_ followed by letters and digits",
        placeholder: "price_…",
      },
      { key: "playProductId", label: "Google Play product ID", maxLength: 128 },
    ],
  },
  externalMcpMappings: {
    item: "mapping",
    columns: [
      {
        key: "source",
        label: "Source provider ID",
        required: true,
        maxLength: 128,
      },
      {
        key: "destination",
        label: "Destination provider ID",
        required: true,
        maxLength: 128,
      },
    ],
  },
  builtinToolCredentials: {
    item: "credential",
    columns: [
      {
        key: "provider",
        label: "Provider ID",
        required: true,
        pattern: "[A-Za-z0-9_\\-]+(\\/[A-Za-z0-9_\\-]+){0,2}",
        title:
          "Letters, digits, underscores and hyphens, in up to three parts separated by /",
        maxLength: 128,
      },
      {
        key: "credential",
        label: "Dify credential name",
        required: true,
        maxLength: 128,
      },
    ],
  },
};

/** Rows with add and remove for a settings list; the saved shape is unchanged. */
export function SettingsListEditor({
  name,
  rows,
  onChange,
}: {
  name: string;
  rows: Row[];
  onChange: (rows: Row[]) => void;
}) {
  const id = useId();
  const { item, columns } = settingsLists[name];
  const wide = columns.length > 2;
  function setCell(index: number, column: Column, text: string) {
    const next = { ...rows[index] };
    // An empty optional cell is left out, as the contract expects.
    if (text === "" && !column.required) delete next[column.key];
    // An emptied required number stays empty so the box can be retyped; "required" blocks the save.
    else next[column.key] = column.number && text !== "" ? Number(text) : text;
    onChange(rows.map((row, i) => (i === index ? next : row)));
  }
  return (
    <div className="space-y-3">
      {rows.length === 0 && (
        <p className="text-sm text-muted-foreground">No {item}s yet.</p>
      )}
      {rows.map((row, index) => (
        <div
          key={index}
          className={
            wide
              ? "grid items-end gap-3 rounded-lg border p-3 sm:grid-cols-2 xl:grid-cols-4"
              : "grid items-end gap-3 rounded-lg border p-3 sm:grid-cols-[1fr_1fr_auto]"
          }
        >
          {columns.map((column) => (
            <Field key={column.key} className="gap-1">
              <FieldLabel htmlFor={`${id}-${index}-${column.key}`}>
                {column.label}
              </FieldLabel>
              <Input
                id={`${id}-${index}-${column.key}`}
                type={column.number ? "number" : "text"}
                min={column.number ? 1 : undefined}
                required={column.required}
                pattern={column.pattern}
                title={column.title}
                // The global validation message is generic; a custom one is left alone.
                onInvalid={(e) => {
                  if (column.title && e.currentTarget.validity.patternMismatch)
                    e.currentTarget.setCustomValidity(column.title);
                }}
                onInput={(e) => e.currentTarget.setCustomValidity("")}
                maxLength={column.maxLength}
                placeholder={column.placeholder}
                dir="ltr"
                value={String(row[column.key] ?? "")}
                onChange={(e) => setCell(index, column, e.target.value)}
              />
            </Field>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start"
            aria-label={`Remove ${item} ${index + 1}`}
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={rows.length >= 50}
        onClick={() =>
          onChange([
            ...rows,
            Object.fromEntries(
              columns
                .filter((column) => column.required)
                .map((column) => [column.key, column.number ? 1 : ""]),
            ),
          ])
        }
      >
        Add {item}
      </Button>
    </div>
  );
}
