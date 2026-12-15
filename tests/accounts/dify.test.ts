import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDifyConfig } from "../../src/lib/config/dify";
import {
  createDifyWorkflow,
  parseUsage,
  providerUser,
  streamTiming,
} from "../../src/lib/server/ai/dify";
import { readSse } from "../../src/lib/server/ai/sse";
import type {
  ProviderEvent,
  StreamAttempt,
} from "../../src/lib/server/ai/types";

const runId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const workflowId = "00000000-0000-4000-8000-000000000003";
const config = parseDifyConfig({
  DIFY_MODE: "live",
  DIFY_BASE_URL: "https://dify.example.test/v1",
  DIFY_ORCHESTRATORS_JSON: JSON.stringify([
    {
      id: "example",
      name: "Example",
      description: "",
      order: 0,
      enabled: true,
      keyEnv: "DIFY_KEY_EXAMPLE",
      workflowId,
      inputs: [],
      pricing: null,
      recovery: null,
    },
  ]),
  DIFY_KEY_EXAMPLE: "secret-canary",
});
if (config.mode !== "live") throw new Error("Invalid fixture.");
const live = config;
const input = { user: providerUser("owner"), inputs: { question: "hello" } };
const detail = {
  id: runId,
  workflow_id: workflowId,
  status: "succeeded",
  outputs: { answer: "Héllo 👋" },
  total_tokens: 12,
  elapsed_time: 1.5,
};

function streamed(text: string, chunkSize = 1) {
  const bytes = new TextEncoder().encode(text);
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(index, index + chunkSize));
      index += chunkSize;
    },
  });
}
function sse(...events: unknown[]) {
  return new Response(
    streamed(
      `event: ping\r\n\r\n${events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("")}`,
    ),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const started = {
  event: "workflow_started",
  workflow_run_id: runId,
  task_id: taskId,
  data: {},
};

test("pinned Dify reconnect replays node snapshots and parent Human Input without dispatch", async () => {
  const observed: ProviderEvent[] = [];
  let calls = 0;
  const provider = createDifyWorkflow(
    live,
    live.bindings[0],
    async (url, options) => {
      calls++;
      if (String(url).includes("/events?")) {
        assert.equal(options?.method, "GET");
        assert.equal(options?.body, undefined);
        assert.ok(String(url).includes("include_state_snapshot=true"));
        return sse(
          started,
          {
            event: "node_started",
            workflow_run_id: runId,
            task_id: taskId,
            data: { id: "execution-1", node_id: "draft", title: "Draft" },
          },
          {
            event: "human_input_required",
            workflow_run_id: runId,
            task_id: taskId,
            data: {
              node_id: "decision",
              node_title: "Choose",
              form_token: "private-form-token",
            },
          },
          {
            event: "workflow_paused",
            workflow_run_id: runId,
            task_id: taskId,
            data: {},
          },
        );
      }
      assert.equal(url, `${live.baseUrl}/workflows/run/${runId}`);
      return Response.json({ ...detail, status: "paused" });
    },
  );
  const outcome = await provider.stream!(runId, input.user, async (e) => {
    observed.push(e);
  });
  assert.equal(outcome.kind, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(
    observed.map((e) => e.type),
    ["stage", "decision"],
  );
});
test("reconnect retains resumed tracing after a historical pause and terminal snapshot", async () => {
  const observed: ProviderEvent[] = [];
  const provider = createDifyWorkflow(live, live.bindings[0], async (url) => {
    assert.ok(String(url).includes("/events?"));
    return sse(
      started,
      {
        event: "workflow_paused",
        workflow_run_id: runId,
        task_id: taskId,
        data: {},
      },
      {
        event: "workflow_finished",
        workflow_run_id: runId,
        task_id: taskId,
        data: detail,
      },
      {
        event: "node_finished",
        workflow_run_id: runId,
        task_id: taskId,
        data: {
          id: "compose-execution",
          node_id: "compose",
          title: "Compose result",
          status: "succeeded",
          elapsed_time: 0.1,
        },
      },
    );
  });
  const result = await provider.stream!(runId, input.user, async (event) => {
    observed.push(event);
  });
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") assert.equal(result.value.status, "succeeded");
  assert.ok(
    observed.some(
      (event) => event.type === "stage" && event.title === "Compose result",
    ),
  );
});

test("Human Input submission uses the native action/response contract and matching user", async () => {
  const provider = createDifyWorkflow(
    live,
    live.bindings[0],
    async (url, options) => {
      assert.equal(url, `${live.baseUrl}/form/human_input/private-token`);
      assert.deepEqual(JSON.parse(String(options?.body)), {
        user: input.user,
        action: "continue",
        inputs: { response: '{"direction":"brief"}' },
      });
      return Response.json({});
    },
  );
  await provider.submit!("private-token", input.user, "continue", {
    response: '{"direction":"brief"}',
  });
});

test("SSE handles split unicode, CRLF, multiline data, ping and incomplete frames", async () => {
  const values = [];
  for await (const value of readSse(
    streamed(
      'event: ping\r\n\r\ndata: {"text":\r\ndata: "Héllo 👋"}\r\n\r\ndata: {"incomplete":true}',
    ),
  ))
    values.push(value);
  assert.deepEqual(values, [{ text: "Héllo 👋" }]);
  await assert.rejects(async () => {
    for await (const value of readSse(
      streamed('data: {"large":"xxxxxxxx"}\n\n'),
      { totalBytes: 100, frameBytes: 10 },
    ))
      void value;
  }, /frame limit/);
  await assert.rejects(async () => {
    for await (const value of readSse(
      streamed("event: ping\n\nevent: ping\n\n"),
      { totalBytes: 16, frameBytes: 16 },
    ))
      void value;
  }, /size limit/);
});

test("workflow persists identity before completion and does not expose raw provider data", async () => {
  const events: ProviderEvent[] = [];
  const provider = createDifyWorkflow(
    live,
    live.bindings[0],
    async (url, options) => {
      assert.equal(
        url,
        `https://dify.example.test/v1/workflows/${workflowId}/run`,
      );
      assert.equal(options?.redirect, "error");
      assert.equal(options?.cache, "no-store");
      assert.deepEqual(JSON.parse(options?.body as string), {
        ...input,
        response_mode: "streaming",
      });
      return sse(started, {
        event: "workflow_finished",
        workflow_run_id: runId,
        task_id: taskId,
        data: detail,
      });
    },
  );
  const result = await provider.start(input, async (event) => {
    events.push(event);
  });
  assert.equal(result.kind, "ok");
  assert.equal(events[0].type, "identity");
  assert.equal(events[1].type, "execution");
  if (result.kind === "ok") {
    assert.deepEqual(result.value.outputs, detail.outputs);
    assert.equal(result.value.usage.totalTokens, 12);
    assert.equal(result.value.usage.cost, null);
  }
});

test("unknown POST outcome is never retried and known identities survive dropped streams", async () => {
  let calls = 0;
  const identities: ProviderEvent[] = [];
  const provider = createDifyWorkflow(live, live.bindings[0], async () => {
    calls++;
    return sse(started);
  });
  assert.equal(
    (
      await provider.start(input, async (event) => {
        identities.push(event);
      })
    ).kind,
    "unknown",
  );
  assert.equal(calls, 1);
  assert.equal(identities[0].type, "identity");
  const network = createDifyWorkflow(live, live.bindings[0], async () => {
    throw new Error("private url and secret");
  });
  assert.deepEqual(await network.start(input, async () => {}), {
    kind: "unknown",
    failure: "transport",
  });
});

test("provider error bodies stay private; retrieval failure never proves failed execution", async () => {
  const provider = createDifyWorkflow(
    live,
    live.bindings[0],
    async () => new Response("private-secret", { status: 401 }),
  );
  assert.deepEqual(await provider.start(input, async () => {}), {
    kind: "rejected",
    failure: "authentication",
  });
  assert.deepEqual(await provider.retrieve(runId), {
    kind: "unknown",
    failure: "authentication",
  });
});

test("Dify errors before a run exist are refusals with private details", async () => {
  // Dify 1.17 streams pre-run graph validation errors with a null run identity.
  const refused = {
    event: "error",
    workflow_run_id: null,
    code: "invalid_param",
    status: 400,
    message: "1 validation error for IfElseNodeData private-secret",
  };
  const provider = createDifyWorkflow(live, live.bindings[0], async () =>
    sse(refused),
  );
  const result = await provider.start(input, async () => {});
  assert.deepEqual(result, { kind: "rejected", failure: "invalid-request" });
  assert.ok(!JSON.stringify(result).includes("private-secret"));
  const late = createDifyWorkflow(live, live.bindings[0], async () =>
    sse(started, { ...refused, workflow_run_id: runId, task_id: taskId }),
  );
  assert.deepEqual(await late.start(input, async () => {}), {
    kind: "unknown",
    failure: "unavailable",
  });
  // A run ID without a task ID records no identity, but the run still exists.
  const named = createDifyWorkflow(live, live.bindings[0], async () =>
    sse({ ...refused, workflow_run_id: runId }),
  );
  assert.deepEqual(await named.start(input, async () => {}), {
    kind: "unknown",
    failure: "unavailable",
  });
});

test("failed Dify executions retain a safe diagnosis through streaming and retrieval", async () => {
  const cases = [
    [
      "The variable name 'text' is reserved. private-secret https://private.example",
      "reserved tool output name 'text'",
    ],
    [
      "private-secret https://private.example unibase_context=secret-canary",
      "workflow failed in Dify",
    ],
    [
      "Tool execution failed. Request ID: secret-canary",
      "MCP tool could not complete",
    ],
    [null, "workflow failed in Dify"],
    [
      "ValueError: UNITALE_IMAGE_MODEL_UNAVAILABLE private-secret https://private.example",
      "image model is unavailable",
    ],
    [
      "ValueError: UNITALE_IMAGE_AUTHENTICATION_FAILED secret-canary",
      "rejected its credentials",
    ],
    [
      "ValueError: UNITALE_IMAGE_RATE_LIMITED secret-canary",
      "quota or rate limit",
    ],
    [
      "ValueError: UNITALE_IMAGE_REQUEST_BLOCKED secret-canary",
      "safety policy",
    ],
    [
      "ValueError: UNITALE_IMAGE_PROVIDER_FAILED private-secret",
      "returned an error instead of an image",
    ],
    [
      "ValueError: UNITALE_IMAGE_MISSING private-secret",
      "returned no valid image",
    ],
    [
      "ValueError: Expected one generated image per task private-secret",
      "returned no valid image",
    ],
    [
      "Failed to generate image: The model 'gpt-image-1' does not exist. private-secret",
      "model or provider is unavailable",
    ],
    [
      "Failed to connect to MCP server: 502 https://private.example private-secret",
      "could not connect to the MCP server",
    ],
    [
      "Failed to invoke tool unibase_starter: Failed to invoke tool: 503 Service Unavailable private-secret https://private.example",
      "tool service is unavailable (HTTP 503)",
    ],
  ];
  for (const [error, expected] of cases) {
    const failed = { ...detail, status: "failed", outputs: null, error };
    for (const streaming of [true, false]) {
      const provider = createDifyWorkflow(live, live.bindings[0], async () =>
        streaming
          ? sse(started, { event: "workflow_finished", data: failed })
          : Response.json(failed),
      );
      const events: ProviderEvent[] = [];
      const result = streaming
        ? await provider.start(input, async (event) => {
            events.push(event);
          })
        : await provider.retrieve(runId);
      assert.equal(result.kind, "ok");
      if (result.kind !== "ok")
        throw new Error("Failed execution was discarded");
      assert.equal(result.value.status, "failed");
      assert.ok(result.value.failure?.includes(String(expected)));
      assert.ok(!JSON.stringify([result, events]).includes("private-secret"));
      assert.ok(!JSON.stringify([result, events]).includes("secret-canary"));
      assert.ok(!JSON.stringify([result, events]).includes("private.example"));
      assert.equal(result.value.usage.totalTokens, detail.total_tokens);
    }
  }
});

test("mismatched publication or execution identity cannot complete a job", async () => {
  for (const badDetail of [
    { ...detail, workflow_id: taskId },
    { ...detail, id: taskId },
  ]) {
    const provider = createDifyWorkflow(live, live.bindings[0], async () =>
      sse(started, { event: "workflow_finished", data: badDetail }),
    );
    const events: ProviderEvent[] = [];
    assert.equal(
      (
        await provider.start(input, async (event) => {
          events.push(event);
        })
      ).kind,
      "unknown",
    );
    assert.equal(events.length, 1);
  }
});

test("persistence failure is propagated rather than hidden as a provider error", async () => {
  const provider = createDifyWorkflow(live, live.bindings[0], async () =>
    sse(started),
  );
  await assert.rejects(
    provider.start(input, async () => {
      throw new Error("database unavailable");
    }),
    /database unavailable/,
  );
});

test("paused and partial-success records retain their actual states", async () => {
  for (const status of ["paused", "partial-succeeded"]) {
    const provider = createDifyWorkflow(live, live.bindings[0], async () =>
      Response.json({ ...detail, status }),
    );
    const result = await provider.retrieve(runId);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.equal(result.value.status, status);
  }
});

test("usage preserves exact decimal cost and unknown values, with stable opaque user IDs", () => {
  const usage = parseUsage(
    { total_price: "0.000000012345678901", currency: "USD", total_tokens: 20 },
    "node",
    taskId,
  );
  assert.equal(usage.cost?.amount, "0.000000012345678901");
  assert.equal(usage.totalTokens, 20);
  assert.equal(parseUsage({}, "execution", runId).cost, null);
  assert.equal(
    parseUsage({ total_price: "0", currency: "USD" }, "message", taskId).cost
      ?.amount,
    "0",
  );
  assert.equal(providerUser("owner"), providerUser("owner"));
  assert.notEqual(providerUser("owner"), providerUser("other"));
  assert.ok(!providerUser("owner").includes("owner"));
});

test("workflow retrieval preserves reported summary billing evidence", async () => {
  const provider = createDifyWorkflow(live, live.bindings[0], async () =>
    Response.json({
      ...detail,
      prompt_tokens: 8,
      completion_tokens: 4,
      total_price: "0.000001234567890123",
      currency: "USD",
    }),
  );
  const outcome = await provider.retrieve(runId);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.value.usage.inputTokens, 8);
  assert.equal(outcome.value.usage.outputTokens, 4);
  assert.deepEqual(outcome.value.usage.cost, {
    amount: "0.000001234567890123",
    currency: "USD",
    source: "provider",
  });
});

test("opt-in private node observations retain retry identity and outputs without public-stage leakage", async () => {
  const node = {
    id: "child-execution",
    node_id: "specialist",
    node_type: "tool",
    title: "Specialist",
    status: "retry",
    retry_index: 2,
    iteration_id: "iteration-1",
    loop_id: "loop-1",
    outputs: {
      result: "private exact output  \u{1f44b}\n",
      requestId: "call-1",
    },
    outputs_truncated: false,
    error: "private provider error",
    execution_metadata: { total_tokens: 7 },
    inputs: { credential: "must-not-observe" },
  };
  const fetcher: typeof fetch = async () =>
    sse(
      started,
      { event: "node_retry", workflow_run_id: runId, data: node },
      {
        event: "node_finished",
        workflow_run_id: runId,
        data: { ...node, status: "exception", retry_index: undefined },
      },
      { event: "workflow_finished", workflow_run_id: runId, data: detail },
    );
  for (const enabled of [false, true]) {
    const events: ProviderEvent[] = [];
    const provider = createDifyWorkflow(
      live,
      live.bindings[0],
      fetcher,
      undefined,
      enabled,
    );
    const result = await provider.start(input, async (event) => {
      events.push(event);
    });
    assert.equal(result.kind, "ok");
    const observations = events.filter(
      (event) => event.type === "node-observation",
    );
    assert.equal(observations.length, enabled ? 2 : 0);
    assert.equal(
      events
        .filter((event) => event.type === "stage")
        .find((event) => event.nodeId === "specialist")?.status,
      "failed",
    );
    if (enabled) {
      assert.equal(observations[0].node.runId, runId);
      assert.equal(observations[0].node.id, "child-execution");
      assert.equal(observations[0].node.retryIndex, 2);
      assert.equal(observations[0].node.iterationId, "iteration-1");
      assert.equal(observations[0].node.loopId, "loop-1");
      assert.deepEqual(observations[0].node.outputs, node.outputs);
      assert.equal(observations[0].node.outputsTruncated, false);
      assert.equal(observations[1].node.retryIndex, null);
      assert(!JSON.stringify(observations).includes("must-not-observe"));
    }
    assert(
      !JSON.stringify(
        events.filter((event) => event.type !== "node-observation"),
      ).includes("private"),
    );
  }
  let dispatches = 0;
  const failing = createDifyWorkflow(
    live,
    live.bindings[0],
    async (...args) => {
      dispatches++;
      return fetcher(...args);
    },
    undefined,
    true,
  );
  await assert.rejects(
    failing.start(input, async (event) => {
      if (event.type === "node-observation")
        throw new Error("private observer unavailable");
    }),
    /observer unavailable/,
  );
  assert.equal(dispatches, 1);
  const replay = createDifyWorkflow(
    live,
    live.bindings[0],
    async (_url, options) => {
      assert.equal(options?.method, "GET");
      return fetcher(_url, options);
    },
    undefined,
    true,
  );
  const seen: ProviderEvent[] = [];
  await replay.stream!(runId, input.user, async (event) => {
    seen.push(event);
  });
  assert.equal(
    seen.filter((event) => event.type === "node-observation").length,
    2,
  );
});

test("opt-in starts retain actual publication before nodes without replaying historical starts", async () => {
  const node = {
    id: "child-execution",
    node_id: "child",
    node_type: "tool",
    status: "succeeded",
    outputs: { result: "retained body" },
    outputs_truncated: false,
  };
  for (const enabled of [false, true]) {
    const seen: ProviderEvent[] = [];
    const provider = createDifyWorkflow(
      live,
      live.bindings[0],
      async () =>
        sse(
          {
            ...started,
            data: {
              id: runId,
              workflow_id: workflowId,
              inputs: { private: "private-input-canary" },
            },
          },
          {
            event: "node_finished",
            workflow_run_id: runId,
            task_id: taskId,
            data: node,
          },
          {
            event: "workflow_finished",
            workflow_run_id: runId,
            task_id: taskId,
            data: detail,
          },
        ),
      undefined,
      enabled,
    );
    assert.equal(
      (
        await provider.start(input, async (event) => {
          seen.push(event);
        })
      ).kind,
      "ok",
    );
    const running = seen.findIndex(
      (event) =>
        event.type === "execution" && event.execution.status === "running",
    );
    assert.equal(running >= 0, enabled);
    if (enabled) {
      const event = seen[running];
      assert.equal(event.type, "execution");
      if (event.type === "execution") {
        assert.equal(event.execution.workflowId, workflowId);
        assert.equal(event.execution.outputs, null);
        assert.equal(event.execution.usage.cost, null);
      }
      assert.ok(
        running < seen.findIndex((event) => event.type === "node-observation"),
      );
      seen.length = 0;
      await provider.stream!(runId, input.user, async (event) => {
        seen.push(event);
      });
      assert.equal(
        seen.some(
          (event) =>
            event.type === "execution" && event.execution.status === "running",
        ),
        false,
      );
    }
    assert.ok(!JSON.stringify(seen).includes("private-input-canary"));
  }
  let dispatches = 0;
  const observed: ProviderEvent[] = [];
  const foreign = createDifyWorkflow(
    live,
    live.bindings[0],
    async () => {
      dispatches++;
      return sse({
        ...started,
        data: {
          id: runId,
          workflow_id: "00000000-0000-4000-8000-000000000099",
        },
      });
    },
    undefined,
    true,
  );
  assert.equal(
    (
      await foreign.start(input, async (event) => {
        observed.push(event);
      })
    ).kind,
    "unknown",
  );
  assert.equal(dispatches, 1);
  assert.deepEqual(
    observed.map((event) => event.type),
    ["identity"],
  );
});

test("container aggregate usage is not another charge and native node duration stays reported", async () => {
  for (const type of ["loop", "iteration"]) {
    const seen: ProviderEvent[] = [];
    const provider = createDifyWorkflow(live, live.bindings[0], async () =>
      sse(
        started,
        {
          event: "node_finished",
          workflow_run_id: runId,
          task_id: taskId,
          data: {
            id: "00000000-0000-4000-8000-000000000011",
            node_id: "llm",
            node_type: "llm",
            status: "succeeded",
            elapsed_time: 0.25,
            execution_metadata: {
              total_price: "0.1",
              currency: "USD",
              total_tokens: 10,
            },
          },
        },
        {
          event: "node_finished",
          workflow_run_id: runId,
          task_id: taskId,
          data: {
            id: "00000000-0000-4000-8000-000000000013",
            node_id: "second-llm",
            node_type: "llm",
            status: "succeeded",
            elapsed_time: -1,
            execution_metadata: {
              total_price: "0.2",
              currency: "USD",
              total_tokens: 2,
            },
          },
        },
        {
          event: "node_finished",
          workflow_run_id: runId,
          task_id: taskId,
          data: {
            id: "00000000-0000-4000-8000-000000000012",
            node_id: "container",
            node_type: type,
            status: "succeeded",
            elapsed_time: 1,
            execution_metadata: {
              total_price: "0.3",
              currency: "USD",
              total_tokens: 10,
            },
            outputs: {
              usage: { total_price: "0.3", currency: "USD", total_tokens: 10 },
            },
          },
        },
        {
          event: "workflow_finished",
          workflow_run_id: runId,
          task_id: taskId,
          data: { ...detail, total_price: "0.3", currency: "USD" },
        },
      ),
    );
    const outcome = await provider.start(input, async (event) => {
      seen.push(event);
    });
    assert.equal(outcome.kind, "ok");
    const usages = seen.filter((event) => event.type === "usage");
    assert.equal(usages.length, 3);
    assert.equal(usages[0].usage.cost?.amount, "0.1");
    assert.equal(usages[0].usage.elapsedMs, 250);
    assert.equal(usages[1].usage.cost?.amount, "0.2");
    assert.equal(usages[1].usage.elapsedMs, null);
    assert.equal(usages[2].usage.cost, null);
    assert.equal(usages[2].usage.totalTokens, null);
    assert.equal(usages[2].usage.elapsedMs, 1000);
    if (outcome.kind === "ok")
      assert.equal(outcome.value.usage.cost?.amount, "0.3");
  }
});

// Checkpoint 2a (#64): the probe's reconnect sequences.
const envelope = (event: string, data: unknown) => ({
  event,
  workflow_run_id: runId,
  task_id: taskId,
  data,
});
const form = (token: string) =>
  envelope("human_input_required", {
    node_id: "decision",
    node_title: "Choose",
    form_token: token,
  });
const pause = (token: string) =>
  envelope("workflow_paused", { reasons: [{ form_token: token }] });
const node = (event: string, id: string) =>
  envelope(event, {
    id,
    node_id: "store",
    title: "Store",
    status: "succeeded",
    elapsed_time: 0.1,
  });
/** A stream that delivers its events and then stays open without a word. */
function silent(...events: unknown[]) {
  const bytes = new TextEncoder().encode(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      pull: () => new Promise<void>(() => undefined),
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
function reconnecting(
  events: () => Response,
  status: string,
  details = { count: 0 },
) {
  return createDifyWorkflow(live, live.bindings[0], async (url) => {
    if (String(url).includes("/events?")) {
      assert.ok(String(url).includes("continue_on_pause=true"));
      return events();
    }
    details.count++;
    return Response.json({ ...detail, status });
  });
}
const answeredA = async (token: string) => token === "form-a";
const collect = (observed: ProviderEvent[]) => async (event: ProviderEvent) => {
  observed.push(event);
};

test("a reconnect skips the answered pause its snapshot repeats and keeps the resumed nodes", async () => {
  const observed: ProviderEvent[] = [];
  const outcome = await reconnecting(
    () =>
      sse(
        started,
        form("form-a"),
        pause("form-a"),
        node("node_started", "store-2"),
        node("node_finished", "store-2"),
        envelope("workflow_finished", detail),
      ),
    "succeeded",
  ).stream!(runId, input.user, collect(observed), undefined, {
    answered: answeredA,
  });
  assert.equal(outcome.kind, "ok");
  if (outcome.kind === "ok") assert.equal(outcome.value.status, "succeeded");
  assert.ok(!observed.some((event) => event.type === "decision"));
  assert.equal(observed.filter((event) => event.type === "stage").length, 2);
});

test("a reconnect that ends on the stale answered pause reports the run as running", async () => {
  const observed: ProviderEvent[] = [];
  const details = { count: 0 };
  const outcome = await reconnecting(
    () => sse(started, form("form-a"), pause("form-a")),
    "paused",
    details,
  ).stream!(runId, input.user, collect(observed), undefined, {
    answered: answeredA,
  });
  assert.equal(details.count, 1);
  assert.equal(outcome.kind, "ok");
  if (outcome.kind === "ok") assert.equal(outcome.value.status, "running");
  assert.ok(!observed.some((event) => event.type === "decision"));
});

test("a reconnect ends at a new pause and reports its question", async () => {
  const observed: ProviderEvent[] = [];
  const outcome = await reconnecting(
    () =>
      sse(
        started,
        form("form-a"),
        pause("form-a"),
        node("node_finished", "store-2"),
        form("form-b"),
        pause("form-b"),
        node("node_finished", "after-pause"),
      ),
    "paused",
  ).stream!(runId, input.user, collect(observed), undefined, {
    answered: answeredA,
  });
  assert.equal(outcome.kind, "ok");
  if (outcome.kind === "ok") assert.equal(outcome.value.status, "paused");
  assert.deepEqual(
    observed.flatMap((event) =>
      event.type === "decision" ? [event.token] : [],
    ),
    ["form-b"],
  );
  assert.ok(
    !observed.some(
      (event) => event.type === "stage" && event.id === "after-pause",
    ),
  );
});

test("a silent reconnected stream ends once the run detail shows the run ended", async () => {
  const timing = { ...streamTiming };
  streamTiming.reconnectIdleMs = 50;
  try {
    const details = { count: 0 };
    const startedAt = performance.now();
    const outcome = await reconnecting(
      () => silent(started, node("node_started", "store-2")),
      "succeeded",
      details,
    ).stream!(runId, input.user, async () => undefined);
    assert.ok(performance.now() - startedAt < 2000);
    assert.equal(details.count, 1);
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") assert.equal(outcome.value.status, "succeeded");
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("a silent reconnected stream keeps waiting while the run still runs", async () => {
  const timing = { ...streamTiming };
  streamTiming.reconnectIdleMs = 30;
  try {
    let detailReads = 0;
    let finish: (() => void) | undefined;
    const provider = createDifyWorkflow(live, live.bindings[0], async (url) => {
      if (String(url).includes("/events?")) {
        const bytes = (event: unknown) =>
          new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes(started));
              finish = () => {
                controller.enqueue(
                  bytes(envelope("workflow_finished", detail)),
                );
                controller.close();
              };
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (++detailReads === 2) finish?.();
      return Response.json({ ...detail, status: "running" });
    });
    const outcome = await provider.stream!(
      runId,
      input.user,
      async () => undefined,
    );
    assert.ok(detailReads >= 2);
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") assert.equal(outcome.value.status, "succeeded");
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("after the finish a reconnected stream stops reading once it is silent", async () => {
  const timing = { ...streamTiming };
  streamTiming.finishedIdleMs = 50;
  try {
    const observed: ProviderEvent[] = [];
    const details = { count: 0 };
    const outcome = await reconnecting(
      () =>
        silent(
          started,
          envelope("workflow_finished", detail),
          node("node_finished", "late-node"),
        ),
      "succeeded",
      details,
    ).stream!(runId, input.user, collect(observed));
    assert.equal(details.count, 0);
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") assert.equal(outcome.value.status, "succeeded");
    assert.ok(
      observed.some(
        (event) => event.type === "stage" && event.id === "late-node",
      ),
    );
  } finally {
    Object.assign(streamTiming, timing);
  }
});

/** A stream that delivers its events, then a node event every few milliseconds forever. */
function endless(signal: AbortSignal | null | undefined, ...events: unknown[]) {
  const bytes = (event: unknown) =>
    new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  let timer: ReturnType<typeof setInterval> | undefined;
  let count = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(bytes(event));
        timer = setInterval(
          () =>
            controller.enqueue(
              bytes(node("node_finished", `late-${(count++).toString()}`)),
            ),
          5,
        );
        signal?.addEventListener("abort", () => clearInterval(timer));
      },
      cancel() {
        clearInterval(timer);
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("a stream that keeps delivering events after its run ended stops after the status check and drain", async () => {
  const timing = { ...streamTiming };
  Object.assign(streamTiming, {
    reconnectIdleMs: 1000,
    finishedIdleMs: 1000,
    statusCheckMs: 50,
    endedDrainMs: 100,
  });
  try {
    for (const reconnect of [false, true]) {
      let detailReads = 0;
      const provider = createDifyWorkflow(
        live,
        live.bindings[0],
        async (url, init) => {
          if (String(url).includes("/events?") || String(url).endsWith("/run"))
            return endless(init?.signal, started);
          detailReads++;
          return Response.json({ ...detail, status: "succeeded" });
        },
      );
      const startedAt = performance.now();
      const outcome = reconnect
        ? await provider.stream!(runId, input.user, async () => undefined)
        : await provider.start(input, async () => undefined);
      const elapsed = performance.now() - startedAt;
      assert.ok(elapsed < 900, `ended after ${elapsed.toFixed(0)} ms`);
      assert.ok(detailReads >= 1);
      assert.equal(outcome.kind, "ok");
      if (outcome.kind === "ok")
        assert.equal(outcome.value.status, "succeeded");
    }
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("a stream whose run still runs keeps reading past the status check", async () => {
  const timing = { ...streamTiming };
  Object.assign(streamTiming, { statusCheckMs: 20, endedDrainMs: 20 });
  try {
    let detailReads = 0;
    const provider = createDifyWorkflow(live, live.bindings[0], async (url) => {
      if (String(url).endsWith("/run")) {
        const bytes = (event: unknown) =>
          new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes(started));
              setTimeout(() => {
                controller.enqueue(
                  bytes(envelope("workflow_finished", detail)),
                );
                controller.close();
              }, 150);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      detailReads++;
      return Response.json({ ...detail, status: "running" });
    });
    const observed: ProviderEvent[] = [];
    const outcome = await provider.start(input, collect(observed));
    assert.ok(detailReads >= 2);
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") assert.equal(outcome.value.status, "succeeded");
    assert.ok(observed.some((event) => event.type === "execution"));
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("a new run's stream waits for its identity only so long, and reports why it ended", async () => {
  const timing = { ...streamTiming };
  streamTiming.identityMs = 50;
  try {
    const reports: StreamAttempt[] = [];
    const startedAt = performance.now();
    const outcome = await createDifyWorkflow(
      live,
      live.bindings[0],
      // Like fetch, an aborted request errors its body.
      async (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("Aborted", "AbortError")),
              );
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ).start(
      input,
      async () => undefined,
      undefined,
      (attempt) => reports.push(attempt),
    );
    assert.ok(performance.now() - startedAt < 2000);
    assert.deepEqual(outcome, { kind: "unknown", failure: "timeout" });
    assert.equal(reports.length, 1);
    assert.equal(reports[0].end, "identity-timeout");
    assert.equal(reports[0].reconnect, false);
    assert.equal(reports[0].events, 0);
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("a stream attempt reports its events and how late Dify's finished nodes arrived", async () => {
  const reports: StreamAttempt[] = [];
  const finishedAt = Math.floor(Date.now() / 1000) - 3;
  const outcome = await createDifyWorkflow(live, live.bindings[0], async () =>
    sse(
      started,
      envelope("node_finished", {
        id: "00000000-0000-4000-8000-000000000021",
        node_id: "store",
        title: "Store",
        status: "succeeded",
        elapsed_time: 0.1,
        finished_at: finishedAt,
      }),
      envelope("workflow_finished", detail),
    ),
  ).start(
    input,
    async () => undefined,
    undefined,
    (attempt) => reports.push(attempt),
  );
  assert.equal(outcome.kind, "ok");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].end, "finished");
  assert.equal(reports[0].events, 3);
  assert.notEqual(reports[0].firstEventMs, null);
  assert.ok(reports[0].maxNodeLagMs! >= 2000);
  assert.equal(reports[0].lastNodeLagMs, reports[0].maxNodeLagMs);
  // No detail read showed the run running: it ended within the first check.
  assert.equal(reports[0].sawRunning, false);
});

test("a silent stream whose run cannot be read ends after a few failed reads", async () => {
  const timing = { ...streamTiming };
  Object.assign(streamTiming, { reconnectIdleMs: 10, failedStatusReads: 3 });
  try {
    let reads = 0;
    const reports: StreamAttempt[] = [];
    const provider = createDifyWorkflow(live, live.bindings[0], async (url) => {
      if (String(url).includes("/events?"))
        return silent(started, node("node_started", "store-2"));
      reads++;
      return new Response("unavailable", { status: 503 });
    });
    const outcome = await provider.stream!(
      runId,
      input.user,
      async () => undefined,
      undefined,
      { report: (attempt) => reports.push(attempt) },
    );
    assert.deepEqual(outcome, { kind: "unknown", failure: "transport" });
    assert.equal(reads, 3);
    assert.equal(reports[0].end, "silent");
    assert.equal(reports[0].sawRunning, false);
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("a silent reconnected stream ends at a pause the run waits at", async () => {
  const timing = { ...streamTiming };
  streamTiming.reconnectIdleMs = 30;
  try {
    const reports: StreamAttempt[] = [];
    const outcome = await reconnecting(
      () => silent(started, node("node_finished", "store-2")),
      "paused",
    ).stream!(runId, input.user, async () => undefined, undefined, {
      report: (attempt) => reports.push(attempt),
    });
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") assert.equal(outcome.value.status, "paused");
    assert.equal(reports[0].end, "paused");
    assert.equal(reports[0].reconnect, true);
    // Its detail read showed the run waiting: it joined a live run.
    assert.equal(reports[0].sawRunning, true);
  } finally {
    Object.assign(streamTiming, timing);
  }
});

test("a pause that names no form is new only after a new question in the same stream", async () => {
  const bare = envelope("workflow_paused", {});
  const details = { count: 0 };
  // Naming no form after an answered one: a repeat; the resumed nodes follow.
  const observed: ProviderEvent[] = [];
  const resumed = await reconnecting(
    () =>
      sse(
        started,
        form("form-a"),
        bare,
        node("node_finished", "store-2"),
        envelope("workflow_finished", detail),
      ),
    "succeeded",
    details,
  ).stream!(runId, input.user, collect(observed), undefined, {
    answered: answeredA,
  });
  assert.equal(details.count, 0);
  assert.equal(resumed.kind === "ok" && resumed.value.status, "succeeded");
  assert.ok(observed.some((e) => e.type === "stage" && e.id === "store-2"));
  // Naming no form after a new question: the new pause ends the stream.
  const paused = await reconnecting(
    () => sse(started, form("form-b"), bare, node("node_finished", "late")),
    "paused",
    details,
  ).stream!(runId, input.user, async () => undefined, undefined, {
    answered: answeredA,
  });
  assert.equal(details.count, 1);
  assert.equal(paused.kind === "ok" && paused.value.status, "paused");
});

test("a specialist node's start reaches the worker with Dify's start time (#64, checkpoint 7)", async () => {
  const observed: ProviderEvent[] = [];
  const node = (id: string, nodeId: string, extra: object = {}) => ({
    event: "node_started",
    workflow_run_id: runId,
    task_id: taskId,
    data: { id, node_id: nodeId, node_type: "tool", title: nodeId, ...extra },
  });
  const provider = createDifyWorkflow(
    live,
    live.bindings[0],
    async () =>
      sse(
        started,
        node("child-execution", "child-manuscript", {
          created_at: 1_900_000_000,
          inputs: { request: "private" },
        }),
        // Not a specialist step: no observation.
        node("decide-execution", "decide"),
        // An unreadable start is skipped, and the stream goes on.
        node("child-bad", "child-image-executor", { retry_index: -1 }),
        {
          event: "workflow_finished",
          workflow_run_id: runId,
          task_id: taskId,
          data: detail,
        },
      ),
    undefined,
    true,
  );
  const result = await provider.start(input, async (event) => {
    observed.push(event);
  });
  assert.equal(result.kind, "ok");
  const starts = observed.flatMap((event) =>
    event.type === "node-observation" ? [event.node] : [],
  );
  assert.equal(starts.length, 1);
  assert.equal(starts[0].id, "child-execution");
  assert.equal(starts[0].status, "running");
  assert.equal(starts[0].startedAt?.getTime(), 1_900_000_000_000);
  // Inputs never enter the observation.
  assert.equal(JSON.stringify(starts[0]).includes("private"), false);
  // The stage events are unchanged.
  assert.equal(observed.filter((event) => event.type === "stage").length, 3);
});
