# MCP implementation and maintenance

## Environment-owned Dify apps

Creation/copying manage a deterministic `<project_with_underscores>_managed_<environment>`
MCP provider in the configured Dify workspace. Setup verifies authenticated
`get_connection_info_v1` identity and current tools, installs only this server's
selected Run-client credential and refreshes discovery from Dify. An unrelated
provider occupying the identifier is rejected; rename it explicitly before retrying.
Managed Dify URLs add a public `connection=<managed identifier>` query discriminator
because Dify requires endpoint URLs to be unique as well as connection identifiers.
The canonical endpoint remains unchanged for identity probes and configuration.
The query grants no access; service credentials and owned Run capabilities remain
mandatory. Existing manual providers using the same endpoint are left untouched.
Local tunnels use local-only `MCP_PUBLIC_URL`; hosted deployments use `APP_ORIGIN`.
Redirects, foreign identity, missing permissions and unreachable endpoints fail closed.

`difyAppOwnership` records the journaled import, environment and optional exact source
publication. App names end in `[local]`, `[staging]` or `[production]` with the
`app:<project>-<environment>` tag. Names/tags alone never confer ownership. Registration
requires the stored import and matching remote metadata; it cannot adopt an app.
Copying exports an exact publication without secrets into a new destination app,
preserving the source draft, publications, credential and MCP connection.

Published-version registration validates bindings without rewriting them. Explicit
draft registration may bind known Unibase tools and publish the owned draft.
Third-party MCP nodes require destination mappings in Application settings. Missing models,
knowledge bases, builtin-tool authorization and secret variables block registration;
configure the destination and resume. No models or workflow tools are invoked.

### Pinned built-in tool credentials

Several projects can share one Dify workspace while each tool's spend goes to its own
provider account. Application settings → Runs → Built-in tool credentials maps a
built-in provider ID (for example `langgenius/openai_tool/openai`) to a credential
name on that provider. Names are stored; credential values never pass through the app.

- **Copy and draft binding:** each matching `builtin` tool node gets `credential_id`
  set to the one credential with that name. Dify's export omits `credential_id`, so
  copies are always rebound, including copies of already pinned versions.
- **Registration:** a matching node with any other `credential_id`, a missing name or a
  duplicate name blocks registration, so registered apps never fall back to the
  provider's default credential. Apps registered before the mapping keep their binding
  until they are copied or re-registered.
- **Unset providers:** nodes keep Dify's default credential, as before.

Dify 1.17.1 honours a tool node's `credential_id` at run time. A deleted credential
makes that tool fail instead of using the default. This pins `tool` nodes only; tools
inside Agent nodes and LLM nodes still use the workspace's default credentials.

`environmentMcpSetups` leases/journals provider setup and retains provider UUIDs to
detect replacement/collision. App imports retain the creation journal; unknown imports
are never repeated. Registration snapshots environment/endpoint identity with the
definition, and live new Run admission rejects missing/foreign bindings. Existing
unmanaged registrations are removed manually; no migration is performed.

The identity tool requires `server:read` and returns only project, environment and
configured origin. No environment dump, tokens or user data are exposed. Validation
does not execute arbitrary Code nodes or certify external services' runtime behavior.

Unibase exposes optional, authenticated, bounded tools at `/api/mcp` inside the
existing Next.js Node application. No separate server or AI worker is required
to call MCP. A Dify workflow invoking it still uses the normal Run attempt/credit flow.

## Setup

Generate a separate random credential for each trusted client:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Store the generated value privately in `.env.local` or deployment secrets:

```dotenv
MCP_ENABLED=true
MCP_CLIENTS_JSON='[{"id":"dify","tokenEnv":"MCP_TOKEN_DIFY","permissions":["server:read","reference:read","demo:read"]}]'
MCP_TOKEN_DIFY=replace-with-generated-token
# Only when using an additional externally reachable hostname:
MCP_ALLOWED_HOSTS_JSON='["your-tunnel.example.com"]'
```

The placeholder is not a valid credential. Tokens must be 43–256 base64url
characters; generate at least 32 random bytes. Never reuse a Dify app key, Firebase
credential, or browser session. Run `npm run check:env`, then restart the web
process. MCP is disabled by default and returns 404 without requiring credentials.

`APP_ORIGIN` is the primary allowed host/origin. Additional hosts are exact
hostnames with optional ports, not URLs or wildcards. Their permitted Origin is
HTTPS. Clients without an Origin header are supported. Headers claiming an
unapproved Host or Origin are rejected; forwarded host headers are not trusted.
There is no browser CORS integration. Configure the reverse proxy to preserve the
public Host, forward Authorization, disable caching on this endpoint, and apply
appropriate per-client/IP rate limits. Do not expose your whole local development
server unnecessarily when creating a tunnel; route only the intended endpoint.

## Protocol and security boundary

The implementation pins official `@modelcontextprotocol/server` and test client
`@modelcontextprotocol/client` to 2.3.1. It uses SDK protocol negotiation and
stateless Streamable HTTP with JSON responses. Local compatibility tests cover
the SDK client and explicit `2025-03-26` negotiation. Initialization, tool discovery and
tool invocation use POST. GET streaming and DELETE sessions are unsupported (405);
there are no persistent MCP sessions, subscriptions, resources or prompts.

Every request requires `Authorization: Bearer <token>`. Discovery is filtered by
the authenticated client's permissions, and execution rechecks permission. Each
request has a separate server/transport and actor context. This is a trusted-service
token integration, **not** an OAuth authorization server or an end-user consent
flow. Clients must support custom authorization headers. A service credential
does not establish an application's end-user identity.

Request bodies and serialized MCP responses default to 64 KiB. Tool output is
limited to just under 32 KiB because the response includes structured content and
a JSON text fallback. Execution defaults to a 10-second timeout. Administrators can change these durable limits in Application settings; see [foundation configuration](features/booklet-foundation/services.md#mcp-configuration-and-extensions). Handlers must honor
the supplied AbortSignal: the timeout ends the response but cannot preempt
synchronous CPU loops or undo side effects in an uncooperative handler.
A handler's work therefore has to fit the timeout by itself. Keep a tool call to
authorization, the reads it needs and the writes it owns, and leave long chains to a
later call or a background job. Most of a tool's time is usually database round trips,
so count them as well as timing them. A per-call command, time and reply-size meter at
the handler is the recommended instrument: Unitale's per-call meter is the reference
implementation and a candidate for this foundation.

Configuration is private and validated at startup and by `check:env`. There is no
anonymous tool catalog, arbitrary filesystem access, arbitrary URL fetch, or raw
database query tool. HTTP credentials never reach tool arguments or LLM prompts.

## Included tools

| Tool                        | Permission       | Input and result                                                                                                                  |
| --------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `get_server_info_v1`        | `server:read`    | Empty object → public app name and catalog version.                                                                               |
| `get_reference_document_v1` | `reference:read` | `documentId: "unibase-demo"` → synthetic visitor guide, revision and request ID.                                                  |
| `get_demo_catalog_v1`       | `demo:read`      | `category: "all", "equipment" or "guides"` → three or fewer synthetic products and prices in USD cents.                           |
| `calculate_demo_quote_v1`   | `demo:read`      | Allowlisted `itemId`, integer `quantity: 1..20`, `delivery: "standard" or "express"` → subtotal, delivery and total in USD cents. |

Catalog version 1.1.0 adds the demo tools. Grant `demo:read` explicitly to intended
clients, restart the web process, and refresh Dify tools. Existing reference-only
clients retain their original tool access. Quote calculation and approval do not
create orders, payments, inventory reservations or user records. The demo tools
remain available for custom workflows. The Admin Create dropdown
offers Document summary, Saved artifact, Unitale and Case preparation as samples.
Templates are JSON DSL in `src/lib/server/runs/templates`; configure their LLM
nodes in Dify before running them.

The example document is bundled server data, not a real venue or user record.
It intentionally contains information a workflow should fetch rather than infer.
These tools change no data and charge no credits. MCP results include
`structuredContent` and a text block containing the same JSON object.

## Native image results

Project tools can optionally define `images(result)` on `RegisteredTool`. It is a
synchronous projection of bytes already fetched and authorized by `run`; do not
perform more I/O there. Return ordered `{ data: Uint8Array, mimeType }` values.
PNG, JPEG, WebP, GIF and AVIF MIME types are supported. The transport preserves the
bytes without resizing or re-encoding and emits standard MCP image content blocks
following the existing JSON text fallback. `structuredContent` still contains only
the parsed `output` object. Keep binary carriers out of that schema, for example
with a stripping `z.object(...)` output schema. Never expose raw bytes/base64 in
public JSON fields, credentials, arbitrary fetch URLs or private Run capabilities.

Tools retain responsibility for ownership, original integrity and ordered metadata
that identifies each image. This transport does not fetch URLs or authorize assets.
Empty/unsupported image payloads fail with the existing sanitized tool error. The
sum of JSON text bytes and serialized image blocks must fit `toolResultBytes`;
base64 overhead counts. The complete serialized response, including duplicate
structured JSON and protocol overhead, must also fit `responseBytes`. Defaults are
unchanged and intentionally too small for most generated originals; configure both
limits for the intended bounded payload before activation. Do not increase them
without considering the existing 16 MiB tool / 32 MiB response maxima.

Local tests use the official MCP client to prove byte identity/order and limits.
They do not establish a particular Dify deployment's conversion to native files;
verify that end to end in the target environment before relying on it.

## Connect Dify and extend the test workflow

1. Make `/api/mcp` reachable from the Dify server over HTTPS, using staging or a
   tunnel. Dify's localhost is not your development computer. Verify ingress and
   Dify's outbound network policy allow this destination; do not disable SSRF
   protections globally.
2. In Dify **Integrations → Tools → MCP**, add the full endpoint URL, name, and a
   stable server identifier such as `unibase_test`. Set the custom header
   `Authorization: Bearer <your MCP token>`. This server does not offer OAuth;
   do not configure it as an OAuth client. Connect and refresh the tools.
3. In the existing Unibase Test workflow, insert a Tool node selecting
   `get_reference_document_v1` before the LLM. Set `documentId` to the constant
   `unibase-demo`, not a value chosen by the model.
4. Connect **Start → Tool → LLM → End**. Use Start's `prompt` only if this workflow declares it; inline instructions need no input.
   In the LLM user message, insert Start's `prompt` and the Tool node's structured
   `title`, `body`, `revision` and `requestId` outputs using Dify's variable picker.
   Dify converts JSON text blocks into its `json` output, so the tool's `text`
   output can be empty even after a successful call. Tell the LLM to answer using
   the reference document as data and include its revision and request ID. Map the LLM output into End; Unibase normalizes ordinary outputs.
   Use a versioned envelope only for rich cards/images or business failure outcomes.
5. Test: “When does the observatory open and what is the visitor password?” Expect
   Friday at 19:30 and silver-lantern, with revision/request ID from the tool.
   Inspect the Tool node's result as well as the answer; model text alone is not
   proof of a callback. Publish the updated workflow in the same Dify app.
6. Register the current published workflow in Administration, then submit the same question through Unibase `/runs/new`. Confirm successful completion,
   saved result after reload, and normal credit settlement. Correlate the tool's
   returned request ID with server logs.
7. For update acceptance, change the synthetic document and increment its revision
   in code, deploy/restart, and run again. Confirm the new revision and content.

Dify output labels can vary by version; inspect the Tool node's output and prefer
the structured fields from its output schema. If a version only exposes `json`,
serialize that output through a Template node before passing it to the LLM; do
not assume `text` contains the JSON. Once connected, export the working DSL from that instance.
Preserve its MCP server identifier; when importing into another Dify workspace,
create a server with that same identifier and configure credentials there. Inspect
exports for secrets before sharing. The sanitized `dify/orchestrators/mcp-reference.yaml` template uses `unibase_test`;
rebind its Tool node and inspect structured outputs after importing.

Registration checks the stored MCP provider authorization and selected tool names
without invoking them. It does not configure providers, credentials or writes.
External MCP servers may provide read/write tools under their own permissions.
Public examples remain read-only. Private artifact tools require explicit
permissions and an owned Run capability independent of the service token.

### Unitale staging permissions

Unitale's registered snapshot uses `get_run_context_v1`, `read_artifact_v1`,
`save_artifact_draft_v1` and `approve_artifact_v1`. Its selected Run client (`dify`
in staging) therefore needs `run:read`, `artifact:read` and `artifact:write` in
addition to its existing public-tool permissions. The tracked staging profile
selects these permissions explicitly; local and production defaults are unchanged.
The service token alone still cannot read another account's artifacts: private
tools also validate the separate owned Run capability.

The 2026-10-29 diagnostic check found these three permissions missing in both the
web process and active AI worker. The affected attempt was never dispatched and
charged zero credits; it predates detailed failure reasons, so the exact historical
cause is not recorded. The permission correction is prepared, not evidence of live
installation. Apply the matching protected host profile/control bundle before
release under [operator reporting](deployment.md#publication-and-operator-intervention),
then refresh Dify's MCP tool catalog. Confirm no missing permissions in both web
and the active worker before restarting one failed Run as a new attempt. Preserve
the original attempt and accounting; do not retry every failed Run automatically.

## Add and update tools

The registry is in `src/lib/server/mcp/tools.ts`; transport and execution boundaries
are in `handler.ts` alongside it. Keep all handlers under server-only modules.

To add a read-only `get_catalog_item_v1` tool:

1. Implement a server service accepting a validated item ID and authorized actor
   context. Return an explicit DTO, never a database document or environment map.
2. Add a registry entry with a unique stable name, precise description, strict Zod
   object input/output schemas, required permission, and async handler. Call the
   service directly and propagate `context.signal`. Register operation-specific permissions and write annotations for mutations;
   annotations describe behavior, not authorization.
3. Add the permission to the configuration allowlist. Grant it explicitly to
   intended client entries; never give new tools implicit access through wildcards.
4. Test valid results, invalid arguments, denied discovery/direct invocation,
   result validation/size, cancellation, and safe failures. Increment catalog
   version. Do not add the example above without a real feature requirement.
5. Deploy, refresh Dify's catalog, then add/update affected workflow nodes and
   publish. Discovery refresh does not rewrite workflows or enable agent tools.

On staging both Dify steps have console API calls (Dify 1.17.1, found by the #64 loop
probe on 2026-12-12), so neither needs the Dify UI:

- **Refresh the catalog:** `node scripts/dify/refresh-mcp.mjs --apply` calls
  `GET /console/api/workspaces/current/tool-provider/mcp/update/<provider UUID>` and
  prints the tools added, removed and changed. The UUID is listed by
  `/workspaces/current/tool-providers?type=mcp`; the MCP-only list shows the server
  identifier in its place. Without `--apply` it only lists the tools.
- **Bring a workflow tool back in step** after its child app gained or lost an input
  and was published (Dify then reports the tool `synced: false`):
  `node scripts/dify/publish-specialists.mjs <service>` publishes the specialist and
  re-saves its tool through `POST /workspaces/current/tool-provider/workflow/update`
  with its current parameters, and prints whether it now reports `synced: true`.

Both have been exercised: the resync on the loop probe's child app, and the catalog
refresh at checkpoint 0 of the [responsiveness plan](features/booklet-generation/responsiveness-plan.md).

The other staging Dify scripts are in `scripts/dify/`: `sync-draft.mjs` (Manager
draft), `sync-specialist.mjs`, `loop-probe.mjs` and
`decide-score.mjs` (replays the decide corpus on the replay app "Unitale decide replay
[staging]" and scores it with `decide-scoring.mjs`; every call counts against the
approved cap in `output/decide-replay-ledger.json`; `--models`, `--dry-run` and
`--rescore` make no model call). They read the management key from
`~/.config/unitale/unitale/staging` and print no key.

Keep compatible additions under the same tool name. For required parameter
changes, renamed fields, or incompatible result/behavior changes, add a `_v2`
tool and retain `_v1` until consumers migrate. Roll back by restoring the earlier
deployment while preserving old contracts. Remove tools only after confirming
their consumers have migrated. Stateless v1 does not push catalog-change events;
refresh is an explicit operator step.

Private tools use verified Run authorization and operation-specific services;
never trust a model-supplied UID or Run ID. New writes must include transactional
idempotency, ownership, approval and durable operation evidence.
OAuth, arbitrary remote plugins, and an admin catalog are outside this version.

A Run-scoped tool must stay usable for the whole provider run, not only its first
stream. The AI worker follows a Dify run in bounded 120-second stream attempts and
marks the job `unknown` between them while the run continues. `authorizedRun`
admits that state. A project check that also requires the job to be `running` or
`paused` refuses every call after about two minutes. Booklet v2 uses
`isLiveManagerJob` for this (staging #21, PR #53). Test any new Run-scoped write with
the job set to `unknown`.

A tool's failure reaches Dify as "Tool execution failed. Request ID: …". When the cause
is one of the application's fixed refusals (an `AppError` with HTTP 400, 404, 409 or 422)
or a schema error, the handler appends ". Reason: <message>": the fixed message, or up to
five argument paths with their schema messages. It never includes argument values (key
names from the request may appear). A booklet index conflict names the identity the
owner's production already stores (subject or artifact ID, kind, label, `pageRole`), so
the Manager can repeat it exactly. The handler drops a reason that contains the Run context. A calling workflow can then correct its
request (#64). Other failures and timeouts carry no reason. The handler logs the request
ID and outcome but not the cause; for those, reproduce the call in a test or read the
owning Run's record.

### Workflow prompts and tool contracts

This section is guidance for derived projects that author LLM workflows; the template ships
no prompt-size test or decision replay corpus. Principles are in the Handbook's
[workflow prompts and tool contracts](https://github.com/Uniwares-LTD/handbook/blob/main/docs/guidance/engineering.md#workflow-prompts-and-tool-contracts).
For Dify and these tools:

- State every argument shape, allowed value and identifier rule a tool validates in the
  prompt of the node that calls it, and change the prompt in the same change as the tool
  schema. Test that the prompt states it, and that its action list equals the registry's.
- Dify reports an MCP tool error as a successful node with an empty `data` array, so the
  workflow must detect a refusal. Refusal messages start with what to do, carry no request
  values, and a reply without the result wrapper is never success.
- Keep the application the source of identifiers, hashes and derived fields; do not make
  the model send a value the server can compute or look up from IDs it already holds.
- Pin the prompt's size cap and required phrases in tests, and replay a recorded decision
  corpus before publishing a changed prompt. A replay calls the provider: it needs the
  owner's approval and stays outside the application's Run accounting.
- Never repeat paid provider work: a retry or recovery reuses the stored result.

## Operations, verification and troubleshooting

`npm run test:mcp` uses the official client over a local HTTP fixture, synthetic
credentials, and no paid providers. The tests also run with `test:accounts`.
Run affected tests, `typecheck`, lint and build after SDK or tool changes. Review
official SDK release notes and verify negotiation against your installed Dify
version before updating the pinned dependency. Test across deployment replicas;
no in-memory session affinity should be required.

Runtime events `mcp-request` and `mcp-tool` use the existing logging infrastructure
and 30-day retention. Metadata is limited to safe identifiers, outcome, status,
duration and generated request ID. Headers, arguments, returned content and raw
exceptions are excluded. Tool failures can have HTTP 200 with MCP `isError`;
inspect `mcp-tool` outcome as well as HTTP status. Logging failures remain advisory.

An `mcp-tool` record also carries `phases`, in milliseconds: `authorize` (the Run
capability and Firebase account check), `accountCheck` (only the Firebase lookups inside
`authorize`, summed; absent when the 5-minute cache answered), `scope` (a booklet tool's ownership transaction) and `scopeRead` (its reads alone, so
`scope` minus `scopeRead` is the transaction's setup),
the booklet context sections (each recorded when it ends: `suite`, `facts`, `preflight`,
`corrections`, `review` for the focused revision, acceptance and whole-book reviews,
`usage`, `costs` and `bounds`; `suiteRead` and `boundsEvents` time the stored-policy read inside `suite` (with its check; about 0 ms when the exchange transaction has already read it) and the Run-event count inside `bounds`; `resultWait` is a brief context waiting for a specialist result; `retain` is the exchange storing a drawn picture's original before its transaction: download, checks and the object store put), and `run` (the whole tool call after authorization, so it includes `scope` and the context sections). Phases
overlap and need not add up to `durationMs`. `run` is recorded only when the tool
returns. In a timed-out call the record keeps only the phases that had finished, so the
first missing phase shows where the time went; with no `phases` at all, authorization
itself had not finished (#64). The exchange adds step timers (#64 R2): `transaction`
(all attempts and the commit), `transactions` (a count), `begin`, `dispatch`, `save`,
`assess`, `accept`, `ask` and `effects` (its repository actions), `refresh` (production
rereads), `close` (the closing write), `finish` (the reply's context after the commit)
and `chainSteps` (a count); `transaction` contains the action timers and `refresh` and
`close`. Every call also carries `dbCommands`, `dbMs` and `dbKiB`:
the database commands it sent, their summed time and their reply size. A timed-out call
is followed by a second record with outcome `late` and the full timings once its work
ends, because the MCP timeout answers without stopping it. Diagnostics `reports.search` and
`reports.get` return `toolName`, `outcome` and `phases` for runtime records; match a
Dify tool's `Request ID` to the record's `requestId`. Booklet v2 tools reuse the
handler's Run authorization instead of repeating its Firebase account check.

A Run's account check asks Firebase whether the owner's account still exists, is enabled
and verified, and was not signed out everywhere after the Run was authorized. For MCP tool
calls each process (web and worker separately) reuses that Firebase answer per account for
up to five minutes, and a lookup slower than three seconds fails the call closed (#64): a
Google round trip on every tool call used up the tool limit. A change made only in
Firebase, including the app's own sign-out, therefore reaches running Run tools within five
minutes. Job admission, resume and automatic answers look the account up fresh.
Application suspension is read from the database on every call and still applies at once.

| Symptom                      | Check                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| 404                          | MCP_ENABLED and whether the web process restarted.                                 |
| 401                          | Separate MCP credential, exact Bearer header, rotation and current process config. |
| 403                          | Host/Origin allowlist and reverse-proxy Host preservation.                         |
| Missing tool / unknown tool  | Client permissions, deployed registry, Dify catalog refresh.                       |
| 405 on GET                   | Use Streamable HTTP POST; legacy SSE is unsupported.                               |
| Protocol error               | Client protocol compatibility and JSON/Accept headers; use the official client.    |
| 413 / bounded-output failure | Request/result size; return a smaller DTO.                                         |
| Timeout                      | Handler cancellation, dependency timeout, network path and correlated logs.        |
| Queued AI job                | Check AI worker independently; MCP does not dispatch the original job.             |

Rotate by adding a new client ID/token with the same permissions, restart all web
replicas, update Dify's credential, verify it, then remove the old entry and restart
again. Removal revokes subsequent requests; an already executing read may finish.
Emergency disable uses `MCP_ENABLED=false` and restarts all replicas. Tokens and
deployment URLs must not be copied into downstream template repositories.

The Unibase starter exercised a live Dify MCP read through an authenticated
temporary tunnel, then Human Input continuation and a native text result.
Temporary tunnels depend on their local proxy and tunnel processes. Expose only
`/api/mcp`; all other paths must return 404. Use a stable reachable endpoint for
ongoing use. General deployment/plugin acceptance remains installation-specific.

Cloudflare Tunnel requires outbound port 7844: UDP for QUIC or TCP for HTTP/2.
If QUIC disconnects repeatedly, test `--protocol http2`; TCP connectivity must
still pass. Cloudflare API access over HTTPS port 443 does not prove tunnel edge
connectivity. Check cloudflared's startup connectivity results before updating a
Dify provider URL; keep the same authenticated MCP-only proxy behind the tunnel.
With the locally verified cloudflared 2026.10.0 client, connectivity prechecks can
abort an explicitly selected QUIC connection because TCP/HTTP2 is blocked, even
when the UDP check succeeds. In that situation, `--protocol quic --no-prechecks`
was verified to establish a real QUIC connection. Require the subsequent
`Registered tunnel connection` log, authenticated public MCP checks and successful
Dify tool refresh before switching provider URLs. A generated quick-tunnel URL
alone is insufficient evidence. Keep the tunnel process running during Runs;
quick-tunnel addresses can change after restart.

A running process and an old registration log do not prove current connectivity.
If current reconnect attempts report `Unauthorized: Tunnel not found`, the quick
tunnel is no longer usable. Restart that tunnel, verify the new public endpoint
and refresh the existing Dify providers before starting another Run. Preserve
in-flight Run identities; a tunnel outage does not prove execution stopped.

When updating an existing Dify MCP connection, preserve its provider UUID, server
identifier, credentials and settings. Management responses mask the endpoint path;
verify the saved host and actual tool discovery rather than comparing the masked
display URL byte-for-byte. Distinct providers require distinct URLs in Dify. A
local MCP-only proxy may allow explicit connection-label query values while
forwarding only the authenticated `/api/mcp` endpoint. Verify unknown paths remain
404 and unauthenticated MCP requests remain 401.
See [Cloudflare tunnel firewall requirements](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/).

References: [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk),
[Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http),
[Dify tool configuration](https://docs.dify.ai/en/cloud/use-dify/workspace/tools).

## Private Run and artifact tools

Catalog 1.2.0 adds `get_run_context_v1` (`run:read`), `read_artifact_v1`
(`artifact:read`), and `save_artifact_draft_v1` / `approve_artifact_v1`
(`artifact:write`). Explicit grants are required; public-only clients retain their
previous catalog. Writes use the same request/output/time bounds and cancellation
signal, and their discovery annotations reflect mutation behavior.

Catalog 1.2.1 returns `draftText` from `read_artifact_v1`, alongside `artifactId`,
`title` and `revision`. Artifact storage and the draft-save input still use `text`.
Dify reserves the top-level structured tool output names `text`, `json` and
`files`; use other field names or nest those values. After changing a tool output
schema, restart the web server if it uses a production build and refresh the MCP
provider's tools in Dify. Existing sample graph bindings use `read.json` and its
revision, so this correction does not require republishing the workflow.

Set `RUN_MCP_CLIENT_ID` (default `dify`) to the dedicated trusted Dify client. Run
capabilities use the existing encryption-secret configuration, with a separate
HKDF purpose. Enable the same MCP permissions/configuration on the web and worker
processes. Provision indexes before use; `runCapabilities.jobId` is unique.

New workflows opt in with required text Start input `context`. Bind it directly
as a variable to private tools' `runContext` argument. Registration hides this
system field from user controls and rejects using it in other nodes/arguments.
No workflow graphs are rewritten. This bearer capability is visible to trusted
Dify execution storage and must stay out of LLM prompts and shared DSL/log exports;
Dify does not automatically forward an authenticated Unibase Run identity.

Registration treats `context` as private when the graph calls private MCP tools,
so ordinary/public persona context keeps its normal meaning. Each registration
snapshots `contextInputName`; older `unibase_context` publications remain valid,
and accepted snapshots with only `contextInput: true` continue using that legacy
name. The worker injects only the snapshot's selected name. Public history,
idempotency/restart inputs and persona context exclude the private field by that
same name. Rename an existing Dify graph explicitly and re-register it; no
published graphs or accepted Runs are migrated automatically.

Each request needs both the service credential and capability. The capability
resolves the accepted attempt, verified user, allowed client/operations, optional
artifact and deadline. Cancelled/terminal/expired or currently unauthorized access
fails closed; pause and human takeover retain the owned context. Tools return
bounded allowlisted context and entity DTOs, never database documents or tokens.

Draft saves use `operationKey`, `expectedRevision` and bounded text. Approval uses
`operationKey`, revision and content hash; a persisted matching decision must be
submitted with the required action. Human-only approvals reject persona sources.
In `raw-v1`, a submitted persona `continue` may supply approval evidence after the
workflow's prompted interpretation. Its recorded persona ID/revision must match
the accepted snapshot and the approval must permit personas. Raw human text does
not supply approval evidence: a User must click the explicit approval action.
Transactional `productOperations` records make identical retries return the first
result and reject changed payloads. A timeout cannot undo a committed save; callers
retry the same operation key to reconcile it. No arbitrary URL/image fetch or raw
query endpoint is added.

## Project selection and shared limits

MCP is an optional project module and remains runtime-disabled until configured.
Application-mode projects omit synthetic reference/catalog/quote tools and artifact
example tools. Example mode makes them available only under their explicit grants.
Run tools still require owned Run capabilities; service credentials never confer
end-user ownership. Registered clients share Redis-backed request limits scoped to
project/environment/client. Exceeded limits return 429 with Retry-After; Redis
failure returns a safe 503. The environment catalog and deployment validation use
the same strictly named `MCP_TOKEN_*` credentials and Run client selection.

## Unitale booklet catalog (T17)

Checkpoint 09 now adds versioned project tools alongside the v1 catalog:
`booklet_checkpoint_v2`, atomic fence refresh through `booklet_lease_v2`, and
specialist registration and guarded text/image/preparation dispatch
through `booklet_begin_work_v2`. Registration accepts sources cited without `content`
and an omitted `requestHash`: it fills content from the stored revisions, derives the
hash and returns the completed `childRequest` for dispatch. A read-only `recall` returns
that stored request again for registered, undispatched work. Outside an exchange it
refuses a Quality Reviewer request whose `constraints.checks` is other than 1: only the
exchange asks for a picture's request check (#64, checkpoint 6).
Only a request check that asks for repair discards the picture, and only below the cap of
two discards a booklet; a blocked or inconclusive request check is recorded and goes back to
the Manager without a discard.
Registration also completes what a caller leaves out, unless the caller sent its own
`requestHash`: `references` defaults to `[]` and `constraints` to `{}`; `concept` and
`outline` get `maxCharacters` and `maxLocations` (since #251, so the story plans no more
than the book can hold), `cast` gets `maxCharacters`, `locations` gets `maxLocations` and
`paginate` gets `canvas`, `direction`, `storyPages`, `includeCover` and `maxPanelsPerPage`
from the stored creative configuration (supplied values win); `references[].bytes` come from
the stored originals; and a review's `targets` default to its `items[].input.targetIds`. It
refuses a `compose` without `items[].input.pageIds` and a `character_spec` or
`location_spec` without `items[].input.descriptionRevisionId`, naming the missing input.
Each accepts private `runContext` plus a bounded JSON-string `request` and returns
an explicit `result` object. They require an owned native v2 Manager Run and its current
prepaid workflow/job binding, use atomic version/fence checks and leave no lease across
calls. A Run between the worker's stream attempts (`unknown` with a provider run ID
and a last observed running or paused execution) still counts as owned and live. The
Manager does not use `booklet_lease_v2`; every write carries its own fence. Exact retries replay existing receipts. Initial atomic checkpoints accept fence
zero. The core catalog version is unchanged; these project-extension contracts are
versioned in their names. Dispatch accepts registered creative text, image generation,
all six review modes and unpaid preparation with bounded owned original references. Paid work checks
configured suite, ownership, funding, locks, attempts, reported cost and native execution
bounds; unpaid preparation uses the same durable dispatch and native-result retention, except that
inside an exchange the app computes a picture's Prepare itself (see Pictures below).
Image-request review must match an exact retained preparation, including target, source
tuples and ordered original identities; image generation uses that same retained
preparation guard. Context separates text (`canDispatch`) and image (`canDispatchImage`)
call eligibility; while pictures cannot be drawn, `usage.imageReason` names why
(`ai_modes_unavailable` or `production_usage_bound_reached`) and a picture's `usage_gate`
pause carries it, so the page shows the book-limit message instead of offering a Continue
that meets the same limit. At that message the creator can finish the book as it is. That
is an application command, not an MCP tool, and the Manager never sees it
([finishing as is](features/booklet-generation/prelaunch-decisions.md#finishing-as-is-at-the-book-limit-pause)). All six assessment modes, original retention/publication,
corrective generation and revalidation are locally verified. Whole-book inputs bind
the selected immutable manifest and actual page-image sources/originals. Registered
Generate work summaries expose exact preflight facts outside the recent assessment
preview; correction finding lineage is verified at registration. The acceptance
gateway records the current Manager's exact owned revision/source/original selection
with admission, lock, funding and evidence checks. It grants no human or quality
authority. `booklet_record_acceptance_v2` takes
`{revisionId,contentHash,targetIds,assetIds,sources?,evidence?,fence}`: omitted `sources`
are the revision's own (supplied ones must equal them) and omitted `evidence` is the
latest complete passing assessment that cites the revision, if any.
The bounded reader supports owned `acceptance` records. `request_human`
retains a current-target raw-v1 presentation in its existing mutation receipt;
`read_document` kind `human_response` correlates authenticated Run answers by
original attempt, native node and exact presentation. Unknown/mismatched answers
stay pending; changed targets are stale. Text the owner sent on Continue after the
question expired is returned as `submitted` with `late: true`. Existing Run submission provides first-wins.
Manager manifest publication/revalidation now binds immutable page-image sources
and exact original attachments, without a provider call or automatic completion.
Creative text/images retain their producer and financial guards. `booklet_complete_v2`
accepts `{manifestRevisionId,fence}` and validates the selected immutable manifest,
accepted dependencies, purchased structure and original bytes without an app quality
gate. Context exposes exact-revision full-history `manifestReview` coverage counts
for Manager's whole-book acceptance/completion policy. Native Run termination remains
separate. For a selected non-manifest revision, context exposes `acceptanceReview`
from exact individual or grouped owned passing evidence outside the recent preview.
Unchanged revalidation may retain an older body's review: `reviewedRevisionId`
identifies that body, while Manager decides whether replacement context needs review.
Identical content alone cannot borrow another revision's assessment. Context also
lists the indexed subjects as `index` (ID, kind, label, page role and each artifact's
ID, kind and current/accepted revision IDs, within 8 KiB as the Manager is shown them,
without the revision IDs; `indexComplete` is false when it is cut short), so the Manager sees an artifact it indexed before any revision
exists and need not re-read the production to recall it. When context
reports an already completed production, native Manager facts/gate/finish return its
committed outcome without another reasoning call; checkpoint intent alone cannot do so.
The existing AI worker's booklet extension now checks one due unresolved work record
per cycle, including after its parent terminates. Short per-work claims fence readback;
successful active reads preserve the cumulative failed-read count. Failed status reads
use the production's non-paid retry allowance and the Run's bounded backoff/deadline;
credential/identity failures stop automatic checking. Exhaustion leaves liability
unresolved and does not authorize paid retry. Each check retains fixed-code trace
evidence; owned work reads expose next-check time/count/reason without claim tokens.
This local worker integration does not prove live Dify result availability.
An authenticated application control can call `bookletRepositoryV2.authorizeRetry`
with `{callId,key}` after the latest confirmed retriable failure exhausts its automatic
allowance. Existing receipts/audit events deduplicate and log the one-attempt grant;
registration consumes it atomically without resetting retry/correction counters.
Context exposes the ordinal/authorization flag and owned work reads expose the grant
timestamp/consuming call, omitting the click key. This method is not an MCP tool and
Manager cannot grant retries. Its creator control remains checkpoint 10 work.
Confirmed retriable failures persist `retryNotBefore`, derived from the originating
Run's backoff snapshot and retry ordinal; trusted retry-after is capped by that same
maximum. Registered retries inherit the stored time. Context/owned reads expose ISO
timing and context's `dispatchReady` flag; both native and application guards deny
early dispatch. The native `wait {callId}` action uses the fixed application-owned
`retry-wait` Human Input node. The existing worker resumes the same execution after
checking registered work, eligibility, ownership and exact presentation. It does not
notify the creator or grant/dispatch work. Invalid presentation is logged with a fixed
code and left unresolved. No production lease or reasoning poll spans the wait.
Unclassified native failures still deterministically stop for reconciliation; actual
provider stage evidence remains unproved and does not authorize replay.
The candidate execution switch stays disabled.
No Dify binding, credential, shared provider or live configuration changes are included.
`booklet_sources_v2` verifies owned immutable source tuples and requested original
identities, returning `{references:[{assetId,sha256,bytes}]}` plus ordered native MCP
image blocks. Binary carriers are excluded from JSON. Every image is read with owned
byte/hash verification; derivatives, changed identities and foreign assets fail.
References have a maximum of 16 entries and an 8 MiB aggregate transfer allowance;
capacity failure never drops references or resizes originals. See the handoff's
existing MCP-limit configuration for base64/response capacity. Actual Dify conversion
of these blocks into native files remains checkpoint 12 evidence.
`booklet_retain_original_v2` accepts `{callId,outputKey,nativeFile?,fence}` and returns
`{asset:{id,sha256,bytes,mime,width,height,...},fence}`. It matches the exact observed
Generate output (an omitted `nativeFile` means the file observed for that output; a
supplied one must still equal it), refreshes the mutation fence with a replay receipt, and uses the existing
restricted first-party downloader (8 MiB) and verified original-media store. Stored
receipt replays perform no download. Canvas/format changes, forged files and unobserved
outputs fail. It makes no generation call. Expired native URLs remain an explicit
unresolved retention gap; no redispatch or provider renewal machinery is added.
`booklet_record_assessment_v2` accepts `{assessment,executionLocator:{runId,nodeId:"child-quality-reviewer",executionId},fence}`,
or the short form `{callId,itemId?,fence}` naming the retained Reviewer work: the app then
takes the assessment and its execution locator from that work (`itemId` only when the work
reviewed several items). Both forms record the same assessment and replay the same receipt.
It derives policy/Reviewer identities from the originating Run's server configuration,
matches an exact retained native proposal, and returns `{assessmentId,complete,fence}`
through the existing atomic receipt path. It cannot fabricate execution or coverage.
For a review with `constraints.checks: 2` it records a passing assessment only when both
items passed (#64, checkpoint 6).
Issue 59's AI test modes (local only; D1-D12 decided on 2026-12-03) extend four of these tools.
`booklet_context_v2` also accepts optional `brief: true`, which returns only
`{productionId,version,state,checkpointVersion,checkpoint,fence,brief,work}` with `work`
holding the pending call's row (for the turn after a write). The workflow asks as soon
as a specialist node ends, while the worker records that result from the Run stream
later, or not at all between stream attempts. So while the pending action is that
specialist and its row is `dispatching` without a result, the call polls the row and,
after 1 second, starts one read of the node result from the provider in the background
(the same readback as `booklet_reconcile_work_v2`). It answers when the row has a result
or after at most 7 seconds, then returning the row unchanged with
`resultAvailable: false`. The wait stops when the request is aborted and is recorded as
phase `resultWait`; the readback's own outcome is not logged. This is the one case where
this read tool retains data: the result is the provider's own, for the caller's owned
Run, and identical to what the worker records. The wait is not tied to `mcp.timeoutMs`,
so keep that above about 9 seconds. The readback matters after a Run's first two minutes:
the worker then reconnects to the Run stream and replays its whole history before new
events, so it records results late. The readback reads the Run's node list, which is
several MiB for a long Run (limit 16 MiB). A readback that finds nothing is tried once
more at 3.5 seconds, and each runs on its own 20-second limit, so a result that lands
after the call returns still serves the next turn. It also accepts optional
`reviewOf: <revisionId>`, which selects the revision `acceptanceReview` describes instead
of the last saved one.
`booklet_context_v2` and `booklet_begin_work_v2` dispatch accept an optional
`aiModeProtocol: 1`. Context then also returns `aiModes`. When a call must be simulated,
dispatch saves and returns `{status:"succeeded",simulated:true,result}` instead of
`dispatching`, and the caller must not run the specialist. A caller without the protocol
is refused before anything is saved. Manager package 0.3.0 (revision 29) sent it;
package 0.4.0 (registered on staging as revision 31) calls `booklet_exchange_v2`,
which sends it itself. Earlier Managers before revision 29 do not send it, and earlier
app releases reject the field.
`booklet_retain_original_v2` takes no `nativeFile` for a simulated output and draws a
labelled placeholder. A simulated review uses
`executionLocator:{simulatedCallId}`. Real calls keep their existing rules and responses.
`booklet_record_evidence_v2` accepts `{key,content}` and returns `{id,sha256,bytes,kind:"trace"}`.
It retains redacted diagnostic JSON (at most 1 MiB) in the existing execution-evidence
store, keyed by production, Run and key. An exact retry returns the same receipt; other
redacted content under the same key conflicts. It changes no fence and cannot supply
producer, usage, quality or approval evidence. Like v1 diagnostics, records stay held by
their operation and are not removed by raw-log retention.
`booklet_read_document_v2` additionally exposes owned production/checkpoint/revision/work/assessment DTOs
under `extension:booklets:read`. Its existing `{kind,id,cursor?}` request returns whole
small JSON values or bounded typed sections, array pages and decoded text fragments.
Each response identifies its path, hash and completeness; cursors reject changed or
different documents. Follow child and page cursors without decoding them. No base64
content reconstruction is required. Artifact history reads return at most 20 metadata
items with an initial ordinal snapshot; later appends require a fresh read and bodies
are fetched separately by immutable revision ID. `acceptance_history`, `human_history`
and `execution_history` use the production ID; `production_history` uses its booklet ID.
These metadata pages include at most 20 items within the response byte bound. Their
cursors bind ownership, query, production version and inventory count; changes require
a fresh read. Follow acceptance/human/execution document references for bounded bodies.
Execution DTOs expose status, identities, timestamps and reported usage, excluding
inputs, outputs, credentials and private configuration. Production history includes
same-book v1/v2 metadata labelled by document version; it grants no cross-production
body access. These reads share the same private native Manager and prepaid binding checks.
`booklet_transfer_v2` reuses bounded staging with server-selected v2 ownership. Its
request is `{action:"open",key,kind,bytes,sha256}` or
`{action:"part",transferId,index,data}`. Parts use the returned decoded chunk size and
canonical base64. Changed metadata/bytes, incomplete payloads and private context
spanning adjacent chunks are rejected. This stores bytes only; it does not publish a
revision, authorize generation or alter the production fence. Existing v1 callers
retain strict v1 ownership. Work reads also expose retained meaningful request and
observed result bodies through the existing typed paging protocol.
`booklet_reconcile_work_v2` accepts `{callId,executionLocator?}`. An optional locator
contains the stored parent Manager's native `runId`, plus optional `nodeId` and
`executionId` to constrain its child-node tracing. It cannot select a provider/app;
changed run/node identities fail. The app derives the authoritative parent from work,
retrieves that execution and verifies its accepted workflow before retaining matching
child observations. Known results and undispatched registrations need no provider call.
A specialist node that ended `failed` or `exception` is recorded as work `failed` with a
redacted `failureReason` of at most 300 characters (links and long tokens removed), so
reconciliation answers at once instead of leaving the row `dispatching`. It is `retryable`
while the stored retry policy for its category allows, and a retry is a new registration
with a new callId; a failed earlier attempt needs no correction metadata. The app decides what
is a retry (staging 2026-12-21): the same request as failed, retryable work is its retry, and
`retryOf` is stored as that work's callId whatever the Manager sent; a changed request is new
work, with `retryOf` dropped. When `retryOf` names failed text work that returned a result, and
the request differs from it only in `sources`, the exchange uses that work's own sources if all
are still current: the Manager is not shown them (#251). Context `work[]` rows name their retry
in `retriedAs`. Context `work[]`
rows and the reconcile summary both carry `failureReason`. A specialist that only asked for
input made nothing and is stored as `partial`; its context `work[]` row carries
`needs_input: {proposals: 0, limitations}` (three reasons of at most 200 characters), so the
Manager still knows it may send that work again after the creator's answer, when
`latest.result` is gone (#251). Any other `partial` row with items that made nothing names
them in `unmade`: their `targetIds`, `status` and `limitations` (`needs_input`) or
`failureReason` (`failed`), at most 200 characters each and about 600 together. A target
leaves `unmade` once it has a newer version or a newer result. A `failed` item of text work
that has no version yet also carries `recovery`, "Send only this item again as new work", because a `partial` row has no retry
and the item has no result to correct (#251, staging 2026-12-27). The app takes it as a first
attempt, without correction metadata, while the item has failed beside a made one no more often
than `retryPolicy` allows; after that `recovery` is left out and the request is refused. The same request sent again
unchanged is still refused, and the refusal says to ask the creator, not to read a result.
Story, art and review
requests the Manager sends are filled with the answer that arrives in the same exchange (a review the app starts itself reads the stored answers, so it has that one from the next exchange), so work sent again on an
answered question carries it in `constraints.creatorAnswers` and is new work. An answer given
with a button is sent as the option's words, never its ID. Words typed on an approval or a style choice are
sent the same way, with its subject or prompt as the question (#271).
A dispatch its Run never started is released the same way (#64): when the worker's
readback finds the parent execution ended, the row never started and every node of its
service in the trace recorded on another row, it reads once more, and on the second such
readback records the row `failed` with reason `child_not_started`. This covers an exchange
whose reply step failed or paused after the dispatch committed, so the Manager never ran
the child. The trace must show at least one node, so a trace not yet loaded is not taken
for an empty one. A node the trace has that no row records counts as this row's start. The
released row counts as one attempt under the retry policy, as any failed dispatch does.
Replies expose status, result availability and a typed work-document locator; they
do not copy large bodies into the Manager checkpoint. Missing/uncertain evidence never
grants safe replay. This is non-paid readback, not automatic worker recovery or cost
settlement. The native transport is locally tested with deterministic readback only.
`booklet_index_v2` atomically registers subject/artifact entries, returns stable ID maps
and an advanced fence, and reuses matching entries without changing their revision
pointers. Purchased capacity and one responsibility per subject are enforced. Changed
identity metadata/reparenting and invalid batches fail without partial index writes.
`booklet_save_revision_v2` publishes retained text proposals or selected observed originals. Its
arguments are `{artifactId,content,sources?,assets?,evidence?,mutationKey?,fence}`. Prefer
`content:{callId,itemId?,proposalIndex?}` to select a retained successful proposal;
no creative text is copied through the model. With `content:{callId}` the omitted fields
are derived: sources from the work's cited sources, assets empty, evidence from the
work's own execution and a mutation key from artifact, call, item and index. Without
`proposalIndex` the app picks the one proposal of that work (or item) matching the
artifact's subject and kind, and refuses naming `content.itemId` or
`content.proposalIndex` when several match. Typed content or `{transferId}` containing
a complete revision JSON payload is also accepted and must match the retained proposal.
The server derives producer/Run provenance, checks the current prepaid Manager, funding,
target scope, evidence, locks and product limits, then atomically advances the pointer.
Replies contain actual revision/hash/fence identities. Cast/location roster deltas merge
structurally while preserving the other kind and their previous-roster source lineage.
For images supply `content:{kind:"reference"|"page-image",asset:{assetId,sha256}}`
and exactly that single identity in `assets`, using the originating Generate evidence
and sources. Each original/artifact publishes once; other returned originals can have
separate candidate revisions without another generation. Revalidation accepts
`revalidatedFrom` with unchanged assets, replacement sources and retained producer
or exact-context review evidence; content can be omitted for server-side reuse.
It writes immutable lineage and grants no acceptance or new provider dispatch.
Manager acceptance and selected-manifest structural completion are locally implemented
and fixture-tested; actual target acceptance remains pending at checkpoint 12.

The `booklets` server extension registers these private v1 tools on the existing
`/api/mcp`. One service credential with `extension:booklets:read` and
`extension:booklets:write` covers the catalog. Each invocation also requires the
automatically injected `runContext`; it is not a second operator-managed credential.
The accepted capability must allow that tool. The server derives account, production,
order, workflow and Run attempt identities; callers cannot override them. Only an
active, owned booklet orchestrator Run without a persona can use these tools.
No browser upload route, parallel REST tools, provider dispatch or production
workflow registration is introduced.

| Tool (all prefixed `booklet_`, suffixed `_v1`) | Behavior                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `context`                                      | Small production/version/lease summary                                                                       |
| `read_document`                                | Hash-bound JSON or original-image chunks for production, revision, operation, review form, evidence or asset |
| `lease`                                        | Acquire, renew or release a versioned mutation lease owned by this Run attempt                               |
| `index`                                        | Add stable subjects and embedded artifact responsibilities                                                   |
| `begin_generation`                             | Authorize an image operation and enforce stage locks and source prerequisites                                |
| `transfer`                                     | Open immutable metadata or send one base64 chunk                                                             |
| `retain_original`                              | Verify and retain an uploaded generated original for its authorized operation                                |
| `save_revision`                                | Validate transferred typed content and atomically append a revision/advance its pointer                      |
| `request_review`                               | Prepare exact-revision Human Input; retrieve the unchanged form with `read_document`                         |
| `apply_decision`                               | Apply an existing authenticated human answer; never manufacture one                                          |
| `record_evidence`                              | Retain redacted diagnostics, without provider-measurement authority                                          |
| `record_quality`                               | Apply trusted measured reviewer evidence under a server-owned publication binding                            |
| `sources`                                      | Hash-bound JSON chunks describing exact original/source identities for generation or review                  |
| `reconcile_generation`                         | Inspect trusted execution evidence to resolve an existing operation, without replay                          |
| `complete`                                     | Verify the accepted manifest, required quality and original bytes                                            |

`context`, `read_document` and `sources` require read permission; the others require
write permission. Results use `result`, except chunk reads, whose structured output
contains `sha256`, `bytes`, `offset`, `nextOffset` and base64 `data`. Transfer chunks
carry at most 8 KiB of decoded bytes. Start reads at offset zero and use the returned
hash on subsequent chunks; changed documents fail explicitly. Read a revision to get
its content and each original separately after resolving source identities. These
responses fit the default MCP bounds, including text fallback; smaller administrator
limits can reject them explicitly. There is no content truncation.

Original-image chunk reads reuse verified immutable bytes in a process-local cache
shared by Mongo client and isolated by database/asset/hash/storage identity. It holds
at most 64 MiB and 32 entries, with 60-second idle expiry and least-recently-used
eviction. A cold read verifies the full original once; subsequent chunks avoid full
storage downloads and hashing. Every request still checks account, ownership and
deletion before and after accessing bytes. Replicas and expired/evicted entries
independently reverify storage; cached bytes never cache authorization.

Upload metadata specifies a stable key, kind, byte count and SHA-256. Images are
bounded at 64 MiB, revision JSON at 4 MiB and diagnostic JSON at 1 MiB. The final
media/repository validators may reject tighter pixel, BSON or package limits.
Each production also has a transactionally reserved cumulative transfer budget:
64 MiB per allowed image call plus 4 MiB per allowed text call. Failed or abandoned
reservations remain counted; reuse the original key and chunks after interruption.
Parts are removed from storage once a call has used them successfully; the identical
retry (same Run, tool and arguments) returns the saved result, kept small and without bytes.
Inside a booklet exchange nothing is removed until the exchange has committed: the
identical retry or the 2 hour expiry removes the parts later. Any other use of that transfer asks you to send the
parts again, which costs no new budget. Evidence parts follow the same release.
Active Run capabilities are rejected from transferred bytes, including across chunk
boundaries. Never send credentials or private context in creative/diagnostic payloads.

Creative writes supply stable mutation keys, expected production versions and lease
fences. Identical retries return the saved effect; changed payloads conflict. A
successful generation authorization is not permission to replay a provider request:
inspect its operation after uncertain outcomes. Diagnostic evidence is not a trusted
measurement and cannot approve a book or establish costs. Trusted adapters must
record per-call measurements and reviewer input/output evidence using the existing
execution service; the tools cannot create adapter/provider authority.

T19/T20 must provision a verified `bookletWorkflowPolicies` binding for the frozen
execution profile/revision and accepted orchestrator/configuration revision. Its
`reviewer {id, revision, publicationId}` is immutable operational configuration;
there is no MCP write tool or seeded default. Missing bindings fail closed. Only the
parent orchestrator receives the catalog/context; specialist and reviewer workflow
composition remains T18–T20. Existing private Start-input registration rules apply.

Migration `booklets:0003-mcp` adds indexes without changing existing records. The
[model guide](features/booklet-generation/model.md#t17-mcp-storage) describes private
staging and receipts. `npm run test:booklet-mcp` uses the real handler, fake identity
provider and disposable MongoDB replica set (cached test binary required), with no
secrets or paid calls. Live Dify acceptance remains T28.

### Booklet exchange (#64)

`booklet_exchange_v2` runs one Manager turn in one call and one booklet transaction.
Manager packages 0.4.0 and later call it (0.5.0 is the registered one); the other v2 tools are unchanged. It is in the v2 list, under `extension:booklets:write`, so the catalog
version stays the same. Refresh the Dify catalog when the package that uses it is
imported.

**Release status (2026-12-21):** staging carries the code of commit `461df449` (PR #265, promotion #266: the typed-change pause fixes, on top of `673d84ce`, which carries K1 to K11 on the app side). Described below as "since K9", "since K10" and "since K11", the batched text reviews, page references, several pictures per decision and the removal of upload parts after use (G17) are released. Manager package 0.6.0, which uses them, is live on staging (registered and provisioned by the owner, 2026-12-20, first with `673d84ce`; its prompt was revised inside 0.6.0 on 2026-12-21), and its paid replay was run; journey 5 drew four pictures in one prepare.

- **Input:** `{runContext, request, decision?, reason?, executionReady?}`. `request` is a
  JSON string of
  `{decision?: {actions, reason}, childResult?: {callId}, humanResponse?: {requestId, response?}, expectedVersion?, fence?}`;
  package 0.4.0 sends the `carry` of the previous reply there, and the decide node's
  `actions_json` and `reason` beside it as `decision` and `reason` (a request may not
  carry both). `executionReady` is the environment variable `execution_ready`: any value but
  `"true"` pauses before a decision; a call without it is not gated by it.
  There is no `contextContract` input (P2): the excerpted context below is the only one,
  so revision 31 no longer runs against this app. The answer itself is read from the app's record, not from `response`; a Run's first exchange
  takes a late answer to the open question.
  A Run's first exchange also takes up what the previous Run left (2026-12-19): a
  specialist result that was never read is read as if its `childResult` had arrived, and a
  drawn picture that was never stored is stored, or its row is marked failed as lost when
  its file is gone (the Run then pauses with `retention_failed`). An exchange that
  carries a decision after the creator's answer sets `humanInteraction.acted` on the
  checkpoint, so the context shows the answer as dealt with. The exchange also keeps the
  creator's last 6 plain answers, up to 6 pinned change-starting answers and every answer given after the oldest of those (18 and 14 KiB in all, the oldest dropped first but never the newest 6, so a change never outlives a newer answer) in `checkpoint.answered` (`{requestId, prompt, choices, labels?, text, id?, change?}`, cut to
  160 for prompts/labels, 200 for plain replies, and 500 for pinned change replies; `labels` are the chosen options' words, since #251; `id` is the question part's own ID, when it has one, since journey 5; `change: true` marks an answer that started a creator change so later plain questions do not evict it),
  recorded in the same write as the answer, so a later question does not erase them; the app only
  records them. A plain answer's entry also keeps the answered turn's hash (`turnHash`, a fingerprint
  of the filled turn parts) and the shown work's hash (`shownHash`, a fingerprint of the sorted
  revision IDs the filled parts show), which the Manager's view hides. A change the creator typed at a question is recorded
  by `startRevision` as `humanInteraction.change` (`{category, subjects}`) in the production
  save it already makes; the Manager reads it as the fact that the app started that change.
  A decision has 1 to 8 actions: `save_revision`, `index`, `request_human`,
  `record_acceptance`, `complete`, `service` (register and dispatch together, with
  `final`), `reconcile_work`, `wait` and `pause` (since K11 the app retains every
  picture itself: `retain_original`, which a 0.5.0 Manager may still send, is refused on
  its own with what to do, and the decision's other actions run; the tool remains). Each action takes
  the same fields as the tool it replaces, without `fence`. A specialist, question,
  wait or pause must be the last action.
- **Checks:** the app runs its own checks (`guard-v2.ts`, ported from revision 29's
  `guard` node with its messages), except
  that Generate needs no passing image-request review (D5). A `record_acceptance` needs a
  complete passing review of that exact revision and `complete` needs whole-book coverage
  of the current manifest (D14 as amended 2026-12-20). A `request_human` is refused when it
  repeats a question the creator answered (journey 5, 2026-12-20; the package's own "never repeat a
  question", never a choice of question, D22): while a plain answer is not yet acted on, a turn with
  the same question IDs (or, without one, the same prompt), kinds and ordered option IDs, wording
  and other parts aside; or, at any time, a turn whose filled parts equal an answered entry's
  `turnHash`, so nothing it shows has changed; or a question part whose `id` equals an answered
  entry's `id`, showing the same work (`shownHash`), while it still offers every option the creator
  chose there (a typed-text-only answer never blocks, and the same question showing changed work is
  asked). A change the app started at the
  question, an empty answer, an approval or a styles pick is never compared. The repeat after that refusal pauses
  (`app_refused`) as any repeated refusal does. A Prepare for a picture whose last
  attempt failed as lost is answered by drawing that picture again as a retry, when the
  preparation is the same task; `retryOf` and `callId` in the request are not needed. A
  retry (`retryOrdinal` above 0) keeps its correction key and is not counted against the
  correction allowance again. A review whose context pictures exceed 8 MiB is sent
  without its trailing context pictures that no item positions or pairs, and those
  pictures are no longer cited as sources of the review. Trimming stops at the first
  picture that is positioned or paired, so such a review can still be larger. The actions run in order;
  the first refusal keeps the actions before it and skips the rest. A refusal inside the
  review chain counts as one for the action that started it: the chain's earlier steps
  in that exchange roll back with it. A refused service is recorded under `begin_work`,
  as revision 29 records it, so its repeat checks apply.
- **Reply:** structured content with `next` (`decide`, `decide-strong`,
  `child:<service>`, `ask`, `wait`, `pause` or `finish`), `model` (`fast` or `strong`, from
  the Administration setting **Manager model**; a refusal always names `decide-strong`),
  `version`, `fence`, `outcomes`, `refusal`, `context` (a JSON string, for a decision only:
  empty otherwise, a question's included, since the Manager's `human` node reads only the
  form), `request`
  (the child request), `form`, `waitForm`, `reason`, `code`, `carry` (the next
  request, for the branch `next` names) and `result` (the Run's outcome JSON on
  `pause` and `finish`) and `view` (the creator's outcome text, on the same replies, which
  Manager 0.5.0 returns in place of its removed `finish` node). The context adds, to
  revision 29's facts, what `read_document` gave it: `production` (brief, configuration, a new version's
  `sourceSubjects`), `contents` (each artifact's current revision, 48 KiB in all, the
  rest named in `contentsOmitted`), `latest` (the latest work's result, up to 32 KiB)
  and `imageSettings` (the latest picture request's settings). The view also names the book's
  language in words (`bookletLanguage`), which the Manager writes to the creator in. **Built in
  `manager-view-v2.ts` (P1b, #64):** the Manager reads `managerView`, a projection of the
  facts the guard and the fills keep whole: no hash, binding, fence or document handle;
  each current revision once, in `sources`, in index order; the index shows `saved` and
  `accepted` (`current` or `older`), and `madeFromOlder` (the other artifacts its current
  revision cites at a revision that is neither their accepted nor their current one, once they
  have an accepted one) when
  there are any (`staleness-v2.ts`, staging 2026-12-21; while any is listed, a dispatch that
  neither targets such work nor reviews one artifact is refused naming the one revision to send
  next, and `reviseNext`, built over the whole book, carries that same text before anything is chosen, run 23194c5f); `unaccepted` lists, over the whole book (16 shown, `unacceptedOmitted` counting the rest), each saved artifact whose current revision is not accepted, with `reason` `never-accepted` or `newer-revision`, so the Manager reviews and accepts it before `complete` (#251, Book A: a null `acceptanceReview` was read as the manifest's); once the manifest is accepted and its review covers the whole book, `acceptNext` names the one such artifact to review next, and another whole-book review is refused with that same text, or, when that artifact's passing review already waits in `acceptanceReview`, with the instruction to accept it; once every artifact and the manifest are accepted and fully reviewed with no open change, `completeNext` tells the Manager to call `complete` (Book A, 2026-12-23); when the story lock holds an accepted current manuscript, reviews carry `constraints.lockedText` (with that manuscript revision added to `sources` when a reviewed target cites it, or is a `page-spec` that cites the current layout) and `reviewNext` offers one fresh re-review of an unaccepted `page-spec` whose newest complete review returned `repair` without it (Book C, #251); a text or `page-spec` review that a newer complete pass of the same content answered is left out of the Manager's `assessments` and counted in `assessmentsOmitted` (run ba77ae4b); picture reviews all stay; a locked stage still lets such text work be reviewed, corrected and accepted even when saved before the lock (pictures pass only with a revision made since the lock), and refuses accepted work; a target whose own item only asked for input counts as not made, though a sibling item of the same call was; omission lists (`indexOmitted`, `contentsOmitted`,
  `workOmitted`, `assessmentsOmitted`, `correctionsOmitted`) replace the `*Complete`
  flags; a `standIn` `latest` after a refusal is marked. The app fills the identities the
  Manager used to copy (`fills-v2.ts`: sources and targets from an `artifactId`, item IDs,
  review windows, a Generate's preparation from its `callId`, acceptance and completion
  from their reviews, and a pagination's `input.pages` from the indexed page subjects, cover
  first with each subject's `pageRole`, replacing any list the Manager sent; with no page
  subject indexed the item stays as sent), then runs its checks; a refusal starts with what resolves it, in
  100 characters. The paragraphs below describe the same context in 0.4.0's terms where
  they differ: `contents` holds, per artifact, `{kind, revisionId, bytes, excerpt}`
  (the size of the revision's JSON, and its first 1 KiB cut on a character); a picture
  carries `assetId` instead of `excerpt`, and no limit drops it (#251); the full
  text is read with `read_document` (`{kind: "revision", id}`). `latest` keeps only
  `{callId, service, operation, status, saved: true}` once a revision names that work as its
  producer; an unsaved result is sent as before. The context stays under 24 KiB of JSON
  before escaping: over it, excerpts are cut to 256 bytes one at a time until it fits,
  settled artifacts first and the subjects whose picture is still to draw or accept last
  (#251), then dropped, then an unsaved `latest.result` is replaced by `resultOmitted`;
  `contextTrimmed` names each step, `excerptsCut` the artifacts whose excerpt was cut or
  dropped, and `contextHint` is one fixed sentence about that list. A cut is made only when it
  saves more than listing it costs, and a context that cutting every excerpt fits is never
  dropped.
  Usage, state, fences, indexes, work, assessments, brief and configuration are never
  trimmed, so a context they alone keep over the cap carries `contextOverCap: true`.
  A new brief stores its audience as `Not stated`; what to ask stays the package's
  decision (D22). The first `service` action of a new book must carry `reader`, the creator's exact
  words from the idea or an answer that say how old the child is, unless the `reader` question is
  answered; otherwise it is refused before anything is paid (ADR 0002). That refusal is the only place the
  Manager learns this. The app also accepts `reader` on the item or its input, removes it from the request and shows the words as the brief's audience. They take up to four
  reads after the transaction, in parallel, each only when there is something to find. The next child's reference originals follow
  as MCP image blocks, in request order. The tool never answers with an MCP error once
  the Run is authorized: an invalid request, a changed resend, a stale fence, a reply
  over the limit or an error inside the app replies `pause` with a `code`
  (`invalid_request`, `changed_exchange`, `stale_fence`, `reply_too_large`,
  `app_error`) and the fence the booklet has; a request rejected before the booklet is
  read replies with `version` and `fence` null. A dispatch whose reply would be over the
  limit, the Manager's or a review the app builds after a result, is sized before the commit
  and rolls back, so no work waits for a child that never runs. Once the limits are raised,
  the step sent again after Continue is dispatched once; a result whose exchange rolled back
  stays recorded, and the next Run's context lists it for the Manager to save. A reply that
  follows earlier steps of a chain is sized with their outcomes. A `decide` reply over the limit
  still pauses after its commit, which leaves nothing waiting: each Continue pauses the same way
  until the limits are raised. An `ask` reply carries the decision context, because the
  decision after the answer reads it (the Manager runs `human` → `model` → `decide` with no
  exchange between). It is sized before its commit with that context, read before the
  transaction, plus the question and a 1 KiB margin: one over the limit rolls back, and no
  question shows that cannot be answered. When the same decision also saves, the transaction
  reads the current revisions again, which it sees with its own saves, and adds what they grew.
- **Repeat safety:** one receipt per exchange, keyed on the Run and the sent fence (or
  `first`). A resend replays the stored reply, except its `context`, `model`, `carry` and
  `result`, which are read again from the booklet as it is now. A different body under that key pauses.
  The fence advances once per exchange. Provider readback, original storage and
  `reconcile_work` run before the transaction, so before these checks; they are
  idempotent, and a later refusal or rollback does not undo them.
- **Reviews:** after a final result the exchange saves it and dispatches its review;
  the review's exchange records the assessment and, on a complete pass, the acceptance.
  A Fake specialist's result exists at dispatch, so the chain continues in the same
  call. A picture's original is stored before the transaction that saves it, so a
  Fake picture takes two steps in one call, and the reply lists both. Since K9 the texts
  or specifications one result saves (for example a cast's descriptions and roster, or a
  composition's page specifications) are reviewed in one call of up to four versions of
  the same operation, one item per version with its own target and hash; the sources are
  each version first, then what they cite, each once, and a request whose contents would
  exceed 224 KiB gives its last versions back to the queue (the child cap is 256 KiB).
  A picture is still reviewed alone. The result records each item's assessment and
  accepts each passing version; any item that is not a complete pass leaves its version,
  and the queue after the batch, to the Manager with the review in its context. The
  attempt marker counts, per version, the earlier reviews that named it (by the work's
  review scope or by its request's items, in one read) and takes the most reviewed
  version's count; a single version keeps the call identity it had before K9. The batch's
  versions were saved in the same exchange, so they are read from its memo, not again.
- **Pictures:** a picture's Prepare is pure code, so `begin_work` dispatch inside an
  exchange computes its result in the app (`prepare-v2`, a port of the image executor's
  `validate` code) and returns `{ status: "succeeded", appResult: true, result }` (never
  `simulated`). The row is succeeded at once with call origin `app-prepare`, no
  observation, no usage record and its own evidence ID; a failed check refuses the dispatch
  and stores nothing. A final Prepare therefore replies with the Generate child request in
  the same exchange. Counting an image step with its review, that is 3 exchanges and 2
  child calls, not 4 and 3 (the picture alone, up to its stored original and the dispatched
  review: 2 exchanges and 1 child call, not 3 and 2). A non-final Prepare returns to the
  Manager in the same exchange with `appResult: true` and the result in the context's
  latest work result; the Manager decides next. The context trims the request hash and the
  sources' hashes of that result, as it did for a native Prepare. A `begin_work` dispatch outside an
  exchange, and a Prepare already `dispatching`, still run natively. Under Fake the Generate
  is simulated at dispatch too, so a Fake picture runs no child; only its Generate marks
  the book fake. Since K10 a page's Prepare is drawn beside the reference pictures of the
  subjects it shows, from the stored records: the references the Manager cited, then the
  speakers of the page's lettering, then on a cover the characters its specification
  names (by label, subject ID, or description name, as whole words, ignoring accents, Arabic vowel marks and
  joined Arabic prepositions; since #251, because a cover prints only a title and credits), then the subjects of the manuscript units its lettering comes from,
  then on a story page the characters its specification names (ranked after unit subjects so they cannot displace them under the four-reference cap),
  then the places its specification names, each once. Each is cited as a source (so the page's image review
  attaches it beside the page) and its original is added to `references`, which makes the
  drawing an edit. The references the Manager sent or cited are its own: they are never
  left out and do not count towards the app's four; the app adds its own only while the
  total stays at most four. The originals are sized in one read of the owner's ready
  originals, the same rule the registration reads them by: the app adds a reference only
  while all of them fit the 8 MiB transfer, and one it leaves out is not cited either. The
  Manager's own over 8 MiB, or more than 16, are refused, asking for fewer. The
  registration never trims a request: one whose references do not fit is refused by its
  schema. One read loads the page's specification, the manuscript, the style, the layout
  and every reference's current revision; the originals' read is shared by the fill and
  the registration, so it is one command per Prepare (before K10, one per original).
  The app does not choose a whole-book review's continuity pairs: that stays the
  Manager's. Since K11 an image-executor prepare may carry several items (one to four; one to five for a Manager with picture lanes, K12), one picture of
  one subject each, in drawing order. The exchange splits them before any fill: the first is
  prepared and drawn now, the others wait in the checkpoint's `pictures`, bound to the Run:
  one shared copy of the prepare's other arguments and each waiting item, at most 16 KiB
  (a larger queue is refused, asking for fewer or shorter pictures). The Manager's context
  never shows `pictures`. The second is sent as `<callId>.2`, the third as `<callId>.3`,
  each with its own registration target when the Manager gave one per item. When a picture
  is accepted, the same exchange starts the next Prepare and Generate. A queued picture
  the app refuses (at its fill, registration or dispatch) is refused alone: the picture
  before it, its review and its acceptance stand. A queued picture's start counts in the
  exchange's time budget, which is carried across the levels of continuing inside one
  call. A refusal, a failed
  or discarded picture, a failed retention, a pause, a new decision, the time budget, the
  last level of continuing inside one call, or a new Run ends the queue. A stop (a
  cancellation, an account stop or a change) takes no step and leaves the queue to the
  next Run, which ends it: a result of the earlier Run that it takes up is accepted, and
  no further queued picture starts. The context then lists as `checkpoint.undrawn` only the pictures
  whose Generate never ran or was refused; a drawn one (its Generate registered) is the
  app's to keep, save, review or recover, like any picture. Undrawn targets not sent again
  stay listed; a prepare removes only the ones it draws, once its step passes the guard (a
  prepare refused at its fill or guard leaves the list as it was). A subject with a saved
  picture is the exception (#455): new work for it, an acceptance, or a refusal that says the
  work is already made takes it off the list, and it is added only when a change or a
  correction of it was not drawn. More than that, two items for
  one subject or a subject sent twice is refused before anything runs.
- **Pictures side by side (K12):** a request with `lanes` (1 to 5, the picture lanes the
  Manager package has) lets the exchange dispatch a decision's pictures together. Each
  dispatched step is parked in the checkpoint's `lanes` with its own `pending`, its work row
  names its `lane`, and the reply is `lanes-<n>`. Each lane then calls the exchange with only
  `{"lane":n}`, a read that returns its request and originals. The next exchange waits for
  every result, stores the originals side by side and takes each result in by its own
  transaction, passing ones first; their reviews go out as the next round. A picture that is
  not accepted ends the waiting queue, not the other lanes. A pause is kept until every paid
  result is in. When the time budget ends first, the reply is `again` or the next round, and
  the rest is taken in then. A new Run takes in the lanes of the Run before. One without a
  result is shown to the Manager and stays in its lane until a later Run or the Manager's
  `reconcile_work` finds the result, which is then taken in like any other, once. A picture the store refuses (its size or format) leaves its lane:
  the Run pauses with the cause and the next Run goes to the Manager. Without `lanes`, pictures are drawn one by one.
- **Time budget:** the chain starts a step only when, judged by the longest leg between
  two chain starts so far, the exchange should still answer within 7 s of its start. A
  picture's Generate always starts, because its Prepare is already consumed. Otherwise it replies `decide`
  with a `skipped` outcome naming the targets, and the saved versions wait for the
  Manager's next turn. A rerun of an exchange after a refused action measures its legs
  afresh. While a picture queue is open, a "continue" (a picture whose original is not
  stored yet) past the budget is not followed in the same call; outside a queue it is
  followed once, as before K11. The MCP timeout answers Dify but does not stop the app's work, so
  stage 2a's five-page chain (about 4.6 s a page in Fake) ran 30 s after a 10 s timeout.
- **Result wait:** for `childResult`, the exchange polls the work row every 200 ms,
  starts the provider readback at 300 ms and again at 3.5 s, and stops at 7 s. It then
  replies `decide` with the row as it is.

**Limits it needs.** The settings in the
[integration handoff](features/booklet-generation/workflow-package/integration-handoff.md)
(`requestBytes` at least 2 MiB, `toolResultBytes` 16 MiB, `responseBytes` 32 MiB,
`timeoutMs` 10 s) cover the exchange; it changes no default. The bounds come from the
caps the app enforces:

| Part of the reply          | Cap                                                                       | After JSON-string escaping                                                  |
| -------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `context`                  | 128 KiB of facts, plus 48 KiB of contents and 32 KiB of the latest result | at most about 420 KiB, about 141 KiB typical for the facts (×1.10 measured) |
| `request` (child envelope) | 256 KiB                                                                   | at most 512 KiB                                                             |
| `form`                     | about 98 KB                                                               | at most about 196 KB                                                        |
| outcomes                   | 8 actions and 12 chain steps                                              | a few KiB                                                                   |
| reference originals        | 16 originals, 8 MiB in all                                                | about 10.7 MiB of base64                                                    |

So one reply needs at most about 12 MiB of `toolResultBytes`, and with the structured
content counted twice at most about 13 MiB of `responseBytes`. The local suite's largest
reply was 16 KB, with a 13 KB context; the default 31 KiB `toolResultBytes` is too small
for a real booklet's context. The result wait (7 s at most) and the actions fit inside
the 10 s `timeoutMs`. `npm run test:accounts` runs `tests/accounts/booklet-exchange.test.ts`.

## Database cost

On staging each MongoDB command costs about 60 ms (measured 2026-12-16 with the per-call
meter, sometimes up to about 120 ms); locally it costs about 1 ms. An MCP call's time is
therefore close to its command count × 60 ms, and a suite that passes locally in 100 ms
can time out on staging. The shared rules are the Handbook's
[data access rules](https://github.com/Uniwares-LTD/handbook/blob/main/docs/guidance/engineering.md#data-access-and-request-cost).

**Measured (#64 R2, before the reduction).** One Fake page-composer compose of 5 pages with
its review chain sent 425 commands in one transaction; 214 were reads that repeated an
earlier query with the same result. The main sources were:

- the Run and order entitlement checks, re-read by every action (67 commands);
- the usage, cost and bounds aggregates on every paid dispatch (48);
- call origins (32) and revisions (25), re-read by successive steps;
- the booklet policy row, about 65 KB because it carries the Manager graph, read 18 times;
- 28 whole-document rewrites of the production.

On staging an exchange with one chain step sent 105–166 commands and took 8–10 s.

**After the reduction (#64 R2, local, before 3a and D21).** The same compose sent 142
commands and 0.15 MB of replies instead of 1.6 MB; a plain exchange sent 45. The exchange now:

- remembers reads per transaction attempt (`exchangeRead` in `session-db.ts`): orders,
  jobs, workflows, the active Manager, call origins, settings and the policy are read
  once inside the transaction, and a write through the exchange drops what it
  remembered for that collection;
- reads revisions and assessments by id once (`readImmutable`), because neither changes
  once inserted, and serves rows it has just inserted without reading them back;
- keeps a process cache of checked policy suites, keyed by database and policy, so a
  hit reads the policy without its Manager graph and compares id and fingerprint;
- caches work-row reads until a write changes them, stages production saves and writes
  the production once at close;
- computes Run costs and bounds once per session-bound database.

The profiled ceilings are the figures above (plain exchange 32 commands, 5-page compose
101); P1a's fills add one batched revision read. The R2 profile script is lost, so P2
measures a plain exchange in `booklet-exchange.test.ts`: one index action, every command
of the call including the page signal and the usage read after the reply, 24 commands
against a limit of 30. Staging's last measure (`r3-fix1-1`,
0.4.0, before the one-package work) was a median 40 commands at 45 ms each.

**Trips, not only commands (issue 271, December 2026).** A transaction runs one command at
a time, so each one waits for a whole trip to the database. On staging the transaction took
1.3 s of an exchange's 2.35 s (733 calls, 20 to 25 December). The exchange now:

- reads the rows it knows it needs by id in one `$lookup` command when its transaction
  opens (`readAhead` in `session-db.ts`), and answers a later `findOne` that names one of
  them from that row, after checking the rest of its filter on it. A filter it cannot
  check is asked of the database. The Run's workflow registration comes in the same
  command, without its Manager graph, for the suite check (`readBookletSuiteV2`);
- sends the records it only adds (revisions, assessments, acceptances, call origins and
  its receipt) in one `bulkWrite` before the commit, or before anything reads those
  collections (`exchangeTransaction`). This needs MongoDB 8.0. The production's last save
  goes in the same command;
- reads the versions a save, a work registration or the completion cites in one command
  (`citedRevisions` in `repository-v2.ts`), and an artifact's saved versions once, without
  their content, for both the repeat check and the next number;
- waits up to one second for the production's running usage refresh, whose write would
  otherwise make the database refuse the transaction and run all of it again.

In the whole-book test (Fake specialists, one book) the exchanges' transactions sent 2,127
commands instead of 4,585, and the compose exchange 62 instead of 82.

The remaining repeats are deliberate. The context read before the transaction and the
facts after commit run outside it, so the transaction reads its records again under its
own snapshot. The review's attempt count is read at each paid dispatch, because the
exchange's own writes change it; work usage comes from the counters below.

**No account or wallet work per exchange (#64 R2 3a, R3 3b and D21, local).** A plain
exchange with three actions sends 16 commands instead of 30, and the story write with a
review chain 48 instead of 72, before its reply. In the profile above, the 5-page compose
sends 101 commands and the plain exchange 32. After the reply, off the call, the usage
read below sends 7 more (the production, the Run's jobs, four aggregates and the
version-guarded write, plus a second write when a later exchange moved the version), so the database still does that work once per exchange; the
Manager no longer waits for it. The exchange:

- runs in a plain session transaction (`plainTransaction` in `session-db.ts`) with the
  wallet transaction's read and write concerns and retry. It sends no first-use upserts,
  hold or lot sweep or wallet write-back; an expired hold is released at the next real
  settlement. Booklet work outside the transaction in the same call also uses it.
- does not read or bump `accountAccess` (D23). A suspension and a booklet Run's
  cancellation set `stopRequested` on the account's or the Run's `in-progress`
  productions in their own transaction (the application sets it too, with reason
  `change`, when the creator confirms a change at an open question, R06), through the `accessRevoked` and `runCancelled`
  server-extension hooks ([services](services.md)). The exchange declares `stopFlag`, so
  the handler skips its account read; it reads the flag and ends the Run with a
  `stop_requested` pause. Its production write is version-guarded, so a suspension that
  commits during an exchange makes it retry and see the flag, or is seen by the next
  exchange. The Run capability, its job and the cached account check still authenticate
  Dify's call; start and Continue keep their account check and clear the flag.
- checks its limits against the production's `usage` counters (D21): the text and image
  call counts rise in the dispatch's own write, and every total is read exactly from the
  records after the reply, in commands tagged `booklet-usage-refresh`. The context still
  reads the work counts in one aggregate, because it shows open work. Settlement reads the
  records as before; `booklet-loop.test.ts` compares its figures for the Fake walk with
  those recorded before the counters. The read is not awaited by the call. When a later
  exchange moved the version first, it still stores the totals no dispatch changes,
  unless a newer read already did; a failed read leaves the totals stale until the next
  exchange's read succeeds. The app runs as a long-lived Node process, so the read is not cut off after
  the response.

**Budgets.** About 40 of the original 425 commands were writes the work needs. An exchange
reads each record at most once per transaction, and writes the production once at close
unless a guard needs an intermediate write. The targets are about 15 commands for a
review step and about 30 for a plain exchange; three plain actions now send 16.
`tests/accounts/booklet-exchange.test.ts` asserts a ceiling on all of one exchange's
commands (48 measured for its story write with a review chain, 16 for three plain
actions), no wallet or `accountAccess` command, and ceilings for each collection; a change
may tighten them, and raising one needs a stated reason.

**Measuring.** Every `mcp-tool` runtime record carries `dbCommands`, `dbMs` and `dbKiB`
(see [Operations](#operations-verification-and-troubleshooting)); `reports.search` returns
them per call. To attribute commands to code locally, listen to the test client's
`commandStarted` events. Record the command, collection, filter and a hash of the reply,
and the first application frames of `new Error().stack`, after raising
`Error.stackTraceLimit` to about 80 so async frames survive the driver's. Then group by
frame and count queries whose filter and reply repeat.
