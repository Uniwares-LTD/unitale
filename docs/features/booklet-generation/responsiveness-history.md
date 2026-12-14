# Booklet responsiveness: history of the build

Historical record of issue #64's build, moved out of the
[implementation plan](responsiveness-plan.md) so that the plan keeps current guidance
only. Nothing here is a rule for new work. The plan's
[status table](responsiveness-plan.md#status-and-resume) is the current state; each diary
entry below was true on its date, and forward-looking lines in it ("Next:", "not yet
reviewed", "no implementation has started") were later overtaken by the entries after
it and by that table.

The unattended-work rules and the per-checkpoint reading lists governed the agents that
built checkpoints 0 to 7. They are kept for the checkpoints still to come (5 and 8) and
as a record of how the work was run.

## Rules for unattended work

Written so that an agent can do every remaining checkpoint without asking. The owner
runs them with Opus agents (2026-12-13).

- **One session, no stop for context.** The agent goes from one checkpoint to the next
  in the same session and does not stop to ask for a fresh session or a compaction.
  The client compacts the context by itself. So that nothing is lost when it does, the
  agent writes the checkpoint's entry under
  [Verified progress](#progress-diary) before starting the next one, and
  after a compaction reads that entry, this section and the next checkpoint's section
  again before it acts. This replaces the Handbook's pause above about 200K tokens, by
  the owner's decision of 2026-12-13; the written record is still required.
- **Starting a checkpoint.** In a fresh session, or after a compaction:
  1. run `npm run handbook:check` and read what it lists; load the `work-on-task` skill;
  2. read this plan's [Contract](responsiveness-plan.md#contract-and-decisions),
     [Design commitments](responsiveness-plan.md#design-commitments), [Checks](responsiveness-plan.md#checks), the checkpoint's own
     section and its row in [Where each checkpoint starts](#where-each-checkpoint-starts);
  3. read the last entry under [Verified progress](#progress-diary) and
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
  - every check under [Checks](responsiveness-plan.md#checks) passes;
  - the checkpoint's acceptance tests pass;
  - two clean read-only reviews of the same state find nothing blocking;
  - docs are updated in the same change;
  - the work is committed, pushed and its PR opened;
  - one line is added under [Verified progress](#progress-diary): the
    branch, the PR, the commit and the check results.
- **Halt and report** only when:
  - a check cannot pass without changing an accepted decision, a design commitment or a
    checkpoint boundary;
  - a "decided response" above says to halt;
  - reviews are still not clean after three rounds;
  - a settlement, ledger or Run-record result differs from today's for the same input;
  - an access or credential is missing. Local parts need none. The staging parts need
    these files, which are never asked for, printed or committed:
    - `~/.config/unitale/staging/diagnostic-access.txt`: the diagnostic access key
      (present);
    - `~/.config/unitale/staging/test-account.json`: `{"email": "…", "password": "…"}`
      of the staging test account that owns the journeys' booklets, for
      `https://unitale-staging.uniwares.co.uk` (not `unibase-staging`, a different app). The owner creates
      it before stage 1. The agent checks that it exists when it starts the merges, and
      if it is missing says so then and carries on with what does not need it;
    - `~/.config/unitale/unitale/staging/staging-dify-management.txt` and
      `staging-mcp-token-dify.txt`: read by `scripts/dify/dify.mjs` (present);
    - optional, for standing approval 11:
      `~/.config/unitale/staging/administrator.json`, in the same shape as the test
      account's file;
  - a cap of the standing approvals is reached;
  - the go/no-go [pass rule](responsiveness-plan.md#gono-go-pass-rule) fails.

  A halt stops that checkpoint and the ones that build on it: 4 needs 3; 6 needs 3 and
  4; 7 needs 3. Checkpoints 1, 2a and 2b need none of them and continue, stacked on the
  last good branch. Nothing is merged or released while a checkpoint is halted.

- **Never done by an agent:**
  - anything in production;
  - any Administration action other than those standing approval 11 allows: the
    [owner sitting](responsiveness-plan.md#owner-actions-that-remain), the Fake and Real mode switch, and a
    rollback's re-registration, on staging, through the browser, and only when an
    administrator sign-in file exists under `~/.config/unitale/staging`. Without that
    file an agent has no way to do them, because the diagnostics API is read-only;
  - new issues, force pushes, branch deletion;
  - raising a Dify limit, or changing a booklet limit this plan does not name;
  - anything beyond the caps below.

## Where each checkpoint starts

Files to read before editing. Paths are under `src/lib/server` unless they start with
another folder.

| Checkpoint | Read first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0          | `scripts/dify-transport-probe.mjs`, `runs/dify-console-client.ts`, and `scripts/dify/` (the former git-ignored working files of `output/manager-import`)                                                                                                                                                                                                                                                                                                                                                                              |
| 1          | `mcp/handler.ts`, `ai/worker.ts`, `diagnostics/capabilities/`, [diagnostics API](../../diagnostics-api.md)                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2a         | `ai/worker.ts`, `ai/jobs.ts`, `ai/dify.ts`, `ai/sse.ts`, `booklets/observations-v2.ts`, `settings.ts`, `src/lib/contracts/settings.ts`, `tests/accounts/dify.test.ts`, `tests/accounts/ai-jobs.test.ts`                                                                                                                                                                                                                                                                                                                               |
| 2b         | `booklets/application.ts`, `booklets/read-v2.ts`, `booklets/repository-v2.ts` (`requestHuman`, `mutate`), `booklets/documents-v2.ts`, `runs/service.ts`, `ai/worker.ts`, `ai/worker-loop.ts`, `scripts/ai-worker.ts`, `src/project/booklets/application-contract.ts`, `src/project/booklets/conversation/book-conversation.tsx`, `src/app/books/page.tsx`, `src/app/api/booklets/[productionId]/route.ts`, `messages/en.json`, [design system](../../design-system.md)                                                                |
| 3          | `booklets/mcp-tools-v2.ts`, `booklets/repository-v2.ts`, `booklets/work-v2.ts`, `booklets/usage-v2.ts`, `booklets/call-origins.ts`, `booklets/context.ts`, `booklets/retry-v2.ts`, `booklets/reconcile-v2.ts`, `booklets/observations-v2.ts`, `store/credits.ts`, `mcp/handler.ts`, `runs/capabilities.ts`, `src/lib/contracts/mcp-limits.ts`, the `guard`, `consume`, `pause` and `retry-wait` nodes in `manager/workflow.yaml`                                                                                                      |
| 4          | `workflow-package/manager/workflow.yaml`, `workflow-package/README.md`, `workflow-package/manifest.json`, `scripts/dify/`, `tests/booklet-compat/`, `tests/accounts/booklet-ai-modes.test.ts`, `booklets/fake-results.ts`, `booklets/suite-v2.ts`, `diagnostics/capabilities/booklets.ts`, `src/project/booklets/admin-booklets.tsx`, `booklets/observations-v2.ts`, `booklets/reconcile-v2.ts`, `booklets/admin.ts`, `booklets/ai-modes.ts`                                                                                          |
| 6          | `workflow-package/quality-reviewer/workflow.yaml`, `booklets/provisioning.ts`, `booklets/application.ts`, `booklets/admin.ts`, `booklets/documents-v2.ts`, `booklets/repository-v2.ts` (`createProduction`, `creationHash`), `src/project/booklets/admin-booklets.tsx`, `scripts/dify/publish-specialists.mjs`, `tests/booklet-compat/specialist-contracts.test.ts`                                                                                                                                                                   |
| 7          | `ai/worker.ts`, `ai/dify.ts`, `ai/node-observation.ts`, `ai/jobs.ts`, `ai/types.ts`, `scripts/ai-worker.ts`, `booklets/application.ts`, `booklets/runs.ts`, `src/components/runs/admin-editors.tsx`, `src/lib/diagnostics.ts`, `booklets/observations-v2.ts`, `booklets/repository-v2.ts` (retry admission, lines 811-834 and 1014-1033), `booklets/retry-v2.ts`, `booklets/read-v2.ts`, `booklets/documents-v2.ts`, `src/project/booklets/domain.ts`, `runs/dify-console-client.ts`, the book page components and their dictionaries |
| 8          | [deployment guidance](../../deployment.md#current-staging-release), [response-times.md](response-times.md), `promote-to-environment` skill                                                                                                                                                                                                                                                                                                                                                                                            |

## Progress diary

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
