"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

// A labelled identifier with a copy button, for administration screens.
// Identifiers stay left-to-right and wrap instead of overflowing at 390px.
export function CopyId({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  }
  return (
    <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <span className="shrink-0">{label}:</span>
      <code dir="ltr" className="min-w-0 break-all font-mono">
        {value}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0"
        aria-label={`Copy ${label}`}
        onClick={() => void copy()}
      >
        {copied === "copied" ? (
          <Check aria-hidden="true" />
        ) : (
          <Copy aria-hidden="true" />
        )}
      </Button>
      <span role="status" className="sr-only">
        {copied === "copied"
          ? `${label} copied`
          : copied === "failed"
            ? `${label} could not be copied. Select it instead.`
            : ""}
      </span>
    </div>
  );
}
