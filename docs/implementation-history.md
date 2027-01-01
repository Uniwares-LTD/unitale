# Implementation history

Closed milestones and past releases, moved here from the [implementation plan](implementation-plan.md)
and the [deployment guide](deployment.md) on 2027-01-01. Each entry was true on its date. Nothing here
is open work or a rule for new work.

## Unibase 0.5.0 candidate import

Accepted for local implementation on 2026-11-21, based on Unitale
`d78ad24b1d95205592b37b92c9b2a181a72fc288`. The exact upstream candidate is
`2c13d814c02f512edd9acbd3a27a41f530b0aec5`; no `template-v0.5.0` release tag
was available at selection. The task branch is `task/update-unibase-0-5`, targeting
Unitale `main`. Preserve the separate Booklet work branch.

The local import includes the optional runtime/MCP extension seams, generated
design foundation, shared UI helpers, Sonner 2.0.8 and its exact stylesheet CSP
hashes. Unitale identity, modules, tracking and deployment bindings are retained;
project theming was disabled at import. The separately authorized 2026-11-22
[Unitale theme adoption](design-system-extension.md#unitale-adoption-before-checkpoint-10)
enables its project-owned theme before checkpoint 10. The offline page is regenerated from its source.
No Booklet model, schema, storage or persistence contract changes, so its model
guide, JSON example and Mermaid diagrams are unaffected. No new migration or
provider activation is required by this delta.

Local implementation and verification are complete. The import also corrects
test fixtures that assumed Unibase's identity: authentication defaults, MCP
identity probes, environment tags and the private-context provider now follow
the project configuration. Application authorization is unchanged.

Verification on 2026-11-21:

- Clean lockfile installation, typecheck, lint, build and `check:env` pass.
- Unit tests: 128 passed. Account tests: 351 passed, with the optional Redis
  diagnostic-limiter test skipped because no disposable Redis was configured.
  Booklet compatibility: 11 passed. Handbook tests: 14 passed.
- Docs, i18n, skills, template, samples, Handbook readiness and entrypoints pass;
  Handbook sync reports no drift. Both disposable initialized projects build
  independently with isolated namespaces.
- Production-browser checks cover all 24 public preset/theme/width/locale
  combinations, member profile/leave-guard/preference/file journeys, Run and
  credits pages, and nine administrator routes at desktop and 390px. English/LTR
  administration restores Arabic/RTL public presentation without changing its
  preference. Keyboard focus, RTL dialogs/sheets and reduced motion pass.
- A profile save renders a styled toast. Navigation preserves the document nonce;
  injected served-document scripts execute with its nonce and are blocked without
  one. The documented upstream Zod eval capability probe remains blocked; no CSP
  relaxation was added for it.

Tests use installed Git 2.43 and the repository-cached MongoDB 8.2.6 binary.
Python-backed fixtures use `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` on Windows.
PR verification also exposed inherited deployment fixtures that assumed Unibase's
slug and activation defaults. They now derive project identity and establish their
own synthetic MCP/settings scenarios. Portable deployment verification passes 63
tests; 25 host tests require the CI runner's owned Linux container. Deployment
configuration is unchanged. The client-message generator sorts normalized page
paths, with literal routes before dynamic routes, so Windows and Linux produce
the same inventory. All 24 route selections are preserved, including `/runs/new`;
a runtime regression test checks its start action messages. Verification also
passes with reversed directory enumeration. CI's disposable deployment container
passes 86 tests; two tests requiring an Infrastructure checkout are skipped there
and pass in the local portable suite against the available checkout.
Two consecutive same-state, same-agent read-only review passes accompany the
final handoff; no delegation was authorized. Local evidence is under ignored
`output/unibase-import/`.

Commit, push and PR publication for this reviewed import were authorized on
2026-11-21. Integration targets Unitale `main` through a PR; PR merge and deployment
remain separate decisions. Upstream adoption records are historical evidence,
not Unitale verification. Operator intervention: none for this local import.
No live operations, provider activation or Booklet checkpoint implementation are
included.

Handbook baseline: `D:\misc\code\uniwares\handbook` at
`c1b6166437ba729b59723a7dd4066c78e2f15185`.

## Local Google popup sign-in

The [Unitale adoption record](features/local-google-popup/adoption.md) owns the
main-first import of exact reviewed Unibase `02517797c9ecd1d8e9696cd1b68c9b976f2105db`,
local setup and acceptance. Unitale [PR #15](https://github.com/Uniwares-LTD/unitale/pull/15)
merged it into `main` at `528d0a1cf340bad28369bc467776492f2ade6b12`; this normal main
merge brings it into issue #10. The earlier PR #14 import and its Booklet regression
evidence remain [historical adoption evidence](features/booklet-generation/implementation-plan.md#local-google-popup-adoption).
Existing session handling, emulator/staging/production redirects, private configuration
and the separately preserved setup baseline `141eb33` remain unchanged.
This adoption preceded checkpoint 10.

## Booklet plan refresh after Unibase 0.5.0 merge

On 2026-11-21 issue branch merge `dfa8d30` incorporated main `99cb6b5`.
The [remaining Booklet plan](features/booklet-generation/implementation-plan.md#refreshed-baseline-and-design-handoff-2026-11-21)
now maps the pinned Unitale design reference to the existing 10.1-10.7 tasks and
11/12 verification/approval gates. That planning refresh reused adopted UI helpers
without enabling a project theme. The separately authorized 2026-11-22 theme adoption
is recorded in the project extension guide. The local-popup adoption supplied a
passing production build, typecheck and lint. That planning refresh preceded the
booklet UI and conversation checkpoints.

## Issue 64: booklet responsiveness and package (closed 2026-12-20)

Issue #64 is closed. Its last code release is `673d84ce` (2026-12-20, PR #249, promotion #250, no migration);
staging serves `67dc3043`, the same code plus docs. It carries checkpoints K1 to K11, picture sizes (G18), removal of
used upload parts (G17), the review fixes (PR #247) and the journey-5 fixes (G25). Migrations up to
`booklets:0010-reset` were applied by hand (the old staging booklets are discarded); the first staging backup was
taken through the approval route on 2026-12-20 ([deployment](deployment.md#ai-activation-and-acceptance)).
Manager package 0.6.0 is live; journey 5 (the fifth of the owner's 8 real books) finished on 2026-12-20 and is
recorded in the [journey-5 record](features/booklet-generation/journey-5.md). State per item:
[package review](features/booklet-generation/package-review.md#state-as-of-2026-12-20). The
[responsiveness plan](features/booklet-generation/responsiveness-plan.md) is frozen.

Carried by other issues:

- QA #251 (ParhamBeik): release QA, including part 6 for the flows not yet seen on a real book (auto-continue at a
  step limit, the waiting-panel strip (picture tiles), Cancel on a short-credit quote, the reference caps, a typed change with a finish
  choice: C7, G7, G9). Internal evidence (C4, G11, the first-exchange command count) is read from the traces of
  the books QA finishes.
- #256 (ParhamBeik): G21 priced changes the Manager proposes
  ([plan](features/booklet-generation/priced-change-plan.md), owner decisions accepted 2026-12-20), G22 and G23.
- #257 (ParhamBeik): the style gallery.
- #258 (sinasava): G20 and G24.
- #271 (ParhamBeik since 2026-12-23; Sina reviews the final PR): review of the Manager and specialist workflows
  and prompts, with the staging cases recorded there. It includes building the
  [child-safety policy](decisions/0002-child-safety-policy.md).
- #309 (sinasava): what a change may touch after a stage locks.
  [Decided by the owner on 2026-12-23](https://github.com/Uniwares-LTD/unitale/issues/309#issuecomment-8000929248),
  a locked stage stays locked and finished work is kept (released to staging 2026-12-25, #346), and each confirmed
  change brings its own text and image allowance (#264, not implemented). The owner chose on 2026-12-25 that the
  allowance scales with the items redone, starting from 2 pictures and 8 text calls per item.

Not tracked by an issue (recorded in the [package review](features/booklet-generation/package-review.md)): the G5
decision (worker picture storage, waits for `retain` timings), K12 (pictures side by side: the app's side is built and unused until a Manager with lanes is approved and published), a test
for the character picker (K7), three of the 8 real journeys, and production set-up (storage keys, recovery).

## Staging fix: typed-change pauses (2026-12-21)

The owner's staging book `52d33945…` paused twice during creation (runs `17d965ef`, `41bc422c`, `421d09d8`).
A change typed at the story checkpoint kept its charge scope after it was shown, so every picture was refused
for good; a `needs_input` concept was resent as a revise of nothing. Branch `bug/typed-change-pauses` fixes the
app (the change ends when its work is shown again or accepted, refusals name the next step, the creator's
Continue resets the loop counters, specialists get earlier typed answers) and the Manager prompt inside 0.6.0; see the
[package review](features/booklet-generation/package-review.md). No issue was opened (owner request of
2026-12-21: fix and release to staging); QA #251 resumes its typed-change steps after the release.

## Staging fixes: late revisions and finishing as is (2026-12-21 to 2026-12-22)

The owner carried on staging book `52d33945…` through a late change that cascaded through the book. Each pause
was fixed and released (#288, #292, #295, #298, #302, #306): revisions of stale work get their reason and cite
their baseline, `reviseNext` orders them, the app decides what is a retry, text questions get defaults, and
specialists repair content left unclosed. The book then used all 80 text calls before one description was
reviewed. **Finish with what's done** (#312, #315) lets the creator finish a book at that limit on its accepted
pages; see [finishing as is](features/booklet-generation/prelaunch-decisions.md#finishing-as-is-at-the-book-limit-pause).
The owner's book finished that way. No issue was opened (owner requests of 2026-12-21 and 2026-12-22).

## Open work as recorded before 2026-12-20

Issue #10 delivered the seven-workflow package and locally verified creator journey.
The [Booklet delivery map](features/booklet-generation/implementation-plan.md#issue-10-deliverables-and-dependency-map)
owns T01–T28 status and remaining outcomes. The
[PRD](features/booklet-generation/prd.md) owns requirements. The
[workflow package README](features/booklet-generation/workflow-package/README.md)
and [provider handoff](features/booklet-generation/workflow-package/integration-handoff.md#next-step-runbook)
own the package identity, feasibility evidence and target binding procedure.

[Checkpoint 11](features/booklet-generation/implementation-plan.md#11---integrated-verification-and-handoff)
is complete locally, including production HTTP, browser verification and two clean
read-only reviews. Manual real-login testing is deferred.
[Checkpoint 12](features/booklet-generation/implementation-plan.md#12---final-approvals-and-staging-acceptance)
owns staging deployment, managed Dify and MCP bindings, and application-connected
acceptance. Scope C and provider spend remain pending separate approval.

Phone-first review and staging preparation can proceed in parallel. T23 PDF and
T24 sharing follow as distinct delivery milestones.

- Parham leads the phone-first creator and admin review with Sina. [Issue #20](https://github.com/Uniwares-LTD/unitale/issues/20)
- `uniwares-uk` owns staging preparation and checkpoint 12 acceptance. [Issue #21](https://github.com/Uniwares-LTD/unitale/issues/21)

T22 private image downloads passed local verification. The
[booklet delivery map](features/booklet-generation/implementation-plan.md#issue-10-deliverables-and-dependency-map)
records the browser verification. [Issue #22](https://github.com/Uniwares-LTD/unitale/issues/22)

## Staging releases, 2026-12-21 to 2026-12-27

Newest first. Later releases are recorded in their
[promotion pull requests](https://github.com/Uniwares-LTD/unitale/pulls?q=is%3Apr+base%3A_staging+is%3Amerged).

- Staging serves commit `85a975cff0fd63f2cacb72e6b88cc7a140d93a97` (image `ghcr.io/uniwares-ltd/unitale@sha256:e5a153451163da4afc1430a5c068c209c227129e965b5fe1bbfdd8942e0600d7`), released again without app code changes on 2026-12-27 (run 52060732507) to put updated server control files into use; the Check deployment workflow reported it healthy (run 52061119824) and the page-loading burst limit reads 100 on the host. Infrastructure's inventory records the [installed control bundle](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/inventory/srv1.md#unitale-staging-registration). The releases of 2026-12-26 are in the Release workflow history.
- The last release described here before them is commit `382371bba4718c691fc724f3fe05a1192bf5174b` (image `ghcr.io/uniwares-ltd/unitale@sha256:23ce5866b4aa74a33e11d43890f0a275c1b34336f541c49f3e20d6e3b069c8c2`), released 2026-12-25 (run 51847382670): PR #372 (Node.js 24.24.0, five security releases after 24.16.0) with #371 (text only) (main `9a1f261b`), through promotion PR #373; no migration and no Dify publish, readiness ready, and the Check deployment workflow found web and both workers healthy (run 51848447413).
- The release before it was commit `bd9121a688c0950d9aaea6f6271369beefb18c14` (image `ghcr.io/uniwares-ltd/unitale@sha256:5182248c0a5c639e78fce6abd83ee55840330751e69fd69af544d9a4d4c4f720`), released 2026-12-25 (run 51840904695): PR #366 (the story writer gets each character's current name and keeps it, unless the parent asks for a new one; main `67dd27b4`), through promotion PR #370; no migration, readiness ready. In Dify, Manuscript (`ac820511`) was published after it.
- Before that, commit `fd0dcdde17b732152012b860c8f9268679ece50f` (image `ghcr.io/uniwares-ltd/unitale@sha256:398cd723cb79f1a93e0294f087ba70dff7651eeea4dcd17f8ee81d0dc82226e7`), released 2026-12-25 (run 51837072933): PR #358 (a page plan stopped over wording in a locked story gets one fresh review that knows the lock) with #367 (text only) (main `001ed8e2`), through promotion PR #368; no migration and no Dify publish, readiness ready.
- Before that, commit `f8b25ba02bda7e9193e4a71cd05f34dba55b8afc` (image `ghcr.io/uniwares-ltd/unitale@sha256:c9e058ce33bc42df0f9d10cabf14a5e1f77a48304742c5f9d876ae17429a3581`), released 2026-12-25 (run 51832074640): PRs #364 (unknown story names are dropped, the latest answer wins, and the Image Executor syncs from the package), #291 (large picture preview while the book draws), #233 (admins open a user's book read-only), #328 (the start card names the book's language, and Cancel works when credits are short) and #323 (guidance only) (main `1db48b95`), through promotion PR #365; no migration, readiness ready. In Dify, Manuscript (`567158c4`) and Image Executor (`ac81cafc`) were published after it; the Quality Reviewer and Manager drafts were replaced from the package and not published.
- Before that, commit `5350dfe50eaa3789c4beb662d66e266c6532033b` (image `ghcr.io/uniwares-ltd/unitale@sha256:d666196639ece1686a2cb20d7d5d86b4a1d0cb614cc7a115c51bc1749355d19f`), released 2026-12-25 (run 51812875434): PR #362 (specialist workflow changes and the app's matching picture prompt; main `5baf6c55`), through promotion PR #363; no migration. In Dify, Quality Reviewer, Manuscript, Art Director and Page Composer were published the same day; the Image Executor was not until the next release.
- Before that, commit `f8b53a09e9d413da0abe1d8909d314f4303841c0` (image `ghcr.io/uniwares-ltd/unitale@sha256:8e9f32aa98532f7e888fa8648cf0c746746ca85db647617f21f61d820da5e550`), released 2026-12-25 (run 51794566819): PR #360 (missing sources, revision order, kept answers and a retry rule; main `92eb5bc7`), through promotion PR #361; no migration.
- Before that, commit `32145515998760499e41322a052e436bbc578f9b` (image `ghcr.io/uniwares-ltd/unitale@sha256:f33dee343783e09a6f990447f50edf8a4cd3a8e30f304eae2fb4ad91be9918e3`), released 2026-12-25 (run 51788228229): PRs #342 (a finished item is saved when its sibling made nothing) and #333 (the story knows the book's character and place limits) (main `d497a7b0`), through promotion PR #359; no migration.
- Before that, commit `384b98ee8e086ba9e7b2e2b4047abc64ebba403a` (image `ghcr.io/uniwares-ltd/unitale@sha256:10f86679814162d0b08dcf79a3a64dc8dd253985390b0cf71590ea3df2b60da8`), released 2026-12-25 (run 51783358241): PRs #329, #334, #335, #345, #346, #354, #355 and #356 (main `aa6d4a4a`), through promotion PR #357; no migration.
- Before that, commit `8f0555a792149cf86ad0b71afe680a1ab8b5a390` (image `ghcr.io/uniwares-ltd/unitale@sha256:e647331aa8c041091330e31bda8ea151d7457797d0a8e6fc3d843f7a08e91c11`), released 2026-12-24 (run 51546771166): PR #349 (development-only package updates, with `semver` 7.8.6 and `tslib` 2.9.1 in the app; main `2a639966`) with #350, through promotion PR #351; no migration, no prompt change, readiness ready.
- The release before it was commit `a3d909e948b216170b3181fa933466e2185ecc75` (image `ghcr.io/uniwares-ltd/unitale@sha256:c6683cb61ffb5fb73fc7a188c9e76603fec7a73f7e097d66acbceeb041ee432e`), released 2026-12-24 (run 51532032940): PR #347 (runtime package updates: Next.js 16.4.6, MongoDB driver 7.9.1, Firebase 13.5.1 and zod 4.6.7; main `0b71a100`) with #340, #341 and #344, through promotion PR #348; no migration, no prompt change, readiness ready.
- Before that, commit `47094535afe49267f6145ba7151a80f00e8f7cb8` (image `ghcr.io/uniwares-ltd/unitale@sha256:fd857313cb241ed59c3bfb27447752676907ce6467dcdbe458bd5e9c445c6846`), released 2026-12-23 (run 51388242659): PRs #326 (a fully reviewed book is told which unaccepted part to review next), #319 (the progress list shows the style and renamed characters correctly), #324 (new-book page: an idea stays with its writer, double clicks are ignored, the price is announced) and #262 (the library and book page show the right paused or working status) (main `d403e5be`) with #336, #337 and #338, through promotion PR #339; no migration, no prompt change, readiness ready.
- Before that, commit `afeb0ebd3d49578bbef8ace18dc3a138a614a71f` (image `ghcr.io/uniwares-ltd/unitale@sha256:c99446f9759f68aa56ea73bdf98e3666dada51ffe055876e038cf691080cc3fe`), released 2026-12-23 (run 51355119123): PR #331 (a change typed on an approval reaches the next specialist at once; main `ae7bf1a8`) with #330 and #321, through promotion PR #332; no migration, readiness ready. The #330 prompts were published after it, the same day: story-planner `eb9d2859`, manuscript `5e250866`, art-director `4473c8a2`, quality-reviewer `78445b7f`; the owner then re-registered the Manager (`5fb98439`) and re-provisioned.
- Before that, commit `bcc1eea1dfb3b85bf281825c8ae5f1e5693352da` (image `sha256:38f6983ea96c269e16e8693deceeb278e4446fcb798c0d3dc0928a366ff387ad`, run 51075030061): PRs #310 (the creator's answer reaches the step that asked), #261 (the first picture waits until saved story work is accepted, and unaccepted text can be corrected after a lock) and #305 (a trimmed Manager context cuts the excerpts of the next pictures last) (main `04f79dff`) with #317 and #318, through promotion PR #320; no migration, no prompt change.
- Before that, commit `87c427b05a0b92505b8fe3ae697452210d7f439e` (image `sha256:3c192fdbd347728db45d6fd1bb770282ef1fd4141fc77a2c1c3462c94707558a`, run 51026655708, #315: a Manager pause after the book used all its text calls shows the book-limit message and Finish with what's done).
- Before that, commit `315bd1d733a88be573b75b2c7c1aa1489dc5e6a3` (image `sha256:25a9d8b252050a6b320b4678ac9a785893a8898b9d613607a42ebfcd18cbf86c`, run 51023040740, #312: finish with what's done at the book-limit pause).
- Before that, commit `97eafa413f1761ca2aeda704116caefc1ebae494` (image `sha256:cefedec81ed3a52dac8e1f42f1252c8e704b21b658596cbfc76fdf7e70c7264a`, run 50983080033, #306: item registration lifted to the action; artifact targets map to their subject).
- Before that, commit `a3c25e4ac575761a5ae77c6bb32646cd1e80f16a` (image `sha256:00fc7024c3d3d6b5a027e4981732b26fe7835a3c21e78ceadeda3301bb1b7e55`, run 50876923407, #302: the app decides retries, text-question defaults, specialists close unclosed content; specialists published).
- Before that, commit `e2599428e5b89fd63f20d70f59a72b310a95efb9` (image `sha256:0335147ff20445211af0bbfcbc3b4a3597aa9aa9ce87b166a35eee689757ebef`, run 50871438806, #298: work already retried names its retry).
- Before that, commit `82249fedde7b8680ac6169544cb02e582aa9ba67` (image `sha256:bcdabcd954fbece65a13a278b3d181eae20ffba3cf5f980110ed441a6c790596`, run 50860012967, #295: a revision cites the baseline it revises).
- Before that, commit `109073caaa797bf3191964f6bfb0513fe1f3396d` (image `sha256:b78b5c62fbbd88bd90cd28991c8974e9e0f3c7a766f3db8841f773356abfa0cd`, run 50840682182, #292: `reviseNext` and the Manager's lock rule; Manager draft synced and re-provisioned).
- Before that, commit `15d5092eb9a65f0693a8c7ca50979299ea48b029` (image `sha256:8777e16af5372823819bae42878fd50fe842580a7664a146762860045caa9de9`, run 50831580138, #288: a revision of stale work gets its reason).
- Before that, commit `cdffe20dabb93895c62064a2a2a01c133d766fc3` (image `sha256:6901894f9b0c6a71dd813d8322137d22a17a5e9138482ef2f8a26417f8bb8606`, run 50824378613, #285).
- Before that, `d228ba19bba29c58ddc80b2ddce3dd92f2907054` (image `sha256:d8ae11d0e35f4ae3c66b3ae163670d21512261ef1e4f824852e12626d3ce1109`, run 50809197930, PR #282: a remade cast keeps the book's subject IDs; story-planner published as `361881e6`).
