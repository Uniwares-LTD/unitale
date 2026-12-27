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
    ...(stepEvents.includes(event) ? safeStep(fields.step) : {}),
    ...(event === "ai-stream-attempt" ? safeStream(fields.stream) : {}),
    severity:
      safe.status !== undefined && safe.status >= 500
        ? ("error" as const)
        : (safe.status !== undefined && safe.status >= 400) ||
            warningEvents.includes(event)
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
  // Stopped steps of the day (#64, checkpoint 7); absent in older records.
  stops: z
    .strictObject({
      stopped: z
        .array(
          z.strictObject({
            service: z.string().max(64),
            reason: z.string().max(64),
            count: z.number().int().nonnegative(),
          }),
        )
        .max(50),
      retried: z.number().int().nonnegative(),
      abandoned: z
        .array(
          z.strictObject({
            outcome: z.string().max(64),
            count: z.number().int().nonnegative(),
            tokens: z.number().int().nonnegative(),
          }),
        )
        .max(10),
      stoppedTwice: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100),
    })
    .optional(),
});
export type DailyResponsiveness = z.infer<typeof dailySchema>;
function safeDaily(value: unknown): { daily?: DailyResponsiveness } {
  const parsed = dailySchema.safeParse(value);
  return parsed.success ? { daily: parsed.data } : {};
}

// Booklet step records (#64, checkpoint 7): identifiers, names, counts and
// durations only, never content.
const stepEvents: readonly DiagnosticEvent[] = [
  "booklet-step-stopped",
  "booklet-step-retried",
  "booklet-abandoned-call",
  "booklet-late-result-refused",
  "booklet-stopped-steps-high",
  "booklet-stop-breaker",
  "booklet-step-untimed",
  // Unfinished picture originals removed by the storage sweep: a count only (#64, K4).
  "booklet-storage-swept",
  // Deleted books erased after their 30 days: a count only (#325).
  "booklet-books-erased",
  // The server continued a Run that ended at its step budget, or declined to, by reason (#64, K8).
  "booklet-auto-continued",
  "booklet-auto-continue-refused",
];
const warningEvents: readonly DiagnosticEvent[] = [
  "booklet-stopped-steps-high",
  "booklet-stop-breaker",
];
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const counts = z
  .record(name, z.number().int().nonnegative())
  .refine((value) => Object.keys(value).length <= 50);
const stepSchema = z.strictObject({
  reason: z.enum(["step-limit", "creator-cancel", "dify-limit"]).optional(),
  runId: identifier.optional(),
  productionId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  callId: identifier.optional(),
  newCallId: identifier.optional(),
  service: name.optional(),
  operation: name.optional(),
  nodeExecutionId: identifier.optional(),
  nodeStartedAt: z.iso.datetime().optional(),
  secondsRun: z.number().int().nonnegative().optional(),
  limitSeconds: z.number().int().nonnegative().optional(),
  secondsSinceStop: z.number().int().nonnegative().optional(),
  firstEndKnown: z.boolean().optional(),
  childRunId: z.uuid().optional(),
  outcome: z
    .enum(["succeeded", "failed", "stopped", "running", "not-found"])
    .optional(),
  durationMs: z.number().int().nonnegative().optional(),
  tokens: z.number().int().nonnegative().optional(),
  endedAfterRetry: z.boolean().optional(),
  source: z.enum(["stream", "trace", "readback"]).optional(),
  count: z.number().int().nonnegative().optional(),
  byService: counts.optional(),
  byReason: counts.optional(),
  open: z.boolean().optional(),
  matches: z.number().int().nonnegative().optional(),
});
export type BookletStepRecord = z.infer<typeof stepSchema>;
function safeStep(value: unknown): { step?: BookletStepRecord } {
  const parsed = stepSchema.safeParse(value);
  return parsed.success ? { step: parsed.data } : {};
}

// One worker stream attempt (#64, checkpoint 9 item 1): identifiers, counts and
// durations only, so a slow end can be told apart as backlog or transport.
const streamMs = z.number().int().nonnegative().max(86_400_000);
const streamSchema = z.strictObject({
  jobId: z.string().regex(/^[a-f0-9]{64}$/),
  runId: z.uuid().optional(),
  attempt: z.number().int().nonnegative(),
  reconnect: z.boolean(),
  /** A detail read during the stream showed the run still running (older records lack it). */
  sawRunning: z.boolean().optional(),
  end: z.enum([
    "finished",
    "paused",
    "run-ended",
    "silent",
    "closed",
    "aborted",
    "error",
    "identity-timeout",
  ]),
  durationMs: streamMs,
  events: z.number().int().nonnegative(),
  firstEventMs: streamMs.nullable(),
  maxNodeLagMs: streamMs.nullable(),
  lastNodeLagMs: streamMs.nullable(),
  /** Events already recorded by an earlier attempt, skipped without a write. */
  skipped: z.number().int().nonnegative(),
  /** Time spent recording this attempt's events. */
  observeMs: streamMs,
});
export type StreamAttemptRecord = z.infer<typeof streamSchema>;
function safeStream(value: unknown): { stream?: StreamAttemptRecord } {
  const parsed = streamSchema.safeParse(value);
  return parsed.success ? { stream: parsed.data } : {};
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
    ...(["succeeded", "rejected", "failed", "timeout", "late"].includes(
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
  // Firebase lookups inside "authorize"; absent when the 5-minute cache answered (#64).
  "accountCheck",
  "scope",
  // The reads inside "scope"; the rest of "scope" is the transaction's setup (#64).
  "scopeRead",
  "resultWait",
  // Storing a drawn picture's original before the transaction: download, checks and the
  // object store put (#64, real journey 4: this exchange neared the 10 s limit unmeasured).
  "retain",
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
  // Exchange step timers (#64 R2), in ms: "transaction" spans all attempts and the commit;
  // "begin", "dispatch", "save", "assess", "accept", "ask" and "effects" are the repository
  // actions inside it, "refresh" the production rereads, "fill" the stored values an
  // action's arguments are completed from (one-package P1a) and "close" the closing write.
  // "finish" is the reply's context after the commit. Counts: "transactions", "chainSteps".
  "transaction",
  "begin",
  "dispatch",
  "save",
  "assess",
  "accept",
  "ask",
  "effects",
  "refresh",
  "fill",
  "close",
  "finish",
  "transactions",
  "chainSteps",
  // The call's database work: commands sent, their summed time (ms) and reply size (KiB).
  "dbCommands",
  "dbMs",
  "dbKiB",
] as const;
export type McpPhaseName = (typeof mcpPhaseNames)[number];
export type McpPhases = Partial<Record<McpPhaseName, number>>;
