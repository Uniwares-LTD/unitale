"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { api, ApiError } from "@/lib/client/api";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import {
  Composer,
  ConversationDock,
} from "@/project/components/conversation/composer";
import {
  bookletBusyMessage,
  bookletEditableErrors,
  bookletRevisionQuoteSchema,
  bookletRunReferenceSchema,
  bookletViewSchema,
  type BookletProductionCommand,
} from "../application-contract";

type Quote = {
  requestId: string;
  version: number;
  quoteHash: string;
  credits: number;
  available: number;
};
type Problem = "unavailable" | "failed" | "busy" | "unknown" | "changed";

/**
 * Book re-edit prototype: on a finished book, a free-text change is priced as
 * a Story revision, confirmed, and then handed to the Manager's first
 * question. Shown only while the server offers a Story revision.
 */
export function BookChangeDock({
  productionId,
  draft,
  setDraft,
  onStarted,
}: {
  productionId: string;
  draft: string;
  setDraft: (value: string) => void;
  onStarted: (text: string) => void;
}) {
  const t = useTranslations("ui");
  const path = `/api/booklets/${encodeURIComponent(productionId)}`;
  const [offered, setOffered] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // An unknown start outcome keeps its exact command for a same-key retry.
  const [unsent, setUnsent] = useState<BookletProductionCommand | null>(null);
  const text = draft.trim();
  const missing = quote ? quote.credits - quote.available : 0;

  useEffect(() => {
    let live = true;
    api(path, bookletViewSchema).then(
      (view) => {
        if (live)
          setOffered(
            view.actions.revisions.some((r) => r.category === "story"),
          );
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [path]);

  async function review() {
    if (!text || quoting) return;
    setProblem(null);
    setQuoting(true);
    try {
      // A fresh version and scope for every quote; the server rechecks both.
      const view = await api(path, bookletViewSchema);
      if (!view.actions.revisions.some((r) => r.category === "story")) {
        setOffered(false);
        setProblem("unavailable");
        return;
      }
      const requestId = crypto.randomUUID();
      const result = await api(path, bookletRevisionQuoteSchema, {
        method: "POST",
        body: {
          action: "quote-revision",
          requestId,
          expectedVersion: view.version,
          category: "story",
          subjects: [],
        },
      });
      setQuote({
        requestId,
        version: view.version,
        quoteHash: result.quoteHash,
        credits: result.credits,
        available: result.availableCredits,
      });
    } catch {
      setProblem("failed");
    } finally {
      setQuoting(false);
    }
  }

  // Back from buying credits in the other tab: price and balance again.
  useEffect(() => {
    if (missing <= 0) return;
    const onVisible = () => {
      if (!document.hidden) void review();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });

  async function start(command: BookletProductionCommand) {
    setProblem(null);
    setStarting(true);
    try {
      await api(path, bookletRunReferenceSchema, {
        method: "POST",
        body: command,
        timeoutMs: 60000,
      });
      setUnsent(null);
      setQuote(null);
      onStarted(text);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "";
      if (code === "INSUFFICIENT_CREDITS") {
        setUnsent(null);
        await review();
      } else if (code === "BOOKLET_START_PENDING") {
        setUnsent(command);
        setProblem(
          error instanceof ApiError && error.message === bookletBusyMessage
            ? "busy"
            : "unknown",
        );
      } else if (bookletEditableErrors.includes(code)) {
        // The book or price changed: price the change again.
        setUnsent(null);
        setQuote(null);
        setProblem("changed");
      } else {
        setUnsent(command);
        setProblem("unknown");
      }
    } finally {
      setStarting(false);
    }
  }

  if (!offered && problem !== "unavailable") return null;
  const problemText: Record<Problem, string> = {
    unavailable: t("mff76fcbf962e"),
    failed: t("m9541df23241a"),
    busy: t("ma43eb39b6d6a"),
    unknown: t("mc0cbfcd14937"),
    changed: t("me90b5655e574"),
  };

  return (
    <ConversationDock>
      <p
        id="book-change-hint"
        className="text-supporting text-muted-foreground"
      >
        {t("m575534c91da9")}
      </p>
      {problem && <Notice tone="error" title={problemText[problem]} />}
      {quote ? (
        <div className="space-y-3" role="status">
          <p className="text-body font-medium">
            {quote.credits === 0
              ? t("mc286b09f35f1")
              : t("mcc1d89950812", {
                  credits: quote.credits,
                  available: quote.available,
                })}
          </p>
          {missing > 0 ? (
            <>
              <Notice tone="error" title={t("m90dd4c8a6b77", { missing })} />
              <Button asChild className="min-h-(--control-touch-sm) w-full">
                <a href="/credits" target="_blank" rel="noopener">
                  {t("m040985b8ff7e")}
                  <ExternalLink aria-hidden="true" />
                </a>
              </Button>
              <p className="text-center text-supporting text-muted-foreground">
                {t("ma44e0f91a667")}
              </p>
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <SubmitButton
                pending={starting}
                className="min-h-(--control-touch-sm) grow"
                onClick={() =>
                  void start(
                    unsent ?? {
                      action: "start-revision",
                      requestId: quote.requestId,
                      expectedVersion: quote.version,
                      category: "story",
                      subjects: [],
                      quoteHash: quote.quoteHash,
                      acceptedCredits: quote.credits,
                    },
                  )
                }
              >
                {unsent ? t("md8b8392e2c54") : t("m3339589ca259")}
              </SubmitButton>
              <Button
                type="button"
                variant="outline"
                className="min-h-(--control-touch-sm)"
                disabled={starting}
                onClick={() => {
                  setQuote(null);
                  setUnsent(null);
                  setProblem(null);
                }}
              >
                {t("m19766ed6ccb2")}
              </Button>
            </div>
          )}
        </div>
      ) : null}
      <Composer
        id="book-change"
        size="dock"
        value={draft}
        onChange={(value) => {
          setDraft(value);
          // A different change needs its own price.
          if (quote && !unsent) setQuote(null);
        }}
        onSend={() => void review()}
        canSend={!!text && !quoting && !starting && !quote}
        pending={quoting}
        readOnly={starting || !!unsent}
        maxLength={2000}
        label={t("md94d3886f640")}
        describedBy="book-change-hint"
        sendLabel={t("m070a6c308a8f")}
        placeholder={t("md94d3886f640")}
      />
    </ConversationDock>
  );
}
