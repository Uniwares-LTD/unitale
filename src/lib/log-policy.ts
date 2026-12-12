import { z } from "zod";
import { safeRecord, type DiagnosticEvent } from "./diagnostics";

export function runtimeRecord(event: DiagnosticEvent, input: unknown = {}) {
  const fields =
    input !== null && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const safe = safeRecord(event, {
    status: typeof fields.status === "number" ? fields.status : undefined,
    durationMs:
      typeof fields.durationMs === "number" ? fields.durationMs : undefined,
    requestId:
      typeof fields.requestId === "string" ? fields.requestId : undefined,
  });
  return {
    ...safe,
    ...(event === "mcp-request" || event === "mcp-tool"
      ? safeMcpFields(fields)
      : {}),
    ...(event === "responsiveness-daily" ? safeDaily(fields.daily) : {}),
    severity:
      safe.status !== undefined && safe.status >= 500
        ? ("error" as const)
        : safe.status !== undefined && safe.status >= 400
          ? ("warn" as const)
          : ("info" as const),
  };
}
// React reports a client disconnect as a plain Error with this exact message. A
// failed write uses a different message and stays a server error. The error is only
// compared, never recorded; an unknown or reworded error also stays a server error.
export function requestErrorOutcome(
  error: unknown,
  routeType: string,
): { event: DiagnosticEvent; status: number } {
  return routeType === "render" &&
    error instanceof Error &&
    error.message === "The destination stream closed early."
    ? { event: "request-cancelled", status: 499 }
    : { event: "server-error", status: 500 };
}
export type RuntimeRecord = ReturnType<typeof runtimeRecord>;

const ms = z.number().int().nonnegative().max(86_400_000).nullable();
// The daily responsiveness summary (#64): counts, durations and round IDs only.
const dailySchema = z.strictObject({
  day: z.iso.date(),
  rows: z
    .array(
      z.strictObject({
        row: z.number().int().min(1).max(9),
        startsRun: z.boolean(),
        cold: z.boolean(),
        stopped: z.boolean(),
        rounds: z.number().int().nonnegative(),
        typicalMs: ms,
        worstMs: ms,
        overTypical: z.number().int().nonnegative().nullable(),
        overWorstCount: z.number().int().nonnegative().nullable(),
        // The caller lists at most 100; the count is complete.
        overWorst: z.array(z.uuid()).max(100).nullable(),
      }),
    )
    .max(40),
  failed: z.number().int().nonnegative(),
  capped: z.boolean(),
});
export type DailyResponsiveness = z.infer<typeof dailySchema>;
function safeDaily(value: unknown): { daily?: DailyResponsiveness } {
  const parsed = dailySchema.safeParse(value);
  return parsed.success ? { daily: parsed.data } : {};
}

function safeMcpFields(fields: Record<string, unknown>) {
  const identifier = (value: unknown) =>
    typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
      ? value
      : undefined;
  return {
    ...(identifier(fields.clientId)
      ? { clientId: identifier(fields.clientId) }
      : {}),
    ...(identifier(fields.toolName)
      ? { toolName: identifier(fields.toolName) }
      : {}),
    ...(["succeeded", "rejected", "failed", "timeout"].includes(
      String(fields.outcome),
    )
      ? { outcome: String(fields.outcome) }
      : {}),
    ...mcpPhases(fields.phases),
    // The Run, booklet production and Manager turn a tool call served (#64).
    ...(typeof fields.runId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      fields.runId,
    )
      ? { runId: fields.runId.toLowerCase() }
      : {}),
    ...(typeof fields.productionId === "string" &&
    /^[a-f0-9]{64}$/.test(fields.productionId)
      ? { productionId: fields.productionId }
      : {}),
    ...(Number.isSafeInteger(fields.turn) &&
    (fields.turn as number) >= 0 &&
    (fields.turn as number) <= 100_000
      ? { turn: fields.turn as number }
      : {}),
  };
}

/** Milliseconds per known phase of one MCP tool call; anything else is dropped. */
function mcpPhases(value: unknown): { phases?: McpPhases } {
  if (value === null || typeof value !== "object") return {};
  const phases: McpPhases = {};
  for (const name of mcpPhaseNames) {
    const ms = (value as Record<string, unknown>)[name];
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0)
      phases[name] = Math.round(ms * 10) / 10;
  }
  return Object.keys(phases).length ? { phases } : {};
}
// "suite" … "bounds" are booklet context sections, recorded as each one ends (#64).
// "resultWait" is a brief context waiting for a specialist's result.
// "suiteRead" (the policy read) is part of "suite"; "boundsEvents" (the stage-event
// read) is part of "bounds".
const mcpPhaseNames = [
  "authorize",
  "scope",
  "resultWait",
  "suiteRead",
  "suite",
  "facts",
  "preflight",
  "corrections",
  "review",
  "usage",
  "costs",
  "boundsEvents",
  "bounds",
  "run",
] as const;
export type McpPhaseName = (typeof mcpPhaseNames)[number];
export type McpPhases = Partial<Record<McpPhaseName, number>>;
