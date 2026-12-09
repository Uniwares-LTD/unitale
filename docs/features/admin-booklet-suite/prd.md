# Booklet suite administration requirements

Status: **draft for review** (Uniwares-LTD/unitale#52). Not accepted. Implementation
beyond local prototypes waits for the reviewer's agreement on the open decisions below.
Updated 2026-12-07 with the issue's comment additions and local progress.

## Outcome and users

An administrator can set up, inspect, change and retire the booklet suite from
Administration: Dify Manager and specialist workflows, environment copies, workflow
policies and Commerce booklet packages. Today the steps are separate, values are
copied between screens by hand, and mismatches surface one or more steps later.
The staging activation in #21 took nine steps, two local scripts and raw page-payload
readbacks (see the issue's first comment).

Users: Unitale administrators on staging and, later, production. Administration is
English and left-to-right by repository rule.

## Scope and flows

In scope, delivered as separate reviewable slices:

1. **Two staging defects.** Provisioning refuses a Workflow Tool that Dify reports as
   not synced. Re-register no longer preselects the current version when the saved
   draft differs.
2. **Grouped menu and readable status** (Unibase template, then template update).
3. **Typed provisioning, re-provision and carry-forward** (Unitale booklet admin).
   Re-provision and carry-forward come early because they fix what broke on staging
   (comment steps 4–6).
4. **Prefilled packages and the booklet suite overview** with one health badge and
   plain reason per link.
5. **Guided import, update, supersede and retire with Dify cleanup**, built and tested
   against the fake Dify fixture. Steps that need the real Dify console stop at a named
   gate.

Out of scope (unchanged from the issue): accepted Run, accounting and ownership
contracts; Dify upstream changes; removing human approvals for `execution_ready`,
first paid calls or spending. Other admin tabs (Users, Reports, Operations, Settings,
Personas) keep their pages; they only move into the grouped menu and get the layout
fixes from the human-judge pass.

Flows are mapped in the branch's `ux-graph.md` (Graph A: today, Graph B: planned).

## How "Done when" is met

The issue is done when a fresh environment reaches a selectable default package using
only Administration, each mismatch is reported at its own step, and a package fix rolls
out without hand-editing records. The path and the slice that covers each step:

| Step on a fresh environment                                                               | Today                                 | Covered by                           |
| ----------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------ |
| Import the six specialists, Workflow Tools and Manager source from the repository package | Local scripts                         | Slice 5 (R12)                        |
| Create the environment copy with all tags                                                 | `app:<env>` only; other tags by hand  | Slice 5 (R12)                        |
| Register the Manager and catch booklet problems                                           | Caught only at provisioning           | Slice 3 (R5, R13)                    |
| Provision the policy                                                                      | Raw JSON, pasted IDs                  | Slice 3 (R5)                         |
| Create the booklet package                                                                | Retyped by hand                       | Slice 4 (R8)                         |
| Select the default package                                                                | "unavailable" without a reason        | Slice 3 (R7)                         |
| Roll out a package fix                                                                    | Scripts, re-register, provision again | Slice 3 (R14, R15) and slice 5 (R17) |

## Requirements and acceptance

| Ref | Requirement                                                                                                                                                 | Acceptance                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Provisioning fails closed when any specialist Workflow Tool is not synced.                                                                                  | **Built locally** (Unitale ffca6c5): refusal names the role; 8 of 8 provisioning tests pass.                                                                            |
| R2  | Re-register never silently keeps an older version: a changed saved draft is preselected, otherwise a newer Dify publication, otherwise the current version. | **Built locally** (Unibase `bug/reregister-draft-default` 7dc5575, 99e4d4a, 34ee5d0): the draft is compared with Dify's current publication; 4 of 4 version tests pass. |
| R3  | The admin menu is grouped, fits one row at 1440 px and wraps readably at 393 px, with keyboard and touch access to each group.                              | **Built locally** (Unibase `task/admin-nav-groups`): before/after shots at both widths. Keyboard and touch not yet walked.                                              |
| R4  | Orchestrator rows show readable status, environment, and copyable IDs (Dify app, orchestrator, registered and source publication).                          | **Built locally**: no raw JSON needed to read a row's state; each copy button copies the exact ID. Dify deep links wait on open decision 4.                             |
| R5  | Provisioning uses a Manager picker and typed fields; no raw JSON. Ineligible Managers are listed with their reason.                                         | Fixture Manager with a required input is shown disabled with "required public input `request`". Preview payload equals the old JSON shape.                              |
| R6  | Stale policy rows are collapsed under the current one and do not show editors.                                                                              | Booklets page with 1 current + 4 stale fixture rows shows one open editor.                                                                                              |
| R7  | The default package is chosen from published booklet packages, with the reason when one is unavailable.                                                     | Fixture package with a capacity mismatch shows the failing field instead of "unavailable".                                                                              |
| R8  | A new booklet package can be prefilled from a policy, and capacity and image budget are checked before publishing.                                          | Prefilled draft passes `validatePackageCapacity`; a lowered image budget is refused inline before Save.                                                                 |
| R9  | One suite view shows package → profile → policy → Manager → specialists and tools, each with a health badge and reason.                                     | Fixture with one stale link shows exactly that link red with its reason and a link to the fixing screen.                                                                |
| R10 | Disable, unregister and retire show what still refers to the object before confirming.                                                                      | Disabling a Manager with a current policy shows "package X becomes unavailable" and needs confirmation.                                                                 |
| R11 | Any in-app change to Dify environment variables uses `POST /apps/{id}/workflows/draft/environment-variables`, never draft sync.                             | No change needed today: no code sends environment variables (draft sync omits them). A test guards this when activation is built.                                       |
| R12 | Guided import from the repository package binds placeholders, creates Workflow Tools, publishes, tags and reads back, and can resume after a failed step.   | Fake Dify fixture: a failure at step 3 resumes at step 3 without duplicating steps 1–2.                                                                                 |
| R13 | Booklet checks (no required public inputs, raw-v1, child bindings, credential pin) run at registration and copy time, using the provisioning checks.        | A Manager with a required Start input is refused at registration, not at Preview.                                                                                       |
| R16 | Retiring a superseded copy, publication or policy offers Dify cleanup on confirmation, after the R10 dependency check.                                      | Fake Dify fixture: confirming retire removes the copy in Dify; cancelling changes nothing; a still-referenced copy cannot be cleaned up.                                |
| R17 | Updating from a changed repository package updates the specialists, tools and Manager source, then hands off to re-register and carry-forward.              | Fake Dify fixture: a changed package hash leads to one guided update with no hand-edited records, and the default package stays available.                              |
| R14 | Re-provision on a stale policy row reads the suite back, shows old and new publication IDs, and carries capacity, retry defaults and reviewer forward.      | Nothing is typed; the new row matches the old one except publication IDs.                                                                                               |
| R15 | Re-registering a Manager that has a policy offers the carry-forward in the same flow, so the default package never goes unavailable in between.             | The default package stays available throughout the fixture flow.                                                                                                        |

## Comment additions and where they land

The issue's comment proposes more than the body's scope. Proposed placement, for the
reviewer to accept or move:

| Proposal                                                       | Placement                                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Re-provision, carry-forward at re-registration                 | Slice 3 (R14, R15)                                                                   |
| Safe retirement with dependency checks                         | Slice 5 (R10, R16)                                                                   |
| Provisioning orchestrator picker, package profile picker       | Slice 3 (R5) and slice 4 (R8)                                                        |
| Reviewer policy and tool credential pickers                    | Slice 3, if the fields are on the provisioning form                                  |
| Suite view, "Used by" links, impact preview                    | Slice 4 (R9) and slice 5 (R10)                                                       |
| Visible IDs with copy buttons                                  | Slice 2 (R4); deep links: open decision 4                                            |
| Grouped navigation, readable status                            | Slice 2 (R3, R4)                                                                     |
| Clearer schema forms (nullable fields, inline validation)      | Slices 3 and 4, on the forms they touch                                              |
| One-step activation                                            | Follow-up: it bundles spend-adjacent approvals that the issue keeps human            |
| Suite bundle export and import with rebinding, drift detection | Follow-up issue: needs its own spec for the bundle format                            |
| "Copy diagnostics", per-object history                         | Follow-up: history UI exists only for settings revisions today                       |
| No-spend chain check, spend view per production                | Follow-up: operations work outside the admin forms                                   |
| Runbook for activation (comment step 9)                        | Docs-only, with slice 3: write today's steps into `docs/staging-first-deployment.md` |

## Decisions and sources

Decided with Parham on 2026-12-06 and 2026-12-07:

- Scope is the AI and booklet admin areas named in #52, plus small layout fixes on the
  other admin pages; larger redesigns (Settings, User detail) go to the reviewer.
- Shared admin code changes land in Unibase first and reach Unitale by template update.
  Code inspection confirmed: the orchestrator editor, version picker, commerce editor,
  status badge and page patterns are identical to Unibase; only the Booklets admin,
  `src/lib/server/booklets/*` and `src/project/booklets/*` are Unitale-only.
- Existing design tokens, shadcn primitives and type roles only. No new dependency,
  no colour or typography change to existing screens.
- Slice order: defects, menu and status, typed forms, suite overview, guided flows.
- Unibase PRs link "Related to Uniwares-LTD/unitale#52"; no new issue.
- Local evidence uses a throwaway database and the fake Dify fixture. Shared staging
  is only looked at.
- The Dify app ID stays visible on orchestrator rows with a copy button.

Sources: issue #52 and its comment; `docs/staging-first-deployment.md` Gate 2;
`src/lib/server/booklets/provisioning.ts`; `src/project/booklets/contracts.ts`
`validatePackageCapacity`; `src/lib/server/booklets/application.ts`
`bookletPackageSummary`; Unibase `src/lib/server/runs/registration.ts` (draft sync
omits environment variables); Unibase `src/components/runs/workflow-version-picker.tsx`.

## Dependencies and constraints

- Slice 2 and R2 change Unibase files and need a Unibase merge and a Unitale template
  import before they show in Unitale.
- R1 reads Dify's `synced` flag from `tool-provider/workflow/get`. The name matches the
  #21 console readback; confirm it with one read-only staging call before merge.
- Slice 5 needs real Dify for import, publication and cleanup; it stops at that gate.
- No schema migration is decided. Resumable import (R12, R17) needs stored step
  state, which is open decision 6.
- Every change to the shared admin look (empty states, table padding, scrollbar
  space, accordion shadow) applies to admin pages only for now, through a
  `data-admin` marker on the admin layout. Widening it is open decision 8.

## Open decisions and readiness

Open, for the reviewer (Sina). Decisions 3, 4, 6 and 7 are architecture calls.

1. **Menu groups.** Built locally: Overview · Commerce (one page) · People
   (Users, Reports) · AI (AI operations, Orchestrators, Personas, Booklets) · System
   (Operations, Application settings). The template's group list is closed, so a
   product's own group falls under "More". Alternative: the comment's grouping (AI,
   Commerce, Settings), or an open group list.
2. **Where the suite view lives.** Proposal: the top of the Booklets page, renamed
   "Booklet suite" as the comment names it. Alternative: a separate admin section.
3. **What goes to Unibase.** Proposal: build the pickers, impact preview and import in
   Unitale; only a generic "extra registration check" hook (needed for R13) goes to
   Unibase. Alternative: make pickers, impact preview and import steps generic in
   Unibase.
4. **Dify deep links.** An "Open in Dify" link needs the Dify console address in the
   browser, which the repository rules only allow for allowlisted settings. Proposal:
   copy buttons only for now. Alternative: a public admin-only `DIFY_CONSOLE_WEB_URL`.
5. **Comment additions.** Accept the placement table above, including deferring
   one-step activation, which bundles approvals the issue keeps human.
6. **Import step state.** Resumable import needs to remember finished steps. Options:
   a new collection, a field on the orchestrator record, or no storage (re-read Dify
   and skip what exists).
7. **Confirm dialogs in the template.** Disable and Unregister now ask first in
   Unibase, so every derived product gets them. Accept, or keep them Unitale-only.
8. **Shared admin look.** The layout fixes apply to admin pages only. Accept as is,
   or widen them to all pages in a separate design PR with user-page screenshots.

Readiness: slice 1 and slice 2 are built locally and wait for commit, push and PR
approval. Slice 3 can be prototyped locally. Slice 5 waits for decisions 3, 5 and 6.
Merging any slice waits for these decisions and normal push/PR approval.
