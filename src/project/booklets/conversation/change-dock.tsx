"use client";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { api, ApiError } from "@/lib/client/api";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Field,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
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
  type BookletView,
} from "../application-contract";
import { creditsMayHaveChanged } from "./credit-balance";
import { subjectNames } from "../booklet-actions";
import { NewVersionQuote, useNewVersion } from "../new-version";

type Quote = {
  requestId: string;
  version: number;
  quoteHash: string;
  credits: number;
  available: number;
};
type Problem = "unavailable" | "failed" | "busy" | "unknown" | "changed";

/**
 * A finished book under R06: two distinct paths. "Edit pages" prices a page
 * revision for the chosen pages; once confirmed, the text answers the
 * Manager's first question of that Run, under the locked story, style and
 * characters. "Start a new version" prices a new paid version (see
 * new-version.tsx). The server offers and rechecks both.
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
  const [offered, setOffered] = useState<{
    page: BookletView["actions"]["revisions"][number] | null;
    view: BookletView;
  } | null>(null);
  const [mode, setMode] = useState<"pages" | "version">("pages");
  const [pages, setPages] = useState<string[]>([]);
  const version = useNewVersion(productionId);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // An unknown start outcome keeps its exact command for a same-key retry.
  const [unsent, setUnsent] = useState<BookletProductionCommand | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const text = draft.trim();
  const missing = quote ? quote.credits - quote.available : 0;

  useEffect(() => {
    let live = true;
    api(path, bookletViewSchema).then(
      (view) => {
        if (!live) return;
        const page =
          view.actions.revisions.find((r) => r.category === "page") ?? null;
        setOffered({ page, view });
        if (!page) setMode("version");
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [path]);

  async function review() {
    if (!text || quoting) return;
    if (mode === "version") return void version.review(text);
    if (!pages.length) return;
    setProblem(null);
    setQuoting(true);
    try {
      // A fresh version and scope for every quote; the server rechecks both.
      const view = await api(path, bookletViewSchema);
      if (!view.actions.revisions.some((r) => r.category === "page")) {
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
          category: "page",
          subjects: pages,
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
      creditsMayHaveChanged();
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

  // #41: an older version keeps its controls, disabled, with the reason.
  // An older version is closed for good; a busy book only until its work ends.
  const lock = offered?.view.locks.pages ?? null;
  const locked = lock !== null;
  if (!offered || (!locked && !offered.page && !offered.view.newVersion))
    return null;
  const problemText: Record<Problem, string> = {
    unavailable: t("mff76fcbf962e"),
    failed: t("m9541df23241a"),
    busy: t("ma43eb39b6d6a"),
    unknown: t("mc0cbfcd14937"),
    changed: t("me90b5655e574"),
  };
  const pageName = subjectNames(
    offered.view.subjects,
    t("mfa8d84566676"),
    (page) => t("ma15000000001", { page }),
  );
  const editing = mode === "pages";
  const shownProblem = editing
    ? problem && problemText[problem]
    : version.problem;
  const priced = editing ? !!quote : !!version.quote;
  const busy = locked || starting || version.starting;
  const choose = (next: "pages" | "version") => {
    setMode(next);
    setQuote(null);
    setUnsent(null);
    setProblem(null);
    version.setQuote(null);
  };

  // Cancel goes away with the price, so the keyboard goes back to the change.
  function cancel() {
    setQuote(null);
    setUnsent(null);
    setProblem(null);
    version.setQuote(null);
    field.current?.focus();
  }

  return (
    <ConversationDock>
      <div
        role="group"
        aria-label={t("mcb5d9f987803")}
        className="flex flex-wrap gap-2"
      >
        {(offered.page || locked) && (
          <Button
            type="button"
            variant={editing && !locked ? "default" : "outline"}
            aria-pressed={editing && !locked}
            aria-describedby="book-change-hint"
            disabled={busy || !!unsent}
            className="min-h-(--control-touch-sm) rounded-full"
            onClick={() => choose("pages")}
          >
            {t("md5c7795879e8")}
          </Button>
        )}
        {(offered.view.newVersion || locked) && (
          <Button
            type="button"
            variant={editing || locked ? "outline" : "default"}
            aria-pressed={!editing && !locked}
            aria-describedby="book-change-hint"
            disabled={busy || !!unsent}
            className="min-h-(--control-touch-sm) rounded-full"
            onClick={() => choose("version")}
          >
            {t("ma83d593f65b9")}
          </Button>
        )}
      </div>
      <p
        id="book-change-hint"
        className="text-supporting text-muted-foreground"
      >
        {lock === "newer-version"
          ? t("m4023863988ff")
          : lock === "busy"
            ? t("mba170f4811a0")
            : editing
              ? t("m7fe3b06b9aa1")
              : t("m2c9e3a1c3aee")}
      </p>
      {editing && offered.page && (
        <FieldSet>
          <FieldLegend variant="label">{t("m9601a49fa083")}</FieldLegend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {offered.page.subjects.map((s) => (
              <Field key={s.id} orientation="horizontal" className="w-auto">
                <Checkbox
                  id={`book-change-page-${s.id}`}
                  checked={pages.includes(s.id)}
                  disabled={busy || !!unsent}
                  onCheckedChange={(checked) => {
                    setQuote(null);
                    setPages((old) =>
                      checked
                        ? [...old, s.id]
                        : old.filter((id) => id !== s.id),
                    );
                  }}
                />
                <FieldLabel htmlFor={`book-change-page-${s.id}`}>
                  <bdi>{pageName(s)}</bdi>
                </FieldLabel>
              </Field>
            ))}
          </div>
        </FieldSet>
      )}
      {shownProblem && <Notice tone="error" title={shownProblem} />}
      {!editing && !locked && (
        <NewVersionQuote state={version} onCancel={cancel} />
      )}
      {editing && quote ? (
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
              <Button
                type="button"
                variant="outline"
                className="min-h-(--control-touch-sm) w-full"
                // A price still on its way would bring the closed quote back.
                disabled={quoting}
                onClick={cancel}
              >
                {t("m19766ed6ccb2")}
              </Button>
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
                      category: "page",
                      subjects: pages,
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
                onClick={cancel}
              >
                {t("m19766ed6ccb2")}
              </Button>
            </div>
          )}
        </div>
      ) : null}
      {lock !== "newer-version" && (
        <Composer
          id="book-change"
          size="dock"
          inputRef={field}
          value={draft}
          onChange={(value) => {
            setDraft(value);
            // A different change needs its own price.
            if (quote && !unsent) setQuote(null);
            if (version.quote) version.setQuote(null);
          }}
          onSend={() => void review()}
          canSend={
            !!text &&
            !quoting &&
            !version.quoting &&
            !busy &&
            !priced &&
            (!editing || pages.length > 0)
          }
          pending={quoting || version.quoting}
          readOnly={busy || !!unsent}
          disabled={locked}
          maxLength={2000}
          label={editing ? t("m41055a5775ec") : t("m4b6fb10a0c65")}
          describedBy="book-change-hint"
          sendLabel={t("m070a6c308a8f")}
          placeholder={editing ? t("m41055a5775ec") : t("m4b6fb10a0c65")}
        />
      )}
    </ConversationDock>
  );
}
