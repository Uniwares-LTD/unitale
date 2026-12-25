// Shared helper for the staging Dify scripts (#64). Talks to the Dify console API with the
// management key, which is read from its protected file and only ever sent as a request
// header. Nothing here prints a key or a token.
//
// Staging identifiers come from deploy/environments/staging.json and the staging Dify
// workspace; they are not secrets.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONSOLE = "https://dify.uniwares.co.uk/console/api";
export const WORKSPACE = "ffac910f-2786-490e-90d8-07243d49741b";
export const CREDENTIALS = join(
  homedir(),
  ".config",
  "unitale",
  "unitale",
  "staging",
);
/** Unitale: Booklet Manager [staging], the copy the app registers. */
export const MANAGER_APP = "0bdd3f84-ffbc-487f-b6d9-fa47aa427f9a";
/** Specialist apps on staging, by service name. */
export const SPECIALIST_APPS = {
  "story-planner": "8e3ca4dd-7343-4654-954c-0f3b622089db",
  manuscript: "e7241daf-1c0c-41b0-b604-dd3c40543b9a",
  "art-director": "fb94c6dc-afd4-4a09-b431-a37041e2f993",
  "page-composer": "b29b9f8e-bfec-4920-83bb-5a02dd2ece65",
  "quality-reviewer": "82a0e104-4506-4de5-882b-5bf902e3bd66",
  "image-executor": "5673d28b-8368-470d-81db-006e6758055f",
};

/** Reads a credential file under ~/.config/unitale/unitale/staging. */
export function credential(file) {
  return readFileSync(join(CREDENTIALS, file), "utf8").trim();
}

let key;
export function headers() {
  key ??= credential("staging-dify-management.txt");
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "X-WORKSPACE-ID": WORKSPACE,
  };
}

/**
 * Calls the console API and returns the parsed JSON body. A failed call throws with its
 * status and the start of the response, unless `quiet` is set for a request whose body
 * carries a secret. `raw` returns the Response for streamed endpoints.
 */
export async function api(
  path,
  { method = "GET", body, quiet = false, raw = false } = {},
) {
  const response = await fetch(CONSOLE + path, {
    method,
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw) return response;
  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `${method} ${path} -> HTTP ${response.status}${quiet ? "" : " " + text.slice(0, 400)}`,
    );
  return text ? JSON.parse(text) : null;
}

/** Stable JSON text, with object keys sorted, for comparing graphs. */
export const canonical = (v) =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
          .join(",")}}`
      : JSON.stringify(v);

/** Reads a streamed (text/event-stream) response and yields each `data:` event. */
export async function* events(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line.startsWith("data:")) continue;
        try {
          yield JSON.parse(line.slice(5));
        } catch {
          // Keep-alive pings and partial lines are not events.
        }
      }
    }
  } finally {
    // A caller that stops reading early closes the stream; Dify keeps the run going.
    await reader.cancel().catch(() => {});
  }
}

/** Re-saves the app's Workflow Tool when Dify reports it out of step. */
export async function resync(app) {
  const path = `/workspaces/current/tool-provider/workflow/get?workflow_app_id=${app}`;
  let tool = await api(path);
  if (!tool.synced) {
    await api(`/workspaces/current/tool-provider/workflow/update`, {
      method: "POST",
      body: {
        workflow_tool_id: tool.workflow_tool_id,
        name: tool.name,
        label: tool.label,
        description: tool.description,
        icon: tool.icon,
        parameters: tool.parameters,
        privacy_policy: tool.privacy_policy ?? "",
        labels: tool.tool?.labels ?? [],
      },
    });
    tool = await api(path);
  }
  return tool.synced;
}
