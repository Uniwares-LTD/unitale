"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  LONG_WAIT_MS,
  type BookletStep,
  type DoneLine,
  type FinishedArtifact,
  type PauseMessage,
  type StepLine,
} from "../page-progress";

/** The drafted progress line of a step (#64, checkpoint 7, S9). */
export function useStepText() {
  const t = useTranslations("ui");
  const place = (step: BookletStep) => ({
    index: step.index ?? 1,
    total: step.total ?? 1,
  });
  const lines: Record<StepLine, (step: BookletStep) => string> = {
    concept: () => t("m71541b1738c9"),
    outline: () => t("mad03fa5548df"),
    manuscript: () => t("mb58855ca27ed"),
    style: () => t("m6952802afb71"),
    "plan-pictures": () => t("m1cb9f82c55f7"),
    picture: (step) => t("m2858b0042b4c", place(step)),
    "check-concept": () => t("mcd30dc0c5052"),
    "check-outline": () => t("m703beb783f5e"),
    "check-manuscript": () => t("ma161a76bb1c9"),
    "check-style": () => t("m66000b0cecd2"),
    "check-picture": (step) => t("m3d877dcef98d", place(step)),
  };
  return (step: BookletStep | null) =>
    step?.line ? lines[step.line](step) : null;
}

/** The line for a finished artifact (owner decision 2026-12-19). */
export function useDoneText() {
  const t = useTranslations("ui");
  const lines: Record<DoneLine, (done: FinishedArtifact) => string> = {
    concept: () => t("m08c35feac5e5"),
    outline: () => t("m2a565ed2fc47"),
    characters: () => t("md2d5f02a197a"),
    manuscript: () => t("mb892268cb316"),
    style: () => t("ma85088d8e036"),
    sample: () => t("mc624ac8053c2"),
    layout: () => t("ma7e9c301b1c8"),
    character: (done) =>
      t("m3c59e3d301bb", { name: `\u2068${done.label ?? ""}\u2069` }),
    cover: () => t("m58ae18f2a18e"),
    page: (done) => t("meabc3d386733", { index: done.index ?? 1 }),
  };
  return (done: FinishedArtifact) => lines[done.line](done);
}

/** The drafted pause and failure messages (S8): what stopped, that work is saved,
 * whether anything was charged, and one next action. */
export function usePauseText() {
  const t = useTranslations("ui");
  const messages: Record<PauseMessage, string> = {
    "step-too-long": t("m9b03850d75bc"),
    "step-cannot-retry": t("mfb88df52d6b7"),
    "retries-on-hold": t("m2610a0a7b0ef"),
    "book-limit": t("m206d172003a8"),
    "provider-error": t("m12121f432deb"),
    "charge-failed": t("m73a6872c7f5e"),
    "step-refused": t("mcc388fd62dc2"),
    "no-progress": t("m30cd49b0d1e4"),
    "picture-not-kept": t("m1148950992ca"),
    "keeps-stopping": t("m490b2fd8764f"),
    "account-stopped": t("mb34e3f10c06f"),
    "run-cancelled": t("m6174eb22a5ad"),
    "change-starting": t("m31553e90a278"),
    "ai-unavailable": t("m0d70e34984b9"),
    "service-busy": t("mf5fca2f183ef"),
    "run-length": t("m6d289c7f15ba"),
    "check-unclear": t("m1e9a7c415a9b"),
    "missing-details": t("mc5d0c54f62fb"),
    "cannot-change": t("m2ec4728adfa8"),
    "not-possible-here": t("m6d0d661d58bd"),
    general: t("m66dc977ef3cc"),
  };
  return (message: PauseMessage) => messages[message];
}

/**
 * What to do about a pause, under its cause (#251): whose side it is on, what is saved and
 * charged, and what Continue does. The other messages say this in their own text.
 */
export function usePauseHelp() {
  const t = useTranslations("ui");
  const help: Partial<Record<PauseMessage, string>> = {
    "service-busy": t("meb53332ac306"),
    "provider-error": t("mf840f71f3f8f"),
    "step-refused": t("meeed9ff22163"),
    "no-progress": t("meeed9ff22163"),
    "keeps-stopping": t("m651a481d7002"),
    "ai-unavailable": t("m0cc1d6b252f3"),
    "run-length": t("me03c4e27fe73"),
    "check-unclear": t("medd5aa7355b9"),
    "missing-details": t("m78264bdbf88c"),
    "cannot-change": t("mb9c6caa4dcdb"),
    "not-possible-here": t("md96c27ad64da"),
    general: t("me03c4e27fe73"),
  };
  return (message: PauseMessage) => help[message] ?? null;
}

/** Messages whose one next action is Continue; the others say to contact us. */
export const continuable: readonly PauseMessage[] = [
  "step-too-long",
  "retries-on-hold",
  "provider-error",
  "charge-failed",
  "step-refused",
  "no-progress",
  "picture-not-kept",
  "keeps-stopping",
  "account-stopped",
  "change-starting",
  "run-cancelled",
  "ai-unavailable",
  "service-busy",
  "run-length",
  "check-unclear",
  "missing-details",
  "cannot-change",
  "not-possible-here",
  "general",
];

/** True after `LONG_WAIT_MS` without a change to `visible` while `active` (D19). */
export function useLongWait(visible: string, active: boolean) {
  const [long, setLong] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setLong(visible), LONG_WAIT_MS);
    // A wait that ends, or a new line, starts its 20 s again: a Continue that
    // keeps the Run and the line does not show the long-wait line at once.
    return () => {
      clearTimeout(timer);
      setLong(null);
    };
  }, [visible, active]);
  return active && long === visible;
}
