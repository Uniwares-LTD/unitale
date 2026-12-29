"use client";

import { useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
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
  bookletBusyMessage,
  bookletEditableErrors,
  bookletRevisionQuoteSchema,
  bookletRunReferenceSchema,
  bookletViewSchema,
  type BookletChangeEffect,
  type BookletConversation,
  type BookletProductionCommand,
} from "../application-contract";
import { creditsMayHaveChanged } from "./credit-balance";
import type { BookletReply } from "../turn-contract";
import { ChangeEffect } from "./change-notes";
import { changeStartCommand } from "./change-start";

type Scope = NonNullable<BookletConversation["change"]>;
type Asked = { requestId: string; key: string; reply: BookletReply };
type Problem = "failed" | "busy" | "unknown" | "changed";

/** Characters and places are changed one by one: with several shown, the creator picks. */
const choosesFrom = (scope: Scope | null) =>
  scope?.category === "reference" && scope.subjects.length > 1;

/**
 * The subjects ticked when a change is first priced. The typed text is not read to guess
 * which ones it is about, and all of them ticked would redraw every one: with several to
 * choose from, none is ticked until the creator says which (#251).
 */
export const firstTicked = (scope: Scope) =>
  choosesFrom(scope) ? [] : scope.subjects.map((subject) => subject.id);

/**
 * G21: a change the Manager proposes at a question is priced as soon as the turn opens
 * (the package's included change, or credits), and only the creator's confirmation sends
 * the reply and starts the change. Its scope is the app's, derived from the proposal.
 */
export function useQuestionChange(
  productionId: string,
  scope: Scope | null,
  onStarted: (reply: BookletReply) => void,
  // Names, the title and the story can no longer change in this book (R06, #309).
  storyLocked = false,
) {
  const path = `/api/booklets/${encodeURIComponent(productionId)}`;
  const [asked, setAsked] = useState<Asked | null>(null);
  const [quote, setQuote] = useState<{
    requestId: string;
    subjects: string[];
    version: number;
    quoteHash: string;
    credits: number;
    available: number;
    effect: BookletChangeEffect | null;
  } | null>(null);
  const [quoting, setQuoting] = useState(false);
  // A price that arrives after Cancel is not shown: it would lock the text again (#251).
  const pricing = useRef(0);
  // The same for a start that ends after its question's change was cleared: this
  // outlives the questions (#256, limit 5).
  const starts = useRef(0);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  // An unknown start outcome keeps its exact command for a same-key retry.
  const [unsent, setUnsent] = useState<BookletProductionCommand | null>(null);
  // Characters and places are changed one by one (R06): the creator says which of the
  // shown ones the change is for. None is ticked until they choose (#251).
  const [picked, setPicked] = useState<string[] | null>(null);
  // Under a locked story the creator says what the change is about before it is priced.
  // The text is not read to guess it: a new name or title sold as a new picture redrew
  // the picture, changed nothing they asked for, and could leave the book stuck (#309).
  const [about, setAbout] = useState<"look" | "words" | null>(null);
  const choosable = choosesFrom(scope);
  const available = (scope?.subjects ?? [])
    .filter((subject) => !choosable || !subject.soldOut)
    .map((subject) => subject.id);
  const subjects = available.filter(
    (id) => !choosable || !picked || picked.includes(id),
  );

  async function review(
    next: Asked,
    wanted?: string[],
    looks = about === "look",
  ) {
    // Another question's change starts afresh; the same one is priced once at a time.
    const fresh = asked?.requestId !== next.requestId;
    if (!scope || (quoting && !fresh)) return;
    // Words edited after a failed price are a new change: it is asked about again.
    if (asked && JSON.stringify(next.reply) !== JSON.stringify(asked.reply)) {
      setAbout(null);
      looks = false;
    }
    wanted ??= fresh ? available : subjects;
    // Nothing ticked has no price: priced again, it is offered as at first, none ticked.
    const none = choosable && !wanted.length;
    const chosen = none ? available : wanted;
    setAsked(next);
    setProblem(null);
    // Nothing to price: no change is left for this part and none can be bought (#251).
    if (scope.soldOut) return;
    if (storyLocked && !looks) return;
    setQuoting(true);
    const turn = ++pricing.current;
    try {
      // A fresh version for every quote; the server rechecks it and the scope.
      const view = await api(path, bookletViewSchema);
      const requestId = crypto.randomUUID();
      const result = await api(path, bookletRevisionQuoteSchema, {
        method: "POST",
        body: {
          action: "quote-revision",
          requestId,
          expectedVersion: view.version,
          category: scope.category,
          subjects: chosen,
        },
      });
      if (turn !== pricing.current) return;
      const ticked = picked && !none && !fresh ? chosen : firstTicked(scope);
      if (choosable && (!picked || fresh)) setPicked(ticked);
      setQuote({
        requestId,
        subjects: ticked,
        version: view.version,
        quoteHash: result.quoteHash,
        credits: result.credits,
        available: result.availableCredits,
        effect: result.effect,
      });
    } catch {
      if (turn !== pricing.current) return;
      setQuote(null);
      setProblem("failed");
    } finally {
      if (turn === pricing.current) setQuoting(false);
    }
  }

  async function start() {
    if (!asked || !quote || starting) return;
    const command = changeStartCommand(unsent, scope, quote, asked);
    if (!command) return;
    setProblem(null);
    setStarting(true);
    const turn = ++starts.current;
    try {
      await api(path, bookletRunReferenceSchema, {
        method: "POST",
        body: command,
        timeoutMs: 60000,
      });
      if (turn !== starts.current) return;
      setUnsent(null);
      setQuote(null);
      setAsked(null);
      onStarted(asked.reply);
    } catch (error) {
      if (turn !== starts.current) return;
      creditsMayHaveChanged();
      const code = error instanceof ApiError ? error.code : "";
      if (code === "INSUFFICIENT_CREDITS") {
        setUnsent(null);
        // Its question closed: there is nothing left to price, so the card says so.
        if (scope) await review(asked);
        else {
          setQuote(null);
          setProblem("changed");
        }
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
      if (turn === starts.current) setStarting(false);
    }
  }

  /** What the change is about: only how it looks is priced and can start. */
  function choose(kind: "look" | "words") {
    if (!asked) return;
    setAbout(kind);
    if (kind === "look") void review(asked, subjects, true);
  }

  /** A different choice of characters or places is a different price. */
  function pick(id: string, on: boolean) {
    if (!scope || !asked || unsent) return;
    const next = scope.subjects
      .map((subject) => subject.id)
      .filter((other) => (other === id ? on : subjects.includes(other)));
    setPicked(next);
    if (next.length) void review(asked, next);
    else setQuote((old) => (old ? { ...old, subjects: [] } : old));
  }

  const cancel = useCallback(() => {
    pricing.current++;
    starts.current++;
    setStarting(false);
    setQuoting(false);
    setPicked(null);
    setAbout(null);
    setQuote(null);
    setAsked(null);
    setUnsent(null);
    setProblem(null);
  }, []);

  return {
    offered: scope !== null,
    asked,
    // The question moved on: its price is no longer offered, unless its start is
    // being retried.
    quote: scope || unsent ? quote : null,
    soldOut: !!asked && !!scope?.soldOut,
    // Asked before any price; answered with "words", the change is refused.
    asking: storyLocked && !!asked && !!scope && !scope.soldOut && !about,
    refused: !!asked && about === "words",
    choose,
    quoting,
    starting,
    problem,
    retrying: unsent !== null,
    choices: choosable ? (scope?.subjects ?? []) : [],
    pick,
    review,
    start,
    cancel,
  };
}

export function QuestionChangeQuote({
  state,
  onCancel = state.cancel,
  onDrop,
  decline = false,
  cancelLabel,
  onReprice,
  replying = false,
}: {
  state: ReturnType<typeof useQuestionChange>;
  /** Cancel declines the proposal: a plain reply the Manager reads (G21). */
  onCancel?: () => void;
  /** Clears the refused typed words when the creator chooses to start over (#309). */
  onDrop?: () => void;
  /** Whether the typed words must answer the open question rather than be dropped (#309). */
  decline?: boolean;
  /** The proposal's decline wording, so the button says what it does (G21). */
  cancelLabel?: string;
  /** Prices the proposal again after its price could not be read or changed (G21). */
  onReprice?: () => void;
  /** A typed answer to the same question is on its way: only one of the two may go. */
  replying?: boolean;
}) {
  const t = useTranslations("ui");
  const { quote, problem } = state;
  const problemText: Record<Problem, string> = {
    failed: t("m9541df23241a"),
    busy: t("ma43eb39b6d6a"),
    unknown: t("mc0cbfcd14937"),
    changed: t("me90b5655e574"),
  };
  // Nothing is ticked yet, so there is no price to show or to be short of.
  const undecided =
    !!quote && state.choices.length > 0 && !quote.subjects.length;
  const missing = quote && !undecided ? quote.credits - quote.available : 0;
  if (state.soldOut)
    return (
      <div className="space-y-3" role="status">
        <Notice title={t("m014dca5d9a09")} />
        <Button
          type="button"
          className="min-h-(--control-touch-sm) w-full"
          onClick={onCancel}
        >
          {t("m0c58a776bd06")}
        </Button>
      </div>
    );
  if (state.asking)
    return (
      <div className="space-y-3" role="status">
        <FieldSet>
          <FieldLegend variant="label">{t("ma843ce2fba82")}</FieldLegend>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-(--control-touch-sm) grow"
              onClick={() => state.choose("look")}
            >
              {t("md5e06f4ea32b")}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-(--control-touch-sm) grow"
              onClick={() => state.choose("words")}
            >
              {t("m0620cc4cfa68")}
            </Button>
          </div>
        </FieldSet>
        <Button
          type="button"
          variant="ghost"
          className="min-h-(--control-touch-sm) w-full"
          onClick={state.cancel}
        >
          {t("m19766ed6ccb2")}
        </Button>
      </div>
    );
  if (state.refused)
    return (
      <div className="space-y-3" role="status">
        <Notice title={t("m2160622b8ebb")} />
        {/* Where the words must answer the question, sending them would ask for the
            refused change: the creator rewords them instead. */}
        {!decline && onDrop && (
          <Button
            type="button"
            className="min-h-(--control-touch-sm) w-full"
            onClick={() => {
              state.cancel();
              onDrop();
            }}
          >
            {t("m0c58a776bd06")}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-(--control-touch-sm) w-full"
          onClick={state.cancel}
        >
          {t("m19766ed6ccb2")}
        </Button>
      </div>
    );
  if (!quote && !problem) return null;
  return (
    <div className="space-y-3" role="status">
      {problem && <Notice tone="error" title={problemText[problem]} />}
      {/* Without a price there is no card: the creator can still ask again or decline,
          and once the question closed, dismiss the message. */}
      {!quote && onReprice && (
        <div className="flex flex-wrap gap-2">
          <SubmitButton
            pending={state.quoting}
            className="min-h-(--control-touch-sm) grow"
            onClick={onReprice}
          >
            {t("md8b8392e2c54")}
          </SubmitButton>
          <Button
            type="button"
            variant="outline"
            className="min-h-(--control-touch-sm)"
            disabled={state.quoting}
            onClick={onCancel}
          >
            {cancelLabel ?? t("m19766ed6ccb2")}
          </Button>
        </div>
      )}
      {problem && !quote && !onReprice && (
        <Button
          type="button"
          variant="outline"
          className="min-h-(--control-touch-sm)"
          onClick={state.cancel}
        >
          {t("m19766ed6ccb2")}
        </Button>
      )}
      {quote && (
        <>
          <p className="text-body font-medium">{t("m0dbae31fbca5")}</p>
          {state.choices.length > 0 && (
            <FieldSet>
              <FieldLegend variant="label">{t("me6cbf7faa1b8")}</FieldLegend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {state.choices.map((subject) => (
                  <Field
                    key={subject.id}
                    orientation="horizontal"
                    className="w-auto"
                  >
                    <Checkbox
                      id={`question-change-${subject.id}`}
                      checked={quote.subjects.includes(subject.id)}
                      disabled={
                        subject.soldOut ||
                        state.starting ||
                        state.quoting ||
                        state.retrying
                      }
                      onCheckedChange={(checked) =>
                        state.pick(subject.id, checked === true)
                      }
                    />
                    <FieldLabel htmlFor={`question-change-${subject.id}`}>
                      <bdi>{subject.label}</bdi>
                      {subject.soldOut && (
                        <span className="text-supporting text-muted-foreground">
                          {t("m99139a3609c4")}
                        </span>
                      )}
                    </FieldLabel>
                  </Field>
                ))}
              </div>
            </FieldSet>
          )}
          {/* With nothing ticked there is no change to describe. */}
          {quote.effect && !undecided && <ChangeEffect effect={quote.effect} />}
          {!undecided && (
            <p className="text-supporting text-muted-foreground">
              {quote.credits === 0
                ? t("mc286b09f35f1")
                : t("mcc1d89950812", {
                    credits: quote.credits,
                    available: quote.available,
                  })}
            </p>
          )}
          {missing > 0 ? (
            <>
              <Notice tone="error" title={t("m90dd4c8a6b77", { missing })} />
              <Button asChild className="min-h-(--control-touch-sm) w-full">
                <a href="/credits" target="_blank" rel="noopener">
                  {t("m040985b8ff7e")}
                  <ExternalLink aria-hidden="true" />
                </a>
              </Button>
              {/* Without enough credits the creator can still drop the change and answer. */}
              <Button
                type="button"
                variant="outline"
                className="min-h-(--control-touch-sm) w-full"
                onClick={onCancel}
              >
                {cancelLabel ?? t("m19766ed6ccb2")}
              </Button>
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <SubmitButton
                pending={state.starting}
                // A new tick is not in the change until its price is back.
                disabled={undecided || state.quoting || replying}
                className="min-h-(--control-touch-sm) grow"
                onClick={() => void state.start()}
              >
                {state.retrying ? t("md8b8392e2c54") : t("m3339589ca259")}
              </SubmitButton>
              <Button
                type="button"
                variant="outline"
                className="min-h-(--control-touch-sm)"
                // A start that may be saved is tried again, not declined: its
                // confirmation is already the question's answer. Once the question
                // closed, Cancel only dismisses the card.
                disabled={
                  state.starting ||
                  (state.retrying && onCancel !== state.cancel)
                }
                onClick={onCancel}
              >
                {cancelLabel ?? t("m19766ed6ccb2")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
