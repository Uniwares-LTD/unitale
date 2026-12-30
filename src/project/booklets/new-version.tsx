"use client";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { api, ApiError } from "@/lib/client/api";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import { Composer } from "@/project/components/conversation/composer";
import {
  bookletEditableErrors,
  bookletEntrySchema,
  bookletRunReferenceSchema,
  type BookletPackageSummary,
} from "./application-contract";
import { creditsMayHaveChanged } from "./conversation/credit-balance";

type Problem = "unavailable" | "failed" | "unknown" | "changed";

/**
 * R06: a finished book's locked story, style and characters change only in a
 * new paid version. The server creates a successor production in the same
 * book and keeps this one as its predecessor. One key per priced intent is
 * reused when an outcome is unknown.
 */
export function useNewVersion(productionId: string) {
  const t = useTranslations("ui");
  const router = useRouter();
  const [quote, setQuote] = useState<{
    pack: BookletPackageSummary;
    available: number;
    key: string;
    change: string;
  } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [starting, setStarting] = useState(false);
  const missing = quote ? quote.pack.credits - quote.available : 0;

  async function review(change: string) {
    setProblem(null);
    setQuoting(true);
    try {
      // #126: the book's own package; a new version never changes its size.
      const entry = await api(
        `/api/booklets?section=version&production=${encodeURIComponent(productionId)}`,
        bookletEntrySchema,
      );
      if (!entry.package) {
        setQuote(null);
        setProblem("unavailable");
        return;
      }
      setQuote((old) => ({
        pack: entry.package!,
        available: entry.availableCredits,
        // Same text and price: keep the key so a retry resumes, never repeats.
        key:
          old &&
          old.change === change &&
          old.pack.quoteHash === entry.package!.quoteHash
            ? old.key
            : crypto.randomUUID(),
        change,
      }));
    } catch {
      setProblem("failed");
    } finally {
      setQuoting(false);
    }
  }

  // Back from buying credits in the other tab: price and balance again.
  useEffect(() => {
    if (!quote || missing <= 0 || quoting || starting) return;
    const onVisible = () => {
      if (!document.hidden) void review(quote.change);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });

  async function start() {
    if (!quote) return;
    setProblem(null);
    setStarting(true);
    try {
      const result = await api(
        `/api/booklets/${encodeURIComponent(productionId)}`,
        bookletRunReferenceSchema,
        {
          method: "POST",
          body: {
            action: "start-version",
            key: quote.key,
            catalogId: quote.pack.catalogId,
            revision: quote.pack.revision,
            quoteHash: quote.pack.quoteHash,
            acceptedCredits: quote.pack.credits,
            change: quote.change,
          },
          timeoutMs: 60000,
        },
      );
      router.push(`/books/${encodeURIComponent(result.productionId)}`);
    } catch (error) {
      creditsMayHaveChanged();
      const code = error instanceof ApiError ? error.code : "";
      if (code === "INSUFFICIENT_CREDITS") await review(quote.change);
      else if (bookletEditableErrors.includes(code)) {
        setQuote(null);
        setProblem("changed");
      } else setProblem("unknown");
      setStarting(false);
    }
  }

  const problemText: Record<Problem, string> = {
    unavailable: t("m35ffb0adf425"),
    failed: t("m9541df23241a"),
    unknown: t("mc0cbfcd14937"),
    changed: t("me90b5655e574"),
  };
  return {
    quote,
    setQuote,
    missing,
    quoting,
    starting,
    problem: problem && problemText[problem],
    review,
    start,
  };
}

/** Price, balance and confirm for a priced new version. */
export function NewVersionQuote({
  state,
  onCancel,
}: {
  state: ReturnType<typeof useNewVersion>;
  /** Closes the price and moves focus on: the button goes away with it. */
  onCancel: () => void;
}) {
  const t = useTranslations("ui");
  const { quote, missing } = state;
  if (!quote) return null;
  return (
    <div className="space-y-3" role="status">
      <p className="text-body font-medium">
        {t("mcc1d89950812", {
          credits: quote.pack.credits,
          available: quote.available,
        })}
      </p>
      <p className="text-supporting text-muted-foreground">
        {t("m3074e5c2b4c9")}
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
          <Button
            type="button"
            variant="outline"
            className="min-h-(--control-touch-sm) w-full"
            // A price still on its way would bring the closed quote back.
            disabled={state.quoting}
            onClick={onCancel}
          >
            {t("m19766ed6ccb2")}
          </Button>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          <SubmitButton
            pending={state.starting}
            className="min-h-(--control-touch-sm) grow"
            onClick={() => void state.start()}
          >
            {t("m3339589ca259")}
          </SubmitButton>
          <Button
            type="button"
            variant="outline"
            className="min-h-(--control-touch-sm)"
            disabled={state.starting}
            onClick={onCancel}
          >
            {t("m19766ed6ccb2")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Book details: start a new version of a finished book. */
export function NewVersionForm({
  productionId,
  locked = null,
  closed = false,
}: {
  productionId: string;
  /** #41: the reason a new version cannot start now; the form stays disabled. */
  locked?: string | null;
  /** #41: closed for good (an older version): the reason without the input. */
  closed?: boolean;
}) {
  const t = useTranslations("ui");
  const state = useNewVersion(productionId);
  const [draft, setDraft] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const text = draft.trim();
  return (
    <section
      id="new-version"
      aria-labelledby="new-version-title"
      className="space-y-3 rounded-xl border p-4"
    >
      <h3 id="new-version-title" className="font-medium">
        {t("ma83d593f65b9")}
      </h3>
      <p
        id="new-version-hint"
        className="text-supporting text-muted-foreground"
      >
        {locked ?? t("m2c9e3a1c3aee")}
      </p>
      {state.problem && <Notice tone="error" title={state.problem} />}
      {!locked && (
        <NewVersionQuote
          state={state}
          onCancel={() => {
            state.setQuote(null);
            field.current?.focus();
          }}
        />
      )}
      {!(locked && closed) && (
        <Composer
          id="new-version-change"
          size="entry"
          inputRef={field}
          value={draft}
          onChange={(value) => {
            setDraft(value);
            if (state.quote) state.setQuote(null);
          }}
          onSend={() => void state.review(text)}
          canSend={!locked && !!text && !state.quoting && !state.quote}
          pending={state.quoting}
          readOnly={state.starting}
          disabled={!!locked}
          maxLength={2000}
          label={t("m4b6fb10a0c65")}
          describedBy="new-version-hint"
          sendLabel={t("m070a6c308a8f")}
          placeholder={t("m4b6fb10a0c65")}
        />
      )}
    </section>
  );
}
