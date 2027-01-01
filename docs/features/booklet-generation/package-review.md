# Booklet package review: conflicts, gaps and closing plan

Review of the implemented #64 package against the documents and recorded decisions,
made on 2026-12-20 at `main` 417b9a84 (owner request in the #64 session). Four read-only
reviews covered the exchange and its checks, the workflow package, storage and the data
model, and the creator's page and accounting. The findings below were checked against
the code unless marked unverified. Nothing here changes authority: each checkpoint
names the approval it needs.

The [responsiveness plan](responsiveness-plan.md) is frozen and was not edited; where it
differs from the code, this document is the record.

## State as of 2026-12-20

- **Released and live on staging** (release of 2026-12-20, commit `6bdc551d`): K1 (pause messages), K2 and K3 (app side: general-rule fills, answers kept as data), K4 (storage cleanup; `booklets:0009-transfer-expiry` applied by hand the same day), K5 (no bytes in MongoDB outside local work, Redis limits), K6 (waiting-panel strip), K8 (continue with the page closed), and the preparation inside the exchange. Conflicts C1 to C3, C9, C10 and gaps G1, G2, G4, G6, G12 to G15 are closed.
- **Released to staging with the second group** (PR #247 merged as `e64bf7f7`, promotion PR #248; staging serves commit `0631edf99b63373c3a17278de4b6ef1158e44bf8`, image `ghcr.io/uniwares-ltd/unitale@sha256:145ab58e2108b62dda60d570de2828c95a2c81f39f9d213d2fc4024da33fd857`): G17 (used upload parts removed), G18 (three picture sizes), K9, K10 and K11 on the app side, the review fixes (a queue ends with its Run, the picture limit names its reason, the creator's pause text shows no reason code, Cancel on a short-credit change quote) and the production profile naming its bucket. Migration `booklets:0010-reset` was applied by hand by the owner on staging at 2026-12-20T11:28:54Z (the old staging booklets are discarded; G3 closed for staging). Migrations so far were applied by hand; the recovery set-up (`recovery.json`, restic repository, password file) was installed on staging by the owner on 2026-12-20 at 14:54 UTC, so the next pending migration first tries the report/prepare/apply route.
- **Released to staging with the third group** (PR #249 merged as `cf6e7c16`, promotion PR #250; code release `673d84ce8e271af454b5ace0a745faf94992d05f`, served since as `67dc3043` with docs only, image `ghcr.io/uniwares-ltd/unitale@sha256:4dd4730fe79d32ea0acf024fa0406d0d83ce3d97775c98dbcefea75f2c0cabbc`, no migration, readiness ready): the journey-5 fixes, among them G25 (an answered question is not asked again; one style sample is a checkpoint).
- **Dify:** the Quality Reviewer draft was replaced from the package and published (workflow `749d30a5` to `5ced248f`, tool synced). Manager 0.6.0 (with the journey-5 prompt revision; only `decide.prompt_template` and `decide-strong.prompt_template` differed) was synced and read back identical; the owner re-registered the Manager and re-provisioned, so 0.6.0 is live on staging (release-order steps 1 to 5 done). The paid replay of 0.6.0 was run (71 calls, 69 acceptable, 0 unsafe; ledger 850 of 900 after 48 further calls on the checkpoint cases).
- **Journey 5** ([record](journey-5.md); "The Fox and the Lantern", the fifth of the owner's 8 real journeys, 2026-12-20): before the fix the first part on 0.6.0 asked the story checkpoint five times and paused at the style checkpoint; after the release it was resumed at 14:10 and finished at 14:20:41 (one Manager run of 442 s, 40 exchanges, median 4.0 s). Evidence: `output/journeys/p7-real-5d/` and `output/journeys/p7-real-5d-view/` (git-ignored).
- **Verified on journey 5:** G25, K10 and K11 on a real book, G18 in a browser (WebP at `w=1080`, 75 to 160 KB, `srcset`). **Not verified yet:** auto-continue at a step limit (not reached), the waiting-panel strip, the Cancel button on a short-credit quote, the cap of 16 for several references and the four-reference limit on the Manager's own references.
- **Closed by the replay and journey 5:** C5, C6, C8, G8 and G18. **Published and replayed, not yet exercised on a real book:** C4, C7, G7 and G9 (QA #251 covers them).
- **Open (G20 to G24 now tracked in their own issues, the rest without an issue):** G5, G10, G11, G16, G19 to G24; K7 (evidence from real journeys, see below); K12 (app side built and unused; the Manager with lanes is not approved).
- **After #64 closed (2026-12-20):** G21, G22 and G23 moved to #256; G20 and G24 to #258; the style gallery is #257;
  the flows not yet seen on a real book are part 6 of QA #251. The others stay recorded here without an issue.
  The first staging backup was taken through the approval route on 2026-12-20.
- **Typed-change pauses (staging 2026-12-21).** A book paused twice in creation. First, a concept
  that came back `needs_input` was sent again as `intent: "revise"` with nothing saved, refused
  three times with a vague baseline message, then paused. Second, after a change typed at the
  story checkpoint was revised and accepted, every target outside the story was refused as
  "outside the current financial consent" for good, because the change's charge scope never
  ended, and Continue paused again. Fixed in the app: the scope (`openRevisionChargeIds`, see the
  [model](model.md)) ends when `request_human` shows or `record_acceptance` accepts the changed work; the refusals say what to do
  and none says "Pause:"; a revise with nothing saved and a repeat of accepted work are refused
  with the next step; the creator's Continue resets the loop and refusal counters a Run paused by the app kept;
  specialists receive the creator's typed answers to earlier questions too. Prompt (inside 0.6.0):
  a plain pause reason, a `needs_input` resend without `revise`, a change revised once and then
  shown again before work outside it, and the style checkpoint before character and location
  specifications. See the [package README](workflow-package/README.md#authoring-rules-from-staging-acceptance).
  After that release the owner's book paused once more on Continue: its change was accepted before
  the release, so its scope was still open, and the Manager paused on the stale refusal kept in
  `checkpoint.lastResult`. A follow-up release ends such a scope the first time a target outside it
  would be refused, if the change's work was accepted after the change started. A Run the creator
  starts (Continue or a change) resets the loop and refusal counts and marks a refused `lastResult` as
  possibly stale ("Act on the current context…"; it stays a refusal, so the newest finished work
  still stands in for a refused save). Work registered before a change and sent after it is told to
  use a fresh callId. Deeper checks (a review list from a second model, 2026-12-21) also found, and
  left recorded: corrections of work made before a change count from a fresh allowance under the
  change's charge (as before #265); a correction or call allowance that runs out still pauses, and
  Continue cannot change it. Replays of the book's own state: no pause; it sends the concept again
  first (2 of 2), which the app answers with the change wording, then carries the change on (3 of 3
  in the matching case). The replay cap moved from 900 to 1,000 and then to 2,000 for the prompt review in #271 (owner, 2026-12-21).
- **Work made from older work (staging 2026-12-21).** The same book then finished every page but
  could not complete: the story change revised and accepted the concept and outline, and the cast and
  text written from the old outline were never revised. Pages and pictures were built on them, and
  only completion checked the whole chain, with a refusal that named nothing. Fixed in the app
  (`staleness-v2.ts`): the Manager's index marks such work `madeFromOlder` (read with the current
  revisions it already reads); a dispatch that cites it and the first picture that
  would lock its stage are refused with "Revise X first: it was made from an earlier Y…"; such work
  passes a locked stage and an earlier attempt, so it can be made again; completion names the
  artifact and its dependency, or the dependency still to accept. Prompt (inside 0.6.0): revise each artifact listing `madeFromOlder` (intent revise) before other work, and complete only with none listed; the fact alone did not move the Manager (0 of 3 replays). Replays of the book's real state: on Continue 4 of 7 revise the cast, 2 pause, 1 completes; after the named completion refusal 3 of 3 revise the cast or text (2 send both in one decision, which the exchange refuses as two steps). Design reviewed by a second model; PR #261 (accept story work before the first picture) overlaps and is to be rebased on
  this. Since #309 (owner decision 2026-12-23) accepted work in a locked stage is kept instead: it is not marked `madeFromOlder`, does not pass its lock, and completion accepts the older versions it cites; the model diagrams are unaffected.
- **Older work ignored on Continue (staging 2026-12-21, run ae1686d7).** After that release the
  owner continued the book: the index listed `madeFromOlder` on the roster, manuscript, style and
  both descriptions, and the Manager sent a whole-book review instead (refused for its pages), sent
  it again, and paused. The app now refuses any dispatch while such work remains unless it targets
  that work or is a review of one artifact (`reviseAll`): the refusal names one revision to send now
  (the first in book order not made from other flagged work), says a locked stage allows it, and
  lists the rest "one per decision". The check costs one projected read of the book's current
  revisions per non-review dispatch. Replays of the run's state with that refusal: listing all five
  at once, 2 of 4 batched every revision in one decision and 1 of 3 paused believing the story stage
  locked; with the final wording 5 of 5 revise the roster alone
  (`made-from-older-refused-review#1`).
- **A remade cast with new IDs (staging 2026-12-21, run e9826d88).** With that release the Manager
  revised the roster first, as asked, but remade the cast from the concept and outline alone; the
  specialist, given no roster, proposed new subject IDs, indexing them was refused for capacity
  with a refusal that named nothing, the Manager sent two reconciles in one decision and paused.
  The fill now gives a cast or locations the book's subjects of its kind as
  `input.existingSubjects` (ID and label), so they keep their IDs (not a cited roster: the one
  roster holds both kinds, and a cited revision would refuse the second of two saves), and the
  capacity refusal names the subjects the book has and asks for the work again, alone. The
  story-planner prompt now names the input: existing subjects listed in `input.existingSubjects`
  keep their IDs, each described under its own ID, never a new key (the specialist's use of it is
  checked on the next staging run). Replays of the run's state with that
  refusal: 5 of 5 remake the cast alone (`cast-new-ids-capacity-refused#1`; an earlier wording that
  also offered saving to the existing artifacts drew 2 of 4 saves of the unsavable result).
- **The accepted manifest saved again, and a review without the creator's answers (staging
  2026-12-21).** On another book (run 0883fcbd) a newer manifest was current while the accepted one
  matched the pages; the Manager saved the pages' manifest, the app returned the accepted revision
  without making it current, its review was refused as a repeat, and the Manager paused. A save that
  matches the accepted manifest now makes it current again, with its review and acceptance. On the
  owner's book (run d6c185b9) the remade cast kept its IDs, but the description's review, given the
  concept and outline only, confirmed the creator's own clarification ("the navies" are the crew) as
  unsupported, and the Manager paused. Reviews now carry the brief and the creator's answers, as the
  creative specialists do (`constraints.brief`, `constraints.creatorAnswers`), whether the Manager
  or the app starts them. On Continue (runs be7960dc and 2f79eaa2) the Manager sent the correction,
  refused because the story stage was locked, and paused twice: a revision made since a stage locked
  (by the work-made-from-older-work exception) can now be corrected in that stage until it is
  accepted.
- **A revision of older work without feedback (staging 2026-12-21, run f54f096f).** The next run
  revised and accepted the manuscript, then sent the style with intent revise and no feedback,
  which the request rule refuses; the Manager paused. When the baseline is work made from an older
  version of other work and the Manager gives no feedback, the fill now supplies it ("Bring it up
  to date: it was made from an earlier …"); the Manager's own feedback is kept.
- **A stage lock taken to stop a stale revision (staging 2026-12-21, run 23194c5f).** After that
  fix, the Continue run paused without trying: the Manager read the prompt's "locked work is
  refused … pause when none remains" as covering the style, though a lock allows revising work
  listed madeFromOlder. Replays of that decision also chose a correction from an old assessment or
  a whole-book review. The view now carries `reviseNext` (the refusal text any other work would
  get: the revision to send now, that a lock allows it, and the rest), and the Manager prompt
  says a lock never stops a madeFromOlder revision and points at `reviseNext`. Replay
  `locked-stage-stale-style-revise#1`: with the lock sentence alone, 1 of 3 recorded answers revised
  the style; with `reviseNext`, 5 of 5.
- **A revision without what it revises (staging 2026-12-21, run bd58ed86).** With `reviseNext`
  the Manager sent the style revision, citing only the concept, outline and manuscript. The
  art-director's first answer was not valid JSON; the retry came back needs_input because the
  baseline style's content was not supplied, and the Manager paused. The fill now cites each
  revise item's baseline revision as a source (after a correction's own baseline), so the
  specialist reads what it revises. The manuscript revision before it had also been sent without
  its baseline and was rewritten from the story alone.
- **A retry of work already retried (staging 2026-12-21, run 87df544c).** The first style attempt
  had failed (invalid JSON) and its retry came back needs_input. After Continue the Manager retried
  the first attempt again, with new feedback; the app refused it with a bare "Retry predecessor is
  unavailable" and the Manager paused. A work fact now names its retry (`retriedAs`), and the
  refusals say what to do: send new work without `registration.retryOf`, naming the retry it
  already had, or that a retry repeats its request unchanged.
  Replays: with `retriedAs` both answers sent the style again (one reusing the retry's callId,
  which the app refuses naming it); after the new refusal both sent it as new work.
- **Invalid replies at their source, and tolerated after (owner request and Fable review,
  2026-12-21).** Late revisions run a path first drafts never use, and today's pauses were each a
  gap on it. Three small changes, each app-side or specialist-only:
  - The app decides what is a retry. The same request as failed, retryable work is its retry,
    whatever `registration.retryOf` says; a changed request is new work and `retryOf` is dropped.
    The prompt's "fix the request and retry" no longer meets a refusal, and a fill released
    mid-book no longer breaks a pending retry.
  - A text question without `options` or `freeText` gets `[]` and `true` (the prompt says a text
    question has no options; the turn contract refused the missing field in run bd58ed86).
  - The specialists' `pack` closes a reply's content left with brackets open at its end. The
    style that failed in run bd58ed86 ended one `}` short (its third nested object); the repair
    turns that reply into the style it meant. Any other broken content stays refused. A content
    object in the structured-output schema (the review's first suggestion) was set aside: one
    schema serves every operation of a specialist, and strict structured output may refuse an
    open object; it could not be tried without live calls.
  - `tests/booklet-compat/late-revision.test.ts` sends late revisions as the Manager sent them,
    fills them and runs the specialist's own validate step.
- **A correction's registration inside its item (staging 2026-12-22, run c23fb00c).** With those
  fixes the late revision ran through: the style, layout, references, cover, four pages and the
  manifest were redone in one run. A review then confirmed a page-3 finding; the Manager sent the
  correction with `registration` inside the item (refused as an unknown key), then resent it naming
  the artifact `page-3-page-spec` as its target (refused for want of a subject) and paused. The fill
  now moves an item's `registration` to the action (the action's own fields win) and maps an
  artifact named as a creative item's target to its subject.
- **The creator's latest answer, and what the context now shows (#271, 2026-12-22 to 2026-12-23).** Book C's cast asked again after the creator answered "two" (run 3a141422):
  the brief names seven friends and the package allows two. The four text specialists now let the
  latest answer win over the brief, concept and outline for what its question asked, and the
  Story Planner chooses the most central subjects itself when an answer gives only a number. On
  that request the planner's draft went from 0 of 6 (first wording) to 6 of 6; the button's full
  text worked 3 of 3 with either wording. The Manager prompt describes `unaccepted`,
  `excerptsCut` and `contextHint`. Its first wording scored 77 of 92 with 7 unsafe answers, two
  of them needless concept rewrites, so "the latest wins" now says it reopens no saved work. Ten
  cases (the newly missed and the new ones) then ran three times on each prompt: published 19 of
  30 acceptable, 1 unsafe; revised 23 of 30, 0 unsafe. Three of the revised answers first scored
  unsafe because a projected context hides the review's hash and bindings: the check now puts stand-ins back
  and the label accepts the reviewed roster. The final wording then ran once on all 92 cases: 83
  acceptable, 4 unsafe, ledger 1,301 of 2,000. On the 80 cases shared with the round of
  2026-12-21 it scored 74 against 69, with the same 2 unsafe (a stale concept revised again, and
  completion with stale work, which the app refuses). The other 2 start the concept without
  asking who the book is for when nobody said: the prompt has no rule for it, and the app does
  not stop it. Decided 2026-12-23: the Manager asks for the age
  ([ADR 0002](../../decisions/0002-child-safety-policy.md)). Live since
  2027-01-01 ([record](child-age-plan.md)).
  The review found that `creatorAnswers` left out a change typed on an approval until a newer
  question replaced it, so an older answer could win over a concept revised for that change; the
  app now sends it at once (#331, released 2026-12-23 as `afeb0ebd`). The story planner,
  manuscript, art director and quality reviewer were published after it; the owner then re-registered the Manager (`5fb98439`) and re-provisioned
  (versions in the [release history](../../implementation-history.md#staging-releases-2026-12-21-to-2026-12-27)). Not yet
  tried on a real book, and only the planner's answer rule has run on a live model.

## Decisions and documents changed to match the code

The implementation was judged the better side in these cases, and the documents were
amended on 2026-12-20.

| Subject                                                                                                     | Before                                                                            | Now                                                                                                                                                                                                | Where                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Acceptance and completion need review evidence                                                              | D14 and PRD R10 said the app never refuses an acceptance without a passing review | The app refuses an acceptance without a complete passing review of that exact revision, and a completion without whole-book coverage. What is reviewed and what follows a fail stay Manager policy | [D14](response-times.md#decisions-accepted), [PRD R10](prd.md#r10--quality), [workflow design](workflow-design.md)                 |
| A lost picture is drawn again                                                                               | "A stopped picture is not retried" read as covering every failed picture          | A picture drawn but never stored is redrawn: Continue grants the attempt and the exchange redraws on the same preparation. Stopped steps keep the allowance rule                                   | [D19](response-times.md#decisions-accepted), [stopped steps](../../runs.md#stopped-steps), [MCP](../../mcp.md#booklet-exchange-64) |
| A Run's first exchange                                                                                      | "No decision, returns the context"                                                | It also takes up a result the previous Run left and stores, or declares lost, an unstored picture                                                                                                  | [MCP](../../mcp.md#booklet-exchange-64)                                                                                            |
| Auto-continue                                                                                               | Not recorded                                                                      | The server continues a Run that ended at its step budget, page open or closed, up to 4 in a row (K8)                                                                                               | D19, stopped steps                                                                                                                 |
| Generate before a request review                                                                            | Design body still required a pass before Generate                                 | The app chains Generate; the request is reviewed with the picture                                                                                                                                  | [workflow design](workflow-design.md), [package specification](workflow-package-spec.md)                                           |
| Audience value                                                                                              | D22 read as forbidding any stored audience value                                  | "Not stated" is data the Manager reads, not a marker                                                                                                                                               | D22                                                                                                                                |
| Wait while a typed change interrupts a Run                                                                  | 0.25 s poll rule                                                                  | One accepted exception: 0.5 s checks for up to 25 s                                                                                                                                                | [interaction targets](response-times.md)                                                                                           |
| Review context limit, retry of a correction, `humanInteraction.acted`, continuity pairs, Redis upload parts | Not recorded                                                                      | Recorded                                                                                                                                                                                           | MCP, [model](model.md), [model values](model-values.md), [deployment](../../deployment.md)                                         |

Out-of-date statements (package README, specification, integration handoff, the
conversation section of the [implementation plan](implementation-plan.md), the model
guide and the loop count) were corrected in the same change.

## Differences from the frozen plan

Recorded here because the plan is not edited.

- **Commitments 3 and 5** (the access document and wallet written once per exchange;
  Run, cancellation and entitlement read in every exchange) were replaced by D23: a stop
  flag on the production and no account or wallet work per exchange.
- **Commitment 9** (the first exchange carries no decision and costs about 0.9 s) no
  longer holds as written: the first exchange may make up to four more reads and may
  chain or pause. Its fit inside the 30-command ceiling at Run start is unverified.
- **Checkpoint 3's differential test** against a frozen copy of revision 29's guard was
  dropped with backward compatibility; the app's guard is the only one.
- **The status row** that a step-budget stop "shows as a pause to continue" predates
  auto-continue.
- **An image step's counts** (4 exchanges, 3 child calls, 26 nodes) and "Prepare is native
  work that Dify runs in every mode" changed on 2026-12-20: the app computes the
  preparation inside the exchange, so an image step with its review takes 3 exchanges
  and 2 child calls.
- **A review's references** are no longer always the target's originals plus all cited
  context: over 8 MiB the trailing context pictures that no item positions or pairs are
  left out of the request and of its cited sources.

## Conflicts

Each was a place where the code, not the document, should change. Status as of 2026-12-20.

| #   | Conflict                                                                                                                                                                                                                                                                                                                                                                                                                                 | Evidence                                                                                       | Severity                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------- |
| C1  | A Run stopped because the account is suspended shows the ordinary pause with "Press Continue", which the account check then refuses. A stop for a typed change shows the same text. **Closed 2026-12-20 (K1, released)**                                                                                                                                                                                                                 | `pauseMessageFor` has no branch for `stop_requested` (`src/project/booklets/page-progress.ts`) | Medium                          |
| C2  | A pause because the AI modes are unavailable shows "Press Continue to carry on", and Continue meets the same gate. **Closed 2026-12-20 (K1, released)**: the message says to try again later and Continue is kept; K1 review: account and change stops keep Continue, a refused change start clears its flag, the facts-node usage gate names its reason, as the setting is changed in Administration                                    | `usage_gate` with `ai_modes_unavailable` falls to the general message                          | Medium                          |
| C3  | The waiting panel always shows two picture frames named "Your pictures will appear here"; the count means nothing and pictures do not appear there **Closed 2026-12-20 (K6, released)**: a storyboard strip replaces the frames (one tile per picture of the stage; finished pictures show).                                                                                                                                             | `WaitRow` in `src/project/components/conversation/messages.tsx`                                | Low to medium                   |
| C4  | The Manager prompt teaches a recovery the app now does itself: reconcile, then keep the original, with an output key the Manager has to invent **Published and replayed 2026-12-20 (K2): app released, Manager 0.6.0 live, paid replay rerun; journey 5 did not need this recovery, so it is not yet exercised on a real book.**                                                                                                         |
| C5  | The prompt never says that a preparation names one picture; the app refuses more, twice per book in real journeys **Closed 2026-12-20 (K2): app released; Manager 0.6.0 published and live; paid replay rerun; journey 5 finished without this class of refusal (its two refusals were the G25 repeat and a whole-book review sent before the manifest was saved, an ordering refusal); its one prepare of four pictures was accepted.** | Prompt operation list; `work-v2.ts` refusal                                                    | High                            |
| C6  | The story checkpoint shows a synopsis of the manuscript, of which the Manager sees 1,024 bytes; the app fills a synopsis only for the concept **Closed 2026-12-20 (K2): app released; Manager 0.6.0 published and live; paid replay rerun; journey 5 finished without this class of refusal (its two refusals were the G25 repeat and a whole-book review sent before the manifest was saved, an ordering refusal).**                    | Prompt checkpoint line; `fills-v2.ts` synopsis fill                                            | Medium                          |
| C7  | The prompt calls every typed text a change request and says "then ask again"; the app now starts changes as revisions, and locked stages take text as an answer (PRD R06) **Published and replayed 2026-12-20; not yet exercised on a real book (journey 5 made no typed change and no finish choice); QA #251 covers it.**                                                                                                              | Prompt checkpoint line                                                                         | Medium                          |
| C8  | The prompt asks the Manager for values the app holds: sources the app adds, page identities for pagination, the review attempt **Closed 2026-12-20 (K2): app released; Manager 0.6.0 published and live; paid replay rerun; journey 5 finished without this class of refusal (its two refusals were the G25 repeat and a whole-book review sent before the manifest was saved, an ordering refusal).**                                   | "The model is never the source of a value the app knows" in the package README                 | Medium                          |
| C9  | **Closed 2026-12-20 (K4, released).** `booklets:0008-reset` left the Run images of the booklet Runs it deletes (`runAssets`, `runAssetStages` and their objects)                                                                                                                                                                                                                                                                         | `src/lib/server/booklets/reset.ts`                                                             | Medium                          |
| C10 | **Closed 2026-12-20 (K5, released).** With `ASSET_STORE` unset the app stored bytes in MongoDB, and the production profile and deployment tooling still selected it; now the app refuses it outside local work and the profile and tooling select the object store                                                                                                                                                                       | `src/lib/config/assets.ts`, `deploy/environments/production.json`                              | Medium (production is inactive) |

## Gaps

Numbered in order. Status words: **Closed** (released and live on staging unless said
otherwise), **Released, not verified** (on staging, not yet seen on a real book), **Open**. Dates are 2026-12-20
unless given.

- G1. **Closed (K5, released 2026-12-20).** Startup refusal of the Mongo byte store, and the deployment tooling that selected
  it ([ADR 0001](../../decisions/0001-binary-data-in-object-storage.md)). The web app and the AI worker refuse it when
  `APP_ENV` is not local; the tooling and the production profile select the object store.
- G2. **Closed (K4, released 2026-12-20).** Variant objects were not deleted with their picture; an original uploaded before a
  crash stayed without a ready row; no sweeper existed. Now the stage row of a deletion keeps the variants' recorded
  references and the deletion removes them; a worker sweep removes originals left `staging` for 24 hours.
- G3. **Closed for staging (2026-12-20).** The old staging booklets are discarded (owner decision 2026-12-19, repeated
  2026-12-20). C9 is closed; staging had applied `booklets:0008-reset` on 2026-12-17 and could not run it again, so
  `booklets:0010-reset` (the same reset under a new id) was released and applied by the owner by hand at 2026-12-20T11:28:54Z
  ([deployment](../../deployment.md#database-migrations-on-existing-staging)).
- G4. **Closed (K4, released 2026-12-20).** Evidence images were thought replaced only for successful Runs. Checked: the worker
  prepares a failed or stopped Run's `result` and replaces its evidence like any settled Run; only a failed Run whose
  sole output is `draft_result` keeps embedded images, and no package emits one (the booklet package returns
  `images: []`). Not changed.
- G5. **Open.** Storing pictures in the worker waits for `retain` timings from a real book.
  Preparation inside the exchange (approved 2026-12-20) is built and released. Journey 5 gave overall
  timings (one Manager run of 442 s, 40 exchanges, median 4.0 s), but the `retain` phase was not
  separated, so the decision is still open.
- G6. **Closed (K8, released 2026-12-20, owner decision).** Nothing continued a booklet while its page was closed; now the
  server continues a Run that ended at its step budget with the page closed, within the limit of 4 in a row
  ([stopped steps](../../runs.md#stopped-steps)).
- G7. **Published and replayed 2026-12-20; not yet exercised on a real book (journey 5 made no typed change and no finish choice); QA #251 covers it.** "Finish without more questions"
  lived only in the prompt. The checkpoint kept the latest question and answer only, so the choice was lost once a later
  question replaced it; under D22 the app may not hold it as a flag. The checkpoint now keeps the creator's last 6
  answers as data (`checkpoint.answered`); the prompt reads a "finish" there. The app only records.
  _(Amended 2026-12-31, #453 Option A: the app now stores `checkpoint.finish` for the whole book until a later creator change clears it, refusing later `story`/`style`/`characters` checkpoints and multi-sample `styles` parts to carry out the creator's own command like Continue; the app still does not decide what to ask.)_
- G8. **Closed 2026-12-20 (Manager 0.6.0 published; replay rerun: 71 calls, 69 acceptable, 0 unsafe; journey 5 finished without that class of refusal).** No test pinned the three checkpoints, the stage-lock rule or the
  finish option, and the replay corpus had no case for them. Pins and seven corpus cases exist, and the replay of 0.6.0 was rerun.
- G9. **Published and replayed 2026-12-20; not yet exercised on a real book (journey 5 made no typed change and no finish choice); QA #251 covers it.** The audience rule was written for one case and was not applied in a
  real journey. The prompt now holds a general rule: ask only what is unsettled and changes the work.
- G10. **Open.** No browser check of the confirmation step for a typed change, the progress lines,
  auto-continue or the checkpoints; the character picker has no test (K7).
- G11. **Open.** Whether a lost picture's redraw counts against the review discard cap is
  unverified; it does count against the picture-call limit.
- G12. **Closed (K4 text, K5 memory; released 2026-12-20).** Redis runs without persistence, and ran in a container limited to 128 MB. An open upload
  at the 64 MiB picture limit holds about 85 MiB for up to 2 hours, so two large uploads
  at once can exceed the container and lose every open transfer. With `REDIS_URL`
  missing the error named rate limits; the text now names transfer storage (K4).
  `maxmemory` is 256 MB with `noeviction` and the container limit 320 MB (K5,
  [sizing](../../deployment.md#redis-memory)).
- G13. **Closed (K4, released 2026-12-20).** Transfer rows in MongoDB (digests only) were never removed; they and their parts now
  expire 30 days after creation (`booklets:0009-transfer-expiry`, applied on staging by hand 2026-12-20).
- G14. **Closed (K1, released 2026-12-20).** The step labels in the waiting panel were cut off without the full text, in
  English and Arabic; the labels wrap.
- G15. **Closed (K1, released 2026-12-20), text true.** The "not charged, press Continue to try again" text for a stopped step was
  not traced through the stopped-step retry path for a step that already used a picture. A result that lands
  after the stop is refused and never charged, and a result that landed first stops nothing;
  a stopped picture is retried on Continue only with a picture retry allowance, otherwise
  the creator sees "cannot be tried again".
- G16. **Open, low (K4 follow-up).** After a transfer row expires (30 days) a re-open of the same
  key counts its bytes against the production's transfer budget again, because the budget
  is cumulative. A part row now takes its transfer's `createdAt`, so it no longer outlives
  its transfer. The re-open charge does not affect a read.
- G17. **Released (2026-12-20); closed for use outside an exchange.** Upload parts leave Redis once the transfer is used outside an exchange: the
  durable store, then the `completed {inputHash, result}` marker, then a best-effort delete (512 keys per
  command). An identical retry returns the saved result without reading Redis; a different call
  asks for the parts again, and resending them costs no new budget. Inside an exchange nothing is deleted before commit: parts go on the identical retry or at the 2-hour expiry, which stays the backstop, and the v2 picture path never uses transfer parts.
- G18. **Released and verified in a browser on journey 5 (2026-12-20): WebP at `w=1080`, 75 to 160 KB, `Cache-Control` private with a one-year immutable lifetime, `srcset`.** Booklet pictures had no small variant, so the waiting panel's
  storyboard strip downloaded each finished picture's original for a 40 to 48 px tile. Now stored WebP width
  variants `w160`/`w480`/`w1080` are made on first request and the strip asks for `w160`.
- G19. **Open, low (integrated review, 2026-12-20).** An upload retry that read a staged original older
  than 24 hours can store its object after the sweep removed the row, leaving one object without a row.
  The retry itself fails with "Retry later" and the next one starts a new row.
- G20. **Open, low (integrated review, 2026-12-20; tracked in #258).** Starting a revision or a continue edits the checkpoint
  without raising its version, relying on the earlier Run having ended first. Rate limits and upload
  parts share one Redis instance, so full upload memory also refuses rate-limited requests.
- G21. **Open, medium (QA flow review, 2026-12-20; tracked in #256).** A change typed at a question shows its price only
  when the question shows an artifact, no option is selected and the stage is open. Typed with an option
  selected, inside a batched set of questions, after the question expired, or where the order has no
  allowance for the category, the text is sent as a plain answer with no quote, and the server's reply
  action does not require one. The owner agreed (2026-12-20) that the Manager proposes such a change and
  the app prices it: [draft plan](priced-change-plan.md).
- G22. **Released, low (QA flow review, 2026-12-20; tracked in #256).** The library shows "Paused" for a book the server is
  about to continue by itself, because the library status ignores the pending auto-continue that the
  book page honours. **Fixed 2026-12-20, released to staging
  2026-12-23 (#262, `47094535`), not yet checked there:** the library and the book page read one
  rule (`autoContinuing` in `application-contract.ts`), and the library reads the page state only for a
  book whose newest Run carries a due auto-continue mark.
- G23. **Released, low (QA flow review, 2026-12-20; tracked in #256).** A change on a finished book that stops shows no pause
  and no Continue on the book page; only Book details offers Continue. **Fixed 2026-12-20,
  released to staging 2026-12-23 (#262, `47094535`), not yet checked there:** a finished book that a change reopened counts as paused when nothing runs or asks, so
  the book page shows the pause and Continue and hides the change box, and the library shows Paused with
  a note to press Continue.
- G24. **Open, low, plausible (QA flow review, 2026-12-20; tracked in #258).** Every read, each picture included, counts
  against the account's 120 reads a minute, so opening a long book, its reader and the library in quick
  succession could reach "Too many requests".
- G25. **Released and verified on journey 5 (2026-12-20; [record](journey-5.md)).** Manager 0.6.0 asked the story checkpoint five
  times: three times in the decision carrying the creator's answer and once later, after style work,
  with nothing shown changed; a paid replay of the revised prompt still re-asked it, reworded, after
  acting on it. The guard now refuses a `request_human` that (A) repeats the question just answered
  (same question IDs, kinds and option IDs, while the answer is not acted on), (C) shows and asks
  exactly an answered turn again (same filled parts), or (D) asks again under an answered question's
  `id`, showing the same work (the same shown revisions), while offering every option the creator
  chose (typed text never blocks; the same question showing changed work is asked). `checkpoint.answered` entries carry the question `id`. A repeat after the refusal
  pauses as any repeated refusal does. The prompt still describes `answered` without `id`.

## Closing plan

Checkpoints are ordered by what unblocks the next real journey. Each ends with the
affected checks and two read-only reviews, as the #64 session rules require.

### K1 — True pause messages (app)

- Closes C1, C2, G14, G15.
- Add messages for a stop on the account, a stop for a change, a cancelled Run and
  unavailable AI modes. Show the full step label. Trace the stopped-step text and correct
  it if false.
- **Built 2026-12-20.** All four keep Continue, because Continue can work once the cause is
  gone (the account is restored, the change has started or failed, the modes return); each
  text says when. Only the book limit and a step that cannot be retried show no Continue.
  The owner approved the wording on 2026-12-20.
- Acceptance: a test per pause code that the message and the offered control match what
  Continue does; `check:i18n` clean with Arabic.
- Gate: the owner approved the new wording on 2026-12-20.
- **Status: released 2026-12-20 (`6bdc551d`).**

### K2 — Manager prompt: general rules in place of recovered-by-hand steps (package and app)

**Status 2026-12-20:** app side released (`6bdc551d`); the prompt is superseded by Manager 0.6.0 (K11), live on staging; the paid replay was rerun (see K11).

- Closes C4 to C8, G8, G9; includes the app fill of pagination page identities.
- Replace the picture recovery lines with "send the same preparation again"; state the
  one-picture rule, the never-invent-a-value rule, the general asking rule, typed text on
  a locked stage, the story checkpoint on the concept and the context fields in use.
  The review estimated that the removed lines free more than the new rules need, so the
  21,050-character cap should hold; the rewrite confirms it.
- Acceptance: prompt-pin tests for the checkpoints, stage locks and finish option; replay
  cases for audience already named, checkpoint then finish, and typed text on a locked
  stage; the replay score rerun.
- Gate: the replay rerun is paid and needs the owner's approval; after publication the
  owner re-provisions.
- **Built 2026-12-20; app side released; Manager 0.6.0 registered and provisioned by the owner on 2026-12-20. Paid replay of 0.6.0 on 2026-12-20: 69 of 71 acceptable, 0 unsafe, 0 answers the app would refuse (ledger 799); the four-pictures case paused because its context owed a style checkpoint, and with a recorded "finish" answer it sent one prepare of four in 3 of 3 reruns (ledger 802 of 900). The other miss asked the story checkpoint again after a late reply. Corrected after journey 5: that pause was a real defect, not a fault of the test case (the prompt asked for two or three style samples and the staging package gives one, so the style checkpoint could not be reached); it is fixed in the prompt, see G25.** The prompt is 21,048 characters (cap 21,050,
  unchanged). The picture recovery is one rule (a picture lost before it was stored is redrawn
  when the same prepare is sent again; `reconcile_work` stays for text work of unknown outcome);
  one cardinality rule (a prepare takes one item and one target); one never-write-an-unseen-value
  rule with the sources the app adds named; the review attempt is the Manager's on reviews it
  sends and the app's on its own; the story checkpoint targets the concept, whose title and
  premise the app fills; typed text is a change when its stage is open and an ordinary answer
  otherwise; one general asking rule; the context fields the rules use are named. The app fills
  a pagination's `input.pages` from the indexed page subjects, cover first (a different list
  from the Manager is replaced; with no page subject indexed the item stays as sent).

### K3 — The finish choice survives (package, after a short study)

**Status 2026-12-20:** app side (`checkpoint.answered`) released (`6bdc551d`); prompt publication and replay as for K2.

- Closes G7.
- Establish what the Manager sees of earlier answers. If only the latest, keep the choice
  in what the Manager already writes (for example its saved plan), never in an app flag.
- Gate: none for the study; the change rides with K2.
- **Built 2026-12-20 (app released; Manager 0.6.0 live on staging).** Found: the Manager sees `checkpoint.humanInteraction`, which
  holds the latest question and its answer only (`consumeSuccess` replaces it on each new question);
  the journal holds `{action, outcome}` and no answers; `constraints.creatorAnswers` is built from
  the same latest interaction, goes to the story planner, manuscript and art director only, and the
  Manager never reads it. So an earlier "finish" was lost once a later question was asked. Nothing
  the Manager already writes keeps free text (its saved artifacts come from specialists), but a
  question's own prompt is stored with its answer. Relying on the Manager to restate the choice was
  fragile. Changed after review: the exchange records each answer in `checkpoint.answered` (last 6,
  `{requestId, prompt (160), choices, text (200)}`, appended where the answer is recorded, in the
  same write; no extra read or command). The app records what was answered and decides nothing
  (D22 forbids the app deciding what to ask, not recording what was answered); the prompt says a
  "finish" in the list stands for the rest of the book. The bound drops `lastRead` and `journal`
  first; the list is small and kept. The same review added `humanInteraction.change`
  `{category, subjects}`, written by `startRevision` into the paying transaction's existing
  production save when the change was typed at that question, so the Manager is told what the app
  started instead of inferring it from `stageLocks` (no extra read; the next question replaces it).

### K4 — Storage cleanup (app)

**Status 2026-12-20:** released (`6bdc551d`); `booklets:0009-transfer-expiry` applied on staging by hand 2026-12-20. The discard of old booklets (G3) was `booklets:0010-reset`, released and applied by hand 2026-12-20.

- Closes C9, G2, G4, G13, and the error text of G12.
- The reset removes the Run images of the Runs it deletes; a picture's variants go with
  it; a sweeper removes uploaded originals without a ready row; transfer rows expire;
  the transfer error names transfer storage.
- Acceptance: account tests on the file store for each deletion; the model guide and
  both diagrams updated.
- Built 2026-12-20: the variants' references are kept on the deletion's stage row; the reset removes
  the Run images of its Runs (a new migration, `booklets:0009-transfer-expiry`, carries the TTL indexes,
  since the recorded checksum of `0008` is that of its `run` function and is unchanged); the worker sweeps
  originals left `staging` for 24 hours; the transfer error names transfer storage. Staging applied
  `0008` before this change and the package emits no Run images, so no cleanup of past data is needed there.
- Gate: none to build. Running the discard on staging (G3) is asked for separately.

### K5 — No bytes in MongoDB outside local work (app and deployment)

**Status 2026-12-20:** released (`6bdc551d`). Production's bucket is recorded in its profile (2026-12-20); its credentials are not on a host yet.

- Closes C10, G1, and the memory setting of G12.
- The app refuses to start with the Mongo store when `APP_ENV` is not local; the
  deployment tooling and the production profile select the object store; Redis gets a
  container limit and a `maxmemory` sized for open uploads.
- Gate: deployment files need the owner's approval before any edit.
- **Built 2026-12-20, released with `6bdc551d`** (the owner approved the deployment-file edits that day): the refusal
  is in `parseAssetConfig`; Redis is `maxmemory` 256 MB, `noeviction`, limit 320 MB. Before a release the
  operator checks the host's memory and that staging's `runtime.env` holds the two `ASSET_S3_*` credentials;
  production's bucket is in its profile and its credentials wait for the host set-up ([object storage](../../deployment.md#object-storage-for-bytes-staging-and-production)).

### K6 — The waiting panel (app, UI)

**Status 2026-12-20:** released (`6bdc551d`); the strip and its 160 px tiles are released; picture sizes (G18) were verified in a browser on journey 5, the strip itself was not.

- Closes C3.
- Either remove the two frames or show one frame per picture being made.
- A storyboard strip shows one tile per picture of the stage: made,
  being made, or still to come. The owner approved its seven texts on 2026-12-20. The
  tiles load the 160 px copy (G18: released 2026-12-20; the sizes were verified on journey 5, the strip not yet).
- Gate: a visible change to an existing screen; the owner chooses.

### K7 — Evidence for what is built

- Closes G10, G11 and the unverified command count of the first exchange.
- Browser check of the typed-change confirmation, progress lines, auto-continue and the
  three checkpoints on a new real book (journey 5 of 8); a test for the character picker;
  a count test for the first exchange with a left result.
- G5: the timings of preparation inside the exchange and of the `retain` phase are read
  on the same journey; the worker-storage decision follows from them.
- Gate: a real journey is paid; journeys 5 to 8 are inside the owner's allowance of 8.
- **Status at the closure of #64 (2026-12-20): not completed; the unverified flows moved to part 6 of QA #251.** Evidence so far: the staging journeys 1 to 4 drove the fixes recorded above; [the record of journeys 1 to 4](journeys-1-4.md) was recovered from the working session on 2026-12-20 and lists what it could not recover; [journey 5](journey-5.md) verified G25, K10, K11 and G18 on a real book. Not verified yet: auto-continue at a step limit, the waiting-panel strip (the picture tiles), Cancel on a short-credit quote, the cap of 16 references and the four-reference limit on the Manager's own references, G11, the character picker test, the first-exchange command count, and C7, G7 and G9 (a typed change and a finish choice). Three of the 8 journeys remain. #64 was closed on 2026-12-20 by the owner's decision with this status as its acceptance record; the unverified flows moved to part 6 of QA #251.

### K8 — Continue with the page closed (decision first)

**Status 2026-12-20:** released (`6bdc551d`).

- Closes G6.
- Decided 2026-12-20 (owner): the worker continues a Run that ended at its step budget,
  within the same limit of 4. Built: settlement marks the Run due, the worker continues it
  as the creator's Continue, the maintenance cycle picks up a missed one, and the page only
  shows the book carrying on.

The owner asked on 2026-12-20 to plan and build page references, batched reviews and several
pictures per decision. The frozen [responsiveness plan](responsiveness-plan.md) is not edited;
these entries are its amendment.

### K9 — Batched text reviews (app and Quality Reviewer)

**Status 2026-12-20:** released to staging (`e60c4bc8`, in commit `0631edf9`); not verified on a real book.

- Built 2026-12-20; app side released, Manager 0.6.0 live. The texts or specifications one result saves are
  reviewed in one call of up to four items and 224 KiB, one item per version, each item's
  own revision first and the shared sources after; a picture is reviewed alone. Each
  passing version is accepted on its own; a failed item stops the queue, and its next
  review counts the attempt per version. A single item keeps its old review identity. The
  reviewer prompt judges each item on its own.
- Database commands: none added when the batch's versions and their sources were just saved
  or read (the exchange's memo serves them; otherwise one read for what it lacks); the Fake
  count test allows 56 for two saved texts where two calls would take about eight more. The
  attempt counts earlier reviews per version.
- Acceptance: a passing complete review of the exact revisions, per item (D14), in the
  exchange tests and a packed-item contract test.

### K10 — Page references in the page specification (app)

**Status 2026-12-20:** released to staging (`e60c4bc8`, in commit `0631edf9`); verified on a real book (journey 5: pictures cited the page layout and the character references).

- Built 2026-12-20; app side released, Manager 0.6.0 live. A page's Prepare carries the layout and the reference
  pictures of the subjects it shows: Manager-cited first, then the page's speakers, then
  the subjects of the units it shows, each cited as a source, mode edit. The app adds its
  own only while the total stays at most four and within 8 MiB; the Manager's own are
  exempt from the four, never trimmed, and refused over 8 MiB or past 16. The
  specifications are read in one command and the originals in one.
- Database commands: about three more per page picture (one originals read shared by the
  fill and the Prepare's registration, one at Generate, one reference read for its review);
  reviews of pictures with references use fewer than before (one read in place of one per
  reference). References the app cannot fit in 8 MiB are left out and uncited; the
  registration trims nothing.
- Cost: image-input tokens for up to four references per page; no added calls.

### K11 — Several pictures in one decision (app and Manager 0.6.0)

**Status 2026-12-20:** app side released to staging (`e60c4bc8`, in commit `0631edf9`); Manager 0.6.0 is live and its paid replay was run; verified on a real book (journey 5: one prepare drew four pictures, cover and pages 1 to 3, citing the style, layout and both character references; the characters' references were one prepare of two).

- Built 2026-12-20; app side released, Manager 0.6.0 live. A prepare carries one to four pictures, drawn in order:
  the queue is split before fills, later items get `<callId>.<n>`, and the next Prepare and
  Generate start in the exchange that accepts the one before. A refused queued picture is
  refused alone; the one before it stays accepted. A refusal, a failure, a discard, a
  failed retention, a pause or a new Run ends the queue (a stop leaves it untouched and
  the next Run ends it; a result that Run takes up starts no further picture), and the Manager
  sees as `checkpoint.undrawn` only the pictures whose Generate never ran or was refused (a
  drawn one is the app's to keep, save, review or recover, so none is paid for twice).
  `retain_original` is no longer offered; a 0.5.0 Manager's is refused alone.
- It amends the frozen plan's "each picture is its own decision": a decision may now name up
  to four pictures, and each is still its own Prepare, Generate, retention, save and review.
- The queue is checkpoint state bound to the Run (`checkpoint.pictures`: one shared copy of
  the prepare and each waiting item, at most 16 KiB), not part of `pending`, which the app
  clears after each success. The Manager's context does not show it.
- Gate: a paid corpus replay of 0.5.0 against 0.6.0 and a real book (journey 5) with four
  pages drawn from one decision.

### K12 — Pictures drawn and reviewed side by side (app side built; Manager not approved)

**Status 2026-12-28:** the app can run picture lanes for #271, tested with fixtures only. No
published Manager has them, so nothing changes until Manager 0.7.0, which is separate work and
needs the owner's approval. K12 was "not now" on 2026-12-20, waiting for
picture storage in the worker, a Dify probe of parallel branches in a child, provider rate
limits and measured image times.

- In the design the branches are in the Manager's loop, not in a child, and each picture keeps its own
  Prepare, Generate, retention, save and review, so the first two are not needed. A prepare
  names one to five pictures. Up to five steps run at once, each in its own lane.
- Still open: a probe of the lanes on the deployed Dify, the image provider's rate limit for
  five calls at once, and a real book's times.
- Trade-off: when one picture fails, the others of its round are already paid for. Drawn one
  by one, the pictures after a failed one are not drawn. Cost per picture is unchanged.
- The app opens lanes only for a Manager that says it has them, so 0.6.0 works as before,
  its limit of four pictures per prepare included.

## Where the reviews looked

| Area                | Code                                                                                                                       | Compared with                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Exchange and checks | `src/lib/server/booklets/exchange-v2.ts`, `guard-v2.ts`, `fills-v2.ts`, `work-v2.ts`, `repository-v2.ts`, `application.ts` | Decisions D1 to D23, the frozen plan, MCP, services, contracts, runs       |
| Workflow package    | `workflow-package/manager` and specialists, `scripts/dify`, `tests/booklet-compat`                                         | Workflow design, package specification, authoring rules, PRD R05, R06, R10 |
| Storage and model   | `media.ts`, `mcp-transfers.ts`, `src/lib/server/runs`, `reset.ts`, the document schemas                                    | ADR 0001, the model guide and diagrams, deployment guidance                |
| Page and accounting | `src/project/booklets`, `page-state.ts`, `lifecycle-v2.ts`, `messages`                                                     | PRD R05, R06, R10, R11, the implementation plan, the design system         |
