"use client";

import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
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
  type BookletConversation,
  type BookletProductionCommand,
} from "../application-contract";
import { creditsMayHaveChanged } from "./credit-balance";
import type { BookletReply } from "../turn-contract";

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
 * R06 at a question: a change the creator types at an open question is a revision of
 * what the question shows. It is priced first (the package's included change, or
 * credits), and only their confirmation sends the reply and starts the change.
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
  } | null>(null);
  const [quoting, setQuoting] = useState(false);
  // A price that arrives after Cancel is not shown: it would lock the text again (#251).
  const pricing = useRef(0);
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
  const subjects = (scope?.subjects ?? [])
    .filter((subject) => !choosable || !subject.soldOut)
    .map((subject) => subject.id)
    .filter((id) => !choosable || !picked || picked.includes(id));

  async function review(
    next: Asked,
    chosen: string[] = subjects,
    looks = about === "look",
  ) {
    if (!scope || quoting) return;
    // Words edited after a failed price are a new change: it is asked about again.
    if (asked && JSON.stringify(next.reply) !== JSON.stringify(asked.reply)) {
      setAbout(null);
      looks = false;
    }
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
      const ticked = picked ? chosen : firstTicked(scope);
      if (choosable && !picked) setPicked(ticked);
      setQuote({
        requestId,
        subjects: ticked,
        version: view.version,
        quoteHash: result.quoteHash,
        credits: result.credits,
        available: result.availableCredits,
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
    if (!scope || !asked || !quote || starting) return;
    const command: BookletProductionCommand = unsent ?? {
      action: "start-revision",
      requestId: quote.requestId,
      expectedVersion: quote.version,
      category: scope.category,
      subjects: quote.subjects,
      quoteHash: quote.quoteHash,
      acceptedCredits: quote.credits,
      question: asked,
    };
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
      setAsked(null);
      onStarted(asked.reply);
    } catch (error) {
      creditsMayHaveChanged();
      const code = error instanceof ApiError ? error.code : "";
      if (code === "INSUFFICIENT_CREDITS") {
        setUnsent(null);
        await review(asked);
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

  function cancel() {
    pricing.current++;
    setQuoting(false);
    setPicked(null);
    setAbout(null);
    setQuote(null);
    setAsked(null);
    setUnsent(null);
    setProblem(null);
  }

  return {
    offered: scope !== null,
    asked,
    // The question moved on: its price is no longer offered.
    quote: scope ? quote : null,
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
  onDrop,
  onDecline,
}: {
  state: ReturnType<typeof useQuestionChange>;
  /** The creator goes on without the change: the typed text goes too. */
  onDrop: () => void;
  /** Where the words must still answer the question: sends them without the change. */
  onDecline?: (reply: BookletReply) => void;
}) {
  const t = useTranslations("ui");
  const { quote, problem } = state;
  const problemText: Record<Problem, string> = {
    failed: t("m9541df23241a"),
    busy: t("ma43eb39b6d6a"),
    unknown: t("mc0cbfcd14937"),
    changed: t("me90b5655e574"),
  };
  const { asked } = state;
  const decline = onDecline && asked ? () => onDecline(asked.reply) : undefined;
  // Beside it, a way back: the typed words stay, to reword or to choose an answer (#251).
  const back = (width = "") =>
    decline && (
      <Button
        type="button"
        variant="outline"
        className={`min-h-(--control-touch-sm) ${width}`}
        disabled={state.starting}
        onClick={state.cancel}
      >
        {t("m19766ed6ccb2")}
      </Button>
    );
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
          onClick={
            decline ??
            (() => {
              state.cancel();
              onDrop();
            })
          }
        >
          {t("m0c58a776bd06")}
        </Button>
        {back("w-full")}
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
        {!decline && (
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
                onClick={decline ?? state.cancel}
              >
                {decline ? t("m0c58a776bd06") : t("m19766ed6ccb2")}
              </Button>
              {back("w-full")}
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <SubmitButton
                pending={state.starting}
                // A new tick is not in the change until its price is back.
                disabled={undecided || state.quoting}
                className="min-h-(--control-touch-sm) grow"
                onClick={() => void state.start()}
              >
                {state.retrying ? t("md8b8392e2c54") : t("m3339589ca259")}
              </SubmitButton>
              <Button
                type="button"
                variant="outline"
                className="min-h-(--control-touch-sm)"
                disabled={state.starting}
                onClick={decline ?? state.cancel}
              >
                {decline ? t("m0c58a776bd06") : t("m19766ed6ccb2")}
              </Button>
              {back()}
            </div>
          )}
        </>
      )}
    </div>
  );
}
