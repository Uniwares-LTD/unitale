# Diagnostics API

`POST /api/diagnostics` gives read-only access to every application module,
including other accounts' records and stored content. Administrators manage access
in **Administration → Application settings → Diagnostic access**. Diagnostics is
opt-in per environment, production included, and off by default. It needs only
MongoDB.

It is separate from [MCP](mcp.md): an MCP token represents a service integration,
while a diagnostic grant represents an operator.

## Enablement

```dotenv
DIAGNOSTICS_ENABLED=true
```

- The flag is `runtime.DIAGNOSTICS_ENABLED` in `deploy/environments/<environment>.json`,
  `"false"` unless set to `"true"`. Any environment may turn it on, production
  included; an invalid value leaves the endpoint disabled.
- When disabled, both the endpoint and grant management return 404, and the card
  says diagnostics is disabled.
- Run `npm run db:indexes` once to create the grant and access-record indexes.

## Grants

A diagnostic grant is permanent and full access (#91):

- It permits every capability, content capabilities (`run.content`,
  `artifact.content`) included.
- It does not expire. It stays valid until it is revoked, whatever happens to the
  issuer's session, Firebase account or role: signing out, re-registering,
  credit activity or losing administrator access do not affect it.
- Each administrator has at most one grant per environment. Creating a new one
  replaces the previous grant, which stops working immediately.
- Any administrator can see and revoke every grant in the card.

An administrator clicks **Create grant** (or **Replace my grant**). The server
generates a 22-character grant ID and a 32-byte random secret and stores only the
secret's SHA-256 hash; a slow password hash adds nothing for a random secret of
that length. The popup shows the access string once, with one copy icon:

```text
Diagnostic endpoint: <configured APP_ORIGIN>/api/diagnostics | Authorization: Bearer <grant ID>.<base64url(secret)>
```

Save it in the access file (see [Requests](#requests)) or paste it into the
diagnostic chat. If clipboard access fails, the popup selects the text for manual
copying. Closing the popup discards the credential; if it is lost, replace the
grant. Credentials never appear in list responses, settings, audit records,
browser storage or logs. The administration area is English-only, with its copy in
source.

Grants are stored in `diagnosticAccessGrants`, one document per issuer, scoped by
project and application environment: grant ID, issuer UID and email, secret hash,
creation time and last use (updated at most once a minute). `auditEvents` records
`diagnostic-grant-activated` when a grant is created and `diagnostic-grant-revoked`
when it is revoked, with the acting and issuing administrator. If the creation
record cannot be written, the new grant is removed and creation fails with
`DIAGNOSTICS_STORAGE_UNAVAILABLE`; a failed replacement also ends your previous
grant, so create one again.

The grant management API is `/api/admin/diagnostics/grants`; it requires an
administrator session, same-origin/CSRF checks and request limits:

- `GET` lists every grant: `{ id, issuerUid, issuerEmail, createdAt, lastUsedAt, mine }`.
- `POST` creates or replaces your grant and returns `{ id, createdAt, credential, endpoint }` once.
- `DELETE` with `{ id }` revokes any grant.

Grants from before #91 (the earlier `diagnosticGrants` collection with expiries and
capability lists) are no longer read. That collection can be dropped.

## Requests

```http
POST /api/diagnostics
Authorization: Bearer <grant ID>.<base64url(secret)>
Content-Type: application/json

{ "capability": "run.diagnose", "payload": { "id": "<logical Run or attempt ID>" } }
```

Send credentials only over HTTPS except on loopback development endpoints. The
helper reads the saved access string and never prints it:

```sh
npm run diagnostics -- capabilities.list
npm run diagnostics -- reports.search '{"kind":"runtime","event":"mcp-tool"}'
npm run diagnostics -- run.diagnose '{"id":"RUN_ID"}' --env production
```

It reads `~/.config/<package name>/<env>/diagnostic-access.txt` (for Unitale,
`~/.config/unitale/staging/diagnostic-access.txt`); `--env` defaults to `staging`
and `--access-file <path>` overrides the location. On POSIX systems the file must
not be readable by group or others.

Authentication looks up the grant by ID within the environment's scope and
compares the secret hash in constant time. A missing, revoked or replaced grant, or
a wrong secret, returns `DIAGNOSTIC_UNAUTHORIZED` (401) without saying which.
There is no rate limit: a 256-bit secret cannot be guessed, and the request limits
below bound the work each request can cause.

**Limits.** Requests are capped at 16 KiB, read as they arrive (chunked bodies
included), with a strict `{ capability, payload }` schema and a strict payload per
capability. Search pages hold 25 records. Responses are capped at 512 KiB
(`DIAGNOSTICS_RESPONSE_TOO_LARGE`, 422). The overall deadline is 10 seconds
(`DIAGNOSTICS_TIMEOUT`, 504), measured from request entry and covering
authentication, the body read, capability work and the access record. Capability
work stops 1.5 seconds early so the record can still be written, and its database
operations use driver timeouts.

**Pagination.** A cursor is an opaque, unsigned position. It is bound to the
capability and normalized criteria that produced it and does not expire; any grant
may use it, since every grant reads everything.

**Responses.** Every response is JSON with `requestId` plus either `data` or a stable
`error.code`. All responses carry `Cache-Control: no-store`. Methods other than POST
return 405, and no CORS headers are sent.

**Access records.** Before any data is returned, a sanitized record is written to
`diagnosticAccess`: operator, grant, capability, outcome, status and affected
account/resource. Records are kept for 30 days. If that write fails, the request
returns `DIAGNOSTICS_AUDIT_UNAVAILABLE` (503) without data. Records never contain
the credential, the request body or returned content.

## Capabilities

`data-operations.status` reads the latest 20 recorded deployment-data outcomes and
current configured ledger summary. Payload is `{}` or an optional exact `planId` and
nonnegative bounded `offset`; ID details return at most 100 entries and explicit
continuation metadata. Reads are scoped to the configured application/environment/
database. The admin Operations page calls the same reader after its administrator
check, without a new admin REST endpoint.

These are last recorded outcomes, never live progress inferred from age. Missing final
reports and active/unknown operations use workflow/host status. A ledger ID alone is
not verified completion. Resolution metadata can accompany the original failed/unknown
outcome without rewriting it. Host activation uses authoritative journal/verifier
proof and does not depend on this report copy. Reads create no indexes, settings,
leases, backups or migrations. See the [operator runbook](deployment.md#reusable-data-operations).

Call `capabilities.list` for the inputs each capability accepts.

| Area              | Capabilities                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Runtime           | `runtime.status`, `workers.status`                                                         |
| Deployment data   | `data-operations.status`                                                                   |
| Configuration     | `configuration.check`                                                                      |
| Reports           | `reports.search`, `reports.get` (runtime, audit, diagnostic-access)                        |
| Runs              | `run.search`, `run.get`, `run.events`, `run.diagnose`, `run.content`*                      |
| Accounts          | `account.search`, `account.get`                                                            |
| Credits           | `credits.get`, `credits.ledger`, `credits.holds`                                           |
| Payments          | `payments.search`, `payments.get`                                                          |
| Files             | `file.search`, `file.get`                                                                  |
| Artifacts         | `artifact.search`, `artifact.get`, `artifact.revisions`, `artifact.content`*               |
| Notifications     | `notifications.search`, `notifications.get`                                                |
| AI administration | `orchestrator.search`, `orchestrator.get`, `persona.search`, `persona.get`, `settings.get` |
| Booklets          | `responsiveness.report`, `booklets.inspect`                                                |

\* Content capability: requires an exact ID.

`run.get` also returns the accepted target, result-application status, owned Run
image metadata and promoted product-image references for its current attempt page.
These bounded projections exclude image bytes, object-store locations and lease
tokens. `resultMetadataTruncated` reports incomplete asset/application metadata;
individual product reference lists also report truncation. This distinguishes a
completed workflow from a completed save that did not attach the expected images.

`run.get` lists a Run's newest 100 transitions. `transitionsTruncated` says when there
are more. `run.events {id}` pages through all of them, 25 at a time, newest first, or
oldest first with `order: "oldest"`. It filters by:

- `attemptId`;
- `type`: `stage`, `decision`, `decision-filled` or `decision-expired`;
- `nodeId`;
- stage `status`;
- `from` and `to`, each a day or an exact ISO time, both inclusive.

The rows have the same metadata-only shape as `run.get`'s transitions.

`reports.search` also takes `from` and `to` as exact ISO times. For runtime records it
filters by:

- `runId`, a Dify run UUID, from MCP tool and stream attempt records;
- `attemptId`, a Run attempt ID, from stream attempt and step records;
- `productionId`, a booklet production ID.

Runtime rows include their allowlisted bodies: `runId`, `productionId`, `turn`, and the
`step`, `stream` and `daily` objects.

`responsiveness.report {from, to}` (dates, at most 31 days) reads the booklet
round timings of [issue 64](features/booklet-generation/response-times.md). By row it
gives the rounds, the median and worst time (the 95th percentile; the maximum below
20 rounds), the target, the rounds over the typical target and the IDs of rounds over
the worst time (at most 100 IDs; `overWorstCount` is complete). Rounds that answer
inside an active Run have no worst target, so `target.worstMs`, `overWorstCount` and
`overWorst` are `null` for them; their measured worst time is still given. Rounds that start a
Run, cold rounds (the first of any account after a release change or 10 idle minutes)
and rounds that ended in a stop (no target) form their own groups. It also gives how
often a booklet context waited for a child's result and the longest wait, the rounds
not yet built or that failed to build, and up to 500 rounds with their segments,
decisions, exchanges, turns and node executions. Figures cover at most 5,000 rounds;
`capped` says when there were more. The worker writes each UTC day's summary, once all
its rounds are built, as a `responsiveness-daily` runtime record readable through
`reports.search`. With `runs.responsivenessRecording` off, no round is recorded or
built and no daily record is written.

The report's `stops` and the daily record's `stops` count [stopped steps](runs.md#stopped-steps):
steps stopped at their limit by service and reason (`step-limit`, `creator-cancel`,
`dify-limit`), retries after a stop, abandoned calls by how they ended (`succeeded`,
`failed`, `stopped`, `running`, `not-found`) with their tokens, and the action keys of
booklets with a step stopped twice (at most 100). A day with stops but no rounds still
gets a daily record. The runtime records behind them carry a `step` object and are
`booklet-step-stopped`, `booklet-step-retried`, `booklet-abandoned-call`,
`booklet-late-result-refused` and `booklet-step-untimed` (a start that could not be
timed), `booklet-storage-swept` (a count of unfinished booklet picture originals the
worker removed, no key), `booklet-auto-continued` and `booklet-auto-continue-refused` (the
server continued a Run that ended at its step budget, or declined, with the reason counted in
`byReason`; identifiers and counts only), plus `booklet-stopped-steps-high` (warning, once an hour while the day's stops
reach `runs.stoppedStepsWarn`) and `booklet-stop-breaker` (warning, when the retry
breaker opens or closes). `run.get` gives a Run's `stopReason`.

Each worker stream attempt writes an `ai-stream-attempt` runtime record with a
`stream` object (#64, [Runs](runs.md)):

- the job and Run IDs and the attempt number;
- whether it was a reconnect;
- why it ended: `finished`, `paused`, `run-ended`, `silent`, `closed`, `aborted`, `error` or `identity-timeout`;
- its duration, its events and when the first event arrived;
- how many events an earlier attempt had already recorded (`skipped`);
- the time spent recording events (`observeMs`);
- the largest and last delay between Dify finishing a node and the event arriving (`maxNodeLagMs`, `lastNodeLagMs`);
- whether a detail read during the stream showed the run still running or paused (`sawRunning`; absent on records before 2026-12-15).

A long `observeMs` close to the silence points to a recording backlog. A short
`observeMs` with a large node delay points to transport.

`booklets.inspect {productionId?}` reads booklet configuration without content: each
booklet Manager's workflow revision, the retry defaults and image checks (1 or 2, a
missing value read as 1, anything else as `invalid`) of its policies, and the text and
image AI modes. With a production ID it adds the production's lifecycle state, retry
policy, image checks and discarded pictures (`discardedImages`, 0 when missing); its work rows counted by status and failure reason, and the newest 200
listed with whether each has a usage record and how many references went as stored
files or as URLs; its usage record and ledger entry counts; and its settlement state
(the order, charges, consumption workflows and Run statuses, the newest 1,000 Runs,
flagged by `runsTruncated`).

Readers live in `src/lib/server/diagnostics` and use dedicated projections. They do
not call helpers that write as a side effect: `readSettings` seeds defaults, credit
reads expire lots, admin reports write the access-control fence, and
`capabilityForRun` creates capabilities. Expired lots are reported as
`expiredPendingSettlement`; missing settings are reported as unstored defaults.

Stored text is returned as inert JSON data and is never rendered or executed.
Responses never include:

- credentials, Run capability tokens, ciphertext or key fingerprints;
- server-injected private context or decision tokens (`run.content` also replaces
  any echo of the Run's capability token, matched by its stored hash);
- checkout URLs, raw webhook bodies, file bytes or signed URLs;
- environment dumps.

A key-name deny-list in `shape.ts` backs up the explicit projections.

## Worker errors

When an error ends a worker attempt, the job keeps a bounded description of it in
`failureDetail.reason` (#64). `run.get` and `run.diagnose` return it. This covers
`settlement-failed`, and an error that leaves the job leased for the next worker.

The description holds at most 300 characters:

- the error's class;
- its application or database code;
- the paths and codes of schema issues (keys that look like data show as `(key)`);
- the first frame in the application's source, as `src/…:line`.

It never holds an error message or a value. A later attempt that fails overwrites it,
and its `at` says when it was recorded.

## Private-context failures

The public failure code stays `private-context-unavailable`. New failed attempts
also store `failureDetail.reason`:

- `mcp-configuration-invalid`
- `mcp-disabled`
- `mcp-client-missing`
- `private-tools-missing`
- `mcp-permissions-missing`
- `encryption-key-missing`
- `encryption-key-invalid`
- `decryption-failed`

`run.diagnose` returns three kinds of evidence, each labelled with its source and
observation time:

- **Recorded:** the reason stored on the attempt.
- **Stored capability:** whether the saved Run context still decrypts, checked in
  memory; only the outcome is returned.
- **Current checks:** checks run now by this web process, plus the latest checks the
  AI worker reported with its heartbeats.

It reports whether the key comes from `DIFY_CREDENTIAL_ENCRYPTION_KEY` or the
`DIFY_MANAGEMENT_KEY` fallback. `APP_ORIGIN` is part of key derivation, so changing
the origin or the key breaks decryption of saved context. Older attempts without a
recorded reason are reported as `unrecorded`. Current checks are never presented as
proof of a historical cause.

## Turning diagnostics on or off

The flag is public configuration in `deploy/environments/*.json`; staging has it on,
local and production off. The release image carries only the allowlisted
application flags and preloads them for its environment, so a change takes effect
through a normal release of that environment. Releases need their usual
authorization.

1. **Turn on:** set `runtime.DIAGNOSTICS_ENABLED` to `"true"` for the environment and
   release it. On a new database, run `npm run db:indexes` first. The release
   projects the environment file through `scripts/deploy/deployment_contract.py`, which
   accepts `"true"` for any environment.
   [Infrastructure](https://github.com/Uniwares-LTD/infrastructure) keeps a byte-identical
   copy (`scripts/deployment_contract.py`) for its own bundle builder: build operator
   control bundles from an Infrastructure revision that also accepts it. The installed
   host controller reads only projected files, which no longer hold the flag, and needs
   no update. One host check still refuses production: `scripts/deploy/config.py`
   rejects `DIAGNOSTICS_ENABLED=true` in a production `runtime.env`. A normal release
   never writes the flag there; provisioning or maintenance run from an unprojected
   checkout does, and then fails without changing anything.
2. **Set up access:** in Administration → Application settings → Diagnostic access,
   click **Create grant**, then save the copied string to
   `~/.config/unitale/<env>/diagnostic-access.txt`.
3. **Verify:** `npm run diagnostics -- capabilities.list --env <env>` returns every
   capability. A `diagnostic-grant-activated` audit record and a `diagnosticAccess`
   record exist.
4. **Revoke or replace:** revoke a grant in the card, or click **Replace my grant**.
   The old credential returns 401 immediately.
5. **Turn off:** release `"false"` for the flag. Stored grants stay and work again if
   diagnostics is turned back on; revoke them first to end access for good.

History: staging turned diagnostics on on 2026-12-09 (#64). Grants became permanent
and full access, Redis was dropped and production gained the on/off flag in #91.

## Verification

`tests/accounts/diagnostics.test.ts` covers:

- permanent, full-access grants that survive time, sign-out, Firebase account and
  role changes and credit activity; replacement by the issuer's next grant;
  revocation by any administrator; audit records; withdrawal of an unrecorded grant;
- wrong secrets, malformed headers, other environments' grants and storage outages;
- transport limits, cursor binding, timeouts, oversized responses and audit
  failures;
- every capability against fixtures seeded with credential-like values, with
  before/after snapshots of business collections, including a wallet with expired
  lots and absent settings;
- each private-context reason, and decryption failure after an origin change.

`tests/diagnostics-client.test.ts` covers the helper, and the runtime-settings and
deploy tests cover the per-environment flag, production included.
