import "server-only";
import type { ClientSession, Db } from "mongodb";
import type { ConsumptionTerms } from "../../contracts/commerce";
import {
  bookletLockStages,
  type BookletChangeEffect,
  type BookletLockStage,
  type BookletView,
} from "../../../project/booklets/application-contract";
import { bookletStageLocked } from "./lifecycle";
import type { ProductionV2, RevisionV2 } from "./documents-v2";

type Production = Pick<
  ProductionV2,
  | "orderId"
  | "subjects"
  | "lifecycleState"
  | "expiresAt"
  | "stageLocks"
  | "currentManifestRevisionId"
>;
export type ChangeCategory = BookletView["gates"][number]["category"];
export type ChangeScope = {
  category: ChangeCategory;
  subjects: { id: string; label: string }[];
};
/** A proposal's scope as the page shows it: what no included change is left for and none can
 * be bought (#251). */
export type OfferedScope = {
  category: ChangeCategory;
  subjects: { id: string; label: string; soldOut: boolean }[];
  soldOut: boolean;
};
type Gate = BookletView["gates"][number] & {
  /** Subjects with no included change left, when none can be bought; null is the whole
   * category (#251). */
  soldOut: (string | null)[];
};
/** Why the app cannot price a proposed change (G21); the Manager passes it on. */
export type ChangeProblem =
  "change-finished" | "change-locked" | "change-not-offered" | "change-target";

/**
 * R06 gates: open/locked per category and what the order's frozen package still
 * includes. Display and proposal checks only; every quote and start rechecks the same
 * locks and allowances.
 */
export async function bookletRevisionGates(
  db: Db,
  ownerId: string,
  p: Production,
  session?: ClientSession,
): Promise<Gate[]> {
  const order = await db
    .collection<{
      _id: string;
      value: { terms: ConsumptionTerms };
      locks: string[];
    }>("consumptionOrders")
    .findOne({ _id: p.orderId, "value.ownerId": ownerId }, { session });
  if (!order) return [];
  const used = await db
    .collection<{ category: string; subjectId: string | null }>(
      "consumptionAllocations",
    )
    .find(
      { orderId: order._id, "funding.kind": "included", revoked: false },
      { projection: { category: 1, subjectId: 1 }, session },
    )
    .toArray();
  const kinds: Record<string, readonly string[]> = {
    style: ["style-sample"],
    reference: ["character", "location"],
    page: ["page"],
  };
  const closed =
    p.lifecycleState === "closed" ||
    (p.expiresAt !== null && p.expiresAt <= new Date());
  const gates: Gate[] = [];
  for (const allowance of order.value.terms.allowances) {
    const category = allowance.category;
    if (!["story", "style", "reference", "page"].includes(category)) continue;
    const stage = (
      category === "reference" ? "references" : category
    ) as Parameters<typeof bookletStageLocked>[1];
    // Per-subject allowances before any subject exists: one item's worth.
    const found = p.subjects.filter((s) => kinds[category]?.includes(s.kind));
    const subjects =
      allowance.unit === "subject" && found.length ? found : [null];
    const included = subjects.reduce((sum, subject) => {
      const count = used.filter(
        (u) =>
          u.category === category &&
          (subject === null || u.subjectId === subject.id),
      ).length;
      return sum + Math.max(0, allowance.included - count);
    }, 0);
    gates.push({
      category: category as ChangeCategory,
      locked:
        closed ||
        order.locks.includes(category) ||
        bookletStageLocked(p, stage),
      included,
      extraCredits: allowance.extraCredits,
      soldOut:
        allowance.extraCredits === null
          ? subjects
              .filter(
                (subject) =>
                  used.filter(
                    (u) =>
                      u.category === category &&
                      (allowance.unit === "request" ||
                        u.subjectId === subject?.id),
                  ).length >= allowance.included,
              )
              .map((subject) => subject?.id ?? null)
          : [],
    });
  }
  return gates;
}

/** The stages this book can no longer change (R06), in the order they lock. */
export const lockedStages = (
  p: Pick<Production, "stageLocks" | "lifecycleState">,
): BookletLockStage[] =>
  bookletLockStages.filter((stage) => bookletStageLocked(p, stage));

type Subject = Production["subjects"][number];
type Artifact = Subject["artifacts"][number];
/** The category a change of this work has (R06); null for the book's layout and manifest. */
function categoryOf(subject: Subject, artifact: Artifact) {
  if (subject.kind === "style-sample" || artifact.kind === "style")
    return "style";
  if (subject.kind === "page") return "page";
  if (subject.kind !== "book") return "reference";
  return ["concept", "outline", "manuscript", "roster"].includes(artifact.kind)
    ? "story"
    : null;
}

/**
 * The saved work a change redoes: its own, then everything in this book that was made from
 * it. Locked stages are left out. Work an earlier version made cites that version, so it
 * counts only when the change names it.
 */
async function redoneWork(
  db: Db,
  ownerId: string,
  p: Production & Pick<ProductionV2, "_id">,
  scope: { category: ChangeCategory; subjects: readonly string[] },
  session?: ClientSession,
) {
  const locked = lockedStages(p);
  const saved = p.subjects.flatMap((subject) =>
    subject.artifacts
      .filter((artifact) => artifact.currentRevisionId)
      .map((artifact) => ({
        subject,
        artifact,
        category: categoryOf(subject, artifact),
      })),
  );
  const open = saved.filter(
    ({ category }) =>
      !locked.some(
        (stage) =>
          stage === (category === "reference" ? "references" : category),
      ),
  );
  const redone = new Set(
    open
      .filter(
        ({ subject, category }) =>
          category === scope.category &&
          (category === "story" ||
            category === "style" ||
            scope.subjects.includes(subject.id)),
      )
      .map(({ artifact }) => artifact.id),
  );
  const rows = await db
    .collection<RevisionV2>("bookletRevisions")
    .find(
      {
        ownerId,
        productionId: p._id,
        _id: { $in: open.map((o) => String(o.artifact.currentRevisionId)) },
      },
      { projection: { "sources.artifactId": 1 }, session },
    )
    .toArray();
  const sources = new Map(
    rows.map((row) => [row._id, row.sources.map((s) => s.artifactId)]),
  );
  // A finished book's change covers only the pages it names.
  for (
    let size = -1;
    p.currentManifestRevisionId === null && size !== redone.size;
  ) {
    size = redone.size;
    for (const { artifact } of open)
      if (
        sources
          .get(String(artifact.currentRevisionId))
          ?.some((id) => redone.has(id))
      )
        redone.add(artifact.id);
  }
  return { locked, saved, redone };
}

/**
 * How many items a change redoes, for its call allowance (change-allowance.ts): the same
 * work its price card names. The story, the style, each style sample, each character or
 * place and each page count once, whatever is saved for them. Counted by the app from its
 * saved work, never taken from the Manager or the page. 0 when nothing is saved to redo.
 */
export async function redoneItems(
  ...args: Parameters<typeof redoneWork>
): Promise<number> {
  const { saved, redone } = await redoneWork(...args);
  return new Set(
    saved
      .filter((s) => s.category !== null && redone.has(s.artifact.id))
      .map(({ subject, category }) =>
        subject.kind === "book" ? `book:${category}` : `item:${subject.id}`,
      ),
  ).size;
}

/**
 * #309, point 4: what confirming this change redoes, what stays and what locks next. It is
 * the expected work, not a limit on the Manager. Display only; null on a finished book.
 */
export async function changeEffect(
  db: Db,
  ownerId: string,
  p: Production & Pick<ProductionV2, "_id">,
  scope: { category: ChangeCategory; subjects: readonly string[] },
): Promise<BookletChangeEffect | null> {
  if (p.currentManifestRevisionId !== null) return null;
  const { locked, saved, redone } = await redoneWork(db, ownerId, p, scope);
  const of = (category: ChangeCategory) =>
    saved.filter((s) => s.category === category);
  const isRedone = (s: (typeof saved)[number]) => redone.has(s.artifact.id);
  const isPicture = ({ artifact }: (typeof saved)[number]) =>
    artifact.kind === "reference" || artifact.kind === "page-image";
  const subjects = (rows: typeof saved) =>
    new Set(rows.map((s) => s.subject.id)).size;
  // Finished work only: work still being checked may yet be corrected.
  const kept = (category: ChangeCategory) => {
    const touched = new Set(
      of(category)
        .filter((s) => isRedone(s) || !s.artifact.acceptedRevisionId)
        .map((s) => s.subject.id),
    );
    return subjects(of(category).filter((s) => !touched.has(s.subject.id)));
  };
  const redrawn = (category: ChangeCategory) =>
    subjects(of(category).filter((s) => isRedone(s) && isPicture(s)));
  const redoneSubjects = (category: ChangeCategory) =>
    subjects(of(category).filter(isRedone));
  const style = of("style").filter((s) => s.artifact.kind === "style");
  return {
    redo: {
      story: of("story").some(isRedone),
      style: style.some(isRedone),
      references: redoneSubjects("reference"),
      pages: redoneSubjects("page"),
    },
    redraw: {
      samples: redrawn("style"),
      references: redrawn("reference"),
      pages: redrawn("page"),
    },
    keep: {
      story: kept("story") > 0,
      style:
        style.length > 0 &&
        style.every((s) => !isRedone(s) && s.artifact.acceptedRevisionId),
      references: kept("reference"),
      pages: kept("page"),
    },
    locksNext:
      bookletLockStages.find((stage) => !locked.includes(stage)) ?? null,
  };
}

/**
 * G21: what a proposed change revises, from the artifact IDs it names. The category rules
 * are R06's: the book's story or style, a style sample, a page, or a character or place.
 * All targets in one category, or a target problem; the Manager never writes these.
 */
export function proposalCategory(
  p: Pick<Production, "subjects">,
  targets: readonly string[],
): ChangeScope | "change-target" {
  const found = targets.map((target) => {
    for (const subject of p.subjects) {
      const artifact = subject.artifacts.find((a) => a.id === target);
      if (!artifact) continue;
      const category: ChangeCategory =
        subject.kind === "book"
          ? artifact.kind === "style"
            ? "style"
            : "story"
          : subject.kind === "style-sample"
            ? "style"
            : subject.kind === "page"
              ? "page"
              : "reference";
      return { category, id: subject.id, label: subject.label };
    }
    return null;
  });
  if (!found.length || found.some((f) => f === null)) return "change-target";
  const category = found[0]!.category;
  if (found.some((f) => f!.category !== category)) return "change-target";
  const subjects =
    category === "story"
      ? []
      : category === "style"
        ? p.subjects
            .filter((s) => s.kind === "style-sample")
            .map((s) => ({ id: s.id, label: s.label }))
        : [
            ...new Map(
              found.map((f) => [f!.id, { id: f!.id, label: f!.label }]),
            ).values(),
          ];
  if (category !== "story" && !subjects.length) return "change-target";
  return { category, subjects };
}

/**
 * G21: the scope of a proposed change and whether the app can price it now: targets of
 * one category, the book not yet assembled and the category's gate open. `soldOut` says
 * nothing in it is included or for sale any more: such a change is refused when proposed,
 * and said at once when it ran out later. The quote itself stays `quoteRevision`'s.
 */
export async function proposalScope(
  db: Db,
  ownerId: string,
  p: Production,
  targets: readonly string[],
  session?: ClientSession,
): Promise<OfferedScope | ChangeProblem> {
  // After the book is assembled a page changes through the page edit.
  if (p.currentManifestRevisionId !== null) return "change-finished";
  const scope = proposalCategory(p, targets);
  if (scope === "change-target") return scope;
  const gate = (await bookletRevisionGates(db, ownerId, p, session)).find(
    (g) => g.category === scope.category,
  );
  if (!gate) return "change-not-offered";
  if (gate.locked) return "change-locked";
  // One left-out character or place still leaves the others; the rest go together.
  const out = new Set(gate.soldOut);
  const subjects = scope.subjects.map((s) => ({
    ...s,
    soldOut: out.has(s.id),
  }));
  return {
    category: scope.category,
    subjects,
    soldOut:
      out.has(null) ||
      (subjects.length > 0 &&
        (scope.category === "reference"
          ? subjects.every((s) => s.soldOut)
          : subjects.some((s) => s.soldOut))),
  };
}

/** The refusal the Manager reads for each problem: what to do first, in 100 characters. */
export const changeProblemReasons: Record<ChangeProblem, string> = {
  "change-finished":
    "The book is finished: tell the creator to edit its pages there instead (change-finished).",
  "change-locked":
    "Tell the creator this is locked in this book; a new version can change it (change-locked).",
  "change-not-offered":
    "Tell the creator their package can't change this work here (change-not-offered).",
  "change-target":
    "Ask which shown, saved work the creator means; one kind per change (change-target).",
};
