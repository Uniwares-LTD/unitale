"use client";

import { useFormatter, useTranslations } from "next-intl";
import type {
  BookletChangeEffect,
  BookletLockStage,
} from "../application-contract";
import type { BookletTurn } from "../turn-contract";

const isolate = (text: string) => "\u2068" + text + "\u2069";

/** #309, point 4: what a change redoes, what stays and what locks next, beside its price. */
export function ChangeEffect({ effect }: { effect: BookletChangeEffect }) {
  const t = useTranslations("ui");
  const format = useFormatter();
  const { redo, redraw, keep, locksNext } = effect;
  const work = (part: BookletChangeEffect["keep"]) => [
    ...(part.story ? [t("me9e509dcd358")] : []),
    ...(part.style ? [t("m7e744141b40e")] : []),
    ...(part.references
      ? [t("mdaa10a9b9448", { count: part.references })]
      : []),
    ...(part.pages ? [t("m09e1ce4ae931", { count: part.pages })] : []),
  ];
  // Work whose picture is drawn again is named once, with the pictures.
  const redone = work({
    ...redo,
    references: redo.references - redraw.references,
    pages: redo.pages - redraw.pages,
  });
  const redrawn = [
    ...(redraw.samples ? [t("ma256dd920a84", { count: redraw.samples })] : []),
    ...work({
      story: false,
      style: false,
      references: redraw.references,
      pages: redraw.pages,
    }),
  ];
  const kept = work(keep);
  const list = (items: string[]) => format.list(items, { type: "unit" });
  const next: Record<BookletLockStage, string> = {
    story: t("m75a2b74adeef"),
    style: t("m861157eb3ac2"),
    references: t("mf0d845e06437"),
  };
  return (
    <div className="space-y-1 text-supporting text-muted-foreground">
      {redone.length > 0 && (
        <p>{t("m6ec560435721", { items: list(redone) })}</p>
      )}
      {redrawn.length > 0 && (
        <p>{t("m0b765c726c1e", { items: list(redrawn) })}</p>
      )}
      {kept.length > 0 && <p>{t("ma4f269f10d38", { items: list(kept) })}</p>}
      {locksNext && <p>{next[locksNext]}</p>}
    </div>
  );
}

/** #309, point 1: typed text cannot change a locked stage; it is an ordinary answer. */
export function LockedHint({
  id,
  locked,
}: {
  id: string;
  locked: readonly BookletLockStage[];
}) {
  const t = useTranslations("ui");
  const format = useFormatter();
  const names: Record<BookletLockStage, string> = {
    story: t("me9e509dcd358"),
    style: t("m7e744141b40e"),
    references: t("m7f635ab40e2d"),
  };
  if (!locked.length) return null;
  return (
    <p id={id} className="mb-2 text-supporting text-muted-foreground">
      {t("m646a8dc4f331", {
        items: format.list(
          locked.map((stage) => names[stage]),
          { type: "unit" },
        ),
      })}
    </p>
  );
}

type Part = BookletTurn["parts"][number];
/** The stage each of the Manager's checkpoint questions is about, by its fixed ID. */
const checkpointStages: Record<string, BookletLockStage> = {
  story: "story",
  style: "style",
  characters: "references",
};

/**
 * #309, point 5: what continuing at a checkpoint locks. It describes the question the
 * Manager asked; it never decides one (D22).
 */
export function CheckpointNote({
  part,
  locked,
}: {
  part: Part | null;
  locked: readonly BookletLockStage[];
}) {
  const t = useTranslations("ui");
  const options = part?.type === "question" ? part.options : [];
  const stage =
    part?.type === "styles"
      ? "style"
      : part?.type === "question" &&
          options.some((option) => option.id === "continue")
        ? checkpointStages[part.id ?? ""]
        : undefined;
  if (!stage) return null;
  const finish = options.find((option) => option.id === "finish");
  const lines: Record<BookletLockStage, string> = {
    story: t("m6e2f7a1f1fca"),
    style: t("m530f83523fcb"),
    references: t("m2ccde1fe2693"),
  };
  const open = !locked.includes(stage);
  if (!open && (!finish || locked.length === 3)) return null;
  return (
    <div className="space-y-1 text-supporting text-muted-foreground">
      {open && <p>{lines[stage]}</p>}
      {finish && locked.length < 3 && (
        <p>{t("m1bfb158061d1", { option: isolate(finish.label) })}</p>
      )}
    </div>
  );
}
