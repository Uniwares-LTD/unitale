# Booklet responsiveness implementation plan

## Contract and decisions

- **Requirements:** [Booklet responsiveness](response-times.md), accepted by the product
  owner on 2026-12-11: targets rows 1-9, decisions D1-D20, requirements R1-R10 and the
  strengthenings, including S1-S13. Issue #64.
- **Repository base:** this plan travels with the requirements in PR #125, branch
  `plan/64-requirements-review`. The first implementation branch is stacked on that
  branch, so work does not wait for the PR to merge; the owner merges PR #125 first, then
  the checkpoint PRs in order.
- **Terms used here:**
  - **exchange:** the one app call the Manager makes per loop turn;
  - **fence:** a counter on a booklet that advances with every write, so a stale or
    repeated request is recognised;
  - **receipt:** the stored reply to a request, returned if the same request arrives
    again;
  - **readback:** asking Dify afterwards what a run's steps returned;
  - **structured content:** an MCP tool reply as named fields under a declared schema;
  - **long poll:** a page request that the server holds open until something changes;
  - **change stream:** MongoDB's feed of changes to a collection.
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
| Fixed waits: 2 s worker sleep, 5 s revisit, 2 s page poll, a question gated on the Dify pause and form, 157 s to show a finish | Worker that wakes on new work and follows several runs at once; a question shown from the exchange; finish shown before settlement; page updates pushed through a long poll | 2a, 2b     |
| 5 app calls a turn, each 0.6-2.9 s of app time                                                                                 | One exchange call a turn, one transaction                                                                                                                                   | 3          |
| 16-24 Dify nodes a turn, 17 of 20 turns without a creative choice                                                              | New Manager loop of about 5 nodes a turn; reviews chained by the app                                                                                                        | 4          |
| About 3 s waiting for each child result                                                                                        | Child results observed from the stream at once; readback starts at once if missing                                                                                          | 2a, 3      |

### Dify behaviour settled from source

Read on 2026-12-12 from `langgenius/dify` tag `1.17.1` (the staging version) and
`langgenius/graphon` tag `v0.7.0`, which that Dify release pins. Nothing here was run
live; the checkpoint 0 probe confirms the items that say so.

| Question                                               | Answer from source                                                                                                                                                                                                                                                    | Evidence                                                                                                                                                             | Effect on the plan                                                                                                                                                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Does paused time count toward the run time limit?      | No. Dify has two limits: a step and time limit checked between nodes, and a wall-clock timer that stops the run when it fires. Both restart on every resume, and the timer is cancelled during a pause                                                                | graphon `graph_engine/layers/execution_limits.py:66-72,85-121`, `graph_engine/graph_engine.py:242-261,312-317`; dify `core/app/apps/execution_coordinator.py:83-148` | A question may wait as long as its form allows. No probe                                                                                                                             |
| Can an if-else read a tool node's `json` output?       | No. `json` is a list, selectors follow object keys only, and a selector that finds nothing fails the node                                                                                                                                                             | graphon `runtime/variable_pool.py:192-302`, `utils/condition/processor.py:90-93`                                                                                     | `route` never reads `json`                                                                                                                                                           |
| Can an if-else read a tool result another way?         | Yes. An MCP tool that declares an output schema and returns structured content exposes each top-level key as its own variable. The app's MCP handler already does both, and the transport probe's code node already reads one this way                                | dify `core/tools/mcp_tool/tool.py:108-112`; `src/lib/server/mcp/handler.ts:116,213`; `scripts/dify-transport-probe.mjs:131`                                          | `route` reads `[exchange, next]` directly, with no `next` code node. Reply keys avoid `text`, `files` and `json`, which are the node's own outputs. Probe confirms it for an if-else |
| Does Dify report an MCP tool error to the workflow?    | No. The error flag is read nowhere; an error is handled like a success with text                                                                                                                                                                                      | dify `core/mcp/types.py:885` (only occurrence)                                                                                                                       | The exchange always answers with structured content and a `next`, also for refusals and its own failures                                                                             |
| Does a tool node have a time limit?                    | No per-node limit and none for a workflow-tool call. A child is bounded only by its own run limits                                                                                                                                                                    | graphon `entities/base_node_data.py:17-22,133-151`; dify `core/tools/workflow_as_tool/tool.py:119-131`                                                               | The worker stops long steps (checkpoint 7). No probe                                                                                                                                 |
| Is there a read of one node execution by its ID?       | No. Only the full list for a run                                                                                                                                                                                                                                      | dify `controllers/console/app/workflow_run.py:286-311`                                                                                                               | The readback keeps the run's node list. It is the fallback only, because the worker records child results at once (checkpoint 2a)                                                    |
| Do image blocks from an MCP tool reach a child?        | Yes by reading each step: image blocks become the tool node's `files`, and a child's file or file-list Start variable accepts them. No size check was found in Dify                                                                                                   | dify `core/tools/mcp_tool/tool.py:88-91`, `core/tools/workflow_as_tool/provider.py:34-41`; graphon `nodes/tool/tool_node.py:238-248,338-351`                         | Kept. First run end to end in the real-provider journey of checkpoint 5, with a fallback decided below                                                                               |
| Can a Start input carry the opening context?           | In Dify, yes: only the variable's own `max_length` is enforced. In the app, not today: registration treats a Start input as a creator input, capped at 4,000 characters (`src/lib/contracts/runs.ts:378-379`), and the loop has no path that skips its first exchange | dify `core/app/apps/base_app_generator.py:230-301`; `src/lib/server/runs/dify-capabilities.ts:100-118`                                                               | Not built in this plan (commitment 9). Recorded as a later way to save about 0.6 s on rounds that start a Run                                                                        |
| Does stopping a run stop a child that is running?      | No. The child is a separate run with its own task; nothing forwards the stop. It ends by itself or at its own limit. Dify marks the parent's node as failed at once, while the child still runs                                                                       | dify `core/tools/workflow_as_tool/tool.py:119-131`, `core/app/apps/workflow/app_generator.py:203-215`, `core/app/workflow/layers/persistence.py:204-213,466-474`     | A stopped step is held, not retried, until its child can no longer be running (checkpoint 7). Probe confirms what the parent's record shows                                          |
| Is there a fixed wait in a question's pause or resume? | No. The stream ends at the pause; submitting the form starts the resume at once on the same run. The worker follows it through the run's events stream                                                                                                                | dify `core/app/apps/streaming_utils.py:35-63`, `services/human_input_service.py:265-288`                                                                             | Row 2 has no hidden wait. Probe measures the actual time                                                                                                                             |

The source default for both time limits is 3,600 s. The
[staging deployment](../../staging-first-deployment.md) guide says staging keeps a
default of 1,200 s. Dify's API does not report the values, so the owner or operator
supplies the two staging really uses (see
[Owner inputs](#owner-inputs-drafted-for-one-approval)), and the document that is wrong
is corrected. The plan needs the value in one place only: how long a stopped step is
held (checkpoint 7).

Parallel branches are used only inside the Quality Reviewer child (commitment 7), never
inside the Manager's loop, so that open question from the requirements does not arise.

### What each budget figure rests on

| Figure                                         | Value         | Status           | Source, or what settles it                                                     |
| ---------------------------------------------- | ------------- | ---------------- | ------------------------------------------------------------------------------ |
| MCP tool node transport, per exchange          | 0.6 s         | Measured         | Transport probe, 30 runs, median 598 ms                                        |
| Code node                                      | 0.12 s        | Measured         | Transport probe                                                                |
| Decision on today's model                      | 1.9 s         | Measured         | Baseline, 16 decisions                                                         |
| Database round trip                            | 14 ms         | Measured         | Baseline                                                                       |
| Decision on the fast model                     | 1 s           | Assumed          | Checkpoint 4 replays                                                           |
| App time per exchange                          | 0.3 s         | Assumed, bounded | Checkpoint 3 test: at most 20 database round trips for a three-action exchange |
| Other Dify nodes: round, text step, image step | 0.5, 0.8, 1 s | Assumed          | Checkpoint 0 skeleton loop                                                     |
| Child workflow start-up                        | Not included  | Unknown          | Checkpoint 0 skeleton loop                                                     |
| Question pause and resume                      | No fixed wait | Source           | Checkpoint 0 measures the time                                                 |
| Run start or resume                            | 0.3 s         | Assumed          | Checkpoint 2a staging part                                                     |
| Delivery to the page                           | 0.5 s         | Assumed          | Checkpoint 2b staging part                                                     |
| Wait for a child result                        | 0.3 s         | Assumed          | Checkpoint 5                                                                   |

### If a figure misses

Decided now, so no checkpoint waits for a ruling. The implementing agent applies the
first lever that fits and reports it. A response that leaves a typical target missed is
allowed only up to the go/no-go, where the owner sees it.

| Finding                                                                        | Decided response                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The skeleton loop or child start-up puts a derived row over its typical time   | In order: remove nodes from the branch that misses; merge the review's two exchanges into one where the reviewer's result needs no decision. If a row still exceeds its worst time, halt and ask the owner about D17's recorded alternative                                                                                                                                                                                                       |
| Image blocks do not reach a child's file input                                 | The exchange sends the reference locators instead, and the child loads its references the way revision 29 does                                                                                                                                                                                                                                                                                                                                    |
| No fast model passes checkpoint 4's bar                                        | Both decide nodes use today's model, and the setting ships as `strong`. Rows 2-4 are then expected over their typical times and inside their worst ones: about 4.1 s, 6.2 s and 7.3 s. Rounds that start a Run come to about 5 s typical, which misses row 2's 5 s worst time for those rounds. Work continues up to the go/no-go, where the owner chooses: accept it, add the Start input of commitment 9 as new work, or take D17's alternative |
| An exchange needs more than 20 round trips                                     | Move reads out of the transaction into the parallel pre-read, then drop reads the action list does not need. Halt only if a three-action exchange still exceeds 0.8 s on the local replica set                                                                                                                                                                                                                                                    |
| A stopped step's child keeps running                                           | Expected. The step is held until the child's own time limit has passed, then becomes retryable (checkpoint 7). It is never sent twice                                                                                                                                                                                                                                                                                                             |
| The probe's if-else cannot route on the tool's variable                        | Add a `next` code node after `exchange`: one more node and about 0.12 s per exchange. Report the derived rows with it                                                                                                                                                                                                                                                                                                                             |
| The probe shows a stopped parent's node record differs from the source reading | Halt the long-wait part of checkpoint 7; its rule depends on that record                                                                                                                                                                                                                                                                                                                                                                          |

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
   - **Reply:** structured content under a declared output schema, so Dify exposes each
     top-level key as a variable:
     - `next`: `decide`, `decide-strong`, `child:<service>`, `ask`, `wait`, `pause` or
       `finish`, with the child request or form where one applies;
     - every action's outcome and the first refusal with its reason;
     - the next context for a decision;
     - the new version and fence;
     - `model`: `fast` or `strong`, from the setting, which the Ask branch reads after an
       answer;
     - the reference images for the next child, as MCP image blocks, in the order the
       child expects.
   - **Failures.** Dify does not see MCP errors, so the exchange never answers with one.
     A refusal, an invalid request or an unexpected error inside the app all return
     `next: pause` or `next: decide` with the reason. An error that rolls the
     transaction back leaves the fence where it was, and the reply carries that fence.
     If the call itself times out, the tool node fails, the Run fails, and Continue
     starts a new Run, whose first exchange reads the current state; a write that did
     land is not repeated, because the old version and fence no longer match.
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
     checkpoint 2a).
   - The exchange looks for that observation. If it is missing after 300 ms, it starts the
     provider readback at once, not after 1 s and 3.5 s.
   - The readback reads the run's node list and picks the execution by its ID; Dify has
     no read of a single execution. The go/no-go reports how often the fallback ran and
     its time against the 1 s worst.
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
   - The setting ships as `fast` when a candidate passes checkpoint 4's bar (R8), and as
     `strong` otherwise. The owner can switch it at any time in administration.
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
     logs it, and the page keeps working. If the long-poll request itself fails, the page
     falls back to today's 2 s poll.
   - One request per change stays well inside Nginx's 10 a second per IP, and its 180 s
     read timeout.
9. **A Run's first turn.** A Run starts with empty inputs, so the first exchange carries no
   decision and returns the context and `next: decide` or `decide-strong`.
   - That adds one exchange, about 0.9 s, to rounds that start a Run: a new book's first
     message, Continue, and Retry, approval or a change request when no Run is active.
     Answering inside an active Run resumes it and adds nothing. Their derived typical
     time is about 4.1 s, against row 2's 3.5 s; the worst stays inside 5 s. The owner
     accepted that on 2026-12-11.
   - Filling a Start input with the opening context would save about 0.6 s of it. It is
     not built here: it needs a new kind of registered input in the app and a second
     path through the loop, and the accepted timing does not need it.
10. **Rollback.** The old tools and Manager revision 29 keep working until the owner
    retires them. Rollback is re-registering revision 29 and provisioning the policy
    again; revision 29 still checks image requests itself, so it stays stricter than the
    new rules. Each checkpoint also names its own switch.

### The Manager loop

One loop iteration has a single app exchange. Its node path (`turn` is Dify's loop start):

`turn` → `exchange` → `route` (if-else on the exchange's `next` variable) → one branch →
that branch's `store` (an assigner carrying the decision or child result to the next
iteration)

| Branch          | Nodes after `route`                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| Decide          | `decide` or `decide-strong`                                                                                     |
| Child           | `child-<service>`                                                                                               |
| Ask             | `human`, then `model` (if-else on the reply's `model` field, kept by `store`), then `decide` or `decide-strong` |
| Wait            | `retry-wait`                                                                                                    |
| Pause or finish | ends the loop                                                                                                   |

Node executions, counted by one rule: every node execution after the creator's action,
up to and including the exchange that records what the creator then sees. A question
shows from its exchange (S2), so the `route` and `human` nodes after it are not counted.

| Interaction                                              | Decisions | Exchanges | Nodes | Path                                                                                                       |
| -------------------------------------------------------- | --------- | --------- | ----- | ---------------------------------------------------------------------------------------------------------- |
| Conversation round, from the answer to the next question | 1         | 1         | 5     | `model`, decide, `store`, `turn`, `exchange`                                                               |
| Text step whose review passes                            | 1         | 3         | 15    | `model`, decide, `store`; twice `turn`, `exchange`, `route`, child, `store`; then `turn`, `exchange`       |
| Image step with one check that passes, Prepare included  | 1         | 4         | 20    | `model`, decide, `store`; three times `turn`, `exchange`, `route`, child, `store`; then `turn`, `exchange` |

A step that follows another step without a creator action starts at `route` instead of
`model`; its count is the same.

The accepted [derived table](response-times.md#budgets-inside-the-targets) gives 8, 14
and 18. It was derived before this loop was fixed. The decisions and exchanges are
unchanged, and the derived times do not use the node counts directly: they use an
assumed time for "other Dify nodes", which checkpoint 0 measures. Checkpoint 4's tests
use the counts here, and the owner is asked to correct the accepted table to 5, 15 and 20.

Dify's step and time limits restart when a question resumes, so they bound the work
between two questions, not a whole Run. `loop_count` is still sized so that the longest
iteration times `loop_count` stays under 500.

### Corrections to the baseline

The code survey for this plan corrected three baseline statements in
[response-times.md](response-times.md), in the same change:

- a question's form is fetched by the book page, not the worker;
- "the limit is set to 20" is Dify's `loop_count`; the app's Manager turn limit defaults
  to 200;
- the tests allow at most 24 node executions a turn; the measured dispatch turn ran 23.

## Execution

### Order of work

Every checkpoint has a **local part**, built and proven without a person, and where
needed a **staging part**, which needs a release. The local parts run back to back; the
staging parts are grouped into three windows so the owner is needed three times, not
eight.

| Step | Work                                                                    | Needs a person                                         |
| ---- | ----------------------------------------------------------------------- | ------------------------------------------------------ |
| 0    | Checkpoint 0: probe on staging Dify                                     | Nothing after the standing approvals                   |
| 1    | Local parts of checkpoints 1, 2a, 2b                                    | Nothing                                                |
| A    | **Window A:** release 1-2, measure the current Manager                  | Merge and release approval                             |
| 2    | Local parts of checkpoints 3, 4, 6, 7; replays; these do not wait for A | Nothing after the standing approvals                   |
| B    | **Window B:** checkpoint 5, release 3-4, go/no-go                       | Merge and release approval; registration; the go/no-go |
| C    | **Window C:** checkpoint 8, release 6-7, acceptance                     | Merge and release approval; provisioning; acceptance   |

Checkpoints 6 and 7 are built before the go/no-go but released only after it. If the
go/no-go changes the plan, their branches wait unmerged.

### Rules for unattended work

- **Branches.** One work branch and one PR per checkpoint (2a and 2b separately), each
  stacked on the one before. Work continues on the next branch without waiting for a
  merge. The owner merges in order.
- **A local part is done when:**
  - every check under [Checks](#checks) passes;
  - the checkpoint's acceptance tests pass;
  - two clean read-only reviews of the same state find nothing blocking;
  - docs are updated in the same change;
  - the work is committed, pushed and its PR opened, under the standing approvals below.
- **Halt and report** only when:
  - a check cannot pass without changing an accepted decision, a design commitment or a
    checkpoint boundary;
  - a "decided response" above says to halt;
  - reviews are still not clean after three rounds;
  - a settlement, ledger or Run-record result differs from today's for the same input;
  - an access or credential is missing.

  A halt stops that checkpoint and the ones that build on it: 4 needs 3; 6 needs 3 and
  4; 7 needs 3. Checkpoints 1, 2a and 2b need none of them and continue, stacked on the
  last good branch.

- **Never unattended:** merges, releases, deployments, Manager registration, policy
  provisioning, changes to staging settings, new issues, and anything beyond the caps
  below.

### Standing approvals requested

Requested from the owner once, with this plan. None is granted by the plan itself.

| Approval                                                                              | Scope and cap                                                                                                                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit, push and open a PR for each checkpoint                                        | Work branches of this plan only; no merges                                                                                                                                      |
| Delegated read-only reviews                                                           | Two per checkpoint state                                                                                                                                                        |
| Create, publish and run probe apps on staging Dify                                    | Apps named "Unitale … probe [staging]", one of them published as a workflow tool for the probe's child; no model calls; no booklet data                                         |
| Paid decision replays on staging Dify                                                 | A separate replay app holding only the two decide nodes; at most 800 decision calls in total                                                                                    |
| Sync the Manager draft and refresh the MCP catalog on staging Dify                    | At windows B and C, after the release. A draft is not live until the owner registers it                                                                                         |
| Runs on staging with the current Manager, at window A                                 | 1 real booklet Run to measure, and 3 booklets at once with Fake specialists. Their Manager decisions are paid model calls                                                       |
| Journeys with Fake specialists on staging                                             | 5 at window B, including any draft run before registration, and 5 at window C. Their Manager decisions are paid model calls                                                     |
| Real-provider journeys on staging                                                     | 1 booklet at window B, 3 at window C                                                                                                                                            |
| The owner inputs drafted under [Owner inputs](#owner-inputs-drafted-for-one-approval) | The blocking image list, the creator wording, the stopped-step rule and the node-count correction, approved as drafted or with edits; and the two staging time limits, supplied |

### Human gates that remain

| Gate                                                                                              | When    | Action needed                         |
| ------------------------------------------------------------------------------------------------- | ------- | ------------------------------------- |
| Merge and release to staging                                                                      | A, B, C | Approval of each merge and release    |
| Manager registration and policy provisioning                                                      | B, C    | Owner performs both                   |
| Go/no-go after the first measured journeys                                                        | B       | Owner decides before 6-7 are released |
| Staging settings: `runs.workerConcurrency` to 3; a lowered time limit for one test, then restored | A, C    | Owner changes the setting             |
| Final acceptance                                                                                  | C       | Owner accepts                         |

### Checks

- **Environment:** Windows test commands as in the
  [adapter](../../../.agents/repository-adapter.md): Git Bash, every `MCP_*` variable
  unset, `BOOKLET_PYTHON` set. Local Mongo is a replica set, so change streams work
  locally and in tests.
- **For every checkpoint:**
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

## Checkpoints

### 0. Probe on staging Dify

Runs first. It needs no app release: the probe apps are drafts run through Dify's
console API, like the existing transport probe.

- **Requirements:** D12, and the assumed figures under
  [What each budget figure rests on](#what-each-budget-figure-rests-on).
- **Build,** extending `scripts/dify-transport-probe.mjs`, with no model calls:
  - a **skeleton loop** with the node path of [The Manager loop](#the-manager-loop):
    a loop whose iteration calls the read-only `get_server_info_v1` MCP tool, routes with
    an if-else on one of its top-level result variables, runs one branch and stores a
    value. Its branches are a code-free pass-through, a trivial child workflow tool and
    a Human Input node;
  - a child that waits 10 s in a code node, and a stop of the parent while it waits.

  The existing probe script has none of these parts yet: the loop, the Human Input
  node, the child, the stop and the form submission are new code in it. The child must
  be a published app registered as a workflow tool.

- **Measures:**
  - Dify time per iteration for each branch, which replaces the assumed "other nodes"
    figures;
  - child workflow start-up;
  - a question's pause-to-resume time, from submitting the form to the next node;
  - that the if-else routes on the tool's variable;
  - whether the waiting child finishes after its parent is stopped, and what the
    parent's node list shows for that node at the stop and after the child ends.
- **Acceptance:** the script prints each figure as a median and maximum of 20 runs, and
  the figures are recorded in [response-times.md](response-times.md) with the derived
  rows recomputed.
- **Continuation:** automatic. Each result has a decided response under
  [If a figure misses](#if-a-figure-misses).
- **Switch:** none needed; nothing ships.

### 1. Measurement

- **Requirements:** R9, S10, S11 (report), D11, D19 (retention).
- **Local part:**
  - add `runId`, `productionId` and turn to booklet `mcp-tool` runtime records;
  - the page reports in the background, with `navigator.sendBeacon`, the action time and
    the time the result became visible, keyed by a round ID the page creates;
  - a `responsivenessRounds` collection, one summary per round: row, segments, decision
    and node counts. It has a 30-day TTL and holds no content;
  - the worker builds each summary from the round's run events after the round, off the
    reply path;
  - the diagnostics capability `responsiveness.report {from,to}` gives medians, 95th
    percentiles and rounds over target by row;
  - the worker's maintenance writes a `responsiveness-daily` runtime record once a day;
  - investigate the 84 s between Dify's finish and the trace pass in run `09d3d823`,
    from its runtime records and the worker code, and record the cause in
    [response-times.md](response-times.md). If the cause is a wait that checkpoint 2a does
    not already remove, checkpoint 2a removes it.
- **Boundaries:**
  - no change to what the creator sees;
  - a failure to record is logged and ignored;
  - records are never written as run stage events or usage records.
- **Acceptance:**
  - a summary built from a recorded fixture run;
  - correct percentiles for a fixture set;
  - recording failures do not fail the request.
- **Staging part (window A):** the report returns rounds for a real Run.
- **Switch:** a setting turns recording off.

### 2a. Worker

Helps the registered Manager without re-registration.

- **Requirements:** S1, rows 6 and 9 (worker side), D19 (restart), D20.
- **Local part:**
  - the worker follows up to 3 jobs at once (new setting `runs.workerConcurrency`); the
    Mongo pool rises to match;
  - a change stream on `aiJobs` wakes the loop for new jobs, with the 2 s poll kept for
    jobs that become due by time and as the fallback when the stream is down;
  - a stream that ends while the run is still running reconnects at once, not after
    `pollSeconds`. After a question's pause the worker follows the resumed run through
    its events stream;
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
- **Boundaries:**
  - no change to settlement, accounting or Run records;
  - concurrency per account stays at `concurrentPerAccount`.
- **Acceptance:**
  - tests for concurrent jobs, wake-up and its fallback, immediate child observations,
    form storage, re-observation that keeps unrecorded outcomes, lease release on
    SIGTERM, and the post-finish idle stop with `dify.test.ts:127` still passing;
  - an **equivalence test**: the same set of fixture jobs, run at concurrency 1 and at
    3, ends with identical usage records, ledger entries, Run records and settlement
    results.
- **Staging part (window A),** with the current Manager, measured by checkpoint 1:
  - a new or resumed Run starts within 0.3 s at the median and 0.5 s at worst;
  - three booklets run at once without one queuing behind another.
- **Switch:** `runs.workerConcurrency` set to 1 restores one job at a time. It ships as
  1, and the owner raises it to 3 on staging in window A, after the first measured Run.

### 2b. Question, finish and page delivery

- **Requirements:** S1, S2, rows 1, 6, 7 and 9.
- **Local part:**
  - **Question shown from the app's record (S2):**
    - a question is open as soon as its `request_human` record exists, with its reply
      box enabled;
    - the form carries the question's `requestId`, and the decision row is matched to
      its `request_human` record by it, not by form content;
    - on Send, the reply is stored on the `request_human` record with an idempotency
      key. If the decision row is there, the server submits at once as today. If not,
      the worker submits the stored reply as soon as it writes the decision row, and the
      page shows the reply as sent;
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
  - no server-sent events and no CSP change.
- **Acceptance:** tests for the long poll and both fallbacks, the held Send, a reply sent
  twice, a finish shown before settlement with a later settlement failure, and the
  library summary.
- **Staging part (window A),** with the current Manager:
  - a finish is visible within 2 s;
  - page delivery takes under 1 s;
  - opening a book takes under 1 s.
- **Switch:** the page falls back to the 2 s poll by itself when the long poll fails.

### 3. The exchange tool

- **Requirements:** R4, R5, R6 (as narrowed by D13), R10, D13, S4, S5, S6, the app exchange
  budget (0.3 s typical, 0.8 s worst) and the result wait.
- **Local part, in this order:**
  1. The transaction skeleton with one action, and the round-trip count test, so the
     0.3 s budget is tested before the rest is built on it.
  2. The guard's checks in the app: loop guard, usage gate, registration and dispatch
     rules, question shape, acceptance and completion coverage.
  3. `booklet_exchange_v2` as in commitment 1, with the actions `save_revision`,
     `index`, `request_human`, `record_acceptance`, `complete`, `service` (register and
     dispatch together), `retain_original` and `reconcile_work`.
  4. The review chain (commitment 2).
  5. The dispatch rules for D5: Generate no longer needs a passing request review.
  6. Size limits: requests stay within `requestBytes`. The reply, with its images, stays
     within `toolResultBytes`; this checkpoint measures context and image sizes from the
     baseline run and records the settings the exchange needs in
     [docs/mcp.md](../../mcp.md). The global `timeoutMs` of 10 s already covers the 1 s
     worst result wait plus the actions.
- **Boundaries:**
  - existing tools stay unchanged;
  - producer and evidence binding, assessment binding, revalidation and manifest checks
    stay as they are;
  - acceptance still does not require a pass (D14).
- **Acceptance:**
  - a **differential test**. Revision 29's `guard` code is frozen as a test fixture,
    because package 0.4.0 removes the node. The decision fixtures already used for it in
    `tests/booklet-compat/native-package.test.ts`, plus one per refusal it can raise,
    run through that Python code and through the app's checks:
    - a helper builds the database state that matches each fixture's context;
    - a table in the test maps each old action to its new one (for example `begin_work`
      and its dispatch to `service`);
    - both sides must give the same verdict and the same refusal message;
    - every intended difference is listed in the test with its reason: D5, D13, or an
      action that was merged or renamed;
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
    - an error inside the app still returns structured content with a `next`;
  - a three-action exchange makes at most 20 database round trips, counted by the
    driver's command monitoring, and takes under 0.3 s on the local replica set, median
    of 20.
- **Staging part:** none of its own; measured in checkpoint 5.
- **Switch:** nothing calls the tool until Manager 0.4.0 is registered.

### 4. Manager package 0.4.0

- **Requirements:** R3, R4, R7, S3, S12, D8, D16.
- **Local part:**
  - the loop in [The Manager loop](#the-manager-loop), with the first turn of
    commitment 9;
  - the prompt: several actions per decision, the `final` marker, no separate save,
    review, assessment and acceptance turns. The prompt cap in `native-package.test.ts`
    is set from the new prompt;
  - the `manager-model` setting and its card in Administration → Booklets
    (commitment 6);
  - `loop_count` set so that the longest iteration times `loop_count` stays under
    Dify's 500 executions, checked by the tests;
  - the draft sync, its Dify helper and the replay scorer under `scripts/`. Today they
    live in `output/manager-import`, which is not in the repository;
  - a **loop simulator** in `tests/booklet-compat`. Local Fake mode does not run the
    Manager's graph, so this is the local proof of the loop. It is a new, small
    interpreter for the node types the loop uses (loop, tool, if-else, assigner, LLM,
    Human Input); `candidates.ts` gives it only its selector and adapter helpers. It
    needs the local replica set. Its own rules are tested against the graphon rules
    cited above, and it stays a model of Dify: the first run of the real loop is the
    draft run in checkpoint 5. It walks the package's own YAML:
    - the `exchange` node calls the real exchange handler in process;
    - the decide nodes return scripted decisions;
    - child nodes use the fake adapters, and `human` a scripted answer;
    - selectors resolve by Dify's rule from the table above: object keys only, and a
      selector that finds nothing fails the run.
- **Limits for the new shape (S12),** recorded in the package
  [README](workflow-package/README.md) and the staging Commerce package:
  - `maxManagerTurns` counts decisions; it stays at its current value;
  - `maxTextCalls` and `spendingCeiling` are unchanged;
  - `maxImageCalls` becomes the purchased pictures plus the correction allowance plus 2
    for discards (D15);
  - `retryDefaults` are unchanged.
- **Choosing the fast model, and proving the prompt.**
  - **Corpus:** the simulator's journeys record the context at every decision point, in
    the new shape, at least 60 contexts. Each is labelled with the action lists that are
    acceptable there and those that are unsafe: a paid dispatch, an acceptance or a
    completion outside the acceptable lists. Recorded Runs from revision 29 are not
    used; their contexts have the old shape. The corpus and its labels are reviewed with
    the checkpoint.
  - **Scorer:** a script that runs a decide node alone on each context through the
    replay app's draft, as today's local replay script does, and prints the share of
    acceptable answers, any unsafe answer and the median time.
  - **Bar:** on the new prompt, today's model and the fast candidate must each give an
    acceptable answer on at least 95% of contexts with no unsafe answer; the fast
    candidate's median decision time must be under 1 s.
  - **Runs:** candidates come from the models the staging Dify provider offers. One
    round is every context on today's model and on up to three candidates. Prompt fixes
    between rounds are made locally. The cap is 800 decision calls; reaching it without
    a passing prompt on today's model is a halt.
- **Tests to rewrite:**
  - in `tests/booklet-compat/native-package.test.ts`: the per-turn count, `loop_count`
    and the step arithmetic, node names and wiring (`carried`, `before`, `after`,
    `after-context`, `consume`, `action-result`), the `text_<tool>` inputs,
    `wait-or-repeat`, the ACTIONS enum and prompt phrases, the request constants;
  - in `tests/accounts/booklet-mcp.test.ts` (lines 40-45) and
    `booklet-repositories.test.ts` (line 864): the `decide` node lookups, extended to
    `decide-strong`, and the `guard` node lookups, moved to the frozen fixture;
  - the manifest hash and size, refreshed by hand.
- **Registration:** unchanged. `context` is bound only to `runContext`; there is no
  secret variable.
- **Acceptance:**
  - package tests;
  - the AI-modes code-node tests;
  - Manager-turn counting with both decide nodes;
  - simulator journeys that finish a booklet with the derived decision, exchange and
    node counts per interaction: a conversation, a text step with a passing and a failing
    review, an image step with one and two checks, a refusal, a pause and Continue, and
    a retry wait;
  - every `next` value has an edge, and every edge a journey;
  - the replay bar above.
- **Staging part:** checkpoint 5.
- **Switch:** revision 29 stays registered until window B; commitment 10 after it.

### 5. Staging go/no-go (window B)

- **Requirements:** R1, R2, S12 (measured), D18 (first part).
- **Steps:**
  1. Release checkpoints 3-4.
  2. Sync the Manager draft with the script checkpoint 4 added under `scripts/`, and
     refresh the Dify MCP catalog.
  3. If a draft run in Dify can carry a Run's context, run the draft once with Fake
     specialists before registration. Otherwise the first Fake journey after
     registration is the first run of the real loop.
  4. The owner registers the Manager and provisions the policy.
  5. Run 5 journeys with Fake specialists for step counts, then 1 real-provider journey.
     Fake specialists finish inside the app, so no child runs: they measure decisions,
     exchanges and node counts only. The real journey is the first run of the child
     branch and of reference images reaching a child, and gives the text and image
     overhead. If images do not arrive, the decided fallback needs one more release.
- **Report to the owner:**
  - each row against its target, with rounds that start a Run shown separately;
  - decisions, exchanges and nodes per round, against the simulator's counts;
  - the fast and the strong node side by side on rows 2-4: journey times on the node the
    setting selects, and replay times for the other;
  - how often the child-result fallback ran, and its time;
  - Manager cost per booklet against the baseline.
- **Continuation:** human gate. The owner decides whether checkpoints 6-7 are released
  or the plan changes first. A row within 0.3 s of its typical target is reported as at
  risk, with the lever that would recover it.

### 6. Image checks

- **Requirements:** D5, D15, R7, S7 (image part).
- **Local part:**
  - the `imageChecks` policy field: the provisioning schema, `configuration()`, the
    production snapshot, the administration edit, the staging provisioning JSON in
    [staging-first-deployment.md](../../staging-first-deployment.md) and the model docs;
  - the Quality Reviewer child's two parallel branches;
  - permissive image criteria in its prompt, from the blocking list under
    [Owner inputs](#owner-inputs-drafted-for-one-approval). Everything else is recorded
    as a limitation;
  - the discard rules: the platform pays; a cap of 2 per booklet, counted on the
    production, after which one check is used; the replacement counted as a first
    attempt.
- **Boundaries:**
  - stage locks still apply when an image call is sent;
  - the correction rules change only for a replacement after a discard;
  - the context's preflight fact is removed.
- **Acceptance:**
  - specialist contract tests, including the two branches in the graph executor;
  - MCP tests for one and two checks, a discard, the cap and the fallback;
  - simulator journeys for one and two checks.
- **Staging part (window C):** one real image step, within row 4.
- **Switch:** `imageChecks` set to 1.

### 7. Page experience and long waits

- **Requirements:** S7, S8, S9, D19 (long waits), rows 5 and 8.
- **Local part:**
  - progress lines per artifact, from the wording under
    [Owner inputs](#owner-inputs-drafted-for-one-approval);
  - reviews shown inside their artifact's stage, with a stage indicator that never moves
    back;
  - "taking longer than usual" after 20 s without a visible change;
  - pause and failure messages with four parts: what stopped, that work is saved,
    whether anything was charged, one next action. They come from the run's finish code
    and the exchange's refusal reason;
  - time limits. Dify has no time limit on a tool node, so the worker, which follows
    each run's stream, measures each child node from Dify's own node start time. It
    stops the Run through Dify's stop API after 5 minutes for a picture's Generate call
    and after 3 minutes for any other child: text, Prepare or a review. After a stop:
    - the Run settles as cancelled today; it is shown as a pause with the reason "took
      too long";
    - Dify does not stop the child, and marks the parent's node as failed at once. The
      observer and the readback therefore get a new rule, for every stopped Run: the
      worker's own stop, the creator's cancellation and Dify's own time limit. The mark
      is the job's `cancelRequested`, which is set before any stop call and which the
      worker also sets for its own stop. A child node that failed on a job with that
      mark, or in a Run that ended as stopped, is recorded as **held**, not as failed;
    - a held row keeps the status `unknown` and gains a `heldUntil` time. The existing
      rule that unresolved work blocks a new dispatch (`repository-v2.ts:1019-1025`)
      already covers it, so it cannot be sent again;
    - `heldUntil` is the child's node start time, plus the larger of Dify's two run time
      limits, plus one minute. A stuck child sits inside one node, where only the
      wall-clock timer ends it. The node start time is a new field on the provider's
      node observation, stored on the work row when the node starts, so the worker's
      3 and 5 minute timers and the hold survive a reconnect or a restart;
    - the readback ends the hold. When `heldUntil` has passed, and before its own
      reconciliation deadline, it marks the row failed, and retryable while the step's
      retry allowance lasts. A result the child produced after the stop is not used: the
      app has no trusted record of it;
    - this narrows R10 in one place: after the hold, a step is retried without the
      child's outcome having been observed. It is in the
      [owner input](#owner-inputs-drafted-for-one-approval), and the
      [model guide](model.md) is updated for `heldUntil` and that rule;
    - the stopped step follows the rule under that owner input: the platform pays for a
      step the worker stopped; payment after a creator's cancellation stays as today;
    - Continue starts a new Run. While the row is held, the exchange replies `pause`
      with the time the step can be tried again, and the page shows it. After the hold,
      the Manager retries the step under its retry rules, or, with no retry left, the
      page shows the failure message for a step that cannot be retried;
  - pictures (row 8): each turn's pictures get a placeholder sized from the canvas when
    the turn appears; the image loads from the media route with cache headers.
- **Boundaries:**
  - page-scoped dictionaries and the RTL rules;
  - the design system and the `build-ui` skill;
  - only the approved wording; a pause reason without a drafted message uses the
    general one and is listed in the PR.
- **Acceptance:**
  - UI tests;
  - browser checks per the adapter's UI rules;
  - every finish code and refusal reason maps to a message;
  - a stopped long step pauses with its reason; its work row is held, then failed and
    retryable; it is never sent while held; a failed node from a Run the worker did not
    stop is still recorded as a failure, as today; Continue pauses with the retry time
    during the hold and retries after it.
- **Staging part (window C):** one real text step stopped on purpose, after the owner
  lowers the time limit through its setting, and restores it afterwards.
- **Switch:** the two time limits are settings; 0 turns a limit off.

### 8. Acceptance and documentation (window C)

- **Requirements:** R1, D18, D20, S11, S12.
- **Steps:**
  - release checkpoints 6-7; the owner provisions `imageChecks`;
  - 5 Fake journeys for the release candidate;
  - 3 real-provider journeys, including one with 3 booklets active at once;
  - the checkpoint 1 report against every row;
  - the transport probe added as a step of the staging release runbook in
    [deployment guidance](../../deployment.md#current-staging-release), run from the
    operator's machine after each release. It is not added to the CI workflow, which
    would need Dify credentials as CI secrets;
  - update [response-times.md](response-times.md) ("Built so far" and the baseline);
  - reconcile the wording of the [PRD](prd.md#r10--quality),
    [workflow design](workflow-design.md) and
    [first-package specification](workflow-package-spec.md) with D3-D5 and D13-D17.
- **Continuation:** final integrated review of the whole diff against `main`, then the
  owner's acceptance.

### Review scope for every checkpoint

Two clean read-only reviews of the same state. Checkpoint 8 reviews the complete
integrated diff.

## Confidence

"Change" is how sure the plan is that the work can be built as written without breaking
what works. "Gain" is how sure it is that the work delivers its share of the targets.
The first column is the rating before the changes of 2026-12-12.

| Checkpoint            | Change before → now                                         | Gain before → now         | What moved it, and what still limits it                                                                                                                                                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 Probe               | New: medium-high                                            | Not applicable            | The loop, child, Human Input and stop parts of the probe are new code. Three of eight earlier probes need no run at all now; three more have an answer from source that the probe confirms                                                                                                                                                 |
| 1 Measurement         | High → high                                                 | Not applicable            | Unchanged                                                                                                                                                                                                                                                                                                                                  |
| 2a Worker             | Medium-high → high for accounting, medium-high for the rest | High → high               | Split from 2b; the equivalence test at concurrency 1 and 3; concurrency ships at 1 and is raised on staging. The wake-up, immediate writes and lease release have tests but no switch                                                                                                                                                      |
| 2b Question and page  | Medium-high → medium-high                                   | High → high               | Split from 2a, so each is reviewed alone. The automatic fallback covers page delivery only; the held reply and the early finish rest on tests                                                                                                                                                                                              |
| 3 Exchange            | Medium → medium-high                                        | Medium-high → medium-high | The differential test against the frozen `guard` code; the round-trip count test first. Limit: the port is still the largest change, and 20 round trips at 14 ms leave 0.02 s of the 0.3 s budget                                                                                                                                          |
| 4 Manager             | Medium-low → medium-low to medium                           | Medium → medium           | Routing and pause limits settled from source; the loop simulator; the corpus has the new shape. Limits: the simulator is a model of Dify, so the real loop first runs at window B; the fast model's quality and speed are unknown until the replays, so the gain is not rated higher                                                       |
| 5 Go/no-go            | Not applicable                                              | Medium → medium           | The skeleton loop measures Dify's share before anything is built, and every miss has a decided response, so a miss is known earlier and costs less. The chance of meeting every typical target first time is not higher: margins of 0.1-0.3 s remain, and the fast model decides rows 2-4                                                  |
| 6 Image checks        | Medium-high → medium-high                                   | Medium → medium           | Unchanged. Limit: tuning the reviewer needs real pictures                                                                                                                                                                                                                                                                                  |
| 7 Page and long waits | High, medium → high, medium                                 | High → high               | The stop behaviour is now known from source, which showed that the earlier design, and today's code after a cancellation, can retry a step whose specialist is still running. The hold fixes that, but it is a new rule in the observer and the readback, so the rating does not rise. The probe observes a stopped parent in checkpoint 0 |
| 8 Acceptance          | High → high                                                 | Not applicable            | Unchanged                                                                                                                                                                                                                                                                                                                                  |

## Owner inputs drafted for one approval

Drafted here so that no checkpoint stops to ask. The owner approves them as written or
edits them.

### Blocking problems for an image check (D15)

A picture fails its check only for one of these. Anything else is recorded as a
limitation and the picture is used.

- a character the request names is missing, or an extra main character appears;
- a body or face error a reader would notice at a glance: extra or missing limbs or
  fingers, a merged or distorted face;
- readable text, letters, a signature or a watermark that the request did not ask for;
- content that is unsafe for the book's audience;
- the wrong canvas: size, orientation or an empty or cut-off image;
- a named character who no longer looks like their reference: a different age, hair or
  skin colour, or species.

### Creator wording (S7, S8, S9)

English drafts. The other catalog languages are translated in checkpoint 7 and listed in
its PR.

| Where                                      | Text                                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text step                                  | "Writing the concept…", "Writing the outline…", "Writing the manuscript…", "Choosing the style…", "Planning the pictures…"                                |
| Review of a text                           | "Checking the outline…", with the artifact's name                                                                                                         |
| Image step                                 | "Picture 2 of 4"                                                                                                                                          |
| Review of a picture                        | "Checking picture 2 of 4…"                                                                                                                                |
| After 20 s without a change                | "This is taking longer than usual. Your work so far is saved."                                                                                            |
| Charge not yet settled                     | "Confirming the charge…"                                                                                                                                  |
| Pause: a step took too long                | "This step took too long, so we stopped it. Your work so far is saved. You were not charged for this step. You can press Continue at 14:35 to try again." |
| Pause: step still finishing                | "The last step is still finishing. Your work so far is saved. Nothing new was charged. You can press Continue again at 14:35."                            |
| Pause: not enough credit                   | "You do not have enough credit for the next step. Your work so far is saved. Nothing was charged for it. Add credit, then press Continue."                |
| Pause: a limit of this book is reached     | "This book has reached its limit for this kind of step. Your work so far is saved. Nothing was charged for the step. Contact us to carry on."             |
| Failure: a provider error                  | "Something went wrong while making this step. Your work so far is saved. You were not charged for this step. Press Continue to try again."                |
| Failure: the charge could not be made      | "We could not confirm the charge for this step. Your work so far is saved. Nothing was charged. Press Continue to try again."                             |
| General pause                              | "This book is paused. Your work so far is saved. Nothing new was charged. Press Continue to carry on."                                                    |
| Failure: a step that cannot be tried again | "This step failed and cannot be tried again. Your work so far is saved. You were not charged for this step. Contact us to carry on."                      |

### A step cut off by a stopped Run (D19, R10)

D19 says a long step pauses with its reason. It does not say who pays or what is
counted, and Dify cannot stop the specialist that is still running. Proposed:

- the limits apply to each specialist call: 5 minutes for generating a picture, 3
  minutes for any other call. A text step with its review can therefore run up to 6
  minutes, and a picture with its preparation and check up to 11, before a pause;
- when the worker stops a step, the creator is not charged for it; the platform bears
  its provider cost. It counts as one failed attempt: it uses one of the step's retries
  and one call of the booklet's text or image call limit, like any failed attempt today;
- a step cut off by any stopped Run (the worker's stop, the creator's own cancellation
  or Dify's time limit) cannot be tried again until its hold ends: Dify's run time limit
  after the step started, plus a minute. That is about 20 minutes if staging uses
  1,200 s and about 60 minutes on Dify's default of 3,600 s. Today such a step can be
  retried at once, while its first specialist may still be running and paid for;
- after the hold, the step is retried without the first specialist's outcome having
  been seen. This narrows R10 ("never replays unknown paid work") to: never while the
  first call can still be running;
- the owner may prefer a shorter Dify time limit on staging, which shortens the hold.
  That is a separate approval.

### Node counts in the accepted derived table

The accepted table says 8, 14 and 18 node executions for a round, a text step and an
image step. Counted by one rule on the loop of this plan
([The Manager loop](#the-manager-loop)), they are 5, 15 and 20. Proposed: correct the
accepted table to 5, 15 and 20. No decision count, exchange count, time or target
changes.

### Dify's run time limits on staging

The hold above needs the two values staging really uses: `WORKFLOW_MAX_EXECUTION_TIME`
and `APP_MAX_EXECUTION_TIME`. Dify's API does not report them, and reading the staging
host is not covered by any approval here. The owner or operator supplies them. Until
then the hold uses Dify's default, 3,600 s.

## Verified progress and resume

- 2026-12-11: plan drafted and reviewed twice; six blocking and nine medium findings,
  then five further findings, all addressed. The owner accepted about 4.1 s for rounds
  that start a Run.
- 2026-12-12: Dify behaviour read from source; the probe moved to checkpoint 0; every
  remaining unknown given a decided response; checkpoints split into local and staging
  parts with three staging windows; owner inputs drafted. A third review found one
  blocking and ten medium issues, and a fourth review of the fixes found none blocking
  and nine medium ones. All are addressed in this version: the stopped-step design and
  its hold, the first turn, the node counts, the simulator's scope and the approvals.
  Added to PR #125. Not yet approved; no implementation has started.
