# Booklet document model

This guide, its JSON example and both Mermaid views describe implemented persistence.
The accepted [workflow design](workflow-design.md) owns target acceptance/quality
boundaries; the explicit v2 section below records implemented storage and remaining
wiring. Update all model artifacts together for concrete schema changes; do not relabel
existing approval/quality records as Manager acceptance.

## Version 2 storage boundary

Checkpoint 09.5 adds optional worker-only `reconciliation` metadata to an existing
work attempt: `nextAt` (Date or null when automatic checks stop), cumulative
`failedReads`, a short `leaseId`/`leaseUntil`, and a fixed diagnostic `reason`.
It schedules non-paid readback through the existing AI worker, without changing
production fences, native job status, action/correction counters or dispatch rights.
Timing/deadlines come from the accepted Run snapshot; the production's non-paid
retry allowance bounds failed status reads. Successful active reads do not reset
that count. Exhaustion retains unknown liability and late-result retention remains
possible. Public work DTOs expose scheduling status without claim identities.
The JSON example and complete diagram include this optional record; the regenerated
core diagram keeps its existing abbreviated work fields and is unchanged. Old work
remains valid without it. `db:indexes` provisions the work-status/readback eligibility index.
V2 continuation/revision reuse the existing verified-terminal consumption-flow
release before a new flow; replayed requests cannot release newer work. This changes
lifecycle behavior over existing fields, so the JSON and diagrams need no further change.

An exhausted confirmed retriable failure can now carry optional
`retryAuthorization {key, authorizedAt, consumedByCallId}`. The authenticated owner
grants one extra attempt through an application service; Manager cannot grant it.
A retry row's `retryOf` names the failed call of the same action that it retries.
Existing repository receipts deduplicate the click, and an audit event records it.
Registration consumes the grant atomically and increments the existing retry ordinal;
automatic and correction allowances are not reset. Observers store an exhausted failure
with `retryable: false`, since no automatic attempt is left; the grant sets it back to
`true` for its one attempt, so exhaustion, not the flag, decides eligibility.
Unknown outcomes, the Manager's own failures, step-limit stops and missing request
bodies remain ineligible. Work DTOs expose the timestamp/consuming call without the
authorization key. The JSON example notes this optional field and the
complete Mermaid includes it; the regenerated core Mermaid's abbreviated fields are unchanged.

Failed work may carry `failureReason`: at most 300 characters, redacted, set by the
native observer when a specialist step ended without a result, or by worker readback when
the dispatch's Run ended without starting it (#64). Context and
`reconcile_work` return it so the Manager can retry within the retry policy or pause.

Work may also carry `retryNotBefore` (a database Date). A trusted confirmed retriable
failure sets its next eligible time from the accepted Run's base/max backoff and retry
ordinal, including bounded retry-after. The next registered attempt carries that exact
time; new Run identities cannot shorten it. Dispatch checks it before changing work
state. Context exposes `dispatchReady` and ISO timing; owned reads return the ISO time.
The JSON example notes this optional field and the complete diagram includes it;
the regenerated core diagram remains abbreviated and unchanged.

Issue #64's step limits (checkpoint 7) add optional work fields: `dispatchedAt` (set
where a row turns `dispatching`), `nodeExecutionId` and `nodeStartedAt` (from the
specialist node's start, so a worker restart keeps the timer), and
`stop {reason: "step-limit", stoppedAt, limitSeconds, end?}`, written with the row's
failure when the worker stops a step at its limit. `end {at, outcome, childRunId?,
durationMs?, tokens?, endedAfterRetry?}` is the abandoned-call lookup's result. A step's
stop count is the number of rows with its `actionKey` that carry `stop`. The Run's
`aiJobs` row gains optional `stopReason: "step-limit"`. A stopped step is retried only
while its `retryPolicy` allowance lasts (for a picture, `retryDefaults.paidImage`, 0 by
default, so a stopped picture is not retried unless an administrator raises it for new
booklets) and its stop count is under `runs.stoppedStepRetries`. The JSON example notes
these fields and the complete diagram includes them; see [stopped steps](../../runs.md#stopped-steps).

K8 (2026-12-20) adds one optional field to the booklet Run's `aiJobs` row, written in the
Run's settlement transaction when its outcome is `step_budget` or its workflow crashed
without an outcome (#251):
`autoContinue {state: "due" | "started" | "declined", at, tries?, reason?}`. `at` is when the
Run ended, then when the mark was closed; `tries` counts attempts that could not start yet;
`reason` names why the server declined (no content). A partial index on `autoContinue.at`
for `state: "due"` is created at startup (no migration). The JSON example shows no job, so
it is unaffected; see [stopped steps](../../runs.md#stopped-steps).

Issue #64 R3 adds two optional v2 production fields; neither needs a migration or an index.
`stopRequested {at, reason: "account" | "run" | "change"}` (D23) is set by a suspension or a booklet
Run's cancellation on the account's (or the Run's) `in-progress` productions, or with
`"change"` when the creator confirms a change at an open question (R06), in that
change's own transaction, which also moves `version`. The next exchange reads it and ends
the Run with a `stop_requested` pause; start, Continue and a page edit remove it in the
paying transaction that checks the account. Missing means not flagged. `usage` (D21)
holds the totals an exchange checks its limits against: `textCalls`, `imageCalls`,
`nonPaidCalls`, `managerTurns`, `unresolved`, `active`, `steps`, `elapsedMs` (or
null), `cost {subtotal, unknownRecords, otherCurrencyRecords}` (an exact decimal string
in the snapshot's currency) and `readAt`. A dispatch adds its call to `textCalls`, `imageCalls`, `nonPaidCalls` or
`managerTurns` in the same production write; after each exchange's reply every total is read again exactly from
`bookletWork`, `aiUsage`, `runEvents` and `aiJobs` and stored over an older `readAt`,
without moving `version`: all of them if `version` is unchanged, otherwise all but the
call counts. A running production without `usage` is
aggregated as before until that first read fills it; Continue removes it, so a new Run
starts from the records. The dispatch check uses the exact
text and image call counts and the stored cost, step and elapsed totals, which can lag by
the calls whose records arrive after the last read, so a cost limit may be passed by that
booklet's calls in flight (D21). The context an exchange returns still reads its work
counts, including open work, from `bookletWork` in one aggregate. A release without these fields
rejects a production that carries them. The JSON example notes both fields, and both
diagrams include them.

The native `retry-wait` uses existing opaque checkpoint intent
`{pending:{action:"wait",callId}}` and existing application-owned `runDecisions`.
`booklet@2.resumePaused` checks registered work and the exact call-bound presentation,
then uses the existing journaled application decision source when eligible. It neither
grants nor dispatches work. These are existing fields, so JSON/schema diagrams remain
unchanged. Fixed-code blocked-wait records use existing audit events.

The explicit [v2 schemas](../../../src/lib/server/booklets/documents-v2.ts) and
[v2 repository](../../../src/lib/server/booklets/repository-v2.ts) reuse the existing
collections and owned transaction/admission validation. New v2 production creation is
atomic; existing v1 records are never converted. Strict v1 readers remain unchanged;
mixed readers discriminate documentVersion. Production v2 adds creation identity,
a snapshotted retry policy and a versioned opaque checkpoint capped at 64 KiB.
The JSON example includes an independent v2 draft beside unchanged v1 examples.
`checkpoint.humanInteraction` holds the one open or latest question: its request id,
the creator's `response` once answered, and `acted: true` once an exchange carried a
decision after the answer that was not refused, and `change` (`{category, subjects}`) when the
creator typed a change at that question and the app started it, and `turnHash`, the
fingerprint of the asked turn's filled parts, and `shownHash`, the fingerprint of the sorted
revision IDs those parts show. A proposed change also keeps `asked`, the creator's own words
that led to it (at most 4,000 characters). A new question overwrites it.
`checkpoint.answered` keeps the last 6 plain answers, up to 6 pinned change-starting
answers and every answer given after the oldest of those, 18 and 14 KiB in all with the oldest dropped first (never the newest 6) (`{requestId, prompt, choices, labels?, text, id?, turnHash?, shownHash?, change?}`:
the chosen options' words, the question's own ID, `change: true` for answers that started a
creator change with text cut to 500 characters instead of 200 (for a confirmed proposal,
its `asked` words), and the turn and shown-work
hashes for a plain answer only), recorded where each answer is recorded; both live in the
opaque checkpoint JSON, so no schema changes.
`checkpoint.humanInteraction.keepOffer` (`{artifactId, revisionId}`) is the one version a
`corrections` question shows with a `keep` option. When the creator chooses `keep` and types
nothing, `checkpoint.kept` holds that version with up to 6 confirmed findings from its complete
reviews, whole-book ones included (12 KiB in all, oldest choice dropped first); asking about that version again ends it. Reviews receive it as the app-only `constraints.creatorKeeps` while the
version is current. It accepts nothing: acceptance still needs a passing review, and the
reviewer never excuses content unsafe for a child.

V2 content preserves exact manuscript text and useful JSON creative fields. It adds
native image-spec/book-layout/page-spec variants and source contentHash identities;
v1 sources retain sha256. Assessment parsers support six modes without granting
quality or execution authority. Draft v2 revisions now write atomically with their production index pointer, preserve
exact text and verify local immutable source/owned original identities. Their contentHash
is SHA-256 of canonical content, matching the Manager source contract; v1 keeps its
hashVersion-1 wrapper. Active creative-text writes now require a current owned prepaid
Manager and a unique retained native proposal, exact evidence/sources and matching
funding. Stage locks and purchased page/canvas/panel limits remain server enforced.
The same text producer/artifact publishes once, including across continuation.
Image writes now match a selected original from observed Generate work, using its
exact sources, funding and evidence. Each original/artifact publishes once; several
returned originals may have distinct candidate revisions without another generation.
Manager acceptance, structural completion and revalidation wiring are locally verified
in 09; actual application-connected Dify execution remains checkpoint 12 evidence.

V2 revisions gain optional `revalidatedFrom`
lineage to an owned revision of the same artifact. The write preserves exact
content/assets and records replacement sources. Manager may reuse retained producer
evidence; when new review evidence is supplied, it must identify that exact context,
including original pixels for images. MCP may omit content when this reference
is supplied, allowing server-side reuse of large retained text. This path is verified
locally; it is not a completed checkpoint claim.

For a new v2 production, this same lineage may identify a selected revision in its
direct owned v2 `sourceProductionId`, within the same booklet and matching stable
subject/artifact responsibility. Exact content/originals copy only into an empty
responsibility, initially unaccepted; replacement dependencies are local. Existing
original storage gains an attachment to the new revision, with no duplicate bytes
or invented provider work. Page originals must match the new purchased canvas/format.
Compatible body-review lineage remains labelled with the revision actually reviewed;
Manager decides whether new context needs another review. Current-manifest whole-book
coverage is never inherited. Legacy v1 contracts and reuse services remain unchanged.
Subsequent unchanged revalidation of an imported candidate verifies its owned original
reuse provenance and exact body/assets; it does not invent producer work or force a
new body review solely because the byte store belongs to the predecessor.
The JSON notes describe this use; both Mermaid relationships already represent these
source-production/lineage/attachment links, so their structure is unchanged.

Request-backed corrections now bind confirmed findings to exact selected baseline
revision identities and reviewed targets. Correction review preserves the original
finding body and before/after source identities. These guards reuse existing work,
assessment and revision fields; the JSON example and both Mermaid views are unchanged.

V2 Manager manifest assembly now reuses the immutable revision writer. Each page
binds an owned page-image source and its exact original attachment. Provenance uses
the admitted Manager Run and a `manifest:` snapshot operation ID; it does not claim
a specialist execution or create a work attempt. Unchanged manifests can retain
`revalidatedFrom` with replacement dependency sources. These use existing content,
source, asset and provenance fields, so the JSON example and both diagrams remain
structurally unchanged. Draft publication and Manager selection do not complete a
production or change its final manifest pointer.

V2 structural completion is now locally implemented. An explicit selected manifest
revision binds the owned accepted dependency graph and purchased layout/page structure;
full original-byte verification happens before the short atomic metadata write.
The existing production fields become `lifecycleState:completed` and
`currentManifestRevisionId:<selected revision>`. The receipt reuses its existing
`revisionId` field, and exact replay precedes byte I/O. Manager owns whole-book quality
policy using exact-revision full-history coverage facts; no human/quality prerequisite
is added to the application lifecycle. Native Run termination is separate. This adds
behavior over existing fields, so JSON and both diagrams remain structurally applicable.

Finishing as is (owner decision 2026-12-22, see
[prelaunch decisions](prelaunch-decisions.md#finishing-as-is-at-the-book-limit-pause)) is the
creator's own completion at the book-limit pause, with no Run. It uses the same walk with
one exception: a source may be the current, unaccepted revision of an artifact the reader
never shows (not the manifest, the layout or a page picture). It sets the same two fields
and adds the optional v2 production field `completedAsIs {at, unreviewed[]}`, which lists
those artifacts. It writes no acceptance, work, usage or charge. A later completion removes
the field. It needs no migration or index. The JSON example notes it, and both diagrams
show it.

V2 image registration/dispatch now consumes the exact retained preparation, preserving
its call ID/hash, target and source identities. Image eligibility uses its own configured
call ceiling; Manager retains preflight policy ownership. Partial native image results
are retained as work before media storage. The existing media service accepts an internal
v2 ownership option and checks each observed outputKey, original canvas and format.
It preserves complete bytes and supports several independently keyed originals from one
Generate, including retention after cancellation; it does not authorize redispatch or
revision publication. The asset format stays at version 1: operationId is the v2 work
callId and sourceRevisions.sha256 stores each source contentHash. No collection, index or
field is added. The JSON example records this interpretation and both diagrams show
the v2 work relationship. Trace evidence the worker and reconcile keep for a work row names the
evidence operation `fingerprint(["booklet-work-evidence", work._id, runId])`, not the
call ID. Evidence operations are keyed by account, but a call ID is unique only within
its production, so two books could otherwise conflict (#64, staging Run 5). This changes
no booklet document, field or diagram. The MCP retention gateway matches the exact observed native
file and uses the existing restricted downloader; fixture HTTP responses are synthetic.
MCP source delivery now returns ordered verified original pixels separately from JSON
identity metadata; the local fixture binds synthetic native handles to the actual
Manager/Reviewer Code nodes and records exact visual coverage of a published image.
Actual Dify file conversion is unverified. This uses existing work/revision/asset fields
and relationships; the JSON example and both Mermaid versions remain structurally valid.
This is local service verification, not provider execution.

Planner cast/location roster proposals are deltas for their respective subject kinds.
The revision writer preserves the other kind's current IDs and records the preceding
roster revision as a source when merging. Subjects of the other kind in a delta are
ignored; unregistered subjects and a stale explicitly selected roster source fail. When a
cast or locations is made again after a story change, a roster or description it leaves
out keeps its content in a new revision made from the current sources, and the app indexes
a new subject it names (#251). A subject an earlier change took off the roster does not
rejoin only because it is described again, and the writer is not given it until a roster
lists it again. A change asked only of some of the rostered subjects never keeps one of
them as it was: in a cast made afresh, `constraints.mustDescribe` names them. The raw child delta remains unchanged in
work retention; the saved revision/hash describe the combined roster. Initial roster
work may publish its observed descriptions after their stable subjects are indexed.
These are guarded writes using existing fields; the JSON example and both diagrams
remain structurally unchanged.
V2 work, assessment and Manager acceptance storage is implemented alongside v1.
Work uses registered/dispatching/succeeded/partial/failed/unknown states; only confirmed
retryable failure permits a new attempt, bounded by the production snapshot. Unknown
results remain unresolved until server observation. Creative-text registration now
derives action identity from the validated full child request and exact source content;
active registration checks the native parent Run and consumption workflow/job binding
inside its transaction. Dispatch repeats the same checks, including cancellation and
native execution status, before changing a registered intent to dispatching. A registered,
unsubmitted intent may bind to the current admitted successor; its work `runId` then
records that dispatching parent. Previously dispatched work remains non-replayable.
Dispatch usage/lock checks and trusted native outcome retention are locally verified
in 09; hidden provider SDK attempts and incomplete costs remain accepted unknowns.
Observed Manager reasoning rows keep `category: "paidLlm"` but count as Manager turns:
`execution.maxTextCalls`, plus what each confirmed change added (`changeAllowances`), bounds
specialist text calls only, and the optional
`execution.maxManagerTurns` in the package and production snapshot bounds Manager turns
(200 when unset, so packages and snapshots frozen before it keep their hashes; #64).
No stored row changes. The JSON example and both diagrams include this optional field.
Work may additionally retain `requestPayload`, the exact meaningful request JSON,
capped at 256 KiB. Registration derives `requestHash` from it after filling cited
sources from their stored revisions; a supplied hash must match. Creative registration stores
it in the same transaction as intent, excluding only renewable reference URLs/native
file handles. Owned work reads expose it through the existing bounded typed reader.
This preserves text and extension fields without diagnostic redaction, so restart
does not require reconstructing a request from a hash. Older records may omit it;
their missing body is not proof that dispatch can resume. No new collection or index.
The JSON example and both diagrams include this optional field. Reviewer registration
now retains each item's immutable target scope in that same request body. Reviews can
compare distinct revisions of one artifact; duplicate source tuples fail. Request-backed
assessment writes match the selected item's scope and exact retained native proposal.
Legacy metadata-only server records retain their existing behavior. No persisted fields
changed, so the JSON example and both diagrams remain structurally unchanged. Image
registration, the assessment MCP gateway and bounded recovery are locally verified
in 09. Actual Dify execution remains 12.
Native Manager `decide` observations also use the existing work fields for durable
paid LLM attempt facts. Their request body is unobserved; the metadata hash is not a
prompt hash. Successful complete bounded outputs may be retained; failed reasoning
stays unknown until trusted success updates the same attempt. Retention remains valid
after cancellation and changes no production fence/version. These are new uses of
existing fields, so the JSON example and both diagrams remain structurally unchanged.

The native v2 observer now retains matching complete child envelopes in optional
`resultPayload` (at most 1 MiB), with `resultObservation` carrying native execution,
node, retry and loop identities. These fields share the work record and its 4 MiB
BSON bound; no separate output collection. The observer requires the accepted Manager
workflow ID, native run, fixed child node and registered call/invocation/item identities.
It uses the existing worker transaction and redacted trace storage. Exact creative
bodies stay separate from diagnostic redaction. Truncated or unrelated output does
not establish a terminal result. Duplicate observations are idempotent; conflicting
terminal bodies fail. Retention may finish after cancellation, without granting
dispatch, publication, acceptance or retry authority. Bounded worker reconciliation
is locally verified in 09. Safe provider-failure classification remains an accepted
limitation; absent explicit evidence, outcomes stay unknown and cannot be replayed.
Actual target integration proof remains 12.
Correction roots bind task, target
and funding identity. Counts derive from distinct dispatched corrective actions;
technical retries reuse an action key. No separate correction-budget collection.
Dispatch requires correction metadata for a changed request on an already attempted
creative task/target in the same funding scope. Work that failed is the exception once
the creator has answered something else: the retry is then a first attempt, because a
failed result has no finding to correct. An item that failed beside a made one is another:
while it has no version, it is sent again by itself as a first attempt, within the retry allowance. When that attempt succeeded and every
target artifact's accepted revision is its current one, the refusal says the work is
done and to go on (while the checkpoint records a creator's change, to carry it into the
later work it touches or show it to the creator). Counts are per target, across target
regrouping; independent targets do not spend each other's allowance. Other specialist
operations remain separate tasks. Historical funding resolves through retained commerce
receipts. Only dispatched attempts count; technical retries count once. This changes
enforcement, not fields or relationships, so the JSON example and both Mermaid views
are unaffected.
Completed productions permit only final checkpoint and short-lease acquisition/release
metadata. Creative mutations remain closed; metadata still requires ownership, a fresh
version/fence and an unexpired production. Checkpoint receipts include their confirmed
fence. No state field or relationship changes; the JSON example and diagrams are unchanged.
Gateway-local mutations can check and advance the existing production fence in their
database transaction, leaving `mutationLease` null. Creative-text registration uses
this atomic mode. A live lease blocks it; stale versions/fences fail, failed writes
roll back the fence, and exact receipt replay does not perform another mutation.
The existing explicit lease API retains its behavior. This adds no storage fields.
The v2 MCP checkpoint and creative-text register handlers use these atomic writes.
An initial expected fence of zero is valid in atomic mode; returned fences advance
from it. Gateway receipt replay retains the original CAS version. The explicit lease
and v1 mutation parsers still require positive fences. No example/diagram field changes.
V2 document reads expose allowlisted revision/work/assessment DTOs. Large values use
typed sections, ordered array pages and decoded Unicode text fragments with explicit
completeness. Cursors bind the owned document hash and reject changes; they do not
grant access to private database fields. This read projection adds no storage fields,
so the JSON example and both Mermaid views remain unchanged.
Artifact history reads page existing immutable revision metadata with an initial
ordinal snapshot. Later appends do not change that cursor's window. This query uses
the existing revision index and adds no collection, index or model field.
V2 index batches register subjects/artifact slots in one version/fence transaction.
Matching entries retain their pointers and IDs. Existing capacities and per-subject
responsibilities are reused; another candidate ID cannot create a duplicate artifact
responsibility. This restores the documented uniqueness invariant in v2 insertion
without changing stored fields; the example and diagrams remain applicable.
Creative registration targets resolve to actual artifact responsibilities for the
native operation and subject kind. Child selectors retain subject IDs and must belong
to those artifact parents. This distinction closes subject-alias accounting resets
without changing the stored schema or native wire fields; grouped revisions remain
supported. New local subject keys during initial roster creation stay under the roster
artifact's accounting scope. The example and diagrams need no field/relationship changes.
Assessments bind observed review scope and evidence, coexist per revision, and derive
completeness independently of model fields. Acceptance updates the exact revision
pointer atomically without adding an app human/quality-policy gate.

`booklets:0004-manager-state` creates the three new collection indexes, with no data
conversion. These are storage services, not dispatch authority: trusted observer,
prepaid admission, human correlation, MCP and Run UI wiring remain in 08-10. Existing
review-request/runDecisions fields are reused for human correlation; no new human
response collection or fabricated decision is introduced. No workflow is activated.
The existing v1 service descriptions below retain their version-1 scope.

Issue 59 (local only; decisions D1-D12 approved) adds `bookletCallOrigins` and the
index-only migration `booklets:0005-call-origins`. Each dispatched call, specialist or
native Prepare, gets one row, written in its dispatch transaction: `source` (`real` or
`fake`), why it was chosen (for example `placeholder-review`, `native-prepare` for
Prepare, which uses no AI model and so stores null modes, `app-prepare` for a
picture Prepare the app computed itself inside an exchange (#64, below), or `placeholder-reference`
when a real creative or edit call uses a placeholder as a reference, D3), the
two modes, the settings version and `simulated`. The row is never edited. Older calls
have no row and count as Real (D8). Any fake call marks its book version, even if its
part was discarded, and a version started from it (`sourceProductionId`) or reusing its work inherits the mark.
A version is also marked when any of its Runs was saved with the fake provider: the
existing Run record's `binding.mode` is `fake` (from `DIFY_MODE=fake`) for an `aiJobs`
row whose `run.target` is this booklet production. This covers books made before
source records existed, and it does not depend on the current environment. The
index-only migration `booklets:0006-fake-runs` adds the partial `aiJobs` index
`booklet_fake_runs` (`uid`, `run.target.id`, `createdAt`; only booklet Runs with
`binding.mode: fake`)
for that lookup; the `aiJobs` shape is unchanged. The admin summary lists versions
excluded by simulated calls or by fake-provider Runs. A fake result also needs its
saved `resultPayload`, no `resultObservation`, and only `simulated:<row id>` as
evidence, so it can never look like an observed provider result. The one other
result without an observation is a picture Prepare computed by the app (reason
`app-prepare`, source `real`, `simulated` false): it needs its `resultPayload`, no
`resultObservation` and exactly `app-prepare:<row id>` as evidence, and the trust check
accepts it only for an `image-executor` `prepare` row. Existing work,
assessment, revision and asset shapes are unchanged. The example and both diagrams
include the new row. The `app-prepare` reason changes none of
them: the JSON example, both Mermaid files, model-values.md, contracts.md and services.md do
not enumerate origin reasons, so they are unaffected.

Issue 64 checkpoint 1 adds `responsivenessRounds` and the index-only migration
`booklets:0007-responsiveness`. The book page times each conversation round on its
own clock and reports it in the background: a random round ID, row 2, the action
(`reply` or `continue`), the outcome (`turn`, `finish` or `stopped`), the duration and
its own delay in sending. The route stores `endedAt`, the report's arrival less that
delay, so the round sits on the server's clock.
The rounds route keeps it only for the production's owner and while
`runs.responsivenessRecording` is on. The AI worker later adds `builtAt` and a
`summary` built from the round's window of existing records: whether a booklet Run
was created in it, run events (`nodes`), booklet `mcp-tool` runtime records
(`exchanges`, `turns`, the app time and the child-result fallback) and Manager
`reason` work rows (`decisions`). A round that cannot be built keeps
`summary: null`. Rows hold identifiers, counts and durations only, expire after 30
days, and are never run stage events or usage records. The same migration adds a
partial `runtimeLogs` index on `productionId` and `timestamp`; booklet `mcp-tool`
runtime records now carry optional `runId`, `productionId` and `turn`. The JSON
example and the complete diagram include the round; the core diagram does not.

Issue 64 checkpoint P2 adds the data-only migration `booklets:0008-reset` (before release;
owner-approved on 2026-12-17; no model field, collection or index changes). It refuses
to start while a booklet Run is not finished or a credit hold of one is still active (it
settles nothing), removes the stored image files through the object store, then deletes
every record in the booklet collections (books, productions, revisions, repository and
service writes, work, assessments, acceptances, call origins, generations, review
requests, quality reviews, reuse acceptances, MCP transfers, parts and budgets, signals,
responsiveness rounds, assets and asset bytes), the booklet Runs (`aiJobs` whose
`run.target.adapter` is `booklet`) with their persona responders' child Runs, and their
`runEvents`, `runDecisions` and `aiUsage` (the owner kept this deletion, 2026-12-17), and
verifies none remain. The credit ledger and reservations, consumption orders, charges
and allocations, audit events, runtime logs, execution evidence and the booklet
settings and workflow policies stay. With no booklets it changes nothing, and a second
run is safe. The JSON example and both diagrams are unaffected.

Issue 64 closing checkpoint K4 (storage cleanup, 2026-12-20) adds no document, only
cleanup and one field. `resetBooklets` now also removes the Run images of the booklet
Runs it deletes: the objects (originals and display variants) of their `runAssets`,
`productAssets` copies and non-deleted `runAssetStages`, files first and rows after, with
the same refusal for objects of another store. The migration's recorded checksum is that of
its `run` function (`(db) => resetBooklets(db)`), so this change does not alter the record
of `0008` where it was applied; staging applied it before K4, and the shipped package
produces no Run images (its results carry `images: []`), so nothing was left there.
Migration `booklets:0010-reset` (released 2026-12-20; applied by hand on staging at 2026-12-20T11:28:54Z; owner-approved 2026-12-19 and 2026-12-20) repeats the reset for booklets made after `0008` was applied on staging: the same `resetBooklets` call, the same checksum, its own ledger id, the same refusals, and no model change; with no booklets (production) it changes nothing.
Migration `booklets:0009-transfer-expiry` (before release) adds a TTL index on `createdAt`
of `bookletMcpTransfers` and `bookletMcpTransferParts` (30 days), a partial index of
`bookletAssets` rows still `staging` for the sweeper, and dates part rows written before
the field existed (once, in the migration; the startup index hook only creates indexes, and a
part an older instance writes during a rolling deploy stays undated). Part rows gain
`createdAt`; the JSON example and the complete diagram show it (the core diagram has no
transfer nodes).
The AI worker removes originals whose row stayed `staging` for 24 hours (object first,
then row, at most 20 per cycle, every ten minutes) and records a `booklet-storage-swept`
count.

Issue 64 checkpoint 2b adds `bookletSignals`, one document per booklet:
`{_id: productionId, stamp, updatedAt}`. After a committed write the book page shows
(a worker event, form or job status of a booklet Run, its settlement, an answer
submitted to it, a booklet MCP tool write, or a creator command), the writer upserts it
with a new random stamp; a failed upsert is logged and ignored. The web process watches the collection with one change stream
and holds the page's long poll until the stamp changes, for at most 25 s. The stamp is
opaque and carries no content. The collection has no TTL and no index beyond `_id`.
The same checkpoint adds an optional top-level `reply` to a `requestHuman` receipt in
`bookletRepositoryWrites`: `{key, hash, response, authTime, at}`, the owner's reply
held until its native question exists. It sits beside `result`, never inside it, so
a replayed receipt returns `result` unchanged. The JSON example and the complete
diagram include both; the core diagram does not.

## Outcome

The accepted model uses a **production document with an embedded content index**.
Subjects and artifacts are nested identities, not independent collections. Immutable
content revisions and growing histories remain separate documents. T14 implements these repositories; T15 and T16 add lifecycle transactions, exact-revision approvals and private original-media services.

- [Simple Mermaid schema](model-core-mermaid.md)
- [Complete Mermaid schema](model-complete-mermaid.md)
- [Concrete JSON example](model-document-example.json)

The example is a partial production with two manuscript revisions, a character
and a page plan containing panels and lettering. Its `collections` wrapper groups
separate documents for reading; it is not a stored parent document or a seed file.
External order, Run and evidence references are explicitly identified.

The simple diagram shows core document boundaries. The complete diagram expands
nested content, lifecycle, economy and media fields, including labeled future
export/share references. Both are generated from the same maintained definitions.

Boxes show document boundaries or explicitly labeled existing service views.
Indented `{}` objects and `[]` arrays stay inside their owning document. References
between documents use stable IDs, not relational joins or collection-per-object
assumptions. `I` marks implemented capabilities in the named owner. Other labels distinguish
current contracts and later proposals.
The economy view covers domain integration, not every internal Unibase collection.

## Scope

The [PRD](prd.md) governs behavior. Dedicated persistence schemas are separate from the unchanged
[v1 workflow contracts](contracts.md). Field lists
are operational summaries, not exhaustive DTOs. Later execution, quality and delivery
proposals retain their review status; accepting the index does not approve all of them.
The booklets extension registers namespaced index migrations, a Run domain adapter
and the T17 MCP catalog. It has no routes, navigation or workers. Lifecycle services
use existing Unibase charging and enqueue only the parent orchestrator; they make
no generation calls.

## Approach

### Document boundaries

- **Booklet** owns identity, owner, current-production pointer and nested deletion/
  recovery metadata. Paid productions remain separate documents. The owner's delete
  (#325, `deletion.ts`) sets `deletion.deletedAt` and `deletion.recoverUntil` (exactly 30
  days later) in the account's wallet transaction, so it cannot overlap a paid start. It
  covers every version, erases nothing, and is refused while any version has a Run that is
  not settled (one waiting for the owner's answer included) or a paid step without its
  Run, unless that step's order has expired. Restoring sets both back to null. An
  hour after the 30 days the worker erases the book (`erasure.ts`, every ten minutes): its
  stored pictures and display copies, every record of its versions, its Runs' inputs,
  results, events, answers and pictures, then the versions and the book. A book with a Run
  that is not settled waits. Credits, orders, usage, the emptied Run rows and the raw
  execution evidence stay; the evidence goes on its own date, except that of a paid call
  with an unknown outcome, which stays held (no tool releases it yet). A picture the
  owner saved to a page of their own stays with that page. Copies at Dify and
  the AI providers, and backups, are not reached. The server refuses a deleted book's pictures, but a browser that
  already loaded one may show its private cached copy for up to a year. No field changed,
  so the JSON example and both diagrams are unaffected.
- **Production** embeds the brief, frozen creative configuration, stage locks,
  mutation lease and bounded `subjects[]`. Each subject contains `id`, `kind`,
  `label`, optional page role and `artifacts[]`. Each artifact entry contains its
  stable `id`, responsibility `kind`, `currentRevisionId` and `acceptedRevisionId`.
  There is no independent artifact version or Subject/Artifact collection.
- **Artifact revision** is a separate immutable document with `productionId`,
  `artifactId`, `subjectId`, kind, ordinal, content hash and operation provenance.
  Its typed content embeds panels and lettering, story units, or accepted manifest
  entries. Sources and asset identities are bounded embedded references. Raw prompts
  and provider envelopes stay in evidence storage.
- **Generation admissions**, review requests and quality reviews stay outside Production. Human submissions remain in existing `runDecisions`; revision requests, allocations and charges reuse commerce documents. Repair usage is derived from generation records grouped by `repairRoot`, bounded by the frozen package limit. For v1 no separate attempt, repair-budget or attachment collection is introduced;
  v2 uses the Work attempt records described above.
- **Manifest** is a revision kind, not an Edition collection. Its nested page
  entries bind order, exact image revisions, original assets, quality and approval.
- **Economy** reuses existing Unibase documents. Production references its order;
  it does not embed a second mutable wallet, charge journal or entitlement balance.

### Identity, concurrency and growth

Stable subject and artifact IDs are scoped to a production. Revision reads resolve
`productionId` first and validate `subjectId` and `artifactId` against its embedded
index, owner and artifact kind. Current/accepted pointers must refer to revisions
of that same artifact. Artifact IDs are unique within the production; subject IDs
are unique in the roster; an artifact responsibility is unique within its subject.
These nested-array uniqueness checks require service validation, not an assumed
MongoDB unique index on elements of a single document.

All index/pointer mutations use the production's expected version and active mutation
fence. There is one active mutation workflow per production. Insert an immutable
revision and advance the corresponding pointer transactionally; never hold the
transaction open while calling a provider. Stage locks and downstream authorization
must be atomic. Unknown provider outcomes need reconciliation, not automatic replay.

Enforce package-derived subject/artifact counts and encoded document-size bounds
before persistence. Never silently truncate content or split a production into a
second implicit index. Large content, revision histories, raw evidence and media
bytes stay outside the index. Production versions themselves are not embedded in
Booklet. Default BSON ceilings are 1 MiB per production and 4 MiB per revision;
trusted server options may override them within 1 KiB?8 MiB. These are storage
safeguards, separate from package capacity.

### Unibase compatibility

Read-only inspection of Unibase's `src/lib/server/commerce/orders.ts`, commerce
contracts and execution evidence services found no requirement for standalone
booklet artifacts. Orders address an opaque `targetId`; allocations retain stable
`subjectId` values; the admission hook accepts the existing database transaction.
Unitale can resolve those IDs into its embedded production index without changing
Unibase's finance, Run or measurement storage.

**No Unibase change or template import is required for this boundary decision.**
Any later discovered shared-contract change must first be implemented and reviewed
in Unibase, then imported into Unitale after the user's review. Existing T01 DTOs
are not silently redefined as persistence documents; T14 uses separate persistence schemas and explicit date-to-ISO views without
changing public v1 payloads or exposing a new API.

## Maintenance and validation

[booklet-model-review-data.mjs](../../../scripts/booklet-model-review-data.mjs)
owns document fields, nesting and cross-document references.
[booklet-model-diagram.mjs](../../../scripts/booklet-model-diagram.mjs) generates
both Mermaid views through the [Mermaid renderer](../../../scripts/booklet-model-mermaid.mjs).
Both views share the same document definitions. Update the canonical definitions,
this guide and the JSON example when model boundaries or fields change.

```sh
npm run docs:booklet-model
npm run check:docs
```

The check rejects stale generated views and references to unknown diagram documents.
It does not infer semantic changes from runtime schemas. Inspect Mermaid previews for readable labels, nesting and relation clarity. Fixed
colors preserve label contrast. Code generation requires no network or renderer.

## Repository interfaces and limits

[bookletRepository](../../../src/lib/server/booklets/repository.ts) takes a database,
verified server actor and optional trusted clock/storage limits. It exposes owned
book/production/artifact/revision reads; bounded lists; createBook/createProduction;
addSubject/addArtifact; appendRevision; and acquire/renew/releaseLease.

`createProduction` reads an existing owned `consumptionOrders` record with matching
`targetId` and product type `booklet`. Creative fields come from the frozen order
extension; authoritative terms supply package identity and validation allowances.
The trusted caller supplies matching execution capacity. Only queued/started,
unexpired orders can create productions. `bookletLifecycle.start` charges once and transitions the draft in the commerce admission transaction; draft persistence alone never authorizes generation or spends credits.

Creation can participate in an existing MongoDB transaction. The order must already
have been inserted in that transaction. Unibase's order-creation admission callback
runs before insertion. Production is created against an existing queued order, then paid admission uses the start callback, where that order already exists. Results are usable only
after the caller commits. Transactions serialize account-access changes.

Every write has a scoped stable key and normalized input hash. Original results
live in `bookletRepositoryWrites`; identical retries return the original result
after current access/ownership checks. Different input conflicts. Receipts are
operational history, not generation operations or customer charges.

A booklet exchange (`booklet_exchange_v2`, #64) writes one receipt for all of its
actions, with the same fields: `scope` is `exchange-v2:<productionId>`, `key` is the
sent fence (or `first`) and the Run ID, and `result` is the stored reply. Its actions
write no receipts of their own, except `request_human`, which keeps the
`production-v2` receipt the question is found by. The exchange keeps the Manager's
counters in the opaque checkpoint as revision 29's `consume` node does, and adds
`final` and `review` to `pending` for the review chain. A prepare of several pictures
(K11) keeps the ones not yet drawn as `pictures` (`runId`, `current`, `drawn`, `shared`,
`queue`) in the same checkpoint, and when the queue ends early it leaves the targets never
drawn as `undrawn`. These are
existing fields with new values, so the JSON example and both diagrams are unchanged.

V2 `requestHuman` receipts additionally retain `result.humanRequest`: request ID,
original Manager Run, immutable target tuples, `{mode:"raw-v1"}` response contract,
exact native form body and presentation hash. The question card's metadata
ID identifies the request without displaying technical IDs. The form reserves the
existing native response placeholder; its hash includes that placeholder exactly
once. This reuses the receipt rather than adding another request collection. A reply
sent before the native question exists is held on the receipt (`reply`, issue 64) and
submitted when the question's decision row is written; submitted answers remain in
`runDecisions`, and only those count as answers. Owned reads match the original Run,
the native `human` node, the question ID on the form's first card and the exact
presentation. Only a submitted authenticated user intent is returned
as an answer. Unknown submissions remain pending, and changed targets are stale.
Manager acceptance remains separate. The JSON example and complete diagram include
this optional receipt result.

A conversational request (checkpoint 10-chat-version) also retains `turn`, a
version-1 booklet turn from `src/project/booklets/turn-contract.ts`, or `null` for
earlier requests. It holds Manager-ordered parts: prose, one question, style choice or
approval, artifact cards, images and an optional milestone. A turn may instead hold one
proposed change (G21, issue #256): `{type:"change", id, targets, summary}`, where
`targets` are saved artifact IDs and the repository binds their current revisions as
request targets. The app derives the change's category and subjects from those targets
and prices it; the part stores no price, category or subject list. It is a value inside
the existing `turn` object, so no collection, field or index changes and the JSON example
and both diagrams are unaffected. Every shown revision must
be a request target, and every shown image must be an asset retained by that exact
revision. The repository derives generic fallback cards from the turn and appends the
turn as one fenced `booklet-turn` block, so the exact form matched by `human_response`
binds the typed turn too. The owner's reply is a typed version-1 `answer`, `approve`
or `changes` JSON value sent as the raw-v1 response; the Manager still decides what it
means. No collection or index is added. The core diagram excludes operational receipts; its
structure is unchanged and its acceptance status is refreshed. Both generated views
are checked. These are local checks, not live Dify form evidence.

A production lease lasts 1?300 seconds. Acquisition/takeover increments a durable
fence; every creative write checks expected version, holder, fence and expiry.
Renewal and release are versioned/idempotent. Revisions and pointer updates commit
together. Dedicated lifecycle methods own accepted pointers, stage locks and completion; there is no general-purpose patch endpoint.

Lists accept 1?100 items (default 25). Book/production pages use stable ID order;
revision history uses increasing ordinal. Cursors are query/account scoped and
never substitute for ownership filters. Completed/closed/expired productions reject
new mutations; committed idempotent retries remain readable with authorization.

### Implemented and remaining decisions

| ID      | Status                                                                                                                                       |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| D01/D02 | Implemented embedded identities and per-subject responsibilities; no separate artifacts collection                                           |
| D03     | Implemented immutable revisions, transactional ordinals and canonical hashVersion 1 over content/identity/sources/assets                     |
| D04     | Implemented package counts, strict payload validation and BSON size ceilings; raw evidence remains external                                  |
| D05     | Implemented paid start/continuation/revision reopening and manifest completion; new productions are drafts                                   |
| D06     | Implemented production version, lease/fence, rollback and replay receipts                                                                    |
| D07/D08 | Implemented exact human approvals, explicit reuse acceptance, generation locks and bounded repair admission; workflow scheduling remains T20 |
| D09     | Implemented owned order association and frozen creative snapshot; no Unibase changes                                                         |
| D10     | Implemented original-byte verification, durable retention/attachment and approved source routing                                             |
| D11     | Implemented owner scope, rejection of deleted books, owner delete with 30-day recovery, and erasing after it (#325)                          |
| D12     | Implemented manifest checks and evidence-bound completion; MCP exposure remains T17                                                          |

Same-production dependencies are the default. A new paid production can reference its declared source production only after a persisted exact-revision human reuse approval. Reused content is copied into an empty matching responsibility with the same stable subject identity; the source remains immutable. V1 aggregate character
and location payloads are rejected by persistence; individual description and roster
variants are explicit. Once admitted, image appends require a matching generation authorization and retained original receipt. Completion verifies current accepted revisions, human decisions, passing quality evidence and original bytes. A stored draft alone cannot complete a production or make content public.

Indexes cover owner reads, unique order association, unique production/artifact/
ordinal, source lookups and scoped idempotency. The forward-only migration is
`booklets:0001-repositories`; it converts no old records and creates no sample data.
Run `npm run test:booklet-repositories` for disposable replica-set tests.

### Existing sources to reuse

- [Booklet contracts](../../../src/project/booklets/contracts.ts) and
  [workflow contracts](../../../src/project/booklets/workflow-contracts.ts).
- [Commerce contracts](../../../src/lib/contracts/commerce.ts),
  [orders](../../../src/lib/server/commerce/orders.ts),
  [catalogs](../../../src/lib/server/commerce/catalogs.ts),
  [billing](../../../src/lib/server/commerce/billing.ts),
  [promotions](../../../src/lib/server/commerce/promotions.ts) and
  [wallet types](../../../src/lib/server/store/credit-types.ts).
- [Measurements](../../../src/lib/contracts/execution-measurements.ts) and
  [evidence service](../../../src/lib/server/execution/measurements.ts).

Repositories, lifecycle and media services are implemented. Specialist/reviewer workflows, orchestration, MCP exposure, creator UI, reader, PDF and sharing remain their assigned tasks. Offline service tests are not live Dify acceptance.

## Lifecycle and media service boundaries

`bookletLifecycle` starts/continues paid production, quotes and starts revisions (bound to the expected production version),
requests/applies human reviews, authorizes and inspects image generation, reconciles
failed/unknown outcomes and completes a manifest. All service mutations use owned
transactions and receipts in `bookletServiceWrites`. Mutations with a caller lease
recheck its fence/expiry before persistence. An authorization receipt identifies an
operation; it is **not** permission to replay a provider call. T20 must inspect the
operation and reconcile uncertain execution before dispatching again.

`enqueueBookletRun` binds an active consumption workflow to an existing Run with
zero generic Run credits. It accepts only a validated booklet orchestrator, no
persona and no uploaded files. Generic Run-start admission rejects booklet targets
to prevent bypassing the prepaid binding. A paused Run is answered through the
existing authenticated Human Input UI. A new continuation requires verified prior
termination; it does not buy another package. T20 supplies the actual orchestrator
publication. The picker endpoint remains a T21 integration, not a route added here.

Checkpoint 09 extends this admission boundary to explicit v2 productions. Both
`booklet@1` and `booklet@2` remain registered; the selected orchestrator and successor
must match the stored production's version. V2 ownership uses the same owned book
check inside the caller transaction; default v1 readers still reject v2 records.
Admission increments only the production version/update time, preserving checkpoint,
work, retry snapshots and immutable content, and reuses the existing consumption/job
binding. The v2 adapter rejects generic Run admission and does not apply v1 creative
approval gates. `bookletLifecycleV2` starts and continues that production through the
existing consumption journals, and finishes a workflow only with verified termination.
Shared version-aware persistence validates the selected schema and fences the stored
document version, preventing conversion through a save. These calls preserve opaque
checkpoints, retry policy and content; the service does not dispatch providers. V2
revision quote/start uses the same subject/stage-lock checks and quote/allocation
journals as v1. Quotes bind the exact production version and accepted amount; a new
revision records its funding origin and reopens working state without changing old
revisions or the selected manifest. MCP and automatic recovery wiring remain
subsequent work; no orchestrator is activated here.

The admission slice itself changed no document field, relationship, index or migration;
the change scope below (2026-12-21) and the change's call allowance (2026-12-25) each add one
optional field.

Production's nullable `revisionChargeId` retains the originating revision charge
across continuation workflows: it is the funding identity of the work that follows. It
is set atomically by revision admission, replaced only by a new revision request, and
defaults to null for existing drafts. Which creative targets a change admits is bounded
separately by the optional v2 `openRevisionChargeIds` (at most 8 charge IDs, set by the
same admission; staging 2026-12-21). Before the book is assembled, a change typed at a
question keeps any earlier change not yet ended beside it, and a charge is removed when a
`request_human` turn shows, or `record_acceptance` accepts, a target in that charge's
allocated category (a change names one category). A change whose work was accepted before that rule ends
when a target outside it would next be refused, if an acceptance in its category (the
artifact it names, or for a subject the artifact whose accepted revision it names) was made after
its first allocation. Either way the rest of the book then carries on
under its package, and a book whose creator asked for no more questions is not held for
a checkpoint. A question that shows none of it (a clarification) leaves the scope open. After assembly, a change replaces the list and
it is never ended early. A missing list reads as `[revisionChargeId]`, so an older
production keeps its scope until its change is shown again. No migration or index; a
release before this field cannot read a production that carries it.

A confirmed change also brings its own text and image calls (#309, owner decision
2026-12-25): **8 text and 2 image calls for each redone item**, both numbers in
`changeAllowancePerItem` (`change-allowance.ts`). Revision admission counts the items in its
own transaction from the book's saved work, never from the Manager or the page: the story, the
style, each style sample, each character or place and each page count once, for the change's own
work and everything made from it, without locked stages; on a finished book, only the pages the
change names. Work not yet saved counts nothing. It appends
`{chargeId, items, textCalls, imageCalls}` to the optional v2 `changeAllowances`, so an entry
keeps the numbers it was given, and a repeated start adds none. Every check of
`execution.maxTextCalls` and `execution.maxImageCalls` reads them through `callLimits`, which adds
these entries to the frozen snapshot; the snapshot itself never changes. Calls are counted over
the book's whole life, so an entry stays after its change ends or is refunded, and a change that
needs more than its own calls uses what the book has left. The spending ceiling, workflow steps,
elapsed time and Manager turns are not raised. A production without the list has only its
package's limits, as before. No migration or index; a release before this field cannot read a
production that carries it.

Text and image writes resolve non-revoked allocations through
this identity while still requiring the current active Run. Continuing does not
create allocations or charges and cannot reset an image allocation's repair budget.

Production's optional `pendingLateReply` (`flowId`, `requestId`, `text`) keeps text
the owner typed after the last question expired. Continuation admission sets it in
the same transaction that commits the flow (or removes it when the continuation has
no late reply). When that flow's Run start is refused, Resume sends it to the
Manager as `late_reply_for` and `late_reply`; it applies only while `flowId` matches
the flow being resumed. The transaction that admits that flow's Run removes it: the
Run's inputs carry the reply from then on. The field is absent otherwise, with no
default, so no migration is needed. Earlier `null` values stay readable. Keep it that
way: releases before this field reject any production that contains it, even as
`null`, so after an application rollback they cannot open a book whose late reply is
still waiting for its Run. The text is user content and lives with the production,
as `brief` does.

A new version must name the book's current production as its source.
`createProduction` checks this in the transaction that creates the draft and updates
`currentProductionId`, so overlapping requests with different keys create one draft
and one charge. A refused request may leave its queued order, which is never charged.

`bookletReviewRequests` stores exact targets, group hash, presentation hash, Run,
optional reuse source and applied decision identity. The returned bounded native
form must be used unchanged. It uses the existing summary cards (up to 20 targets,
10,000 characters per card); oversized groups fail explicitly. Rich image previews
remain the T21 workspace task. Approval requires an authenticated submitted user
answer, matching presentation and still-current targets. Image approval also
requires passing quality; a human cannot override a failed required review.

`bookletQualityReviews` embeds the validated v1 review under `value`. It is immutable
per target revision. `recordBookletQuality` requires verified original bytes,
matching input/output evidence, an observed successful reviewer measurement and a
trusted server-supplied policy/publication. T19 owns visual evaluation and policy
publication; this service performs identity and disposition checks only.

`bookletGenerations` stores one image authorization per stable operation identity:
owner/production/Run/artifact, ordered exact sources, state, resulting revision and
optional `repairRoot` and `revisionAllocationId`. An image allocation binds one
output root per artifact. A new operation may retry a verified provider failure,
but an unresolved or attached output cannot start another root on that allocation.
Subsequent quality repairs must name the current revision and obey the root's
repair limit, even when a customer revision workflow is active.
Story/style/reference locks commit before authorization is
returned. Source selection checks manuscript, style, subject descriptions and page
plan references, rejecting unrelated subjects. Repairs count against their original
output and the total image-call ceiling; they never allocate customer revisions.
Provider spending, text-call/time limits and workflow step scheduling remain T20
execution admission requirements; these services make no provider calls.

`bookletAssets` stores originals and derivatives as separate records. Metadata
includes hash, byte count, MIME, dimensions, generation/source provenance, durable
storage choice, staging/ready state, revision attachments and a reference fence.
Original bytes are never normalized. Configured private storage uses the object-store adapter,
whether `ASSET_STORE=s3` or, for local work and tests, `ASSET_STORE=fs`; only an
unconfigured fallback writes 1 MiB binary parts to `bookletAssetBytes`. Retention accepts a complete bounded buffer (default 64 MiB and 16 million
pixels), verifies decoding and hash, and resumes the same immutable storage key.
A generation has one original receipt. Display derivatives retain `originalAssetId`
and never substitute for source images. Owned display derivatives remain available after revision entitlement expiry. There is no upload or URL-fetch endpoint.

Revision insertion, original attachment and generation completion commit together.
A failed attachment leaves the retained original reusable without generation.
A new continuation may reconcile unfinished generation and attach its retained
original after the originating paid workflow has verified termination. The
generation keeps its original Run identity; the revision records the active
attaching Run. Sources, operation and original receipt must still match exactly.
Unresolved operations continue to block another generation for the same artifact.
`references` and `reviewerInputs` return verified originals in the authorized source
order; reviewer inputs include the generated target and approved source content.
Aggregate image transfers are bounded by the trusted media byte limit. All reads
recheck account/ownership and deleted-book access, including after storage IO.
No TTL deletes accepted originals. A record that stays `staging` for 24 hours (the
process stopped between the object put and the `ready` update) is removed with its object
by the worker's sweep; a retry that finds its row gone starts again. A booklet original
carries optional `variants` (issue 64, G18; released to staging 2026-12-20; verified in a browser on journey 5): WebP width copies `w160`, `w480` and `w1080`
(fit inside, never enlarged), made on the first `?w=` request of the asset route, never
while an original is retained or a conversation is read. Each is an object reference with
its facts (no bytes in Mongo), under a key derived from the asset, size and digest; `null`
for a size records that it would not be smaller, so the original is served and nothing is
retried. A build or store write that failed is recorded as `{failedAt}` and tried again after five
minutes; meanwhile the original answers with `Cache-Control: private, no-store`, so a stand-in
is never cached as final. Legacy Mongo-chunk assets, no object store, a store with another id,
and a damaged copy (rebuilt; its replaced object is removed) also serve the original. A derivative is still its own
asset; a booklet asset is never deleted singly, only by the reset, which also removes the
variant objects. Only the complete diagram lists the field (and `completed?` on transfers; the core diagram does not); the JSON example is unaffected (it is optional and absent
until a picture is shown in a small size).

`bookletReuseAcceptances` records the authenticated acceptance of exact source
revisions in a new production. Shared originals acquire the new revision attachment;
financial entitlements remain separate for each paid production. The source and its
completed manifest never change. A reused image must pass review for its new context.
Reuse can span successive paid productions: the original receipt keeps its initial
production identity while each explicitly accepted copy adds an immutable revision
attachment. Asset reads validate the owned target attachment and hash, rather than
requiring the original to belong to the immediate source production. Derivatives
use their original's attachment authorization.

Migration `booklets:0002-lifecycle-media` adds indexes only. Run
`npm run test:booklet-lifecycle-media` with the cached disposable MongoDB binary;
no credentials, live services or paid calls are required.

Booklet `runId`/revision provenance refer to the specific `aiJobs._id` attempt.
Execution measurement/evidence `runId` uses `aiJobs.run.logicalId`, preserving
Unibase active-Run evidence holds across attempts. Services resolve that mapping
through the owned production/order binding; IDs are not interchangeable.

## T17 MCP storage

The [MCP catalog](../../mcp.md#unitale-booklet-catalog-t17) adds bounded private
transfer bookkeeping; production document boundaries and embedded artifacts are
unchanged. The simple diagram retains those core boundaries; the complete diagram
also shows these internal collections:

- `bookletMcpTransfers`: deterministic owner/production/key identity, immutable
  kind/bytes/hash, creation Date and a transaction fence. Evidence transfers bind
  `evidenceInputHash` before use and retain `completedEvidence {inputHash, result}`
  for response-loss retries. Any transfer may carry `completed {inputHash, result}` (first use,
  first wins; the result has no undefined keys and is at most 16 KiB, else no marker is written):
  an identical retry (same Run and request) returns the result and its parts are removed from
  storage, except inside an exchange transaction, where removal waits for the retry or expiry (G17; released 2026-12-20).
- `bookletMcpTransferParts`: deterministic transfer/index identity, SHA-256
  and `createdAt`. The row expires 30 days after it, with its transfer, by TTL index. The
  part bytes (at most 8 KiB each) are stored in Redis under a key derived
  from transfer and index, with a 2 hour expiry (an in-process map with the same
  expiry when `REDIS_URL` is unset in a local environment). A read whose bytes expired
  or are missing is refused and the Manager sends the transfer again. Completing
  diagnostic retention deletes the stored bytes with its receipt; hashes remain for
  retry checks.
  Redacted logs then live only in the existing execution-evidence store.
- `bookletMcpTransferBudgets`: one deterministic owner/production row with cumulative
  reserved `bytes`. Concurrent reservations serialize on this row and cannot
  exceed the frozen execution-derived budget.
- `bookletSettings` (checkpoint 10-chat-version): one row,
  `{_id: "default-package", catalogId, updatedAt}`, names the published consumption
  catalog that conversations quote and start. The `/admin/booklets` editor checks
  the publication, current workflow policy and package capacity before saving.
  It rejects stale edits and records changes as `booklet-default-package-updated`
  audit events. An absent or unavailable package leaves the entry unavailable.
  Orders already saved keep their accepted terms. The row has no creative, order or
  billing state. Its shape is unchanged, and it remains outside both Mermaid
  diagrams and the booklet document example.
  Issue 59 (local only) adds a second row, `{_id: "ai-modes", text, image, updatedAt}`,
  with `real` or `fake` for each mode. `src/lib/server/booklets/ai-modes.ts` applies it
  to the next specialist call. Production always uses Real and refuses to save Fake.
  A missing row means Real/Real (D4). Fake is allowed only when the original `APP_ENV`
  is exactly `local` or `staging`. A saved Fake in an unknown environment, or an invalid
  row, stops new AI calls. Any active admin can change it; stale edits fail, and each change is
  saved with a `booklet-ai-modes-updated` audit event. Like the default package row, it
  holds no creative, order or billing state, so it stays outside the diagrams and example.
  Issue 64 (checkpoint 4, local only) adds a third row,
  `{_id: "manager-model", value, updatedAt}`, with `fast` or `strong`.
  `src/lib/server/booklets/manager-model.ts` reads it in each `booklet_exchange_v2`
  call: `fast` names Manager package 0.4.0's `decide` node, `strong` its
  `decide-strong` node, and a refusal always names `decide-strong`. A missing or
  invalid row means the shipped `strong`. `fast` cannot be saved until a faster model
  passes the decision replay (#271); a row that already holds it is still used. Any active
  admin can change it to `strong`; stale edits fail, and each change is saved with a
  `booklet-manager-model-updated` audit event. It holds no creative, order or billing state
  either, so it stays outside the diagrams and example.
- `bookletWorkflowPolicies`: a unique execution profile/revision and orchestrator/
  configuration-revision binding to `reviewer {id, revision, publicationId}`.
  Trusted T19/T20 integration owns publication verification and immutable provisioning;
  no workflow tool may edit it. Checkpoint 10.1 adds two application settings read only
  by the private booklet facade (`src/lib/server/booklets/application.ts`):
  `capacity` (an `executionCapacitySchema` value whose `id/revision` must equal
  `profileId/profileRevision`; immutable per profile revision) and `retryDefaults
{paidLlm, paidImage, nonPaid}` (integers 0-10, all required). Creation resolves
  exactly one enabled, validated booklet v2 orchestrator at its current revision with
  a row for the frozen profile; absent, duplicate or mismatched rows make the package
  unavailable, and nothing is inferred. New productions snapshot `retryDefaults` into
  `retryPolicy`; existing productions keep their snapshot. Existing MCP readers ignore
  these fields, so earlier rows stay readable but cannot admit new productions.
  Checkpoint 10.6's `/admin/booklets` edits only `retryDefaults`: it shows the stored state
  (valid, missing or invalid) and a version hash of the raw stored value, and an update
  must present that version (stale edits conflict; missing or malformed values can be
  repaired). Row `_id` may be an ObjectId or a string. Each edit writes a
  `booklet-retry-defaults-updated` audit event; capacity, suite, provider and reviewer
  fields are never changed there.
  Issue #64 (checkpoint 6, D5 and D15) adds an optional `imageChecks` (1 or 2) beside
  `retryDefaults`: provisioned with the policy, editable on the same card under the same
  version rule, with a `booklet-image-checks-updated` audit event. A row without it runs
  one check; an invalid value makes the package unavailable, as for `retryDefaults`. New
  productions snapshot it as a required `imageChecks` (1 when the policy has none) that is
  not part of `creationHash`, so a repeated creation request does not conflict if the
  policy changed between the two. With two, the
  exchange's review of a new picture is one Quality Reviewer call with two image items:
  the picture (`review`) and its exact prepared request (`request`, whose input carries
  `prepared`, so its assessment carries the request's `requestHash`), and
  `constraints.checks: 2`. A request check that asks for repair discards the picture:
  the production's required `discardedImages` (0 at creation) rises by one in the same
  write as the exchange's checkpoint, only that assessment is recorded, so the discarded
  version never shows a passing review, and the replacement's Generate is a first attempt
  (dispatch does not ask it for correction metadata). After two discards the booklet uses
  one check. The discarded Generate stays an ordinary `paidImage` work row. Two checks
  pass only together: when either fails or is inconclusive, neither passing check can be
  recorded, by the exchange or through `record_assessment`. Only the exchange asks for
  the request check: a Manager review carrying `constraints.checks` is refused, and only
  a repair from a review with `checks: 2` lets the next Generate skip correction
  metadata (revision 29's image reviews carry `prepared` and `requestHash` too).
- Policy provisioning (issue #21) is that trusted writer:
  **Administration → Booklets → Provision workflow policy**
  (`src/lib/server/booklets/provisioning.ts`).
  - **Input:** an administrator supplies only the orchestrator ID, the capacity, the
    retry defaults and the reviewer `{id, revision}`. Preview reports the orchestrator
    revision and a suite fingerprint, and apply must repeat both.
  - **Readback:** it requires an enabled, environment-owned raw-v1 registration whose
    current Dify publication is the registered one. It reads `managerGraph` from that
    publication, and each child's app, publication and Workflow Tool through the
    Manager's `child-<role>` nodes. Child app names must end with the environment
    suffix, and they must satisfy any pinned built-in tool credentials. It also reads
    `providerPackages` from the installed plugins and sets `reviewer.publicationId` to
    the Quality Reviewer publication.
  - **Writes:** it validates the suite, adds `definition.domainAdapter`
    `booklet`/`2` if absent (a new orchestrator revision with an `orchestratorVersions`
    snapshot), and inserts the row once. It also writes a
    `booklet-workflow-policy-provisioned` audit event.
  - **Refusals:** preview and apply refuse the same cases:
    - a repeat for the same orchestrator revision
    - a different capacity for an existing profile revision
    - another enabled booklet Manager that already serves the profile at its current
      revision. Booklet configuration needs exactly one, so disable the old Manager
      first. Re-registering the Manager drops the adapter, so
      its package becomes unavailable until it is provisioned again.
  - The row shape is unchanged, so the JSON example and both diagrams are unaffected.

These records are not customer orders, creative revisions or provider measurements.
Interrupted transfers survive continuation for 30 days from creation (a transfer's bytes
are gone after 2 hours, and a Run step lasts hours, so a retry after 30 days cannot
need the row); then the transfer and its parts expire, and a completed evidence receipt
with them. The budget row stays: its `bytes` is the production's cumulative bound.
Abandoned reservations remain retained.
Migration `booklets:0003-mcp` provisions indexes only. Dates in the JSON example are
ISO representations of database Dates; binary bytes are illustrative Extended JSON.

Original MCP chunk reads use a bounded in-memory cache of fully verified bytes,
with authorization checked on every request (including cache hits). See the
[MCP guide](../../mcp.md#unitale-booklet-catalog-t17) for limits and expiry. This
optimization adds no persistent fields or relations; the JSON example and both
schema diagrams are unaffected.
