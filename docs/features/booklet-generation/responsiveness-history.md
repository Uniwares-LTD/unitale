# Booklet responsiveness: history of the build

Historical record of issue #64's build, moved out of the
[implementation plan](responsiveness-plan.md) so that the plan keeps current guidance
only. Nothing here is a rule for new work. The plan's
[status table](responsiveness-plan.md#status-and-resume) is the current state; each diary
entry below was true on its date, and forward-looking lines in it ("Next:", "not yet
reviewed", "no implementation has started") were later overtaken by the entries after
it and by that table.

## Progress diary

- 2026-12-17: the owner approved the four P3 pause messages drafted in the plan
  (refused step, no progress, picture not kept, the same step keeps stopping); they are
  built as written.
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
  The [pass rule](responsiveness-plan.md#gono-go-pass-rule) and `responsiveness.report` use the new target.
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
- 2026-12-13, owner decisions and plan revision (branch `task/64-cp2b-page`, before any
  2b code). The owner decided that targets are goals and that only guards against
  stuck work stop a Run; kept the step limits at 5 and 3 minutes, changeable in
  Administration; asked that agents do not stop for context compaction; and runs the
  remaining checkpoints with Opus agents. Recorded in
  [Targets and time limits](responsiveness-plan.md#targets-and-time-limits), the rules for unattended work
  and D19. Four read-only code surveys then checked checkpoints 2b, 3, 4, 6 and 7
  against the code after 2a; their findings are the "Details settled on 2026-12-13"
  blocks and the rewritten 2b section. No commitment or accepted decision changed.
  Owner-visible consequence recorded in checkpoint 7: staging's policy gives pictures
  no retries, so a stopped picture is not retried there. The plan's fingerprint
  changed with this revision; the handoff holds the new value. Next: checkpoint 2b.
- 2026-12-13, two more owner decisions. Picture retries stay configurable in
  Administration (the policy's `retryDefaults.paidImage`, already editable under
  Booklets) with the default 0, so a stopped picture is retried only after an
  administrator raises it; checkpoint 7 makes the help text and guides say so. The
  go/no-go pass rule is kept as it is. The plan's fingerprint changed again; the
  handoff holds the new value.
- 2026-12-13, checkpoint 2b done: branch `task/64-cp2b-page`, PR #133 (stacked on
  #132), reviewed head `bc43f59`. Checks on `bc43f59`: `tsc`, eslint on the changed
  files, booklet-mcp, booklet-application, booklet-compat, ai-worker, ai-jobs, runs and
  responsiveness (180 of 180), `npm run build`, and the booklet browser checks on a
  fresh fixture (conversation 3 of 3 with the reveal required, new-version credits,
  conversation matrix, start recovery), and `test:accounts` 485 of 485 with
  `PYTHONUTF8=1`. On an uncommitted tree before `5393dbf`: unit tests, `check:docs`,
  `check:i18n` and `check:skills`. Two review rounds, neither blocking; round 1's
  items are fixed in `bc43f59`. Left for checkpoint 7's page work: after a long poll
  reports a change and the read fails, fall back to the 2 s poll instead of retrying
  each second. Open for the owner: the charge-failure text says "Press Continue",
  which works only after Administration resolves the settlement. Next:
  `task/64-cp3-exchange`.
- 2026-12-13, owner decision: several independent questions in one round are built in
  checkpoint 4, at most 4 per turn, with the approved "Question 2 of 3" wording; a late
  reply on Continue goes to the Manager, which decides what to ask again. A style
  choice or an approval still stands alone (the recommendation, not contested). Recorded
  in checkpoint 4 and under Creator wording.
- 2026-12-13, checkpoint 3 done: branch `task/64-cp3-exchange`, PR #134 (stacked on #133),
  reviewed head `6283079`. Checks on `6283079`: `tsc`, eslint on the changed files,
  `test:booklet-compat` 102 of 102 (142 guard calls compared with revision 29's frozen
  code), `test:accounts` 501 of 501 alone with `PYTHONUTF8=1`, and `check:docs`; on
  `c7965fd`: `npm run build` and unit tests (164 pass, 0 fail). Two review rounds: round 1
  (on `c7965fd`) found nothing blocking; its fixes (refusals recorded as revision 29's
  `consume` records them, a strict human-answer read, `service` limited to the
  specialists, the reply bounded by `responseBytes`, plain-JSON outcomes, docs notes)
  are in `6283079`, and round 2 found nothing blocking. **Missed figure:** a
  three-action exchange makes 33 database round trips against 20; the miss table's
  step was taken (68 → 33) and the median is about 82 ms, under the 0.8 s halt line.
  Step 6's sizes are derived from the app's caps and the local suite, because the
  baseline run's sizes were never recorded; stage 1 measures them. Left for checkpoint
  4: the stale one-line comment above `guardPending`; refusals the exchange adds itself
  (S4 order, a non-specialist `service`) are not counted by the guard's repeat check
  (the idle backstop stops them); no test runs revision 29's `consume` against the
  port's. The lint error in `booklet-mcp.test.ts:39` is the same on `main`. Next:
  `task/64-cp4-manager`.
- 2026-12-13, checkpoint 4 done: branch `task/64-cp4-manager`, PR #135 (stacked on #134),
  reviewed head `e988b3c`, two review rounds (round 2 clean). Package 0.4.0's loop, prompt (17,373
  characters, now the cap), exchange inputs and reply, the `manager-model` setting
  and its card, and several questions in one round (stepper with Back, one `answers`
  reply, at most 4). Because 0.4.0 has no reads, the decision context carries the
  brief, bounded contents, the latest work result and the latest picture settings.
  Decision replays used **579 of the 800** calls: today's model (`gpt-6-luna`,
  reasoning low) gives 60 of 62 acceptable answers with none unsafe in two rounds on
  the final prompt (96.8%, median 2.1 and 2.2 s); no fast candidate passed (best
  fast: 34 of 62, 3 unsafe), so both decide nodes keep today's model and the setting
  ships as Strong, as the miss table decides. Five corpus labels were corrected after
  reading replay answers; their notes say why. Checks: `tsc`, eslint on the changed
  files, unit tests, `test:booklet-compat` 113 of 113, `test:accounts` 519 of 519
  (and 117 of 117 for the loop, exchange, MCP, AI-modes and application suites after
  review round 1), `npm run build`, `check:docs`, `check:i18n`, and
  `tests/integration/booklet-stepper-browser.js` in English and Arabic at 390 px and
  desktop. Review round 1 found two blocking items, both fixed: several long answers
  could pass the 4,000-character raw response cap after the reply was held (now
  refused before, `too-long`), and the image step lacked its with-children journey
  (added: 1 decision, 4 exchanges, 20 nodes). The two-check journeys are checkpoint
  6's, where the two checks are built and its details test them in this simulator.
  A failing review has no Fake variant, because the Fake reviewer always passes.
  Left as notes: earlier answers in the stepper are not leave-guarded (leaving sends
  nothing, as decided); `production`, `creativeConfig`, `sourceSubjects` and
  `imageSettings` are bounded by their own schemas and the reply by `responseBytes`,
  not by the 48 KiB contents bound. Open for the owner: confirm the five relabelled
  contexts; on the labels as first committed today's model scores 57 of 62 with 3 unsafe.
  Next: `task/64-cp6-image-checks`.
- **Checkpoint 6 (2026-12-13):** branch `task/64-cp6-image-checks`, PR #136 (stacked
  on #135), head `6b30448`. `imageChecks` (1 or 2, missing as 1) is a policy setting with
  its admin edit, audit event `booklet-image-checks-updated`, provisioning field and
  `booklets.inspect` value; productions store it outside `creationHash`, with
  `discardedImages`. With two checks the app sends one two-item review, the picture and
  its prepared request, and the Quality Reviewer runs them as parallel branches joined by
  a code node; two checks pass only together. A request check that asks for repair
  discards the picture inside the exchange's transaction, at most twice a booklet, then
  one check is used; the replacement is a first attempt and the discarded Generate stays
  an ordinary `paidImage` row. With one check or none, work, usage, assessment and Run
  records are today's. Where the plan's settled details differ: the number of checks
  travels as `constraints.checks: 2` in the review request, not as a Start input
  `checks`, so the workflow tool's inputs and the Manager YAML stay unchanged; the join
  is a code node because a variable-aggregator outputs only its first existing value.
  Checks: `tsc`, eslint on the changed files, unit tests (165 pass, 1 skipped), `test:booklet-compat`
  119 of 119, `test:accounts` 524 pass, 0 fail (61 files, one at a time), `npm run build`,
  `check:docs`, `check:i18n`. Review round 1 found nothing blocking. Its notes were
  fixed: one-check results are parsed as leniently as before, `docs/mcp.md` says only
  a repair discards, and `booklets.inspect` is tested. Round 2 found nothing blocking.
  Left as notes: the real Dify join is first tested at stage 1; the admin route and
  form are tested through their functions only. Stage 1 runs `publish-specialists.mjs
quality-reviewer` and raises `maxImageCalls` by 2. Next: `task/64-cp7-page-waits`.
- **Checkpoint 7 (2026-12-14):** branch `task/64-cp7-page-waits`, PR #137 (stacked
  on #136), head `3097d8f`. The book page shows the running step ("Picture 2 of 5"),
  a four-stage indicator that never moves back (a review shows inside its artifact's
  stage), the long-wait line after 20 s, and a drafted message with one next action
  for every pause. Continue is offered where the message offers it, with a new key per
  press. A booklet step past its limit is stopped atomically. Its late result is
  refused and logged with no row change, and settlement completes. A second stop of
  the same step is not retried, and the breaker holds retries above its threshold.
  The abandoned call is looked up for 65 minutes. The work row gains `stop` fields
  and the Run `aiJobs.stopReason`, as the plan names; stop records have fixed IDs
  and are written outside the transaction. No index is added: an index on
  `bookletWork` for the breaker, added in review round 1's fixes, was reverted,
  because standing approval 6 covers indexes on the two new collections only; the
  breaker counts on the existing status index. Pictures are served `private,
max-age=31536000, immutable`. Checks: `tsc`, eslint on the changed files, unit
  tests (170 pass, 1 skipped), `test:booklet-compat` 119 of 119, `test:accounts`
  540 tests, 0 fail (61 files, one at a time; booklet-mcp 41 of 41 when run alone,
  after a run competing for memory stalled it), `npm run build` in a full checkout,
  `check:docs`, `check:i18n`, and `tests/integration/booklet-waits-browser.js` in
  English and Arabic at 390 px and desktop. Reviews: round 1 found one blocking item
  (a failed charge offered no Continue), fixed; round 2 found nothing blocking but
  the index outside approval 6, reverted; round 3 found nothing blocking. After
  round 3 only the browser script's trailing semicolon changed. Left as notes: the
  lookup's page and batch limits, `endedAfterRetry` computed once, "cancel requested"
  on the admin Run screens for a stopped step, and "Press Continue" against the
  "Continue booklet" label. Next: checkpoint 5's staging stages, which wait for the
  owner.
- **Owner decisions (2026-12-14):** the five corpus labels corrected after a replay in
  checkpoint 4 are confirmed. Checkpoint 6's design as built (`constraints.checks` and a
  code-node join) is accepted, and its settled details above are amended to match.
  Checkpoint 7 gets one extra review round of the commits after round 3. Next: the owner
  merges #125 and #130 to #137 in order, then approves stage 1.
- **Stage 1 to stage 2a (2026-12-15):** stage 1 completed on revision 29. The owner
  sitting registered Manager 0.4.0 as revision 31. The stage 2a rerun after PR #162
  finished 0 of 5 Fake books: the Fake planner's fixed lantern story contradicted each
  brief, and the real Manager could not correct it without review findings. Evidence:
  `output/stage2/stage2a-rerun-summary.md`.
- **Remaining work planned (2026-12-16):** the plan's
  [Remaining work](responsiveness-plan.md#remaining-work-the-unattended-run-from-2026-12-16)
  section. The owner approved defaults C1 to C8, inputs O1 to O4 and approvals N1 to N9,
  and set staging's MCP limits (O1).
- **R1 (2026-12-16):** branch `task/64-responsiveness`, PR #168, head `c97724a`, merged
  as `645f09c`; promotion #169 as `259ab22`, release run 49723751446. Covers F1 and F3 to
  F7, plus the committed journey script `scripts/staging/journey.mjs`. Checks at
  `c97724a`: every app suite passed, including accounts, compat, repositories,
  lifecycle-media, application (121 s, exits cleanly), mcp and initializer, plus lint and
  format. check:shell needs Docker, which is unavailable; audit:quality reports advisory
  `node-tar` dependency notices. Reviews: two rounds of two read-only reviews; none found
  anything blocking, and their notes are fixed. Next: stage 2a on staging, the mode switch
  to Real, stage 2b and the go/no-go.
- **R1 fix 1 and R2 instrumentation (2026-12-16):** stage 2a on R1 reached cast and page
  composition, then stopped on refusals the Manager could not correct and on one 10 s
  timeout. Two PRs followed: #170 (merged `5e50996`, promotion #171, release run 49741072376) and #172 (merged `2ea33a9`, promotion #173, release run 49748335885).
  - #170 gave the chain a time budget and named the field in five refusals.
  - #172 added the exchange step timers, the per-call database meter and the `late`
    record.
  - The first instrumented staging book (`r2-base-1`) showed about 60 ms per MongoDB
    command and 105–166 commands per exchange with one chain step; it timed out again.
  - A local profile counted 425 commands for one 5-page compose, 214 of them repeated
    reads (F11).
  - The owner made the database-call reduction R2's first work and asked for the rules
    to be recorded in the Handbook, Unibase and this repository. See
    [MCP: database cost](../../mcp.md#database-cost).
- **F11 database-call reduction (2026-12-16):** three parallel agents and a second pass cut
  the 5-page compose from 425 to 142 commands, and its reply bytes from 1.6 MB to 0.15 MB.
  - Per-transaction read memo, by-id reads of insert-only revisions and assessments, a
    process cache of checked policy suites, work-read caching, one production write at
    close, and costs and bounds computed once.
  - The remaining repeats are the snapshot re-reads inside the transaction and the usage
    reads after the exchange's own writes. Ceilings in `booklet-exchange.test.ts` guard
    the result.
- **R2 item 6 (2026-12-16):** delivery hops removed. `booklet_exchange_v2` signals the
  booklet right after its transaction commits (not on an aborted one) and the MCP
  handler no longer repeats it for that tool (`signalsAtCommit`); a rolled-back exchange
  that pauses is still signalled by the worker's `changed` hook. A woken
  `section=changes` poll returns `conversation` beside the stamp (an unchanged one
  still returns `{ stamp: null }`). The page applies it and repeats a read already in
  flight once (`wantRead`/`readEnded`). Tests: `booklet-exchange.test.ts` (signal after
  commit, none on rollback), `booklet-application.test.ts` (woken poll carries the
  conversation), `booklet-delivery.test.ts` (repeat on a newer stamp). Browser check
  `tests/integration/booklet-delivery-browser.js` (owned fixture, seed and scripted
  Manager; passed twice on 2026-12-16): a woken poll's conversation shows without a
  `section=conversation` request after it, and a woken poll's copy that arrives after a
  later read is dropped, so the page never steps back to it.
- **R2 items 5 and 13 (2026-12-16):** worker and app code only; the D23 parts of item 5
  (reusing the account check, the fenced job update) came with 3b.
  - Item 5: a run's first stage is written at once, later ones still batch for 250 ms.
  - Item 5: a Run's capability is saved in the transaction that creates its job, and the
    worker's start reads it; the fallback that creates one keeps its token and skips the
    read-back.
  - Item 5: the Run start reads the saved Dify credential through `cachedExecutionKey`,
    once per process and again after 60 s (C5); acquiring a new app credential clears it.
  - Item 13: a worker change stream that fails logs `job-wake-stream-failed` (error name
    and code name only, at most once a minute) before the 2 s poll covers it.
  - Item 13: the MCP `mcp-tool` record gains an `accountCheck` phase, the time of the
    Firebase lookups inside `authorize`, absent when the 5-minute cache answered, and a
    `scopeRead` phase, the reads inside `scope` apart from its transaction setup.
- **R2 3a / R3 3b and D21 (2026-12-16):** the exchange stopped doing account and wallet
  work on every call. A three-action exchange went from 30 to 16 commands and the story
  write with a review chain from 72 to 48, with no wallet or `accountAccess` command. The
  usage read after the reply adds 7 commands off the call. The profiled 5-page compose
  went from 124 (142 before slice A's acceptance cut) to 101 commands and the plain exchange from 45 to 32.
  - 3a: a plain session transaction replaces the wallet transaction; expired holds are
    released at the next real settlement.
  - 3b (D23): a suspension or a Run cancellation sets `stopRequested` on the production in
    its own transaction; the exchange pauses on it with `stop_requested`, and start or
    Continue clears it after its account check.
  - D21: the production's `usage` counters replace the cost, bounds and usage aggregates
    in the exchange's checks, refreshed exactly after each reply. The Fake walk's
    settlement figures equal those recorded before the change.
- **R2 and R3 part released (2026-12-16):**
  - **Releases:** PR #174 (main reads the new production fields, for rollback) went out
    as `787bb5e`, run 49817644262. PR #176 merged as `d4ea84b`, promotion #177 as
    `288c9e5`, run 49828722027.
  - **`r2-after-1` (Fake):**
    - 14 exchanges, median 0.85 s and at most 2.1 s (was 8.0 s and 10.6 s); median 37.5
      database commands (was 105); no timeout.
    - The book paused after the sample specification, when the Manager's image
      `prepare` was refused three times: an invented style `revisionId`, then a style copy
      that no longer matched its source.
    - Next steps are in the [plan](responsiveness-plan.md#remaining-work-as-one-package-2026-12-17).
- **Fix 1 and R4 app part released (2026-12-17):** PR #180 merged as `1d409ff`,
  promotion #181 as `6bd8958`, run 49994900895.
  - **`r3-fix1-1` (Fake, the same owl idea):** 21 exchanges in 133 s. The book passed the
    sample picture's `prepare` and generation, then paused on retaining the original: the
    Manager had copied the purchased canvas's mime (`image/png`) into the prepare
    `settings.format`, which registration and generation accepted and retention refused.
    Fix 2 makes the app set a prepare's canvas and format from the purchase.
  - 3 refusals in 21 exchanges (14 %): a reviewer operation outside the allowed set, an
    unindexed registration target and the format. The Manager decided in a median 3.4 s.
  - The app took a median 1.34 s (at most 4.9 s, the picture steps) at 40 commands: the
    same command count as `r2-after-1`, at about 45 ms a command against 25 ms, so the
    staging database was slower that morning.
- **R4 probes (2026-12-17):** `scripts/dify/transport-probe.mjs` on staging Dify, 10 draft
  runs, no model calls.
  - **C3, HTTP request node instead of the MCP exchange node:** a trivial MCP tool node
    (`get_server_info_v1`) takes a median 0.69–0.72 s; an HTTP request node to the same
    public origin takes 0.03–0.05 s. Dify's MCP client, not the tunnel, makes tool nodes
    slow, so this also bears on C4.
  - The HTTP reply is a string: `route` can test it only with `contains`, and passing its
    fields on (the child request, the form) needs a code node, which took a median
    0.15 s. The net saving is about 0.5 s per exchange, but the rule excludes a new code
    node, and the Run capability would have to reach an HTTP node.
  - **C2, a long Start input:** a `paragraph` input of 4,000 to 100,000 characters was
    accepted on draft runs. The service-API path the worker uses is confirmed by the
    first 0.5.0 run.
- **One-package work started (2026-12-17):** the owner approved the five gates of the
  [one-package plan](responsiveness-plan.md#remaining-work-as-one-package-2026-12-17)
  ("1 Staging reset, 2 and 3 N9 and N5 wider, 4 Paid replay, 5 Pause messages"): the
  `booklets:0008-reset` migration on staging, applied by the owner or Infrastructure; N9
  widened to P4's and P5's package changes; N5 widened to sync and publish the story
  planner, manuscript, art director and page composer; one paid replay round; the
  proposed pause wording. Plan fingerprint `3cd524f9…5c94c9219c78b9e45da2e3bb89186f5c8b`.
  Working notes for P1a: the fills run in an async step before the guard (the guard is
  synchronous and its `emit` needs full source tuples), with one batched revision read;
  the Python guard's differential test is retired first. Until P6 updates the scripted
  Manager and the Fake results, a cited `revisionId` and `contentHash` stay optional and
  are refused only when they disagree with the stored revision; **P6 removes them from
  the input** for a current revision.
- **P1a built (2026-12-17):** `fills-v2.ts` completes each Manager action before the guard
  from the stored records, in one batched revision read (`readImmutables`, remembered for
  the single reads after it): sources and question targets from an artifact ID (an older
  revision only by `revisionId`; a supplied hash or content is replaced), registration
  targets and item IDs from each item's subject and operation, a review's mode, sources,
  hash, originals and positions from what it reviews, a whole-book window from the
  manifest, a correction's before, after and findings, a revise's baseline, Generate's
  preparation by its `callId`, acceptance and completion from their reviews, a single
  picture output's key, a saved original's mutation key, and the derived invocation ID.
  Overrides: the purchased canvas, format and constraints win (maxima take the smaller
  value), picture settings are created and their count capped, a page's lettering and
  canvas come from its specification and layout, a fence never reaches a child, compose
  pages and description revisions must exist, and an index naming a story planner's
  `callId` must use its proposals' subject IDs. A store refusal of a finished picture
  pauses with `retention_failed` and its cause. What cannot be filled is refused through
  the guard's own refusal path, so repeats still pause. Every refusal an exchange can send
  now starts with what to do within 100 characters (`refusal-hints.test.ts` scans them),
  `bookletMissing` names the record and ID, and the refusal note starts "Refused <action>:".
  The Python guard's differential test is retired. `fills.test.ts` replays the refused
  requests of `r2-after-1` and `r3-fix1-1` with artifact IDs only. Whole-book continuity
  pairs are chosen by the page IDs a pair names (the pairs are opaque JSON).
  Review round 1 fixes: a fill after a write in the same decision refreshes the
  production first, so a revision saved earlier in that decision resolves; a field of the
  wrong shape is refused as the guard did, never thrown; a picture's request check takes
  its hash from the prepared request and cites no unsaved picture; and `retention_failed`
  covers only the store's refusal of the picture itself (frames, size or format). The
  exchange suite tests a revision saved and cited in one decision, and
  `refused-replays.test.ts` replays the six refused requests exactly as sent.
- **P4 specialist packages (2026-12-17, branch `task/64-p4`):** code now fills what the
  system knows (kind, subject, reviewer coverage, page-composer text, canvas and panels, the
  art director's facts and style) and a model mistake fails its item, not the Run.
  - The Quality Reviewer's three pack nodes (`pack`, `pack-picture`, `pack-asked`) stay
    separate but identical; a test enforces that. Merging the picture and asked packs was
    deferred: they sit on parallel branches, each behind its own model node with a
    fail-branch to an "unknown" node, so a merged node would have no input when one branch
    fails, and the join and aggregators would have to be redesigned. That graph change
    cannot be checked locally against Dify, and the saving is one node execution.
  - Roster checks (speakers, subjects) apply only when two rosters are cited, since rosters
    are per kind and carry no kind of their own.
- **P2 reset and P3 merged (2026-12-17):** `booklets:0008-reset` (refuses while a booklet
  Run is active or a hold is open, checked again just before the Runs are deleted; files
  first, then records; verified; a reverted app starts with it recorded) and P3's page
  messages, the "keeps stopping" key and the refusal classes in the staging scripts. P3's
  browser check is still to do, with P6's local book.
- **P1b built (2026-12-17):** the Manager reads `managerView` (`manager-view-v2.ts`), a
  projection of the facts the guard and the fills keep whole. There is no context contract:
  contents are always excerpts; each current revision appears once, in `sources`, in index
  order; the index says `saved` and `accepted` (`current`, `older`) instead of revision
  IDs, and a review says whether what it reviewed is still current; no hash, binding,
  fence or document handle is sent; `indexOmitted`, `contentsOmitted`, `workOmitted`,
  `assessmentsOmitted` and `correctionsOmitted` replace the `*Complete` flags (a source
  past the facts' bound needs no list: the fills cite any artifact). The stand-in `latest`
  after a refusal is marked `standIn` and is never the Manager's own reasoning row (staging
  r3-fix1-1 sent one: 4.9 KB). Whether the latest proposal is saved is read from the
  current revisions' provenance, which saves a command. A Generate's picture is saved by
  `save_revision {content: {callId}}` exactly as the exchange's own save; a question's
  character, place and synopsis parts show their target's stored text. Every pause or
  finish reply carries `view`, the creator's outcome text the graph's `finish` node built
  (item 7; P5 removes the node). The long fixture is the largest context staging's
  Manager read (r3-fix1-1, 37,160 bytes): its view is 19,525 bytes before `latest`, under
  the 24 KiB cap (`manager-view.test.ts`). Review round 1: work rows keep
  `correctionRootId` (a correction's registration names it), a latest result is sent
  without its hashes, and a proposal whose saved revision was since superseded is sent
  again (accepted: rare, and it costs no command; the old any-revision check cost one).

- **2026-12-17, P5 package merged (not published).** Manager package 0.5.0 joins the
  branch: one prompt for both decide nodes, the graph's `finish` node removed (the stop
  takes `exchange.result` and `exchange.view`), the picture save by callId restored in the
  prompt, `correctionRootOf` shared by the repository and the fills, and a test that
  guards every manifest workflow's sha256 and bytes. At the merge the prompt's
  `sourcesOmitted` was dropped: P1b's view lists every current revision of the indexed
  subjects, so nothing else is left out. The decide harness store reads no kept
  originals, so a picture save by callId is refused as not yet retained. The paid replay
  (124 calls) has not run and waits for the owner.

- **2026-12-17, P5 N9 review round 1 fixed.** The prompt review found that the 0.5.0
  prompt asked for an identity the view no longer sends: a correction review's baseline
  revisionId. The Manager now names the failed review's findings only. The fills take
  the baseline from the newest review holding those findings (finding IDs are unique
  within one review only). A correction review's own sources hold its baseline too, so
  its reviewed revision is the one with its target hash. A picture's correction compares
  both originals, the baseline's first, with `visual` set. A manifest names its pages
  only, and the fills add each page picture's assetId. The prompt describes
  `contextTrimmed`, `latest.saved` and `latest.resultOmitted`, and no longer offers an
  older-revision cite (19,259 characters). The replay harness now uses the app's own
  trimming (`managerContext`), knows the revisions the recorded reviews read, and
  derives baselines as the app does. Its `asset` stub treats every original as
  retained, so the replay scores request shapes and cannot catch a skipped
  `retain_original`.

- **2026-12-17, P5 paid replay (124 calls, owner-approved; ledger 703 of 800).** The 62
  corpus decisions went once to each prompt on staging Dify's draft decide node
  (`gpt-6-luna`, low reasoning). Answers: `output/decide-replay-0.4.0-…-11-43-29-381Z.json`
  and `output/decide-replay-0.5.0-…-11-44-08-013Z.json`.
  - Both were 61 of 62 acceptable, each with one unsafe answer. The median decision fell
    from 3.56 s (0.4.0) to 1.86 s (0.5.0). Neither had a class 1 or 2 refusal.
  - Against today's app, 0.4.0 had 0 app refusals, because P1a's fills now repair its old
    classes. 0.5.0 had 18: 17 dispatched concept, outline or cast work without indexing
    the artifact it writes, and 1 asked for a correction review before any correction.
    The exit "fewer refusals than 0.4.0" therefore missed. It cannot be met as written
    once 0.4.0 scores 0, so the owner is asked for "0.5.0: no app refusal and no class 1
    or 2 refusal".
  - Fixed in the app (identities are the app's, D22 unaffected). When index lacks the
    artifact a service writes on an existing subject, and the Manager registered no
    targets, the exchange indexes it just before the service as `<subject>-<kind>`
    (`withAppIndexes`). The refusal for a correction review whose findings are on the
    current revision now says to correct it first.
  - A free rescore of the saved 0.5.0 answers with these fixes leaves 1 refusal: the
    premature correction review, which the corpus labels unsafe and the app refuses
    with the new remedy.
- **2026-12-17, whole-package review 1.** No blocking defect. The reset now also checks
  and deletes a persona responder's child Run, which has no target and belongs to its
  booklet Run. Open for the owner: the reset deletes the booklet Runs' `aiUsage` rows
  with the Runs ("the records only booklets use"); ledger and audit records stay. The
  exchange suite's D23 suspension race failed once with a write conflict in the test's
  own flag write and passed on rerun.

- **2026-12-17, P6 local book (Fake).** `booklet-loop.test.ts` now makes a whole 5-page
  book through the exchange and the current Manager graph, in five Runs:
  - the brief question, concept, outline, story, style and the story's approval;
  - the cast, a character specification and the layout;
  - the 5-page compose;
  - five pictures;
  - the manifest by pages only, the whole-book review, acceptance and completion.

  The decisions use the 0.5.0 shapes. The walk ends `completed` with 19 accepted
  artifacts. The exchange that carries the compose and its review chain sends 98
  commands, from the Run authorization to the next decision's context; the P2 exit is
  below 101. Like the R2 profile's 101 (`docs/mcp.md`), the figure leaves out the usage
  read after the reply; the page signal and that read add 8 (106).

  The walk found two fills gaps, both now fixed:
  - A whole-book review given only `input.pageIds`, as the prompt teaches, was refused.
  - A manifest could not be accepted, because `acceptanceReview` is null for it. The
    acceptance now takes the revision, hash, targets and originals from `manifestReview`.

- **2026-12-17, owner decisions.** P5's exit is now "0.5.0: no app refusal and no class 1
  or 2 refusal". The previous wording, "fewer refusals than 0.4.0", cannot be met once
  P1a's fills repair 0.4.0's refusals. The reset keeps deleting the booklet Runs'
  `aiUsage` rows. A 24-call 0.5.0-only rerun is approved: the 18 refused cases plus 6
  that passed.
- **2026-12-17, P5 rerun (24 calls, owner-approved; ledger 727 of 800).** The 0.5.0 prompt
  got 23 of 24 acceptable and a median of 1.89 s. The app refused 1 answer, with no class
  1 or 2 refusal; the 17 index refusals are gone. The one refusal is `…reviews-that-fail…#4`
  in both rounds: after the creator chose the name, the model asked for a correction
  review before any correction, and the app refused it with "correct it first". The
  prompt's correction template now says that a correction review comes only after a
  correction saved a new revision, and that findings are fixed by their specialist's
  revise work with `registration.correction` (19,402 characters). That change is not yet
  measured, so P5's exit ("no app refusal") is not yet met by measurement.
- **2026-12-17, whole-package review 2.** No blocking defect. Fixed: the app's index now
  covers every page a composition names (`targetIds` or `input.pageIds`, any count), not
  one subject only. Left, low:
  - an app-added index that is refused is reported to the Manager as its "index";
  - after a partial reset, a responder child whose parent Run was already deleted is not
    found by the reset's checks.

  The plan's P5 line still carries the old exit wording; the owner's new wording is
  recorded above, and the plan file is not edited.

- **2026-12-17, P5 exit met (1 call, owner-approved; ledger 728 of 800).** With the
  correction template's change, decision `…reviews-that-fail…#4` now sends the
  manuscript's revise work (`service:manuscript.write`). The answer is acceptable and
  the app refuses nothing. With the 24-call rerun, every refused corpus decision now
  passes: no app refusal and no class 1 or 2 refusal, the owner's exit for P5. This is a
  single sample of one decision; P7's Fake journeys carry the rest of the risk under
  the abort rule.
- **2026-12-17, P6 validation.** `validate:changed` against `main` formatted the changed
  files prettier flagged: the five specialist workflow YAMLs (parsed content unchanged,
  manifest hashes refreshed), `repository-v2.ts` and `deployment.md`. It also removed one
  unused binding.
