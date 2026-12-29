"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { CopyId } from "@/components/copy-id";
import { Notice } from "@/components/page-patterns";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  AdminHistory,
  AdminHistoryKind,
} from "@/lib/server/booklets/admin-history";
import type { shownPause } from "./application-contract";
import { usePauseHelp, usePauseText } from "./conversation/page-messages";
import type { PauseMessage } from "./page-progress";

const kinds: Record<AdminHistoryKind, string> = {
  owner: "Owner",
  shown: "Shown to owner",
  run: "Run",
  pause: "Pause",
  step: "Step",
  refusal: "Refusal",
  credits: "Credits",
};

// The administrator's debug history of a booklet (#228), oldest first. English like the
// rest of Administration; owner and Manager text keeps its own direction.
export function AdminBookHistory({
  history,
  pause,
}: {
  history: AdminHistory;
  /** What the owner's page says now; null when it shows no pause. */
  pause: ReturnType<typeof shownPause>;
}) {
  const t = useTranslations("ui");
  const cause = usePauseText();
  const help = usePauseHelp();
  // The page's two parts in one line; the Manager's sentence replaces the general cause.
  const pauseText = (message: PauseMessage, said: boolean) =>
    said
      ? `${t("md86cb1d981e8")} ${t("m241ec0ed82b1")}`
      : [cause(message), help(message)].filter(Boolean).join(" ");
  const [problems, setProblems] = useState(false);
  const failed = history.entries.filter((entry) => entry.error);
  const shown = problems ? failed : history.entries;
  return (
    <section aria-labelledby="book-history" className="space-y-4">
      {pause && (
        <Notice
          tone="warning"
          title={
            pause.message === "charge-failed"
              ? "The charge did not go through"
              : "This book is paused"
          }
        >
          <p dir="auto">
            {pause.message === "expired"
              ? t("m28220663726d")
              : pause.message === "stopped"
                ? t("md49bc7868bc1")
                : pauseText(pause.message, !!pause.reason)}
          </p>
          {pause.reason && <p dir="auto">{pause.reason}</p>}
        </Notice>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="book-history" className="text-lg font-semibold">
          History
        </h2>
        <Button
          type="button"
          variant={problems ? "default" : "outline"}
          size="sm"
          aria-pressed={problems}
          onClick={() => setProblems(!problems)}
        >
          Problems only ({failed.length})
        </Button>
      </div>
      <ul className="list-disc space-y-1 ps-5 text-xs text-muted-foreground">
        <li>
          Pause messages are rebuilt from the saved code, so their wording is
          today&apos;s.
        </li>
        <li>Tool-call failures are kept for 30 days.</li>
        <li>
          Not stored: requests refused before they reached the book, such as a
          failed Start or Continue, and what a refused step contained.
        </li>
        {history.shortened.length > 0 && (
          <li>
            Shortened, some records are missing: {history.shortened.join(", ")}.
          </li>
        )}
      </ul>
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">No problems recorded.</p>
      ) : (
        <ol
          className="divide-y rounded-lg border"
          aria-label="Booklet history, oldest first"
        >
          {shown.map((entry) => (
            <li key={entry.id} className="space-y-2 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Badge variant={entry.error ? "destructive" : "secondary"}>
                  {kinds[entry.kind]}
                </Badge>
                <span className="min-w-0 font-medium break-words">
                  {entry.title}
                </span>
                <span className="text-xs text-muted-foreground">
                  {/* Seconds matter here: one exchange refuses and pauses within a minute. */}
                  <time dateTime={entry.at}>
                    {entry.at.slice(0, 19).replace("T", " ")} UTC
                  </time>
                </span>
              </div>
              {entry.pause && (
                <p dir="auto">
                  The owner saw: “{pauseText(entry.pause, entry.said)}”
                </p>
              )}
              {entry.detail && (
                <p dir="auto" className="break-words whitespace-pre-wrap">
                  {entry.detail}
                </p>
              )}
              {entry.ids.length > 0 && (
                <details className="text-xs text-muted-foreground">
                  <summary className="w-fit cursor-pointer">IDs</summary>
                  <div className="mt-1 space-y-1">
                    {entry.ids.map((item) => (
                      <CopyId
                        key={item.label}
                        label={item.label}
                        value={item.value}
                      />
                    ))}
                  </div>
                </details>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
