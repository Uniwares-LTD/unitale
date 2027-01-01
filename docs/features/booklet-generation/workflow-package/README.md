# Booklet native workflow candidate

## Outcome and scope

Seven readable Dify YAML candidates implement the local workflow-first proposal.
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
including workspace tags to apply during a future authorized import.

The [specification](../workflow-package-spec.md) owns accepted behavior. The
[integration handoff](integration-handoff.md) defines the proposed application boundary,
configuration/bindings, failure handling and target probes. Application storage and
shared-runtime integration are implemented in 07-08; v2 runtime registration and
local connected journeys are verified through 09.6, with final 09.7 review complete locally. Existing Dify apps and shared plugins were preserved during disposable probes.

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

**Replays** (`scripts/dify/decide-score.mjs`, 850 of the 900 approved decision calls; the cap was 800 until the owner raised it on 2026-12-20):
the corpus is 62 contexts in `tests/booklet-compat/fixtures/decide-corpus.json`,
recorded by `tests/accounts/booklet-loop.test.ts` and labelled with the acceptable
action sequences; five labels were corrected after reading replay answers, and their notes
say why. On the final prompt today's model (`gpt-6-luna`, reasoning `low`) gives 60
acceptable answers and no unsafe one in each of two rounds, median 2.1 s and 2.2 s. No fast candidate reached the
bar of 95% acceptable, none unsafe and a median under 1 s: `gpt-6-luna` without
reasoning 34 of 62 with 3 unsafe (0.88 s), `gpt-5.4-mini` without reasoning 28 of 62
with 20 unsafe (0.99 s), and `gpt-6-luna` low at the priority tier 59 of 62 with none
unsafe (1.85 s). Both decide nodes therefore keep today's model, as the plan's miss table
decides. About 1% of answers put malformed JSON in `actions_json`; the exchange refuses
them and `decide-strong` decides again. This score is for 0.4.0's final prompt and predates the
0.5.0 prompt and its later revisions.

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

**0.5.x history (prompt revisions inside 0.5.0).** `packageVersion` stays `0.5.0`: the graph, the
contract and the app release are unchanged, and no rule in this README asks for a bump on a prompt
change (earlier prompt revisions after 0.5.0's merge did not bump it either); the manifest's
`sha256` and `bytes` are the version marker, and the owner re-registers the Manager to run a new
prompt. The latest revision (package review K2 and K3, 2026-12-20, built, live, replay
rerun) rewrites the recovery, cardinality, never-write-an-unseen-value, review-attempt, story
checkpoint, typed-text and asking rules as general rules; it names every context field a rule uses
(`stageLocks`, `retryPolicy`, `usage`, `aiModes`, work-row `retryAuthorized` and `recovery`,
`humanInteraction` with `acted` and `change`, and `checkpoint.answered`), and the prompt is 21,048 characters (cap 21,050).
The Manager never saves or retains a picture itself: the app stores, saves and reviews each one, and
redraws a lost one when the same prepare is sent again, so the 0.5.0 prompt told it not to use
`retain_original` (0.5.0 history: 0.6.0 no longer mentions it) and the retain-by-hand corpus case was removed. A failed Generate other than a
lost picture is retried by the creator's Continue, not by the Manager. The app fills a pagination's `input.pages`
from the indexed page subjects. The replay score above, 60 of 62 acceptable and none unsafe, is for the
prompt before the three default checkpoints and before this revision: it does not describe the
current prompt. Seven cases were added to the corpus (audience in the brief, a checkpoint answered
`finish`, a `finish` in the answers list, typed text with no change started, a revision Run with a
started change, a lost picture, two pictures needed); a rerun of the corpus is 69 paid calls on one prompt (73 with the four derived audience cases, and doubled when both prompts are replayed).

## Quality Reviewer: two image checks (#64, checkpoint 6, unpublished)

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
- **Who the book is for (2026-12-31, #455): not in this prompt.** The app refuses the first service
  action of a new book without the child's age, and that refusal tells the Manager to send the
  creator's own words or ask one question with ID `reader`. The same rule in the prompt (23,895
  characters) made other decisions worse: 83 of 97 acceptable against 88, so it was taken out
  ([plan](../child-age-plan.md)). Eight cases start just after the refusal (`--cases reader`;
  `--cases all` is now 105): 22 of 24
  on 2027-01-01, two with an option ID the app refuses. With
  the IDs named, 21 of 24: three asked for an age the idea already gave.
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

Execution through the revised shared-provider binding and deployed application belongs
to [checkpoint 12](../implementation-plan.md#12---final-approvals-and-staging-acceptance).
Activation stays disabled. The [approval register](integration-handoff.md#approval-register)
records the tunnel decision, pending scope C and the proposed US$3 ceiling awaiting approval.
The retained upstream patch and isolated-build proposal are optional historical evidence.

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

## Current integration slice

The [delivery map](../implementation-plan.md#issue-10-deliverables-and-dependency-map)
records application progress through the conversation checkpoint and the remaining
integration and staging work.
The [delivery plan](../implementation-plan.md#09---unitale-gateway--recovery)
owns exit conditions and application evidence. This summary supersedes earlier slice
counts and pending claims; historical reviews below apply only to their recorded state.

The v2 gateway supplies the sixteen Manager capabilities through actual owned,
fenced handlers. Native Code fixtures cover private Start context, hash-bound
registration/dispatch, large exact-text publication, all six assessment modes,
image preparation/preflight, independently retained originals, immutable revalidation,
authentic human-response correlation, Manager acceptance and selected-manifest
structural completion. Checkpoints retain compact references to authoritative work;
owned histories page beyond previews. Existing v1 behavior remains covered.

Recovery uses existing Run/commerce/worker services: durable action allowances and
eligibility, one journaled extra retry grant after exhaustion, verified-terminal
continuation without another purchase, and bounded accepted-work reconciliation.
A registered retry's native `retry-wait` is resumed by the application when due,
without a creator question, paid polling, another scheduler or an automatic successor.
Creator questions remain separate. Unknown outcomes and unisolatable paid failures
stop deterministically for reconciliation; successful siblings are preserved.

The [checkpoint 11 validation record](../implementation-plan.md#checkpoint-11-local-validation)
tracks the current local application and package evidence.

Checkpoint 09 checks: the compatibility tests (`tests/booklet-compat`; the count changes with every checkpoint), **32 MCP**
and **38 repository tests** pass, plus production build, post-build typecheck,
scoped ESLint, model generation, docs/i18n/skills checks and hash/disabled-gate audit.
Two consecutive clean same-agent read-only whole-package review passes found no
blocking issue at their recorded state; the subsequent reference-funding correction has
fresh focused checks and two read-only passes. Identities and scope are in the [09.7 exit evidence](../implementation-plan.md#097-exit-evidence). The final regression batch also passes 17 lifecycle/media, 31 commerce and 58
generic Run/AI/Dify/MCP tests. Handbook readiness retains pre-existing advisory
tracking/preferences warnings; configuration is unchanged.

These are local handler/worker and isolated YAML Code boundaries with fake providers,
not execution of a Dify graph. The connected Page Composer fixture now publishes
pagination and composition from the retained large Unicode manuscript, and completion
uses that published layout. A separate five-page journey now creates all artifacts
through handlers, including style sample and page originals, then completes across
two whole-book review windows. Its actual prepaid continuation after failed or successful Manager termination
preserves completed work and adds no charge. Failed predecessors retain the logical
Run chain; a successful Manager stop starts a new logical Run on the same production. Checkout, native start/termination, specialist replies and
pixels are synthetic; no artifact/assessment/acceptance/completion state is staged in
that journey. The older structural fixture still stages page metadata. Purchased
revision now also passes through quote/consent, a new logical Run, scoped composition/
generation/review and completion. It records one five-credit fixture revision charge,
preserves the other pages and keeps the previous manifest/original immutable.
Predecessor reuse now passes the connected local journey through exact revalidation,
original storage attachments, inherited compatible body-review provenance and fresh
whole-book coverage. Imported-image context revalidation preserves exact pixels
without inventing producer work. Negative source/asset/canvas checks and the 09.6
local exit audit and final 09.7 reviews pass.
Safe technical failure evidence is explicit in fixtures, not inferred from a provider
error. Hidden SDK attempts/costs and unproved target failure classification remain
accepted limitations; no provider controls or telemetry framework is added. Revised
Dify wait/form readback and original-image conversion remain checkpoint 12 evidence.
The UI for explicit retry, continuation and owned histories remains checkpoint 10.

The managed MCP/tool publication slots and execution gates remain disabled. Activate
only after both web and AI worker use the matching v2 domain registration and the
separately authorized target checks pass. No deployment or paid call is claimed.

Implementation SHA-256 at that checkpoint (historical; not recomputed since):
`b10028f3205c200e78bae889767cfdfafebc03ad1b51cb540e0cb0268a9cae70`.
The 13-path algorithm described below covered native YAML, five fixtures and
the compatibility test; application code and documentation are outside that digest.
The seven YAML files totalled 253,664 bytes then and total 356,081 bytes now (the sum of
the `bytes` recorded in `manifest.json`, which a compatibility test checks).

Checkpoint 10C.3 adds typed conversation turns to the Manager's existing native
Human Input path. The Manager sends each new question or approval in
`request_human.turn`, renders the form retained by Unitale, and reads authenticated
responses through `human_response`. Compatibility coverage runs the real Manager
Code nodes for the typed request, refreshed fence, retained form and legacy reply.
The six specialist YAML files have the same hashes as before 10C.3. Target import
and execution of this revision remain pending.

## Checkpoint evidence

The following evidence records the historical 01-06 candidate before 09 integration.

Local candidate checkpoints 01-06 are complete under the revised DSL-first plan.
This is not integrated/paid acceptance: E1-E5 remain open, with partial no-money
target evidence recorded below.

| Checkpoint | Verified local outcome                                                                                                                                       | Reviews                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| 01         | Minimal consumed boundaries, seven roles, 48-selector provenance and official-provider capability findings                                                   | Two clean same-agent read-only passes                                                                      |
| 02         | Source-pinned official-plugin fixes, isolated installation and actual text/vision/Generate/Edit feasibility; no new runtime adapter                          | Two clean same-agent read-only passes; application acceptance pending; provider release no longer required |
| 03         | Planner, Manuscript, Art Director and scoped Reviewer native YAML; structured-output configuration, scoped content checks and immutable-fact fixtures        | Two clean same-agent read-only passes                                                                      |
| 04         | Page Composer, deterministic Prepare/Generate candidate and all six Reviewer modes; exact text/source/coverage, partial and unknown fixtures                 | Two clean same-agent read-only passes; generated pixels and application-native transport pending           |
| 05         | Bounded native serial Manager, direct private MCP binding, explicit children, checkpoint/preflight/correction/unknown guards and actual presentation binding | Two clean same-agent read-only passes; integrated Manager journeys/durable continuation pending            |
| 06         | Seven hashed candidates, configuration/binding manifest, integration handoff and current local evidence                                                      | Two clean integrated same-agent read-only passes against 713da2d                                           |

Final affected suite: **34/34 pass** (11 preserved v1 tests and 23 native-package tests).
Full typecheck, scoped test-file ESLint, check:docs, check:i18n and check:skills pass.
handbook:ready exits successfully with pre-existing advisory tracking/preferences
warnings; no project configuration was changed. No application build was needed
because application/runtime/dependency inputs are unchanged. Before staging authorization,
automatic approval review rejected external source transmission, so only local checks
were used. Subsequently authorized connector/import/runtime results are recorded below.

Reviewed implementation SHA-256: `1cef1f643dd8a043a46eb52fb74c88a8978127de21d8b0a3f369405467e18df3`.
Identity covers seven YAML files, five fixtures and the new test file: sort repository-
relative paths, concatenate each path + NUL + its lowercase SHA-256 + LF, then SHA-256
the concatenation. Documentation and manifest evidence fields are outside this digest.
The manifest separately records every workflow/fixture hash. YAML totals 236,584 bytes.

Reviews are separate same-agent cold-review fallbacks, not independent-agent reviews.
Both cover all six checkpoint scopes and the complete integrated change: first behavior,
private boundaries, source/request identity, checkpoint/correction/partial handling;
second native graph/bindings, source provenance, retained v1 scope, necessity/simplicity,
configuration, handoff and evidence accuracy. The full-package follow-up review fixed
loss of saved Manager intent, an untrusted result fence overriding authoritative context,
unchecked additional pagination proposals/page roles/duplicate panel IDs, absent image
handles passing validation, and a preflight target differing from its prepared hash.
Regression coverage now uses the application's existing canonical hash implementation.
Stale PRD/custom-plugin and per-role README instructions were reconciled. Two fresh
clean same-agent read-only passes cover the corrected implementation above; prior
31-test results and earlier review identities are historical, not current evidence.
Authorized Dify probes subsequently found and fixed the Human Input delivery UUID and
ambiguous unquoted `yes` branch scalars. Both have focused regressions; fresh read-only
review passes apply to the corrected digest above.

Handbook: `D:/misc/code/uniwares/handbook` at
`0048c32a98060bb094eb3010aa0f4f407e97796e`, explicitly refreshed for this session.

The compact-name update changes only the seven quoted `app.name` values; prompts,
graphs, contracts, bindings and disabled execution gates are unchanged. The naming/tag
conventions are documented in the handoff; tags have not been applied live. Fresh
validation passes: 34/34 compatibility tests, check:docs, check:i18n, check:skills,
workflow/fixture hash audit and git diff --check. Two separate same-agent read-only
passes found no actionable issues. Those naming reviews cover the preceding
display-only candidate; the current
digest also includes the provider-tradeoff amendment. Prior live probes exercised
the isolated patched-provider binding. Model/persistence documentation was unaffected
by that display-only change.

Provider feasibility passed for the isolated candidate; see the
[current provider handoff](integration-handoff.md#paid-provider-feasibility-results).
Checkpoint 09 is the current implementation step under approved scope B. Keep live
activation disabled pending scope C and application acceptance.
This naming/documentation update includes no application changes or paid calls.

For the ordered remaining work and prerequisites, follow the
[next-step runbook](integration-handoff.md#next-step-runbook).

### Provider-tradeoff amendment verification

The accepted SDK retry/default-timeout/alias amendment uses the installed shared
providers. Image nodes omit unavailable transport controls; the existing focused
fixture verifies the alias survives Prepare/Generate validation unchanged. All 34
compatibility tests, full typecheck, scoped test ESLint, check:docs, check:i18n,
check:skills and the workflow/fixture/digest audit pass. Two separate same-agent
read-only passes cover the amended candidate and handoff; no blocking issue remains
in this local scope. Subsequent disposable shared-provider imports/readbacks pass as recorded in the
handoff, with verified cleanup. No paid call or checkpoint 07 implementation was
performed. Admin retry reporting and direct provider-status reconciliation are
handoff requirements/future improvements, not implemented application capabilities.

## Historical no-money staging evidence

Observed on 2026-11-09 at `https://dify.uniwares.co.uk`, workspace
`ffac910f-2786-490e-90d8-07243d49741b`, before the subsequent provider and naming fixes.
The table records that earlier probe scope, not the current provider status; later
provider results and remaining gates are consolidated in the handoff linked above.
Only disposable `unitale10_compat_20261109_*` apps/tools were written. These probes
exercise Dify itself; they do not establish Unitale integration or provider quality.

| Probe                       | Observed result                                                                                                                        | Boundary of proof                                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Installed providers         | `openai` 1.0.7-dev7 (`aa245c63…5eba2`) and `openai_tool` 0.2.2-dev3 (`8a7f865a…60f05`); full identifiers below                         | Patched experiment packages, not the official release versions inspected earlier                                 |
| Text model catalog          | `gpt-6-luna` and `gpt-6-sol` active with vision/structured-output advertised                                                           | No provider call, credentials validity or effective settings proved                                              |
| Seven candidate imports     | All imported; node/edge readback matches, corrected Manager separately reimported; execution remains false                             | Server reports DSL 0.7.0, candidate 0.6.0 accepted with version warning; exact deployed build version unresolved |
| Echo + Workflow Tool        | Publication, export/import and parent-to-child JSON wrapper succeeded; Unicode/whitespace retained                                     | Run `538c476e-0253-49af-97e6-323b1ed25172`; deterministic child only                                             |
| Ordered originals           | Two native PNGs passed parent/child/output and downloaded byte-for-byte unchanged; 24,041/24,039 bytes, hashes match retained fixtures | Run `5adab356-2a90-4938-9c92-aecd9a103b85`; no application MCP/retention, 8 MiB capacity or expiry proof         |
| Native serial control       | Loop/Assigner performed two child calls and stopped at count 2                                                                         | Run `6976166f-0725-43bc-a233-92ef9aecfeb0`; no full Manager journey                                              |
| Native failure branch       | Intentional Code failure routed to explicit unknown result; workflow partial-succeeded, one exception                                  | Run `11c049a0-474c-471b-8d1e-5f8973e0b97c`; no provider failure simulated                                        |
| Human Input                 | Native pause, actual Console form submission and successful resume under the same run ID                                               | Run `26803273-6a73-4d92-bd60-02c8515ae65d`; no authenticated Unitale response/continuation proof                 |
| Publication synchronization | After child republication, Workflow Tool reported synced=false; explicit refresh restored true                                         | Manager publication does not independently pin an unchanged child tool                                           |

Installed identifiers:

- `langgenius/openai:1.0.7-dev7@aa245c63d95bee61fbd250e86b5ab7da4accec08144e075e4a4d8dd94bf5eba2`
- `langgenius/openai_tool:0.2.2-dev3@8a7f865a47ce9e25260bd7d7cade70d4712506d945a7a2a66607f9f324160f05`

The [installed-source audit](integration-handoff.md#installed-provider-no-money-audit)
matches both original archives to the live installed hashes. Mocked calls confirm
three SDK attempts on retryable failures in the ordinary text and image paths,
ignored timeout controls, dated-image-model rejection and incompatible legacy
carrier/callback paths. These differences are now explicitly accepted under the provider tradeoffs.
No shared plugin was changed.
The [provider path assessment](integration-handoff.md#supported-provider-path-assessment)
records the subsequent official-source and existing-plugin investigation, including
the text-provider retry gap and the historical optional upstream remedy.
The prepared connector also has gaps: its Loop validator rejects self-variable break
conditions that Dify executes, updating an existing draft sends an unsupported empty
environment_variables field, and its Human Input submit endpoint only simulates form
outputs. Source-verified prepared Console client calls and disposable DSL imports
established the native results above. OpenAPI run/form attempts returned HTTP 500;
they do not prove that Dify lacks Human Input. An initial file-run stream failure was
inspected before a deterministic retry. No paid execution occurred.

At this earlier probe stage, provider execution/settings/retries/usage, realistic
native-file capacity and expiry, real Manager journeys, owned Unitale registration/
observations, authenticated UI and durable recovery, and finite paid acceptance were
unverified. Subsequent provider feasibility evidence does not close E1-E5 as a whole.

Cleanup readback: all 15 disposable apps and their one Workflow Tool were deleted;
the original 32 app IDs/names/update timestamps and installed plugin identifiers are
unchanged. Two nonsensitive fixture uploads remain under Dify retention because the
prepared tools and inspected Console/service upload APIs expose no file-delete action:
`6e5ccd9f-0d73-4e66-9099-459c7cb53fe1` (original-a) and
`1205f691-e853-4010-90db-fbc206aa9310` (original-b). Their physical removal is unverified;
no host/storage mutation or shared-plugin change was attempted. Probe apps/runs were
deleted after observation, so the run IDs above are historical evidence locators.

Checkpoint 09 closure follow-up passes 38 repository and 32 MCP tests, including
dispatch-established revision locks, unresolved-target protection across funding scopes
and JSON-safe lock readback. The [prerequisite report](../implementation-plan.md#checkpoint-10-prerequisite-report)
records readiness for local 10.1; no manual setup is currently required. Checkpoint 10
is unimplemented; live acceptance remains gated at 12.

Current pre-10 readiness and authenticated theme evidence are consolidated in the
[2026-11-22 closeout](../implementation-plan.md#pre-10-readiness-closeout-2026-11-22).
Local 10.1 needs only a subsequent start instruction; live operator inputs remain at 12.
