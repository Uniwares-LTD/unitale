// Refreshes staging Dify's copy of the Unitale MCP tool catalog, the console API
// equivalent of "Update tools" on the MCP provider, and prints what changed. Run after a
// release that adds or changes an MCP tool (docs/mcp.md, "Add and update tools").
//
//   node scripts/dify/refresh-mcp.mjs            # read-only: list the provider's tools
//   node scripts/dify/refresh-mcp.mjs --apply    # fetch the catalog from the app again
//
// Dify 1.17.1: GET /workspaces/current/tool-provider/mcp/update/<provider UUID> asks the
// MCP server for its tools and stores them on the provider. The UUID is listed by
// /workspaces/current/tool-providers?type=mcp; the MCP-only list shows the server
// identifier in its place.
import { api, canonical } from "./dify.mjs";

const SERVER = "unitale_managed_staging";
const providers = await api("/workspaces/current/tool-providers?type=mcp");
const provider = providers.find((p) => p.server_identifier === SERVER);
if (!provider) throw new Error(`No MCP provider "${SERVER}" on staging Dify.`);
const shape = (tools) =>
  new Map(
    (tools ?? []).map((t) => [
      t.name,
      canonical({
        description: t.description,
        parameters: t.parameters,
        output_schema: t.output_schema,
      }),
    ]),
  );
const before = shape(provider.tools);
console.log(`${SERVER} (${provider.id}): ${before.size} tools`);
if (process.argv.includes("--apply")) {
  const refreshed = await api(
    `/workspaces/current/tool-provider/mcp/update/${provider.id}`,
  );
  const after = shape(refreshed.tools);
  const added = [...after.keys()].filter((n) => !before.has(n));
  const removed = [...before.keys()].filter((n) => !after.has(n));
  const changed = [...after.keys()].filter(
    (n) => before.has(n) && before.get(n) !== after.get(n),
  );
  console.log(`Refreshed: ${after.size} tools
  added: ${added.join(", ") || "none"}
  removed: ${removed.join(", ") || "none"}
  changed: ${changed.join(", ") || "none"}`);
} else console.log([...before.keys()].sort().join(", "));
