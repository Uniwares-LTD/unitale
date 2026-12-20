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

## Issue 64: booklet responsiveness and package (state of 2026-12-20)

Staging serves commit `673d84ce` (2026-12-20, PR #249, promotion #250, no migration), which carries checkpoints K1 to K8 (first release,
`6bdc551d`) and the second group: picture sizes (G18), removal of used upload parts (G17), K9 to K11
on the app side and the review fixes (PR #247, promotion #248), then the journey-5 fixes (G25). Migrations `booklets:0009-transfer-expiry`
and `booklets:0010-reset` were applied by hand the same day (the old staging booklets are discarded). Manager
package 0.6.0 is live (registered and provisioned by the owner); the paid replay of its prompt was run and journey 5
(the fifth of the owner's 8) finished on 2026-12-20. Picture sizes, K10, K11 and G25 are verified on it. The docs-only
merges after it (PR #252 and the journey-5 record) were promoted to staging the same day. State per item:
[package review](features/booklet-generation/package-review.md#state-as-of-2026-12-20). The
[responsiveness plan](features/booklet-generation/responsiveness-plan.md) is frozen; the
[package review](features/booklet-generation/package-review.md) records the current status. Procedure
and preconditions of the data operations are in [deployment](deployment.md#database-migrations-on-existing-staging).
The [journey-5 record](features/booklet-generation/journey-5.md) holds what the fifth real book showed.

Remaining for #64:

- QA issue #251 (release QA, assigned to ParhamBeik).
- G21, the priced-change slice: the owner agreed that the Manager proposes the change and the app prices it
  ([draft plan](features/booklet-generation/priced-change-plan.md), decisions accepted 2026-12-20). It is
  built after QA.
- G22 and G23, two small fixes.
- The G5 decision (worker picture storage): journey 5 did not separate the `retain` timing.
- K12 (pictures drawn in parallel), not built.
- Not yet verified on a real book: auto-continue at a step limit, the waiting-panel strip, Cancel on a short-credit
  quote, the cap of 16 references and the four-reference limit on the Manager's own references, G11, the character
  picker test, the first-exchange command count, a typed change with a finish choice (C7, G7, G9), and the recovery the app now does itself (C4).
- One more long real journey (3 of the 8 remain).
- The P8 acceptance report and the owner's acceptance.
- Production set-up (storage keys, recovery), not started.
- A follow-up issue for the style gallery, after QA.

## Booklet plan refresh after Unibase 0.5.0 merge

On 2026-11-21 issue branch merge `dfa8d30` incorporated main `99cb6b5`.
The [remaining Booklet plan](features/booklet-generation/implementation-plan.md#refreshed-baseline-and-design-handoff-2026-11-21)
now maps the pinned Unitale design reference to the existing 10.1-10.7 tasks and
11/12 verification/approval gates. That planning refresh reused adopted UI helpers
without enabling a project theme. The separately authorized 2026-11-22 theme adoption
is recorded in the project extension guide. The local-popup adoption supplied a
passing production build, typecheck and lint. That planning refresh preceded the
booklet UI and conversation checkpoints.
