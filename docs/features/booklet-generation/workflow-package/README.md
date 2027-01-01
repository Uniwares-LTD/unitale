# Booklet workflow package

## Outcome and scope

The seven Dify workflows that make a booklet. Manager package 0.6.0 is live on staging. Build
evidence and older replays are in the [history](history.md).

Dify/YAML is authoritative: edit workflows in Dify, export without secrets, and review
the YAML diff. No generator, custom Python plugin, bundled runtime, generated schema
inventory or Dify-engine emulator is delivered.

| Role             | Dify display name          | Candidate                                       |
| ---------------- | -------------------------- | ----------------------------------------------- |
| Manager          | Unitale: Booklet Manager   | [workflow.yaml](manager/workflow.yaml)          |
| Story Planner    | Unitale: Story Planner     | [workflow.yaml](story-planner/workflow.yaml)    |
| Manuscript       | Unitale: Manuscript Writer | [workflow.yaml](manuscript/workflow.yaml)       |
| Art Director     | Unitale: Art Director      | [workflow.yaml](art-director/workflow.yaml)     |
| Page Composer    | Unitale: Page Composer     | [workflow.yaml](page-composer/workflow.yaml)    |
| Image Executor   | Unitale: Image Executor    | [workflow.yaml](image-executor/workflow.yaml)   |
| Quality Reviewer | Unitale: Quality Reviewer  | [workflow.yaml](quality-reviewer/workflow.yaml) |

The handoff owns the [naming and tagging conventions](integration-handoff.md#naming-and-tagging-conventions),
including workspace tags.

The [specification](../workflow-package-spec.md) owns accepted behavior. The
[integration handoff](integration-handoff.md) keeps the application boundary, bindings and
provider decisions.

## Test/Fake steps (Issue 59)

Only the Manager is involved; the six specialists stay byte-for-byte the same in 0.4.0 (later checkpoints changed them, see below). Under the
approved D1 = C, the Manager keeps its real `decide` call. When an admin sets Text or Image
to Fake, the app finishes the specialist or image step itself, so no child workflow runs.

Package 0.3.0 (registered on staging as revision 29) added Manager nodes to send
`aiModeProtocol: 1` (`tests/accounts/booklet-ai-modes.test.ts`). Package 0.4.0
(registered on staging as revision 31) removed those nodes: `booklet_exchange_v2`
sends `aiModeProtocol: 1` itself, and a simulated step finishes inside the same exchange
call (`tests/accounts/booklet-exchange.test.ts`). Managers earlier than revision 29
cannot run a book in a Fake mode.

## Manager package 0.4.0 (#64, checkpoint 4; staging revision 31)

`packageVersion` is `0.4.0`: only the Manager changes, and it needs the app release
that adds `booklet_exchange_v2`. Revision 29 stays registered until the owner switches;
its YAML is frozen whole in `tests/booklet-compat/fixtures/manager-rev29.yaml`, and the
tests that run its Code nodes read them from there. The
[responsiveness plan](../responsiveness-plan.md#4-manager-package-040) owns the design.

- **One loop, one exchange per step.** Each iteration is `turn` → `exchange` (the MCP
  tool) → `route` → one branch → its `store*` assigner. The branches are `decide` or
  `decide-strong`, a `child-<service>` workflow tool, `human` (one question turn),
  `retry-wait`, `stop` (pause or finish) and the constant `uncertain` and
  `specialist-failed` stops. The `model` if-else node after `human` routes the next
  decision to `decide` or `decide-strong` from the previous exchange's `exchange.model`
  (`fast` goes to `decide`, anything else to `decide-strong`); `route` also reaches either
  directly. `loop_count` is 71: the smaller of 100 (staging's
  `LOOP_NODE_MAX_COUNT`) and 499 divided by the longest iteration's 7 nodes.
- **The app authors the loop's state.** The exchange takes the carried request, the
  decision and its reason, `executionReady` and the Run context, and replies with the
  next branch, the context for a decision, `carry` (the next request) and `result` (the
  Run's outcome on a stop). A Run's first exchange carries no decision.
- **The context carries what `read_document` gave revision 29**, which has no action
  here: `production` (brief, configuration, a new version's `sourceSubjects`),
  `contents` (each artifact's current revision, 48 KiB in all, the rest named in
  `contentsOmitted`), `latest` (the latest work's result) and `imageSettings` (the
  latest picture request's settings).
- **Two decide nodes.** `decide-strong` is `decide` with today's model; the exchange
  names it after a refusal and when the Administration setting **Manager model** is
  Strong. The setting ships as Strong.
- **Several questions in one turn.** A turn holds one style choice or approval, or 1 to 4
  independent questions, answered together as one `answers` reply (owner decision,
  2026-12-13).

**Limits (S12)** for the staging Commerce package, set at checkpoint 5: `maxManagerTurns`
counts decisions and keeps its value; `maxTextCalls`, `spendingCeiling` and
`retryDefaults` are unchanged; `maxImageCalls` becomes the purchased pictures plus
the correction allowance plus 2 for discards (D15).

## Manager package 0.5.0 (#64, one-package plan P5; merged and released to staging 2026-12-20)

`packageVersion` is `0.5.0`. It is built with the app's P1 and released with it (the
[plan](../responsiveness-plan.md)); 0.4.0 stays frozen at
`tests/booklet-compat/fixtures/manager-0.4.0.yaml` for the replay comparison.

- **Prompt.** One template per action shape and the book manifest's shape; fixed tables of
  operations, artifact kinds, page roles and review operations; every source cited by
  `artifactId`, a correction review by its findings (the app adds the baseline they were
  found on) and a manifest by its pages (the app adds each picture's assetId); the
  excerpted context, its
  omission lists and the marked `latest` explained; no save-then-cite instruction (the app
  resolves a revision saved earlier in the decision); one general asking rule (use the brief,
  the earlier answers and the index, and ask only what is unsettled and would change the work;
  the brief's `Not stated` audience is data the Manager reads, not a marker).
  `decide` and `decide-strong`
  read one prompt, and a test keeps them identical. Step order stays with the prompt (D22).
- **Graph.** The `contextContract` parameter is gone, and so is `finish`: the exchange's
  reply carries the creator-facing outcome (`view`) and the booklet result
  (`result`, set only on pause and finish), the loop keeps the last terminal reply's, and `end` returns them.
  `uncertain` and `specialist-failed` keep their own constants (what revision 29's `finish`
  returned for them), and a Run that runs out of steps returns the step_budget outcome. The
  loop simulator's tests walk every edge with these replies.
- **Replays.** `scripts/dify/decide-score.mjs --prompt both` replays the 0.4.0 and 0.5.0
  prompts on the draft decide node, 0.5.0 on the contexts as the app projects them
  (`decide-requests.ts`), and scores the label and the app's own request checks (fills,
  then the guard) by refusal class. Four audience cases are derived from recorded contexts.

## Quality Reviewer: two image checks (#64, checkpoint 6; published 2026-12-20)

The [responsiveness plan](../responsiveness-plan.md#6-image-checks) owns the design;
the Manager does not change.

- **The number of checks travels in the request.** The app asks for two with
  `constraints.checks: 2` on an image review of two items: the picture (`review`), then
  its exact prepared request (`request`, whose input adds `prepared`). Without it, or with
  1, `validate` returns `checks: "1"` and `route` takes today's path, `assess` → `pack`
  or `unknown` → `result`, unchanged, so revision 29's requests run as before.
- **Two checks run as parallel branches.** `validate` splits the request into one-item
  requests, `picture` and `asked`. `assess-picture` and `assess-asked` run side by side,
  each with its own `pack`/`unknown` pair and aggregator. A variable-aggregator outputs
  the first of its variables that exists, so it cannot merge two live branches: `join`
  reads both aggregators and returns one result in the request's order, `unknown` if
  either branch failed. `result` takes `pack`, `unknown` or `join`, whichever ran.
- **Both items are image assessments of the same version.** `pack` sets
  `requestHash` from `prepared`, so only the request check's assessment carries it.
  Producer, evidence and assessment binding are unchanged. The app records a passing
  check only when both pass, and refuses a review carrying `checks` that the Manager
  sends itself.
- **Permissive criteria (D15).** All three `assess` nodes share one prompt, which names
  the blocking problems of the plan's owner inputs. Anything else is an advisory
  finding, because a pass allows no limitation. The request check asks for repair only
  when the request itself causes a blocking problem.
- **Discards are the app's.** A request check that asks for repair discards the picture
  (at most two per booklet), and the Manager sees the failed review as for any picture.

## Configuration and limits

All model execution defaults to disabled through `execution_ready=false`. Prepare is
unpaid and can run independently. The app does not need to start it: inside a booklet
exchange it computes the same result itself (a TypeScript port of this package's
`validate` code, kept equal by a parity test) and goes straight on to the Generate. The
package's Prepare route stays for a dispatch outside an exchange and for a Prepare
already running. Manager's managed MCP and six Workflow Tool provider
IDs contain explicit `BINDING_REQUIRED` slots. Disposable copies have passed import
and semantic graph readback; these are not integrated or paid-accepted publications.
The empty DSL dependency
arrays do not mean dependency-free: reuse/configure and verify the installed providers
listed in the manifest before an authorized import, then export their real identifiers.
No package hashes or installation identities are invented here.

The installed shared text dev7/image dev3 providers are selected in the manifest.
The user accepts their automatic SDK retries, existing network timeout and Sunburst
alias under the [provider tradeoffs](integration-handoff.md#accepted-provider-tradeoffs).
No provider patch/release/new installation is required. Blanket Dify node retries
remain disabled; guarded application action retries are locally fixture-tested; SDK attempt counts and complete costs are unknown unless evidenced.
The image candidates omit unsupported retry/timeout configuration fields.

Historical patched-provider probes passed and their disposable resources were removed.
[Shared-provider import/readback](integration-handoff.md#shared-provider-importreadback-evidence)
passed for all seven disabled candidates. Local application integration and
retry/reconciliation verification are complete through
[checkpoint 11](../implementation-plan.md#11---integrated-verification-and-handoff).

## Manager package 0.6.0 (#64, package review K9-K11; live on staging)

`packageVersion` is `0.6.0`, bumped once for K11 because the Manager's action list changed
(`retain_original` is no longer offered; the app refuses it alone, with what to do, when a
0.5.0 Manager still sends it). 0.5.0 stays frozen at
`tests/booklet-compat/fixtures/manager-0.5.0.yaml` (the prompt at commit `9965404b`) for the
replay comparison; `decide-score.mjs --prompt both` now replays 0.5.0 and 0.6.0.

- **Several pictures in one prepare (K11).** An image-executor prepare carries one to four
  items, one picture of one subject each, in drawing order. The app draws the first at once
  and keeps the others in the checkpoint (one shared copy and each item, at most 16 KiB);
  each later one gets the callId `<callId>.<n>` and starts in the same exchange once the one
  before it is accepted. A refusal, a failed or discarded picture, a failed retention, a
  pause, the time budget, a new decision or a new Run ends the queue (a stop takes no step
  and leaves it to the next Run). The Manager's context then lists as `checkpoint.undrawn`
  only the pictures whose Generate never ran or was refused, and the prompt tells it to send
  them again; a drawn picture is never listed, so it is never paid for twice. The list holds
  subject IDs, whichever ID the Manager named, and a picture already saved stays on it only
  while a change or correction of it was refused and is still to do (#455). One prepare
  never spans a stage lock or a creator checkpoint. Each picture is still its own Prepare,
  Generate, retention, save and review, so cost per picture is unchanged.
- **Page references (K10).** For a page the app adds the layout and the reference pictures of
  the subjects it shows (Manager-cited first, then the page's speakers, then on a cover the
  characters its specification names (#251), then the subjects of the units it shows, then
  on a cover the places named, at most four) to the preparation, cited as sources, while their
  originals fit the 8 MiB transfer; one left out is not cited, and the Manager's own are
  refused over 8 MiB rather than trimmed. The prompt's "the app adds" list says so.
- **Batched text reviews (K9).** One reviewer call judges up to four text or specification
  versions saved by one result (224 KiB at most); the reviewer prompt judges each item on its
  own ("another item's result never decides this one"). Pictures are reviewed alone.
- **Prompt.** The one-picture rule is rewritten in place in both decide nodes and the unused
  `retain_original` template and allowed action are gone; the picture rule says one prepare
  never crosses a stage lock or a creator checkpoint and what `undrawn` holds: 21,043
  characters (cap 21,050).
- **Checkpoints that are over stay over (2026-12-30, inside 0.6.0).** A replay before publishing
  showed the prompt with used-up corrections and "never say a refused change was applied" asking
  the style question again with character pictures half drawn (right in 1 of 5 tries; the live
  prompt 5 of 5). The claim rule now stands with the rules for turns to the creator, not beside the
  pause rule, and a checkpoint is also done once the creator approved its work or work it comes
  before is saved: 23,103 characters, and the cap moved from 23,100 to 23,150. Five cases cover used-up
  corrections (`--cases corrections`; `--cases all` is now 97): ask, never offer "keep" for an
  unsafe item, act on each answer. Replays (gpt-6-luna, ledger 1,767 of 2,000): the five cases 30
  of 30; the undrawn case 5 of 5; the older 92 cases 78 acceptable and 6 unsafe, against 77 and 7
  for the live prompt the same day. That live prompt scored 83 and 4 on 2026-12-23, so one round
  cannot tell two prompts apart: repeat the cases that differ. Some 0.4.0 labels
  (such as walk #5 and #6) still count a checkpoint question as wrong where the prompt asks for one.
- **Who the book is for (#455): not in this prompt.** The app's refusal of the first service step
  tells the Manager to name the creator's words or ask the `reader` question; the same rule in the
  prompt made other decisions worse ([record](../child-age-plan.md)). `--cases reader` has its
  eight cases; `--cases all` is now 105.
- **A lost answer is asked for again (staging 2026-12-16 to 27, inside 0.6.0).** When a step
  passed the tool time limit, Dify got an error text with no `next`, so `route` failed and the
  whole Run ended. `route` now sends the app's `Tool execution …` text to `resend`, which changes only a
  count: the next turn sends the same step, and the app answers it from its receipt. After ten
  in one Run it stops as `uncertain`, and Continue goes on.
  An error inside the tool has the same text, so it is resent too, at once; one that lasts ends as
  that stop, no longer as a failed Run.
- **A refused provider call is a failure, not an unknown (staging 2026-12-30, inside 0.6.0).** The
  provider account ran out of credit during a book, and the review and the Manager turn it hit were kept as
  `unknown`. Nothing can settle such a row, and completion refuses a book that holds one. Each
  specialist's node behind a failed model or picture call now reads its `error_message` (the image
  tool puts the error in its `text` instead) and answers `failed` with a fixed reason when the
  provider answered HTTP 400, 401, 403, 404, 413, 422 or 429, or the text names no credit, a rate limit,
  rejected credentials or the safety filter. The normal retry rules then apply. A timeout, 408, 409, 5xx or any other text
  stays `unknown`. The app applies the same rule to the Manager's own turn (`providerRefusal`); a test keeps
  the copies equal. The no-credit text was read from both failed steps in staging Dify: "[models] Bad Request
  Error, You have no credits remaining. …", with no HTTP status. The plugin gives "Bad Request
  Error" to some server errors too, so that label alone proves nothing. The safety wording was read from the
  Manager's step on staging on 2026-12-31: "[models] Bad Request Error, Invalid prompt: your prompt was flagged as
  potentially violating our usage policy. …", also with no HTTP status. All refusal phrases are
  matched case-insensitively, and when `Error code: 408`, `409`, or `5xx` is present it
  short-circuits to `unknown` before phrase matching (code-less errors rely on the phrase list alone).
  The additional safety phrases (`content_policy_violation`, `moderation_blocked`,
  `rejected by the safety system`, `violates our content policy`) have not been observed on staging
  yet. The other wordings come from the plugin source and the provider's SDK and have not been seen on staging.
- **Typed-change pauses (staging 2026-12-21, inside 0.6.0).** A staging book paused twice: a
  concept that came back `needs_input` was resent as a revise of nothing, and after a story change
  typed at the checkpoint the app refused all other work for good (see the
  [package review](../package-review.md)). The app now ends the change when its work is shown
  again or accepted and words each refusal as the next step. The prompt asks for a plain pause reason for the
  creator, a `needs_input` resend without `"intent":"revise"`, a change revised once and its
  checkpoint shown again before any work outside it, and the style checkpoint before any
  `character_spec`, `location_spec` or reference picture (journey 5's three replays that wrote
  character specifications first are now outside the rule as well as the label): 21,589
  characters, and the cap moved from 21,400 to 21,600. Two corpus cases come from the book's own
  decide prompts (`view: true`, the second with the app's revised refusal wording). Paid replays
  on 2026-12-21 (43 calls, ledger 893 of 900): with the refusal "add correction metadata" or a
  generic "go on", the change case paused or sent the concept again in 5 of 6 calls; with the
  change-aware refusal it carried the change into the outline in 3 of 3. The needs_input case sent
  the concept as new work in 3 of 3. An intermediate wording of the change rule made the
  single-sample case write character specifications in 2 of 2; the final wording, with the style
  checkpoint ordered before specifications, asked it in 2 of 2. On the final prompt, 15 of 18 calls
  were acceptable: the locked-stage typed-text case revised the concept once (the stage lock
  refuses it) and paused once with a plain reason, and the just-answered story case answered
  once with a stray acceptance first (the app refuses it), as once on 2026-12-20.
- **Checkpoint rules after real journey 5 (2026-12-20, inside 0.6.0).** The journey asked the story
  checkpoint five times and then paused at the style checkpoint, because the prompt asked for two or
  three samples and the staging package gives one. The prompt now gives the checkpoint questions fixed
  ids (`story`, `style`, `characters`), shows a single style sample as an image with a checkpoint
  question (owner decision 2026-12-20), words the two options ("Looks good, continue" and "Make the
  rest without asking me", in the book's language, never as finishing or stopping here), ties the
  creator's reply to the question in `checkpoint.humanInteraction`, and reads `checkpoint.answered`
  with each answer's question id: 21,396 characters, and the cap moved from 21,050 to 21,400. The
  app also refuses an answered question asked again (see [MCP guidance](../../../mcp.md)). Three
  corpus cases come from the journey's own decide prompts (`view: true`: already the app's
  projection, replayed as recorded, with the question wording the revised prompt produces). Paid
  replays of the five checkpoint cases on 2026-12-20 (48 calls, ledger 850 of 900): with the old
  recorded wording ("continue making this book, or finish here?") the Manager took the answered
  question for something other than the story checkpoint and asked it again in 7 of 9 calls when
  the reply had just arrived (1 of 9 when it was answered earlier); with the revised wording it
  carried on in 3 of 3. The single style sample was shown as an image with the style question in
  6 of 9 calls; in the other 3 the Manager wrote character specifications first, which the rule
  allows (the checkpoint is due before any reference picture) and the case's label does not.
- **Earlier in 0.6.0 (K11).** Two corpus cases were added (four characters ready: one prepare of four; part-way through,
  `checkpoint.undrawn` of two: one prepare of two), and the two-pictures case now also accepts
  one prepare of both. The corpus records no page pictures, so characters stand in for pages.
  A rerun of the corpus was then 71 paid calls on one prompt; since 2026-12-22 it is 85, or 92
  with `--cases all` (four audience and three context-rule cases), doubled for both prompts.
  `--package FILE` replays another Manager YAML, such as the published one beside a revision.

Release order for 0.6.0 (each step needs the owner's approval for that action). State 2026-12-20: all five steps are done (the app is released, last as commit `673d84ce`; the Quality Reviewer draft was replaced and published, workflow `749d30a5` to `5ced248f`; the Manager draft is synced; the owner re-registered the Manager and re-provisioned), and the paid replay of the 0.6.0 prompt was run:

1. Release the app and confirm readiness.
2. Replace the Quality Reviewer's draft with the package (`node scripts/dify/sync-specialist.mjs --preview quality-reviewer`, then `--apply`), publish it (`node scripts/dify/publish-specialists.mjs quality-reviewer`) and confirm its Workflow Tool reads `synced`.
3. Preview, then apply, the Manager draft (`node scripts/dify/sync-draft.mjs`, then `--apply`); the script does not publish it.
4. In Administration → Orchestrators, re-register the Manager copy with **Saved draft — publish if changed** and confirm the registered workflow ID changed.
5. In Administration → Booklets, open **Earlier policies**, press **Re-provision**, then Preview and Provision.

Why this order: a 0.6.0 Manager against the old app is refused (it sends several items in one prepare); the new app with the registered 0.5.0 Manager works (single-item prepares; a stray `retain_original` is refused alone), so the app goes first. Rollback: re-register the earlier Manager revision (and re-provision).

Staging acceptance closed on 2026-12-15 (#21), and the workflows run there on real models. The
exported YAML keeps its execution gate off and its binding slots empty on purpose.

Local capacities: child JSON 256 KiB; original 8 MiB; one to sixteen explicit creative
items per call; one scoped image call with multiple output slots; whole-book windows
of one to four pages; one to four pictures per image-executor prepare, drawn one after
another (0.6.0); text reviews batched up to four items and 224 KiB; up to four reference
pictures added to a page's preparation, trimmed to 8 MiB in all; Manager 0.4.0 to 0.6.0 at most 71 loop iterations per Run (then Continue;
revision 29: 20 turns, `step_budget`);
checkpoint 64 KiB and context 128 KiB. These
bounds fail explicitly without truncation. Grouping and capacity are initial workflow
choices, not permanent product or application schema restrictions.

## Authoring rules from staging acceptance

When a staging Manager or tool call fails or is slow, read the app's side through the
[Diagnostics API](../../../staging-first-deployment.md#investigate-staging-with-the-diagnostics-api)
before asking for host access (#91). On failed or timed-out calls, the tool's "Request ID"
links the Dify node to the app's record; for slow calls that succeeded, search by `runId`
or `mcp-tool` event and time window.

Staging acceptance (#21, #64) found defects that the local checks didn't catch. Apply
these rules to any change to the Manager, a specialist or the booklet tools:

- **No public Start input on the Manager.** Its Start has one required private `context`
  input (the application capability); booklet Runs start with `inputs: {}`. Policy provisioning and the storefront refuse a Manager with a required
  public input (#51). Intent and the brief come from `booklet_context_v2` and the
  production document. The test "the Manager registers with no browser inputs" in
  `tests/accounts/booklet-mcp.test.ts` checks this.
- **Questioning policy lives in the package, never in the app** (D22). What the
  Manager asks, when and in which order (the audience included) is decided by the
  prompt and the package alone. Don't add a start-form field, an app-side marker or an
  app check that names a question due. A new brief stores its audience as `Not stated`,
  a plain value; the prompt asks only what the brief, the answers and the index leave unsettled and
  what would change the work (a general rule). The checkpoint keeps the creator's last 6 answers
  as data and a started change as `humanInteraction.change`: recording what was answered or started
  is not deciding what to ask, so D22 holds (the app names no question due and holds no flag).
  _Amended 2026-12-31 (#453 Option A):_ when the creator chooses `"finish"` (_"Make the rest without
  asking me"_) at a `story`, `style`, or `characters` checkpoint, the app keeps `checkpoint.finish`
  for the whole book and refuses later `story`/`style`/`characters` checkpoints and multi-sample
  `styles` parts until a later creator change clears it. This carries out the creator's own command
  (like Continue); the app still does not decide what to ask.
  The app enforces only the limits D22 names (the finish choice and the child's age);
  another one needs the owner's decision.
  One exception, decided on [#251](https://github.com/Uniwares-LTD/unitale/issues/251): when an item's
  corrections are used up, the app refuses another one with "Ask the creator what to do with this
  item". The refusal names the way out of a dead end; the prompt still writes and sends the
  question. The app only checks its form: asked alone, with one version behind "keep".
  The three default creator checkpoints (story, style, characters; owner decision
  2026-12-19) and their "finish without more questions" option are prompt text too: the
  app requires no approval (and keeps only `checkpoint.finish` once the creator chooses `"finish"`, as amended above).
- **Every booklet is safe for children** ([ADR 0002](../../../decisions/0002-child-safety-policy.md)).
  Check a prompt change against that policy. Its rules and the age question are not in the prompts yet.
- **The model is never the source of a value the system already knows** (D3 to D5, D13).
  Cite by `artifactId`; the app fills revision IDs, hashes, item IDs, registration targets,
  review windows and a Generate's preparation from its `callId` before its checks. Don't
  ask the Manager for a field the app can derive, and don't add a prompt instruction that
  copies one. Every refusal starts with what to do, in 100 characters.
- **Manager 0.5.0 shape.** One prompt serves `decide` and `decide-strong` (a test keeps
  them identical). There is no `finish` node and no `contextContract`: the exchange's
  `view` and `result` end the Run. The app stores, saves and reviews each
  picture itself, and redraws a lost one when the same prepare is sent again (the work row says so in
  `recovery`); the prompt has no save-then-cite step, because the app resolves
  a revision saved earlier in the same decision. There is no `read_document` node: the
  context's excerpts and omission lists carry what the Manager needs.
- **Every offered action must make observable progress.** The Manager looped between
  `read_document` and `lease`. `lease` never holds anything and always returns
  `leaseHeld: false`, which the model read as a lease it still needed (#53). Don't offer
  an action whose result can't change the facts the model decides on. Keep the
  prompt's "Allowed actions" line identical to `exchangeActions`; a test in
  `tests/booklet-compat/native-package.test.ts` compares them. Revision 29 also kept a
  `decide` output enum and `guard` `ACTIONS`; 0.5.0 has neither node.
- **A model mistake must not fail the Run.** A Code node has no error branch, so an
  exception ends the Run (#64). In the app's own checks (`src/lib/server/booklets/guard-v2.ts`), raise only for
  integrity faults the model cannot cause. Turn everything else into the `rejected` turn, which reaches the model
  as a refusal note, or into a pause with a code. See
  [integration handoff](integration-handoff.md#checkpoint-07-storage-boundary).
- **A child's originals need their Dify file IDs.** The exchange attaches each original
  as an image; Dify turns them into files only after the tool returns, so the app can't
  name them. The Manager's `bind` Code node, on the child path only, copies each file's
  `related_id` (or `id`) into the request's `references[i].nativeFileId`, in order, and
  every child checks it. Package 0.4.0 dropped revision 29's `bind-originals` step, and
  the first real picture review failed with "Original identity missing" (#64, P7 real
  journey 2). A count mismatch is an integrity fault and ends the Run.
- **Keep the loop inside Dify's 500 node executions.** Packages 0.4.0 and 0.5.0 loop at most
  71 iterations of at most 7 nodes (revision 29: 20 turns of at most 24). A test in
  `tests/booklet-compat/native-package.test.ts` recomputes this from the graph, so
  adjust `loop_count` when an iteration gains nodes.
- **Runs last longer than two minutes.** The AI worker follows a Dify run in bounded
  120-second stream attempts and marks the job `unknown` between them. A tool or
  repository guard that admits only `running` or `paused` fails every real Run at
  about +120 s (#53). Use `isLiveManagerJob` (`src/lib/server/booklets/live-run.ts`)
  in any v2 path that checks the Manager job. A source-scan test in
  `tests/accounts/booklet-mcp.test.ts` catches the literal `["running", "paused"]` job
  filter in the v2 booklet server modules. It is a tripwire, not a full check.
- **Republishing a specialist needs a Workflow Tool re-sync.** Observed in staging
  #21: after a publish, Dify showed each specialist's Workflow Tool as `synced: false`,
  and re-saving the tool restored `true`. Treat an unsynced tool as possibly running the
  previous version, and check `synced` after every specialist publish.
- **A Human Input pause arrives without its form.** The worker records the decision
  with only its token. Before #64 the form was fetched only when something viewed the
  decision, and every question stayed `preparing` in staging #21. The worker now
  fetches and stores the form when the question arrives, and the booklet conversation
  shows a question from its `request_human` receipt without reading any form. When
  storing failed, a reply loads the missing form. Tests that write `form` straight
  into `runDecisions` skip this path, so pass a `loadDecisionForm` stub instead.
- **Dify 1.17.1 rejected environment variables in draft sync** (staging #21). Change them through
  `POST /apps/{id}/workflows/draft/environment-variables`, then publish.
- **Never ask the model for something it cannot produce** (#64). The Manager model
  cannot compute SHA-256 hashes, copy long source text exactly, or remember state from
  an earlier Run. Staging run `8c494dd2` failed because registration needed a
  `requestHash`. Let the workflow and app derive anything mechanical, as registration now
  does ([handoff](integration-handoff.md#minimum-managerapplication-interface)). Before adding a field the model must send, ask whether code
  could derive it from IDs the model already has. Since `r2-after-1` (2026-12-16) prepare
  takes `input.specification` and `style` from its one cited source of each kind, and a
  cited `revisionId` the model mistyped is resolved by its `artifactId` and `contentHash`
  when exactly one revision matches. Revise `baseline` still needs copied text.
- **The prompt is the model's only contract** (#64). The model cannot read this
  repository, so a prompt that points to `integration-handoff.md` or only names fields
  makes it guess. State every argument shape, allowed enum value and ID rule the app
  validates inline in the `decide` prompt, including which kind of ID each field takes,
  and add a compat test that the prompt states it, like the `index` test in
  `native-package.test.ts`. Change the prompt in the same PR as the MCP tool schema.
  Staging run `a4cabac7` invented `index` fields; run `ff8c0300` put an artifact ID where
  a subject ID belongs.
- **A refused tool call must tell the model why** (#64, #86). Dify reports an MCP tool
  error as a successful node with `{"data": []}`, so the workflow must detect it, and the
  model can only correct a request whose reason it sees. Keep new `AppError` messages free
  of request values so they stay safe to show, and never treat a tool reply without a
  `result` wrapper as success. The [handoff](integration-handoff.md#minimum-managerapplication-interface) and [MCP guidance](../../../mcp.md)
  describe the mechanism.
- **Answers and reads are not progress** (#64, #84). Tell the model where each fact lives
  and whether it can change: run `68a9db9e` re-read the production every turn, waiting for
  the brief to show the owner's answer, which stays in the checkpoint. Stop such loops in
  code; the [handoff](integration-handoff.md#minimum-managerapplication-interface) describes the re-read guard.
- **Every reasoning turn costs a text call and time.** Manager turns have their own
  bound, `execution.maxManagerTurns` (200 when unset); `maxTextCalls` bounds specialist
  text calls only (#89). A turn takes about 20 seconds. A loop of reads or refusals spends
  turns and time before any story exists. Measure a turn's parts (the context call
  records its phases) before changing it.
- **Keep the context call fast as history grows** (#64, #86). `booklet_context_v2` runs
  every turn under the MCP tool limit (10 seconds by default). Run `ff8c0300` slowed from 3
  to 11 seconds because a query used only the `uid` prefix of an index. Filter context
  reads by fields with an existing index, and check the query plan against a large
  seeded history.
- **Never use YAML 1.1 boolean words as branch IDs** (#64). Dify parses YAML 1.1 with
  PyYAML, which reads plain `yes`, `no`, `on` and `off` as booleans; our tests parse YAML
  1.2. A copy of the Manager lost the quotes on its `case_id: yes` branch and failed to
  start, so #76 renamed the branches. The test "seven readable native candidates preserve
  private bindings and disable node retries" refuses `y`, `yes`, `n`, `no`, `on` and `off`
  as `case_id` values even when quoted; quote any other enum-like scalar.
- **Count Dify steps per turn.** Dify stops a Run at 500 node executions or 1,200 seconds
  unless `WORKFLOW_MAX_EXECUTION_STEPS` and `WORKFLOW_MAX_EXECUTION_TIME` are raised. See
  "Keep the loop inside Dify's 500 node executions" above: each new node in the loop
  shortens a Run, and a node that only passes a value along costs a step every turn (#114
  removed two).
- **A rule that code enforces must be visible to the model that has to meet it** (#64,
  #112). This holds for specialists as well as the Manager. Run `d8649a28` stopped at the
  outline because the Story Planner's `pack` node required `summary`, which its prompt
  never named; an audit then found about thirty such rules. Name every required field,
  type, value list and ID rule in the prompt of the model that produces it.
  `tests/booklet-compat/specialist-contracts.test.ts` checks the prompts against the Code
  nodes; extend it with each new rule.
- **A specialist failure must be recorded and recoverable** (#112). A failed child node
  used to end the Run with the work left `dispatching` and no reason. It now routes to
  `specialist-failed`; the app marks the work `failed` with a bounded, redacted reason
  and sets `retryable` while the retry policy has an attempt left. The Manager reads that
  with `reconcile_work` and retries with `registration.retryOf`. When a specialist
  returns content its own `pack` cannot accept, return the item as `failed` with a
  `contract:` limitation; raise only for identity or integrity violations.
- **A Code node input from a node that did not run this turn is `None`.** In graphon
  0.7.0 (source reading, not observed on staging) `nodes/code/code_node.py` passes `None`
  for an unresolved selector, and `graph_engine/loop_container_handler.py` clears the
  outputs of every in-loop node before each iteration; only loop variables such as
  `carry` persist. Don't rely on either across engine versions: when a node reads from
  exclusive branches, choose by a value that is current for this turn. In
  revision 29, `guard` took the carried decision only when the loop's `carry` was set, and
  `consume` picked the tool text by action name (#114); 0.5.0 has neither node.
- **Publishing the Manager in Dify changes nothing in the app.** Unitale runs the Manager
  version registered in Administration → Orchestrators. A prompt published on 2026-12-09
  never ran; the book kept using the version registered the day before. Follow
  [updating the Manager](../../../staging-first-deployment.md#troubleshooting): replace the
  draft, re-register with "Saved draft — publish if changed", check that the workflow ID
  changed, then provision the policy.
- **Replay the failed request before publishing a specialist fix.** Take the child
  request from the failed Run's node inputs and run it once on the specialist's draft
  (`POST /apps/{id}/workflows/draft/run`). It shows
  whether the fix works before the owner continues the book. It is a paid provider call
  outside Unitale's Run accounting (an image call for the Image Executor) and needs
  explicit session authorization.
- **Every answer a specialist may give needs a Manager rule, and one replay proves
  nothing** (#64). The Quality Reviewer answered `inconclusive` to 1 of 58 identical
  outline reviews, saying no brief or criteria were supplied. The Manager had no rule
  for that answer and paused the book. Three rules now cover it: a review carries the
  target's tuple first, then the revisions it was made from; the reviewer is told that
  a brief or criteria that were never supplied are not missing evidence; and the
  Manager reviews once more after an inconclusive or blocked answer, then pauses. The
  second review carries `constraints {"attempt":2}`: the app refuses a request identical
  to earlier work whatever its callId, so the marker allows one repeat and no more. For a
  rare answer, replay the same request many times to get a rate before and after the
  change.
- **A picture rule counts pictures, not decisions** (K11). A prepare may carry one to four
  pictures; the app draws them one after another and, when one is not accepted, shows the rest
  as `checkpoint.undrawn`. Don't make the Manager choose Generate, retention or the next
  picture: the app does each, and a rule that names one of them again would be refused.
- **Refresh `sha256` and `bytes` together in `manifest.json`** after any change to a
  `workflow.yaml`. The test "manifest.json's sha256 and bytes are those of each workflow file" in
  `tests/booklet-compat/native-package.test.ts` checks them (#114 review).
- **Run the whole native package suite.** `tests/booklet-compat/*.test.ts` covers the
  package's Code nodes and Start inputs. Run it with `tests/accounts/booklet-mcp.test.ts`
  for every package change. #51 skipped it and left a stale expectation on `main`.

## Verification

From the repository root with Node 24 and locked dependencies:

```powershell
node --conditions=react-server --import tsx --test tests/booklet-compat/*.test.ts
node output/tooling/npm/node_modules/npm/bin/npm-cli.js run typecheck
node output/tooling/npm/node_modules/npm/bin/npm-cli.js run check:docs
node output/tooling/npm/node_modules/npm/bin/npm-cli.js run check:i18n
node output/tooling/npm/node_modules/npm/bin/npm-cli.js run check:skills
node output/tooling/npm/node_modules/npm/bin/npm-cli.js run handbook:ready
```

On this Windows machine run tsx/typecheck/Git helpers outside the sandbox. The new
native-package test reads actual YAML, checks private bindings and executes isolated
Python Code functions. It uses `BOOKLET_PYTHON`, the prepared local runtime if present,
or `python3`. Only Python's standard library is needed; no package/venv is delivered.
The preserved v1 harness remains regression evidence for its own scope.

Local parsing/static checks/pure-function fixtures do not execute a Dify graph or
prove a complete journey, image quality, observed usage or durable native resume.
Do not report mock execution as live evidence. Current results and read-only review
scope are recorded below; review/test evidence from the removed framework is historical.

## Source provenance

[Source selectors](fixtures/source-selectors.json) preserve all 48 published selectors
and their hashes. Six tester selectors are excluded from production; the remaining
material is adapted into role prompts, without fixed personas/counts or callbacks.
Publication commit: `587f1b7775e316f4c58461dd3fda773af6d5dc2e`; extraction commit:
`1d4cc02307edad21aadefc244bcc4e286396b88f`. Two original PNG fixtures and correction
scenarios are retained. The superseded implementation has an ignored recovery archive
at `output/tooling/booklet-before-simplification.zip` with all 356 source hashes verified
before 348 individually inventoried source/generated/test files were removed.
