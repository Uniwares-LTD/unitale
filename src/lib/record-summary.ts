import {
  commerceFieldLabel,
  formatMinorUnits,
  unixSecondsToIso,
} from "./admin-labels";

/** A stored record arranged for reading: plain text, labelled fields, or a table. */
export type SummaryValue =
  | { kind: "text"; text: string }
  | { kind: "fields"; items: SummaryItem[] }
  | { kind: "table"; columns: string[]; rows: string[][] };
export type SummaryItem = { key: string; label: string; value: SummaryValue };

const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const scalar = (v: unknown) => v === null || typeof v !== "object";
const labelOf = (key: string, parent?: string) =>
  key === "_id" ? "Record ID" : commerceFieldLabel(key, parent);

/** Text for a single value: null is "None", a missing value "—". */
export function summaryText(v: unknown): string {
  if (v === undefined) return "—";
  if (v === null) return "None";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "string") return v === "" ? "—" : v;
  if (typeof v === "number") return String(v);
  return JSON.stringify(v);
}

function fieldText(key: string, object: Record<string, unknown>) {
  const raw = summaryText(object[key]);
  const extra =
    key === "amountMinor"
      ? formatMinorUnits(object[key], object.currency)
      : key === "expiresAt"
        ? unixSecondsToIso(object[key])
        : undefined;
  return extra ? `${raw} (${extra})` : raw;
}

/**
 * Readable form of a stored record, using the same labels as the commerce forms.
 * Lists of flat objects become tables; nothing is dropped.
 */
export function summarizeRecord(
  value: unknown,
  /** Name of the property holding `value`, for labels that depend on it. */
  parent?: string,
): SummaryValue {
  if (Array.isArray(value)) {
    if (!value.length) return { kind: "text", text: "None" };
    if (value.every(scalar))
      return { kind: "text", text: value.map(summaryText).join(", ") };
    if (value.every((v) => plain(v) && Object.values(v).every(scalar))) {
      const keys = [...new Set(value.flatMap((v) => Object.keys(v as object)))];
      return {
        kind: "table",
        columns: keys.map((k) => labelOf(k, parent)),
        rows: value.map((v) =>
          keys.map((k) => fieldText(k, v as Record<string, unknown>)),
        ),
      };
    }
    return {
      kind: "fields",
      items: value.map((v, i) => ({
        key: String(i),
        label: String(i + 1),
        value: summarizeRecord(v, parent),
      })),
    };
  }
  if (plain(value))
    return {
      kind: "fields",
      items: Object.keys(value).map((key) => ({
        key,
        label: labelOf(key, parent),
        value: scalar(value[key])
          ? { kind: "text", text: fieldText(key, value) }
          : summarizeRecord(value[key], key),
      })),
    };
  return { kind: "text", text: summaryText(value) };
}
