"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { summarizeRecord, type SummaryValue } from "@/lib/record-summary";

function Summary({ value }: { value: SummaryValue }) {
  if (value.kind === "text")
    return <bdi className="break-words">{value.text}</bdi>;
  if (value.kind === "table")
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-start text-sm">
          <thead>
            <tr className="border-b">
              {value.columns.map((c) => (
                <th
                  key={c}
                  scope="col"
                  className="py-1 pe-3 text-start font-medium text-muted-foreground"
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {value.rows.map((row, i) => (
              <tr key={i} className="border-b last:border-0">
                {row.map((cell, j) => (
                  <td key={j} className="py-1 pe-3 break-all">
                    <bdi>{cell}</bdi>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return (
    <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1 text-sm">
      {value.items.map((item) =>
        item.value.kind === "text" ? (
          <div key={item.key} className="contents">
            <dt className="text-muted-foreground">{item.label}</dt>
            <dd className="min-w-0 break-all">
              <Summary value={item.value} />
            </dd>
          </div>
        ) : (
          <div key={item.key} className="col-span-2 pt-2">
            <dt className="pb-1 font-medium">{item.label}</dt>
            <dd>
              <Summary value={item.value} />
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}

/** A record as labelled values, with the exact stored JSON behind a fold-out. */
export function RecordSummary({ value }: { value: unknown }) {
  const json = JSON.stringify(value, null, 2);
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-4">
      <Summary value={summarizeRecord(value)} />
      <details className="rounded-md border">
        <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
          Show exact JSON
        </summary>
        <div className="space-y-2 border-t p-3">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              void navigator.clipboard.writeText(json).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied ? "Copied" : "Copy JSON"}
          </Button>
          <pre
            dir="ltr"
            className="max-h-96 overflow-auto text-xs break-all whitespace-pre-wrap"
          >
            {json}
          </pre>
        </div>
      </details>
    </div>
  );
}
