# Implementation plan

Accepted milestones for Unitale. Accepted milestones authorize
implementation without a new issue; add them here as they are agreed.

## Current state

Created from template 0.4.0; current exact template adoption is recorded in
`project.source.json` (0.5.0).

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

## Open work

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
  G21 is built locally (contract, guard, price, book page, prompt and corpus); the paid replay, the Dify sync and
  the staging journey remain.
- #257 (ParhamBeik): the style gallery.
- #258 (sinasava): G20 and G24.
- #271 (ParhamBeik since 2026-12-23; Sina reviews the final PR): review of the Manager and specialist workflows
  and prompts, with the staging cases recorded there. It includes building the
  [child-safety policy](decisions/0002-child-safety-policy.md).
- #309 (sinasava): what a change may touch after a stage locks.
  [Decided by the owner on 2026-12-23](https://github.com/Uniwares-LTD/unitale/issues/309#issuecomment-8000929248),
  a locked stage stays locked and finished work is kept (released to staging 2026-12-25, #346), and each confirmed
  change brings its own text and image allowance (built in #264, not released). The owner chose on 2026-12-25 that
  the allowance scales with the items redone, starting from 2 pictures and 8 text calls per item.

Not tracked by an issue (recorded in the [package review](features/booklet-generation/package-review.md)): the G5
decision (worker picture storage, waits for `retain` timings), K12 (pictures drawn in parallel, not built), a test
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

## Booklet plan refresh after Unibase 0.5.0 merge

On 2026-11-21 issue branch merge `dfa8d30` incorporated main `99cb6b5`.
The [remaining Booklet plan](features/booklet-generation/implementation-plan.md#refreshed-baseline-and-design-handoff-2026-11-21)
now maps the pinned Unitale design reference to the existing 10.1-10.7 tasks and
11/12 verification/approval gates. That planning refresh reused adopted UI helpers
without enabling a project theme. The separately authorized 2026-11-22 theme adoption
is recorded in the project extension guide. The local-popup adoption supplied a
passing production build, typecheck and lint. That planning refresh preceded the
booklet UI and conversation checkpoints.
