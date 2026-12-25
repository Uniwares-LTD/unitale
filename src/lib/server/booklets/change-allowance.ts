import "server-only";
import type { ProductionV2 } from "./documents-v2";

/**
 * What each redone item adds to a book's call limits when the creator confirms a change
 * (#309, owner decision 2026-12-25). The one place these numbers live. An estimate from
 * today's corrections: one more try for a picture; four tries at a text, each reviewed.
 */
export const changeAllowancePerItem = { textCalls: 8, imageCalls: 2 } as const;

type ChangeAllowance = NonNullable<ProductionV2["changeAllowances"]>[number];

/** One confirmed change's allowance, for the items the app counted (`redoneItems`). */
export const changeAllowance = (
  chargeId: string,
  items: number,
): ChangeAllowance => ({
  chargeId,
  items,
  textCalls: items * changeAllowancePerItem.textCalls,
  imageCalls: items * changeAllowancePerItem.imageCalls,
});

/**
 * The text and image calls a book may make: its package's own limits, frozen at the start,
 * plus what each confirmed change brought. Calls are counted over the book's whole life, so
 * a change's part stays after it ends. A book changed before this has only its own limits.
 */
export function callLimits(production: {
  creativeConfigSnapshot: {
    execution: { maxTextCalls: number; maxImageCalls: number };
  };
  changeAllowances?: readonly Pick<
    ChangeAllowance,
    "textCalls" | "imageCalls"
  >[];
}) {
  const { maxTextCalls, maxImageCalls } =
    production.creativeConfigSnapshot.execution;
  const changes = production.changeAllowances ?? [];
  return {
    maxTextCalls: changes.reduce((sum, c) => sum + c.textCalls, maxTextCalls),
    maxImageCalls: changes.reduce(
      (sum, c) => sum + c.imageCalls,
      maxImageCalls,
    ),
  };
}

/** The frozen creative settings with today's call limits, as the Manager reads them. */
export function currentCreativeConfig<
  T extends Parameters<typeof callLimits>[0],
>(production: T): T["creativeConfigSnapshot"] {
  const config = production.creativeConfigSnapshot;
  return {
    ...config,
    execution: { ...config.execution, ...callLimits(production) },
  };
}
