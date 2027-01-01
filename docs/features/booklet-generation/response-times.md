# Booklet responsiveness: requirements and decisions

Status for #64:

- **Accepted** by the product owner on 2026-12-11: the interaction targets, decisions D1-D20 (D21 to D23 on 2026-12-14), requirements R1-R10 and the [strengthenings](#strengthenings-accepted),
  including S1-S13. D13-D20 and the strengthenings come from a review from four points
  of view (creator experience, Dify feasibility, app integrity, measurement and
  operations); D17 relaxes rows 2-4 of the targets.
- **Confirmed** by the product owner on 2026-12-12: the D17 relaxation of rows 2-4; about
  4.1 s typical for conversation rounds that start a Run (row 2); row 1 at the tighter
  0.1 s / 0.5 s of the strengthenings; the reworded D19 and the R10 exception for a step
  the worker stopped; the derived node counts 5, 15 and 20.
- **Accepted** by the product owner on 2026-12-13, after the [loop probe](#loop-probe-2026-12-12):
  a conversation round that answers a question inside an active Run is judged against
  about 5.4 s typical. Its worst time is reported but is not a target, because Dify's
  resume of the paused Run sets it. The Manager keeps MCP tool nodes (D17; a measurement is planned, 2026-12-14).
- **Decided** by the product owner on 2026-12-13: the targets are goals, and no running
  booklet action is stopped for passing one. Only the guards against stuck work stop a
  Run: D19's two step limits, kept at 5 and 3 minutes and changeable in Administration,
  and Dify's own Run limits.
- **Built so far** (state of 2026-12-20: checkpoints 0-7, P1a to P5 and K1 to K8 are released
  to staging, release `6bdc551d`; K9 to K11 (app side), picture sizes and removal of upload parts are
  released to staging with `0631edf9`, and the journey-5 fixes with `673d84ce`; journey 5 (a real book, 2026-12-20) finished in one Manager run of 442 s, 40 exchanges, median exchange 4.0 s; measurement of the released app continues with the
  real journeys, see the [package review](package-review.md#state-as-of-2026-12-20) and the
  frozen [plan's status](responsiveness-plan.md#status-and-resume)):
  - **Measurement:** per-call timing records, the transport probe, the
    [loop probe](#loop-probe-2026-12-12) and the staging Dify scripts in `scripts/dify/`.
    The book page times each conversation round and reports it in the background (R9,
    S10, S11); `responsiveness.report` and the daily `responsiveness-daily` record
    summarize it ([diagnostics API](../../diagnostics-api.md)).
  - **AI worker:** follows up to `runs.workerConcurrency` jobs (1 to 3, shipped as 1),
    wakes on new work and on due times, and reconnects at once when a followed stream
    ends; see [architecture](../../architecture.md#stripe-delivery-and-maintenance).
  - **Page:** questions and finishes shown from their record, a long poll for updates,
    the step line, the long-wait line, the pause messages and the question stepper; see
    the plan's [checkpoints 2b, 4 and 7](responsiveness-plan.md#2b-question-finish-and-page-delivery).
  - **Exchange and Manager package 0.4.0:** one app call per Manager turn, the
    `manager-model` setting (shipped as Strong) and the `imageChecks` setting; see
    [MCP guidance](../../mcp.md#booklet-exchange-64) and the
    [workflow package](workflow-package/README.md).
  - **One-package work (P1a to P5, merged and released to staging by 2026-12-20):** the app
    fills what it knows before its checks (`fills-v2.ts`: sources, targets, item IDs, review
    windows, a Generate's preparation by `callId`) and every refusal starts with what to do;
    the Manager reads `managerView`, a hash-free excerpted context; specialist code nodes fill
    identities and fail an item rather than the Run; migration `booklets:0008-reset`
    (staging booklets discarded at release) and the page's "keeps stopping" message; Manager
    package 0.5.0 (one prompt for both decide nodes, no `finish` node, no `contextContract`).
    The Python guard and `audienceNotStated` are retired. Nothing of it has been measured on
    staging: the baseline figures below and the 2026-12-16 and 2026-12-17 runs in the
    [history](responsiveness-history.md) are the 0.4.0 loop. P7 measures the release.
  - **Stopped steps:** limits, records, retry cap and breaker; see
    [stopped steps](../../runs.md#stopped-steps).

## Outcome

A creator working on a booklet gets each reply about as fast as a chat app: a few
seconds for a question or acknowledgement. Longer waits come only from real model
generation (story text, images), never from workflow bookkeeping. The Manager stays a
Dify workflow so its behaviour can still be changed without an app release.

## Interaction targets (accepted)

Times run from the creator's action to the first visible result in the book page.
"Typical" is the median and "worst" the 95th percentile.

| #   | Interaction             | Example                                                          | Typical                   | Worst             | May exceed only by                                                 |
| --- | ----------------------- | ---------------------------------------------------------------- | ------------------------- | ----------------- | ------------------------------------------------------------------ |
| 1   | Acknowledge an action   | Press Send or Continue; the page shows it is working             | 0.1 s                     | 0.5 s             | nothing                                                            |
| 2   | Conversation round      | Answer the audience question; the next question or reply appears | 3.5 s                     | 5 s               | nothing                                                            |
| 3   | Text generation step    | Concept, outline, manuscript, style or specification             | model time + 5.5 s        | model time + 8 s  | specialist model time, and reviewer model time for a final version |
| 4   | Image generation step   | Generate one image                                               | model time + 6.5 s        | model time + 10 s | image model time, and reviewer model time where a review applies   |
| 5   | Progress during 3 and 4 | "Writing the manuscript…" appears                                | 2 s after the step starts | 3 s               | nothing                                                            |
| 6   | Finish or pause         | The run's result, pause reason or failure shows                  | 2 s after the last step   | 5 s               | nothing                                                            |

Rows 2-4 were relaxed on 2026-12-11 from 3 s / 5 s, model time + 3 s / + 5 s and model
time + 5 s / + 8 s, because the Manager keeps MCP tool nodes (D17). They follow the
[derived times](#budgets-inside-the-targets) with the faster model and MCP nodes.
Row 1 was tightened from 0.5 s / 1 s to the strengthening's 0.1 s / 0.5 s on 2026-12-12: the
page shows the creator's message and its working state without waiting for the server.

"Model time" is the time the specialist's own model calls take, as Dify reports it for
the child workflow. Overhead is everything else: Manager turns that make no creative
choice, app calls, Dify code nodes, transport and the AI worker.

## Decisions (accepted)

Made by the product owner in the #64 session on 2026-12-11; D21 to D23 on 2026-12-14,
after the stage 1 Runs.

- **D1. The Manager stays a Dify workflow,** for flexibility. Moving its loop into the
  app is out of scope.
- **D2. The [interaction targets](#interaction-targets-accepted) are accepted.**
- **D3. Review final artifacts only, but every final artifact.** An artifact may take
  many turns to shape (for example ten turns towards a character definition or an
  outline); the Quality Reviewer runs once on each final version (again after a
  correction makes a new one). That covers what the creator sees (concept, outline,
  characters, locations, manuscript, style, pages, the finished book) and internal
  artifacts that must be right too, such as page specifications. Prepared image requests
  follow D5 instead. Turns that ask questions or gather information never
  involve the reviewer.
- **D4. Keep it simple for the MVP: an artifact is final before anything uses it.** A
  later step uses only reviewed and accepted versions; no step builds on a draft. The one
  exception is a prepared image request, which the image call uses directly (D5).
- **D5. Image checks are configurable: one or two.** This is an exception to D3 and D4
  for prepared image requests. One check reviews only the generated image; the request
  itself is not reviewed. Two checks review the generated image and its exact request
  together, in parallel, after the image is generated; the image call does not wait for
  a request review. A failed request review discards that image, so it costs one image
  call.
- **D6. No unnecessary action, step or decision.** Bookkeeping is cut back, and what
  remains runs in parallel with the reply wherever it is not needed for it.
- **D7. Chunky, not chatty.** One request between Dify and the app carries several
  actions and asks for several pieces of information at once. The app runs independent
  reads and writes in parallel.
- **D8. One Manager decision may return several independent actions,** for example save
  a draft and ask the next question.
- **D9. A background write that still fails after its retries stops only the next step
  that depends on it.** That step pauses with a message naming what could not be saved;
  replies already shown stand.
- **D10. Routine Manager decisions use a faster model, chosen in administration,**
  without a package change.
- **D11. Measurement is passive.** Timings are written in the background as logs and
  audit records. Measurement never blocks or delays a reply and never gates other work.
- **D12. The HTTP transport probe is kept as a durable diagnostic tool** (see
  [Transport probe](#transport-probe)).

Made by the product owner on 2026-12-11, after the review:

- **D13. A turn's record writes run as one transaction inside one exchange.** Each write
  the Manager causes today replaces the booklet's whole record under a version check and
  needs the fence the previous one returned, so the writes cannot run in parallel as
  built. The exchange runs its reads in parallel, commits its record writes together in
  order, and writes timings, logs and diagnostic evidence after the reply. Record writes
  stay on the reply path; the parallel and after-reply rules of D7, R5, R6 and D9 now
  cover only reads and timings, logs and diagnostic evidence. Restructuring the record so
  writes can run in parallel was declined as a larger change.
- **D14. The Manager package owns the review rule.** It states which versions are final
  and reviewed; the app carries the steps out and records them. The package also decides
  what happens after a failed review: correct, regenerate, ask or pause.
  Amended 2026-12-20 to match the implementation (owner instruction in the #64 session):
  the app does keep one evidence rule. It refuses an acceptance unless a complete, passing
  review of that exact revision (same content hash, pictures, policy and reviewer, with
  its targets among those reviewed) is recorded, and a completion unless the current manifest's whole-book review
  covers every page, original and comparison. This keeps "accepted" meaning "the version
  that was reviewed"; it does not choose what gets reviewed. The earlier sentence, "The
  app does not itself refuse an acceptance without a passing review", is withdrawn, and
  [PRD R10](prd.md#r10--quality) is amended with it.
- **D15. Image review starts permissive.** An image check fails only for obvious errors
  and problems that must not end up in the book; anything else is recorded as a
  limitation. It may be made stricter later. When a booklet uses two checks and a
  picture is discarded:
  - the platform pays for it;
  - at most 2 are discarded per booklet, after which the booklet uses one check;
  - the image-call limit is sized for the purchased pictures plus that cap;
  - the replacement counts as a first attempt, not a correction.
- **D16. The Manager package carries a fast and a strong decision node,** and an
  administration setting picks which one makes the Manager's decisions. A refused
  decision is retried once on the strong node. Adding the two nodes is a one-time
  package change; choosing between them afterwards needs none, as D10 asks. This widens
  D10 and R8 to all Manager decisions, chosen from the two nodes.
- **D17. The Manager keeps MCP tool nodes,** and targets rows 2-4 were relaxed to
  match. Measured 2026-12-17 (`scripts/dify/transport-probe.mjs`, staging Dify, 10 draft
  runs, no model calls): an MCP tool node takes a median 0.69-0.72 s and an HTTP request
  node to the same origin 0.03-0.05 s, but the HTTP reply is a string, so passing its
  fields on needs a code node (median 0.15 s). The net saving is about 0.5 s per exchange;
  the owner's one-package plan dropped it (C3: it needs a new code node, and the Run
  capability and the image files children read would have to reach an HTTP node). D17
  stands; the faster route, if wanted, is the plan's C4 (internal routing), proposed for
  P8. The recorded alternative: HTTP request nodes are about 0.5 s faster per app
  call and would bring the typical times to 2.7 s, model time + 3.8 s and model time +
  4.4 s. Registration refuses a Manager that passes the Run capability outside the app's
  private tools, and one whose secret variable is unset ([MCP guidance](../../mcp.md)),
  so they need the Run capability allowed in the request body, for the Manager only, and
  the app token held as a secret variable of the Manager. Reference images reach
  children through an MCP node today; how they would travel is still open.
- **D18. Acceptance evidence.** Step budgets and overhead are checked on 5 journeys with
  Fake specialists for every Manager revision; targets and cost on 3 real-provider
  journeys per release candidate.
- **D19. Long waits, retention and restarts.**
  - After 20 s without a visible change the progress line says the step is taking longer
    than usual.
  - A step pauses with the reason shown when one of its specialist calls runs too long:
    5 minutes for generating a picture, 3 minutes for any other call. These two limits
    guard against stuck work; they are not targets. An administrator can change each in
    Application settings → Runs without a release, and 0 turns one off (owner,
    2026-12-13).
  - A step stopped at its limit is retried on Continue only while its retry allowance
    lasts. For pictures the allowance is 0 by default, so a stopped picture is not
    retried; an administrator can raise it in Administration → Booklets → retry
    defaults, for booklets created afterwards (owner, 2026-12-13).
  - A picture that was drawn but could not be stored (its download link expired or the
    store refused it) is a different case from a stopped step, and it is drawn again
    (owner, 2026-12-19: "Continue should grant retry itself"). Continue grants one more
    attempt to a failed step that was not stopped at its limit, once its allowance is used;
    for a lost picture the app also draws it again by itself when the Manager sends the
    same preparation again. The redraw is one more picture call against the booklet's
    picture-call limit and changes nothing the creator pays. See
    [stopped steps](../../runs.md#stopped-steps).
  - A Run that ended at its own step budget is continued by the server without a press.
    When 4 Runs in a row have each ended there, the creator presses Continue (owner,
    2026-12-19). Amended 2026-12-20 (owner decision, "the rule of thumb is not to waste
    paid work"): the server does this also when the page is closed, within the same limit
    of 4. See [stopped steps](../../runs.md#stopped-steps).
  - Timing records are kept 30 days.
  - A deployment restart resumes a run within 30 s.
- **D20. The targets hold while 3 booklets are active at once on staging.** This sets
  the load the targets are measured under; it does not cap how many people can work on
  their booklets. For example, Ana answers a question in her booklet while Ben's
  manuscript is being written and Cara's picture is being generated. Ana still sees her
  next question within 3.5 s typical, not after the worker has finished with Ben's and
  Cara's steps; today the AI worker handles one job per cycle, so she would queue behind
  them. How many booklets an environment can serve at once is a separate capacity limit,
  set by worker count, Dify workers and provider rate limits.
- **D21. A small overshoot of a booklet's cost limit is accepted for speed** (owner,
  2026-12-14). Limits are checked against counters kept on the production, not by
  aggregating usage records inside each call. Text and picture call counts change in
  the same write as the dispatch they count, so those limits stay exact. A call's cost,
  its step and its elapsed time are known from records the worker and Dify write, so
  those totals are read again after each reply, and the cost, step and time limits may
  be passed by that booklet's calls in flight when they are read (wording amended
  2026-12-16 to match the implementation; owner instruction in the #64 session). Settlement and the purchase, credit and entitlement contracts are unchanged. An overshoot does not change what the creator pays.
- **D22. The Manager alone decides what to ask, when and in which order** (owner,
  2026-12-14). The app holds no questioning policy: it neither collects answers ahead of
  the Manager (for example the audience on the start form) nor names the questions due.
  The audience may come from the first message or from later context. Since 2026-12-23 the
  Manager must ask for the child's age before paid story work when it is missing
  ([ADR 0002](../../decisions/0002-child-safety-policy.md); enforced by the app since 2027-01-01, see the boundary below). A change
  to what is asked, or its order, is a Manager package change, never an app change. The
  app stores the brief's audience as the plain value "Not stated" when the start gave
  none; that is data the Manager reads, not a marker that decides a question.
  **Amended 2026-12-31 (Uniwares-LTD/unitale#453, owner chose Option A):** once the creator
  selects `"finish"` (_"Make the rest without asking me"_) at a `story`, `style`, or
  `characters` checkpoint, the app stores it for the whole book (`checkpoint.finish`) and
  refuses later `story`/`style`/`characters` checkpoints and multi-sample `styles` parts
  until the creator starts a later change (which clears `checkpoint.finish`). That carries
  out the creator's own command, like Continue; the app still does not decide what to ask.
  **Boundary, 2026-12-31 (owner, Uniwares-LTD/unitale#455):** the Manager decides what to ask,
  when and in which order, and chooses the next step. The app owns saved facts and enforces only
  these named limits on questions and story work: the creator's finish choice, and the child's
  age. The Manager asks for the age; the app refuses paid story work until the creator
  has given an age or a clear description of the child, or has answered the question
  ([plan](child-age-plan.md)). After a creator's change, the app
  names what is out of date and the next step; the Manager sends it. Adding a limit to this list
  needs the owner's decision. The facts are worked out from the saved records, not kept as a
  second copy. Built so far: the finish choice, and the next revision when work was made from an
  older version (`reviseNext`). The age limit is live on staging since
  2027-01-01; its refusal also states the question, an exception the owner approved for this one
  rule. Not built: naming every next step after a change. See
  [PRD R05](prd.md#r05--orchestration-and-human-decisions) and the
  [authoring rules](workflow-package/README.md#authoring-rules-from-staging-acceptance).
- **D23. A suspension or cancellation does not stop a Run at once** (owner, 2026-12-14).
  The book need not stop mid-turn. The change sets a flag on the production; the next
  exchange reads the production anyway, or writes it under a condition, and stops the
  Run there. No turn checks the account or the credits. The Run capability's expiry
  still holds, and the purchase, credit and entitlement contracts are unchanged.

## Requirements (accepted)

- **R1. Targets** (D2). Every interaction meets its typical and worst time, measured on a
  staging journey from idea to finished booklet.
- **R2. Model time dominates generation.** In a generation step, time beyond the
  specialists' and reviewers' model time stays within the table's allowance.
- **R3. Decisions only where judgement is needed** (D6). The Manager model is called only
  to choose what to make next, what to ask the creator, when a version is final, how to
  respond to a failed or inconclusive review, and when to complete. A conversation round
  makes one Manager decision.
- **R4. No redundant steps** (D6). Every Dify node execution and every app call in a
  round is needed for that round's result. There is no separate turn to:
  - send registered work;
  - read back a result the app already holds;
  - write a checkpoint before or after an action;
  - fetch context that the previous reply could have carried.
- **R5. One exchange per Manager turn** (D7, D8). One Dify-to-app request carries every
  action of the turn, and the reply holds each action's outcome and everything the next
  decision needs. The app runs the independent reads and writes in parallel.
- **R6. Bookkeeping off the reply path** (D6, D9). A write that the next creator-visible
  result does not depend on runs alongside or after the reply. It stays durable: no
  record is lost, a failed write is retried, and a step that depends on it waits for it.
  If it still fails, only the dependent steps stop, and the creator sees why.
- **R7. Reviews** (D3, D4, D5).
  - Each final version of an artifact is reviewed once, before it is shown as final or
    used by a later step; prepared image requests follow the image-check setting instead.
  - A conversation round never starts a review.
  - A booklet setting chooses one or two image checks; two run in parallel.
- **R8. Manager model in administration** (D10). Administration chooses the model for
  routine Manager decisions, starting with a faster one than today's.
- **R9. Passive instrumentation** (D11). The app records, in the background:
  - per round: action received, Run started, each Manager decision, result visible;
  - per call: the app time and its phases.

  Recording never runs on the reply path, and a failure to record is ignored.

- **R10. Existing guarantees hold.** The app still verifies evidence authenticity and
  integrity, fences, spending and limit gates, and never replays unknown paid work.
  One exception, accepted on 2026-12-12: a step the worker stopped for taking too long
  (D19) counts as failed and may be retried at once, although its first specialist call
  cannot be stopped and may still finish. That result is never used, the platform bears
  its cost, and the [plan](responsiveness-plan.md#7-page-experience-and-long-waits)
  records each case.
  A second exception, accepted on 2026-12-20: a result is trusted only through its observed
  native execution, except Fake results and the app-computed picture preparation. The app
  computes a picture's Prepare itself inside the exchange that dispatches it (pure code, no model or provider
  call; the package's own check is ported and a parity test compares both). Its work row is succeeded
  with its result, no observation, no usage record and the call origin `app-prepare`; the
  trust check accepts that origin for an `image-executor` `prepare` row only. The Generate
  child still runs its own checks, including the attached original files. The Prepare's
  own check of the originals' Dify file IDs is not repeated: the app attaches each original
  itself, so the Manager cannot cause a mismatch, and a store failure is refused when the
  exchange attaches the originals to the Generate reply.
  Speed comes from removing and merging steps, not from dropping these checks.

## Strengthenings (accepted)

Accepted by the product owner on 2026-12-11. None of these loosens a target. Where one
narrows earlier wording, its line says so. Numbers marked "derived" come from the measured node costs, not from a
measured round.

### Targets

| #   | Change                                                                                                                                                                                | Typical | Worst |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| 1   | Tighter: the creator's own message or choice is in the transcript and the page shows it is working                                                                                    | 0.1 s   | 0.5 s |
| 2   | Clearer: from the press to the first words of the next question or reply, with its answer controls usable. Starting or resuming the Run and delivery to the page are inside this time | 3.5 s   | 5 s   |
| 5   | Clearer: from the creator's action, and from each later change of work, to a line naming the current work ("Writing the manuscript…", "Picture 2 of 4")                               | 2 s     | 3 s   |
| 6   | Clearer: from the last artifact or progress change appearing to the result, pause reason or failure showing, with its next control usable                                             | 2 s     | 5 s   |
| 7   | New: open or return to a book, from the library to transcript, latest turn and current status                                                                                         | 1 s     | 2 s   |
| 8   | New: a picture in a visible turn is rendered; its fixed-size placeholder appears with the turn                                                                                        | 1 s     | 2 s   |
| 9   | New: an open book page shows a new turn, progress change, pause or finish after the app records it                                                                                    | 0.5 s   | 1 s   |

- **Conversation rounds.** The first message of a new book, Continue, Retry, approving
  and asking for a change are conversation rounds under row 2.
- **One accepted wait outside the 0.25 s poll rule** (recorded 2026-12-20): confirming a
  change typed at a question waits for the Run it interrupts to end, checking every
  0.5 s for up to 25 s, and then tells the creator the change is saved and to try again.
  The page shows the confirmation as pending for that time.
- **Rounds that start a Run** add the Run's first exchange: they are judged against about
  4.1 s typical and 5 s worst (accepted 2026-12-11, confirmed 2026-12-12).
- **Answering inside an active Run** is judged against about 5.4 s typical, with no worst
  time (accepted 2026-12-13): the question's resume on Dify takes 2.5 s at the median and
  up to about 9 s, and the app cannot shorten it.
- **Rows 3 and 4**, a clarification: the clock starts at the creator's action,
  or at the previous visible result when one step follows another in the same run. The
  clarification does not change the allowances.
- **No animation in the way.** A reveal animation may not delay the answer controls.

### Budgets inside the targets

| Budget                                                                      | Typical        | Worst | Basis                                                            |
| --------------------------------------------------------------------------- | -------------- | ----- | ---------------------------------------------------------------- |
| One Manager decision                                                        | 1 s            | 2 s   | Needs the faster model (D10); 1.9 s today                        |
| App time for one exchange, excluding a bounded wait for a specialist result | 0.3 s          | 0.8 s | About 20 database round trips at 14 ms; 0.6-2.9 s per call today |
| Any fixed sleep or poll on a creator-visible path                           | 0.25 s at most |       | 2 s and 5 s waits today                                          |

| Interaction (derived)                 | Manager decisions | App exchanges | Dify node executions |
| ------------------------------------- | ----------------- | ------------- | -------------------- |
| Conversation round                    | 1                 | 1             | 5                    |
| Text step whose review passes         | 1                 | 3             | 15                   |
| Image step with one check that passes | 1                 | 4             | 20                   |

- A further decision is allowed only after a failed or inconclusive review, or a refused
  decision.
- The baseline turn used 16-23 node executions and five app calls.

Derived time from the creator's action to the visible result, model time excluded:

| Case                     | Faster model, MCP nodes (chosen) | Today's model, MCP nodes | Faster model, HTTP nodes (D17 alternative) | Target typical / worst |
| ------------------------ | -------------------------------- | ------------------------ | ------------------------------------------ | ---------------------- |
| Conversation round       | 3.2 s                            | 4.1 s                    | 2.7 s                                      | 3.5 s / 5 s            |
| Text step, review passes | 5.3 s                            | 6.2 s                    | 3.8 s                                      | 5.5 s / 8 s            |
| Image step, one check    | 6.4 s                            | 7.3 s                    | 4.4 s                                      | 6.5 s / 10 s           |

- **Assumptions:**
  - Run start or resume 0.3 s once the fixed waits are gone (2 s today);
  - a decision of 1 s on the faster model, 1.9 s today;
  - 0.3 s of app time per exchange, plus 0.1 s transport for an HTTP node or 0.6 s for an
    MCP node;
  - other Dify nodes 0.5 s for a round, 0.8 s for a text step and 1 s for an image step;
  - delivery to the page 0.5 s;
  - child workflow start-up was not measured and is not included here; the
    [loop probe](#loop-probe-2026-12-12) measured it later at 0.12 s.
- **What depends on what.**
  - Every row needs the fixed waits removed (S1).
  - The typical targets need the faster model (D16); today's model stays inside the
    worst times.
  - The margins are 0.1-0.3 s. Child workflow start-up, measured later by the loop probe, must fit in
    them or be found elsewhere, for example by merging exchanges or removing code nodes.

### Definitions

- **Typical and worst.** The median and the 95th percentile. Below 20 samples, worst is
  the maximum. No outlier is dropped. A round is excluded only for a recorded provider
  incident, and excluded rounds are listed. This exclusion and the separate cold report
  narrow the sample of accepted R1.
- **Sample.** Staging, real providers, at least 3 complete booklets and 30 samples per
  row. The first round after a deployment or 10 idle minutes is reported separately as
  cold.
- **Timestamps.** Start and stop are the browser's, reported by the page in the
  background. The app, the worker and Dify add the segments between.
- **Model time.** The elapsed time of the LLM and image nodes inside a specialist or
  reviewer child workflow, one successful attempt each. Retries, the child's other nodes
  and its start-up are overhead. A Manager decision is overhead, with its own budget.
- **Model ceilings.** Specialist model time is reported against a ceiling so a slow
  model stays visible. The ceilings are set from the first measured journeys.

### Requirements

- **S1. No fixed waits.** No start, resume, progress or finish path contains a fixed
  sleep or poll over the budget. Accepting Send or Continue starts or resumes the Run at
  once. The result, pause or failure is shown before the Run's node trace is recorded.
- **S2. Shown from the exchange.** A question, reply or progress line is shown from the
  record the turn's exchange writes. It never waits for the AI worker, a Dify pause
  event, a form fetch or the end of the Run.
- **S3. Reviews follow without a decision** (D3, D4).
  - When a specialist returns a final version, the exchange saves it and names its
    review as the next step.
  - The review's exchange records the assessment and, on a pass, the acceptance.
  - The Manager decides again only after a failed or inconclusive review.
- **S4. What an exchange is** (D7, D8).
  - A decision returns an ordered list of app actions and at most one Dify-side step: a
    specialist, a question, a wait or a pause.
  - The app checks the decision, runs the actions in order and stops at the first
    refusal (D13).
  - The reply holds each action's outcome, the first refusal with its reason, the
    context for the next decision and one directive naming what Dify does next.
- **S5. Repeat safety.**
  - The record writes of an exchange commit together or not at all (D13).
  - Resending the same exchange returns the stored reply without running anything
    again.
  - A paid dispatch is authorized at most once per call.
- **S6. Caching limits.**
  - Unchanging configuration is cached by its revision.
  - Run, cancellation, entitlement and workflow state are re-read by every exchange that
    writes.
  - Call, spending and execution limits are recomputed for every paid dispatch.
- **S7. Nothing unchecked is shown as final.**
  - A final artifact appears only after its checks pass; with two image checks, a
    picture appears only after both. A discarded picture is never shown.
  - A review shows inside its artifact's stage ("Checking the outline…"), and the stage
    indicator never moves backwards.
- **S8. Pauses and failures explain themselves.** Every pause or failure shows:
  - what stopped, in the creator's words;
  - that earlier work is saved;
  - whether anything was charged;
  - one next action.

  Today the page says only "This conversation has stopped."

- **S9. Long waits.** Text steps name the artifact and image steps show "Picture N of
  M". The creator can scroll, read and type throughout. The page never waits silently.
- **S10. Timing records** (D11).
  - One summary record per round: its row, segment durations, decision and node counts.
  - Records hold identifiers, names and durations only, never content.
  - They are never written as run stage events or usage records, which count against a
    booklet's limits.
- **S11. Regression protection.** A daily report lists rounds over their worst target.
  The transport probe runs after each staging release. A missed target is reported and
  never blocks a reply.
- **S12. Cost.**
  - A finished booklet uses at most 1 Manager decision per specialist call whose review
    passes, 1 per conversation round and 1 to complete. A failed or inconclusive review
    and a refused decision each allow 1 more.
  - Manager cost per finished booklet is measured before and after.
  - The plan restates the Manager turn limit, the text and image call limits, the
    spending ceiling and the retry defaults for the new shape.
- **S13. Restarts.** A deployment restart mid-run resumes without creator action and
  never replays paid work.

## Measured baseline (2026-12-11)

Staging run `09d3d823` (release `97eb869`, Manager revision 29) re-reviewed the outline,
wrote, reviewed and accepted the manuscript, and created the style. It ran 20 Manager
turns in 311 s and 352 Dify node executions. Sixteen turns began with a Manager decision;
the other four sent work registered the turn before, without a decision.

| Where the time went                                 | Calls | Seconds | Share |
| --------------------------------------------------- | ----- | ------- | ----- |
| App tool time inside the app                        | 104   | 172     | 55%   |
| Dify-to-app transport around those calls            | 104   | ~61     | 20%   |
| Manager decisions (model)                           | 16    | 30.5    | 10%   |
| Specialists (model): two reviews, manuscript, style | 4     | 14      | 4%    |
| Code nodes and Dify gaps                            | ~200  | ~34     | 11%   |

Inside the app's 172 s:

- **Access checks:** every call re-checks access and Run scope, 0.57 s × 104 calls.
- **Policy reads:** every full context re-reads the immutable policy row, 1.15 s × 20.
- **Totals:** cost and bound totals are recomputed from history, about 0.8 s × 20.
- **Checkpoints:** the before and after writes cost about 0.55 s each in the app.
- **Actions:** begin_work, save_revision and the record tools cost 2.3-2.9 s each.

The database answers a ping in 14 ms, so these costs come from many round trips per
call, not from a slow database.

Only 3 of the 20 turns made a creative choice: review the outline again, write the
manuscript, create the style. The other 17 turns were fixed steps:

- send registered work;
- read a result;
- save a revision;
- register a review;
- record its assessment;
- accept;
- register an artifact slot;
- one refused request.

Each turn runs 16 Dify nodes, five of them app calls; a dispatch turn ran 23, and the package tests allow at most 24.

Other measured points:

- **Run start:** Continue to Dify Run start took 2 s. The first decision finished 9 s
  after Continue.
- **Finish:** Dify finished at 02:45:07. The AI worker started its terminal trace pass at
  02:46:31 and settled the Run at 02:47:44, 0.21 s per node. The creator saw the result
  157 s after Dify finished. The 84 s before the trace pass started, explained by
  checkpoint 1 from the attempt's diagnostics and the worker code: the job's last
  deferral set its next attempt to 02:46:30.95, `pollSeconds` (5 s on staging) after a
  stream attempt that ended about 79 s after Dify finished. That attempt was following
  the run through a reconnected events stream; its only bound is the 120 s request
  deadline. That the stream received neither `workflow_finished` nor a close is
  inferred: a received finish would have ended the attempt without the deferral, and the
  records are consistent with the stream running to its deadline. The
  attempt then deferred as a running job, and the next claim found the run finished and
  began the trace pass. Checkpoint 2a removes this wait.
- **Fixed waits on the path** (from the code, 2026-12-11):
  - the AI worker starts every Run, handles one job per cycle, then sleeps 2 s
    (`scripts/ai-worker.ts`);
  - it revisits a running job every 5 s (`pollSeconds`);
  - the book page polls every 2 s (`book-conversation.tsx`);
  - a question can be answered only after the worker records the Dify pause and the
    book page, reading the conversation, fetches its form;
  - a reply is revealed two words per 90 ms, and the answer controls stay disabled until
    the reveal ends or the creator presses a key or the pointer (`prose-reveal.ts`).
- **No conversation round was measured.** The baseline run was a generation run; the
  round budget under [Budgets inside the targets](#budgets-inside-the-targets) is built from
  the measured node costs.
- **Transport:** every Dify MCP tool call is three HTTP requests to the app: `initialize`,
  the `initialized` notification, then `tools/call`. The app serves the two handshake
  requests in 59 ms, but they delay each call by 194 ms (median of 104 calls, 220 ms at
  the 90th percentile). The remaining ~0.4 s of the 0.6 s per call is inside Dify, before
  the first request and after the reply.
- **Node types** (transport probe, 30 runs, same read-only tool, near-zero app time):

  | Dify node                                     | Median | Max    |
  | --------------------------------------------- | ------ | ------ |
  | MCP tool node                                 | 598 ms | 704 ms |
  | HTTP request node, one stateless `tools/call` | 96 ms  | 209 ms |
  | Python code node                              | 123 ms | 169 ms |

  The app accepts a single `tools/call` without the handshake. An HTTP request node
  saves about 0.5 s per app call, and every code node costs about 0.12 s.

## Transport probe

The probe (D12) is a staging Dify app, "Unitale transport probe [staging]", that calls
the read-only `get_server_info_v1` tool through an MCP tool node and through an HTTP
request node, then checks both answers in a code node. It makes no model calls and
changes no data. The management key and the MCP client token are read from the protected
files under `~/.config/unitale/unitale/staging`; the token is stored only as a Dify
secret variable. That folder holds the Dify keys only; the diagnostic access key and
sign-in files are in a separate folder, `~/.config/unitale/staging`.

- Create the app or update its draft: `node scripts/dify-transport-probe.mjs --create`
- Run it N times and print medians: `node scripts/dify-transport-probe.mjs --run 30`

## Loop probe (2026-12-12)

Checkpoint 0 of the [plan](responsiveness-plan.md#0-probe-on-staging-dify). Two staging
Dify apps, "Unitale loop probe [staging]" and its child "Unitale loop probe child
[staging]", built by `node scripts/dify/loop-probe.mjs --create`. The parent is a
skeleton of the 0.4.0 loop: `turn` → `exchange` (the read-only `get_server_info_v1`
MCP tool) → `route` (if-else on the tool's top-level `catalogVersion` variable) → one
branch → `store`. No model calls and no booklet data. Draft runs through the console
API, 20 runs of two iterations per branch; times are event receipt times on the
operator's machine, median and maximum of the second iteration.

| Measure                                                              | Median | Max    | Command                   |
| -------------------------------------------------------------------- | ------ | ------ | ------------------------- |
| Iteration, pass-through branch (store to store)                      | 1.15 s | 1.31 s | `--run pass 20`           |
| Iteration, child branch                                              | 1.79 s | 2.24 s | `--run child 20`          |
| Iteration, question branch, without the time the question stood open | 1.59 s | 2.07 s | `--run ask 20`            |
| MCP tool node (`exchange`), near-zero app time                       | 0.82 s | 1.06 s | all branches              |
| `turn`, `route` and `store` together (iteration minus the exchange)  | 0.33 s | n/a    | `--run pass 20`           |
| Child tool node, child doing no work                                 | 0.62 s | 0.82 s | `--run child 20`          |
| Child workflow start-up (tool node minus the child run's own time)   | 0.12 s | 0.23 s | `--run child 20`          |
| Question: form submitted to the next node's start                    | 2.48 s | 8.83 s | `--run ask 20` (38 of 40) |
| of which the submit call returns                                     | 0.75 s | 2.70 s | `--run ask 20`            |

- **What these figures leave out.** The loop-node row is the median iteration minus the
  median exchange, so it has no maximum of its own. Two of the 40 answers had no timed
  resume and are not counted; why is not known, so they may have been fast or slow.
  After a second answer, the snapshot could repeat the first iteration's `store` start,
  so an answer could have been timed too short, never too long. 8.83 s is therefore the
  worst timed answer, not a bound. All figures come from the first version of the script.
  The committed script times only a `store` execution it has not seen, reports any answer
  it could not time, and prints the median and maximum of the per-run iteration minus
  exchange (which on the child branch includes the child call, and on the question branch
  the resume). Re-run with it on 2026-12-12 (`--run ask 20`): form submitted to the
  next node's start 2.60 s median and 8.27 s worst timed answer, 32 of 40 answers timed
  and 8 not; the submit call 1.23 s median, 5.37 s maximum; iteration minus exchange
  0.63 s median (it includes the resume). The re-run confirms the first figures; the
  tables keep them.
- **Routing.** The if-else routes on the MCP tool's top-level variable, with no code
  node; all 60 runs took the intended branch.
- **Question resume.** Not instant: about 1.7 s passes after the submit call returns
  before the next node starts, and one timed answer in 38 took over 8 s. A reconnect to the
  run's events (`include_state_snapshot=true`) made just after the submit can still
  report the old pause with the answered form; a follower must skip a pause whose form
  it already answered (`continue_on_pause=true` keeps the stream open past it).
- **Stop with a running child** (`--stop 2`): the parent run ends `stopped`; its
  child node is recorded `failed` with "Aborted: User requested stop" at once and
  stays so. The child run carries on and `succeeded` 7-12 s after the stop, with
  0 tokens. It is found by listing the child app's runs with
  `triggered_from=debugging` (it inherits the parent's trigger type) and matching the
  marker in each run's inputs.
- **Node start time.** `node_started` carries `created_at`, Dify's start time in whole
  seconds. Staging Dify's clock was about 5 s ahead of the operator's machine. A
  reconnect with `include_state_snapshot=true` repeats the running child's
  `node_started` with the same execution ID and `created_at`.
- **Catalog refresh and workflow tool resync** both have console API calls; see
  [MCP guidance](../../mcp.md#add-and-update-tools).

### Derived rows recomputed with the probe figures

Same method as [Budgets inside the targets](#budgets-inside-the-targets), faster model,
MCP nodes, model and specialist work excluded: 1 s per decision, 0.3 s app time plus
0.82 s transport per exchange, 0.33 s of loop nodes per iteration, 0.62 s per child
call, 0.3 s Run start, 0.5 s delivery. A text step counts 3 exchanges, 3 loop
iterations and 2 child calls; an image step 4, 4 and 3. A round that starts a Run counts
the Run start, 2 exchanges and the loop nodes of one iteration plus a second `turn`
(0.44 s, of which 0.11 s for the second `turn` is assumed, not measured). An answer
inside a Run resumes in 2.48 s (8.83 s worst timed answer) instead of 0.3 s.

| Case                                    | Before the probe | With the probe figures | Target typical / worst |
| --------------------------------------- | ---------------- | ---------------------- | ---------------------- |
| Conversation round, answer inside a Run | 3.2 s            | about 5.4 s            | 3.5 s / 5 s            |
| Conversation round that starts a Run    | 4.1 s            | about 4.5 s            | 4.1 s / 5 s (accepted) |
| Text step, review passes                | 5.3 s            | about 7.4 s            | 5.5 s / 8 s            |
| Image step, one check, Prepare included | 6.4 s            | about 9.5 s            | 6.5 s / 10 s           |

**Implemented afterwards (#64, 2026-12-20, released with `6bdc551d`):** the app computes a picture's Prepare itself
inside the exchange that dispatches it, so an image step with its review counts 3 exchanges, 3 loop
iterations and 2 child calls, not 4, 4 and 3 (the picture alone, up to its stored original and
the dispatched review, goes from 3 exchanges and 2 child calls to 2 and 1), and the Prepare's Dify run is gone. On the
figures above that is about 2.1 s (one exchange, one iteration, one child call); the
study behind the change estimated about 5 s a picture from staging timings. Neither is
measured after the change. The table rows above are the figures before it.

**Built afterwards, unpublished (#64 package review K9-K11, 2026-12-20; derived, not measured):**
a decision may now prepare two to four pictures, so each picture after the first needs no
Manager decision of its own and starts in the exchange that accepts the one before (saving
about 1 s a picture with the faster model, 2.1 s with Strong, plus the exchange and loop
iteration that carried that decision). One result that saves several texts is reviewed in
one reviewer call of up to four items instead of one call each (one child call, about 0.62 s,
saved per further item; the reviewer's model time per call is not measured). The page
references the app adds (K10) add image-input tokens to each page's Generate, not calls.

The table uses the 1 s decision of a faster model. The setting ships as Strong, with a
measured 2.1 s decision, which adds 1.1 s to each row; the plan's
[shipped strong model view](responsiveness-plan.md#shipped-strong-model-view) gives
those figures and the worst-case targets they miss.

The typical targets of rows 2-4 are missed; the question resume alone puts the
answer-inside-a-Run round over its worst time. Removing every loop node of that round
(0.33 s) still leaves about 5.1 s, so the plan's first lever cannot recover it. D17's
recorded alternative, HTTP request nodes, would save about 0.7 s per exchange and bring
the round to about 4.7 s, inside the worst time but over the typical one; it does not
change the resume itself. These figures were measured from the
operator's machine over the internet, so the app's worker, next to Dify, may see a
shorter submit call. The plan's [decided response](responsiveness-plan.md#if-a-figure-misses)
applies; see its [shipped strong model view](responsiveness-plan.md#shipped-strong-model-view) for the outcome.

## For planning

Found by the review; the [implementation plan](responsiveness-plan.md) settles each.

- **Unverified Dify behaviour.** Extend the probe before the plan depends on any of:
  - parallel branches inside a loop;
  - only if the D17 alternative is taken: routing on an HTTP reply without a code node,
    and the HTTP node time limit, body size and failure branch;
  - Human Input resume time (measured by the loop probe: 2.48 s median, 8.83 s worst
    timed answer);
  - whether paused time counts toward Dify's 1,200 s Run limit.
- **Permissive image review (D15).** The Quality Reviewer's image criteria separate
  blocking errors from recorded limitations; the plan names the blocking ones.
- **Two image checks in parallel.** They fit best inside the reviewer's child workflow,
  or as one call that covers both.
- **Turn limit.** At 5 node executions, about 100 conversation rounds fit Dify's 500-step
  limit; today's 16-23 per turn fit 21-31, and Dify's `loop_count` was 20 for revision 29 and is 71 from Manager package 0.4.0 (the app's own Manager turn limit defaults to 200). Each avoided
  Continue avoids a new Run.
- **App checks that assume the old rules.** These need changing for D5:
  - the preflight fact in the context;
  - the correction rules a regenerated picture would hit;
  - the stage lock set when an image call is sent.

  Producer and evidence binding, assessment binding, revalidation and manifest checks
  must not change.

- **Exchange limits.** Request and reply size limits and the time limit are set for the
  exchange; today's 10 s tool limit leaves about 3 s for an action after a 7 s result wait.
- **Review stage on the page.** Reviewer work maps to the last stage ("Reviewing your
  book…") today; per-artifact reviews need their own wording (S7).
- **Product requirement update.** D3-D5 change how [PRD R10](prd.md#r10--quality)
  reads: the image-request review becomes optional and no longer gates the image call.
  The PRD, [workflow design](workflow-design.md) and
  [first-package specification](workflow-package-spec.md) point here; their wording is
  reconciled with the plan.
- **Out of scope here.** A control to stop a running step.
