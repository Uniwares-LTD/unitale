# Booklet suite administration implementation plan

## Contract and decisions

Governing PRD: [prd.md](prd.md) (draft). Issue: Uniwares-LTD/unitale#52.
Unitale base: `origin/main` c93b2da. Unibase base: `origin/main` 94a0a80.
Handbook baseline: `/Users/parham/Downloads/KARPISHE/handbook` at
a0f19d37dbb913ca6e5b55197340852b57016acc.

Branches: Unitale `feature/52-admin-suite-ux`; Unibase `bug/reregister-draft-default`,
`task/admin-nav-groups` (menu and orchestrator rows) and `task/admin-layout-pass`
(design only, stacked on `task/admin-nav-groups`).
Each checkpoint below becomes its own PR. Unibase PRs merge before the Unitale
template import that carries them.

## Execution prerequisites

- Local only: Auth emulator, local MongoDB fixture database, `DIFY_MODE` fake through
  `scripts/integration.mjs --owned-auth --browser --orchestrators`, plus
  `tests/integration/booklet-fixture-seed.ts` and a new `admin` seed mode for the
  suite states (current and stale policies, disabled and ineligible Managers,
  an unavailable package).
- Never run with the shared `.env.local`; the worktree has none.
- Commits, pushes and PRs each need explicit approval in the session.

## Checkpoints

### CP1: Two staging defects (R1, R2)

- Unitale `provisioning.ts`: extend the tool read at lines 203-208 to parse the sync
  field and refuse with `BOOKLET_PROVISIONING` and a message naming the role. Fake Dify fixture
  returns the field. Test in `tests/accounts/booklet-provisioning.test.ts`.
- Unibase `workflow-version-picker.tsx`: when the app offers the saved draft and the
  draft differs from the registered version, preselect the draft; otherwise the
  current version. Test in `tests/accounts/workflow-versions.test.ts` or a pure helper test.
- Gate: confirm the real Dify field name for tool sync on staging (read-only API call by
  an owner) before merge.

### CP2: Grouped menu and readable status (R3, R4) — Unibase

- Add an optional `group` to admin sections (`src/app/admin/sections.ts`) and to
  `ExtensionAdminSection`; render groups in `admin-nav.tsx`. Extensions without a group
  fall into "More".
- Orchestrator rows: environment and status badges first, IDs behind copy buttons,
  stage text readable. Confirm dialogs for Disable and Unregister.
- Then Unitale template import on a clean branch, and Booklets sets its group.
- Two Unibase PRs, each with a CHANGELOG entry: (a) grouped menu, `group` contract,
  overview cards and orchestrator rows with copy IDs, fold-out and confirm dialogs;
  (b) design-only admin layout fixes scoped by `data-admin`, stacked on (a).

### CP3: Typed provisioning, re-provision and carry-forward (R5, R6, R7, R13, R14, R15) — Unitale

- Replace the JSON textarea with typed fields that build the same request body; keep
  `bookletProvisionSchema` unchanged.
- Manager picker from registered booklet orchestrators with eligibility reasons
  (same checks as provisioning step 2).
- Collapse stale policy rows; retry editor only on current rows.
- R13: run the same booklet checks at registration and copy time. If the hook point is
  in Unibase registration, this needs a generic "extra registration check" slot first
  (open decision 3).
- Re-provision action on stale policy rows and carry-forward inside re-register.
- Docs: write the activation steps into `docs/staging-first-deployment.md`.
- Default package select listing published booklet packages with the failing reason
  from `validatePackageCapacity`.

### CP4: Prefilled packages and suite overview (R8, R9) — Unitale

- "Create package from this policy" opens the Commerce draft with booklet fields
  prefilled from capacity; client check runs `validatePackageCapacity` before Save.
- Suite view built from existing reads (`bookletPackageSummary`, orchestrator records,
  policy rows); no new collection.

### CP5: Guided import, update, supersede and retire (R10, R11, R12, R16, R17)

- Impact preview and used-by checks before Disable, Unregister and retire.
- Resumable import from `docs/features/booklet-generation/workflow-package`, with
  placeholder binding, Workflow Tool creation, publication, all tags and readback.
- Update from a changed repository package (R17) and Dify cleanup on confirmed retire (R16).
- Any environment-variable change uses the dedicated Dify endpoint (R11), with a test.
- Import and Dify cleanup against the fake fixture only. Gate: real Dify run needs
  owner approval and a staging window.

Each checkpoint: `npm run lint`, `npm run typecheck`, affected `test:accounts` tests,
two read-only reviews, before/after shots (1440 and 393 px, light and dark), and the
`ux-graph.md` edges walked.

## Verified progress and resume

- 2026-12-06: worktrees created, staging audited (look only), PRD and plan drafted.
- 2026-12-06: CP1 built locally. R1 in Unitale ffca6c5 (8 of 8 provisioning tests
  pass); R2 in Unibase `bug/reregister-draft-default` 7dc5575. Not pushed.
- 2026-12-07: CP2 built locally in Unibase `task/admin-nav-groups` (uncommitted),
  including the human-judge layout pass on all 11 admin pages and the restored Dify app
  ID. Previewed in Unitale on the throwaway `local/52-unibase-preview` branch.
  PRD updated with the issue comment's additions and the "Done when" trace.
- 2026-12-09: review fixes. Admin look scoped to admin pages; confirm dialog wording
  matches each action; slices reordered (R14, R15 into CP3); R16 and R17 added;
  decisions 6–8 added.
- 2026-12-09: second review fixes; CP2 split and committed in Unibase as
  `task/admin-nav-groups` 6533754, `task/admin-orchestrator-rows` 074fa11 and
  `task/admin-layout-pass` 180bd47; R2 follow-up 99e4d4a on
  `bug/reregister-draft-default`. Unitale branch merged with origin/main.
- 2026-12-09: third review. Regrouped into 3 Unibase PRs and 1 Unitale PR; dropped
  the scrollbar gutter and the Commerce empty-state change; phones keep the narrow
  table edge; re-register also offers a newer Dify publication (34ee5d0).
- 2026-12-09: CP1 and CP2 pushed as Unibase #91, #92, #93 and Unitale #103.
- 2026-12-09: CP3 part 1 on `feature/52-typed-provisioning` (stacked on
  `feature/52-admin-suite-ux`): typed provisioning form in `provision-form.ts` with the
  request body unchanged; Manager picker with reasons from the shared
  `managerIneligibility`, which provisioning now refuses with; earlier policy rows folded,
  retry editor only on current rows; Re-provision fills the form from a stale row; runbook
  steps updated. Not in this part: R13 registration-time checks and carry-forward inside
  re-register (both wait on decision 3), and the default package select.
- Resume: Sina's decisions, then the rest of CP3.
