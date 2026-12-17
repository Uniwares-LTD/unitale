# Booklet responsiveness implementation plan

## Remaining work: the unattended run (from 2026-12-16)

This section governs all work left in issue #64. Where it differs from
[Execution](#execution), [Standing approvals](#standing-approvals-requested) or
[Owner actions](#owner-actions-that-remain), this section wins. Those sections stay as
the record of checkpoints 0 to 7. The checks, design commitments, halt conditions and the
[go/no-go pass rule](#gono-go-pass-rule) still apply unchanged.

### Where things stand

- **Done and on staging:** checkpoints 0 to 7, the fix release, and checkpoint 9 items 1
  (end delay: 136–164 s → about 1 s) and 2 (Manager 0.4.0 registered as revision 31).
  Stage 1 is complete. The owner sitting is done: worker concurrency 3, `imageChecks` 2,
  `maxImageCalls` 22, both AI modes Fake. `_staging` is `98e4c0b` (PR #162, the question
  reply carries its context).
- **Stage 2a halted (2026-12-15 rerun): 0 of 5 Fake books finished.**
  - Books 3, 4 and 5 paused on purpose after the first question. In book 3 the Manager's
    concept request carried `idea: "Two snails racing to the garden party"` and an
    audience. The Fake planner ignored both and saved "The Little Lantern" with the
    audience placeholder (`fake-results.ts`, case `concept`).
  - The real Manager saw content that contradicts the brief and tried to revise it. The
    correction rule refused, because the Fake reviewer passed the content with no
    findings. That is a deadlock: Fake mode cannot finish a book with a real Manager. Run
    7d's refused title correction had the same cause.
  - Book 1 also stopped after its concept; its pause text was not captured. Book 2 never
    started: the journey script's sign-in page timed out, a fault of the script.
  - PR #162 worked: every decision after an answer had its context, and no reply was too
    large.
  - Evidence: `output/stage2/stage2a-rerun-summary.md`.
- **Approval caps are used up.** Every merge and release since 2026-12-15 was approved
  one by one, and the 10 Fake journeys of standing approval 8 are spent. The approvals
  below replace the 2026-12-12 caps for the remaining work.

### Findings verified on 2026-12-16 and their fixes

Verified by three read-only agents against `3fe370c` and by the stage 2a records.

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Checkpoint |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| F1  | Fake text ignores the request. The concept, outline and manuscript tell the fixed lantern story whatever the idea, and copy the brief's audience placeholder, although the Manager's item `input` carries `idea` and `audience`                                                                                                                                                                                                                                    | Fake text follows the request: its idea and audience come from the item `input`, else from the concept in `sources`, else from the brief. Titles, premises, beats and page text name that idea. The outline, manuscript and every later text take their title and premise from the concept in `sources`, so all artifacts agree (Run 7d's refused title correction was such a mismatch). Local test: a whole Fake book names the item's idea and one title throughout. The `TEST SAMPLE <tag>:` prefix and the fixed-text repeat rule stay | R1         |
| F2  | Staging's MCP limits are the defaults (request 64 KiB, tool result 31 KiB, response 64 KiB). The [integration handoff](workflow-package/integration-handoff.md) and [MCP guide](../../mcp.md) require 2 MiB, 16 MiB and 32 MiB. A context passes 31 KiB once the book has text, and a picture step's reference originals (up to about 10.7 MiB of base64) cannot fit at all                                                                                        | Set the documented values on staging before stage 2b (owner input O1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | R1         |
| F3  | A question decided together with a save (for example `[save_revision, request_human]`) is sized before the save. The reply after the commit can be larger by up to the 48 KiB contents bound, and it then pauses with the question already committed                                                                                                                                                                                                               | Recompute the context inside the transaction, with the session-bound database, before the `ask` size check. Test: `[save_revision (about 6 KB), request_human]` with `toolResultBytes` between the two sizes rolls back                                                                                                                                                                                                                                                                                                                    | R1         |
| F4  | When a decision both asks and sends work, the question's size estimate reads the facts a second time (`exchange-v2.ts` `decisionContext`). A question on its own reads them once                                                                                                                                                                                                                                                                                   | `decisionContext` accepts the facts already read for the same snapshot                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | R1         |
| F5  | A Run that was deferred and then succeeded keeps its old `failure` and `failureDetail` (`worker.ts` `defer` sets them; `jobs.ts` `settleAiJob` never clears them). The Run's detail then shows a failure on a successful attempt (`runs/service.ts:742`, diagnostics). Run 5 is an example                                                                                                                                                                         | The worker's `succeeded` settlement removes both fields. An administrator's accept (`resolveAiJob`) keeps them, because its audit event already records why. No accounting record changes. Test in `tests/accounts/ai-worker.test.ts`                                                                                                                                                                                                                                                                                                      | R1         |
| F6  | `tests/initializer.test.ts:250` compares a path built from the working directory (`c:`) with one from `realpath` (`C:`)                                                                                                                                                                                                                                                                                                                                            | Compare with `await realpath(source)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | R1         |
| F7  | `test:booklet-application` can exceed 600 s at teardown. Not reproduced: two runs passed 33/33 in about 125 s. Each time, `mongod` ignored SIGINT and was killed after 10 s. A slow or full disk stretches this (C: was 95 % full, 14 `mongo-mem-*` folders in %TEMP%)                                                                                                                                                                                             | Stop the in-memory server with a bounded timeout. Validation runs this suite alone. The agent reports the disk state and deletes nothing                                                                                                                                                                                                                                                                                                                                                                                                   | R1         |
| F8  | A decision's context is up to about 125 KiB in practice: full `contents` (48 KiB) and `latest` (32 KiB), escaped once more as a string. At about 0.12 s per KiB of prompt, 48 KiB costs about 5.8 s per decision                                                                                                                                                                                                                                                   | Question 2 decided as default C1 below. Package 0.5.0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | R4         |
| F9  | Checkpoint 9 item 8: "one conditional update, no transaction" holds only for decisions that write no revision, work row or asset                                                                                                                                                                                                                                                                                                                                   | Item 8 builds only its first part: reads in parallel before the transaction, one production update inside it. The path without a transaction is dropped                                                                                                                                                                                                                                                                                                                                                                                    | R3         |
| F11 | (2026-12-16, after R1's release) Exchanges take 8–10 s in Fake mode with no provider work in the app, and one with a single chain step timed out at 10 s. The R2 meter shows each staging MongoDB command costs about 60 ms, and an exchange sends 105–166 of them. A local profile of one 5-page compose with its reviews: 425 commands in one transaction, 214 of them repeated reads with the same result. See [MCP: database cost](../../mcp.md#database-cost) | Cut the commands to what the work needs: read each record once per transaction (entitlement, call origins, revisions, the Manager-model setting), cache the validated booklet policy per process by its configuration key without the Manager graph, compute the usage, cost and bounds aggregates once per exchange, and write the production once at close. Command ceilings in `booklet-exchange.test.ts` guard the result. Database latency itself is out of scope (owner, 2026-12-16)                                                 | R2 (first) |
| F10 | Checkpoint 9 item 3 mixes plain removals with removals that need the D23 suspension flag                                                                                                                                                                                                                                                                                                                                                                           | Split it. 3a (first-use upserts, the hold and lot sweep, the wallet write-back, the job reread, the revisions read when no artifact has one) goes in R2. 3b (the access read and the suspension write, replaced by the D23 flag) goes in R3. Test: an expired hold is still released at settlement                                                                                                                                                                                                                                         | R2, R3     |

### Decided defaults (settled up front)

Approved by the owner on 2026-12-16, with O1 to O4 and N1 to N9. An agent never stops
to ask about it.

| #   | Subject                                             | Default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | How much context each turn carries (question 2)     | Every decision context keeps today's facts. `contents` holds each current revision as an excerpt instead of the full text: its kind, revision ID, byte length and the first 1 KiB. Full text is read with `read_document`. `latest.result` is left out once its proposal is saved, and only its status and reference stay. The bytes are counted before escaping, and the whole context stays under 24 KiB, which fits even the default limits. Package 0.5.0 tells the Manager to read the full text when it judges content. Manager-named sections are not built |
| C2  | Opening context as a Start input (item 4)           | Built in 0.5.0 if the Manager's Start form accepts an app-filled input over 4,000 characters without raising any Dify limit. Checked first with a probe app. If not, item 4 is dropped and recorded; that is not a halt                                                                                                                                                                                                                                                                                                                                            |
| C3  | HTTP node in place of the exchange (item 11)        | Measured on a probe app at the start of R4. Adopted in 0.5.0 only if it saves at least 0.5 s per exchange and `route` reads its reply without a new code node. Otherwise recorded and dropped                                                                                                                                                                                                                                                                                                                                                                      |
| C4  | Internal routing between the app and Dify (item 12) | Out of this plan: a host change for Infrastructure. Proposed to the owner as a follow-up issue in the final report, not created by the agent                                                                                                                                                                                                                                                                                                                                                                                                                       |
| C5  | Dify credential read (item 5)                       | Cached per process for 60 s. A key changed in Administration applies within a minute                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| C6  | D23 suspension flag (item 3b)                       | Suspending an account or cancelling a booklet sets `stopRequested` on its active productions. The next exchange reads it under its condition and ends the Run with a pause. An absent field means not flagged, so no migration                                                                                                                                                                                                                                                                                                                                     |
| C7  | Audience marker (question 3)                        | A new brief stores the neutral audience `Not stated`, which tells the Manager nothing about what to ask. The 0.5.0 prompt treats it, and the old marker text in existing briefs, as an audience not given. No schema change                                                                                                                                                                                                                                                                                                                                        |
| C8  | Measurement after each checkpoint                   | 1 real journey after R2 and after R3, so the AI modes stay Real and need no switch; the full stage 2 set (5 Fake, 1 real) after R1 and R4. Each report uses `responsiveness.report` and `booklets.inspect`, as stage 2 does                                                                                                                                                                                                                                                                                                                                        |

### Checkpoints

One branch, `task/64-responsiveness`. Each checkpoint is one PR into `main`, merged with
a merge commit, then one release to staging through `promote-to-environment`, then its
staging measurement. The next checkpoint starts from the merged `main`. Every checkpoint
meets the [done rule](#rules-for-unattended-work): the checks, its tests, two clean
read-only reviews and docs in the same change.

| Checkpoint                    | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Staging steps after its release                                                                                                                                                                                       | Needs the owner             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| R1 Unblock stage 2            | F1, F3, F4, F5, F6, F7. The staging journey script is committed as `scripts/staging/journey.mjs` and named in the source map: it reads the test account by path and never prints it, waits for the composer after a chosen option, and retries a sign-in page that times out once. Every later measurement uses it                                                                                                                                                                                                                                                                                                                                                                                                                          | Set the MCP limits (F2). Stage 2a: 5 Fake journeys. The mode switch to Real. Stage 2b: 1 real journey and the go/no-go report under the [pass rule](#gono-go-pass-rule). A pass continues to R2; a failure halts      | O1, and O2 if no admin file |
| R2 App removals               | First F11 (the database-call reduction), then checkpoint 9 items 5 (Run start waits, with C5), 6 (delivery hops to the page; load `build-ui`), 13 (log the change-stream failure and time `scope` and the account check) and 3a                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 1 real journey (the modes stay Real). Report against R1's figures                                                                                                                                                     | None                        |
| R3 State on the production    | Items 9 (counters, D21), 10 (read model, with a lazy fill for running productions), 8 first part (F9), 3b (C6). One model change: the [model guide](model.md), its JSON example, both diagrams, `docs:booklet-model`. No migration and no index                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 1 real journey. Settlement figures equal R1's for the same inputs, or halt                                                                                                                                            | None                        |
| R4 Manager and reviewer 0.5.0 | One package revision: C1 (context excerpts), C2 (item 4), C3 (item 11, after its probe), item 7 (Dify node cuts in the Manager and the Quality Reviewer), C7. Prompt changes are reviewed read-only before they ship. The simulator, compat tests and the 500-execution limit as in checkpoints 4 and 6. **Rollback-safe:** the app-side parts (C1's excerpts, C7's audience value, item 7's child hint, C2's Start input) apply only when the exchange call declares the 0.5.0 contract; a call without it gets today's context and marker. Test: a 0.4.0-shaped exchange after R4 gets the full context and the old marker. So R4's app part can ship before 0.5.0 is registered, and re-registering revision 31 stays a working rollback | Sync the draft, refresh the MCP catalog, publish the reviewer, register 0.5.0. 5 Fake journeys, mode switch, 1 real journey. Report against R1. Rollback: re-register revision 31 and republish the previous reviewer | None with the admin file    |
| R5 Acceptance (checkpoint 8)  | Up to 3 real acceptance journeys, the documentation, the final integrated review of `main` against the base before PR #125, and the final report with C4's follow-up proposal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | None beyond the journeys                                                                                                                                                                                              | Final acceptance            |

**Status (2026-12-16).** R2 and part of R3 are built together on the branch, for one
staging measurement:

- R2: F11, items 5, 6 and 13, and 3a;
- R3: 3b (C6) and item 9 (D21).

Items 10 and 8's first part wait for the next checkpoint. Two parts of the build differ
from item 9's text; D21's wording was amended to match on 2026-12-16:

- cost, steps and elapsed time come from a usage refresh after each reply, because the
  worker and Dify write those records outside the exchange; a cost limit can be passed
  by the calls in flight;
- the open-work counts in the context are still read exactly, once per exchange.

**R4 app part (built, gated).** The exchange tool takes `contextContract: "0.5.0"`. A call
that declares it gets C1's context (excerpts in `contents`, no `latest.result` once its
proposal is saved as a revision, a 24 KiB cap) and C7's audience `Not stated`; a call
without it gets today's context and marker, so revision 31 re-registers as a rollback.
Over the cap, the app trims in this order: each excerpt to 256 bytes, then the excerpts,
then an unsaved `latest.result` (named as omitted); the guard's facts are never trimmed,
and a note `contextTrimmed` lists what was. The package side (0.5.0 prompts, Dify cuts,
C2, C3) is not built. No model or schema change.

See the [history](responsiveness-history.md).

**Measured after the release (`r2-after-1`, 2026-12-16).** Staging, Fake specialists.

- **Exchanges:** 14, median 0.85 s and at most 2.1 s, against `r2-base-1`'s median 8.0 s
  and 10.6 s. Median 37.5 database commands instead of 105. None timed out.
- **A turn now:** the Manager's decision takes about 4.4 s and the exchange tool node
  about 2.0 s, of which the app is 0.85 s; about 1.5 s more is Dify's own loop time.
- **How the book ended:** it got further than `r2-base-1` (concept to the sample
  specification), then paused because the Manager's sample-image `prepare` was refused
  three times:
  - it gave the style source an invented revision ID;
  - its copy of the style content no longer matched the source.

  The five stage 2a journeys also paused on Manager copy or correction errors. The page
  showed the general failure message instead of the pause reason.

### Next steps (proposed 2026-12-16, after r2-after-1)

The app is now about 11 % of a turn. The remaining time is the Manager's decisions and
Dify's overhead per tool node, and the books stop on what the Manager copies. The order
below follows that.

| Step           | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Gate and measurement                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Fix 1 (R3 fix) | **The app derives what the Manager cannot copy.** In `prepare`, the specification and style contents come from the cited source revisions; the Manager's copy is no longer required, and a copy that differs is replaced. A source whose `revisionId` is wrong is resolved by its `artifactId` and `contentHash`, which bind the content exactly. **The guard's own stops** (`app_refused`, `loop_guard`) show the page's general pause message, not the failure message; the guard's technical text is not shown. Tests in `booklet-exchange.test.ts` replay `r2-after-1`'s two refused requests. | 1 Fake journey (`r3-fix1-1`). It is expected to reach the sample image.                                                             |
| R4 app part    | C1 excerpts and the C7 neutral audience, gated on a declared 0.5.0 context contract (being built on `task/64-r4-app`). A 0.4.0 call gets today's context. C1 needs Fix 1, because a Manager that sees excerpts cannot copy full contents.                                                                                                                                                                                                                                                                                                                                                          | Ships with Fix 1 or right after it. It has no effect until 0.5.0 is registered.                                                     |
| R4 package     | Probes first: C2 (Start input over 4,000 characters) and C3 (an HTTP node instead of the exchange node, kept only if it saves at least 0.5 s). Then 0.5.0: read the full text only when judging content, item 7's node cuts, C7, and whichever of C2 and C3 passed. Prompt changes get a read-only review (N9).                                                                                                                                                                                                                                                                                    | Sync, publish and register on staging. 5 Fake journeys, the owner's mode switch, 1 real journey. Rollback: re-register revision 31. |
| R3 rest        | Items 10 (read model) and 8's first part (F9). Deferred: about 0.3–0.5 s a turn against about 7.5 s. They are built only if, after R4, the app is still over 1 s median per exchange or a context still passes 24 KiB.                                                                                                                                                                                                                                                                                                                                                                             | Decided from R4's measurement. If built, 1 real journey.                                                                            |
| R5             | Acceptance as planned: up to 3 real journeys, the final integrated review and the report with C4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Final acceptance by the owner.                                                                                                      |

Follow-ups outside the steps:

- **The proposed `aiJobs` index:** needs approval.
- **After a rollback:** a suspension made while the previous release is live sets no
  `stopRequested`, so before rolling forward the agent re-applies the flag to in-progress
  productions of suspended accounts. This is needed only if a rollback happens.
- **A redundant read:** a woken copy dropped because a read started after its poll causes
  one more read. This is bounded and left as is.

A fault found on staging is fixed on the same branch as a fix PR, reviewed like a
checkpoint, merged and released. At most two fixes per checkpoint; a third is a halt.
**Mode switches.** No administrator sign-in file exists (O2), so the owner switches the AI
modes. There are three switches: Fake → Real after R1's Fake journeys, and Real → Fake → Real
around R4's Fake journeys. R2 and R3 measure on Real and need none. At each switch the agent
asks once and waits; that wait is not a halt.

**Journey cap.** A fix's re-measurement repeats only its checkpoint's journeys. If that
would pass N6's cap, the agent halts with the report.

If R1's Fake journeys still pause on content the real Manager rejects, the first fix
makes the Fake text follow the request further (the field it contradicts, read from the
Manager's pause reason). The Fake reviewer stays without findings: it must not invent
problems to unlock corrections.

### Model-value slices (proposed 2026-12-17)

Owner, 2026-12-17: "we don't want to over-fit the prompts to this specific failure. I
want a broader audit and improvement." The audit is in
[Values the booklet models produce](model-values.md). Its rule: the model is never the
source of a value the system already knows. Of the 24 refusals in 133 staging
exchanges, 3 were identities and 1 a copy; 10 were request shapes and 8 choices outside
a known set. The slices are grouped by class, not by incident, and replace the
incident-led proposals of the same day.

| Slice | Class                          | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Where                 |
| ----- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| V1    | 1. System identity             | **Cite by artifact ID.** `revisionId` and `contentHash` become optional wherever the Manager cites a revision (service sources, `request_human` targets, `record_acceptance`, `complete`). For specialist sources and `request_human` targets the app resolves the current revision when the action runs, so a revision saved earlier in the same decision can be cited. `record_acceptance` and `complete` instead bind to the revision that was reviewed (`acceptanceReview`, `manifestReview`), never to the current one, so a later save is never accepted unreviewed. A supplied value that is stale is refused with the current one named, never upgraded silently. `record_acceptance` derives hash, targets and assets from the revision; reviews derive `targetHash`, `targetIds` and reference positions; `index` can take a story-planner proposal's subjects by `{callId}` (class 4: today a new subject ID that differs from the proposal's is found only at save); the app mints `invocationId` and `mutationKey` when they are absent. Fix 1's `derivePrepareInputs` becomes one table of source-derived fields per operation. Pack `constraints` win over the model's; prepare `settings` are checked against the purchased canvas and format at registration; `compose.pageIds` and `descriptionRevisionId` are checked to exist; `fence` is dropped from child requests. All additive: the 0.4.0 package keeps working. | App                   |
| V2    | Refusals                       | **Every refusal the Manager can receive names the stored value or the action that resolves it.** "Booklet record not found." says which record and which ID; capacity messages name the limit and the count; "Unsupported action" lists the actions; identity mismatches name the stored values (stored values may be echoed; the model's own input still is not). Refusals reach the model only as notes cut at 500 characters (160 in the journal), so the stored value or action comes first in each message. A table-driven test lists every Manager-reachable message and fails on one whose hint does not survive those cuts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | App                   |
| V3    | Context honesty                | Gated on the 0.5.0 context contract. `sources` follow the index order and name what they leave out; the five `*Complete` flags become lists of the omitted IDs; the stand-in `latest` after a refusal is marked; pointers to documents and "read its document" refusals name `read_document`, which 0.5.0 reaches through its own tool node (the exchange keeps `noReads`); each revision appears once, in `sources`, and elsewhere by artifact ID, so the hashes leave the context. The Generate work's sources and evidence, which the picture fallback asks for, are derived by `{callId}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | App, gated on 0.5.0   |
| V4    | 3. Known sets and shapes       | The 0.5.0 Manager prompt states each action's shape once, as a template per operation (today several shapes are prose only, the book manifest has none), and the context lists each service's operations and each kind's allowed values as fixed tables; which step comes next stays the package's decision (D22). If Dify's structured output accepts a nested schema, `actions_json` gets one with enums for `action`, `service`, `operation`, `kind` and `pageRole`; a C2-style draft probe settles this first. The prompt drops the save-then-cite instruction V1 makes unnecessary, mentions the omission lists of V3, says excerpts are excerpts and adds the `read_document` node for full text. It also fixes two lines in both `decide` and `decide-strong`: one promises full contents, and the audience question is triggered by the old marker text, which 0.5.0's `Not stated` would never match.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Package 0.5.0         |
| V5    | 1–3 in the specialists         | Each `pack` node fills `kind` (single-kind operations), `subjectId` (from the target or page), and matches items by position; a model mistake fails the item, not the run. The reviewer's coverage comes from its request; the page composer's canvas, direction, pages, `noText`, lettering text, kind and speaker come from the constraints and manuscript (the model gives text ID and split points), and compose copies panels from the layout; the art director's facts and style come from their sources. Membership checks for `speaker`, beat and unit subjects, `evidenceIds` and `{statement, source}` provenance drop unknown values with a limitation. The reviewer prompt's `orderedPixelInputs` is supplied or removed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Package 0.5.0         |
| V6    | 5. Claims shown to the creator | `request_human` character, location and synopsis parts may cite a target and let the app inline the stored text; quoted text that remains is checked against the target's content. The pause reason and milestone labels keep the prompt's no-progress rule; the page keeps showing its own pause messages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | App and package 0.5.0 |

Class 4 (IDs the model mints) is checked for format and uniqueness; its two gaps are in
V1.

**Order.** V1 and V2 together as one checkpoint PR after Fix 1's release; they also
help the 0.4.0 package, and one Fake journey measures them. V3 ships in R4's package PR, since both act only once 0.5.0 is registered. V4,
V5 and the prompt half of V6 join the R4 package, so 0.5.0 is one package round with one
read-only prompt review (N9), measured by R4's 5 Fake journeys and its real journey.

**Acceptance.** Measured over R4's journeys against the baseline above: refusals at most
5 % of exchanges, none of class 1 or 2; no field of class 1 to 3 in the audit left
silently accepted; the V2 test green; and each Fake journey reaching the end or a pause
the Manager chose. The audit's tables are updated with the outcome. Specialists are
simulated in Fake mode, so only R4's real journey exercises V5; a V5 fault found there
is a fix, not a miss of the Fake rule. A miss of these figures is not a halt under N8,
which judges timing: it is reported with the refusals that caused it and carried into
R5, unless a book stops on it, which is a fix as for any staging fault.

**Journeys.** 13 of N6's 20 Fake journeys are used with `r3-fix1-1`; V1 and V2 add one
and R4 keeps its five, leaving one in reserve.

**Approvals these slices need beyond N1 to N9** (asked once, in one message):

- **V1 and V2 as a checkpoint** under N3. N3's cap of 5 then holds: #176 and #180 are
  used, V1 + V2, R4 (with V3) and R5 follow. R3 rest, if R4's measurement calls for it,
  would be a sixth and is asked for then.
- **N9 widened** from "those R4 lists" to the V3 to V6 prompt and package changes.
- **N5 widened** to sync and publish the story planner, manuscript, art director and page
  composer for V5 (today only the Manager drafts and the Quality Reviewer), and to one draft
  probe app for V4's nested structured output.

### Owner inputs, given once before R1

| #   | Input                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | Done 2026-12-16 (owner; `settings.get` confirms; kept over the tighter 12 MiB and 26 MiB). Staging MCP limits (Administration → Application settings → MCP): `requestBytes` 2097152, `toolResultBytes` 16777216, `responseBytes` 33554432, `timeoutMs` 10000 (unchanged). These are app limits, not Dify limits. If a reply this large then fails inside Dify, the agent records it and keeps C1's 24 KiB context, which avoids it |
| O2  | Optional, recommended: an administrator sign-in in `~/.config/unitale/staging/administrator.json` (`{"email": "…", "password": "…"}`). With it, an agent does O1, the mode switches, the registration of 0.5.0 and a rollback, and nothing else in Administration. Without it, each of those waits for the owner                                                                                                                   |
| O3  | Approval of the defaults C1 to C8 and of the approvals below                                                                                                                                                                                                                                                                                                                                                                       |
| O4  | Disk: C: was 95 % full. The agent may delete `%TEMP%\mongo-mem-*` folders left by test runs when C: has less than 10 GB free, and nothing else                                                                                                                                                                                                                                                                                     |

### Standing approvals for the remaining work

Granted by the owner on 2026-12-16 for R1 to R5. Whoever starts an implementing agent repeats, in its
first message, the approvals the owner granted and their caps.

| #   | Approval                                         | Scope and cap                                                                                                                                                                                  |
| --- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | Commit, push, open and update PRs                | Branch `task/64-responsiveness` only; one PR per checkpoint and per fix                                                                                                                        |
| N2  | Delegated read-only reviews                      | Two per checkpoint state, at most three rounds                                                                                                                                                 |
| N3  | Merge into `main`                                | The checkpoint and fix PRs of N1 that meet the done rule, with merge commits; at most 5 checkpoints and 10 fixes                                                                               |
| N4  | Release `main` to staging                        | Through `promote-to-environment`, one per merged PR of N3. No data migration and no host change; additive indexes only if a checkpoint names them                                              |
| N5  | Change staging Dify                              | Sync Manager drafts, refresh the MCP catalog, sync and publish the Quality Reviewer, and create, run and delete probe apps named "Unitale … probe [staging]" for C2 and C3. No limit is raised |
| N6  | Runs on staging, on the test account             | At most 20 Fake journeys and 8 real-provider booklets in all, Continue presses included. Manager decisions and real specialists are paid calls                                                 |
| N7  | Administration on staging by an agent (needs O2) | O1's values, the AI mode switches, registering the Manager revision of R4 (or revision 31 for a rollback), and provisioning a policy only if R4 changes it. Nothing else                       |
| N8  | Continue past each measurement without asking    | When the [pass rule](#gono-go-pass-rule) holds at R1 and R4, and at R2 and R3 when no row is worse than R1 by more than its 0.3 s risk margin. A miss halts with the report                    |
| N9  | Package and prompt changes                       | Those R4 lists, each with a read-only review before it ships                                                                                                                                   |

**Never done by an agent:** anything in production; new issues (C4 is proposed in the
report); force pushes or branch deletion; raising a Dify limit; host or Infrastructure
changes; Administration beyond N7; anything over a cap.

**Halts:** the conditions under [Rules for unattended work](#rules-for-unattended-work)
still apply, with the caps above in place of the old ones. After a compaction the agent
reads this section, its checkpoint's row and the last [progress diary](responsiveness-history.md#progress-diary)
entry before it acts.

## Contract and decisions

- **Requirements:** [Booklet responsiveness](response-times.md), accepted by the product
  owner on 2026-12-11: targets rows 1-9, decisions D1-D20 (D21 to D23 added on 2026-12-14), requirements R1-R10 and the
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
- **Handbook baseline:** `C:\misc\code\uniwares\handbook` at
  `5c9a0c43951e13461de4845ce12825e2a320e832`, since checkpoint 0's review. The plan was
  drafted at `a0f19d37dbb913ca6e5b55197340852b57016acc`.
- **Scope:** the booklet Manager package, the app's booklet MCP tools, the AI worker's
  run following and settlement, the book page and library reads, policy and
  administration settings, and measurement.
- **Exclusions:**
  - moving the Manager loop into the app (D1);
  - HTTP request nodes (D17), until [checkpoint 9](#9-remove-then-slim-owner-review-2026-12-14)
    measures them (owner, 2026-12-14);
  - a control to stop a running step;
  - production deployment, which follows the existing release process.

### Targets and time limits

Decided by the owner on 2026-12-13. The implementing agent does not reopen it.

- **A target is a goal.** The times in [response-times.md](response-times.md) are what
  the work aims for and what the reports measure. No code stops, fails or restarts a
  booklet action because it passed a target time. A round over its target is recorded
  and reported, and nothing else happens to it.
- **Only these stop work that is running,** and each is a guard against stuck work:

  | Guard                                 | Value                                    | What happens                                                                 |
  | ------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------- |
  | Step limit, a picture's Generate call | 5 minutes (`runs.imageStepSeconds`, 300) | The worker stops the Run; the creator sees a pause and can continue (D19)    |
  | Step limit, any other specialist call | 3 minutes (`runs.otherStepSeconds`, 180) | The same                                                                     |
  | Dify's own Run limits                 | 1,200 s and 500 steps on staging         | Dify stops the Run; it pauses as today. This plan does not change them       |
  | One MCP call                          | 10 s (`mcp.timeoutMs`)                   | The tool node fails, the Run fails, and Continue resumes from the saved work |

  The owner kept the two step limits at 5 and 3 minutes and asked that they can be
  changed in Administration → Application settings → Runs, without a release. 0 turns
  one off. Checkpoint 7 builds them.

- **Waits that only look again.** Every other time in this plan ends a wait, not the
  work: the worker's 5 s and 2 s stream waits read the run's state and follow it again,
  the long poll's 25 s returns empty and the page asks again, and the 20 s "taking
  longer than usual" line is a message. A new wait added during implementation follows
  the same rule: when it passes, look again or tell the creator, and leave the work
  running.
- **The go/no-go is a report, not a guard.** Its [pass rule](#gono-go-pass-rule) decides
  whether the rollout goes on without the owner. It never stops a Run.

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

| Question                                               | Answer from source                                                                                                                                                                                                                                                                                      | Evidence                                                                                                                                                             | Effect on the plan                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Does paused time count toward the run time limit?      | No. Dify has two limits: a step and time limit checked between nodes, and a wall-clock timer that stops the run when it fires. Both restart on every resume, and the timer is cancelled during a pause                                                                                                  | graphon `graph_engine/layers/execution_limits.py:66-72,85-121`, `graph_engine/graph_engine.py:242-261,312-317`; dify `core/app/apps/execution_coordinator.py:83-148` | A question may wait as long as its form allows. No probe                                                                                                                             |
| Can an if-else read a tool node's `json` output?       | No. `json` is a list, selectors follow object keys only, and a selector that finds nothing fails the node                                                                                                                                                                                               | graphon `runtime/variable_pool.py:192-302`, `utils/condition/processor.py:90-93`                                                                                     | `route` never reads `json`                                                                                                                                                           |
| Can an if-else read a tool result another way?         | Yes. An MCP tool that declares an output schema and returns structured content exposes each top-level key as its own variable. The app's MCP handler already does both, and the transport probe's code node already reads one this way                                                                  | dify `core/tools/mcp_tool/tool.py:108-112`; `src/lib/server/mcp/handler.ts:116,213`; `scripts/dify-transport-probe.mjs:131`                                          | `route` reads `[exchange, next]` directly, with no `next` code node. Reply keys avoid `text`, `files` and `json`, which are the node's own outputs. Probe confirms it for an if-else |
| Does Dify report an MCP tool error to the workflow?    | No. The error flag is read nowhere; an error is handled like a success with text                                                                                                                                                                                                                        | dify `core/mcp/types.py:885` (only occurrence)                                                                                                                       | The exchange always answers with structured content and a `next`, also for refusals and its own failures                                                                             |
| Does a tool node have a time limit?                    | No per-node limit and none for a workflow-tool call. A child is bounded only by its own run limits                                                                                                                                                                                                      | graphon `entities/base_node_data.py:17-22,133-151`; dify `core/tools/workflow_as_tool/tool.py:119-131`                                                               | The worker stops long steps (checkpoint 7). No probe                                                                                                                                 |
| Is there a read of one node execution by its ID?       | No. Only the full list for a run                                                                                                                                                                                                                                                                        | dify `controllers/console/app/workflow_run.py:286-311`                                                                                                               | The readback keeps the run's node list. It is the fallback only, because the worker records child results at once (checkpoint 2a)                                                    |
| Do image blocks from an MCP tool reach a child?        | Yes by reading each step: image blocks become the tool node's `files`, and a child's file or file-list Start variable accepts them. No size check was found in Dify                                                                                                                                     | dify `core/tools/mcp_tool/tool.py:88-91`, `core/tools/workflow_as_tool/provider.py:34-41`; graphon `nodes/tool/tool_node.py:238-248,338-351`                         | Kept. First run end to end in the real-provider journey of checkpoint 5, with a fallback decided below                                                                               |
| Can a Start input carry the opening context?           | In Dify, yes: only the variable's own `max_length` is enforced. In the app, not today: registration treats a Start input as a creator input, capped at 4,000 characters (`src/lib/contracts/runs.ts:378-379`), and the loop has no path that skips its first exchange. Checkpoint 9 item 4 proposes one | dify `core/app/apps/base_app_generator.py:230-301`; `src/lib/server/runs/dify-capabilities.ts:100-118`                                                               | Not built in this plan (commitment 9). Recorded as a later way to save about 0.6 s on rounds that start a Run                                                                        |
| Does stopping a run stop a child that is running?      | No. The child is a separate run with its own task; nothing forwards the stop. It ends by itself or at its own limit. Dify marks the parent's node as failed at once, while the child still runs                                                                                                         | dify `core/tools/workflow_as_tool/tool.py:119-131`, `core/app/apps/workflow/app_generator.py:203-215`, `core/app/workflow/layers/persistence.py:204-213,466-474`     | A stopped step is retried at once; its first call is logged and looked up afterwards (checkpoint 7). Probe confirms what the parent's record shows                                   |
| Can the app stop the child itself?                     | No. Both stop endpoints need the run's task ID. A child's task ID is a random value made inside Dify, and it is not a system variable, so neither the stream, the run record nor the child exposes it                                                                                                   | dify `core/app/apps/workflow/app_generator.py:215`, `core/workflow/system_variables.py:22-38`                                                                        | No stop of a specialist is built. No probe                                                                                                                                           |
| Can the app find a child's run afterwards?             | Yes by reading. The console API lists an app's runs with status and start time; a run's detail carries its inputs, status, duration and tokens. A child inherits its parent's trigger type                                                                                                              | dify `controllers/console/app/workflow_run.py:195-284`, `fields/workflow_run_fields.py:123-128`, `core/tools/workflow_as_tool/tool.py:119-126`                       | The abandoned-call lookup (checkpoint 7). Probe confirms a child is found by its call ID                                                                                             |
| Is there a fixed wait in a question's pause or resume? | No. The stream ends at the pause; submitting the form starts the resume at once on the same run. The worker follows it through the run's events stream                                                                                                                                                  | dify `core/app/apps/streaming_utils.py:35-63`, `services/human_input_service.py:265-288`                                                                             | Row 2 has no hidden wait. Probe measures the actual time                                                                                                                             |

The source default for both of Dify's run time limits is 3,600 s; the
[staging deployment](../../staging-first-deployment.md) guide says 1,200 s. The plan does
not depend on the value. It only bounds how long the abandoned-call lookup keeps looking,
which is fixed at 65 minutes.

Parallel branches are used only inside the Quality Reviewer child (commitment 7), never
inside the Manager's loop, so that open question from the requirements does not arise.

### What each budget figure rests on

| Figure                                         | Value         | Status                          | Source, or what settles it                                                                                                                                                                         |
| ---------------------------------------------- | ------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP tool node transport, per exchange          | 0.6 s         | Measured                        | Transport probe, 30 runs, median 598 ms                                                                                                                                                            |
| Code node                                      | 0.12 s        | Measured                        | Transport probe                                                                                                                                                                                    |
| Decision on the shipped strong model           | 2.1 s         | Measured                        | Checkpoint 4 replays of today's model (`gpt-6-luna`): median 2.1 s and 2.2 s                                                                                                                       |
| Decision on today's model, at the baseline     | 1.9 s         | Measured                        | Baseline, 16 decisions; the replays above supersede it                                                                                                                                             |
| Database round trip                            | 14 ms         | Measured                        | Baseline                                                                                                                                                                                           |
| Decision on the fast model                     | 1 s           | Not shipped                     | No fast candidate passed checkpoint 4's bar; only the "faster model" columns use it                                                                                                                |
| App time per exchange                          | 0.3 s         | Bounded; 82 ms measured locally | Checkpoint 3: 33 database commands for a three-action exchange (the test's ceiling is 34, the plan asked for 20), median 82 ms on the local replica set. Staging is not measured yet: stage 1 does |
| Other Dify nodes: round, text step, image step | 0.5, 0.8, 1 s | Assumed                         | Checkpoint 0 measured 0.33 s of loop nodes per iteration                                                                                                                                           |
| Child workflow start-up                        | 0.12 s        | Measured                        | Checkpoint 0: 0.12 s median, 0.23 s max                                                                                                                                                            |
| Question pause and resume                      | 2.48 s        | Measured                        | Checkpoint 0: 2.48 s median, 8.83 s worst timed answer                                                                                                                                             |
| Run start or resume                            | 0.3 s         | Assumed                         | Checkpoint 2a staging part                                                                                                                                                                         |
| Delivery to the page                           | 0.5 s         | Assumed                         | Checkpoint 2b staging part                                                                                                                                                                         |
| Wait for a child result                        | 0.3 s         | Assumed                         | Checkpoint 5                                                                                                                                                                                       |

### Shipped strong model view

The setting ships as Strong, so every decision costs the measured 2.1 s, not the 1 s the
"faster model" columns assume. The derived rows of
[response-times.md](response-times.md#derived-rows-recomputed-with-the-probe-figures)
(loop-probe figures, 1 s decision) each hold one Manager decision, so each moves up by
1.1 s. Same method, model and specialist work excluded; derived, not measured end to end:

| Case                                    | With the probe figures, 1 s decision | Shipped strong model, 2.1 s decision | Target typical / worst | Against the target                                 |
| --------------------------------------- | ------------------------------------ | ------------------------------------ | ---------------------- | -------------------------------------------------- |
| Conversation round, answer inside a Run | about 5.4 s                          | about 6.5 s                          | about 5.4 s / none     | Over the accepted typical; no worst time to miss   |
| Conversation round that starts a Run    | about 4.5 s                          | about 5.6 s                          | 4.1 s / 5 s (accepted) | Over the typical and over the 5 s worst            |
| Text step, review passes (row 3)        | about 7.4 s                          | about 8.5 s                          | 5.5 s / 8 s            | Over the typical, and over the worst time by 0.5 s |
| Image step, one check (row 4)           | about 9.5 s                          | about 10.6 s                         | 6.5 s / 10 s           | Over the typical, and over the worst time by 0.6 s |

- **The text and image rows miss their worst-case targets** as shipped: row 3 by about
  0.5 s and row 4 by about 0.6 s, before the 95th percentile adds its own spread. Rounds
  that start a Run also miss row 2's 5 s worst by about 0.6 s, which the
  [decided response](#if-a-figure-misses) already expected for the strong model.
- D17's recorded alternative (HTTP request nodes, about 0.7 s saved per exchange) would
  bring row 3 to about 6.4 s (three exchanges) and row 4 to about 7.8 s (four): inside the
  worst times, still over the typical ones.
- The [pass rule](#gono-go-pass-rule) reads these rows as measured on staging. The owner
  chose on 2026-12-14 to judge stage 2 on the strong model against this view (question
  j); a fast model that passes the replay bar, or D17's alternative, stay the levers if
  the measured rows miss it.

### If a figure misses

Decided now, so no checkpoint waits for a ruling. The implementing agent applies the
first lever that fits and reports it. A response that leaves a typical target missed is
allowed only up to the go/no-go, where the [pass rule](#gono-go-pass-rule) halts the work
and the owner sees it.

| Finding                                                                        | Decided response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The skeleton loop or child start-up puts a derived row over its typical time   | In order: remove nodes from the branch that misses; merge the review's two exchanges into one where the reviewer's result needs no decision. If a row still exceeds its worst time, halt and ask the owner about D17's recorded alternative                                                                                                                                                                                                                                                                                                                                                                                         |
| Image blocks do not reach a child's file input                                 | The exchange sends the reference locators instead, and the child loads its references the way revision 29 does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| No fast model passes checkpoint 4's bar                                        | Both decide nodes use today's model, and the setting ships as `strong`. Rows 2-4 were then expected over their typical times and inside their worst ones: about 4.1 s, 6.2 s and 7.3 s, from the baseline's 1.9 s decision and before the loop probe. With the loop probe's transport and the measured 2.1 s decision, rows 3 and 4 also miss their worst times and rounds that start a Run come to about 5.6 s; see the [shipped strong model view](#shipped-strong-model-view). Work continues up to the go/no-go, where the owner chooses: accept it, add the Start input of commitment 9 as new work, or take D17's alternative |
| An exchange needs more than 20 round trips                                     | Move reads out of the transaction into the parallel pre-read, then drop reads the action list does not need. Halt only if a three-action exchange still exceeds 0.8 s on the local replica set. Checkpoint 9 replaces this bar with 6 sequential round trips                                                                                                                                                                                                                                                                                                                                                                        |
| A stopped step's child keeps running                                           | Expected. The step is retried at once with a new call ID; the first call is logged and looked up afterwards (checkpoint 7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The probe's if-else cannot route on the tool's variable                        | Add a `next` code node after `exchange`: one more node and about 0.12 s per exchange. Report the derived rows with it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| The probe shows a stopped parent's node record differs from the source reading | No halt. The worker marks the step failed itself when it stops a Run, so the rule does not depend on Dify's record. Report the difference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| The probe cannot find a child's run by its call ID                             | The lookup of checkpoint 7 is not built. The stop and retry records still ship, and the report shows each abandoned call as "outcome not known"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Revision 29 fails its Run on the new release (stage 1)                         | Halt before the owner sitting. The rollback path must work before the new Manager is registered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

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
3. **One transaction per exchange.** It keeps what the credit transaction and its
   `readWallet` guarantee (`src/lib/server/store/credits.ts`). Checkpoint 9 items 3 and 8
   propose changes to the first two points below; the suspension write waits for that
   checkpoint's question 1:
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
     provider readback at once, not after 1 s. Checkpoint 3 says what happens when the
     result is still missing later.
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
   - Usage, costs and bounds are computed only when a turn can dispatch paid work, with the three aggregates run in parallel. Checkpoint 9 item 9 proposes counters in
     their place (D21).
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
   decision and returns the context and `next: decide` or `decide-strong`. Checkpoint 9
   item 4 proposes a Start input instead, pending that checkpoint's question 2.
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

Written so that an agent can do every remaining checkpoint without asking. The owner
runs them with Opus agents (2026-12-13).

- **One session, no stop for context.** The agent goes from one checkpoint to the next
  in the same session and does not stop to ask for a fresh session or a compaction.
  The client compacts the context by itself. So that nothing is lost when it does, the
  agent writes the checkpoint's entry under
  [Verified progress](responsiveness-history.md#progress-diary) before starting the next one, and
  after a compaction reads that entry, this section and the next checkpoint's section
  again before it acts. This replaces the Handbook's pause above about 200K tokens, by
  the owner's decision of 2026-12-13; the written record is still required.
- **Starting a checkpoint.** In a fresh session, or after a compaction:
  1. run `npm run handbook:check` and read what it lists; load the `work-on-task` skill;
  2. read this plan's [Contract](#contract-and-decisions),
     [Design commitments](#design-commitments), [Checks](#checks), the checkpoint's own
     section and its row in [Where each checkpoint starts](#where-each-checkpoint-starts);
  3. read the last entry under [Verified progress](responsiveness-history.md#progress-diary) and
     start from the branch it names.
- **Branches.** Superseded on 2026-12-15: all #64 work uses the one branch
  `task/64-responsiveness` ([Remaining work](#remaining-work-the-unattended-run-from-2026-12-16)).
  Checkpoints 0 to 7 used one branch and one PR per checkpoint, each stacked on the one before:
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
  - one line is added under [Verified progress](responsiveness-history.md#progress-diary): the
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

### Where each checkpoint starts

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
| Test account sign-in                | Before stage 1, once                 | Creates `~/.config/unitale/staging/test-account.json` with the staging test account's `email` and `password`                                                                                                                                                                                                                                                                                                                                                                                                     |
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

### Owner questions open (2026-12-14)

Raised while building and fixing checkpoints 0-7. The owner answered all of them on
2026-12-14; the answers follow the table.

| #   | Question                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a   | What should a finished book whose charge failed say? The approved message ends "Press Continue", but `continue` refuses a finished book, and the page now shows no Continue and no change box for it                                                                                                                                                                                                   |
| b   | Does standing approval 6 cover the `runtime_production_time` index on the existing `runtimeLogs` collection, added in `47c5f9a` (checkpoint 1), when approval 6 says indexes on the two new collections only?                                                                                                                                                                                          |
| c   | Only response-time row 2 is instrumented in the page's round timing, while the go/no-go reads rows 1, 3, 4, 6 and 7. Instrument those rows, or amend the pass rule to the rows that are measured?                                                                                                                                                                                                      |
| d   | Row 5 (progress within 2 s of a step starting) cannot be met for the first line after Continue, which waits for the Run to start. Accept that, or name another target for it?                                                                                                                                                                                                                          |
| e   | Keep or retire `scripts/dify/loop-probe.mjs`? Stage 1 may need it to measure the staging loop again                                                                                                                                                                                                                                                                                                    |
| f   | The question stepper's earlier answers are not leave-guarded: leaving sends nothing. This was decided earlier as "leaving sends nothing"; confirm it                                                                                                                                                                                                                                                   |
| g   | The pause text "Contact us to carry on" has no contact route in the app. Which route, or which wording?                                                                                                                                                                                                                                                                                                |
| h   | A native Arabic reader has not yet checked the new strings of checkpoints 4 and 7                                                                                                                                                                                                                                                                                                                      |
| i   | The messages say "Press Continue" and the control is labelled "Continue booklet". Change the message, the label or neither?                                                                                                                                                                                                                                                                            |
| j   | The go/no-go pass rule requires the `manager-model` setting `fast`, but the Manager ships on `strong`, and rows 3 and 4 miss their worst targets on it (see the [shipped strong model view](#shipped-strong-model-view)). Amend the rule to the shipped model, or run stage 2 on `fast`?                                                                                                               |
| k   | A question (`ask`) reply over the MCP limits still commits the question before it pauses: the page shows it closed and unanswerable, and Continue may ask again. Sizing it before the commit needs its `context` read inside the transaction (sequential reads in the shared context effect), or the `ask` reply could stop carrying `context`, which the Manager's `human` node does not read. Which? |
| l   | An app error or the private-context pause in the exchange's reply step, after a dispatch has committed, still leaves that work row `dispatching` with nothing to resume it. Fix it in this issue, or accept it as rare for now?                                                                                                                                                                        |

**Owner answers (2026-12-14):**

| #   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a   | Continue settles it: on a finished book whose charge could not be confirmed, Continue is allowed and only retries the charge confirmation. Fix release                                                                                                                                                                                                                                                                                                                                                 |
| b   | Approved: the `runtime_production_time` index ships with migration `booklets:0007-responsiveness`                                                                                                                                                                                                                                                                                                                                                                                                      |
| c   | Rows 1, 3, 4, 6 and 7 are derived in stage 2 from node execution times and runtime logs; the [pass rule](#gono-go-pass-rule) says so                                                                                                                                                                                                                                                                                                                                                                   |
| d   | An instant "Starting again…" line shows after Continue until the step line arrives (new string in English and Arabic). Fix release                                                                                                                                                                                                                                                                                                                                                                     |
| e   | `scripts/dify/loop-probe.mjs` stays as a standing diagnostic; the source map names it                                                                                                                                                                                                                                                                                                                                                                                                                  |
| f   | A leave guard asks before leaving while the stepper holds unsent answers, with the existing leave-guard pattern. Fix release                                                                                                                                                                                                                                                                                                                                                                           |
| g   | Kept: "Contact us to carry on" stays until a support route exists                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| h   | Not needed: the Arabic strings are accepted as they are                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| i   | The button label becomes "Continue", to match the messages. Fix release                                                                                                                                                                                                                                                                                                                                                                                                                                |
| j   | Stage 2 runs on the shipped strong model, judged against the [shipped strong model view](#shipped-strong-model-view); the [pass rule](#gono-go-pass-rule) is amended                                                                                                                                                                                                                                                                                                                                   |
| k   | Revised 2026-12-15 (owner, option A): a question reply carries `context`, because the decision after the answer reads it (the Ask branch runs `human` → `model` → `decide` with no exchange between; stage 2a found every answered question left that decision without context). The reply is sized before its save with that context, read before the transaction, plus the question turn and a 1 KiB margin. The first answer, "stops carrying the unused `context`", rested on the human node alone |
| l   | Fixed after the go/no-go: the next Run's reconcile or Continue releases a `dispatching` row whose Run ended without starting it, with an account test. Fix release                                                                                                                                                                                                                                                                                                                                     |

**Fix release, moved before stage 1 (owner, 2026-12-14):** the items marked "Fix release"
above ship with the staging release instead of after the go/no-go, so stage 2 measures the
fixed build. All six are on `task/64-fix-release`, each with its tests and the browser
scripts it touches. For (a) the owner chose a requeue: Continue on a finished book moves
the last job, parked for review after a charge failure, back to the worker once (status
`unknown`, same execution, credits still held). The worker settles it from its saved
execution, or parks it again; no Run starts and nothing new is charged. None changes the
Manager, so the Fake journeys run once, at stage 2.

### Go/no-go pass rule

Decided now, so that stage 2 needs the owner only when it fails. Its node counts and
Run-start figures are derived again when the items of [checkpoint 9](#9-remove-then-slim-owner-review-2026-12-14) ship;
the rule is not rewritten before then. Every line is read
through the diagnostics API: the `responsiveness.report` and `booklets.inspect`
capabilities of checkpoint 1. The agent continues to stage 3 when all of these hold, and
halts with the report otherwise. The owner kept this rule on 2026-12-13, after
considering a report-only go/no-go, and amended it on 2026-12-14 to the shipped strong
model and to derived rows (questions c and j):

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
  and 4 are judged on the real journey only. On the shipped strong model (owner,
  2026-12-14), a row that holds a Manager decision is judged against the
  [shipped strong model view](#shipped-strong-model-view) instead: its median at or under
  the view's figure (6.5 s for an answer inside a Run, 5.6 s for a round that starts a
  Run, 8.5 s for row 3, 10.6 s for row 4), and at most one round over the target's worst
  time by more than 1.1 s, one decision's difference. The report still shows each row
  against its original target;
- rows 1, 3, 4, 6 and 7 are derived in stage 2 from the node execution times and the
  runtime logs, because only row 2 is instrumented on the page; the report marks each
  derived row and its source (owner, 2026-12-14);
- `booklets.inspect` shows the `manager-model` setting as `strong`, the shipped value;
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
  `output/manager-import`; `decide-replay.mjs` was removed later, as package 0.4.0 has
  no `facts` node for it to feed). This checkpoint moves them to `scripts/dify/` and commits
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
  - a change stream on `aiJobs` wakes the loop for new jobs, and again when a due time
    it set (up to 5 minutes ahead) comes, with the 2 s poll kept for other jobs that
    become due by time and as the fallback when the stream is down;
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
- **Where things are today.** Names, not line numbers, because the files move:
  - `conversation()`, `humanRequests()`, `loadPendingForms()`, `nativeDecisions()`,
    `reply()` and `activeStatuses` are in `src/lib/server/booklets/application.ts`; the
    page contract is `src/project/booklets/application-contract.ts`;
  - a question's `request_human` record is not a document of its own. It is the receipt
    in `bookletRepositoryWrites`, under `result.humanRequest`, written by
    `requestHuman` through `mutate` in `repository-v2.ts`. Its schema,
    `humanRequestV2Schema` in `documents-v2.ts`, is strict;
  - the page is `src/project/booklets/conversation/book-conversation.tsx` (the 2 s
    poll, the reveal lock, the pending reply); the library is `src/app/books/page.tsx`;
  - the submit is `submitAuthorizedDecision` in `src/lib/server/runs/service.ts`;
  - since 2a the worker stores each form through `storeForm` (`scripts/ai-worker.ts`,
    called from `observe` in `ai/worker.ts`), and `settleAiJob` in `ai/jobs.ts` settles
    at the end of `finish()` in `ai/worker.ts`.
- **First commit, left by 2a's second review:**
  - in the worker's `observe`, an event that is not a stage and is written right after
    a batch of stages takes the time `max(now, lastStageAt + 1)`, and advances
    `lastStageAt`;
  - the equivalence test in `tests/accounts/ai-worker.test.ts` asserts the event order
    and strictly increasing times of every Run, not only one.
- **Local part:**
  - **Question shown from the app's record (S2):**
    - a turn whose `request_human` record exists and whose Run is active has the status
      `open`, with its reply box enabled, also when no decision row exists yet. Today
      it is `preparing`. Everything that reads `preparing` is updated: the activity
      line, `working`, the page's own `preparing` state, round timing's `ready` and
      `libraryStatus`;
    - **matching.** One shared matcher replaces the three copies in `conversation()`,
      `nativeDecisions()` and `reply()`. Every form already carries the question's ID
      as its first card's ID, `request-<requestId>`. The matcher reads that ID and also
      requires the content equality used today. No field is added to `runDecisions`.
      Checkpoint 3's exchange makes its forms through the same `requestHuman`, so the
      rule holds for both Manager revisions;
    - **the held reply.** On Send the server stores the reply on the receipt document
      as a top-level field beside `result`, never inside it, because `result` is
      strict and is returned verbatim on a replay:
      `reply: {key, hash, response, authTime, at}`. The key is the page's per-turn
      command key, which `reply()` already uses as the intent key. The write is
      conditional on no stored reply. The same key with the same hash returns success;
      a different reply gets the existing "already pending or submitted" conflict;
    - **submitting.** After storing, the server looks for the decision row and, when it
      is there, submits at once as today. The worker, right after `storeForm`, calls a
      new optional dependency (wired in `scripts/ai-worker.ts` through the booklet
      domain adapter, like `observeNode`) that looks for a held reply and submits it
      with `submitAuthorizedDecision`, using the stored `authTime`, the stored key and
      the action `continue`. The order is fixed so that a race cannot lose the reply:
      the server stores, then looks for the row; the worker writes the row and form,
      then looks for a reply. When both submit, the second gets the idempotent return
      or `DECISION_CONFLICT`; the worker treats both as done. A held reply is found
      through the existing `{ownerId, scope, key}` index, from the job's owner and
      production. No index is added to an existing collection: standing approval 6
      covers indexes on the two new collections only;
    - a turn with a stored or submitted reply has the new status `sent`, with the reply
      text filled. `confirming` is not reused, because it shows the "latest step is
      being confirmed" notice;
    - `conversation()` no longer calls `loadPendingForms()`. A form the worker failed to
      store is fetched by `submitAuthorizedDecision`, which already fetches a missing
      form, so the reply path still works;
    - the reveal no longer disables the answer controls;
    - the creator's own message appears in the transcript at once (row 1), from the
      page's pending reply.
  - **Finish before settlement (row 6, S1):**
    - "the job's terminal execution" is `aiJobs.execution.status` being `succeeded`,
      `failed`, `stopped` or `partial-succeeded`. It is written when
      `workflow_finished` arrives, while the job's own status stays `running` or
      `paused` until `settleAiJob`;
    - when the execution is terminal, `conversation()` reports `working: false` and the
      result from the production state, and a new contract field
      `charge: "confirming" | "settled" | "failed"`;
    - `charge` is `confirming` until settlement, and the page shows "Confirming the
      charge…";
    - `charge` is `failed` when the job's failure code is `decision-outcome-unconfirmed`,
      `reconciliation-deadline`, `usage-unavailable`, `reservation-closed`,
      `settlement-blocked` or `settlement-failed`. The page then replaces the result
      with "Failure: the charge could not be made" from
      [Creator wording](#creator-wording-s7-s8-s9). Any other failure keeps today's
      message. Only `status` and `failure` are read; nothing is written (S8);
    - settlement keeps its order and accounting.
  - **Page:** the long poll of commitment 8, with these details:
    - **the signal.** One helper upserts `bookletSignals` after a commit, for booklet
      jobs only, and swallows its own failure. It is called after: the worker's
      `persistAiEvent` and `storeForm` in `observe`; the job status writes in `finish`
      and `defer`; `settleAiJob`; `submitAuthorizedDecision`; each booklet MCP tool
      mutation; a work row's status change from `observeNode`; and the application's
      commands (start, reply, continue, retry). Batches of stage events do not signal,
      because the page does not show them. `bookletSignals` has one document per
      booklet and no TTL;
    - **the route** reuses the booklet API's `endpoint` helper, checks ownership with
      `getProduction` before waiting and on waking, and stops waiting when
      `request.signal` aborts. The shared change stream follows the pattern of
      `createJobWake` in `ai/worker-loop.ts`;
    - **the page** fetches the conversation as soon as a long poll returns a new stamp,
      and starts its next long poll no sooner than 1 s after the previous one started,
      sleeping only what is left of that second after the read it asked for. With the fetch that keeps it inside the account's read limit of 120 a minute. A
      429 or any other failure puts the page on the 2 s poll for a minute, then it
      tries the long poll again. That choice is a pure function, so that it can be
      tested without a browser;
    - the 25 s wait and the 1 s fallback check are constants, not settings.
  - **Book and library reads (row 7):**
    - opening a book is database reads only, as above;
    - `/books` no longer calls `conversation()` per book. A summary read gives, for
      all books at once, what the page uses: title, completed, the inputs of
      `libraryStatus`, locks, the simulated mark and the cover asset. "One query" means
      one batched read per kind of document (`$in` over the books), not one per book.
  - **Wording.** "Confirming the charge…" and the charge failure text are added to
    `messages/en.json` and `messages/ar.json` in this checkpoint, then
    `npm run check:i18n`.
  - **Docs.** `bookletSignals` is added to `src/project/booklets/extension.ts` and to
    the model guide, its JSON example, both diagrams and
    `scripts/booklet-model-review-data.mjs`; `responsivenessRounds` is added to
    `extension.ts` if it is still missing there. The model guide's statement that
    answers live only in `runDecisions` is updated for the held reply. The comment
    above `loadPendingForms()` and the one in `ai/worker.ts` about forms "fetched when
    first read" are corrected.
- **Boundaries:**
  - no change to settlement, accounting or Run records;
  - no server-sent events and no CSP change;
  - no new index on an existing collection and no new setting.
- **Acceptance:**
  - a question opens from its record with no decision row, and its reply is held, then
    submitted by the worker's hook;
  - the server and the worker submitting the same reply at once end with one
    submission;
  - a reply sent twice with the same key succeeds once; a different reply is refused;
  - a form the worker could not store is still answered;
  - a finish shown before settlement, then each settlement failure code;
  - the long poll: a wake on a signal, the 25 s empty return, ownership refused before
    and after the wait, the once-a-second fallback with the change stream closed, and
    the page's fallback function;
  - the library summary equals what `conversation()` gave for the same books;
  - the existing tests that assert `preparing`, the form loader stub or `confirming`
    are updated: `tests/accounts/booklet-mcp.test.ts`, `tests/booklet-library-status.test.ts`,
    `tests/booklet-paused.test.ts`, `tests/booklet-turns.test.ts`,
    `tests/booklet-contracts.test.ts`, `tests/accounts/booklet-application.test.ts`,
    `tests/accounts/ai-worker.test.ts`, `tests/accounts/runs.test.ts`,
    `tests/accounts/responsiveness.test.ts` and `tests/integration/booklet-chat-manager.ts`;
  - the browser check of the book page, per the adapter's UI rules: the reply box is
    usable during the reveal, and the creator's message shows at once.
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
- **Details settled on 2026-12-13,** from a code survey. They fill in the commitments
  and change none of them:
  - **Input.** Like every v2 tool, the tool takes `{runContext, request}`; the handler
    needs `runContext`. `request` is
    `{decision?: {actions: [{action, …}], reason}, childResult?: {callId}, humanResponse?: {requestId, response}, expectedVersion?, fence?}`.
    Each action reuses the strict schema of the tool it replaces, without `fence`.
  - **The child's execution ID** is not sent: no Manager variable carries it.
    `childResult` is `{callId}`, and the app takes the execution ID from the work
    row's `resultObservation`, which the 2a worker writes.
  - **Reply.** Its own top-level output schema, with no key named `text`, `files` or
    `json`. Beside the keys of commitment 1 it carries what the unchanged nodes read
    today: `form` (the Human Input text, equal to the stored `formContent`), `waitForm`
    (the retry wait's text, which `resumeBookletRetryV2` matches), and `reason` and
    `code` for a pause. Image bytes travel as MCP image blocks, never in the schema or
    the receipt; a replay reads them again.
  - **Actions.** `wait` and `pause` are accepted as the last action of a decision, as
    S4 says. `wait` keeps today's meaning, a retry backoff only: it needs a registered
    row with `retryNotBefore`, sets the checkpoint's pending wait and returns
    `waitForm`. It is never the reply for a result that is still missing.
  - **A result that is still missing.** The wait is a target, not a cap (see
    [Targets and time limits](#targets-and-time-limits)). The exchange polls the work
    row every 200 ms, starts the readback at 300 ms and again at 3.5 s, and stops at
    7 s, today's cap, which stays inside the 10 s call limit. It then replies
    `next: decide` with the row marked as it is today when no result is available, so
    the Manager decides as revision 29 does. The 1 s worst time is what the go/no-go
    reports.
  - **Receipt and fence.** One outer receipt per exchange, keyed on the Run and the
    expected fence, or on the Run and `first` when none is sent. The actions run on
    the exchange's session with their own fence and receipt checks off; the fence is
    checked and advanced once. A changed body under the same key replies `next: pause`
    with the reason; it does not throw as `mutate` does.
  - **Refusal and rollback.** A refusal commits the actions before it, the refusal
    record and the new fence. An unexpected error rolls everything back.
  - **Counters the guard reads.** Revision 29's `consume` node keeps the checkpoint's
    `refusals`, `idle`, `journal` and `lastResult`. The exchange keeps them in the
    production's checkpoint inside its transaction, with the same caps.
  - **"One paid authorization per call"** is the work row's `registered` to
    `dispatching` change in `repository-v2.ts`, which `bookletWorkUsageV2` counts.
    There is no ledger write per dispatch, and none is added.
  - **One transaction.** Today `scope()` in `mcp-tools-v2.ts` opens a transaction of
    its own before the tool's. The exchange reads the job, production, entitlement and
    workflow inside its single transaction, or the round-trip bar cannot be met. The
    session-taking reads are the repository's `getProduction`, `getWork`,
    `getCorrection` and `getRevision`; `readWallet` is reached through
    `bookletContext().transaction` in `booklets/context.ts`.
  - **The three aggregates** of commitment 5 run in parallel in the pre-read, without
    a session, because a session cannot run operations in parallel. The production
    version check inside the transaction catches a change made in between.
  - **The model setting** does not exist until checkpoint 4. Until then the exchange
    replies `decide` and `model: "strong"`.
  - **Tools without an action.** `read_document`, `record_evidence`, `lease`,
    `sources`, `transfer` and `recall` have no exchange action; the context carries
    their facts. The differential test lists each as an intended difference.
    `record_assessment` happens inside the review chain.
  - **Limits.** `mcpLimitsSchema` in `src/lib/contracts/mcp-limits.ts` sets
    `requestBytes`, `responseBytes`, `toolResultBytes` and `timeoutMs`; all four are
    editable in Administration. Structured output counts twice toward
    `responseBytes`, so the measurement of step 6 covers it too. The checkpoint
    records the values the exchange needs in [docs/mcp.md](../../mcp.md) and in the
    stage 1 report; it does not change the defaults.
  - **Registration.** Adding the tool to the list in `createBookletMcpToolsV2` is
    enough. `extension:booklets:write` already covers it and the catalog version does
    not change, so commitment 1's "allowlist and catalog version" need no edit. The
    Dify catalog refresh is a stage 1 action.
  - **The frozen guard.** `tests/booklet-compat/fixtures/guard-r29.py` holds the
    `guard` node's code as it is on this branch, which is revision 29's. The existing
    helpers that run a code node through `BOOKLET_PYTHON` (`run` in
    `native-package.test.ts`, `runNativeCode` in `booklet-mcp.test.ts`) gain a variant
    that takes the code as text. `workflow.yaml` is not changed in this checkpoint.
  - **Counting round trips.** Every database command of the call counts, including
    the Run's authorization and the commit. The test builds the tools on a client
    created with `monitorCommands: true` and counts `commandStarted` events, as
    `result-application.test.ts` does.
  - **"A child result read without a whole-run trace"** means the normal path, which
    uses the worker's observation. The fallback still reads the run's node list.
  - **Docs.** [docs/mcp.md](../../mcp.md): the tool, its limits and the wait. The model
    guide only if the checkpoint or receipt shape changes.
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
  - the draft sync that checkpoint 0 committed under `scripts/dify/`, updated for the
    0.4.0 package, and a new replay scorer (see the details below);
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
- **Details settled on 2026-12-13,** from a code survey:
  - **Revision 29 as a fixture.** The first commit copies the current
    `manager/workflow.yaml` whole to `tests/booklet-compat/fixtures/manager-rev29.yaml`,
    after `node scripts/dify/sync-draft.mjs` without flags (read-only) shows it equal
    to staging's copy. Every existing test that runs a node 0.4.0 removes points at the
    fixture: about 60 code-node runs in `tests/accounts/booklet-mcp.test.ts` (`guard`,
    `consume`, `saved`, `bind-originals`, `facts`, `finish`, `gated`, `dispatch-saved`),
    those in `tests/accounts/booklet-ai-modes.test.ts` and
    `booklet-repositories.test.ts`. Checkpoint 3's `guard-r29.py` is then read from it.
  - **Loop wiring the probe did not cover:**
    - the exchange request carries `execution_ready`, which the removed `facts` node
      gates today;
    - a decide node's output is one string, `actions_json`, so an assigner can store
      it in the string loop variable;
    - each branch has its own assigner (`store`, `store-child`, and so on), because a
      selector to a node that did not run is unreliable. The tests treat every
      `store*` node as the end of a turn;
    - `finish` and `end` stay outside the loop, with today's outputs `result` and
      `booklet_result`;
    - the retry wait's form text stays exactly "Booklet retry wait" and its hash,
      taken from the exchange reply's `waitForm`;
    - the `model` if-else reads the exchange's `model` in the same iteration;
    - `loop_count` is the smaller of 100, which is staging's `LOOP_NODE_MAX_COUNT`,
      and 499 divided by the longest iteration's node count, rounded down.
  - **The two decide nodes.** `decide-strong` is a copy of `decide`'s data with
    today's model and parameters; `decide` takes the fast candidate, or today's model
    when none passes. A test holds them identical except for the model. The
    Manager-reason work row stores the node ID, so the readback can tell them apart.
  - **The simulator** is new; there is no graph executor for this package today.
    `candidates.ts` is a linear harness for the first package and its `fakeAdapter`
    checks the old inputs. The simulator handles start, end, loop, tool, if-else,
    assigner, LLM, Human Input, code (Python, through the existing `BOOKLET_PYTHON`
    runner), variable-aggregator, `mixed` template parameters and fail-branch edges.
    Fake results come from `fakeResult` in `src/lib/server/booklets/fake-results.ts`.
    Checkpoint 6 adds parallel fan-out and join for the reviewer.
  - **The corpus** and its labels are `tests/booklet-compat/fixtures/decide-corpus.json`,
    outside the package manifest. A label is the acceptable sequences of action names
    and the app validator's verdict.
  - **The replay app and the scorer do not exist yet.** `scripts/dify/decide-replay.mjs`
    only repeated one past turn on the registered Manager (since removed: it fed the
    `facts` node package 0.4.0 no longer has). This
    checkpoint adds `scripts/dify/decide-score.mjs`, which:
    - creates or finds one app, "Unitale decide replay [staging]", the way
      `loop-probe.mjs` creates its apps. Its draft holds `decide` and `decide-strong`
      copied from the package YAML, and a code node with the ID `exchange` and a
      `context` output, so that the decide nodes' selectors resolve. If Dify refuses
      a single-node run with that stand-in, the script passes the context as the
      node's input instead; either way no other model call is made;
    - with `--models`, lists the models the staging provider offers, read-only. A
      candidate is a model with its parameters. The models recorded as active are in
      the package [README](workflow-package/README.md);
    - runs one node per context, scores the answer against the labels, and prints
      the share acceptable, every unsafe answer and the median of Dify's own node
      time;
    - **counts every call,** failed ones too, in `output/decide-replay-ledger.json`
      (git-ignored), and refuses a round that would pass 800. The count starts at 0.
      One round of 60 contexts on today's model and three candidates is 240 calls, so
      three full rounds fit; later rounds run only the models still in question. The
      PR and the progress entry state the count.
  - **`manager-model`** copies `booklets/ai-modes.ts`: a new `booklets/manager-model.ts`
    with the row `{_id: "manager-model", value, updatedAt}`, a missing row read as the
    shipped default, the audit event `booklet-manager-model-updated`, a PUT route
    beside `src/app/api/admin/booklets/ai-modes/route.ts` and a card beside
    `AiModesCard` in `src/project/booklets/admin-booklets.tsx`. `booklets.inspect`
    shows the value. Administration is English only; its labels are inline.
  - **Package version.** Only `packageVersion` in `manifest.json` becomes 0.4.0; the
    YAML's `version` is Dify's format version. The manifest's hash and size of each
    changed `workflow.yaml` are refreshed with `sha256sum` and `wc -c`, because
    `sync.mjs` refuses a YAML that differs from them. The README gains a 0.4.0
    section, and [docs/mcp.md](../../mcp.md) and
    [staging-first-deployment.md](../../staging-first-deployment.md) say that Manager
    0.4.0 needs the app release that adds `booklet_exchange_v2`.
  - **Docs that go stale:** the "20 turns of at most 24 steps" statements in the
    README and `staging-first-deployment.md`, that guide's "no repository script does
    this" (now `sync-draft.mjs`), the script list in `docs/mcp.md` and its note that
    the catalog refresh is unverified (checkpoint 0 used it), the `bookletSettings`
    rows in the model guide, and `docs/source-map.md`.
  - **Checks for this checkpoint** also run `tests/accounts/booklet-ai-modes.test.ts`
    and `tests/accounts/booklet-repositories.test.ts`.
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
- **Several questions in one round** (owner decision, 2026-12-13). Build it in this
  checkpoint, so that package 0.4.0 never sends a turn the released page cannot show.
  Load the `build-ui` skill before the page work.
  - **Why:** each extra question inside a Run costs a full answer round, about 5.4 s
    (row 2): Dify's resume of the paused Run (2.48 s median), a decision and the
    exchange. [PRD R05](prd.md) already asks the Manager to "combine related
    questions". Asking N questions that do not depend on each other in one turn saves
    N−1 rounds and N−1 decisions.
  - **Turn contract** (`turn-contract.ts`, the guard port in `guard-v2.ts` and the
    package's prompt and its Python guard): a turn holds either exactly one style
    choice or approval, as today, or 1 to 4 question parts, each with an `id`. A style
    choice or an approval still stands alone, because its answer decides what comes
    next. The guard's message for a turn that breaks this names both forms. The
    differential test lists the change as an intended difference (this decision).
  - **Reply:** a new kind `{version: 1, kind: "answers", items: [{partId, reply}]}`,
    where each `reply` is today's `answer` shape, one item per question in turn order.
    A turn with one question keeps today's `answer` reply. The reply still travels as
    the one raw-v1 `response` of the one Human Input node, so the Dify graph, the held
    reply, the form matching and the receipt do not change.
  - **Page:** the questions show one after another, headed "Question 2 of 3" (wording
    approved; under [Creator wording](#creator-wording-s7-s8-s9)). Answers stay in the
    page, with Back, until the last one is answered; they are then sent as one reply.
    After Next or Back, focus stays in the dock on the new question's first control, and
    the stepper's live text names the place and the question shown, in the book's language.
    Leaving part-way sends nothing, and the question expires as today. The
    conversation shows the sent answers under their questions.
  - **Late reply:** text the creator sends on Continue after a batched question expired
    goes to the Manager as today's late answer (`late: true`), with the turn's
    questions. The Manager decides what to ask again or what to do; the app does not
    match the text to a question.
  - **Manager prompt:** batch questions only when no answer changes another question's
    wording or options, at most 4, and never with an approval or a style choice.
  - **Unchanged:** Run, usage and ledger records; one pause per turn; the `answer`,
    `approve` and `changes` replies.
  - **Acceptance** (added to the list above): contract tests for 1 to 4 questions and
    the refusals (5 questions, a question with an approval, a duplicate `id`); the
    `answers` reply checked against its turn (every question answered once, in order);
    a simulator journey with a batched turn of three questions answered in one round
    (one decision, one exchange, one Human Input pause); corpus contexts where batching
    is acceptable and where it is unsafe; the page stepper in English and Arabic at
    390 px and desktop, with Back and with leaving part-way; and a late reply after a
    batched question expired reaching the Manager.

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
- **Stage 1 checks the local tests cannot give** (added 2026-12-14, after the
  consolidated branch). Each is read from staging and goes into the stage 1 report, or
  into the stage 2b report where it needs the Manager 0.4.0 or a real provider:
  - **The review branches really run in parallel.** Run the published Quality Reviewer
    with a two-item request (`constraints.checks: 2`), once, when the specialists are
    Real; otherwise at the stage 2b journey. Read its node executions and list the start
    and end time of each branch: the two intervals must overlap, and the review's time
    must be about the longer branch, not the sum. Only a local simulator has run the join
    so far;
  - **Decision time against context bytes.** The 2.1 s median came from the replay
    corpus. Record each decide node's time next to the byte size of the context it
    received, on the largest contexts real booklets reach (the contents bound is 48 KiB),
    and report the slope. A context that makes the decision slower than the corpus did
    moves every derived row in the
    [shipped strong model view](#shipped-strong-model-view);
  - **The code node's string output cap.** Dify limits the length of a string a code
    node outputs. Read the limit the staging Dify enforces, and run the largest context
    and the largest reply the exchange can return through the Manager draft's code nodes
    and the reviewer's join: none may be cut short. If one is, the fix is a smaller
    reply, never raising a Dify limit (halt rule: a Dify limit is not raised by the
    agent);
  - **`runs.workerConcurrency` is 1 as released.** The stage 1 report states the value
    staging holds. The owner's checklist item at the sitting is step (1) under
    [Owner actions that remain](#owner-actions-that-remain), setting it to 3; until
    then the staging figures are those of one job at a time, and the stage 2 figures say
    which value they ran at.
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
  - the Quality Reviewer child's two parallel branches. The child reads the number of
    checks from the review request's `constraints.checks`; without it, it runs one check
    and accepts revision 29's requests unchanged, so it can be published before the new
    Manager is registered;
  - permissive image criteria in its prompt, from the blocking list under
    [Owner inputs](#owner-inputs-drafted-for-one-approval). Everything else is recorded
    as a limitation;
  - the discard rules: the platform pays; a cap of 2 per booklet, counted on the
    production, after which one check is used; the replacement counted as a first
    attempt.
- **Details settled on 2026-12-13,** from a code survey:
  - **The field.** `imageChecks` is 1 or 2 in `bookletPolicyDefaultsSchema`
    (`booklets/application.ts`) and the provisioning schema
    (`booklets/provisioning.ts`), optional in a stored row; a missing value means 1, so
    policies provisioned before the release still parse. Its edit and audit event,
    `booklet-image-checks-updated`, copy the retry defaults in `booklets/admin.ts`
    and `admin-booklets.tsx`, whose provisioning JSON example gains the field.
    `booklets.inspect` shows it.
  - **The snapshot.** The production stores it as an optional field that is not part
    of `creationHash`. Inside the hash, a repeated creation request for a booklet made
    before the release would conflict.
  - **Discards.** Nothing counts them today. The production gains an optional
    `discardedImages`, 0 when missing, raised inside the exchange's transaction.
    `maxImageCalls` on the staging Commerce package becomes today's value plus 2; the
    stage 1 report gives the number.
  - **Two checks, one result.** One reviewer call carries two items, the picture and
    its request. Each is assessed by its own parallel branch, and a code node joins
    them, because a variable-aggregator outputs only its first existing value;
    `record_assessment` already takes an `itemId` for a call that reviewed several
    items. The number of checks travels in the review request as `constraints.checks: 2`,
    which only the app sends, so the workflow tool's inputs and the Manager stay
    unchanged (amended as built; the owner accepted it on 2026-12-14). After the YAML
    changes, stage 1 runs
    `scripts/dify/publish-specialists.mjs quality-reviewer`, which also re-saves the
    workflow tool.
  - **Tests.** There is no graph executor for specialists today: their code nodes run
    one at a time. The two branches are tested in checkpoint 4's simulator, extended
    with the parallel fan-out and join. New tests: the blocking list of
    [Owner inputs](#blocking-problems-for-an-image-check-d15) appears in the reviewer's
    prompt, and a policy without `imageChecks` runs one check.
  - **Docs.** The model guide (policy fields, the production's new fields), the
    provisioning JSON in `staging-first-deployment.md`, `docs/diagnostics-api.md` and
    the manifest's hash and size for the reviewer.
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
  - a finished book whose charge failed shows the charge message with Continue and no
    change box; Continue there only retries the charge (owner question (a), fix release);
  - pause and failure messages with four parts: what stopped, that work is saved,
    whether anything was charged, one next action. They come from the run's finish code
    and the exchange's refusal reason;
  - **step limits.** Dify has no time limit on a tool node, so the worker, which
    follows each run's stream, measures each child node from Dify's own node start time.
    That start time is a new field on the provider's node observation
    (`src/lib/server/ai/types.ts`) and is stored on the work row when the node starts,
    so the timers survive a reconnect or a restart. The limits are two settings,
    `runs.imageStepSeconds` (300, for a picture's Generate call) and
    `runs.otherStepSeconds` (180, for text, Prepare or a review); 0 turns one off. An
    administrator changes them in Application settings → Runs (owner, 2026-12-13);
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
    arrives, and once more when a followed stream ends in under a second while the Run is
    not finished, so a short stream is timed too. A Run that finished is settled as it
    ended, with no stop after its finish;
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
    its inputs. It stops when the run has ended or 65 minutes after the node start. A
    cycle's console requests share a 10 s budget; the first stop of a cycle always
    finishes, and the ones left wait for the next minute, which starts where this one
    stopped. The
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

    | Signal in the report                                         | Meaning                                    | Action                                                                                                |
    | ------------------------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
    | Abandoned calls mostly succeeded shortly after the stop      | The limit is too low                       | Raise that limit setting                                                                              |
    | Abandoned calls ran on for many minutes, failed or not found | The provider was stuck; the limit is right | Check the provider. A lower Dify time limit ends stuck calls sooner (separate approval)               |
    | The breaker opened                                           | Many steps are slow at once                | Check the provider; retries resume by themselves                                                      |
    | A booklet has a step stopped twice                           | That step cannot finish inside the limit   | Look at the booklet's request; raise the limit or correct the booklet                                 |
    | The double cost is not acceptable                            |                                            | Set `runs.stoppedStepRetries` to 0, so a stopped step is not retried, or a limit to 0                 |
    | A stopped picture should get another try                     | The picture allowance is 0, its default    | Administration → Booklets → retry defaults: set "Paid image actions" to 1. It applies to new booklets |

  - pictures (row 8): each turn's pictures get a placeholder sized from the canvas when
    the turn appears; the image loads from the media route with cache headers.
- **Details settled on 2026-12-13,** from a code survey after checkpoint 2a. Line
  numbers above this block were taken before 2a rewrote the worker; where they
  disagree with the code, the names below hold:
  - **The settings and Administration.** The Runs form is generated from the stored
    settings (`BaseSettingsEditor` in `src/components/runs/admin-editors.tsx`), so a
    new key needs only its schema default in `src/lib/contracts/settings.ts`, its value
    in `src/lib/server/settings.ts` and its label in `src/lib/admin-labels.ts`. That is
    what makes the limits changeable without a release (owner, 2026-12-13). All are
    whole numbers:

    | Setting                   | Default | Range             | Label                                       |
    | ------------------------- | ------- | ----------------- | ------------------------------------------- |
    | `runs.imageStepSeconds`   | 300     | 0, or 60 to 1,800 | "Picture step limit (seconds, 0 = off)"     |
    | `runs.otherStepSeconds`   | 180     | 0, or 60 to 1,800 | "Other step limit (seconds, 0 = off)"       |
    | `runs.stoppedStepRetries` | 1       | 0 to 3            | "Retries after a stopped step"              |
    | `runs.stopBreakerPerHour` | 5       | 0 to 100          | "Stopped steps an hour before retries wait" |
    | `runs.stoppedStepsWarn`   | 5       | 0 to 1,000        | "Stopped steps a day before a warning"      |

    A cleared number field is saved as 0, which here means off; the labels say so. A
    limit above Dify's own 1,200 s has no effect on staging, and the Runs docs say so.

  - **Read live.** A Run copies `settings.runs` when it starts (`booklets/runs.ts`).
    The worker does not use that copy for these five: its loop already reads the
    settings every 2 s and passes them to the job through a getter, so a change in
    Administration applies to Runs that are already going.
  - **Which limit applies.** Node IDs cannot tell a picture's Generate from its
    Prepare; both run through `child-image-executor`. The matched work row decides:
    `service === "image-executor"` with `operation === "generate"` takes the picture
    limit, everything else the other limit.
  - **Where things are.** `cancelRequested` is read in `ai/worker.ts` (the
    resume gate, the queued-job settle, a responder's parent, the dispatch fence, the
    stop and the follow guard), `booklets/retry-v2.ts`, `booklets/mcp-tools-v2.ts`
    (the context's `cancelled` fact and the Run query), `booklets/read-v2.ts`,
    `booklets/repository-v2.ts` and `runs/capabilities.ts` (Run queries),
    `runs/service.ts`, `runs/responder.ts`, `runs/provider.ts`, the diagnostics Run
    view and `src/components/runs/run-ui.tsx`. The queries that require
    `cancelRequested: false` refuse the Manager's calls after a stop, which is wanted.
    The existing stop is `provider.stop` on a re-claim in `ai/worker.ts`; Dify's stop
    API is in `ai/dify.ts`. `recordChildFailure` and the observer's throw for a
    different outcome are in `booklets/observations-v2.ts`. `patchAiJob` in
    `ai/jobs.ts` is widened to write `cancelRequested` and `stopReason`.
  - **The start observation.** `node_started` reaches the provider today only as a
    stage event without a time, and `nodeObservation` in `ai/node-observation.ts`
    drops `created_at`. Both gain it, and `tracingForRun` in `runs/provider.ts` passes
    it too, so a restart restores start times. The observer returns `false` for a
    start, so that 2a's "outcome recorded" set does not skip the node's finish.
  - **The work row.** `workV2Schema` is strict. It gains optional `nodeExecutionId`
    and `nodeStartedAt`, written at the start, and
    `stop: {reason: "step-limit", stoppedAt, limitSeconds, end?}`, where `end` is the
    lookup's result. The stop count of a step is the number of rows with the same
    `actionKey` that carry `stop`. `failureReason` stays free text for the Manager.
  - **A start older than its dispatch.** There is no dispatch time on the row. It
    gains `dispatchedAt`, set where the row turns `dispatching`. A start more than
    30 s before it is ignored; the 30 s covers Dify's clock, which ran about 5 s ahead,
    and its whole-second times.
  - **The timer** runs inside `processOneAiJob` while `start()` or `follow()` holds
    the stream: a 1 s interval and a per-job abort signal joined with the worker's.
    A stream cut at its 120 s deadline is deferred and followed again, and the stored
    start time carries the timer over. A limit can only be noticed while a worker
    follows the job, so with one job at a time and a queue it may fire late; the PR
    says so.
  - **The retry and the allowance (owner, 2026-12-13).** A stopped step is retried
    only while its retry allowance lasts and its stop count is under
    `runs.stoppedStepRetries`. For a picture the allowance is the policy's
    `retryDefaults.paidImage`, which an administrator already changes in
    Administration → Booklets → retry defaults ("Paid image actions", 0 to 10). The
    owner keeps its default at 0. So, as shipped, a picture that fails or is stopped
    at its limit is not retried, and the creator sees the message for a step that
    cannot be tried again. Raising the value to 1 lets a stopped picture be retried
    once on Continue. A saved value applies to booklets created afterwards, because
    each booklet copies the allowance when it is created. This checkpoint builds no
    new setting for it. It makes the existing one clear:
    - the help text of "Paid image actions" in
      `src/project/booklets/admin-booklets.tsx` becomes "Extra attempts after a paid
      picture fails or is stopped for taking too long. 0 means no retry. Applies to
      new booklets.", and the text one's help names stopped steps too;
    - the "Stopped steps" section of [docs/runs.md](../../runs.md), the policy note
      in [staging-first-deployment.md](../../staging-first-deployment.md) and the
      model guide's `retryDefaults` paragraph say the same;
    - the stage 1 report states the value in force;
    - a test: with `paidImage` 0 a stopped picture is not retryable; with 1 it is
      retried once.
  - **Settlement and charging need no change.** A Run Dify reports as stopped settles
    as cancelled with `terminationEvidence: "provider-stopped"`. Booklet Runs carry no
    credits of their own, so nothing is charged, and the step counts toward the call
    limits because usage counts every row that left `registered`.
  - **Telling the stops apart.** `stopReason: "step-limit"` is the worker's stop;
    `cancelRequested` without it is the creator's; a failed Run whose failure maps to
    the timeout message in `runs/provider-errors.ts` is Dify's limit.
  - **Messages.** There is no enum of finish codes today. The mapping test covers the
    job `failure` values set in `ai/worker.ts`, the `ProviderFailure` values in
    `ai/types.ts`, the job statuses, the context's usage reasons
    (`ai_modes_unavailable`, `manager_turn_bound_reached`,
    `production_usage_bound_reached`) and every refusal reason of checkpoint 3's
    exchange. Anything else gets the general message.
  - **Progress lines.** The `activity` in `conversation()`
    (`booklets/application.ts`, contract in `application-contract.ts`) gains the
    operation and, for pictures, the index and the total, which is the number of
    picture targets of the current stage. Specification and compose operations say
    "Planning the pictures…"; an operation without a drafted line keeps today's stage
    text. Locales are `en` and `ar`: `messages/en.json` and `messages/ar.json`, then
    `node scripts/i18n-client-sections.mjs` and `npm run check:i18n`.
  - **The lookup.** `runs/dify-console-client.ts` has only the generic `difyJson`.
    The lookup lists `GET /apps/{appId}/workflow-runs` with `triggered_from=app-run`
    first and `debugging` second, as `scripts/dify/loop-probe.mjs` does, pages with
    `last_id` until a run is older than the node start minus 60 s, and reads each
    candidate's detail. The `callId` is inside the JSON string `inputs.request`. The
    specialist's app ID comes from the policy's `suite.children[service].appId`.
    Maintenance runs every 2 s; the lookup throttles itself to once a minute and does
    not depend on `runs.responsivenessRecording`.
  - **Tests** need a scripted provider, as in `tests/accounts/ai-worker.test.ts`,
    because Fake specialists finish at dispatch and have no stream.
  - **Pictures.** The asset route answers `private, no-store` today. It changes to
    `private, max-age=31536000, immutable`, because an asset's ID never points to
    different content.
  - **Records and docs.** Each new runtime record is added to the event list in
    `src/lib/diagnostics.ts`, its fields to `log-policy.ts` and `store/runtime.ts`,
    and its label to `admin-labels.ts`. The daily record and the report gain their
    fields, with [docs/diagnostics-api.md](../../diagnostics-api.md). The model guide,
    its JSON example and both diagrams gain the work row's new fields and
    `aiJobs.stopReason`. [docs/architecture.md](../../architecture.md) gains the
    worker's step limits.
  - **Tests to extend:** `tests/accounts/ai-worker.test.ts`, `dify.test.ts`,
    `dify-tracing.test.ts`, `dify-console.test.ts`, `booklet-mcp.test.ts` (the
    observer's throw becomes a refusal), `booklet-repositories.test.ts` (admission and
    the cap), `responsiveness.test.ts` (the daily fields) and the settings defaults.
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

### 9. Remove, then slim (owner review, 2026-12-14)

Status (2026-12-16): items 1 and 2 done; the rest is scheduled as checkpoints R2 to R4 under [Remaining work](#remaining-work-the-unattended-run-from-2026-12-16), which also settles questions 2 and 3 (defaults C1 and C7), item 8 (F9), item 3 (F10), item 4 (C2), item 11 (C3) and item 12 (C4). Raised by the stage 1 Runs on revision 29. The owner
asked that every step slowing a user interaction be removed first, then slimmed, and
only then made parallel or non-blocking. Figures marked _measured_ come from staging on
2026-12-14; the others are estimates from the code and are checked when each item is
built.

**Where a revision 29 Run spent its time** (Run `daebe1b7`, measured from Dify's node
executions and the app's `mcp-tool` records):

| Part                                                                         | Time                      |
| ---------------------------------------------------------------------------- | ------------------------- |
| 80 bookkeeping tool nodes (`context`, `before`, `Refresh state`, `after`)    | 136 s of Dify's 283 s     |
| 28 action, dispatch and child tool nodes                                     | 62 s                      |
| 16 Manager decisions                                                         | 35 s                      |
| 113 code nodes, about 0.19 s each                                            | 21 s                      |
| Job created → Dify run created                                               | 2.3 s (0.8 s on Continue) |
| Other Dify time: the wait for the answer and the time between nodes          | about 29 s                |
| Dify finished → the app recorded the end                                     | 164 s (136 s on Continue) |
| One MCP tool node in Dify / the same call in the app                         | about 1.7 s / 0.6–0.9 s   |
| Database round trips in one `booklet_exchange_v2` call (traced, 34 commands) | 25 sequential             |

**Owner decisions (2026-12-14):**

- **Remove, then slim, then parallelise.** Each item below says which it is; removals
  are built first.
- **A small overshoot of a booklet's usage limits is accepted** in exchange for limit
  checks that do not block a call. Confirmed by the owner: the overshoot applies to the cost limit, and it does not change what the creator pays ([D21](response-times.md#decisions-accepted),
  [contracts](contracts.md)).
- **The Manager alone decides what to ask and in which order**, including whether to
  ask about the audience at all
  ([D22](response-times.md#decisions-accepted), [PRD R05](prd.md#r05--orchestration-and-human-decisions),
  [authoring rules](workflow-package/README.md#authoring-rules-from-staging-acceptance)).
  The app does not collect the audience on the start form, and a change to the
  questioning order must never need an app change.
- **The word-by-word reveal of a new turn stays** (`prose-reveal.ts`).
- **A suspension or cancellation does not stop a Run at once**
  ([D23](response-times.md#decisions-accepted)). It sets a flag on the production, which
  the next exchange already reads or writes under its condition, so the Run stops there.
  No turn checks the account or the credits.
- **Prompt changes that this checkpoint needs are approved,** each with a read-only
  review before it ships (owner, 2026-12-14).
- **A measurement of D17 is planned** (item 11), with the owner's approval of this plan;
  D17 stays decided until it is measured. About 1 s of every tool node is transport and
  Dify, more than the 0.6 s D17 was costed on.
- **Context travels with every exchange,** not only at a Run's start, so the Manager
  never fetches it separately. How much of it each turn carries is open (question 2
  below).

**End delay: what is known and what is not.**

- _Measured:_ in both Runs the stream open when Dify finished did not end on the
  finish. It ran to its 120 s deadline; the worker retried after `pollSeconds`
  (`nextAttemptAt` 15:03:37 and 15:15:01), read the ended run and spent about 35 s on
  the closing pass before it recorded the end (15:04:11 and 15:15:37).
- _Measured:_ node executions were first recorded about 2 minutes after Dify ran
  them (Continue: `decide` ran at 15:12:30 and was recorded at 15:14:41; `before`
  15:12:46 → 15:14:48), in a burst that ended at that attempt's deadline.
- _From the code:_ every stream has the 120 s deadline, a reconnect included, because a
  reconnect is sent as a converted POST (`dify.ts:183`, `:255-268`). A reconnect asks
  for the state snapshot (`include_state_snapshot=true`), and the worker handles each
  event in turn with its database writes (`dify.ts:339`).
- _Hypotheses, to tell apart first:_ (a) the snapshot replays earlier events, the worker falls
  behind working through them, and replayed events keep the 5 s silence check
  (`streamTiming.reconnectIdleMs`) from firing. (b) the path through Cloudflare, which carries every worker stream (`DIFY_BASE_URL` is
  the public `https://dify.uniwares.co.uk/v1`), holds events back. Host load is not
  measured; diagnostics show MongoDB at 11 ms and one AI worker. Only the 100 newest
  events of one attempt were read through diagnostics.

**Work, in order.** Each item is its own commit with its tests. Items 9 and 10 add
production fields: each updates the [model guide](model.md), its JSON example and both
Mermaid schema versions in the same change, then runs `npm run docs:booklet-model` and
`npm run check:docs`. The usage, work, run-event and job collections stay the accounting
record, unchanged.

1. **Remove the end delay** (worker, app only). Saves 136–164 s at every stop, pause
   and finish.
   - First, tell the causes apart: log each stream attempt (start, end, reason, events
     received, snapshot or live, and each event's delay against Dify's own time), replay
     a recorded snapshot in a fixture, and follow one staging run over the internal
     address of item 12 as well as the public one.
   - Whatever the cause, the worker reads the run's detail every 5 s while it follows a
     run and ends the stream when the run has ended.
   - A stream that follows a run has no total deadline; it ends on the run's end or on 5 s
     of silence, whichever comes first.
   - A reconnect skips node executions already recorded without writing anything;
     replayed events cost no database round trip.
   - The end is recorded and shown before the closing trace pass, which then writes only
     the missing node executions, in one batch.
   - Acceptance: a fixture Run of 300 s with a reconnect snapshot of 700 events records
     its end within 2 s of `workflow_finished`; on staging, the end is recorded within
     5 s of Dify's `finished_at`.
   - _Built, first part (2026-12-15, branch `task/64-end-delay`):_ while a stream follows
     a known run, the adapter reads the run's detail every `streamTiming.statusCheckMs`
     (5 s), whether or not events arrive. Once the detail shows the run ended, it reads
     events still arriving for at most `endedDrainMs` (10 s) or until 2 s of silence,
     then ends with that detail. A domain may now name the node executions it observes
     (`observesNode`); booklet v2 observes only `decide`, `decide-strong` and the
     `child-<service>` tool nodes, so every other node execution, live, replayed or in
     the closing pass, costs no transaction. Usage events still reach the step limits.
     Released to staging as `52095af`.
   - _Measured on staging, Run 3 (2026-12-15, revision 29):_ the end was recorded 21 s
     after Dify's `finished_at` (08:29:40 → 08:30:01), against 136–164 s before.
     Nodes were recorded within about 1.5 s until 08:28:53. Then the stream ended at its
     120 s deadline, and the reconnect at 08:29:00 recorded no new node before Dify
     finished. The closing pass then wrote the last 69 nodes in one batch.
   - _Built, second part (branch `task/64-end-delay-2`):_
     - A followed stream has no total deadline. Only the wait for Dify's response and for
       a new run's identity is bounded (120 s). A silent stream whose run waits at a
       pause ends as paused.
     - While it holds a stream, the worker checks the job every 2 s and renews its
       lease every 30 s. It ends the stream on a cancellation, the review deadline or a
       lost lease. A silent stream whose run cannot be read ends after six failed reads.
     - A reconnect reads once what the job already holds, then skips replayed stages
       and usage without a write. The closing pass skips recorded stages the same way.
     - Each attempt writes an `ai-stream-attempt` runtime record: reconnect, end
       reason, events, skipped, recording time and node delay. This tells backlog
       from transport.
     - Acceptance fixture: a reconnect that replays a 700-stage snapshot (plus 350 usage
       records) and then finishes settles in under 2 s; the first attempt that wrote
       them took about 6 s.
     - Released to staging as `c708d55` (promotion #149).
   - _Measured on staging, Run 4 (2026-12-15, revision 29):_
     - **End:** Dify finished at 09:50:35 and the Run was recorded as ended at 09:50:40.9, about 5–6 s later. The app had the end node at 09:50:36.3.
     - **Closing pass:** the remaining 4.1 s went to the closing trace pass, which settlement waited for. Its only new row was the `actions` loop. Loops reach the stream as `loop_*` events, which the adapter does not map to stages.
     - **Live lag:** the median was under 1 s throughout; the worst was 8.1 s, around the answered question. There was no backlog at the end.
   - _Built, third part (branch `task/64-settle-first`):_
     - **Settlement first:** the attempt's last stream ended `finished` and either started the run or was a reconnect whose detail read saw the run still running (`sawRunning`). Its replay then holds every earlier node, so it carried every node and decision. The job settles at once, after the unconfirmed-decision check, and the page is told.
     - **The trace afterwards:** the closing trace runs after settlement and writes only stage rows no attempt wrote, such as the loop's. Those writes are unfenced, insert-only upserts on a terminal job (`persistSettledStages`). Node outcomes and usage are left as the stream recorded them, and a failed trace changes nothing.
     - **Any other end:** `run-ended`, `silent`, `closed`, a recovered terminal state, or a reconnect that saw only the ended run keeps the old order: trace first, then settle. A reconnect's terminal snapshot can leave out earlier nodes.
     - Released to staging as `1b014ac` (promotion #153).
   - _Measured on staging, Run 6b (2026-12-15, `_staging` `76f2403`):_
     - **End:** Dify's end node finished at 14:28:00.102. The closing stream reported `finished` (reconnect, `sawRunning: true`) at 14:28:00.743, and the Run was recorded as ended at 14:28:01.257: about **1.2 s**, within the 5 s acceptance (Run 4: about 5.5 s). The trace pass wrote the `actions` row afterwards, at 14:28:06.
     - **Before it:** Run 5 had stayed `unknown` because two books on one account shared a Manager-chosen call ID, and their evidence conflicted (`EXECUTION_IDEMPOTENCY_CONFLICT`). Evidence is now scoped to its work row and Run (#156), and Run 5 settled at its first retry on that build. Run 6 stopped when Dify's sandbox killed the `facts` code node at 15 s (normally 0.2 s, same input).
     - **The book:** Run 6b paused with `app_refused`. The Manager sent outline work for `book-outline` three times without indexing that artifact, and the refusal didn't say so. The prompt now states that `registration.targets` must be listed in `context.index`, and the app's refusal says to index the artifact first (branch `task/64-responsiveness`).
2. **Remove the bookkeeping calls: register Manager 0.4.0** (the planned stage 2). One
   exchange per step replaces four tool nodes and five code nodes, and one decision may
   carry several actions. Estimate: about 5–7 s saved per step.
3. **Remove work from the exchange** (app only). Drop what no rule needs: the first-use wallet and access upserts, the expired-hold and
   lot sweep, the wallet write-back, the repeated job read, and the revisions read when no
   artifact has a revision. The repeated access read and the suspension write go too (D23). Estimate: 25 → about 18 sequential round trips.
4. **Remove the separate context fetch.** The exchange's reply already carries the next
   context; the opening context becomes a Start input of the Run, so a Run's first turn
   needs no exchange. The input is filled by the app, hidden from the creator and above the 4,000-character
   cap for creator inputs, so it changes the authoring rule "Booklet Runs start with
   `inputs: {}`" and its registration test. It waits for question 2. Commitment 9's objection (a new registered input kind and a second
   path through the first turn) is accepted as the cost. Estimated: about 1.5–2 s per
   Run start.
5. **Remove waits from the Run start** (worker, app only): write the first stage at
   once instead of after 250 ms; create the Run capability with the job and drop its
   read-back; read the Dify credential once per process. Under D23 also: reuse the account check made moments
   before, and use a fenced job update instead of the full wallet transaction for a
   dispatch that reserves no credits. Estimate: 0.5–1 s.
6. **Remove delivery hops to the page:** the booklet signal fires when the exchange
   commits, not after its reply; a long poll that wakes returns the conversation itself;
   a read already in flight is repeated when a newer stamp arrives during it.
   Estimated: 0.5–1.5 s per round.
7. **Remove Dify nodes left in 0.4.0:** pass the child's output to the next exchange
   through a variable aggregator as a hint only: the exchange may then skip its wait
   when the worker has recorded the same execution, and a result is still trusted only
   through its observed execution (commitment 4, R10); estimate at least 0.3 s per child
   step; move `finish`'s formatting into the exchange's reply
   (0.19 s per Run); merge the Quality Reviewer's `pack-picture`, `pack-asked` and `join`
   into one code node (0.19 s per two-check review). A passing review's acceptance is
   already recorded in the review's exchange (commitment 2). Each keeps checkpoint 4 and 6's tests and the 500-execution limit.
8. **Slim the exchange's transaction to its writes.** Reads run in parallel before the
   transaction opens, outside the session, because a session cannot run operations in
   parallel. The transaction then holds only the writes: one production update under the
   version and fence condition (instead of one per action), the receipt and the commit.
   The conditional update makes a stale read fail and retry, as the snapshot did. Under
   D23 the book, order and workflow checks become flags on the production, and the
   receipt can be kept on the production under its fence, so an exchange becomes one read
   and one conditional single-document update, with no transaction (estimate: 2
   sequential round trips). Usage
   records and timings are written after the reply. Target: at most 6 sequential round trips (estimate: about 0.1 s on staging).
9. **Make usage limits non-blocking (D21).** Counters on the production (steps, cost,
   picture calls, discarded pictures) change in the exchange's one write and are checked
   there; the aggregates over `aiUsage`, `aiJobs`, `bookletWork` and `runEvents` leave
   the call. Settlement still reads the usage records exactly at the end; a counter that
   drifts is corrected then.
10. **Replace the 11 context reads with a read model.** A compact state summary on the
    production (artifacts and their accepted revisions, open work, the last review, the
    counters of item 9), kept current by the same write that changes them. A decision's
    context is then that document, carried in the reply. The history collections remain
    the accounting and audit record.
11. **Measure D17:** an HTTP request node in place of the `exchange` MCP node, on
    staging Dify. To settle first: whether `route` can read an HTTP reply without a code
    node, the body limit against replies with reference images, and how the Run
    capability travels without leaving the private tools. Kept only if it saves at
    least 0.5 s per exchange.
12. **Route the app and Dify to each other inside the host** (Infrastructure). _Measured:_
    each MCP tool call is three HTTP requests (session setup, a notification, the call);
    the app answers the first two in about 20 ms each, yet a tool node costs about 1 s
    more in Dify than in the app. Every request leaves srv1 for Cloudflare and comes back
    through the tunnel, both for Dify calling the app and for the worker calling Dify.
    Internal addresses would remove that hairpin. Measure a call over each path first;
    item 11 would also cut the three requests to one.
13. **Explain the spikes:** `scope` between 0.18 s and 0.85 s for the same commands, and
    account checks of 0.26–0.54 s every 20–80 s despite the 5-minute cache. Also log a
    worker change stream that fails, which today falls back silently to the 2 s poll.

**Acceptance for the checkpoint:**

- the local round-trip test (`booklet-exchange.test.ts`) counts sequential round trips,
  not commands, with a ceiling of 6 for a three-action exchange;
- on staging, with 0.4.0 registered: an exchange's app time at or under 0.3 s typical;
  a Run start at or under 0.5 s from the job to Dify's run; the end recorded within 5 s;
- the go/no-go rows measured again with the same report.

**Questions for the owner:**

1. **Revocation delay.** Decided (D23): a flag on the production, caught by the next
   exchange; no account or credit check on each turn. The Run capability's `expiresAt`
   still holds.
2. **How much context each turn carries.** The proposal: a core (brief, checkpoint, read
   model summary) on every turn, plus the sections the Manager names in its decision for
   the next turn, under a byte limit; a missing section is read with `read_document`.
   For discussion before it is built.
3. **The audience marker.** The app writes `audienceNotStated` ("Not stated yet; ask the
   owner.") into every new brief, and the Manager prompt matches that text, so the
   questioning policy is partly in the app (D22). Approved (owner, 2026-12-14): replace it with a neutral "not stated" value and change
   the decide prompt to match, with a review.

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
| 5 Release and go/no-go | Medium-high for the release                      | Medium         | One release instead of three: every part ships switched off, and revision 29 is proven on it first. Margins of 0.1-0.3 s remain, and the shipped strong model decides rows 2-4                               |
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
- keeping the first exchange of a Run instead of a Start input (commitment 9), reopened
  by checkpoint 9 item 4.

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
| Several questions in one turn (approved)   | "Question 2 of 3"; Arabic "السؤال 2 من 3"                                                                                                                                                                                          |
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

- **picture retries (owner, 2026-12-13).** A stopped step is retried only while its
  retry allowance lasts. The allowance for pictures stays 0 by default and is changed
  in Administration → Booklets → retry defaults, so a stopped picture is retried only
  after an administrator raises it;
- **one retry after a stop.** A step stopped twice by a limit is not tried a third time;
  the page shows the message for a step that cannot be tried again. This caps the double
  cost at one extra call per step;
- **the retry breaker.** When 5 steps were stopped within an hour, retries of stopped
  steps wait until the count falls. This keeps a provider outage from doubling the
  platform's spend;
- **the warning.** A warning record when 5 steps were stopped within 24 hours.

All three numbers are settings.

## Status and resume

Current state and the remaining checkpoints: [Remaining work](#remaining-work-the-unattended-run-from-2026-12-16). The table below is the state on 2026-12-14, with later rows updated. Checkpoints 0 to 7 and the later fixes are built, reviewed and
checked locally on branch `task/64-booklet-responsiveness` (code head `053268a` when this
table was written). Staging has not received them. The dated entries, check results and
review rounds per checkpoint are in the [history](responsiveness-history.md#progress-diary);
the rules for the agents and the per-checkpoint reading lists stay in
[Execution](#rules-for-unattended-work).

The booklet model is unaffected by the fixes after checkpoint 7: they changed no schema,
field or index, so the model guide, its JSON example and both diagrams stand
(`npm run docs:booklet-model` regenerates them unchanged).

| Checkpoint                     | State                                                                                                                      | Evidence                                                                                                                        | Remaining                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 Probe                        | Done                                                                                                                       | PR #130, reviewed head `82317ab`                                                                                                | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 1 Measurement                  | Done                                                                                                                       | PR #131, reviewed head `7553262`                                                                                                | Staging figures at stage 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2a Worker                      | Done, ships at one job                                                                                                     | PR #132, reviewed head `69476af`                                                                                                | The owner sets `runs.workerConcurrency` to 3 at the sitting                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2b Question, finish and page   | Done                                                                                                                       | PR #133, reviewed head `bc43f59`                                                                                                | Staging figures at stage 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 3 Exchange                     | Done                                                                                                                       | PR #134, reviewed head `6283079`                                                                                                | Staging time per exchange and the reply sizes, at stage 1                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 4 Manager package 0.4.0        | Done, ships with the Strong model                                                                                          | PR #135, reviewed head `e988b3c`                                                                                                | The real loop first runs at stage 2; see the [shipped strong model view](#shipped-strong-model-view)                                                                                                                                                                                                                                                                                                                                                                                                                |
| 6 Image checks                 | Done                                                                                                                       | PR #136, head `6b30448`                                                                                                         | The real Dify join first runs at stage 1 or 2b; two checks need `imageChecks` 2                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 7 Page experience, long waits  | Done                                                                                                                       | PR #137, head `3097d8f`; extra round and full review at `fed70d8`                                                               | None: the owner's extra review round and a full review (2026-12-14) found nothing blocking                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Fixes after checkpoint 7       | Done                                                                                                                       | Commits `3a8f45b` to `053268a`                                                                                                  | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Fix release (a, d, f, i, k, l) | Done, not yet released                                                                                                     | Branch `task/64-fix-release`                                                                                                    | Review, then a PR into `main` and a new promotion to `_staging`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 5 Release, stage 1, stage 2    | Stage 1 complete 2026-12-15 (0.4.0 draft re-synced, reviewer published and synced, report sent); the owner sitting is next | Fix release #141 as `ff1c3fa`; promotion #142 as `2f029e7`; Release run 49294451224 (attempt 2, after 0007 was applied by hand) | Revision 29's Runs stop at `step_budget` and are recorded `failed`, as before this release. Owner decision 2026-12-15: the recording stays, so nothing is charged; the book page shows such a stop as a pause to continue, not as an error (branch `task/64-step-budget-message`). A pause the Manager chooses itself (code `paused`) also shows the pause message, with the Manager's own reason under it, at most 500 characters (owner decision 2026-12-15, Run 7 second Continue). Evidence in `output/stage1/` |
| 8 Acceptance and documentation | Not started                                                                                                                | The [checkpoint](#8-acceptance-and-documentation-stage-3)                                                                       | After stage 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 9 Remove, then slim            | Items 1 and 2 done                                                                                                         | The [checkpoint](#9-remove-then-slim-owner-review-2026-12-14)                                                                   | R2 to R4 under Remaining work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
