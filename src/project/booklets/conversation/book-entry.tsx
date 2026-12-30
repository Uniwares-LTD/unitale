"use client";

import { useLocale, useTranslations } from "next-intl";
import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import Image from "next/image";
import { ExternalLink, Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { api, ApiError } from "@/lib/client/api";
import { signInPath } from "@/lib/return-path";
import { Notice, SubmitButton } from "@/components/page-patterns";
import { useLeaveGuard } from "@/components/leave-guard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Field,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Composer } from "@/project/components/conversation/composer";
import { CreditBalance, creditsMayHaveChanged } from "./credit-balance";
import { InspirationList } from "@/project/components/conversation/inspiration-list";
import {
  bookStartLanguage,
  bookletBusyMessage,
  bookletEntrySchema,
  bookletIdeaStartCommandSchema,
  bookletRunReferenceSchema,
  type BookletEntry,
  type BookletIdeaStartCommand,
} from "../application-contract";

// The idea stays in this tab only. Once somebody is signed in it is kept under
// their ID, so the next person to use the tab never sees it.
const draftKey = "unitale-book-idea";
// Signed out, nobody can be told apart, so an idea waits only long enough to
// sign in; an abandoned one is gone for whoever uses the tab later.
const signedOutDraftMs = 30 * 60 * 1000;
export function writeDraft(ownerId: string | null, value: string | null) {
  const key = ownerId ? `${draftKey}:${ownerId}` : draftKey;
  try {
    if (value === null) sessionStorage.removeItem(key);
    else
      sessionStorage.setItem(
        key,
        ownerId ? value : JSON.stringify({ idea: value, savedAt: Date.now() }),
      );
  } catch {
    /* Storage unavailable: the idea simply is not kept. */
  }
}
function readSignedOutDraft() {
  const saved = sessionStorage.getItem(draftKey);
  if (!saved) return "";
  try {
    const { idea, savedAt } = JSON.parse(saved);
    const age = Date.now() - savedAt;
    if (typeof idea === "string" && age >= 0 && age < signedOutDraftMs)
      return idea;
  } catch {
    /* Saved by an earlier version, without a time: nobody's to claim. */
  }
  sessionStorage.removeItem(draftKey);
  return "";
}
export function readDraft(ownerId: string | null) {
  try {
    const signedOut = readSignedOutDraft();
    if (!ownerId) return signedOut;
    if (signedOut) {
      // Written before sign-in: hand it to the person who signed in, once.
      sessionStorage.removeItem(draftKey);
      writeDraft(ownerId, signedOut);
      return signedOut;
    }
    return sessionStorage.getItem(`${draftKey}:${ownerId}`) ?? "";
  } catch {
    return "";
  }
}

// The line that states the price; both paid start buttons point to it.
const priceId = "book-consent-price";

// Send turns into the paid arrow in the same place, and the arrow goes live when the
// price loads, so an impatient second click would buy a book before the price could
// be read. Counted from Send, then again from the moment the price shows.
export function isDoublePress(since: number | null, now: number) {
  return since !== null && now - since < 700;
}

export type BookEntryProblem =
  "failed" | "pending" | "busy" | "price" | "credits" | "unavailable";

export function resolveBookEntryChoice(input: {
  entry: BookletEntry | null;
  chosen: string | null;
  problem: BookEntryProblem | null;
  hasPendingStart: boolean;
}) {
  const sizes = input.entry?.packages ?? [];
  // #126: the picked size, else the admin default, else (only when there is a
  // choice) the first on sale. One size without a default stays unavailable.
  const pack =
    sizes.find((p) => p.catalogId === input.chosen) ??
    input.entry?.package ??
    (sizes.length > 1 ? sizes[0] : null);
  const available = input.entry?.availableCredits ?? 0;
  const missing = pack ? pack.credits - available : 0;
  const short = !!pack && missing > 0;
  const recovering =
    input.hasPendingStart && (!input.entry || input.problem !== null);
  // Same condition under which the card shows "Start my book".
  const canStart = !!pack && missing <= 0 && !recovering;
  // Clear a prior credit refusal once a refreshed balance covers the size.
  const visibleProblem =
    input.problem === "credits" && missing <= 0 ? null : input.problem;
  // When a start was refused for credits, the error Notice already states the
  // shortfall; omit the muted shortfall line so it is not repeated twice.
  const showCoverageLine =
    !!pack &&
    sizes.length > 1 &&
    pack.credits > 0 &&
    !(missing > 0 && visibleProblem === "credits");
  return {
    sizes,
    pack,
    available,
    missing,
    short,
    recovering,
    canStart,
    visibleProblem,
    showCoverageLine,
  };
}

function readPendingStart(storageKey: string | null) {
  if (!storageKey) return null;
  try {
    const saved = sessionStorage.getItem(storageKey);
    return saved
      ? bookletIdeaStartCommandSchema.parse(JSON.parse(saved))
      : null;
  } catch {
    return null;
  }
}

export function BookEntry({ ownerId }: { ownerId: string | null }) {
  const signedIn = ownerId !== null;
  const storageKey = ownerId ? `unitale-book-start:${ownerId}` : null;
  const t = useTranslations("ui");
  const locale = useLocale();
  const router = useRouter();
  const field = useRef<HTMLTextAreaElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const focusCard = useRef(false);
  const submitting = useRef(false);
  const changedAt = useRef<number | null>(null);
  const [idea, setIdea] = useState("");
  const [consent, setConsent] = useState(false);
  const [entry, setEntry] = useState<BookletEntry | null>(null);
  // #126: the size the person picked (null: the admin default).
  const [chosen, setChosen] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<BookEntryProblem | null>(null);
  const [pendingStart, setPendingStart] =
    useState<BookletIdeaStartCommand | null>(null);
  // Only an unsent idea can be lost; a held one waits in this tab.
  useLeaveGuard({ dirty: !consent && !!idea.trim() });

  useEffect(() => {
    const saved = readDraft(ownerId);
    const pending = readPendingStart(storageKey);
    queueMicrotask(() => {
      if (pending) {
        setPendingStart(pending);
        setIdea(pending.idea);
        setConsent(true);
      } else if (saved) {
        setIdea(saved);
        if (ownerId) setConsent(true);
      }
    });
  }, [ownerId, storageKey]);

  // After Send, take the person to the card that states the price.
  useEffect(() => {
    if (!consent || !focusCard.current) return;
    focusCard.current = false;
    card.current?.focus();
  }, [consent]);

  function loadEntry() {
    api("/api/booklets?section=default", bookletEntrySchema).then(
      (value) => {
        setEntry(value);
        setLoadFailed(false);
        setRetrying(false);
      },
      () => {
        setLoadFailed(true);
        setRetrying(false);
      },
    );
  }
  useEffect(() => {
    if (consent && !entry && !pendingStart) loadEntry();
  }, [consent, entry, pendingStart]);
  // The price has just appeared: the card grew after it took focus, so show it whole.
  // Before the paid arrow is drawn, so no click can reach it unguarded.
  const priced = consent && !!entry;
  useLayoutEffect(() => {
    if (!priced) return;
    changedAt.current = performance.now();
    card.current?.scrollIntoView({ block: "nearest" });
  }, [priced]);
  const {
    sizes,
    pack,
    available,
    missing,
    short,
    recovering,
    canStart,
    visibleProblem,
    showCoverageLine,
  } = resolveBookEntryChoice({
    entry,
    chosen,
    problem,
    hasPendingStart: !!pendingStart,
  });
  // Back from buying credits in the other tab: show the new balance.
  useEffect(() => {
    if (!consent || !short) return;
    const onVisible = () => {
      if (!document.hidden) loadEntry();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [consent, short]);

  const inspirations = [
    {
      title: t("meb672e0170f0"),
      hint: t("m491b6c85f933"),
      text: t("mc6fa1a75fbe8"),
    },
    {
      title: t("ma140c531b8a3"),
      hint: t("mbf8d890060df"),
      text: t("mdf95364616ae"),
    },
    {
      title: t("m886dae665bb5"),
      hint: t("m0bfea2d8af37"),
      text: t("m451fd4729617"),
    },
  ];

  function send() {
    const text = idea.trim();
    if (!text || starting) return;
    writeDraft(ownerId, text);
    if (!signedIn) {
      router.push(signInPath("/books/new"));
      return;
    }
    focusCard.current = true;
    changedAt.current = performance.now();
    setConsent(true);
    setProblem(null);
  }

  function edit() {
    setConsent(false);
    setProblem(null);
    field.current?.focus();
  }

  async function start() {
    if (!storageKey || submitting.current) return;
    if (isDoublePress(changedAt.current, performance.now())) return;
    let request = pendingStart;
    if (!request) {
      if (!pack) return;
      request = {
        action: "start-idea",
        key: crypto.randomUUID(),
        catalogId: pack.catalogId,
        revision: pack.revision,
        quoteHash: pack.quoteHash,
        acceptedCredits: pack.credits,
        idea: idea.trim(),
        language: locale === "ar" ? "ar" : "en",
      };
      // Save before sending. A reload must replay the exact consented request.
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(request));
      } catch {
        setProblem("failed");
        return;
      }
      setPendingStart(request);
      setProblem(null);
    }
    const clearPending = () => {
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        // The retained request is still safe to replay with the same key.
      }
      setPendingStart(null);
    };
    submitting.current = true;
    setStarting(true);
    try {
      const run = await api("/api/booklets", bookletRunReferenceSchema, {
        method: "POST",
        timeoutMs: 60000,
        body: request,
      });
      writeDraft(ownerId, null);
      clearPending();
      router.push(`/books/${encodeURIComponent(run.productionId)}`);
    } catch (error) {
      creditsMayHaveChanged();
      const code = error instanceof ApiError ? error.code : "";
      // Transient refusals such as rate limiting cannot settle an earlier attempt.
      if (
        [
          "INVALID_INPUT",
          "BOOKLET_CONFLICT",
          "BOOKLET_UNAVAILABLE",
          "BOOKLET_INVALID",
          "INSUFFICIENT_CREDITS",
        ].includes(code)
      ) {
        clearPending();
        setEntry(null);
      }
      if (code === "BOOKLET_START_PENDING")
        setProblem(
          (error as Error).message === bookletBusyMessage ? "busy" : "pending",
        );
      else if (code === "INSUFFICIENT_CREDITS") setProblem("credits");
      else if (code === "BOOKLET_CONFLICT") setProblem("price");
      else if (code === "BOOKLET_UNAVAILABLE") setProblem("unavailable");
      else setProblem("failed");
      submitting.current = false;
      setStarting(false);
    }
  }

  return (
    <div
      data-slot="book-entry"
      className="mx-auto flex w-full max-w-xl flex-col gap-8 py-4 sm:py-8"
    >
      <header className="text-center">
        <p className="mb-5 font-heading text-section-title text-muted-foreground">
          <bdi>Unitale</bdi>
        </p>
        <h1 className="font-heading text-display">
          <span className="block">{t("m262c2d549b96")}</span>
          <span className="block">{t("me524c3dd7e43")}</span>
        </h1>
        <p className="mx-auto mt-4 max-w-md text-body text-muted-foreground">
          {t("mec401c187075")}
        </p>
      </header>

      <div className="relative mt-4">
        {/* Static mascot face only (decorative); the 3D mascot is deferred. */}
        <Image
          src="/images/unitale-mascot-face.svg"
          alt=""
          aria-hidden="true"
          width={48}
          height={48}
          className="pointer-events-none absolute -top-10 end-6 size-12 sm:end-8"
        />
        <Composer
          id="book-idea"
          size="entry"
          inputRef={field}
          value={idea}
          onChange={setIdea}
          // Once held, the arrow does what "Start my book" does.
          onSend={consent ? start : send}
          canSend={consent ? canStart : !!idea.trim()}
          pending={starting}
          readOnly={consent}
          maxLength={4000}
          label={t("mb3ba025e2ecd")}
          describedBy={!consent ? "book-idea-hint" : undefined}
          placeholder={t("m4966873a89fb")}
          sendLabel={consent ? t("m0ee71f4dfb02") : t("mf6f4688ff23d")}
          sendDescribedBy={consent && pack && !recovering ? priceId : undefined}
          footer={
            consent && !pendingStart ? (
              // Round pen in Send's place: edit the held idea.
              <Button
                variant="outline"
                size="icon"
                className="size-(--control-touch-sm) rounded-full"
                onClick={edit}
                disabled={starting}
                aria-label={t("mfd1d3a3672ed")}
                title={t("mfd1d3a3672ed")}
              >
                <Pencil aria-hidden="true" />
              </Button>
            ) : null
          }
        />
        {!consent && (
          <p
            id="book-idea-hint"
            className="mt-3 text-center text-supporting text-muted-foreground"
          >
            {/* Signed out, Send leads to sign-in; say so beside Send. */}
            {!signedIn && idea.trim() ? t("mcd5053d9a549") : t("m79a2b7be2cdc")}
          </p>
        )}
      </div>

      {recovering && (
        <Notice
          tone="warning"
          title={
            problem === "busy"
              ? t("ma43eb39b6d6a")
              : problem === "pending"
                ? t("me079e4adcff9")
                : t("m6b8971f87e59")
          }
        >
          <SubmitButton
            pending={starting}
            onClick={start}
            className="mt-3 min-h-(--control-touch-sm)"
          >
            {t("md8b8392e2c54")}
          </SubmitButton>
        </Notice>
      )}
      {consent && !recovering && (
        <BookEntryConsentCard
          cardRef={card}
          entry={entry}
          sizes={sizes}
          pack={pack}
          available={available}
          missing={missing}
          showCoverageLine={showCoverageLine}
          loadFailed={loadFailed}
          retrying={retrying}
          starting={starting}
          visibleProblem={visibleProblem}
          onRetryLoad={() => {
            setRetrying(true);
            loadEntry();
          }}
          onChoose={(value) => {
            setChosen(value);
            setProblem(null);
          }}
          onStart={start}
        />
      )}

      {!consent && (
        <InspirationList
          headingId="book-inspiration-title"
          heading={t("m288f7ad20405")}
          items={inspirations}
          onPick={(index) => {
            // Fills the composer only; sending stays a deliberate action.
            setIdea(inspirations[index].text);
            field.current?.focus();
          }}
        />
      )}
      {ownerId && (
        // In view at the page end, like the book page's dock.
        <div className="sticky bottom-0 z-20 bg-background pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <CreditBalance chargeKey={ownerId} />
        </div>
      )}
    </div>
  );
}

export function BookEntryConsentCard({
  cardRef,
  entry,
  sizes,
  pack,
  available,
  missing,
  showCoverageLine,
  loadFailed,
  retrying,
  starting,
  visibleProblem,
  onRetryLoad,
  onChoose,
  onStart,
}: {
  cardRef?: Ref<HTMLDivElement>;
  entry: BookletEntry | null;
  sizes: BookletEntry["packages"];
  pack: BookletEntry["package"];
  available: number;
  missing: number;
  showCoverageLine: boolean;
  loadFailed: boolean;
  retrying: boolean;
  starting: boolean;
  visibleProblem: BookEntryProblem | null;
  onRetryLoad: () => void;
  onChoose: (catalogId: string) => void;
  onStart: () => void;
}) {
  const t = useTranslations("ui");
  const locale = useLocale();
  // Accepted exception (2026-11-23): an inline consent card that states
  // pages, price and balance instead of an AlertDialog.
  return (
    <Card
      ref={cardRef}
      // Takes focus after Send, so its name and price are read out.
      role="group"
      tabIndex={-1}
      aria-labelledby="book-consent-title"
      aria-describedby={pack ? priceId : undefined}
      size="sm"
      // Raised like the idea box so the next step stands out.
      className="scroll-mb-12 gap-2 rounded-(--x-unitale-radius-dialog) bg-card shadow-(--x-unitale-shadow-raised) ring-0 motion-safe:animate-in motion-safe:fade-in"
    >
      <CardHeader>
        <CardTitle
          id="book-consent-title"
          className="font-heading text-card-title font-(number:--text-card-title--font-weight)"
        >
          {t("mee15ab57a7fb")}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {!entry && !loadFailed && (
          <div className="space-y-2" aria-label={t("mba3bbbe10d8b")}>
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        )}
        {loadFailed && (
          <>
            <Notice tone="error" title={t("mb99fbb363d5b")} />
            <SubmitButton
              variant="outline"
              className="self-start"
              pending={retrying}
              onClick={onRetryLoad}
            >
              {t("md8b8392e2c54")}
            </SubmitButton>
          </>
        )}
        {entry && !pack && <Notice tone="warning" title={t("m391e8b97689b")} />}
        {pack && sizes.length > 1 && (
          // #126: one option per size on sale; with one size, no choice.
          <FieldSet>
            <FieldLegend variant="label">{t("m89e433e3bc8c")}</FieldLegend>
            <RadioGroup
              value={pack.catalogId}
              onValueChange={onChoose}
              disabled={starting}
            >
              {sizes.map((size) => (
                <FieldLabel
                  key={size.catalogId}
                  htmlFor={`book-size-${size.catalogId}`}
                >
                  <Field orientation="horizontal">
                    <FieldTitle>
                      {t("m84301879d7e1", { pages: size.storyPages })}
                    </FieldTitle>
                    <span className="text-supporting text-muted-foreground">
                      {t("me2eaabf3783d", { credits: size.credits })}
                    </span>
                    <RadioGroupItem
                      id={`book-size-${size.catalogId}`}
                      value={size.catalogId}
                    />
                  </Field>
                </FieldLabel>
              ))}
            </RadioGroup>
          </FieldSet>
        )}
        {/* In the page before the price is, so the price is announced when it
            loads and again when another size changes it. */}
        <div role="status" className={pack ? undefined : "sr-only"}>
          {pack && (
            <>
              <p className="text-body">
                {pack.includeCover
                  ? t("m2625981f6078", { pages: pack.storyPages })
                  : t("me047ec3372f2", { pages: pack.storyPages })}
              </p>
              {/* The book follows the page's language, so say it before paying. */}
              <p className="text-body">
                {t("mdb9a56b8d88f", {
                  language:
                    new Intl.DisplayNames([locale], { type: "language" }).of(
                      bookStartLanguage(pack.languages, locale).tag,
                    ) ?? "",
                })}
              </p>
              <p id={priceId} className="text-supporting text-muted-foreground">
                {t("mcc1d89950812", {
                  credits: pack.credits,
                  available,
                })}
              </p>
              {showCoverageLine && (
                // #126: what the balance buys at the picked size.
                <p className="text-supporting text-muted-foreground">
                  {missing > 0
                    ? t("ma6bb74d189be", { missing })
                    : t("m8dafde97ea4c", {
                        count: Math.floor(available / pack.credits),
                      })}
                </p>
              )}
            </>
          )}
        </div>
        {pack && (
          <>
            {visibleProblem && (
              <Notice
                tone={
                  visibleProblem === "pending" || visibleProblem === "busy"
                    ? "warning"
                    : "error"
                }
                title={
                  visibleProblem === "busy"
                    ? t("ma43eb39b6d6a")
                    : visibleProblem === "pending"
                      ? t("me079e4adcff9")
                      : visibleProblem === "price"
                        ? t("m589bd2ada19a")
                        : visibleProblem === "credits"
                          ? t("m06db853045c4", {
                              missing: Math.max(1, missing),
                            })
                          : visibleProblem === "unavailable"
                            ? t("m391e8b97689b")
                            : t("m3d3a090b7c87")
                }
              />
            )}
            <div className="flex flex-col">
              {missing > 0 ? (
                <>
                  <Button asChild className="min-h-(--control-touch-sm) w-full">
                    {/* Credits has no return link, so it opens beside this
                        tab: the held idea stays here, and the balance is
                        read again when the person comes back. */}
                    <a href="/credits" target="_blank" rel="noopener">
                      {t("m040985b8ff7e")}
                      <ExternalLink aria-hidden="true" />
                    </a>
                  </Button>
                  <p className="mt-2 text-center text-supporting text-muted-foreground">
                    {t("m693036881436")}
                  </p>
                </>
              ) : (
                // Pending keeps the label; the request key makes a retry safe.
                <SubmitButton
                  pending={starting}
                  onClick={onStart}
                  aria-describedby={priceId}
                  className="min-h-(--control-touch-sm) w-full"
                >
                  {visibleProblem === "pending" ||
                  visibleProblem === "busy" ||
                  visibleProblem === "failed"
                    ? t("md8b8392e2c54")
                    : t("m6d9b2dbc225a")}
                </SubmitButton>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
