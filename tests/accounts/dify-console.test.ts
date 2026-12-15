import assert from "node:assert/strict";
import { test } from "node:test";
import { difyJson } from "../../src/lib/server/runs/dify-console-client";
import { AppError } from "../../src/lib/auth-policy";

test("Dify Console fixtures isolate management authentication and bound mutation outcomes", async () => {
  const originalFetch = globalThis.fetch;
  const names = [
    "DIFY_CONSOLE_URL",
    "DIFY_MANAGEMENT_KEY",
    "DIFY_WORKSPACE_ID",
    "DIFY_BASE_URL",
  ] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  process.env.DIFY_CONSOLE_URL = "https://dify.example.test/console/api";
  process.env.DIFY_BASE_URL = "https://dify.example.test/v1";
  process.env.DIFY_MANAGEMENT_KEY = "management-fixture";
  process.env.DIFY_WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
  try {
    const requests: { url: string; options: RequestInit }[] = [];
    globalThis.fetch = async (url, options) => {
      requests.push({ url: String(url), options: options! });
      return Response.json({ data: [] });
    };
    await difyJson("/apps/11111111-1111-4111-8111-111111111111/api-keys", {
      management: true,
    });
    assert.equal(
      new Headers(requests[0].options.headers).get("Authorization"),
      "Bearer management-fixture",
    );
    assert.equal(
      new Headers(requests[0].options.headers).get("X-WORKSPACE-ID"),
      process.env.DIFY_WORKSPACE_ID,
    );
    assert.equal(requests[0].options.redirect, "error");
    assert.equal(requests[0].options.cache, "no-store");
    await difyJson("/parameters", { key: "execution-fixture" });
    assert.equal(
      new Headers(requests.at(-1)!.options.headers).get("Authorization"),
      "Bearer execution-fixture",
    );
    assert.equal(
      new Headers(requests.at(-1)!.options.headers).has("X-WORKSPACE-ID"),
      false,
    );
    globalThis.fetch = async () =>
      new Response("private-denied", { status: 403 });
    await assert.rejects(
      difyJson("/apps", { management: true }),
      (e) => e instanceof Error && !e.message.includes("private-denied"),
    );
    await assert.rejects(
      difyJson("/apps/imports", {
        management: true,
        body: { mode: "yaml-content" },
      }),
      (e: unknown) =>
        e instanceof Error &&
        "code" in e &&
        e.code === "DIFY_IMPORT_REJECTED" &&
        !e.message.includes("private-denied"),
    );
    globalThis.fetch = async () =>
      new Response("private-missing", { status: 404 });
    await assert.rejects(
      difyJson(
        "/apps/11111111-1111-4111-8111-111111111111/export?include_secret=false&workflow_id=22222222-2222-4222-8222-222222222222",
        { management: true },
      ),
      (e: unknown) =>
        e instanceof AppError &&
        e.code === "DIFY_EXPORT_REJECTED" &&
        e.message.startsWith("Dify could not export this app version (404).") &&
        !e.message.includes("private-missing"),
    );
    for (const status of [400, 401, 403, 404, 405, 409, 422, 429]) {
      globalThis.fetch = async () =>
        new Response("private-credential-canary", { status });
      for (const method of ["POST", "PUT"] as const)
        await assert.rejects(
          difyJson("/workspaces/current/tool-provider/mcp", {
            management: true,
            method,
            body: { headers: { Authorization: "private-request-canary" } },
          }),
          (error: unknown) =>
            error instanceof AppError &&
            error.code === "DIFY_MCP_SETUP_REJECTED" &&
            error.status === 409 &&
            !error.message.includes("canary"),
        );
    }
    globalThis.fetch = async () =>
      new Response("private-missing", { status: 404 });
    await assert.rejects(
      difyJson("/apps/11111111-1111-4111-8111-111111111111", {
        management: true,
      }),
      (e: unknown) =>
        e instanceof Error &&
        "code" in e &&
        e.code === "DIFY_APP_NOT_FOUND" &&
        !e.message.includes("private-missing"),
    );
    globalThis.fetch = async () => {
      throw new Error("private-transport");
    };
    await assert.rejects(
      difyJson("/apps/11111111-1111-4111-8111-111111111111/api-keys", {
        management: true,
        body: {},
      }),
      /did not confirm/,
    );
    globalThis.fetch = async () => new Response("x".repeat(1024 * 1024 + 1));
    await assert.rejects(
      difyJson("/apps", { management: true }),
      /exceeds the limit/,
    );
    // A caller that knows its response is larger states its own limit.
    const large = JSON.stringify({ data: "x".repeat(1024 * 1024) });
    globalThis.fetch = async () => new Response(large);
    assert.equal(
      (
        (await difyJson("/apps", {
          management: true,
          maxBytes: 4 * 1024 * 1024,
        })) as { data: string }
      ).data.length,
      1024 * 1024,
    );
    await assert.rejects(
      difyJson("/apps", { management: true, maxBytes: 1024 }),
      /exceeds the limit/,
    );
    delete process.env.DIFY_MANAGEMENT_KEY;
    await assert.rejects(
      difyJson("/apps", { management: true }),
      /Console connection/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  }
});
