import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import type { DifyConfig } from "@/lib/config/dify";
import { readSse } from "./sse";
import { nodeObservation } from "./node-observation";
import { workflowFailure } from "./provider-errors";
import type {
  ProviderEvent,
  ProviderExecution,
  ProviderFailure,
  ProviderNodeObservation,
  ProviderOutcome,
  StreamAttempt,
  UsageObservation,
  WorkflowInput,
  WorkflowProvider,
} from "./types";

const id = z.string().uuid();
const count = z.number().int().nonnegative().safe();
const executionSchema = z.object({
  id,
  workflow_id: id,
  status: z.enum([
    "running",
    "paused",
    "succeeded",
    "partial-succeeded",
    "failed",
    "stopped",
  ]),
  outputs: z.record(z.string(), z.json()).nullable().optional(),
  error: z.unknown().optional(),
  total_tokens: count.nullable().optional(),
  elapsed_time: z.number().finite().nonnegative().nullable().optional(),
});
export function decimalAmount(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 80) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? "";
  const digits = match[1] + fraction;
  const point = match[1].length + Number(match[3] ?? 0);
  if (point < -18 || point > 36) return null;
  const expanded =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? digits + "0".repeat(point - digits.length)
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  const [whole, decimals = ""] = expanded.split(".");
  const normalizedWhole = whole.replace(/^0+(?=\d)/, "");
  const normalizedDecimals = decimals.replace(/0+$/, "");
  if (normalizedWhole.length > 18 || normalizedDecimals.length > 18)
    return null;
  return normalizedDecimals
    ? `${normalizedWhole}.${normalizedDecimals}`
    : normalizedWhole;
}

export function providerUser(uid: string): string {
  return `user-${createHash("sha256").update(uid).digest("hex")}`;
}

export function parseUsage(
  value: unknown,
  scope: UsageObservation["scope"],
  key: string,
): UsageObservation {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  const usage = parsed.success ? parsed.data : {};
  const amount = decimalAmount(usage.total_price);
  const currency = z
    .string()
    .regex(/^[A-Z]{3}$/)
    .safeParse(usage.currency);
  return {
    scope,
    id: key,
    inputTokens: count.safeParse(usage.prompt_tokens).data ?? null,
    outputTokens: count.safeParse(usage.completion_tokens).data ?? null,
    totalTokens: count.safeParse(usage.total_tokens).data ?? null,
    cost:
      amount !== null && currency.success
        ? { amount, currency: currency.data, source: "provider" }
        : null,
    elapsedMs: null,
  };
}

function execution(value: unknown): ProviderExecution {
  const data = executionSchema.parse(value);
  return {
    runId: data.id,
    workflowId: data.workflow_id,
    status: data.status,
    outputs: data.outputs ?? null,
    ...(["failed", "partial-succeeded"].includes(data.status)
      ? { failure: workflowFailure(data.error) }
      : {}),
    usage: {
      ...parseUsage(value, "execution", data.id),
      totalTokens: data.total_tokens ?? null,
      elapsedMs:
        data.elapsed_time == null ? null : Math.round(data.elapsed_time * 1000),
    },
  };
}

export function failure(error: unknown): ProviderFailure {
  return error instanceof Error &&
    ["TimeoutError", "AbortError"].includes(error.name)
    ? "timeout"
    : "transport";
}

export function httpFailure(
  response: Response,
  mutation: boolean,
): ProviderOutcome<never> {
  const status = response.status;
  const rejected = mutation && [400, 401, 403, 404, 422, 429].includes(status);
  const seconds = Number(response.headers.get("retry-after"));
  return {
    kind: rejected ? "rejected" : "unknown",
    failure:
      status === 401 || status === 403
        ? "authentication"
        : status === 429
          ? "rate-limit"
          : status >= 500
            ? "unavailable"
            : "invalid-request",
    ...(seconds > 0 && Number.isFinite(seconds)
      ? { retryAfterMs: Math.min(seconds * 1000, 300_000) }
      : {}),
  };
}

export async function readJson(
  response: Response,
  limit = 16 * 1024 * 1024,
): Promise<unknown> {
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await readProviderBytes(response, limit),
    ),
  ) as unknown;
}

export async function readProviderBytes(
  response: Response,
  limit: number,
): Promise<Buffer> {
  if (!response.body) throw new Error("Missing AI response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("AI response size limit.");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type LiveConfig = Extract<DifyConfig, { mode: "live" }>;
export type Binding = LiveConfig["bindings"][number];

export function createDifyRequest(
  config: LiveConfig,
  binding: Binding,
  fetcher: typeof fetch = fetch,
) {
  /** `deadlineMs` null: no total deadline; the caller bounds the call itself. */
  return (
    path: string,
    body: unknown | undefined,
    signal?: AbortSignal,
    deadlineMs: number | null = body === undefined ? 30_000 : 120_000,
  ) => {
    const deadline =
      deadlineMs === null ? undefined : AbortSignal.timeout(deadlineMs);
    const multipart = body instanceof FormData;
    return fetcher(`${config.baseUrl}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${binding.apiKey}`,
        ...(body === undefined || multipart
          ? {}
          : { "Content-Type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: multipart ? body : JSON.stringify(body) }),
      signal:
        signal && deadline
          ? AbortSignal.any([signal, deadline])
          : (signal ?? deadline),
      redirect: "error",
      cache: "no-store",
    });
  };
}

/**
 * How long a reconnected stream may stay silent (#64). After `workflow_finished` it
 * stops reading once no event came for `finishedIdleMs`, so resumed nodes that follow
 * the snapshot are still kept. Before it, a silence of `reconnectIdleMs` reads the run
 * detail and ends the stream when the run has ended. A fresh stream (a new run) is
 * read to its end as before. Tests shorten both.
 */
export const streamTiming = {
  reconnectIdleMs: 5000,
  finishedIdleMs: 2000,
  /**
   * While a stream follows a known run, its detail is read this often, whether or
   * not events arrive (#64, checkpoint 9 item 1): a stream that keeps delivering
   * late or replayed events no longer hides that the run has ended.
   */
  statusCheckMs: 5000,
  /** After the detail shows the run ended, events still arriving are read this long. */
  endedDrainMs: 10_000,
  /**
   * The only bound on a stream's length: how long it may wait for Dify's response,
   * and for a new run's identity. Once the run is known the stream has no deadline.
   */
  identityMs: 120_000,
  /** A silent stream ends after this many failed detail reads in a row. */
  failedStatusReads: 6,
};

/** The form tokens a `workflow_paused` event names. */
function pauseTokens(data: unknown) {
  const reasons = z
    .object({
      reasons: z
        .array(z.object({ form_token: z.string().max(256).nullish() }))
        .max(50),
    })
    .safeParse(data);
  return reasons.success
    ? reasons.data.reasons.flatMap((r) => (r.form_token ? [r.form_token] : []))
    : [];
}

// This adapter performs one HTTP attempt. The durable worker owns retry timing.
// Never serialize the config/binding or provider errors to a client or log.
export function createDifyWorkflow(
  config: LiveConfig,
  binding: Binding,
  fetcher: typeof fetch = fetch,
  reconnectRunId?: string,
  nodeObservations = false,
  answered?: (token: string) => Promise<boolean>,
): WorkflowProvider {
  if (binding.kind !== "workflow")
    throw new Error("A workflow binding is required.");
  const request = createDifyRequest(config, binding, fetcher);
  function checked(value: unknown, expectedId?: string) {
    const result = execution(value);
    if (Buffer.byteLength(JSON.stringify(result.outputs)) > 12 * 1024 * 1024)
      throw new Error("Result size limit.");
    if (
      (expectedId && result.runId !== expectedId) ||
      (binding.workflowId && result.workflowId !== binding.workflowId)
    )
      throw new Error("AI execution identity mismatch.");
    return result;
  }
  async function attempt(
    input: WorkflowInput,
    observe: (event: ProviderEvent) => Promise<void>,
    callerSignal: AbortSignal | undefined,
    stats: StreamAttempt,
  ): Promise<ProviderOutcome<ProviderExecution>> {
    // Ends the read early on an idle stop without aborting the caller's signal.
    const local = new AbortController();
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, local.signal])
      : local.signal;
    const began = performance.now();
    const end = <T>(reason: StreamAttempt["end"], value: T) => {
      stats.end = reason;
      return value;
    };
    // A stream has no total deadline (#64, checkpoint 9 item 1): it ends on the run's
    // end, a pause or a silence. Only waiting for the response, and for a new run's
    // identity, is bounded.
    let identityTimedOut = false;
    let identityTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => {
        identityTimedOut = true;
        local.abort();
      },
      streamTiming.identityMs,
    );
    const identityKnown = () => {
      clearTimeout(identityTimer);
      identityTimer = undefined;
    };
    let response: Response;
    try {
      response = await request(
        binding.workflowId
          ? `/workflows/${binding.workflowId}/run`
          : "/workflows/run",
        {
          inputs: input.inputs,
          user: input.user,
          response_mode: "streaming",
        },
        signal,
        null,
      );
    } catch (error) {
      identityKnown();
      return identityTimedOut
        ? end("identity-timeout", { kind: "unknown", failure: "timeout" })
        : { kind: "unknown", failure: failure(error) };
    }
    if (reconnectRunId) identityKnown();
    if (!response.ok) identityKnown();
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return httpFailure(response, true);
    }
    if (
      !response.body ||
      !response.headers.get("content-type")?.includes("text/event-stream")
    ) {
      identityKnown();
      await response.body?.cancel().catch(() => undefined);
      return { kind: "unknown", failure: "invalid-response" };
    }
    let runId: string | undefined = reconnectRunId;
    let taskId: string | undefined;
    let persistenceFailed = false;
    let finished: ProviderExecution | undefined;
    // A form this stream reported as new, and a repeated pause it skipped.
    let openForm = false;
    let skippedPause = false;
    async function emit(event: ProviderEvent) {
      try {
        await observe(event);
      } catch (error) {
        persistenceFailed = true;
        throw error;
      }
    }
    const isAnswered = async (token: string) =>
      !!reconnectRunId && !!answered && (await answered(token));
    async function detail() {
      const reply = await request(
        `/workflows/run/${runId}`,
        undefined,
        callerSignal,
      );
      if (!reply.ok) {
        await reply.body?.cancel().catch(() => undefined);
        return httpFailure(reply, false);
      }
      return {
        kind: "ok" as const,
        value: checked(await readJson(reply), runId),
      };
    }
    const events = readSse(response.body, {
      totalBytes: 32 * 1024 * 1024,
      frameBytes: 16 * 1024 * 1024,
    });
    let pending: Promise<IteratorResult<unknown>> | undefined;
    const idle = Symbol("idle");
    // The run's detail showed it ended while events were still arriving: read
    // them until `until` or a short silence, then end with that detail (#64).
    let ended:
      { state: Awaited<ReturnType<typeof detail>>; until: number } | undefined;
    let statusAt = performance.now();
    let failedReads = 0;
    async function status() {
      statusAt = performance.now();
      const state = await detail().catch(() => null);
      if (
        state?.kind === "ok" &&
        ["running", "paused"].includes(state.value.status)
      )
        stats.sawRunning = true;
      return state;
    }
    async function ran() {
      const state = await status();
      return state?.kind === "ok" &&
        !["running", "paused"].includes(state.value.status)
        ? state
        : null;
    }
    /** A reconnect's pause it skipped as answered, which Dify has not resumed yet. */
    function closing(state: Awaited<ReturnType<typeof detail>>) {
      return state.kind === "ok" &&
        state.value.status === "paused" &&
        skippedPause &&
        !openForm
        ? {
            kind: "ok" as const,
            value: { ...state.value, status: "running" as const },
          }
        : state;
    }
    async function next() {
      pending ??= events.next();
      const wait =
        finished || ended
          ? streamTiming.finishedIdleMs
          : reconnectRunId
            ? streamTiming.reconnectIdleMs
            : runId
              ? streamTiming.statusCheckMs
              : null;
      if (wait === null) {
        const result = await pending;
        pending = undefined;
        return result;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        pending,
        new Promise<typeof idle>((resolve) => {
          timer = setTimeout(() => resolve(idle), wait);
        }),
      ]).finally(() => clearTimeout(timer));
      if (result !== idle) pending = undefined;
      return result;
    }
    try {
      for (;;) {
        // A followed run is checked every statusCheckMs even while events keep
        // arriving, so late or replayed events cannot hold its end back (#64).
        if (
          !finished &&
          !ended &&
          runId &&
          performance.now() - statusAt >= streamTiming.statusCheckMs
        ) {
          const state = await ran();
          if (state)
            ended = {
              state,
              until: performance.now() + streamTiming.endedDrainMs,
            };
        }
        if (ended && performance.now() >= ended.until)
          return end("run-ended", ended.state);
        const step = await next();
        if (step === idle) {
          if (finished) return end("finished", { kind: "ok", value: finished });
          if (ended) return end("run-ended", ended.state);
          // A silent stream: end it if the run has ended or waits at a pause.
          const state = await status();
          // Without a deadline, a stream that stays silent while its run cannot be
          // read ends after a few failed reads; the worker follows it again.
          failedReads = state?.kind === "ok" ? 0 : failedReads + 1;
          if (failedReads >= streamTiming.failedStatusReads)
            return end("silent", { kind: "unknown", failure: "transport" });
          if (
            state?.kind === "ok" &&
            !["running", "paused"].includes(state.value.status)
          )
            return end("run-ended", state);
          if (state?.kind === "ok" && state.value.status === "paused")
            return end("paused", closing(state));
          continue;
        }
        if (step.done) break;
        failedReads = 0;
        stats.events++;
        stats.firstEventMs ??= Math.round(performance.now() - began);
        const raw = step.value;
        const envelope = z
          .object({
            event: z.string(),
            // Dify sends null identities on errors raised before a run exists.
            workflow_run_id: id.nullish(),
            task_id: id.nullish(),
            data: z.unknown().optional(),
          })
          .parse(raw);
        if (envelope.workflow_run_id) {
          if (runId && runId !== envelope.workflow_run_id)
            throw new Error("Run changed.");
          if (taskId && envelope.task_id && taskId !== envelope.task_id)
            throw new Error("Task changed.");
          if (!runId && envelope.task_id) {
            identityKnown();
            runId = envelope.workflow_run_id;
            taskId = envelope.task_id;
            await emit({ type: "identity", runId, taskId });
          }
        }
        if (
          nodeObservations &&
          !reconnectRunId &&
          envelope.event === "workflow_started"
        ) {
          // Persist the actual publication before opt-in node observers run.
          // Legacy events may omit it; never substitute the configured identity.
          const started = z
            .object({ id, workflow_id: id })
            .safeParse(envelope.data);
          if (started.success) {
            await emit({
              type: "execution",
              execution: checked(
                { ...started.data, status: "running", outputs: null },
                runId,
              ),
            });
          }
        }
        if (envelope.event === "error") {
          // Before any run identity, Dify's status is a refusal like an HTTP reply.
          // An error that names a run is never a refusal: that run must be reconciled.
          const refused = z
            .object({ status: z.number().int().min(400).max(599) })
            .safeParse(raw);
          return end(
            "error",
            !runId && !envelope.workflow_run_id && refused.success
              ? httpFailure(new Response(null, refused.data), true)
              : { kind: "unknown", failure: "unavailable" },
          );
        }
        if (
          nodeObservations &&
          ["node_finished", "node_retry"].includes(envelope.event)
        ) {
          if (!runId) throw new Error("Missing observation identity.");
          await emit({
            type: "node-observation",
            node: nodeObservation(runId, envelope.data),
          });
        }
        if (nodeObservations && envelope.event === "node_started" && runId) {
          // A specialist step's start, so the worker can time it (#64,
          // checkpoint 7). Only `child-*` nodes; an unreadable start is skipped.
          const started = z
            .object({ node_id: z.string().startsWith("child-") })
            .passthrough()
            .safeParse(envelope.data);
          let node: ProviderNodeObservation | null = null;
          if (started.success)
            try {
              node = nodeObservation(runId, {
                ...started.data,
                status: "running",
                outputs: null,
                error: null,
              });
            } catch {
              node = null;
            }
          if (node) await emit({ type: "node-observation", node });
        }
        if (["node_started", "node_finished"].includes(envelope.event)) {
          const node = z
            .object({
              id: z.string().max(128),
              node_id: z.string().max(128),
              title: z.string().max(200).default("Stage"),
              status: z.string().optional(),
              elapsed_time: z.number().nonnegative().optional(),
            })
            .safeParse(envelope.data);
          if (node.success)
            await emit({
              type: "stage",
              id: node.data.id,
              nodeId: node.data.node_id,
              title: node.data.title,
              status:
                envelope.event === "node_started"
                  ? "running"
                  : ["failed", "exception"].includes(node.data.status ?? "")
                    ? "failed"
                    : "succeeded",
              elapsedMs:
                node.data.elapsed_time === undefined
                  ? null
                  : Math.round(node.data.elapsed_time * 1000),
            });
        }
        if (envelope.event === "human_input_required") {
          const form = z
            .object({
              node_id: z.string().max(128),
              node_title: z.string().max(200).default("Decision"),
              form_token: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
            })
            .parse(envelope.data);
          // A reconnect's snapshot repeats a form already answered: not a question.
          if (await isAnswered(form.form_token)) continue;
          openForm = true;
          await emit({
            type: "decision",
            nodeId: form.node_id,
            title: form.node_title,
            token: form.form_token,
          });
        }
        if (envelope.event === "human_input_form_timeout") {
          const form = z.object({ node_id: z.string() }).parse(envelope.data);
          await emit({ type: "decision-expired", nodeId: form.node_id });
          continue;
        }
        if (envelope.event === "human_input_form_filled") {
          const form = z
            .object({
              node_id: z.string().max(128),
              action_id: z.string().max(20),
              submitted_data: z
                .record(z.string(), z.json())
                .nullable()
                .optional(),
            })
            .parse(envelope.data);
          await emit({
            type: "decision-filled",
            nodeId: form.node_id,
            action: form.action_id,
            inputs: form.submitted_data ?? {},
          });
        }
        if (envelope.event === "node_finished") {
          const node = z
            .object({
              id,
              node_type: z.string().nullish(),
              elapsed_time: z.unknown().optional(),
              finished_at: z.number().finite().nullish(),
              execution_metadata: z
                .record(z.string(), z.unknown())
                .nullable()
                .optional(),
              outputs: z
                .object({ usage: z.unknown().optional() })
                .nullable()
                .optional(),
            })
            .safeParse(envelope.data);
          if (node.success) {
            if (node.data.finished_at) {
              const lag = Math.max(
                0,
                Date.now() - node.data.finished_at * 1000,
              );
              stats.lastNodeLagMs = lag;
              stats.maxNodeLagMs = Math.max(stats.maxNodeLagMs ?? 0, lag);
            }
            // Container metadata repeats child usage, not another billable call.
            const container = ["loop", "iteration"].includes(
              node.data.node_type ?? "",
            );
            const reported = parseUsage(
              container
                ? undefined
                : (node.data.outputs?.usage ?? node.data.execution_metadata),
              "node",
              node.data.id,
            );
            const elapsed = z
              .number()
              .finite()
              .nonnegative()
              .safeParse(node.data.elapsed_time).data;
            reported.elapsedMs =
              elapsed === undefined ? null : Math.round(elapsed * 1000);
            await emit({ type: "usage", usage: reported });
          }
        }
        if (envelope.event === "workflow_finished") {
          if (!runId) throw new Error("Missing accepted execution identity.");
          const result = checked(envelope.data, runId);
          await emit({ type: "execution", execution: result });
          if (reconnectRunId) {
            finished = result;
            continue;
          }
          return end("finished", { kind: "ok", value: result });
        }
        if (envelope.event === "workflow_paused") {
          if (!runId) throw new Error("Missing execution identity.");
          if (reconnectRunId) {
            // A reconnect replays earlier pauses before the resumed nodes. A pause
            // is new when it names a form not yet answered, or, naming none, when
            // this stream reported a new form.
            const tokens = pauseTokens(envelope.data);
            const repeated = tokens.length
              ? (await Promise.all(tokens.map(isAnswered))).every(Boolean)
              : !openForm;
            if (repeated) {
              skippedPause = true;
              continue;
            }
          }
          return end("paused", await detail());
        }
      }
      if (finished) return end("finished", { kind: "ok", value: finished });
      if (ended) return end("run-ended", ended.state);
      // The run still shows the pause this stream skipped as answered: Dify has
      // not resumed it yet. It is running; the worker reconnects at once.
      if (reconnectRunId && runId)
        return end("closed", closing(await detail()));
      return end("closed", { kind: "unknown", failure: "transport" });
    } catch (error) {
      if (persistenceFailed) throw error;
      if (finished) return end("finished", { kind: "ok", value: finished });
      if (ended) return end("run-ended", ended.state);
      if (identityTimedOut)
        return end("identity-timeout", { kind: "unknown", failure: "timeout" });
      return end(callerSignal?.aborted ? "aborted" : "error", {
        kind: "unknown",
        failure: failure(error) === "timeout" ? "timeout" : "invalid-response",
      });
    } finally {
      identityKnown();
      // Stop the body: an idle stop leaves a read pending, which only an abort ends.
      if (pending) {
        pending.catch(() => undefined);
        local.abort();
      } else await events.return(undefined).catch(() => undefined);
    }
  }
  return {
    async stream(runId, user, observe, signal, options) {
      id.parse(runId);
      // `continue_on_pause` keeps the stream open past a pause the snapshot repeats
      // after its form was answered; a new pause still ends the stream below.
      const streamingFetch: typeof fetch = (_url, options) =>
        options?.method === "POST"
          ? fetcher(
              `${config.baseUrl}/workflow/${runId}/events?user=${encodeURIComponent(user)}&include_state_snapshot=true&continue_on_pause=true`,
              { ...options, method: "GET", body: undefined },
            )
          : fetcher(_url, options);
      return createDifyWorkflow(
        config,
        binding,
        streamingFetch,
        runId,
        nodeObservations,
        options?.answered,
      ).start({ user, inputs: {} }, observe, signal, options?.report);
    },
    async form(token, signal) {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(token))
        throw new Error("Invalid form token.");
      const response = await request(
        `/form/human_input/${token}`,
        undefined,
        signal,
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Form unavailable.");
      }
      return readJson(response);
    },
    async submit(token, user, action, inputs) {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(token))
        throw new Error("Invalid form token.");
      const response = await request(`/form/human_input/${token}`, {
        user,
        action,
        inputs,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Submission outcome requires reconciliation.");
      }
      await readJson(response);
    },
    async start(input, observe, callerSignal, report) {
      const stats: StreamAttempt = {
        reconnect: !!reconnectRunId,
        sawRunning: false,
        end: "error",
        durationMs: 0,
        events: 0,
        firstEventMs: null,
        maxNodeLagMs: null,
        lastNodeLagMs: null,
      };
      const began = performance.now();
      try {
        return await attempt(input, observe, callerSignal, stats);
      } finally {
        stats.durationMs = Math.round(performance.now() - began);
        try {
          report?.(stats);
        } catch {
          // A report never changes the attempt's outcome.
        }
      }
    },
    async retrieve(runId, signal) {
      id.parse(runId);
      let response: Response;
      try {
        response = await request(`/workflows/run/${runId}`, undefined, signal);
      } catch (error) {
        return { kind: "unknown", failure: failure(error) };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return httpFailure(response, false);
      }
      try {
        return { kind: "ok", value: checked(await readJson(response), runId) };
      } catch {
        return { kind: "unknown", failure: "invalid-response" };
      }
    },
    async stop(taskId, user, signal) {
      id.parse(taskId);
      let response: Response;
      try {
        response = await request(
          `/workflows/tasks/${taskId}/stop`,
          { user },
          signal,
        );
      } catch (error) {
        return { kind: "unknown", failure: failure(error) };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return httpFailure(response, true);
      }
      try {
        z.object({ result: z.literal("success") }).parse(
          await readJson(response),
        );
        return { kind: "ok", value: undefined };
      } catch {
        return { kind: "unknown", failure: "invalid-response" };
      }
    },
  };
}
