import { z } from "zod";

/**
 * One booklet round as the book page timed it (#64): from the creator's action to
 * the result becoming visible, measured on the page's monotonic clock. Holds no
 * content: an ID the page made, the row, the action, the outcome and a duration.
 */
export const bookletRoundReportSchema = z.strictObject({
  roundId: z.uuid(),
  // Row 2 of the interaction targets: a conversation round.
  row: z.literal(2),
  action: z.enum(["reply", "continue"]),
  // What ended the round: a new turn, the finished book, or a stop.
  outcome: z.enum(["turn", "finish", "stopped"]),
  durationMs: z.number().int().min(0).max(3_600_000),
  // From the result becoming visible to the report being sent; the server subtracts
  // it from the report's arrival to place the round on its own clock.
  reportDelayMs: z.number().int().min(0).max(60_000),
});
export type BookletRoundReport = z.infer<typeof bookletRoundReportSchema>;

/**
 * Accepted targets in milliseconds (response-times.md); `run` rounds start a Run.
 * Answering inside an active Run has no worst time: Dify's resume of the paused Run
 * sets it (owner, 2026-12-13).
 */
export const roundTargets: Record<
  string,
  { typicalMs: number; worstMs: number | null }
> = {
  "2": { typicalMs: 5400, worstMs: null },
  "2-run": { typicalMs: 4100, worstMs: 5000 },
};
export const roundTarget = (row: number, startsRun: boolean) =>
  roundTargets[`${row}${startsRun ? "-run" : ""}`] ?? null;
