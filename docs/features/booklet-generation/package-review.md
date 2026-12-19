# Booklet package review: conflicts, gaps and closing plan

Review of the implemented #64 package against the documents and recorded decisions,
made on 2026-12-20 at `main` 417b9a84 (owner request in the #64 session). Four read-only
reviews covered the exchange and its checks, the workflow package, storage and the data
model, and the creator's page and accounting. The findings below were checked against
the code unless marked unverified. Nothing here changes authority: each checkpoint
names the approval it needs.

The [responsiveness plan](responsiveness-plan.md) is frozen and was not edited; where it
differs from the code, this document is the record.

## Decisions and documents changed to match the code

The implementation was judged the better side in these cases, and the documents were
amended on 2026-12-20.

| Subject                                                                                                     | Before                                                                            | Now                                                                                                                                                                                                | Where                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Acceptance and completion need review evidence                                                              | D14 and PRD R10 said the app never refuses an acceptance without a passing review | The app refuses an acceptance without a complete passing review of that exact revision, and a completion without whole-book coverage. What is reviewed and what follows a fail stay Manager policy | [D14](response-times.md#decisions-accepted), [PRD R10](prd.md#r10--quality), [workflow design](workflow-design.md)                 |
| A lost picture is drawn again                                                                               | "A stopped picture is not retried" read as covering every failed picture          | A picture drawn but never stored is redrawn: Continue grants the attempt and the exchange redraws on the same preparation. Stopped steps keep the allowance rule                                   | [D19](response-times.md#decisions-accepted), [stopped steps](../../runs.md#stopped-steps), [MCP](../../mcp.md#booklet-exchange-64) |
| A Run's first exchange                                                                                      | "No decision, returns the context"                                                | It also takes up a result the previous Run left and stores, or declares lost, an unstored picture                                                                                                  | [MCP](../../mcp.md#booklet-exchange-64)                                                                                            |
| Auto-continue                                                                                               | Not recorded                                                                      | The open page continues a Run that ended at its step budget, up to 4 in a row                                                                                                                      | D19, stopped steps                                                                                                                 |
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

## Open conflicts

Each is a place where the code, not the document, should change.

| #   | Conflict                                                                                                                                                                           | Evidence                                                                                                  | Severity                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------- |
| C1  | A Run stopped because the account is suspended shows the ordinary pause with "Press Continue", which the account check then refuses. A stop for a typed change shows the same text | `pauseMessageFor` has no branch for `stop_requested` (`src/project/booklets/page-progress.ts`)            | Medium                          |
| C2  | A pause because the AI modes are unavailable shows "Press Continue to carry on", and Continue meets the same gate                                                                  | `usage_gate` with `ai_modes_unavailable` falls to the general message                                     | Medium                          |
| C3  | The waiting panel always shows two picture frames named "Your pictures will appear here"; the count means nothing and pictures do not appear there                                 | `WaitRow` in `src/project/components/conversation/messages.tsx`                                           | Low to medium                   |
| C4  | The Manager prompt teaches a recovery the app now does itself: reconcile, then keep the original, with an output key the Manager has to invent                                     | Prompt lines on `reconcile_work` and `retain_original`; `lostGenerate` and the output-key fill in the app | High                            |
| C5  | The prompt never says that a preparation names one picture; the app refuses more, twice per book in real journeys                                                                  | Prompt operation list; `work-v2.ts` refusal                                                               | High                            |
| C6  | The story checkpoint shows a synopsis of the manuscript, of which the Manager sees 1,024 bytes; the app fills a synopsis only for the concept                                      | Prompt checkpoint line; `fills-v2.ts` synopsis fill                                                       | Medium                          |
| C7  | The prompt calls every typed text a change request and says "then ask again"; the app now starts changes as revisions, and locked stages take text as an answer (PRD R06)          | Prompt checkpoint line                                                                                    | Medium                          |
| C8  | The prompt asks the Manager for values the app holds: sources the app adds, page identities for pagination, the review attempt                                                     | "The model is never the source of a value the app knows" in the package README                            | Medium                          |
| C9  | `booklets:0008-reset` leaves the Run images of the booklet Runs it deletes (`runAssets`, `runAssetStages` and their objects)                                                       | `src/lib/server/booklets/reset.ts`                                                                        | Medium                          |
| C10 | With `ASSET_STORE` unset the app stores bytes in MongoDB, and the production profile and deployment tooling still select it                                                        | `src/lib/config/assets.ts`, `deploy/environments/production.json`                                         | Medium (production is inactive) |

## Gaps

**Decided, not built**

- G1. Startup refusal of the Mongo byte store, and the deployment tooling that selects
  it ([ADR 0001](../../decisions/0001-binary-data-in-object-storage.md)).
- G2. Variant objects are not deleted with their picture; an original uploaded before a
  crash stays without a ready row; no sweeper exists.
- G3. Old staging booklets are not yet discarded (owner decision 2026-12-19); C9 must
  close first.
- G4. Evidence images are replaced by references only for successful Runs. Whether a
  failed Run's evidence carries images is unverified.
- G5. Storing pictures in the worker waits for `retain` timings from a real book.
  Preparation inside the exchange (approved 2026-12-20) is built; its saving is not yet
  measured.

**Promised to the creator, partly built**

- G6. Nothing continues a booklet while its page is closed; auto-continue is the page's.
- G7. "Finish without more questions" lives only in the prompt. The checkpoint keeps the
  latest question and answer only, so whether the choice survives a later question is
  unverified; under D22 the app may not hold it as a flag.
- G8. No test pins the three checkpoints, the stage-lock rule or the finish option, and
  the replay corpus has no case for them. The replay score in the package README is for
  the prompt before these were added.
- G9. The audience rule is written for one case and was not applied in a real journey.
  A general rule is needed: ask only what is unsettled and changes the work.

**Built, weakly covered**

- G10. No browser check of the confirmation step for a typed change, the progress lines,
  auto-continue or the checkpoints; the character picker has no test.
- G11. Whether a lost picture's redraw counts against the review discard cap is
  unverified; it does count against the picture-call limit.
- G12. Redis runs without persistence, in a container limited to 128 MB. An open upload
  at the 64 MiB picture limit holds about 85 MiB for up to 2 hours, so two large uploads
  at once can exceed the container and lose every open transfer. With `REDIS_URL`
  missing the error names rate limits.
- G13. Transfer rows in MongoDB (digests only) are never removed.
- G14. The step labels in the waiting panel are cut off without the full text, in
  English and Arabic.
- G15. The "not charged, press Continue to try again" text for a stopped step was not
  traced through the stopped-step retry path for a step that already used a picture.

## Closing plan

Checkpoints are ordered by what unblocks the next real journey. Each ends with the
affected checks and two read-only reviews, as the #64 session rules require.

### K1 — True pause messages (app)

- Closes C1, C2, G14, G15.
- Add messages for a stop on the account (no Continue; contact route), a stop for a
  change (wait, no Continue) and unavailable AI modes (try later). Show the full step
  label. Trace the stopped-step text and correct it if false.
- Acceptance: a test per pause code that the message and the offered control match what
  Continue does; `check:i18n` clean with Arabic.
- Gate: the owner approves the new wording before release.
- Gate: none beyond the session's standing approvals; new wording is shown to the owner.

### K2 — Manager prompt: general rules in place of recovered-by-hand steps (package and app)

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

### K3 — The finish choice survives (package, after a short study)

- Closes G7.
- Establish what the Manager sees of earlier answers. If only the latest, keep the choice
  in what the Manager already writes (for example its saved plan), never in an app flag.
- Gate: none for the study; the change rides with K2.

### K4 — Storage cleanup (app)

- Closes C9, G2, G4, G13, and the error text of G12.
- The reset removes the Run images of the Runs it deletes; a picture's variants go with
  it; a sweeper removes uploaded originals without a ready row; transfer rows expire;
  the transfer error names transfer storage.
- Acceptance: account tests on the file store for each deletion; the model guide and
  both diagrams updated.
- Gate: none to build. Running the discard on staging (G3) is asked for separately.

### K5 — No bytes in MongoDB outside local work (app and deployment)

- Closes C10, G1, and the memory setting of G12.
- The app refuses to start with the Mongo store when `APP_ENV` is not local; the
  deployment tooling and the production profile select the object store; Redis gets a
  container limit and a `maxmemory` sized for open uploads.
- Gate: deployment files need the owner's approval before any edit.

### K6 — The waiting panel (app, UI)

- Closes C3.
- Either remove the two frames or show one frame per picture being made.
- Gate: a visible change to an existing screen; the owner chooses.

### K7 — Evidence for what is built

- Closes G10, G11 and the unverified command count of the first exchange.
- Browser check of the typed-change confirmation, progress lines, auto-continue and the
  three checkpoints on a new real book (journey 5 of 8); a test for the character picker;
  a count test for the first exchange with a left result.
- G5: the timings of preparation inside the exchange and of the `retain` phase are read
  on the same journey; the worker-storage decision follows from them.
- Gate: a real journey is paid; journeys 5 to 8 are inside the owner's allowance of 8.

### K8 — Continue with the page closed (decision first)

- Closes G6.
- Needs a decision: the worker continues a Run that ended at its step budget, within the
  same limit of 4, or the present behaviour stays and the page says so.

## Where the reviews looked

| Area                | Code                                                                                                                       | Compared with                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Exchange and checks | `src/lib/server/booklets/exchange-v2.ts`, `guard-v2.ts`, `fills-v2.ts`, `work-v2.ts`, `repository-v2.ts`, `application.ts` | Decisions D1 to D23, the frozen plan, MCP, services, contracts, runs       |
| Workflow package    | `workflow-package/manager` and specialists, `scripts/dify`, `tests/booklet-compat`                                         | Workflow design, package specification, authoring rules, PRD R05, R06, R10 |
| Storage and model   | `media.ts`, `mcp-transfers.ts`, `src/lib/server/runs`, `reset.ts`, the document schemas                                    | ADR 0001, the model guide and diagrams, deployment guidance                |
| Page and accounting | `src/project/booklets`, `page-state.ts`, `lifecycle-v2.ts`, `messages`                                                     | PRD R05, R06, R10, R11, the implementation plan, the design system         |
