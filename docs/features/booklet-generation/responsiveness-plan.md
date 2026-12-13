# Booklet responsiveness implementation plan

## Contract and decisions

- **Requirements:** [Booklet responsiveness](response-times.md), accepted by the product
  owner on 2026-12-11: targets rows 1-9, decisions D1-D20, requirements R1-R10 and the
  strengthenings, including S1-S13. Issue #64.
- **Repository base:** this plan travels with the requirements in PR #125, branch
  `plan/64-requirements-review`. The first implementation branch is stacked on that
  branch, so work does not wait for the PR to merge. PR #125 is merged first, then the
  checkpoint PRs in order, just before the one planned staging release.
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
| Does stopping a run stop a child that is running?      | No. The child is a separate run with its own task; nothing forwards the stop. It ends by itself or at its own limit. Dify marks the parent's node as failed at once, while the child still runs                                                                       | dify `core/tools/workflow_as_tool/tool.py:119-131`, `core/app/apps/workflow/app_generator.py:203-215`, `core/app/workflow/layers/persistence.py:204-213,466-474`     | A stopped step is retried at once; its first call is logged and looked up afterwards (checkpoint 7). Probe confirms what the parent's record shows                                   |
| Can the app stop the child itself?                     | No. Both stop endpoints need the run's task ID. A child's task ID is a random value made inside Dify, and it is not a system variable, so neither the stream, the run record nor the child exposes it                                                                 | dify `core/app/apps/workflow/app_generator.py:215`, `core/workflow/system_variables.py:22-38`                                                                        | No stop of a specialist is built. No probe                                                                                                                                           |
| Can the app find a child's run afterwards?             | Yes by reading. The console API lists an app's runs with status and start time; a run's detail carries its inputs, status, duration and tokens. A child inherits its parent's trigger type                                                                            | dify `controllers/console/app/workflow_run.py:195-284`, `fields/workflow_run_fields.py:123-128`, `core/tools/workflow_as_tool/tool.py:119-126`                       | The abandoned-call lookup (checkpoint 7). Probe confirms a child is found by its call ID                                                                                             |
| Is there a fixed wait in a question's pause or resume? | No. The stream ends at the pause; submitting the form starts the resume at once on the same run. The worker follows it through the run's events stream                                                                                                                | dify `core/app/apps/streaming_utils.py:35-63`, `services/human_input_service.py:265-288`                                                                             | Row 2 has no hidden wait. Probe measures the actual time                                                                                                                             |

The source default for both of Dify's run time limits is 3,600 s; the
[staging deployment](../../staging-first-deployment.md) guide says 1,200 s. The plan does
not depend on the value. It only bounds how long the abandoned-call lookup keeps looking,
which is fixed at 65 minutes.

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
| Other Dify nodes: round, text step, image step | 0.5, 0.8, 1 s | Assumed          | Checkpoint 0 measured 0.33 s of loop nodes per iteration                       |
| Child workflow start-up                        | 0.12 s        | Measured         | Checkpoint 0: 0.12 s median, 0.23 s max                                        |
| Question pause and resume                      | 2.48 s        | Measured         | Checkpoint 0: 2.48 s median, 8.83 s worst timed answer                         |
| Run start or resume                            | 0.3 s         | Assumed          | Checkpoint 2a staging part                                                     |
| Delivery to the page                           | 0.5 s         | Assumed          | Checkpoint 2b staging part                                                     |
| Wait for a child result                        | 0.3 s         | Assumed          | Checkpoint 5                                                                   |

### If a figure misses

Decided now, so no checkpoint waits for a ruling. The implementing agent applies the
first lever that fits and reports it. A response that leaves a typical target missed is
allowed only up to the go/no-go, where the [pass rule](#gono-go-pass-rule) halts the work
and the owner sees it.

| Finding                                                                        | Decided response                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The skeleton loop or child start-up puts a derived row over its typical time   | In order: remove nodes from the branch that misses; merge the review's two exchanges into one where the reviewer's result needs no decision. If a row still exceeds its worst time, halt and ask the owner about D17's recorded alternative                                                                                                                                                                                                       |
| Image blocks do not reach a child's file input                                 | The exchange sends the reference locators instead, and the child loads its references the way revision 29 does                                                                                                                                                                                                                                                                                                                                    |
| No fast model passes checkpoint 4's bar                                        | Both decide nodes use today's model, and the setting ships as `strong`. Rows 2-4 are then expected over their typical times and inside their worst ones: about 4.1 s, 6.2 s and 7.3 s. Rounds that start a Run come to about 5 s typical, which misses row 2's 5 s worst time for those rounds. Work continues up to the go/no-go, where the owner chooses: accept it, add the Start input of commitment 9 as new work, or take D17's alternative |
| An exchange needs more than 20 round trips                                     | Move reads out of the transaction into the parallel pre-read, then drop reads the action list does not need. Halt only if a three-action exchange still exceeds 0.8 s on the local replica set                                                                                                                                                                                                                                                    |
| A stopped step's child keeps running                                           | Expected. The step is retried at once with a new call ID; the first call is logged and looked up afterwards (checkpoint 7)                                                                                                                                                                                                                                                                                                                        |
| The probe's if-else cannot route on the tool's variable                        | Add a `next` code node after `exchange`: one more node and about 0.12 s per exchange. Report the derived rows with it                                                                                                                                                                                                                                                                                                                             |
| The probe shows a stopped parent's node record differs from the source reading | No halt. The worker marks the step failed itself when it stops a Run, so the rule does not depend on Dify's record. Report the difference                                                                                                                                                                                                                                                                                                         |
| The probe cannot find a child's run by its call ID                             | The lookup of checkpoint 7 is not built. The stop and retry records still ship, and the report shows each abandoned call as "outcome not known"                                                                                                                                                                                                                                                                                                   |
| Revision 29 fails its Run on the new release (stage 1)                         | Halt before the owner sitting. The rollback path must work before the new Manager is registered                                                                                                                                                                                                                                                                                                                                                   |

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

The accepted [derived table](response-times.md#budgets-inside-the-targets) first gave 8,
14 and 18, derived before this loop was fixed. The owner accepted the correction to 5, 15
and 20 on 2026-12-12, and the table now says so. Decisions, exchanges, times and targets
did not change.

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

One planned staging release. Every checkpoint is built and proven locally first; the
release then carries all of them. The parts that change how a booklet is produced ship
unused or switched off, and are turned on in stages.

| Step | Work                                                                                                                                                                                             | Who                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| 0    | Checkpoint 0: probe on staging Dify; the Dify scripts are committed                                                                                                                              | Agent                                   |
| 1    | Local parts of checkpoints 1, 2a, 2b, 3, 4, 6 and 7, in that order, each on its own stacked branch. Checkpoint 4 includes the paid decision replays                                              | Agent                                   |
| 2    | Merge PR #125 and the checkpoint PRs in order; release `main` to staging                                                                                                                         | Agent                                   |
| 3    | **Stage 1:** a real Run on the registered revision 29; sync the Manager 0.4.0 draft, refresh the Dify MCP catalog, publish the Quality Reviewer child; a second Run on revision 29; short report | Agent                                   |
| 4    | **Owner sitting,** about 15 minutes in Administration; it ends with the specialists set to Fake                                                                                                  | Owner                                   |
| 5    | **Stage 2a:** 5 journeys with Fake specialists                                                                                                                                                   | Agent                                   |
| 5b   | **Mode switch,** about a minute: the specialists set to Real                                                                                                                                     | Owner                                   |
| 5c   | **Stage 2b:** 1 real-provider journey and the go/no-go report. Work continues if the [pass rule](#gono-go-pass-rule) holds                                                                       | Agent; the owner only if the rule fails |
| 6    | **Stage 3:** acceptance journeys, documentation, final integrated review (checkpoint 8)                                                                                                          | Agent                                   |
| 7    | Final acceptance                                                                                                                                                                                 | Owner                                   |

A fault found on staging is fixed on a branch `task/64-fix-<n>`, reviewed like a
checkpoint, merged and released again, up to three times. A fourth is a halt.

**Why one release is safe.** Each part ships without effect until its stage:

| Part                             | State after the release                                                                                                                                                             | Turned on by                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Measurement (1)                  | On                                                                                                                                                                                  | The release                                    |
| Worker (2a)                      | On, at one job at a time                                                                                                                                                            | The owner sets `runs.workerConcurrency` to 3   |
| Question, finish and page (2b)   | On; the page falls back to the 2 s poll by itself                                                                                                                                   | The release                                    |
| Exchange tool (3)                | Present; nothing calls it                                                                                                                                                           | Registration of Manager 0.4.0                  |
| Manager 0.4.0 (4)                | A saved draft on Dify                                                                                                                                                               | Registration by the owner                      |
| Image checks (6)                 | One check, as today. The reviewer child accepts revision 29's requests unchanged; its new, more permissive picture criteria apply from the moment the agent publishes it in stage 1 | The owner provisions `imageChecks`             |
| Page wording and step limits (7) | On; the limits and the one-retry cap apply to every Run, also on revision 29. The retry breaker works only with Manager 0.4.0                                                       | The release; each limit is a setting, 0 is off |

Revision 29 stays registered through stage 1. Its first Run there proves that the old
tools still work on the new release; its second Run, after the new reviewer child is
published, proves the rollback of commitment 10. If staging's specialists are set to Fake
at that time, no child runs, and the report says that the reviewer part of the rollback
is proven only by the local contract tests.

**What one release costs.** Nothing reaches staging until every local part is done, so a
problem that only staging shows is found later than with three releases. Checkpoint 0
runs against staging Dify first to reduce that, and the fix releases cover the rest.

### Rules for unattended work

Written so that an agent of medium capability can do one checkpoint in one session
without asking.

- **Starting a checkpoint.** In a fresh session:
  1. run `npm run handbook:check` and read what it lists; load the `work-on-task` skill;
  2. read this plan's [Contract](#contract-and-decisions),
     [Design commitments](#design-commitments), [Checks](#checks), the checkpoint's own
     section and its row in [Where each checkpoint starts](#where-each-checkpoint-starts);
  3. read the last entry under [Verified progress](#verified-progress-and-resume) and
     start from the branch it names.
- **Branches.** One branch and one PR per checkpoint, each stacked on the one before:
  `task/64-cp0-probe`, `task/64-cp1-measurement`, `task/64-cp2a-worker`,
  `task/64-cp2b-page`, `task/64-cp3-exchange`, `task/64-cp4-manager`,
  `task/64-cp6-image-checks`, `task/64-cp7-page-waits`, `task/64-cp8-acceptance`. The
  first is stacked on `origin/plan/64-requirements-review`; a local branch of that name
  may be out of date. Each PR targets `main` and names the
  PR it is stacked on.
- **When the plan is silent.** Choose the option that leaves accepted decisions, design
  commitments and existing Run, usage and ledger records unchanged, and that changes the
  least code. Record the choice under "Decisions made" in the PR. This is not a halt.
- **A local part is done when:**
  - every check under [Checks](#checks) passes;
  - the checkpoint's acceptance tests pass;
  - two clean read-only reviews of the same state find nothing blocking;
  - docs are updated in the same change;
  - the work is committed, pushed and its PR opened;
  - one line is added under [Verified progress](#verified-progress-and-resume): the
    branch, the PR, the commit and the check results.
- **Halt and report** only when:
  - a check cannot pass without changing an accepted decision, a design commitment or a
    checkpoint boundary;
  - a "decided response" above says to halt;
  - reviews are still not clean after three rounds;
  - a settlement, ledger or Run-record result differs from today's for the same input;
  - an access or credential is missing. The agent needs two files under
    `~/.config/unitale/staging`: the diagnostic access key, and the sign-in of the
    staging test account that owns the journeys' booklets. Neither is ever asked for or
    shown in chat;
  - a cap of the standing approvals is reached;
  - the go/no-go [pass rule](#gono-go-pass-rule) fails.

  A halt stops that checkpoint and the ones that build on it: 4 needs 3; 6 needs 3 and
  4; 7 needs 3. Checkpoints 1, 2a and 2b need none of them and continue, stacked on the
  last good branch. Nothing is merged or released while a checkpoint is halted.

- **Never done by an agent:**
  - anything in production;
  - any Administration action other than those standing approval 11 allows: the
    [owner sitting](#owner-actions-that-remain), the Fake and Real mode switch, and a
    rollback's re-registration, on staging, through the browser, and only when an
    administrator sign-in file exists under `~/.config/unitale/staging`. Without that
    file an agent has no way to do them, because the diagnostics API is read-only;
  - new issues, force pushes, branch deletion;
  - raising a Dify limit, or changing a booklet limit this plan does not name;
  - anything beyond the caps below.

### Standing approvals requested

The owner granted all eleven on 2026-12-12, with the scopes and caps below. A line in this plan does not authorize a new
session: whoever starts an implementing agent repeats, in its first message, the
approvals the owner granted and their caps, and the agent works only within those.

| #   | Approval                                                                                | Scope and cap                                                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Commit, push and open a PR for each checkpoint and each fix                             | The branches named above and `task/64-fix-1` to `-3`; updates to those PRs' descriptions and to PR #125's                                                                                                                                                            |
| 2   | Delegated read-only reviews                                                             | Two per checkpoint state, at most three rounds                                                                                                                                                                                                                       |
| 3   | Create, publish and run probe apps on staging Dify                                      | Apps named "Unitale … probe [staging]", one of them published as a workflow tool for the probe's child; no model calls; no booklet data                                                                                                                              |
| 4   | Paid decision replays on staging Dify                                                   | A separate replay app holding only the two decide nodes; at most 800 decision calls in total                                                                                                                                                                         |
| 5   | Merge PR #125 and the checkpoint and fix PRs into `main`                                | In order, with merge commits, and only when every local part meets its done rule. No other merge                                                                                                                                                                     |
| 6   | Release `main` to staging                                                               | One planned release and at most three fix releases, each through the `promote-to-environment` skill and only of commits that meet the done rule. Additive indexes for the two new collections only; no data migration and no host changes                            |
| 7   | Change staging Dify after a release                                                     | Sync the Manager 0.4.0 draft, refresh the MCP catalog, and sync and publish the Quality Reviewer child. Publishing the reviewer changes the picture criteria for revision 29 at once. The Manager draft is not live until the owner registers it                     |
| 8   | Runs on staging, on the test account                                                    | 2 Runs on revision 29; at most 10 journeys with Fake specialists (5, and 5 more only after a fix release that changes the Manager); at most 6 real-provider booklets. Manager decisions and real specialists are paid calls                                          |
| 9   | Continue past the go/no-go without asking                                               | Only when the [pass rule](#gono-go-pass-rule) holds; the report is still sent                                                                                                                                                                                        |
| 10  | The new stopped-step rules under [Owner inputs](#owner-inputs-drafted-for-one-approval) | One retry after a stop, the retry breaker and the warning threshold, as drafted or with edits                                                                                                                                                                        |
| 11  | Optional: Administration actions by an agent on staging                                 | With an administrator sign-in the owner puts in a file under `~/.config/unitale/staging`, an agent does the owner sitting, the mode switches and a rollback through the browser, and nothing else in Administration. Without this approval those stay with the owner |

### Owner actions that remain

| Action                              | When                                 | What the owner does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test account sign-in                | Before checkpoint 0, once            | Puts the staging test account's sign-in in a file under `~/.config/unitale/staging`, if it is not there already                                                                                                                                                                                                                                                                                                                                                                                                  |
| Owner sitting, about 15 minutes     | After the stage 1 report             | In staging Administration: (1) Application settings → Runs: set worker concurrency to 3; (2) Orchestrators: re-register the Manager copy, choosing **Saved draft**; (3) Booklets: provision the workflow policy with `imageChecks` 2, using the JSON in the stage 1 report; (4) Commerce: set the booklet package's `maxImageCalls` to the value in that report; (5) Booklets: set both AI modes, text and image, to Fake. Steps 2 and 3 follow [staging-first-deployment.md](../../staging-first-deployment.md) |
| Dify steps, only if the report asks | At the sitting, before step 2        | In Dify: refresh the MCP tools, or re-save the Quality Reviewer's workflow tool. Needed only if checkpoint 0 found no API for them                                                                                                                                                                                                                                                                                                                                                                               |
| Mode switch, about a minute         | After the stage 2a message           | Administration → Booklets: set both AI modes to Real                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Go/no-go decision                   | Only if the pass rule fails          | Chooses among the options the report lists                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Final acceptance                    | After the stage 3 report             | Accepts, or names what is missing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Optional: a real stopped step       | At final acceptance                  | Lowers the step limit in Application settings → Runs, starts a text step, sees the pause, restores the limit                                                                                                                                                                                                                                                                                                                                                                                                     |
| Rollback, only if needed            | When the agent or the owner calls it | Orchestrators: re-register revision 29; Booklets: provision its policy again (commitment 10)                                                                                                                                                                                                                                                                                                                                                                                                                     |

A fix release that changes the Manager needs the Fake journeys again, and with them one
more pair of mode switches and a re-registration.

`imageChecks` 2 is provisioned at the sitting so that one sitting is enough. The two
checks run side by side in one child, so a picture step measured with two checks takes at
least as long as with one: if row 4 holds with two, it holds with one. If the owner
prefers 1, the two-check path is accepted on its local tests only.

Standing approval 11 removes the sitting and the mode switch as well: an agent then does
them through the browser with an administrator sign-in. It is optional, and the plan
works without it.

### Go/no-go pass rule

Decided now, so that stage 2 needs the owner only when it fails. Every line is read
through the diagnostics API: the `responsiveness.report` and `booklets.inspect`
capabilities of checkpoint 1. The agent continues to stage 3 when all of these hold, and
halts with the report otherwise:

- every Fake journey finishes its booklet: `booklets.inspect` shows the production as
  complete;
- decisions, exchanges and node executions per interaction equal the simulator's. The
  reference for a Fake journey is the simulator's Fake variant, which has no child
  nodes; the reference for the real journey is the variant with children, which gives
  5, 15 and 20;
- `booklets.inspect` shows for every journey: no failed or deferred settlement, no work
  row left `dispatching` or `unknown`, and a usage record (`aiUsage`) for every work row
  that was dispatched;
- rows 1 to 4, 6 and 7: the median is at or under the typical target, and at most one
  round per row is over its worst time. Rounds that start a Run are judged against 4.1 s
  typical and 5 s worst. Rounds that answer a question inside an active Run are judged
  against 5.4 s typical only; their worst time is reported (owner, 2026-12-13). Rows 3
  and 4 are judged on the real journey only;
- `booklets.inspect` shows the `manager-model` setting as `fast`;
- the reference images reached the child in the real journey: `booklets.inspect` shows
  the image step's work row as succeeded without the locator fallback. If they did not, the agent
  applies the decided fallback as a fix release and runs the real journey again; that is
  not a failure of the rule;
- the child-result fallback, when it ran, stayed within 1 s.

A row that passes with less than 0.3 s to spare is reported as at risk, with the lever
that would recover it.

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
- **UI work** (2b, 4's settings card, 7): load the `build-ui` skill first.
- **New settings.** The `runs` settings object is strict and stored settings are parsed
  whole, so every new key gets a default in the schema. Otherwise settings saved before
  the release fail to load.

### Where each checkpoint starts

Files to read before editing. Paths are under `src/lib/server` unless they start with
another folder.

| Checkpoint | Read first                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0          | `scripts/dify-transport-probe.mjs`, `runs/dify-console-client.ts`, and `scripts/dify/` (the former git-ignored working files of `output/manager-import`)                                                                                                                                                                                                          |
| 1          | `mcp/handler.ts`, `ai/worker.ts`, `diagnostics/capabilities/`, [diagnostics API](../../diagnostics-api.md)                                                                                                                                                                                                                                                        |
| 2a         | `ai/worker.ts`, `ai/jobs.ts`, `ai/dify.ts`, `ai/sse.ts`, `booklets/observations-v2.ts`, `settings.ts`, `src/lib/contracts/settings.ts`, `tests/accounts/dify.test.ts`, `tests/accounts/ai-jobs.test.ts`                                                                                                                                                           |
| 2b         | `booklets/read-v2.ts`, `booklets/live-run.ts`, `src/app/api/booklets/[productionId]/route.ts`, the book page and library components, [design system](../../design-system.md)                                                                                                                                                                                      |
| 3          | `booklets/mcp-tools-v2.ts`, `booklets/repository-v2.ts`, `booklets/work-v2.ts`, `booklets/usage-v2.ts`, `booklets/call-origins.ts`, `store/credits.ts`, `mcp/handler.ts`, the `guard` node in `manager/workflow.yaml`                                                                                                                                             |
| 4          | `workflow-package/manager/workflow.yaml`, `workflow-package/README.md`, `tests/booklet-compat/`, `booklets/observations-v2.ts`, `booklets/reconcile-v2.ts`, `booklets/admin.ts`, `booklets/ai-modes.ts`                                                                                                                                                           |
| 6          | `workflow-package/quality-reviewer/workflow.yaml`, `booklets/provisioning.ts`, `booklets/application.ts`, `booklets/admin.ts`, `tests/booklet-compat/specialist-contracts.test.ts`                                                                                                                                                                                |
| 7          | `ai/worker.ts`, `ai/dify.ts`, `ai/jobs.ts`, `ai/types.ts`, `booklets/observations-v2.ts`, `booklets/repository-v2.ts` (retry admission, lines 811-834 and 1014-1033), `booklets/retry-v2.ts`, `booklets/read-v2.ts`, `booklets/documents-v2.ts`, `src/project/booklets/domain.ts`, `runs/dify-console-client.ts`, the book page components and their dictionaries |
| 8          | [deployment guidance](../../deployment.md#current-staging-release), [response-times.md](response-times.md), `promote-to-environment` skill                                                                                                                                                                                                                        |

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
  - a child that waits 10 s in a code node and takes a marker value as an input, and a
    stop of the parent while it waits;
  - after that stop, a search for the child's run: list the child app's runs through
    the console API, read their details and match the marker in the inputs.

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
    parent's node list shows for that node at the stop and after the child ends;
  - whether the child's run is found by its marker, with its status, duration and
    tokens, and under which trigger type it is listed.
- **Scripts.** The draft sync, the Dify helper, the specialist publisher and the replay
  scorer exist only as git-ignored working files (`sync-draft.mjs`, `dify.mjs`,
  `sync-specialist.mjs`, `publish-specialists.mjs`, `decide-replay.mjs` in
  `output/manager-import`). This checkpoint moves them to `scripts/dify/` and commits
  them, so that every later checkpoint and worktree has them. They read credentials from
  the files under `~/.config/unitale` as today and print none.
- **Two Dify steps that have no script yet.** The probe tries each through the console
  API and records the result in [docs/mcp.md](../../mcp.md):
  - refreshing the MCP tool catalog. If a console call does it, it becomes
    `scripts/dify/refresh-mcp.mjs`;
  - bringing a workflow tool back in step after its child gained an input (the
    `synced` state in [staging-first-deployment.md](../../staging-first-deployment.md)).

  A step with no API becomes a Dify step of the owner sitting, and the stage 1 report
  asks for it.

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
    the time the result became visible, keyed by a round ID the page creates. Built as
    a `keepalive` fetch: a beacon cannot carry the CSRF header every app write requires;
  - a `responsivenessRounds` collection, one summary per round: row, segments, decision
    and node counts. It has a 30-day TTL and holds no content;
  - the worker builds each summary from the round's run events after the round, off the
    reply path;
  - the diagnostics capability `responsiveness.report {from,to}` gives, by row:
    medians, 95th percentiles, rounds over the typical target and rounds over the worst
    time. Rounds that start a Run are listed apart. It also gives how often the
    child-result fallback ran and its longest time, and, per round, its decisions,
    exchanges and node executions. The round summary stores the exchange count too;
  - the diagnostics capability `booklets.inspect {productionId?}`, read-only and without
    content. Without a production it returns only the global part: the policy, the
    setting, the registered Manager and the modes. In full: the policy's `imageChecks` and retry defaults; the `manager-model` setting;
    the registered Manager's workflow version; the two AI modes, text and image, each Fake or Real; the
    booklet's lifecycle state; its work rows by status and failure reason, each with
    whether it has a usage record and whether references went as images or locators; its counts of usage records and
    ledger entries; and its settlement state. The go/no-go pass rule reads it.
    Checkpoint 4 adds the `manager-model` field to it and checkpoint 6 the `imageChecks`
    field, when they create those settings;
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
- **Staging part (stage 1):** the report returns rounds for the real Run on revision 29.
- **Switch:** the setting `runs.responsivenessRecording`, on by default, turns recording
  off.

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
  - a reconnected stream that receives no event for 5 s reads the run detail and ends
    when the run has ended. Found by checkpoint 1: in run `09d3d823` a reconnected
    stream (as inferred) received neither `workflow_finished` nor a close, and the worker waited for
    its 120 s request deadline, about 79 s after Dify finished, then `pollSeconds`;
  - a reconnect that repeats an answered pause (found by checkpoint 0's probe) is not a
    new pause: the stream reconnects with `continue_on_pause=true`, skips
    `human_input_required` and `workflow_paused` for forms already answered in
    `runDecisions`, and when the stream ends on a run detail that still shows a pause
    whose forms are all answered, it treats the run as running and reconnects at once;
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
  - tests that replay the probe's sequences: a snapshot that repeats the answered pause
    and then the resumed nodes, a stream that ends on the stale pause, and a reconnected
    stream that stays open and silent after the run finished;
  - an **equivalence test**: the same set of fixture jobs, run at concurrency 1 and at
    3, ends with identical usage records, ledger entries, Run records and settlement
    results.
- **Staging part:**
  - stage 1, on revision 29: a new or resumed Run starts within 0.3 s at the median and
    0.5 s at worst;
  - stage 3, after the owner set the concurrency to 3: three booklets run at once
    without one queuing behind another.
- **Switch:** `runs.workerConcurrency` set to 1 restores one job at a time. It ships as
  1, and the owner raises it to 3 at the owner sitting, after the stage 1 Run.

### 2b. Question, finish and page delivery

- **Requirements:** S1, S2, rows 1, 6, 7 and 9.
- **Local part:**
  - **Question shown from the app's record (S2):**
    - a question is open as soon as its `request_human` record exists, with its reply
      box enabled;
    - a form made by the exchange carries the question's `requestId`, and the decision
      row is matched to its `request_human` record by it. A form without one, from
      revision 29's unchanged tool, is matched by its content as today;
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
- **Staging part (stage 1),** on revision 29:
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
  4. The review chain (commitment 2). With a Fake specialist the result exists as soon
     as the `service` action returns, so the exchange goes on along the chain in the
     same call and replies with the `next` that follows; no `child:` reply is made.
     The `service` action passes `aiModeProtocol: 1`, as the package does today;
     without it Fake is refused.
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
  - the draft sync and the replay scorer that checkpoint 0 committed under
    `scripts/dify/`, updated for the 0.4.0 package;
  - a **loop simulator** in `tests/booklet-compat`. Local Fake mode does not run the
    Manager's graph, so this is the local proof of the loop. It is a new, small
    interpreter for the node types the loop uses (loop, tool, if-else, assigner, LLM,
    Human Input); `candidates.ts` gives it only its selector and adapter helpers. It
    needs the local replica set. Its own rules are tested against the graphon rules
    cited above, and it stays a model of Dify: the first run of the real loop is the
    first Fake journey of stage 2. It walks the package's own YAML:
    - the `exchange` node calls the real exchange handler in process;
    - the decide nodes return scripted decisions;
    - child nodes use the fake adapters, and `human` a scripted answer;
    - every journey runs in two variants: with children, and with Fake specialists that
      finish inside the app. Both sets of counts are recorded as the references for
      stage 2;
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
- **Switch:** revision 29 stays registered until the owner sitting; commitment 10 after it.

### 5. Release, stage 1 and the go/no-go (stage 2)

- **Requirements:** R1, R2, S12 (measured), D18 (first part).
- **Before the release:** the local parts of checkpoints 1, 2a, 2b, 3, 4, 6 and 7 meet
  their done rule; PR #125 and their PRs are merged in order.
- **Stage 1,** by the agent:
  1. Record the commit of `main` before PR #125 is merged; it is the base of the final
     review. Release `main` to staging and confirm readiness returns the released
     commit.
  2. Read the specialists' modes through `booklets.inspect`, and run 1 booklet Run on
     the registered revision 29 in that mode. With the checkpoint 1 report, this gives
     the staging figures of checkpoints 1, 2a and 2b, and proves that revision 29 still
     works on the new release. If the Run fails, halt.
  3. Sync the Manager 0.4.0 draft, refresh the Dify MCP catalog, and sync and publish
     the Quality Reviewer child, with the scripts under `scripts/dify/`.
  4. Run a second Run on revision 29, to prove the rollback with the new reviewer
     child. If it fails, restore the reviewer child's previous version and halt.
  5. Send the stage 1 report: the figures, the policy JSON to provision, the
     `maxImageCalls` value for the Commerce package, and any Dify step checkpoint 0
     left to the owner.
- **Owner sitting:** the steps under
  [Owner actions that remain](#owner-actions-that-remain).
- **Stage 2a,** by the agent:
  1. Confirm through `booklets.inspect` that the registered Manager is the 0.4.0 draft,
     that the policy carries `imageChecks`, and that the specialists are Fake. No draft
     run is made before registration: the first Fake journey is the first run of the
     real loop.
  2. Run 5 journeys with Fake specialists. They finish inside the app, so no child
     runs: they prove the loop and its decision, exchange and node counts against the
     simulator's Fake variant.
  3. Tell the owner the Fake journeys are done and ask for the mode switch.
- **Stage 2b,** by the agent, after the owner set the specialists to Real:
  1. Run 1 real-provider journey. It is the first run of the child branch and of
     reference images reaching a child, and gives the text and image overhead.
  2. Send the go/no-go report and apply the [pass rule](#gono-go-pass-rule).
- **Report:**
  - each row against its target, with rounds that start a Run shown separately;
  - decisions, exchanges and nodes per round, against the simulator's counts;
  - the fast and the strong node side by side on rows 2-4: journey times on the node the
    setting selects, and replay times for the other;
  - how often the child-result fallback ran, and its time;
  - Manager cost per booklet against the baseline;
  - each line of the pass rule, as passed or failed.
- **Continuation:** automatic when the pass rule holds; otherwise a halt, and the owner
  decides.
- **Rollback:** commitment 10.

### 6. Image checks

- **Requirements:** D5, D15, R7, S7 (image part).
- **Local part:**
  - the `imageChecks` policy field: the provisioning schema, `configuration()`, the
    production snapshot, the administration edit, the staging provisioning JSON in
    [staging-first-deployment.md](../../staging-first-deployment.md) and the model docs;
  - the Quality Reviewer child's two parallel branches. The child takes the number of
    checks as an optional input; without it, it runs one check and accepts revision 29's
    requests unchanged, so it can be published before the new Manager is registered;
  - permissive image criteria in its prompt, from the blocking list under
    [Owner inputs](#owner-inputs-drafted-for-one-approval). Everything else is recorded
    as a limitation;
  - the discard rules: the platform pays; a cap of 2 per booklet, counted on the
    production, after which one check is used; the replacement counted as a first
    attempt.
- **Boundaries:**
  - stage locks still apply when an image call is sent;
  - the correction rules change only for a replacement after a discard;
  - the exchange's context carries no preflight fact. The old tools keep theirs, because
    revision 29's `guard` needs it.
- **Acceptance:**
  - specialist contract tests, including the two branches in the graph executor;
  - MCP tests for one and two checks, a discard, the cap and the fallback;
  - simulator journeys for one and two checks.
- **Staging part (stages 2 and 3):** the real image steps of the journeys, within row 4,
  with two checks.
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
  - **step limits.** Dify has no time limit on a tool node, so the worker, which
    follows each run's stream, measures each child node from Dify's own node start time.
    That start time is a new field on the provider's node observation
    (`src/lib/server/ai/types.ts`) and is stored on the work row when the node starts,
    so the timers survive a reconnect or a restart. The limits are two settings,
    `runs.imageStepSeconds` (300, for a picture's Generate call) and
    `runs.otherStepSeconds` (180, for text, Prepare or a review); 0 turns one off;
  - **how the worker knows.** Today the provider reports a child node only when it
    finishes (`ai/dify.ts:362-371`). It gains an observation for a `child-*` node's
    start, with the node execution ID and Dify's start time. Checkpoint 0 confirms that
    Dify's `node_started` event carries a start time and whether a reconnect repeats
    it; if it carries none, the time the worker first received the event is used. The
    worker stores the time on the step's work row, found by the full rule of
    `recordChildFailure` (`observations-v2.ts:415-447`): the single open row of that
    service in the Run, skipping an execution ID already recorded on another row. A
    stored start is never overwritten, and a start older than the row's dispatch is
    ignored, because a reconnect replays old events. With no single match the step has
    no timer, and a `booklet-step-untimed` record is written. Each followed job has a timer that
    checks its open rows once a second, so a limit is noticed even when no event
    arrives;
  - **when a limit passes,** the worker, in this order:
    1. writes `cancelRequested: true` and `stopReason: "step-limit"` on the job. Setting
       `cancelRequested` keeps a re-claimed job from streaming again; the Run settles as
       cancelled because Dify reports it stopped. `stopReason` tells the worker's stop
       from the creator's cancellation, which differ in message and in the records. The four places that read `cancelRequested` (`worker.ts:391`,
       `retry-v2.ts:23`, `mcp-tools-v2.ts:647`, `read-v2.ts:489`) are each checked:
       where one treats the Run as cancelled by the creator, `stopReason: "step-limit"`
       selects the pause instead. The same check covers every other reader of the
       flag, found by a search at the start of the checkpoint; among them are
       `worker.ts:108,247,283,371`, `runs/service.ts:767`, `runs/responder.ts:75`,
       `runs/provider.ts:215,226` and the diagnostics Run view;
    2. marks the step's work row `failed` with the reason `step-limit`, itself and at
       once, without waiting for Dify's record of the node. The row is `retryable`, with
       `retryNotBefore` set to the stop time so that no backoff applies
       (`repository-v2.ts:920,1033`), when this is the step's first stop and its retry
       allowance lasts; otherwise it is not retryable. That is what retry admission
       needs (`repository-v2.ts:824-831`), so unresolved work never holds up Continue
       (`repository-v2.ts:1014-1021` for specialists, the admission rule for reviews);
    3. aborts the stream and calls Dify's stop API directly. This is a new call site:
       today's only stop (`worker.ts:371-372`) runs when a job is claimed again;
  - **a late record of the stopped node.** Dify may still report the node, as failed or,
    if the child finished in the moment before the stop, as succeeded. For a row failed
    with `step-limit`, the observer returns and writes `booklet-late-result-refused`.
    It must not throw as it does today for a different outcome
    (`observations-v2.ts:276-279`), because that would defer settlement on every pass;
  - **what the creator sees.** The Run settles as cancelled today; with
    `stopReason: "step-limit"` it is shown as a pause with the reason "took too long".
    The creator is not charged for the step; the platform bears its provider cost. It
    counts as one failed attempt, like any failed attempt today;
  - **the retry (owner decision of 2026-12-12).** Continue starts a new Run, and the
    Manager retries the step at once under its retry rules, with a new `callId`. Neither
    Dify nor the app can stop the first specialist call, so it may still be running:
    - its result is never used: the rule above refuses it, the readback reads only
      rows that are `dispatching` or `unknown`, and specialists cannot call the app;
    - a step stopped by a limit is retried once (`runs.stoppedStepRetries`, 1). The
      worker applies the cap when it marks the row, by counting the step's work rows
      with the reason `step-limit`, so the cap also holds on revision 29. A second stop
      pauses with the message for a step that cannot be tried again;
    - this is the one exception to R10's "never replays unknown paid work", recorded in
      [response-times.md](response-times.md);
  - **other stops stay as today.** After a creator's cancellation or Dify's own time
    limit, the failed child node is recorded as a failure and can be retried, and
    payment is unchanged. They only gain the records below;
  - **records for detection.** Runtime records, written off the reply path, holding
    identifiers, names and durations only. A failure to write one is logged and
    ignored:

    | Record                        | Written when                                                                                        | Fields                                                                                                                |
    | ----------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
    | `booklet-step-stopped`        | A Run stops while a child node is running. `reason`: `step-limit`, `creator-cancel` or `dify-limit` | Run, production, `callId`, service, operation, node execution ID, node start, seconds run, the limit                  |
    | `booklet-step-retried`        | The exchange dispatches a step whose previous attempt has a stopped record                          | Old and new `callId`, seconds since the stop, whether the first call's end is known yet                               |
    | `booklet-abandoned-call`      | The lookup below finds how the first call ended, or gives up                                        | `callId`, the child's run ID, its status, duration and tokens, whether it ended after the retry began, or `not-found` |
    | `booklet-late-result-refused` | A result arrives under a stopped call's ID                                                          | `callId`, Run, where it came from                                                                                     |
    | `booklet-stopped-steps-high`  | Warning: the stopped steps of the last 24 hours reach `runs.stoppedStepsWarn` (5)                   | The count, by service and reason                                                                                      |
    | `booklet-stop-breaker`        | Warning: the breaker below opens or closes                                                          | The count in the last hour                                                                                            |

  - **the abandoned-call lookup.** Without it, what the platform pays twice is
    invisible. The worker's maintenance, once a minute, takes each stopped record whose
    first call has no known end. It lists the specialist app's runs that started within
    a minute of the node start, through the console API
    (`runs/dify-console-client.ts`), reads each run's detail and matches the `callId` in
    its inputs. It stops when the run has ended or 65 minutes after the node start. The
    specialist's Dify app ID comes from the Manager registration's workflow tools; if
    the registration does not hold it, the lookup records `not-found` and the PR says so;
  - **the report.** `responsiveness.report` and the daily record gain: stopped steps by
    service and reason; retries after a stop; abandoned calls by how they ended, with
    their tokens; and booklets with a step stopped twice;
  - **mitigation.** One automatic guard and a runbook:
    - the **retry breaker**: when the work rows failed with `step-limit` in the last
      hour reach `runs.stopBreakerPerHour` (5; 0 is off), the exchange does not dispatch the retry
      of a stopped step. It replies `pause` with the message for retries on hold, and
      dispatches again once the count falls below the setting. First attempts are not
      affected. Revision 29 does not use the exchange, so there only the cap applies;
    - a "Stopped steps" section in [docs/runs.md](../../runs.md) with this table:

    | Signal in the report                                         | Meaning                                    | Action                                                                                  |
    | ------------------------------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------- |
    | Abandoned calls mostly succeeded shortly after the stop      | The limit is too low                       | Raise that limit setting                                                                |
    | Abandoned calls ran on for many minutes, failed or not found | The provider was stuck; the limit is right | Check the provider. A lower Dify time limit ends stuck calls sooner (separate approval) |
    | The breaker opened                                           | Many steps are slow at once                | Check the provider; retries resume by themselves                                        |
    | A booklet has a step stopped twice                           | That step cannot finish inside the limit   | Look at the booklet's request; raise the limit or correct the booklet                   |
    | The double cost is not acceptable                            |                                            | Set `runs.stoppedStepRetries` to 0, so a stopped step is not retried, or a limit to 0   |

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
  - stopped steps:
    - a step over its limit pauses with its reason, and its work row is failed before
      the stop call returns;
    - Continue straight after the stop dispatches the retry with a new `callId`, while
      the first call's end is still unknown;
    - a node of the stopped call reported later, as failed and as succeeded, is refused
      and logged, changes no row, and settlement still completes;
    - a limit is noticed while the stream sends no events;
    - a second stop of the same step is not retried;
    - the breaker stops retries at its threshold and resumes below it;
    - a creator's cancellation and a Dify time limit behave as today and write their
      records;
    - each record of the table is written with its fields, and a failed write does not
      fail the request;
    - the lookup, against a fake console API, records a call that succeeded, one that
      failed and one never found;
    - the report counts each of them;
    - the timers survive a worker restart.
- **Staging part:** none that needs the owner. Checkpoint 0 already stops a real parent
  with a running child. The owner may stop a real step at final acceptance.
- **Switch:** the two limits are settings, and 0 turns a limit off;
  `runs.stoppedStepRetries` 0 turns the retry off.

### 8. Acceptance and documentation (stage 3)

- **Requirements:** R1, D18, D20, S11, S12.
- **Steps:**
  - 3 real-provider booklets, active at once (D20). The Fake journeys of stage 2a
    already cover this Manager revision (D18), so none is repeated here and the
    specialists stay Real;
  - the checkpoint 1 report against every row;
  - the transport probe added as a step of the staging release runbook in
    [deployment guidance](../../deployment.md#current-staging-release), run from the
    operator's machine after each release. It is not added to the CI workflow, which
    would need Dify credentials as CI secrets;
  - update [response-times.md](response-times.md) ("Built so far" and the baseline);
  - reconcile the wording of the [PRD](prd.md#r10--quality),
    [workflow design](workflow-design.md) and
    [first-package specification](workflow-package-spec.md) with D3-D5 and D13-D17.
- **Continuation:** final integrated review of the whole diff from the base commit
  recorded in stage 1 to `main`, then the owner's acceptance.

### Review scope for every checkpoint

Two clean read-only reviews of the same state. Checkpoint 8 reviews the complete
integrated diff.

## Confidence

"Change" is how sure the plan is that the work can be built as written without breaking
what works. "Gain" is how sure it is that the work delivers its share of the targets.

| Checkpoint             | Change                                           | Gain           | What it rests on, and what limits it                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 Probe                | Medium-high                                      | Not applicable | The loop, child, Human Input, stop and run search are new code in the probe script                                                                                                                           |
| 1 Measurement          | High                                             | Not applicable | Off the reply path; a switch turns it off                                                                                                                                                                    |
| 2a Worker              | High for accounting, medium-high for the rest    | High           | The equivalence test at concurrency 1 and 3; concurrency ships at 1. The wake-up, immediate writes and lease release have tests but no switch                                                                |
| 2b Question and page   | Medium-high                                      | High           | The automatic fallback covers page delivery only; the held reply and the early finish rest on tests                                                                                                          |
| 3 Exchange             | Medium-high                                      | Medium-high    | The differential test against the frozen `guard` code; the round-trip count test first. It is still the largest change, and 20 round trips at 14 ms leave 0.02 s of the 0.3 s budget                         |
| 4 Manager              | Medium-low to medium                             | Medium         | Routing and pause limits settled from source; the loop simulator. The simulator is a model of Dify, so the real loop first runs at stage 2; the fast model's quality and speed are unknown until the replays |
| 5 Release and go/no-go | Medium-high for the release                      | Medium         | One release instead of three: every part ships switched off, and revision 29 is proven on it first. Margins of 0.1-0.3 s remain, and the fast model decides rows 2-4                                         |
| 6 Image checks         | Medium-high                                      | Medium         | Tuning the reviewer needs real pictures                                                                                                                                                                      |
| 7 Page and long waits  | High for the page, medium-high for stopped steps | High           | Retrying at once removed the hold, the least certain rule. The stop mark, the early failed row and the records are new but small; the lookup depends on the probe finding a child's run                      |
| 8 Acceptance           | High                                             | Not applicable | Documentation and measured journeys                                                                                                                                                                          |

## Owner inputs drafted for one approval

Drafted here so that no checkpoint stops to ask. On 2026-12-12 the owner accepted:

- the blocking image list and the creator wording, for now. Implementation may improve
  both, and lists what it changed in the checkpoint's PR;
- who pays for a step the worker stops, and what it counts as;
- retrying a stopped step at once, without waiting for its first call to end, provided
  the records cover detection and mitigation;
- the corrected node counts (5, 15 and 20);
- keeping the first exchange of a Run instead of a Start input (commitment 9).

The owner also approved the three new stopped-step rules below (standing approval 10).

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

| Where                                      | Text                                                                                                                                                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text step                                  | "Writing the concept…", "Writing the outline…", "Writing the manuscript…", "Choosing the style…", "Planning the pictures…"                                                                                                         |
| Review of a text                           | "Checking the outline…", with the artifact's name                                                                                                                                                                                  |
| Image step                                 | "Picture 2 of 4"                                                                                                                                                                                                                   |
| Review of a picture                        | "Checking picture 2 of 4…"                                                                                                                                                                                                         |
| After 20 s without a change                | "This is taking longer than usual. Your work so far is saved."                                                                                                                                                                     |
| Charge not yet settled                     | "Confirming the charge…"                                                                                                                                                                                                           |
| Pause: a step took too long                | "This step took too long, so we stopped it. Your work so far is saved. You were not charged for this step. Press Continue to try again." When no retry is left, the message for a step that cannot be tried again is shown instead |
| Pause: retries on hold                     | "Several steps are taking too long right now, so we are waiting before trying again. Your work so far is saved. Nothing new was charged. Press Continue again in a little while."                                                  |
| Pause: not enough credit                   | "You do not have enough credit for the next step. Your work so far is saved. Nothing was charged for it. Add credit, then press Continue."                                                                                         |
| Pause: a limit of this book is reached     | "This book has reached its limit for this kind of step. Your work so far is saved. Nothing was charged for the step. Contact us to carry on."                                                                                      |
| Failure: a provider error                  | "Something went wrong while making this step. Your work so far is saved. You were not charged for this step. Press Continue to try again."                                                                                         |
| Failure: the charge could not be made      | "We could not confirm the charge for this step. Your work so far is saved. Nothing was charged. Press Continue to try again."                                                                                                      |
| General pause                              | "This book is paused. Your work so far is saved. Nothing new was charged. Press Continue to carry on."                                                                                                                             |
| Failure: a step that cannot be tried again | "This step failed and cannot be tried again. Your work so far is saved. You were not charged for this step. Contact us to carry on."                                                                                               |

### A step stopped for taking too long (D19, R10)

D19 says a long step pauses with its reason. Accepted on 2026-12-12:

- the limits apply to each specialist call, as [D19](response-times.md) now says: 5
  minutes for generating a picture, 3 minutes for any other call. A text step with its review can therefore run up to 6
  minutes, and a picture with its preparation and check up to 11, before a pause;
- when the worker stops a step, the creator is not charged for it; the platform bears
  its provider cost. It counts as one failed attempt: it uses one of the step's retries
  and one call of the booklet's text or image call limit, like any failed attempt today;
- the step is retried at once on Continue. Dify cannot stop the first specialist call,
  and the app cannot either, so that call may finish later and be paid for by the
  platform. Its result is never used;
- R10 ("never replays unknown paid work") gains one stated exception: a step the worker
  stopped for taking too long counts as failed.

Approved on 2026-12-12 as standing approval 10:

- **one retry after a stop.** A step stopped twice by a limit is not tried a third time;
  the page shows the message for a step that cannot be tried again. This caps the double
  cost at one extra call per step;
- **the retry breaker.** When 5 steps were stopped within an hour, retries of stopped
  steps wait until the count falls. This keeps a provider outage from doubling the
  platform's spend;
- **the warning.** A warning record when 5 steps were stopped within 24 hours.

All three numbers are settings.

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
- 2026-12-12, later: the owner accepted the node counts, the payment rule, the dropped
  Start input, the image list and wording, and retrying a stopped step at once. The hold
  was removed; stopped steps gained their records, the abandoned-call lookup, the retry
  cap and the breaker. The three staging windows became one release with three stages,
  one owner sitting and a decided go/no-go pass rule. The plan gained start rules, branch
  names and reading lists for medium-capability agents. The owner then granted
  all eleven standing approvals. No implementation has started.
- 2026-12-12, checkpoint 0 (branch `task/64-cp0-probe`, not yet reviewed, no PR yet):
  the Dify scripts are committed under `scripts/dify/` with one shared helper; the
  loop probe ran on staging Dify (20 runs per branch, 2 stops, 1 resync); results in
  [response-times.md](response-times.md#loop-probe-2026-12-12) and
  [docs/mcp.md](../../mcp.md#add-and-update-tools). Routing on the tool variable, the
  child search by marker, the catalog refresh and the workflow tool resync all work
  through the API, so the owner sitting has no Dify steps. **Finding:** a question's
  resume takes 2.48 s median and 8.83 s worst, so the derived answer-inside-a-Run round
  is about 5.4 s against row 2's 5 s worst, and rows 2-4 miss their typical targets.
  Removing nodes cannot recover the resume time, so the decided response is a halt:
  the owner decides on row 2 before checkpoints 3, 4, 6 and 7. Checkpoints 1, 2a and 2b
  continue. The loop probe is its own script, `scripts/dify/loop-probe.mjs`; the
  transport probe is unchanged.
- 2026-12-12, checkpoint 0 review (Handbook `5c9a0c4`, `main` merged in): the owner
  confirmed the D17 relaxation, about 4.1 s for rounds that start a Run, row 1 at
  0.1 s / 0.5 s and standing approval 11. Checks on `e9737ce`: `tsc`, the booklet-compat
  and booklet-mcp suites (106 of 106), `node --check` on `scripts/dify/*.mjs` and
  `check:docs` passed. Review round 1 found nothing blocking; its findings are fixed:
  the probe now times only a new `store` execution and reports untimed answers, and
  response-times.md says what the figures leave out. Round 2 found nothing blocking; its
  accuracy findings are fixed (the Run-start round is about 4.5 s, the halt arithmetic is
  stated); on both fix commits `node --check`, Prettier and `check:docs` pass, and no
  TypeScript changed. Checkpoint 3 is held with 4, 6 and 7 because D17's alternative would change
  the exchange's transport. The probe's figures await one re-run of the fixed script,
  within approval 3, once the Dify key is on this machine. Whether an earlier session ran
  `refresh-mcp.mjs --apply` on staging is not recorded; if it did, it reloaded the
  catalog the released staging app already served.
- 2026-12-12, checkpoint 0 done: branch `task/64-cp0-probe`, PR #130 (stacked on #125),
  reviewed head `82317ab`. Checks: `tsc` and the booklet suites (106 of 106) on `e9737ce`;
  `node --check`, Prettier and `check:docs` on every later commit. Three review rounds;
  round 3 found nothing blocking. Its remaining items open checkpoint 1. Next:
  `task/64-cp1-measurement`.
- 2026-12-12, checkpoint 1 done: branch `task/64-cp1-measurement`, PR #131 (stacked on
  #130), reviewed head `7553262`. Checks on `7553262`: `tsc`, eslint on the changed
  files, `check:docs`, and the booklet-compat, booklet-mcp, diagnostics and
  responsiveness suites (132 of 132); mcp, migrations and server-extensions passed on
  `47c5f9a`. Two review rounds; neither found anything blocking. The probe's question
  branch re-run confirms the resume figures (2.60 s median, 8.27 s worst timed answer).
  Run `09d3d823`'s 84 s came from a reconnected stream held to its 120 s deadline; 2a
  now removes it. Left for 2a's first commit: guard the page's timing calls, skip
  empty daily records, back off after a failed daily report, and note that the report
  shares the per-account mutation limit. Next: `task/64-cp2a-worker`.
- 2026-12-13, row 2 decided: the owner accepted the slower round for answering a
  question inside an active Run, about 5.4 s typical with no worst time, because Dify's
  resume of the paused Run sets it. The Manager keeps MCP tool nodes (D17 unchanged).
  The [pass rule](#gono-go-pass-rule) and `responsiveness.report` use the new target.
  Checkpoints 3, 4, 6 and 7 are no longer held; they follow 2a and 2b in order.
- 2026-12-13, checkpoint 2a done: branch `task/64-cp2a-worker`, PR #132 (stacked on
  #131), reviewed head `69476af`. Checks on `69476af`: `tsc`, eslint on the changed
  files, `check:docs`; dify, ai-worker and ai-jobs (49 of 49); booklet-compat,
  booklet-mcp, responsiveness, runs and ai-pricing (135 of 135). Two review rounds:
  round 1 found batched stage events sharing one timestamp (fixed: each keeps its
  arrival time, strictly increasing); round 2 found nothing blocking. Deviation: a
  stream that ends within 2 s of its claim waits 2 s before reconnecting, so a Run
  Dify never resumes is not polled every second. Left for 2b's first commit: a
  non-stage event written right after a stage burst takes a time after the burst's
  last stage, and the equivalence test asserts every Run's event order. Next:
  `task/64-cp2b-page`.
