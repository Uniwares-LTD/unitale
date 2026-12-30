# Booklet contract compatibility

This guide describes the existing v1 contract and implementation boundaries.
The accepted [workflow design](workflow-design.md) changes the target ownership of
human approvals, quality gates and Manager acceptance, and records the required
versioned extensions. The 07.1 [v2 content/assessment/retry parsers](../../../src/project/booklets/contracts-v2.ts)
are implemented. V2 production/checkpoint persistence is implemented with explicit
readers/writers, draft immutable revisions and durable work/assessment/acceptance
records. Correction counts derive from the same work history, separately from retry
ordinals. Trusted observation and tool integration are locally verified through 09.6;
public UI is checkpoint 10 and actual target execution remains checkpoint 12. Preserve v1 parsing and
historical records. The [package specification](workflow-package-spec.md#concrete-runtime-record-and-ui-decisions)
defines the planned v1/v2 compatibility boundary; minimal package boundaries are
checked in the actual workflow YAML and runtime implementation follows 07 in the
[delivery plan](implementation-plan.md#07---application-contracts--persistence).

The target usage policy trusts Manager dispatch controls. App usage tracking and
per-production ceilings are safeguards; signed execution grants and provider-spend
reservations are not required. Reported costs replace labelled estimates for the same
call without double counting. Unknown calls are not replayed, but independent work
may continue. These decisions do not alter existing purchase/credit or entitlement
contracts and are not implemented by the current v1 schemas. Because the ceilings are safeguards, a booklet's cost ceiling may be passed by that
booklet's calls in flight when it is read; the step and elapsed-time ceilings likewise, while text and picture call ceilings stay exact; an overshoot does not change what the creator pays (owner, 2026-12-14,
[D21](response-times.md#decisions-accepted)); the
non-blocking checks of [checkpoint 9](responsiveness-plan.md#9-remove-then-slim-owner-review-2026-12-14)
are built as far as item 9: the production's `usage` counters replace the cost, bounds and
usage aggregates in the exchange's checks and are refreshed after each reply, and
`stopRequested` pauses it on a suspension, a cancellation (D23) or a change the creator confirmed at an open question (R06). The read model (item 10)
was dropped and the HTTP node measurement (item 11) kept the MCP node
([D17](response-times.md#decisions-accepted)). The Manager's request checks
are the app's own (`fills-v2.ts`, then `guard-v2.ts`); the frozen Python guard is retired.

The opt-in v1 schemas in [contracts.ts](../../../src/project/booklets/contracts.ts)
and [workflow-contracts.ts](../../../src/project/booklets/workflow-contracts.ts) are
the project side of T01. Generic commerce and execution measurement schemas originate
in Unibase and are now available through the pinned T03-T06 template import.
T13 local foundation integration is complete; live acceptance remains T28.
The accepted [document model](model.md) embeds subjects and artifact identities in
Production while retaining separate immutable revisions. T14 implements dedicated [persistence schemas](../../../src/lib/server/booklets/documents.ts)
and date-to-ISO views rather than treating database records as v1 DTOs: an artifact DTO is not a collection declaration,
and its revision/version fields must not become an independent artifact write fence.
Production version/fencing governs persistence. No v1 parser changes are made by
T14; any breaking public shape requires explicit versioning.

## V2 boundary implementation status

The [technical resolutions](workflow-package-spec.md#technical-resolutions-for-a01-a22)
freeze v2 envelope/content identities, storage/index deltas, hashing, MCP ownership,
admission/recovery, trusted observations, correction/revalidation and UI correlation.
V1 quality uniqueness and parsing stay unchanged. Content, assessment and retry policy
parsers now exist beside v1; they preserve exact text and creative JSON fields. Structural
parsing grants no execution/quality/usage authority. New assessment storage, Manager acceptance
and correction chains are implemented in 07-09 with local handler/repository/native
Code evidence. Package fixtures do not establish target runtime execution.
The model guide/example/Mermaid diagrams now distinguish unchanged v1 state from
the implemented v2 records and relationships. Checkpoint 10 implements the public
application contract (`src/project/booklets/application-contract.ts`): strict command
schemas and allowlisted response DTOs, version 1 of that contract; a breaking public
shape needs explicit versioning. Target acceptance remains 12.

Checkpoint 10-chat-version adds the client-safe conversation contract
(`src/project/booklets/turn-contract.ts`), version 1. A **turn** is the typed
presentation of one Manager `request_human` call (optional `turn` field). It has 1-20
parts in Manager order and exactly one interaction: a question (`text`, `single` or
`multiple`, with `freeText`), a style choice or an approval of one exact revision. It
may also have prose, overview, synopsis, character, location, image cards and at most one
milestone. Instead of those interactions a turn may hold exactly one **proposed change**
(G21): `{type:"change", id, targets:[artifact IDs], summary}`. The app adds Confirm and
Decline; it answers `answer {choices:["confirm"|"decline"], text}`. The repository refuses a
proposal whose targets are not saved or not of one category (`change-target`), whose stage
is locked (`change-locked`), or that the order neither includes nor prices
(`change-not-offered`), or whose book is already finished, where pages are edited instead
(`change-finished`), and the Manager passes the reason on. Confirm arrives only through
`start-revision` with `question` set to the proposal, in the proposal's own scope; the
`reply` command refuses it. A decline is an ordinary reply. A **reply** is `answer {choices, text}`, `approve {target}` or
`changes {target, text}`, checked against its turn and sent as the raw-v1 response
JSON. A single question takes at most one option, optionally with a typed note
when it allows free text. The repository binds shown revisions to request targets and images to that
revision's retained assets. It derives the generic `unibase-ui` fallback cards, so the
shared Run card registry is unchanged and needs no Unibase extension. The Manager
interprets replies; approval is never purchase consent and the app derives no state
from turn text.

The public application contract (still version 1) gains these additive commands and
reads. `start-idea` is the idea-only start with the same quote and credit consent. The
entry keeps the consented payload in account-scoped tab storage before submitting.
If the response is lost, the owner can retry the same request after reloading, using
its original key and quote.

A `quote-revision` result also has `effect` (#309): `redo` and `keep` (story, style, and
counts of characters or places and of pages), `redraw` (counts of pictures) and
`locksNext`, or null on a finished book. The conversation response has `locked`, the
stages the book can no longer change. Both are read from saved work, for display only,
and add nothing to the stored model. Starting the change counts the same redone work again
for its call allowance, 8 text and 2 image calls per item (`changeAllowances`, see the
[model](model.md)); neither command takes that count or returns it.

The production command `reply {key, requestId, reply}` submits a reply to a turn.
`GET /api/booklets?section=default` returns the default package and available
credits. `GET /api/booklets?section=balance` returns the available credits alone, for
the balance line on the book pages: read once per visit, per new Run, after a paid start that failed and on return to
the tab, never with the conversation's polling. `GET /api/booklets/{id}?section=conversation` returns the turns, their
statuses and their authentic replies.
An in-flight or uncertain native submission is exposed as `confirming` without
a reply. The transcript includes a reply after the recorded submission and any
available native confirmation agree and the reply fits the retained turn.

The conversation response includes an activity derived from the latest owned Run
and dispatched work, plus the delivered reader when a committed manifest exists.
Reader pages use the manifest's exact order and original asset IDs. Lettering comes
from the selected layout when the manifest names it directly. Reader navigation follows
the interface direction, and lettering follows the booklet language. These projections
change neither the stored model nor the JSON example and Mermaid diagrams.

`/admin/booklets` reads the current selection and its version. The administrator
saves a replacement through `PUT /api/admin/booklets` with
`{catalogId, expectedVersion}`. The replacement must be published and usable
under the current workflow policy. A stale selection or quote requires fresh
consent for a new conversation. A saved order resumes with its accepted terms.

`/admin/booklets/books` lists live books (newest 50, filtered by owner UID or book or
production ID, including older production IDs of a live book, which then open that older
version; a new version not paid for yet opens its source, as the owner sees). Opening one at
`/admin/booklets/books/[productionId]` is read-only (#228): it first runs the owner's
conversation reader on a database view that refuses writes on collections, `collections()`,
`db.aggregate` (`$out`/`$merge`), bulk builders, `db.admin()`, `command`, `runCursorCommand`,
`createIndex`, `setProfilingLevel`, `removeUser`, collection and database management calls and
`db.client.db()` (plus `client`/`db`/`s` on guarded collections and `s` on the database, allowing
only `db.client.startSession()` for snapshot reads; the guard catches mistakes in app
code and is not a sandbox, because a started session still carries the raw client), and skips the wallet
transaction, using an intentional read-only scope (`authTime:
Number.MAX_SAFE_INTEGER`) after `requireAdmin` verifies the admin session. It then writes
one `auditEvents` record (`event: "booklet-admin-view"`, `actorUid`, `targetUid` as the
owner, `productionId`, `reason`, `timestamp`; blank reasons default to "Support review"
and reasons longer than 200 characters are truncated rather than replaced). A missing or
deleted book records nothing. The audit write goes through the admin access transaction, so
it also advances the shared `control` access tick. Pictures come from
`GET /api/admin/booklets/[productionId]/assets/[assetId]` and are not audited one by one.
No owner session is created, and the stored booklet model is unchanged.

Above the conversation the page shows the book's history (`admin-history.ts`), oldest first:
the story idea, every question as the owner read it and the answer they gave, each Run's start
and end, the pause message their page showed, each specialist step, every action the app refused
with its reason, failed tool calls and workflow stages, and charges. "Problems only" keeps the
failures. It is read on the same write-refusing view from records that already exist, so it adds
no collection. Each source is read newest first up to 300 records, and the page names a source
that was cut. Texts pass `redactEvidence` and stop at 4,000 characters; decision tokens are never
read. It cannot show what was never stored: a request refused before the book saved anything (a
failed Start, Continue or answer) and an error inside the owner's browser.

## Versioning

Persist `schemaVersion: 1`; catalog/profile/policy revisions identify immutable
accepted snapshots independently of schema versions. Strict schemas reject unknown
fields. A breaking shape needs a new parser and workflow/tool version; adding optional
fields still requires updating strict consumers before producers emit them. Never
reinterpret existing sample artifacts as booklets. No migration or runtime registration
is part of this contract checkpoint.

## Application and workflow boundary

Child inputs carry creative inputs, exact source identities, native file identities and
an application invocation ID. Dify assigns the child workflow ID after dispatch; result
validation compares it with the provider-observed identity, not a guessed input ID.
It also checks operation, invocation, publication and input fingerprint. It does not
establish caller authenticity. The orchestrator retains MCP
credentials/context; services verify the accepted Run and ownership.

Schema validity is necessary, not authorization or transactional enforcement. Future
services must compute hashes, allocate subjects, check all referenced records, validate
human submissions, fence revisions and budget mutations in transactions. MCP must not
accept owner identity or decision provenance merely because a DTO parses. Diagnostics
are references, not arbitrary provider envelopes inside operational content.

Current v1 package capacity validation uses a versioned execution profile; test numbers
are fixtures, not supported production limits. Manifest validation enforces purchased page
counts, order and language. The implemented lifecycle additionally verifies accepted
revisions, quality evidence, original bytes and ownership from durable records. The
target design removes app-enforced human/quality prerequisites, retains structural,
identity, original-byte and product checks, and records Manager acceptance explicitly.

## Immutability and measurements

Readonly DTOs prevent top-level mutation after parsing; durable revision immutability
and frozen nested snapshots are repository responsibilities. Store content identity as
a server-computed hash of a versioned canonical representation, never a model claim.
Provider decimal cost strings preserve precision. Missing usage/cost stays null.
Summary observations are diagnostic only; call observations provide expenditure
coverage. No currency conversion or customer charging is performed by these contracts.

## Verification

`node --import tsx --test tests/booklet-contracts.test.ts` tests package capacity,
manifest completeness, source/lock shape, quality contradictions, credential-free
child envelopes, lineage and recovery windows without providers or databases.
Unibase's `tests/commerce-contracts.test.ts` covers catalog terms, subscriptions,
promotions, order states and measurement coverage. Runtime concurrency/security tests
belong to the dependent service checkpoints, not these pure validation tests.
