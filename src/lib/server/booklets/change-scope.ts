import "server-only";
import type { ClientSession, Db } from "mongodb";
import type { ConsumptionTerms } from "../../contracts/commerce";
import type { BookletView } from "../../../project/booklets/application-contract";
import { bookletStageLocked } from "./lifecycle";
import type { ProductionV2 } from "./documents-v2";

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
): Promise<BookletView["gates"]> {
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
  const gates: BookletView["gates"] = [];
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
    });
  }
  return gates;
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
 * one category, the book not yet assembled, the category's gate open, and an allowance or
 * a price in the order's terms. The quote itself stays `quoteRevision`'s.
 */
export async function proposalScope(
  db: Db,
  ownerId: string,
  p: Production,
  targets: readonly string[],
  session?: ClientSession,
): Promise<ChangeScope | ChangeProblem> {
  // After the book is assembled a page changes through the page edit.
  if (p.currentManifestRevisionId !== null) return "change-finished";
  const scope = proposalCategory(p, targets);
  if (scope === "change-target") return scope;
  const gate = (await bookletRevisionGates(db, ownerId, p, session)).find(
    (g) => g.category === scope.category,
  );
  if (!gate || (gate.included <= 0 && gate.extraCredits === null))
    return "change-not-offered";
  if (gate.locked) return "change-locked";
  return scope;
}

/** The refusal the Manager reads for each problem: what to do first, in 100 characters. */
export const changeProblemReasons: Record<ChangeProblem, string> = {
  "change-finished":
    "The book is finished: tell the creator to edit its pages there instead (change-finished).",
  "change-locked":
    "Tell the creator this work is locked and can't change now (change-locked).",
  "change-not-offered":
    "Tell the creator their package can't change this work here (change-not-offered).",
  "change-target":
    "Ask which shown, saved work the creator means; one kind per change (change-target).",
};
