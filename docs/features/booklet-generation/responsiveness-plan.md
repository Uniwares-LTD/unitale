# Booklet responsiveness implementation plan

## Contract and decisions

- **Requirements:** [Booklet responsiveness](response-times.md), accepted by the product
  owner on 2026-12-11: targets rows 1-9, decisions D1-D20, requirements R1-R10 and the
  strengthenings, including S1-S13. Issue #64.
- **Repository base:** branch `plan/64-requirements-review` at `e2a4358` (PR #125, open).
- **Handbook baseline:** `D:\misc\code\uniwares\handbook` at
  `a0f19d37dbb913ca6e5b55197340852b57016acc`.
- **Scope:** the booklet Manager package, the app's booklet MCP tools, the AI worker's
  run following and settlement, the book page and library reads, policy and
  administration settings, and measurement.
- **Exclusions:**
  - moving the Manager loop into the app (D1);
  - HTTP request nodes (D17);
  - a control to stop a running step;
  - production deployment, which follows the existing release process.

### How the targets are met

The [measured baseline](response-times.md#measured-baseline-2026-12-11) had four costs.

| Cost today                                                                                                                     | Fix                                                                                                                                                                         | Checkpoint |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Fixed waits: 2 s worker sleep, 5 s revisit, 2 s page poll, a question gated on the Dify pause and form, 157 s to show a finish | Worker that wakes on new work and follows several runs at once; a question shown from the exchange; finish shown before settlement; page updates pushed through a long poll | 2          |
| 5 app calls a turn, each 0.6-2.9 s of app time                                                                                 | One exchange call a turn, one transaction                                                                                                                                   | 3          |
| 16-24 Dify nodes a turn, 17 of 20 turns without a creative choice                                                              | New Manager loop of about 5 nodes a turn; reviews chained by the app                                                                                                        | 4          |
| About 3 s waiting for each child result                                                                                        | Child results observed from the stream at once; readback starts at once if missing                                                                                          | 2, 3       |

### Design commitments

These are settled here; the implementing agent does not reopen them.

1. **The exchange tool.** A new private MCP tool, `booklet_exchange_v2`, beside the
   existing tools, added through the steps in
   [MCP guidance](../../mcp.md#add-and-update-tools): the permission allowlist, the
   catalog version and the Dify catalog refresh.
   - **Request:**
     - `decision`: the Manager's ordered actions, or absent;
     - `childResult`: the locator of the child that just ran (`callId`, Dify node
       execution ID);
     - `humanResponse`: present after a question resumes;
     - the expected production version and fence from the previous reply, both absent on
       a Run's first exchange.
   - **Processing:**
     - the app validates the decision, taking over the checks the Manager's `guard` code
       node makes today, with the same refusals and messages;
     - it runs the actions in order inside one booklet transaction and stops at the first
       refusal (D13, S4);
     - reads run in parallel before the transaction opens;
     - runtime logs and timings are written after the reply.
   - **Reply:**
     - every action's outcome and the first refusal with its reason;
     - the next context for a decision;
     - the reference images for the next child, as MCP image blocks, in the order the
       child expects;
     - one `next` directive: `decide`, `decide-strong`, `child:<service>`, `ask`,
       `wait`, `pause` or `finish`, with the child request or form where one applies.
   - **Repeat safety (S5)** reuses the receipt pattern of `mutate`
     (`repository-v2.ts:520-525`):
     - the key is the Run and the expected fence;
     - the receipt stores the request hash;
     - a resend with the same hash returns the stored reply and runs nothing again, and a
       different hash under the same key is refused;
     - a paid dispatch is authorized once per `callId`.
   - **Trade-off recorded for D1:** the decision checks now change with an app release,
     not a package change. The prompt, its action list and the app's accepted actions are
     kept identical by a test in the app.
2. **Reviews follow without a decision (S3, D14).** A service action carries
   `final: true` or `false`, and the Manager prompt states which versions are final.
   - When a final result returns, the exchange saves it, registers its review and
     replies `child:quality-reviewer`.
   - The review's exchange records the assessment and, on a pass, the acceptance, then
     replies `decide`.
   - A failed or inconclusive review replies `decide` with the review in the context; a
     repeat review carries the attempt marker, added by the app.
   - A picture is one decision: the image action chains Prepare, Generate under its own
     `callId`, and the checks, each started by the exchange that receives the previous
     result.
3. **One transaction per exchange.** It keeps what `readWallet` guarantees
   (`src/lib/server/store/credits.ts:275-292`):
   - the access document and the wallet are written once per exchange, so a suspension
     racing the exchange still conflicts and retries;
   - `getWork`, `getRevision`, `getCorrection` and `getProduction` take the exchange's
     session instead of opening their own transactions;
   - the fence advances once per exchange, and every reply carries the new fence,
     including `wait`, `pause` and refusals, so a later exchange never reuses a
     receipt key.
4. **Trusted child results (R10).** A result is still trusted only through its observed
   native execution (`hasTrustedResult`, `call-origins.ts:192-207`).
   - The worker records `child-*` node observations as soon as their event arrives (see
     checkpoint 2).
   - The exchange looks for that observation. If it is missing after 300 ms, it starts the
     provider readback at once, keyed by the node execution ID, not after 1 s and 3.5 s.
   - The readback uses a single node-execution read if the checkpoint 1 probe shows Dify
     offers one, otherwise today's run node list. The go/no-go reports the fallback's
     time against the 1 s worst.
   - Budget: 0.3 s typical, 1 s worst.
5. **Policy and per-booklet settings.** Policy rows are edited in place (`admin.ts:230-233`),
   so they are not cached.
   - Each exchange reads its policy row once, instead of once per call.
   - `imageChecks` is snapshotted into the production when it is created, like
     `retryDefaults` (`application.ts:896`).
   - The count of discarded pictures lives on the production and changes inside the
     exchange transaction.
   - Run, cancellation, entitlement and workflow state are read in every writing
     exchange (S6).
   - Usage, costs and bounds are computed only when a turn can dispatch paid work, with
     the three aggregates run in parallel.
6. **The Manager's model setting (D16).** A new `bookletSettings` row
   (`_id: "manager-model"`, `fast` or `strong`), with an audit event like the AI modes.
   - The fast node keeps the ID `decide`; the strong node is `decide-strong`. The
     observer (`observations-v2.ts:93`) and readback (`reconcile-v2.ts:51`) accept both,
     so Manager-turn counting and cost stay intact, and revision 29 still works.
   - The setting reaches Dify in the exchange reply as `next: decide` or
     `decide-strong`. A refused decision gets `decide-strong` once.
7. **Image checks (D5, D15).** A policy field `imageChecks` (1 or 2) beside
   `retryDefaults`, provisioned with the policy and editable in administration like
   `retryDefaults`; it is not part of the immutable capacity.
   - With 2, the Quality Reviewer child runs the image check and the request check as two
     parallel branches inside its workflow and returns one result.
   - The image call no longer waits for a request review.
8. **Page updates without a fixed poll.**
   - Each write that changes what a book page shows (an exchange, a worker event for a
     booklet job, a decision, settlement) upserts a small `bookletSignals` document,
     `{_id: productionId, stamp, updatedAt}`, after its commit. A failed upsert is logged
     and ignored.
   - The web process watches `bookletSignals` with one shared change stream, in a
     `server-only` module under `src/lib/server/booklets`, and fans changes out in
     process.
   - The page long-polls `GET /api/booklets/{id}?section=changes&after=<stamp>`. The
     route checks the session and ownership before waiting and again on waking; the stamp
     is opaque. The request returns as soon as the stamp changes, and the page then
     fetches the conversation. After 25 s with no change it returns empty and the page
     polls again.
   - If the change stream is unavailable, the request checks the stamp once a second,
     logs it, and the page keeps working.
   - One request per change stays well inside Nginx's 10 a second per IP, and its 180 s
     read timeout.
9. **A Run's first turn.** A Run starts with empty inputs, so the first exchange carries no
   decision and returns the context and `next: decide`.
   - That adds one exchange, about 0.9 s, to rounds that start a Run: a new book's first
     message, Continue, and Retry, approval or a change request when no Run is active.
     Answering inside an active Run resumes it and adds nothing. Their derived typical time is about 4.1 s, against row 2's
     3.5 s; the worst stays inside 5 s.
   - Checkpoint 1 probes whether registration and Dify accept an optional Start input
     that the worker fills with the opening context at Run start. If both pass,
     checkpoint 4 uses it and removes the extra exchange. If not, those rounds keep it:
     the owner accepted about 4.1 s typical for rounds that start a Run on 2026-12-11.
10. **Rollback.** The old tools and Manager revision 29 keep working until the owner
    retires them. Rollback is re-registering revision 29 and provisioning the policy
    again; revision 29 still checks image requests itself, so it stays stricter than the
    new rules.

### The Manager loop

One loop iteration has a single app exchange. Its node path (`turn` is Dify's loop start):

`turn` → `exchange` → `route` (if-else on `next`) → one branch → `store` (assigner
carrying the decision or child result to the next iteration)

| Branch          | Nodes after `route`                                                              |
| --------------- | -------------------------------------------------------------------------------- |
| Decide          | `decide` or `decide-strong`                                                      |
| Child           | `child-<service>`                                                                |
| Ask             | `human`, then `model` (if-else on the setting), then `decide` or `decide-strong` |
| Wait            | `retry-wait`                                                                     |
| Pause or finish | ends the loop                                                                    |

Derived node executions, with `route` reading the exchange's JSON directly:

| Interaction                                              | Decisions | Exchanges | Nodes |
| -------------------------------------------------------- | --------- | --------- | ----- |
| Conversation round, from the answer to the next question | 1         | 1         | 8     |
| Text step whose review passes                            | 1         | 3         | 14    |
| Image step with one check that passes, Prepare included  | 1         | 4         | 18    |

If Dify cannot route on the tool's JSON without a code node (checkpoint 1 probe), a
`next` code node is added after `exchange` and each count rises by one per exchange, about
0.12 s each. The go/no-go then reports whether rows 2-4 still hold.

### Corrections to the baseline

The code survey for this plan corrected three baseline statements in
[response-times.md](response-times.md), in the same change:

- a question's form is fetched by the book page, not the worker;
- "the limit is set to 20" is Dify's `loop_count`; the app's Manager turn limit defaults
  to 200;
- the tests allow at most 24 node executions a turn; the measured dispatch turn ran 23.

## Execution prerequisites

- **Environment:** Windows test commands as in the
  [adapter](../../../.agents/repository-adapter.md): Git Bash, every `MCP_*` variable
  unset, `BOOKLET_PYTHON` set. Local Mongo is a replica set, so change streams work
  locally and in tests.
- **Checks for every checkpoint:**
  - `npx.cmd tsc --noEmit`;
  - `node --conditions=react-server --import tsx --test tests/booklet-compat/*.test.ts tests/accounts/booklet-mcp.test.ts`;
  - the checkpoint's own tests;
  - `npm run check:docs`.
- **Before changing the Manager, a specialist, prompts or MCP tools,** read the package
  [authoring rules](workflow-package/README.md#authoring-rules-from-staging-acceptance),
  [MCP guidance](../../mcp.md) and [service contracts](../../services.md).
- **Model docs:** new collections or fields update the [model guide](model.md), its JSON
  example and both diagrams, then run `npm run docs:booklet-model` and
  `npm run check:docs`.

### Human gates

| Gate                                                     | Checkpoint       | Action needed                                |
| -------------------------------------------------------- | ---------------- | -------------------------------------------- |
| Commits and PRs per checkpoint                           | All              | Approval per the adapter                     |
| Releases to staging                                      | 1, 2, 5, 6, 7, 8 | Approval of each merge and release           |
| Dify probe runs on staging                               | 1                | Approval; no model calls                     |
| Paid replays to choose the fast model                    | 4                | Approval with a spending cap                 |
| Draft sync, Manager registration and policy provisioning | 5, 6             | Owner performs registration and provisioning |
| Real-provider journeys                                   | 5, 8             | Approval with a spending cap                 |
| Go/no-go after the first measured journeys               | 5                | Owner decides before 6-8 start               |
| Blocking image criteria                                  | 6                | Owner confirms the list                      |
| New creator-visible text                                 | 7                | Owner approves the wording                   |
| Running the probe after each release (CI change)         | 8                | Approval of the workflow change              |

## Checkpoints

### 1. Measurement and Dify probes

- **Requirements:** R9, S10, S11 (report), D11, D12, D19 (retention).
- **Build:**
  - add `runId`, `productionId` and turn to booklet `mcp-tool` runtime records;
  - the page reports in the background, with `navigator.sendBeacon`, the action time and
    the time the result became visible, keyed by a round ID the page creates;
  - a `responsivenessRounds` collection, one summary per round: row, segments, decision
    and node counts. It has a 30-day TTL and holds no content;
  - the worker builds each summary from the round's run events after the round, off the
    reply path;
  - the diagnostics capability `responsiveness.report {from,to}` gives medians, 95th
    percentiles and rounds over target by row;
  - the worker's maintenance writes a `responsiveness-daily` runtime record once a day.
- **Investigate:** the 84 s between Dify's finish and the trace pass in run `09d3d823`,
  from its runtime records and the worker code, and record the cause in
  [response-times.md](response-times.md).
- **Probes,** extending `scripts/dify-transport-probe.mjs`, with no model calls:
  - Human Input pause and resume time;
  - whether paused time counts toward the 1,200 s limit: pause 25 minutes, then resume;
  - workflow-tool child start-up time, with a trivial child;
  - an if-else routing on an MCP tool node's JSON output, without a code node;
  - an MCP tool node returning JSON and image blocks, feeding a child's file input;
  - an optional Start input of 128 KiB, and whether `inspectDifyWorkflow` registration
    accepts it;
  - a single node-execution read by execution ID;
  - whether a workflow-tool node has a time limit setting.
- **Boundaries:**
  - no change to what the creator sees;
  - a failure to record is logged and ignored;
  - records are never written as run stage events or usage records.
- **Acceptance:**
  - tests: a summary built from a recorded fixture run;
  - correct percentiles for a fixture set;
  - recording failures do not fail the request;
  - the probe prints every new figure.
- **Continuation:** automatic to checkpoint 2. The staging probe runs at the next approved
  release, and its results settle commitments 4 and 9 and the `next` node. If paused time
  counts toward the 1,200 s limit, the owner hears before checkpoint 4, because a
  question's waiting time would end runs.

### 2. Worker, finish and page delivery

Helps the registered Manager without re-registration.

- **Requirements:** S1, S2, rows 1, 6, 7 and 9, D19 (restart), D20.
- **Worker:**
  - follows up to 3 jobs at once (new setting `runs.workerConcurrency`, default 3);
    the Mongo pool rises to match;
  - a change stream on `aiJobs` wakes the loop for new jobs, with the 2 s poll kept for
    jobs that become due by time;
  - a stream that ends while the run is still running reconnects at once, not after
    `pollSeconds`;
  - `child-*` node observations and `human_input_required` decisions are written as soon
    as their event arrives; stage events are written in batches per job;
  - on `human_input_required`, the worker fetches and stores the form at once;
  - after `workflow_finished` on a reconnected stream, reading stops after 2 s without a
    new event, so resumed nodes that arrive just after the snapshot are still kept
    (`tests/accounts/dify.test.ts:127`);
  - the terminal trace pass skips a node execution only when its outcome is already
    recorded;
  - on SIGTERM the worker aborts its streams and releases its leases (`leaseUntil` now),
    so the next worker reclaims at once; recovery never re-posts.
- **Question shown from the exchange (S2):**
  - a question is open as soon as its `request_human` record exists, with its reply box
    enabled;
  - the form carries the question's `requestId`, and the decision row is matched to its
    `request_human` record by it, not by form content;
  - on Send, the reply is stored on the `request_human` record with an idempotency key.
    If the decision row is there, the server submits at once as today. If not, the
    worker submits the stored reply as soon as it writes the decision row, and the page
    shows the reply as sent;
  - the reveal no longer disables the answer controls;
  - the creator's own message appears in the transcript at once (row 1).
- **Finish before settlement (row 6, S1):**
  - the page shows a finish, pause or failure from the production state and the job's
    terminal execution;
  - until settlement, the charge line says it is being confirmed;
  - if settlement then fails or defers, the page replaces the result with the failure
    message for that reason (S8);
  - settlement (`worker.ts:135-171`) keeps its order and accounting.
- **Page:** the long poll of commitment 8.
- **Book and library reads (row 7):**
  - `conversation()` no longer fetches Dify forms, because the worker stores them, so
    opening a book is database reads only;
  - `/books` reads a light summary per book in one query, instead of `conversation()`
    per book.
- **Boundaries:**
  - no change to settlement, accounting or Run records;
  - concurrency per account stays at `concurrentPerAccount`;
  - no server-sent events and no CSP change.
- **Acceptance:**
  - tests for concurrent jobs, wake-up, immediate child observations, form storage,
    re-observation that keeps unrecorded outcomes, lease release on SIGTERM, the post-finish
    idle stop with `dify.test.ts:127` still passing, the long poll and its fallback, the
    held Send, and a finish shown before settlement with a later settlement failure;
  - on staging with the current Manager, measured by checkpoint 1:
    - a new or resumed Run starts within 0.5 s;
    - a finish is visible within 2 s;
    - page delivery takes under 1 s;
    - opening a book takes under 1 s;
    - three booklets run at once without one queuing behind another.
- **Continuation:** automatic to checkpoint 3; staging measurement at the next approved
  release.

### 3. The exchange tool

- **Requirements:** R4, R5, R6 (as narrowed by D13), R10, D13, S4, S5, S6, the app exchange
  budget (0.3 s typical, 0.8 s worst) and the result wait.
- **Build:**
  - `booklet_exchange_v2` as in commitment 1, with the actions `save_revision`,
    `index`, `request_human`, `record_acceptance`, `complete`, `service` (register and
    dispatch together), `retain_original` and `reconcile_work`;
  - the guard's checks in the app: loop guard, usage gate, registration and dispatch
    rules, question shape, acceptance and completion coverage;
  - the review chain (commitment 2);
  - the dispatch rules for D5 live here from the start: Generate no longer needs a
    passing request review;
  - size limits: requests stay within `requestBytes`. The reply, with its images, stays
    within `toolResultBytes`; this checkpoint reads the staging MCP limits, measures
    context and image sizes from the baseline run, and records the settings the exchange
    needs in [docs/mcp.md](../../mcp.md). The global `timeoutMs` of 10 s already covers
    the 1 s worst result wait plus the actions.
- **Boundaries:**
  - existing tools stay unchanged;
  - producer and evidence binding, assessment binding, revalidation and manifest checks
    stay as they are;
  - acceptance still does not require a pass (D14).
- **Acceptance:**
  - exchange tests in `tests/accounts/booklet-mcp.test.ts`:
    - each action;
    - refusal ordering;
    - a resend replayed, and a changed body under the same key refused;
    - one paid authorization per call;
    - the review chain for final and non-final results, and for failed and inconclusive
      reviews;
    - a child result read without a whole-run trace;
    - a suspension racing an exchange;
    - the size limits;
  - a timing test on the local replica set: a three-action exchange under 0.3 s of app
    time, median of 20.
- **Continuation:** automatic to checkpoint 4.

### 4. Manager package 0.4.0

- **Requirements:** R3, R4, R7, S3, S12, D8, D16.
- **Build:**
  - the loop in [The Manager loop](#the-manager-loop), with the first turn and the
    optional Start input as settled by the probe (commitment 9);
  - the prompt: several actions per decision, the `final` marker, no separate save,
    review, assessment and acceptance turns. The prompt cap in `native-package.test.ts`
    is set from the new prompt;
  - the `manager-model` setting and its card in Administration → Booklets
    (commitment 6);
  - `loop_count` set so that the longest iteration times `loop_count` stays under
    Dify's 500 executions, checked by the tests.
- **Limits for the new shape (S12),** recorded in the package
  [README](workflow-package/README.md) and the staging Commerce package:
  - `maxManagerTurns` counts decisions; it stays at its current value;
  - `maxTextCalls` and `spendingCeiling` are unchanged;
  - `maxImageCalls` becomes the purchased pictures plus the correction allowance plus 2
    for discards (D15);
  - `retryDefaults` are unchanged.
- **The fast model** is chosen from the models the staging Dify provider offers. A replay
  corpus of recorded decision contexts runs on each candidate and on `gpt-6-luna`. The
  candidate must:
  - match the strong node's actions on at least 95% of contexts, with no unsafe action;
  - have a median decision time under 1 s.

  The replays are paid and need the approval gate.

- **Tests to rewrite:**
  - in `tests/booklet-compat/native-package.test.ts`: the per-turn count, `loop_count`
    and the step arithmetic, node names and wiring (`carried`, `before`, `after`,
    `after-context`, `consume`, `action-result`), the `text_<tool>` inputs,
    `wait-or-repeat`, the ACTIONS enum and prompt phrases, the request constants;
  - in `tests/accounts/booklet-mcp.test.ts` (lines 40 and 43) and
    `booklet-repositories.test.ts` (line 864): the `decide` node lookups, extended to
    `decide-strong`;
  - the manifest hash and size, refreshed by hand.
- **Registration:** unchanged. `context` is bound only to `runContext`; there is no secret
  variable.
- **Acceptance:**
  - package tests;
  - the AI-modes code-node tests;
  - Manager-turn counting with both decide nodes;
  - a local Fake journey with `DIFY_MODE=fake` that finishes a booklet with the expected
    decision, exchange and node counts per round.
- **Continuation:** automatic to checkpoint 5 after the paid replay gate.

### 5. Staging go/no-go

- **Requirements:** R1, R2, S12 (measured), D18 (first part).
- **Steps:**
  1. Release checkpoints 1-4.
  2. Sync the Manager draft (`node output/manager-import/sync-draft.mjs --apply`) and
     refresh the Dify MCP catalog.
  3. The owner registers the Manager and provisions the policy.
  4. Run 5 journeys with Fake specialists for step counts, then 1 real-provider journey.
     Fake specialists finish inside the app, so they measure decisions, exchanges and
     node counts only; text and image overhead comes from the real journey.
- **Report to the owner:**
  - each row against its target, with rounds that start a Run shown separately;
  - decisions, exchanges and nodes per round;
  - Manager cost per booklet against the baseline.
- **Continuation:** human gate. The owner decides whether checkpoints 6-8 proceed or the
  plan changes first. Overhead within 0.3 s of a typical target counts as at risk.

### 6. Image checks

- **Requirements:** D5, D15, R7, S7 (image part).
- **Build:**
  - the `imageChecks` policy field: the provisioning schema, `configuration()`, the
    production snapshot, the administration edit, the staging provisioning JSON in
    [staging-first-deployment.md](../../staging-first-deployment.md) and the model docs;
  - the Quality Reviewer child's two parallel branches;
  - permissive image criteria in its prompt. This checkpoint drafts the list of blocking
    problems (for example a missing or extra character, unreadable anatomy, stray text
    or watermarks, unsafe content, the wrong canvas). Everything else is recorded as a
    limitation. The owner confirms the list;
  - the discard rules: the platform pays; a cap of 2 per booklet, counted on the
    production, after which one check is used; the replacement counted as a first
    attempt.
- **Boundaries:**
  - stage locks still apply when an image call is sent;
  - the correction rules change only for a replacement after a discard;
  - the context's preflight fact is removed.
- **Acceptance:**
  - specialist contract tests;
  - MCP tests for one and two checks, a discard, the cap and the fallback;
  - one real image step on staging, within row 4.
- **Continuation:** automatic to checkpoint 7 after the criteria gate.

### 7. Page experience and long waits

- **Requirements:** S7, S8, S9, D19 (long waits), rows 5 and 8.
- **Build:**
  - progress lines per artifact ("Writing the manuscript…", "Picture 2 of 4");
  - reviews shown inside their artifact's stage, with a stage indicator that never moves
    back;
  - "taking longer than usual" after 20 s without a visible change;
  - pause and failure messages with four parts: what stopped, that work is saved,
    whether anything was charged, one next action. They come from the run's finish code
    and the exchange's refusal reason;
  - time limits: the worker, which follows each run's stream, measures each child node
    from Dify's own node start time. After 3 minutes (text) or 5 minutes (picture) it
    stops the Run through Dify's stop API. A Dify node time limit replaces this if the
    checkpoint 1 probe finds one. After a stop:
    - the Run settles as cancelled today; it is shown as a pause with the reason "took
      too long";
    - the child's work row is read back once. If Dify confirms it stopped without a
      result, it becomes failed and retryable; otherwise it stays unknown and the
      existing readback settles it, and it is never replayed (R10);
    - the platform pays for the stopped step; the creator is not charged for it;
    - Continue starts a new Run, and the Manager retries the step under its retry rules;
    - whether stopping the parent also stops a running child is checked on staging in
      this checkpoint;
  - pictures (row 8): each turn's pictures get a placeholder sized from the canvas when
    the turn appears; the image loads from the media route with cache headers.
- **Boundaries:**
  - page-scoped dictionaries and the RTL rules;
  - the design system and the `build-ui` skill;
  - new text needs the owner's approval.
- **Acceptance:**
  - UI tests;
  - browser checks per the adapter's UI rules;
  - every pause reason has a message;
  - a stopped long step pauses with its reason, its work row ends failed and retryable
    or unknown, never replayed, and Continue retries it.
- **Continuation:** human gate for the wording.

### 8. Acceptance and documentation

- **Requirements:** R1, D18, D20, S11, S12.
- **Steps:**
  - 5 Fake journeys for the release candidate;
  - 3 real-provider journeys, including one with 3 booklets active at once;
  - the checkpoint 1 report against every row;
  - the probe run after each staging release, through the deployment check workflow
    (gated CI change);
  - update [response-times.md](response-times.md) ("Built so far" and the baseline);
  - reconcile the wording of the [PRD](prd.md#r10--quality),
    [workflow design](workflow-design.md) and
    [first-package specification](workflow-package-spec.md) with D3-D5 and D13-D17.
- **Continuation:** final integrated review of the whole diff against `main`, then the
  owner's acceptance.

### Review scope for every checkpoint

Two clean read-only reviews of the same state. Checkpoint 8 reviews the complete
integrated diff.

## Verified progress and resume

- 2026-12-11: plan drafted on branch `plan/64-responsiveness-plan`, stacked on PR #125.
  One read-only review found six blocking and nine medium issues; this version addresses
  them and awaits a second review. Not yet approved; no implementation has started.
