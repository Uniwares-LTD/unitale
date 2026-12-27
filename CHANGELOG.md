# Template changelog

Base is versioned as a template with [semantic versioning](https://semver.org/).
`template.json` holds the current version. Derived projects keep their own product
version in `package.json`; their `template.json` records the template release they
last merged.

- Major: derived projects must act during the update (data, configuration or
  extension changes). The upgrade notes say what to do.
- Minor: new reusable behavior that derived projects receive without action.
- Patch: fixes only.

Until 1.0.0 the extension contract may still change in minor releases; the upgrade
notes say when it does. Release tags are named `template-v<version>`.

Every version section has **Changes** and **Upgrade notes**. Write "None." when a
release needs no action. Keep unreleased work under `## Unreleased` until release.

## Unreleased

### Changes

- **Answered questions leave the unread count**: when a Run question is answered, its
  "needs your attention" notification is marked read, and one that was not delivered
  yet no longer arrives. Other open questions stay unread.
- **Runtime packages**: Next.js 16.4.6, MongoDB driver 7.9.1, Firebase 13.5.1 and zod
  4.6.7. The driver no longer applies its per-operation `timeoutMS`, so database time
  limits go through the new `src/lib/server/db-time.ts`: `readLimit` for reads and
  `writeWithin` for writes, with the previous limits. Creating a diagnostic grant keeps
  one limit for the whole transaction, and reports an unknown outcome if it runs out.
  Next.js no longer sends `Content-Length` on route-handler responses, so a browser
  cannot show a download percentage.
- **Node.js 24.24.0**: the app image, workers, CI and local pins move from 24.16.0 and pick
  up the security releases in between. `engines` still accepts 24.x.
- **Development packages**: `mongodb-memory-server` 12.1.0, the `shadcn` CLI 4.24.1 and
  refreshed transitive tools. `package.json` now sets the test database to MongoDB 8.2.6,
  because version 12 changes its default.
- **Test databases**: failed and interrupted test runs no longer fill Temp with
  `mongo-mem-*` folders. `scripts/mongo-guard.mjs` deletes them when a run ends, ends a test
  file that leaves its database running, and at the next start removes the folders of killed
  runs. Add `--require ./scripts/mongo-guard.mjs` to a derived project's own commands that
  run account tests.
- **Notes sample test**: the ownership test no longer fails now and then on a busy
  computer. Each forbidden attempt starts inside its own assertion.
- **Object store outside local work** ([ADR 0001](docs/decisions/0001-binary-data-in-object-storage.md)):
  the app, the payment worker and the AI worker refuse the MongoDB byte store (set or
  unset) unless `APP_ENV` is local or unset, naming `ASSET_STORE=s3` and never a value.
  The tracked staging and production profiles select `ASSET_STORE=s3`; staging names
  Unibase's own bucket, and production leaves `ASSET_S3_ENDPOINT`, `ASSET_S3_REGION` and
  `ASSET_S3_BUCKET` empty. The release checks name
  any missing setting, and require the host's `ASSET_S3_ACCESS_KEY_ID` and
  `ASSET_S3_SECRET_ACCESS_KEY` before the profile merge. `prepare-host.py`,
  `staging-setup.py` (new hosts: two protected credential files) and `provision.py` accept
  and require `s3`; the project initializer writes `s3` for shared profiles. Legacy MongoDB
  bytes stay readable. The checks apply only to projects whose modules use the store
  (`files`, or `runs` with `credits`). `config.py` takes an explicit `--host-only` flag, and
  tracked profile JSON with a repeated key is rejected naming the key. Redis runs with
  `--maxmemory 64mb --maxmemory-policy noeviction` and a 96 MB container limit
  (rate-limit counters only). Also documents Redis sizing, the by-hand route for
  before-release migrations where an environment has no recovery set-up and guidance on
  workflow prompts for projects that author LLM workflows.

- **Agent guidance**: the repository adapter covers account tests on small computers and
  without a `python` command, reading every page of a list, and keeping warnings, help
  text and unsaved input when a screen is redesigned. It also explains how to read a
  `validate:changed` result, how to run it on a small computer and how to prove a change
  to the template.
- **Agent command gates**: agent clients no longer prompt for `git push`,
  `git branch -D`, `gh pr merge`, `gh pr create`, `gh pr review`, `gh pr close`, `gh pr reopen` or
  `gh project item-archive`, following the shared Handbook gate list.
- **Administration overview**: problems come first in a left column, each with its
  own button to the page that fixes it, and a calm empty state when nothing is
  wrong. Health (workers, AI jobs, payments, errors) and account numbers are large
  linked tiles on the right; problem tiles get a coloured edge. Explanations moved
  into information buttons so both columns start level, and phone tiles reserve two
  label lines so numbers line up.
- **Application settings editors**: credit packs, external MCP mappings and built-in
  tool credentials are edited as rows with add and remove instead of raw JSON, and
  save in the same shape. Size limits are typed in KB or MB and stored in bytes; time
  limits show their unit beside the box. Every field has an information button (hover, focus or tap) with a
  one-sentence explanation (a new `Tooltip` primitive from the shadcn CLI; no new
  dependency). Number boxes refuse values outside the allowed range before saving,
  refused text boxes say what is allowed, and an emptied number is refused instead
  of saved as 0.
- **Orchestrators help**: IDs, the environment and MCP badges and the copy action on
  the Orchestrators page have information buttons, and the create menu shows each
  template's ID. The create menu, the environment note, the Copy, Register,
  Re-register, Enable, Disable and Unregister buttons and the workflow version box
  also have one. The Personas page (persona fields and model settings) and the AI
  operations page (summary, provider execution, explanation, Accept and Release) have
  them too.
- **Orchestrator copy errors**: a failed Dify export now says the app version could not
  be exported and what to check, with the Dify status code, instead of "Dify rejected
  the request". The local Dify test fixture answers the export request, and the
  orchestrators integration test copies an app version.
- **Persona save**: after saving, the Personas table shows the record the server
  stored (trimmed text and the real revision) instead of a local guess.
- **Commerce administration**: catalog and provider forms use readable labels with
  units and a one-sentence help per field; amounts show their major-unit value and
  Unix times their UTC date beside the stored number. Refunding credits asks for
  confirmation, and each listed record shows its key values; its full record opens
  from a Details button as labelled values with the exact JSON (and a Copy button)
  behind "Show exact JSON". Catalog drafts and provider changes open in a side panel
  (full width on phones) with one folding section per group of the form, flat rows
  for lists such as revision allowances, and a confirmation before unsaved draft
  edits are discarded. Publication previews show readable values and tables instead
  of raw JSON, with Publish and Cancel. Switching tabs closes open panels, clears
  the status message, keeps each tab's account filter separate and records the tab
  in the address so a reload stays on it.
  Generated labels are sentence case with acronyms kept ("Execution profile ID"),
  a catalog's product type is labelled "Product type" rather than Google Play's, and
  each revision allowance row fits on one line with its kind select beside the value.
- **Reports pages**: results show numbered pages (First, Newer, "Page 2 of 50",
  Older, Last, plus arrow buttons beside the results title), and compact tiles beside
  the page header (under it on narrow screens) show the records, errors and warnings for the applied filters
  (audit shows records only); the error and warning tiles open that severity. The report filters accept an optional `page`;
  cursors keep working for older links and API callers, and both together are
  refused. Event and severity apply as soon as they change, active filters show as
  chips that each remove one filter, and every filter box shows the filters the
  results were read with.
- **Administration menu** is a side menu: on `/admin` the application side menu shows
  the administrator pages in their groups (Overview, Commerce, People, AI, System and
  More) with a link back to the application. Administrators also get an
  "Administration" link at the foot of the application side menu.
- **Administration overview** opens with a status headline, a "needs attention" list
  (biggest first) and health tiles for workers, AI jobs, payments and errors, from data
  the application already records. The page links become one list.
  `ExtensionAdminSection` takes an optional `group` (`Commerce`, `People`, `AI`,
  `System`); a section without a known group appears under "More". Derived projects
  may set `group` on their admin sections; nothing else changes.
- **Administration pages are split into tabs with shorter help text**: Operations
  (Workers, Payments, Cleanup, Deployment), Application settings (one tab per settings
  group, short fields side by side, plus Status and history), AI operations (Needs
  review, Usage) and Personas (a table of personas, plus Model settings). Fields and
  actions are unchanged.
- **Administration pages link to each other**: the Overview opens the Payments tab and
  the error list directly, a user's page links to their charges and admin history, and
  Commerce rows link to the account. Diagnostic access is its own settings tab. The
  Overview no longer repeats the side menu.
- **Commerce entries** are a table (Entry, Summary, Details, Actions) instead of cards.
  Reports uses the same tab style as the other pages, and Users shows the account
  status as a badge. Actions are unchanged.
- **Orchestrators** are a table (Workflow, Status, IDs, Actions) instead of one card
  per workflow; every badge, ID and action is unchanged.
- **Orchestrator rows** show status and environment first, the Dify app,
  orchestrator and version IDs with copy buttons, and other Dify apps folded under
  one heading. Disable and Unregister now ask for confirmation and say what stops
  working. JSON list fields in application settings explain what to enter. No data
  change.

- **Admin layout fixes**, on admin pages only (a `data-admin` marker on the admin
  layout): empty messages inside a panel are a line of text, not another box; glass
  tables get card-width edge padding on wide screens; cards inside folds keep their
  edge without a clipped shadow; persona cards line up their buttons and the Reset
  button keeps its own width. Other pages are unchanged. No data change.
- **Re-register** now preselects "Saved draft" when the saved Dify draft differs from
  the current publication, and says which parts differ (graph, features, environment
  variables or conversation variables). Before, it preselected the current version, so
  a changed draft could be skipped and the old publication registered again
  (Uniwares-LTD/unitale#52). Only part names reach the browser, never values. The
  version list makes one extra read of the current publication when its page holds
  the draft. If that read fails, the list still loads with the old default and says
  the draft was not compared. When there is no changed draft but Dify holds a
  newer publication than the registered one, that publication is preselected and
  the dialog says so. The comparison reads the raw draft before environment binding, so a draft that was never
  bound can show "graph" as changed when registration would publish nothing; the cost
  is only the preselected choice. Dify masks secret environment variable values, so a
  changed secret may not show as changed. No configuration or data change.

- A Dify workflow that refuses a start before any run exists (for example an invalid
  published graph) now fails the job as a refusal (`invalid-request` for a 400), like the
  same HTTP reply. Before, Dify's `null` run ID broke the stream reader, so the job showed
  `invalid-response` and waited for review. Dify's message stays private.

- Page renders that the browser cancels ("The destination stream closed early.") are
  now logged as `request-cancelled` with status 499 and `warn` severity, not as
  `server-error` with status 500. They stay visible in runtime logs but no longer
  add to the 24-hour error count. All other errors, including failed stream writes,
  stay 500.

- Optional **Built-in tool credentials** setting (Application settings → Runs) pins a
  built-in tool provider to one named Dify credential. Copying writes the credential
  ID into matching tool nodes, and registration refuses nodes bound to another
  credential. Empty by default, so nothing changes until a project configures it.
  Deployment messages in `vps.sh` now name the project instead of Unibase.

- Confirmation and info toasts close on their own again. Production CSS minifies
  `--toast-confirmation-duration: 6000ms` to `6s`, and the timer only read `ms`, so
  those toasts stayed until dismissed. The timer now accepts `ms` and `s`.
- Google sign-in with real Firebase now uses the popup on the project's default
  `<projectId>.firebaseapp.com` auth domain in every environment, so deployed hosts no
  longer need a Google OAuth JavaScript origin or redirect URI. Only the Auth Emulator
  keeps the redirect flow. The `/__/auth/` proxy remains for one release as a fallback.

- Adopt Handbook d9460ee: Claude startup routing injects only the Session contract,
  Workflow adherence and Session and token economy sections, the shared reviewer is a
  generated read-only Claude subagent, and `.claude/settings.json` sets the shared
  `sonnet` subagent model and `autoCompactWindow` of 400000.

- Adopt Handbook dc22bea: the AGENTS.md session-contract block keeps blank lines
  inside its markers, so Prettier leaves it unchanged.

- Adopt Handbook 127dfa4: AGENTS.md now carries the Handbook session contract (start
  reads, skill routing, reply headings, authority), Claude startup routing injects the
  full communication guide by default, and `handbook:check` lists every start read.

- Show Sign in and Create an account as tabs on the account form, with full-width
  actions and a Continue with Google button that uses Google's standard "G" logo
  and its required light and dark button colours.
  The password field has a Show password button (eye icon, on the end side in
  both directions) that keeps the typed text and reports its state with aria-pressed.

- Test that a missing activation gate leaves the current release running. Release
  shell tests now require Bash 4 or later, matching the shell script they exercise.

- Run advisory quality checks locally for the PR diff and attach their report.
  Manual full validation remains available. Deployment-relevant PRs retain the
  disposable Linux check on repositories where the workflow is enabled.

- Add CI cancellation and tiered job timeouts to bound obsolete or stalled runs.
- Deployment tests now exercise the candidate migration report and host activation gate in the disposable Linux fixture.

- Publish the immutable candidate in a separate job so a targeted release retry
  after verified migrations can reuse the original image. Rerun only the
  `release` job when continuing a blocked release.

- Register the 12 typography roles with `cn` (`src/lib/utils.ts`), and make the
  installed primitives import it instead of the bare `cn` package. A role such as
  `text-card-title` passed to `CardTitle` or `Button` now replaces their own size
  instead of silently losing to it. Projects that pass roles to primitives will see
  the intended sizes. Import `cn` from `@/lib/utils`.

- Add an optional focused page frame. An extension lists `focusedRoutes` inside
  its own module routes. Those pages render without the sidebar, browsing header
  or account menu, keeping only Back, the new `ThemeToggle`, the skip link and
  the main landmark. Registration rejects focused routes outside the module's
  pages or under `/api`.

- Add credential-free migration manifests, read-only full-ledger status,
  release classifications and read-only verifiers. Package the migration runner
  with preserved source checksums and runner/manifest integrity checks. Share the
  renewable lease across protected backup preparation and migration execution.
  Add approved host execution, root-only recovery acknowledgment, release gates,
  diagnostic/admin status and optional shared deployment skills.

- Document proposed reusable backup and migration workflows, agent approval before
  deployment, a post-deployment automatic/manual choice, release ordering and shared
  workflow/diagnostic/admin outcomes. Specify deployment skills and their future Handbook
  adoption, plus a promotion PR starter with labeled before/after actions and separate
  test flows, adapted from the supplied reference. Finalize the proposed interfaces,
  checksum packaging, lock ordering and implementation checkpoints.
  Reuse existing diagnostics and skill selection, record terminal outcomes without
  live synchronization, and keep general interrupted-operation recovery manual.
  Specify checked root-only recovery acknowledgment and host verification gates,
  including zero-pending batches and missing report copies.
  These planning decisions are now implemented locally; publication, installation
  and live migration acceptance remain separate gates.
- Local real-Firebase Google sign-in uses the hosted popup helper and existing session exchange (extended to hosted environments by the popup entry above). Only the exact Firebase helper origin is added to the frame policy.
- **Radio buttons** show their dot in the centre of the circle in right-to-left
  languages too. It sat about 8 px off centre in Arabic.
- **Data access guidance**: the architecture and MCP guides now cover request cost.
  Count database round trips per request, read a wallet once per request, pass
  along records the caller already holds, cache immutable configuration, and
  keep MCP handler work within the tool timeout. A per-call database meter is
  recommended. Documentation only.

### Upgrade notes

Runtime packages: in project code that calls the MongoDB driver, replace the `timeoutMS`
option, which now has no effect. Use `readLimit(ms)` for reads and `writeWithin(ms, …)` for
writes from `src/lib/server/db-time.ts`, and `timeLimitReached` instead of matching the
driver's timeout error names. Give a transaction one limit around `withTransaction`, as
`grant-store.ts` does. Firebase 13 changes only its AI Logic API, which the template does
not use; check project code that does. No data or configuration change.

Object store (action needed before the next release of each shared environment): create a
private bucket and a credential scoped to it; set `ASSET_S3_ENDPOINT`, `ASSET_S3_REGION` and
`ASSET_S3_BUCKET` in `deploy/environments/staging.json` (and `production.json`) by a reviewed
change; put `ASSET_S3_ACCESS_KEY_ID` and `ASSET_S3_SECRET_ACCESS_KEY` in the host's private
`runtime.env` (new hosts: the two protected files named in the deployment guide). Until then a
release stops at the profile or host check naming the missing setting and the running release
is untouched. A project without the `files` module and without `runs` plus `credits` needs no
bucket; its profiles and host need no change. Existing MongoDB bytes stay readable; check
whether an environment holds any and record the result; nothing is migrated. A project that is
already on `s3` keeps its own `ASSET_S3_*` values: after the merge, check that its
`deploy/environments/*.json` still hold them (a conflicting merge must not leave a repeated key;
the tooling now rejects one, naming it) and run the release preflight on the merged profile.
Keep local on `mongo`. Deployment scripts that call `config.py` themselves must pass `--host-only`
for the pre-merge check (two arguments now mean the full check). Review `deploy/compose.yml` (Redis memory) against
your own use of Redis and raise `--maxmemory` and the container limit together if you store
more than counters. Derived-project code that calls `parseAssetConfig` with a non-local
`APP_ENV` and no `s3` now throws.

Publish reviewed Handbook and regenerate consumer references, then publish compatible
Infrastructure/application artifacts and update immutable executor/source pins. Install
the approved controller and app-control data-operations-v1 capability before enabling
new release clients. Validate approval claims and target restore recovery separately.

Popup sign-in: deployed environments need only the app hostname in Firebase
authorized domains. Existing per-host OAuth origin/redirect entries can stay; remove
them after the fallback proxy is retired. The deployed CSP `frame-src` gains the exact
`https://<projectId>.firebaseapp.com` origin.

Built-in tool credentials: no action. To pin a provider, create the named credential
on that provider in Dify, add the mapping, then copy or re-register the affected apps.
Apps registered before the mapping keep working until re-registered.

Handbook sync: after merging, derived projects run `npm run handbook:sync` from a
reviewed Handbook snapshot at or after 127dfa4. Set `agentsSessionContract` or
`claudeSessionStartRouting` to `false` in `handbook.json` to opt out.

## 0.5.0 — 2026-11-21

### Changes

- Allow derived projects to opt into a project-owned theme and self-hosted fonts.
  Add the `build-ui` skill and the derived-project design guide.

- Adopt the generated design foundation for Classic, Glass and Soft Blue.
  Use the shared typography role for empty-state headings and the foundation
  font and timing tokens for toasts.

- Apply the shared fields, submit feedback, leave guards and media fallback in
  the account, files, commerce, admin and Run screens. Add localized toast
  confirmations with a production CSP allowlist for the pinned Sonner stylesheet.

- Add shared design-system helpers (design-system adoption U2, #53): the shadcn
  `Field` composition, an opt-in `size="lg"` on `Input`, `Textarea` and
  `SelectTrigger`, `SubmitButton`, a leave guard for unsaved changes,
  `MediaFallback`/`ResultImage`, `StatusBadge` and an optional `Notice` action,
  with English and Arabic strings and showcase examples. Dialogs and alert
  dialogs centre correctly in RTL, the sheet close button sits at the inline end,
  directional arrows mirror in RTL, and coarse-pointer rules size icon buttons,
  options and checkbox or radio labels. Feature screens adopt these later.

- Add touch target size tokens (`--control-touch-sm` 2.75rem,
  `--control-touch-md` 3.25rem, `--control-touch-lg` 3.75rem) in
  `src/styles/tokens.css` for the coarse-pointer rules. Nothing consumes them
  yet, so nothing renders differently (design-system adoption U1, #53).

- Exclude Loop/Iteration child-cost aggregates from additive native node billing,
  while retaining step records and reported node durations in existing usage.

- Retain the actual Dify publication from opt-in workflow-start events before node
  observers run, without replaying historical running state on reconnect.

- Defer domain lookup until Run event handling so project extensions may import
  AI job services during registration without a module initialization cycle.

- Map Dify handled node exceptions to failed activity stages, preserving private
  error bodies in opt-in observations instead of labelling the stage successful.

- Add an optional bounded reconciliation callback to the existing AI worker for
  accepted unresolved work after its parent terminates; no new scheduler or dispatch.

- Add project-owned Run start composition and a detail control slot using the existing
  Run DTO/poller. Prepaid Runs omit generic restart controls and use product admission.

- Add opt-in application wait nodes and paused-Run resume hooks on versioned domains,
  reusing worker scheduling and the existing uncertain-decision journal. Internal
  waits suppress creator prompts/notifications and persona responses; application
  provenance cannot approve human or quality decisions.

- Add optional private, bounded domain node observations under the existing AI
  worker fence, including Dify retry/exception output readback. Existing domains
  without the hook retain metadata-only behavior; public Run events stay unchanged.

- Add optional ordered native MCP image results for project tools, preserving JSON/
  text behavior, permission checks and encoded-response limits.

- Add an opt-in official Google Maven hostname fallback for Android builds,
  preserving dependency versions and normal repository defaults.

- Add English/LTR commerce administration for versioned purchase, consumption and
  promotion catalogs, provider previews/publication/readback and audited refunds.
- Add localized catalog purchases and subscription management, Play context guards,
  explicit native store quotes/account binding and deferred replacement. Legacy
  Stripe pack seeds are optional when using administrator-published catalogs.

- Fix provider-catalog checkout return routes, resumable Stripe checkout recovery,
  Play cancellation during a pending deferred change, and idempotent coupon
  capacity release after verified unpaid termination.

- Add opt-in provider catalog checkout, recurring Stripe/Play verification,
  subscription exclusion, expiring renewal grants, refund/bonus reconciliation,
  authenticated notifications and journalled provider publication/readback.

- Add upfront consumption orders, revision entitlements, prepaid Run binding and
  audited refunds; add versioned promotions, fenced redemption reservations and
  idempotent verified-payment bonuses. Existing billing remains opt-in and unchanged.

- Add offline Stripe/Play/TWA compatibility checks, durable administrator MCP limits,
  namespaced private MCP extensions, versioned catalog services/product validators,
  and per-call measurements with private redacted evidence and protected cleanup.
- Add opt-in v1 commerce and execution-measurement contracts for immutable catalog terms, consumption orders, entitlements, subscriptions, promotions and provider evidence. Existing runtime behavior and records remain unchanged.

### Upgrade notes

- The former Classic and Soft Blue preset files are removed. The two
  `src/styles/design-system/` files are generated in the design package and
  vendor updates replace them as a pair.
- Set `theme: true` to enable `src/project/theme.css`. Scope overrides to
  `data-project` and use the variable-backed type roles. Keep self-hosted fonts
  in `public/fonts/`. See the [design extension guide](docs/design-system-extension.md).
- Merge the local `build-ui` skill, agent guidance and skill integrity updates
  with any project guidance. Keep the exact Sonner stylesheet hashes if using
  the shared toast, and serve project fonts from the app origin.
- Set the product's own theme color in the manifest and offline source and
  regenerate the offline and icon assets. See [first steps](docs/template.md#first-steps-in-a-new-project).
  If an upgrade from 0.4.0 stops on `public/offline.html`, first resolve any
  edits to its source in `scripts/i18n-assets.mjs`. Run
  `node scripts/i18n-assets.mjs` to regenerate the HTML for the project's slug
  and locale, then `git add -- public/offline.html`. Finish the merge with
  `git commit` after resolving any other conflicts.

- Newly observed container usage has unknown node-level cost/tokens; parent totals
  remain authoritative. Existing accepted usage records are not rewritten.

- Existing opt-in node observers can receive publication identity before the first
  node result through the existing running-execution event. No data migration or
  configuration change is required; legacy missing identities still need readback.

- Server extensions needing late-result readback may opt into `reconcile(db, now)`.
  The callback must fence its own accepted work and cannot dispatch paid actions.
  Existing worker mode controls remain in force; no migration is required.

- `src/project/run-start.tsx` and `src/project/run-detail.tsx` contain optional
  client-safe Run UI composition points. Defaults preserve existing rendering;
  projects can add controls without editing shared Run pages. See [adding a feature](docs/template.md#add-a-feature).

- Domains may opt into fixed native `applicationWaitNodes` with `resumePaused`;
  see [domain extensions](docs/services.md#domain-extensions-and-migration). Existing
  workflows are unchanged. Retain accepted adapter versions when changing wait IDs.
  No migration, provider change or new scheduler is required.

- Domains needing private execution evidence may opt into `observeNode`; see
  [domain extensions](docs/services.md#domain-extensions-and-migration). Callbacks
  must be idempotent transactional retention only. No migration is required.

- Existing MCP tools need no changes. Image-producing tools can opt into `images`
  as documented in [MCP guidance](docs/mcp.md#native-image-results). Administrators
  must size existing MCP result/response limits for base64 overhead before using
  large originals; defaults are unchanged. No migration or live activation is needed.

- Android consumers must regenerate and rebuild the wrapper to receive the custom
  billing activity and Digital Goods service. Minimum Android API is now 24;
  Billing Client 8.3.0 and Android Browser Helper billing 1.2.0 must resolve.
  Installed-device/store acceptance remains required before enabling purchases.

- Apply `core:0003-provider-billing`. Optional Play credentials and host-owned push
  audience/email settings are documented in
  [provider billing](docs/features/booklet-foundation/provider-billing.md).
  No live provider or catalog is enabled by the migration.

Apply `core:0002-consumption-promotions` through `npm run db:migrate`. Promotion
definitions extend the catalog union; consumers must narrow its kind before reading
purchase/product credits. See [orders and promotions](docs/features/booklet-foundation/orders-promotions.md).

Run `npm run db:migrate` to install additive commerce/execution indexes. Existing
settings retain prior MCP defaults; raw evidence retention defaults to 90 days.
Private extension tools declare `runContext: true` and its input; their handlers
bind project targets to the supplied owned Run. New project permissions use
`extension:<module>:read|write`. See [foundation services](docs/features/booklet-foundation/services.md).
No existing financial/Run records are migrated and no provider activation is performed.

## 0.4.0 — 2026-11-03

### Changes

- Resumable private file uploads (`/api/files/uploads`) in 8 MiB parts on GridFS
  or private S3, with quota reserved up front, idempotent resumption, streamed
  verified downloads and reclamation of idle uploads. The Files page uses them for
  non-image files over 8 MiB and shows progress.
- New `runs.fileBytes` setting (default 20 MiB, at most 1 GiB). The maxima of
  `filesPerAccount` and `uploadBytesPerAccount` rise to 100,000 and 1 TiB; usage
  is counted with an aggregation instead of a 101-row read.
- New `part` rate-limit policy (default 240 per minute) for upload parts.
- Optional `limits` in `project.config.json`: `artifactTextChars` (default 8,000,
  at most 100,000) and `runImages` (default 10, at most 50).

### Upgrade notes

- None required: defaults keep 0.3.0 behavior. To accept large files, raise
  `fileBytes` and the account quota in administration settings. Set `part` in
  `RATE_LIMITS_JSON` only to change its default.
- Projects that raise `limits` also update their orchestrator templates' own
  bounds and the destination Dify limits.

## 0.3.0 — 2026-11-03

### Changes

- Local MongoDB data moves to `.cache/mongodb/<slug>`; the earlier
  `.cache/mongodb-data` is left untouched.
- `MCP_CONNECTION_NONBLOCKING` is a declared tooling variable, so agent hosts
  that set it no longer fail application environment validation.
- Run result images get WebP `thumb` and `preview` variants; the asset route
  serves `?size=`, verifies the session once, and caches privately for five
  minutes with digest ETags.
- `endpoint()` passes its verified session to request actions.
- Template readiness polish: installation history removed; derived projects get
  an empty implementation plan and no template planning documents; generic
  agent guidance with template rules and routing; `docs/template.md`.
- Initializer: `--image-owner`, and the `ssh.transport`, `shared.routeMode` and
  `google.oauthClientId` profile fields. `template:update` keeps the project's
  version of project-owned installation files on conflict.
- Neutral product copy; Runs administration follows the runs module;
  `src/project/home.tsx` replaces the home page; unused catalog keys, dead
  deployment scripts and the tracked generated Android project removed.

### Upgrade notes

- Optional: after the operational backup, `npm run db:migrate` applies
  `runs:0002-asset-variants` to pre-generate variants. Without it, variants are
  created on first request.

## 0.2.0 — 2026-11-02

### Changes

- Template versioning: `template.json`, this changelog and the recorded
  `templateVersion` in derived projects' `project.source.json`.
- Project extension registry: `src/project/extensions.ts` and
  `src/project/server.ts` contribute modules, links, administration sections,
  MCP tools, domain adapters and indexes without editing core files.
- Forward-only database migrations: `npm run db:migrate`, server extension
  `migrations`, and migrations during new-environment provisioning. Replaces
  `scripts/migrate-domain-references.ts` with `runs:0001-domain-references`.
- Removable samples: `samples.json`, `npm run samples`, `check:samples` and
  `samples:remove`. The notes sample is the reference project extension.
- Extension links name a Lucide icon (`icon`) instead of a component (`Icon`).
- History-preserving initializer: derived projects share template history with
  one initialization commit and an `upstream` remote; revisions whose history
  touched private paths are refused. `npm run template:update -- <version>`
  merges a release and prints its upgrade notes.

### Upgrade notes

- After the operational backup, run `npm run db:migrate` (or
  `prepare-host.py --apply --migrate`) once. It records
  `runs:0001-domain-references`, which is idempotent for databases that already
  ran the retired domain-reference script.

## 0.1.0 — 2026-11-02

### Changes

- First versioned baseline of the reusable services: accounts and administration,
  credits and payments, private files, notifications, rate limits, diagnostics,
  MCP and the sample Runs stack.

### Upgrade notes

None. Projects created before versioning should compare against this release.
