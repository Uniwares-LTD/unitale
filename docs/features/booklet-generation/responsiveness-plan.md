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
Each has its own checkpoint:

| Cost today                                                                                                    | Fix                                                                                                                                   | Checkpoint |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Fixed waits: 2 s worker sleep, 5 s revisit, 2 s page poll, a form fetched by the page, 157 s to show a finish | Worker that wakes on new work, follows several runs at once and shows results before settlement; cheap 0.5 s change check on the page | 2          |
| 5 app calls a turn, each 0.6-2.9 s of app time                                                                | One exchange call a turn, one transaction, cached policy                                                                              | 3          |
| 16-24 Dify nodes a turn, 17 of 20 turns without a creative choice                                             | New Manager loop: decide, exchange, route; reviews chained by the app                                                                 | 4          |
| About 3 s waiting for each child result                                                                       | The exchange reads the child's own execution, not the whole run trace                                                                 | 3          |

### Design commitments

These are settled here; the implementing agent does not reopen them.

1. **The exchange tool.** A new private MCP tool, `booklet_exchange_v2`, beside the
   existing tools.
   - **Request:**
     - `decision`: the Manager's ordered actions, or absent for a chained turn;
     - `childResult`: the locator of the child that just ran (`callId`, Dify node ID);
     - `humanResponse`: present after a question resumes;
     - the expected production version and fence from the previous reply.
   - **Processing:**
     - the app validates the decision, taking over the checks `guard` makes today;
     - it runs the actions in order inside one booklet transaction and stops at the
       first refusal (D13, S4);
     - reads run in parallel before the transaction opens;
     - timings, runtime logs and diagnostic evidence are written after the reply.
   - **Reply:**
     - every action's outcome and the first refusal with its reason;
     - the next context for the decision;
     - the reference images for the next child, as MCP image blocks (as `sources` returns
       them today);
     - one `next` directive: `decide`, `decide-strong`, `child:<service>`, `ask`,
       `wait`, `pause` or `finish`, with the child request or form where one applies.
   - **Repeat safety (S5):**
     - the receipt key is the Run, the turn number and the request hash;
     - a resend returns the stored reply and runs nothing again;
     - a paid dispatch is authorized once per `callId`.
2. **Reviews follow without a decision (S3, D14).** When the Manager dispatches a
   specialist, the action carries `final: true` or `final: false`.
   - When a final result returns, the exchange saves it, registers its review and
     replies `child:quality-reviewer`. The Manager package states the rule; the app only
     follows the marker.
   - The review's exchange records the assessment and, on a pass, the acceptance. Only
     then does it reply `decide`.
   - A failed or inconclusive review replies `decide` with the review in the context.
3. **One transaction per exchange.** It keeps what `readWallet` guarantees today:
   - the access document and the wallet are written once per exchange, not once per
     call, so a suspension racing the exchange still conflicts and retries
     (`src/lib/server/store/credits.ts:275-292`);
   - `getWork`, `getRevision`, `getCorrection` and `getProduction` run in the exchange's
     session instead of opening their own transactions;
   - the fence advances once per exchange.
4. **Trusted child results (R10).** A result is still trusted only through its observed
   native execution (`hasTrustedResult`, `call-origins.ts:192-207`).
   - The exchange first checks for the worker's observation. If it is not there, the
     exchange reads that one node execution from Dify by run and node ID and records it
     through the same observer.
   - It no longer reads the whole run trace (`reconcile-v2.ts:118-124`) or polls for
     7 s.
   - The result wait gets its own budget: 0.3 s typical, 1 s worst.
5. **Policy cached by revision (S6).**
   - Policy rows are immutable, so the exchange caches them in process by ID.
   - Run, cancellation, entitlement and workflow state are read in every writing
     exchange.
   - Usage, costs and bounds are computed only when the turn can dispatch paid work,
     with the three aggregates run in parallel.
6. **The Manager's model setting (D16).** A new administration setting in
   `bookletSettings` (`_id: "manager-model"`, values `fast` or `strong`), with an audit
   event like the AI modes.
   - Runs start with empty inputs, so the setting reaches Dify in the exchange reply as
     `next: decide` or `decide-strong`.
   - A refused decision gets `decide-strong` once.
7. **Image checks (D5, D15).** A new policy field `imageChecks` (1 or 2) beside
   `retryDefaults`.
   - It is provisioned with the policy and editable in administration like
     `retryDefaults`, so it is not part of the immutable capacity.
   - With 2, the Quality Reviewer child runs the image check and the request check as two
     parallel branches inside the child workflow, then returns one result.
   - The image call no longer waits for a request review.
8. **Page updates.** No server-sent events:
   - The page polls a new change-stamp read every 500 ms while a step is active.
   - That read is three indexed reads: the production version, the latest job update and
     the latest decision update.
   - The full conversation is fetched only when the stamp changes.
   - Two requests a second stay inside Nginx's 10 a second per IP.
9. **Rollback.** The old tools and Manager revision 29 stay working until the owner
   retires them. Rollback is re-registering revision 29 and provisioning the policy
   again.

### Corrections to the baseline

The code survey for this plan corrects three baseline statements in
[response-times.md](response-times.md); they are fixed in the same change.

- The book page fetches a question's form when it reads the conversation, not the worker.
- "The limit is set to 20" is Dify's `loop_count`; the app's own Manager turn limit
  defaults to 200.
- The tests pin the longest turn at 24 node executions; the measured dispatch turn was 23.

## Execution prerequisites

- **Environment:** Windows test commands as in the
  [adapter](../../../.agents/repository-adapter.md): Git Bash, every `MCP_*` variable
  unset, `BOOKLET_PYTHON` set. Local Mongo is a replica set.
- **Checks for every checkpoint:**
  - `npx.cmd tsc --noEmit`;
  - `node --conditions=react-server --import tsx --test tests/booklet-compat/*.test.ts tests/accounts/booklet-mcp.test.ts`;
  - the checkpoint's own tests;
  - `npm run check:docs`.
- **Before changing the Manager, a specialist, prompts or MCP tools,** read the package
  [authoring rules](workflow-package/README.md#authoring-rules-from-staging-acceptance),
  [MCP guidance](../../mcp.md) and [service contracts](../../services.md).
- **Model docs:** new collections or fields update the
  [model guide](model.md), its JSON example and both diagrams, then run
  `npm run docs:booklet-model` and `npm run check:docs`.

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
| New creator-visible text                                 | 7                | Owner approves the wording                   |
| Running the probe after each release (CI change)         | 8                | Approval of the workflow change              |

## Checkpoints

### 1. Measurement and Dify probes

- **Requirements:** R9, S10, S11 (report part), D11, D12, D19 (retention).
- **Build:**
  - add `runId`, `productionId` and turn to booklet `mcp-tool` runtime records;
  - the page reports, in the background with `navigator.sendBeacon`, the action time and
    the time the result became visible, keyed by a round ID the page creates;
  - a `responsivenessRounds` collection holding one summary per round: row, segments,
    decision and node counts. It has a 30-day TTL and holds no content;
  - the worker builds the summary from the round's run events after the round, off the
    reply path;
  - the diagnostics capability `responsiveness.report {from,to}` gives medians, 95th
    percentiles and rounds over target by row;
  - the worker's maintenance writes a daily `responsiveness-daily` runtime record once a
    day.
- **Probes,** extending `scripts/dify-transport-probe.mjs`, with no model calls:
  - Human Input pause and resume time;
  - whether paused time counts toward the 1,200 s limit: pause 25 minutes, then resume;
  - workflow-tool child start-up time, with a trivial child.
- **Boundaries:**
  - no change to what the creator sees;
  - a failure to record is logged and ignored;
  - records are never written as run stage events or usage records.
- **Acceptance:**
  - tests: the summary is built from a recorded fixture run;
  - the report returns correct percentiles for a fixture set;
  - recording failures do not fail the request;
  - the probe prints the three new figures.
- **Continuation:** automatic to checkpoint 2. The staging probe runs at the next approved
  release. If paused time counts toward the limit, the result goes to the owner before
  checkpoint 4, because a question's waiting time would end runs.

### 2. Worker, finish and page delivery

Helps the registered Manager without re-registration.

- **Requirements:** S1, S2, rows 1, 6, 7 and 9, D19 (restart), D20.
- **Worker:**
  - follows up to 3 jobs at once (new setting `runs.workerConcurrency`, default 3);
  - the Mongo pool rises to match;
  - a change stream on `aiJobs` wakes the loop for new or due jobs, with the 2 s poll as
    a fallback;
  - persists stream events in batches per job, not one transaction each;
  - on a `human_input_required` event, fetches and stores the form at once;
  - after `workflow_finished` on a reconnected stream, stops reading (the 84 s gap,
    `dify.ts:476-484`);
  - the terminal trace pass skips node executions already observed, keyed by execution
    ID;
  - on SIGTERM, aborts its streams and releases its leases (`leaseUntil` now), so the
    next worker reclaims at once; recovery never re-posts.
- **Finish before settlement:**
  - the page shows a finish, pause or failure from the production state and the job's
    terminal execution;
  - settlement (`worker.ts:135-171`) keeps its order and accounting, and runs after.
- **Page:**
  - the change stamp and the 500 ms poll (commitment 8);
  - a question is open with its reply box enabled as soon as its decision row exists; the
    form is fetched at submit if it is still missing;
  - the reveal no longer disables the answer controls;
  - the creator's own message appears in the transcript at once (row 1).
- **Library:** `/books` reads a light summary per book in one query, with no form
  fetches and no `conversation()` per book (row 7).
- **Boundaries:**
  - no change to settlement, accounting or Run records;
  - concurrency per account stays at `concurrentPerAccount`.
- **Acceptance:**
  - tests for concurrent jobs, wake-up, batch persistence and idempotent re-observation;
  - SIGTERM releases leases;
  - a finish is visible before settlement;
  - the page enables the reply when the decision row exists;
  - on staging with the current Manager, measured by checkpoint 1: new or resumed Run
    start within 0.5 s, finish visible within 2 s, page delivery within 1 s, and three
    booklets at once without one queuing behind another.
- **Continuation:** automatic to checkpoint 3; staging measurement at the next approved
  release.

### 3. The exchange tool

- **Requirements:** R4, R5, R6 (as narrowed by D13), R10, D13, S4, S5, S6, the app
  exchange budget (0.3 s typical, 0.8 s worst), and the result wait (commitment 4).
- **Build:**
  - `booklet_exchange_v2` as in commitment 1, with the actions `save_revision`,
    `index`, `request_human`, `record_acceptance`, `complete`, `service` (register and
    dispatch together), `retain_original` and `reconcile_work`;
  - the guard's checks move from the Manager's `guard` code node into the app, with the
    same refusals and messages: loop guard, usage gate, registration and dispatch rules,
    question shape, acceptance and completion coverage;
  - the review chain (commitment 2), with the attempt marker for a repeat review handled
    by the app;
  - the context in the reply, with a size cap that fits `toolResultBytes` together with
    the images. The checkpoint measures staging context sizes and sets the limit;
  - `timeoutMs` for this tool covers the result wait plus the actions.
- **Boundaries:**
  - existing tools stay unchanged;
  - producer and evidence binding, assessment binding, revalidation and manifest checks
    stay as they are;
  - acceptance still does not require a pass (D14).
- **Acceptance:**
  - `tests/accounts/booklet-mcp.test.ts` gains exchange tests:
    - each action;
    - refusal ordering;
    - resend replay;
    - one paid authorization per call;
    - the review chain for final and non-final results, and for failed and inconclusive
      reviews;
    - a child result read without a whole-run trace;
    - a suspension racing an exchange;
    - the context size cap;
  - a timing test on the local replica set: a three-action exchange under 0.3 s of app
    time, median of 20.
- **Continuation:** automatic to checkpoint 4.

### 4. Manager package 0.4.0

- **Requirements:** R3, R4, R7, S3, S12, D8, D16.
- **Loop:**
  - `turn` → `route-in` (if-else on the previous `next`) → `decide-fast` or
    `decide-strong` (llm, same prompt and schema) → `exchange` (MCP,
    `booklet_exchange_v2`) → `next` (code: parse and check the reply, bind reference
    files) → `route` (if-else on `next`) → a `child-*` node, `human`, `retry-wait` or
    none → `store` (assigner);
  - a chained turn skips the decide node and sends the child result.
- **Expected node executions:** 7 for a conversation turn and 6 for a chained turn.
  That gives a conversation round 1 decision, 1 exchange and about 8 nodes, and a text
  step whose review passes 1 decision, 3 exchanges and about 14 nodes, as in the
  [budget table](response-times.md#budgets-inside-the-targets).
- **Prompt:**
  - several actions per decision;
  - the `final` marker on service actions;
  - no separate save, review, assessment and acceptance turns.
    The prompt cap in `native-package.test.ts` is set from the new prompt.
- **The fast model** is chosen from the models the staging Dify provider offers. A
  replay corpus of recorded decision contexts runs on each candidate and on
  `gpt-6-luna`. The candidate must:
  - match the strong node's actions on at least 95% of contexts, with no unsafe action;
  - have a median decision time under 1 s.

  The replays are paid and need the approval gate.

- **Settings:**
  - the `manager-model` administration setting and its card in Administration →
    Booklets (commitment 6);
  - `loop_count` rises so that the node budget still fits Dify's 500 executions, which
    the tests check.
- **Tests to rewrite** in `tests/booklet-compat/native-package.test.ts`:
  - the per-turn count;
  - `loop_count` and the step arithmetic;
  - node names and wiring: `carried`, `before`, `after`, `after-context`, `consume`,
    `action-result`;
  - the `text_<tool>` inputs;
  - `wait-or-repeat`;
  - the ACTIONS enum and prompt phrases;
  - the request constants.

  The manifest hash and size are refreshed by hand. Registration rules are unchanged:
  `context` is bound only to `runContext` and there is no secret variable.

- **Acceptance:**
  - package tests;
  - the AI-modes code-node tests;
  - a local Fake journey with `DIFY_MODE=fake` that reaches a finished booklet with the
    expected decision, exchange and node counts per round.
- **Continuation:** automatic to checkpoint 5 after the paid replay gate.

### 5. Staging go/no-go

- **Requirements:** R1, R2, S12 (measured), D18 (first part).
- **Steps:**
  1. Release checkpoints 1-4.
  2. Sync the Manager draft (`node output/manager-import/sync-draft.mjs --apply`).
  3. The owner registers the Manager and provisions the policy.
  4. Run 5 journeys with Fake specialists for step counts, then 1 real-provider journey.
     Fake specialists finish inside the app, so they measure decisions, exchanges and
     node counts only. Text and image overhead comes from the real journey.
- **Report to the owner:**
  - each row against its target;
  - decisions, exchanges and nodes per round;
  - Manager cost per booklet against the baseline.
- **Continuation:** human gate. The owner decides whether checkpoints 6-8 proceed or the
  plan changes first. Overhead within 0.3 s of a typical target counts as at risk.

### 6. Image checks

- **Requirements:** D5, D15, R7, S7 (image part).
- **Build:**
  - the `imageChecks` policy field: provisioning schema, `configuration()`, the
    administration edit, the staging provisioning JSON in
    [staging-first-deployment.md](../../staging-first-deployment.md) and the model docs;
  - the Quality Reviewer child gets two parallel branches for image and request checks;
  - permissive image criteria in its prompt: fail only for obvious errors and problems
    that must not end up in the book, and record anything else as a limitation;
  - the app drops the request-review gate on Generate: the preflight fact, the `guard`
    rule and the `carried` rule;
  - the discard rules: the platform pays; a cap of 2 per booklet, after which one check
    is used; the image-call limit sized for the cap; a replacement counted as a first
    attempt.
- **Boundaries:** stage locks still apply when an image call is sent; the correction rules
  change only for replacements after a discard.
- **Acceptance:**
  - specialist contract tests;
  - MCP tests for one and two checks, a discard, the cap and the fallback;
  - one real image step on staging, within row 4.
- **Continuation:** automatic to checkpoint 7.

### 7. Page wording and long waits

- **Requirements:** S7, S8, S9, D19 (long waits), row 5.
- **Build:**
  - progress lines per artifact ("Writing the manuscript…", "Picture 2 of 4");
  - reviews shown inside their artifact's stage, with a stage indicator that never moves
    back;
  - "taking longer than usual" after 20 s without a visible change;
  - pause and failure messages with four parts: what stopped, that work is saved,
    whether anything was charged, one next action. They come from the run's finish code
    and the exchange's refusal reason;
  - the text-step and picture time limits: the child nodes' Dify timeout set to 3 and 5
    minutes where the node supports it, otherwise the exchange pauses the run when the
    result wait exceeds them.
- **Boundaries:**
  - page-scoped dictionaries and the RTL rules;
  - the design system and `build-ui` skill;
  - new text needs the owner's approval.
- **Acceptance:**
  - UI tests;
  - browser checks per the adapter's UI rules;
  - every pause reason has a message.
- **Continuation:** human gate for the wording.

### 8. Acceptance

- **Requirements:** R1, D18, D20, S11, S12.
- **Steps:**
  - 5 Fake journeys for the release candidate;
  - 3 real-provider journeys, including one with 3 booklets active at once;
  - the report from checkpoint 1 against every row;
  - the probe run after each staging release, through the deployment check workflow
    (gated CI change);
  - update [response-times.md](response-times.md) "Built so far" and the baseline with
    the new measurements.
- **Continuation:** final integrated review of the whole diff against `main`, then the
  owner's acceptance.

### Review scope for every checkpoint

Two clean read-only reviews of the same state. Checkpoint 8 reviews the complete
integrated diff.

## Verified progress and resume

- 2026-12-11: plan drafted on branch `plan/64-responsiveness-plan`, stacked on PR #125.
  Not yet approved; no implementation has started.
