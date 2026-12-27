# How to deploy Unitale staging for the first time

## Purpose

Prepares, provisions and releases Unitale on srv1 staging, then hands over to
[checkpoint 12 acceptance](features/booklet-generation/implementation-plan.md#12---final-approvals-and-staging-acceptance)
([#21](https://github.com/Uniwares-LTD/unitale/issues/21)). The steps reuse the existing
helper, workflows and Infrastructure installer. They add no new mechanism.
Procedures stay with their canonical owners and this guide only orders them:
[deployment guide](deployment.md#guided-setup-helper),
[Infrastructure operations](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/operations.md),
[credential inventory](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/provider-access.md)
and [Dify procedure](features/booklet-generation/workflow-package/integration-handoff.md#difyprovider-compatibility-procedure).

Operator preferences ([#21](https://github.com/Uniwares-LTD/unitale/issues/21#issuecomment-7194304056)):

- Prefer existing workflows and tunnels, then existing SSH, then copyable checksum-pinned scripts.
- Put manual work at the start and the end.

Three constraints force short middle sittings:

1. Release checks the route and runs host preflight **before** building
   ([release.sh](../scripts/deploy/release.sh)).
2. Package visibility can only be changed in the UI, after the first publish.
3. AI settings are installed through a separate reviewed root update after the base
   release ([deployment guide](deployment.md#guided-setup-helper) and
   [AI configuration update](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/operations.md#optional-ai-configuration-update)).

All root steps use the **existing trusted root session** (owner, 2026-11-27). Broad `sudo` from
`uniwares-ops-admin` is not available, because its password is disabled by design.

| Sitting     | When          | Duration | Content                                                                                                                  |
| ----------- | ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Gate 0**  | Start         | ~30 min  | Authorizations, Dify management access, budget                                                                           |
| **Gate 1**  | Middle        | ~25 min  | Root batch 1 (registration and base preparation), then the GHCR visibility switch about 10 minutes later                 |
| **Gate 2**  | End           | ~75 min  | Root batch 2 (AI update, ~10 min), then real-account acceptance once the agent has released and published the Dify suite |
| **Phase C** | Before Gate 2 | Done     | Unitale OpenAI credential on the image tool, chosen 2026-11-28; no extra root sitting                                    |

## Prerequisites

Baseline as of 2026-11-26. Gate 0 below supplies the remaining operator inputs.

_Configured_ facts come from tracked files and are rechecked live at apply time.

| Item                                         | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unitale Firebase web app                     | Verified marker: `1:870391561828:web:ad66111854ba5233882971`, localhost authorized. Its config is in `.config\unitale\staging-firebase-web.json` (with the `firebaseapp` authDomain)                                                                                                                                                                                                                                                                                                                                      |
| Atlas user `unitale_staging`                 | Verified marker (cluster `kids-booklet`). Its password is in `staging-mongodb-runtime.json`, which local testing shares. Do not rotate it. Same Atlas project as Unibase, whose egress `51.195.218.185/32` is allowed (_configured_)                                                                                                                                                                                                                                                                                      |
| Database                                     | Disposable (owner, 2026-11-26). The first preparation may apply indexes and migrations without a backup gate                                                                                                                                                                                                                                                                                                                                                                                                              |
| Repository secrets, GHCR package, `_staging` | None exist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| srv1 registration                            | Unitale is absent from Infrastructure `config/approval-targets.json`, the image-retention policy and the inventory                                                                                                                                                                                                                                                                                                                                                                                                        |
| Controller capabilities                      | Inventory (2026-10-31): `operation-lock-v1`, `plans-v2`, `github-oidc-v1`, `image-retention-v1`. Unitale's [contract](../deploy/contract.json) also requires **`data-operations-v1`**, **installed**: P0 capabilities readback on 2026-11-26 returned all five                                                                                                                                                                                                                                                            |
| Ingress subnet                               | `172.30.243.0/24` in [staging.json](../deploy/environments/staging.json). It replaces `172.23.251.128/28`, which conflicts with `minio_default` `172.23.0.0/16`. P0 (2026-11-26): no Docker network or route in `172.30.243.0/24`, nothing listening on `34312`, 110 GiB free on `/`. Recheck at Gate 1                                                                                                                                                                                                                   |
| Public bindings to copy                      | _Configured_ in the [Unibase profile](https://github.com/Uniwares-LTD/unibase/blob/main/deploy/environments/staging.json):<br>• `ssh.host` `vps-ae0a9d01.vps.ovh.net`, `ssh.user` `uniwares-deploy-user`, `ssh.transport` `direct`<br>• `shared.ownerRepository` `karpishe-experiments/agentic-poc`, `shared.ownerRef` `master`, `shared.routeMode` `owner-managed`, `shared.routeWorkflow` `null`<br>• tunnel, account and zone IDs<br>• `atlas.vpsEgressCidr` `51.195.218.185/32`<br>• pinned Redis/Nginx/admin digests |
| Shared credentials on this workstation       | `%USERPROFILE%\.config\unibase` holds the Firebase Admin, Atlas, Cloudflare read and deploy key files. The operator key is `%USERPROFILE%\.ssh\uniwares-ops-admin`                                                                                                                                                                                                                                                                                                                                                        |
| Tunnel route owner                           | agentic-poc Terraform (only `unibase_staging_hostname` today). See [related workstream](#related-workstream)                                                                                                                                                                                                                                                                                                                                                                                                              |

Target hostname: `unitale-staging.uniwares.co.uk`.

## Steps

### P0 — agent, read-only, before Gate 0

1. **Controller capabilities.** Send the controller's v2 `capabilities` request
   through the deploy account against the registered `unibase` project. The capability
   set is controller-wide. If `data-operations-v1` is absent, its Infrastructure
   installation (Unibase #62 rollout) is a prerequisite, and the operator is told
   before Gate 0.
2. **Fixed discovery.** Run the operator's passwordless `uniwares-discovery` (containers,
   Docker networks, ufw, cron) as the before-image. Check the networks against
   `172.30.243.0/24`. Listener `34312`, free disk and the installed retention-policy
   checksum need root, so `run.sh` prints them in its preview (Gate 1).

### Gate 0 — operator, start

1. **Authorize in the session** each of the following by name. Merges use normal
   merge commits only ([adapter](../.agents/repository-adapter.md#publication-and-external-actions)).
   - commit, push, create and merge the Unitale, Infrastructure and agentic-poc PRs listed below
   - dispatch agentic-poc **Infrastructure** with `apply=true` after its additive preview
   - setup-helper provider apply (Firebase authorized domain and Atlas readback; no network broadening)
   - upload the three repository secrets
   - create `_staging` and push promotions
   - rerun release jobs, Check workflows, Dify imports and publication
2. **Budget:** give the approved paid cap and test workload (booklets × pages ×
   revision rounds × model settings, plus a retry allowance). This replaces the
   US$3 proposal.
3. **Queue ownership:** confirm that local AI workers against `unitale_staging` stay
   stopped from Gate 1 until acceptance ends. The hosted staging worker then owns the queue.
4. **Google sign-in:** none for this host. Since Unibase #82 (imported 2026-11-28), Google
   sign-in uses the popup on `uniwares-base.firebaseapp.com`, so no per-host OAuth
   JavaScript origin or redirect entry is needed; A5 adds the Firebase authorized domain.
5. **Dify management access.** Save it as a single-line file
   `%USERPROFILE%\.config\unitale\unitale\staging\staging-dify-management.txt`, using one of:
   - **Reuse the shared key** (default): copy
     `%USERPROFILE%\.config\unibase\ai-staging\staging-dify-management.txt` unchanged.
   - **Dedicated key**: superseded. Phase C (2026-11-28) keeps the shared key.

   Do **not** create the Manager app or its execution key in the console. The agent imports and
   publishes the six specialists directly. Only the Manager goes through Unitale's import
   journal, and the app issues its execution key ([credentials.ts](../src/lib/server/runs/credentials.ts)). A console-created
   app would not be adopted. The helper generates the MCP token and the encryption key.
   Persona completion stays disabled.

### Agent phase A — unattended

| Step | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Mechanism                      | Stops on                                                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------- |
| A1   | In `.config\unitale`:<br>• copy the four shared files (`firebase-staging-service-account.json`, `atlas-discovery.json`, `cloudflare-discovery.json`, `uniwares-deploy-user`) unchanged from `.config\unibase`<br>• create `unitale-staging-database.json` (`database`, `username`, `password`) from `staging-mongodb-runtime.json`<br>• create `unitale-staging-web.json` from `staging-firebase-web.json` with `authDomain` set to the staging hostname, so the helper reuses the recorded app<br>• save the [srv1 host record](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/provider-access.md#obtain-the-initialization-handoff) as `staging-ssh-host-key.txt`<br>• restrict the ACL and check structure without printing values | Local                          | Identity or key-pair mismatch                              |
| A2   | Unitale PR:<br>• fill [staging.json](../deploy/environments/staging.json) with `APP_ORIGIN`, the bindings above and the new subnet; `DIFY_MODE` stays `disabled` and `MCP_ENABLED` stays `false`<br>• record `_staging` in the [branch policy](../.agents/repository.md)<br>• add this guide<br>`deploy:ops -- doctor staging` must pass. Merge                                                                                                                                                                                                                                                                                                                                                                                                      | PR                             | Doctor failure                                             |
| A3   | agentic-poc PR: an optional `unitale_staging_hostname` that mirrors the reviewed Unibase variable (one proxied CNAME and one ingress route to Unitale's loopback listener). Merge, review the automatic preview (additions only, no drift), then dispatch `apply=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Existing workflow              | Any deletion or drift                                      |
| A4   | Infrastructure PR:<br>• add `unitale.staging` to `config/approval-targets.json`<br>• add Unitale to the image-retention policy, from the [proposal](../deploy/image-retention.proposal.json), automatic cleanup off<br>• add an inventory entry<br>Merge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | PR                             | Review findings                                            |
| A5   | [Setup helper](deployment.md#guided-setup-helper) on the merged commit, with `$cred = "$env:USERPROFILE\.config\unitale"`:<br>1. preview<br>2. `--providers` preview. **Stop unless** `providerObservation.firebaseAppId` equals the marker<br>3. `--providers --apply-preview D` (authorized domain, Atlas readback, `unitale-staging-host-input.json`)<br>4. fresh preview, then `--apply-preview D` (generates Redis, MCP and encryption files and the base host input)<br>5. `--github --host-key-file "$cred\staging-ssh-host-key.txt"` preview, then the same flags with `--apply-preview D`                                                                                                                                                   | Existing helper                | Write needing broader access: report it as an owner action |
| A6   | Build `output/unitale-operator-package` (ignored):<br>• `build-control-bundle.py` on the merged commit (archive, manifest, SHA-256)<br>• `bootstrap-deploy.py` and `deploy-dispatch.py`<br>• the deploy public key<br>• `image_maintenance.py`, `install-image-maintenance.py` and the policy at the merged Infrastructure revision<br>• `SHA256SUMS`<br>• `run.sh` (see Gate 1)<br>The private host input stays in `.config\unitale` and is transferred separately                                                                                                                                                                                                                                                                                  | Local (Infrastructure tooling) | Builder rejection                                          |
| A7   | `npm.cmd run db:migrate -- --manifest`: record the 10 declared migrations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Local                          | —                                                          |

### Gate 1 — operator, middle

1. Copy from PowerShell. Use `ask` only on a first-ever connection, after comparing the
   fingerprint `SHA256:Jk5pHbF36TXs3PZ+50CuaX074dLjCd4/Gs7uIrU6vyc`.

   ```powershell
   $key = "$env:USERPROFILE\.ssh\uniwares-ops-admin"; $dest = 'uniwares-ops-admin@vps-ae0a9d01.vps.ovh.net'
   $opts = @('-P','22','-i',$key,'-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes')
   scp @opts -r .\output\unitale-operator-package "${dest}:~/"
   scp @opts "$env:USERPROFILE\.config\unitale\unitale\staging\unitale-staging-host-input.json" "${dest}:~/unitale-operator-package/private-input.json"
   ```

   Send the **prepared** host input under `unitale\staging`, which A5 step 4 completes
   with the Redis password and the object-store credentials (`assetStorage`, filled from
   `staging-asset-s3-access-key-id.txt` and `staging-asset-s3-secret-access-key.txt` under
   `unitale\staging`; the helper lists either as missing and refuses to prepare without it).
   The base file of the same name at the top of `.config\unitale` lacks both. The profile
   must select `ASSET_STORE=s3` with `ASSET_S3_ENDPOINT`, `ASSET_S3_REGION` and
   `ASSET_S3_BUCKET` set ([object storage](deployment.md#object-storage-for-bytes-staging-and-production));
   the Mongo byte store is refused at startup outside local work. Redis now runs with
   `maxmemory` 256 MB, `noeviction` and a 320 MB limit ([Redis memory](deployment.md#redis-memory)).

2. In the **existing trusted root session** on srv1:

   ```bash
   bash /home/uniwares-ops-admin/unitale-operator-package/run.sh          # preview
   APPLY=1 bash /root/unitale-install/run.sh                               # after review
   ```

   The preview moves the package into the root-only directory `/root/unitale-install`
   (mode 0700) and removes the copy in the shared home, so the apply runs from there.
   It verifies `SHA256SUMS` and runs everything from that directory. The installer refuses
   user-writable parents. The preview prints:
   - the controller, registration and pending-journal readback
   - listener `34312`, routes, Docker networks and free disk
   - the installed retention-policy checksum
   - each tool's own preview

   The apply, in canonical order:
   1. `install-image-maintenance.py --apply --expected-policy-sha256 <observed>`
   2. `python3 -I bootstrap-deploy.py --apply` (registers Unitale; refuses any change to the shared account or dispatcher)
   3. the installed bundle's `python3 -B prepare-host.py --credentials private-input.json --apply --indexes --migrate` (allowed because the database is disposable)
   4. `shred` of the private input

   It prints checksums and status names only.

   **Line endings.** Every file sent from Windows must use LF. The policy checksum and
   SSH secrets failed on CRLF in this rollout. Python `write_text` on Windows writes
   CRLF, so write with `newline="\n"`. Single-line secrets, such as keys and tokens,
   carry no trailing CR or LF.

3. Say "Gate 1 done". Stay for about 10 minutes: the agent pushes `_staging`, and the first
   publish creates the package. Then open GitHub → Uniwares-LTD → Packages → `unitale` →
   **Package settings → Change visibility → Public**.

### Agent phase B — unattended

| Step | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Mechanism                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| B1   | Create `_staging` from merged `main`. The push runs **Release**. If it stops at the private-package check, wait for the switch, then rerun **only the `release` job**. On `blocked-migrations` or `blocked-recovery`, stop and report the plan ID ([data operations](deployment.md#reusable-data-operations)). Never full-rerun                                                                                                                                                                                                                                                                                                                                                                                                                   | Existing workflow              |
| B2   | Confirm readiness reports the commit, run **Check deployment**, check DNS, tunnel ingress and the authorized domain, and compare against the P0 discovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Existing workflows, read token |
| B3   | AI preparation:<br>• Unitale PR setting `DIFY_MODE`, `MCP_ENABLED`, Dify endpoints and workspace, `RUN_MCP_CLIENT_ID` and `MCP_CLIENTS_JSON`. The `dify` client gets only `server:read`, `extension:booklets:read` and `extension:booklets:write`; merge<br>• new control bundle from that commit<br>• root-only private input `unitale-staging-ai-input.json` with `DIFY_MANAGEMENT_KEY`, `DIFY_CREDENTIAL_ENCRYPTION_KEY` and `MCP_TOKEN_DIFY` from the protected files<br>• `run-ai.sh` in `output/unitale-ai-package` that stages the files into `/root/unitale-ai-install` the same way and runs `update-app-config.py --project unitale --expected-revision <installed> --bundle … --sha256 … --private-input …` as preview, then `APPLY=1` | PR, local                      |

### Gate 2 — operator, end

1. Copy the B3 package (built in `output/unitale-ai-package`) and its private input, using
   the Gate 1 `$opts` and `$dest`:

   ```powershell
   scp @opts -r .\output\unitale-ai-package "${dest}:~/"
   scp @opts "$env:USERPROFILE\.config\unitale\unitale\staging\unitale-staging-ai-input.json" "${dest}:~/unitale-ai-package/private-input.json"
   ```

   Then in the trusted root session:

   ```bash
   bash /home/uniwares-ops-admin/unitale-ai-package/run-ai.sh   # preview
   APPLY=1 bash /root/unitale-ai-install/run-ai.sh             # after review
   ```

   The preview moves the package into `/root/unitale-ai-install`, separate from Gate 1's
   `/root/unitale-install`. Say "AI installed".

2. Wait while the agent runs these (about 30 minutes):
   - promote the AI commit to `_staging` (Release plus Check)
   - sync Dify MCP to the deployed origin
   - in Administration → Application settings → Runs, set **Built-in tool credentials** to
     `[{"provider":"langgenius/openai_tool/openai","credential":"Unitale staging"}]`
   - import and publish the six specialists directly through the Dify console API, as
     `Unitale: <role> [staging]` with tags `app:unitale`, `feature:booklet`, `contract:v2`,
     `role:<slug>` and `env:staging`, each exposed as its Workflow Tool. Before
     publishing the Image Executor, a draft update writes the `Unitale staging` credential
     ID into its two `gpt_image_2_*` tool nodes
   - import the Manager source with the six Workflow Tool IDs, publish it, then copy it for
     this environment and register the copy in Administration → Orchestrators. The copy
     gets `app:unitale-staging`, `feature:booklet`, `contract:v2` and `role:manager`. The
     app issues the execution key
   - in Administration → Booklets, **Provision workflow policy**: choose the Manager copy
     in the **Manager** list, fill in the typed fields from
     [Staging booklet policy settings](#staging-booklet-policy-settings), then Preview and
     Provision. Then publish the booklet package in Commerce and select it as the
     default package
   - read back identities, tool bindings and permissions, including both image nodes'
     `credential_id` in the published Image Executor version that the suite records
   - record revisions, digest and bindings in #21 and the [delivery map](features/booklet-generation/implementation-plan.md#issue-10-deliverables-and-dependency-map)
3. With real internal accounts at `https://unitale-staging.uniwares.co.uk`, work through the
   [checkpoint 12 list](features/booklet-generation/implementation-plan.md#12---final-approvals-and-staging-acceptance):
   - Firebase sign-in
   - admin credit grant and charge
   - create a booklet; Human Input approval and resume; revision
   - image quality judgement
   - download the original images
   - cross-account denial

   Stay within the cap. On an unknown paid outcome, stop and let the agent reconcile
   before any retry. The agent records spend, G01–G17 and E1–E6.

### Phase C — Unitale image spend on its own credential

Decision (owner, 2026-11-28): Dify serves one workspace,
`ffac910f-2786-490e-90d8-07243d49741b`, which Unitale shares with Unibase. Unitale is
isolated by names and tags: apps are `Unitale: <role> [staging]` with the single tag
`app:unitale-staging`, and its MCP provider is `unitale_managed_staging`. Partial
credential separation is accepted:

- **Image tools** use the `Unitale staging` credential on the `langgenius/openai_tool`
  plugin. That credential holds the key of the Unitale OpenAI project, whose budget limit
  is US$20.
- **Text models** stay on the shared `langgenius/openai` credential. Dify 1.17.1 pins
  model credentials per workspace, not per app.
- The Dify management key stays shared.

Dify 1.17.1 uses a tool node's `credential_id` at run time and fails if that credential
was deleted, instead of falling back to the default. Unibase #83 (imported in #45) binds
it for copied and registered apps. The Built-in tool credentials setting covers later
copies and registrations; it does not change the directly imported specialists, so Gate 2 writes it into the Image Executor and reads it back. The suite records that exact
publication ID, and Dify publications are not edited in place.

The OpenAI budget limit caps image spend only. Keep the US$20 acceptance total with the
app's Run accounting, which records text and image usage. Stop before a step would
exceed it.

After acceptance, the unused Dify model-provider credential `openai-unitale-staging` can be
removed. It is not the secure-channel entry `App / openai-unitale-staging`.

Stop if a Unibase app changes behavior. Record the credential names (never values) and
the readback in #21.

## Verify

- Release and Check succeed, and readiness reports the `_staging` commit.
- Existing services match P0 discovery.
- Checkpoint 12 evidence is recorded in #21.
- Unitale's image calls appear in the Unitale OpenAI project, and its text calls on the
  shared key, within the cap recorded by Run accounting. Unibase staging still passes
  **Check Unibase deployment**.

## Roll back after AI test modes

Issue 59 adds Real/Fake switches for Text AI and Image AI. No rollback block exists
(decision D12), so Rollback can still select an app release from before them. Know the
limits first:

- **Badges disappear.** An older release does not read the separate source records, so
  fake text, pictures and reviews show without their Test badge. Placeholder pictures
  keep the label drawn on them. That an older release still opens every such book is
  not verified.
- **Manager 0.3.0 needs this app release or later.** Manager package 0.3.0 sends
  `aiModeProtocol: 1` to both `booklet_context_v2` and `booklet_begin_work_v2`
  dispatch. Earlier releases accept no fields in `context` and no extra field in
  dispatch, so every booklet Run fails there, Real/Real included.

Publish Manager 0.3.0 only after this app release is serving: a failed candidate
restores the previous image automatically, and that image rejects 0.3.0.

If Manager 0.3.0 is published, roll the Manager back before or with the app. These steps
are not rehearsed:

1. In Administration → Booklets, set Text AI and Image AI to **Real**, so Manager 0.2.0
   is not paused by a Fake mode while the newer app still runs.
2. Replace the Manager copy's draft with the package 0.2.0 source
   (`manager/workflow.yaml` at `main` commit `0801e92`, before Issue 59), keeping its
   six Workflow Tool IDs. Re-register the copy and provision the policy again, as in
   steps 3-4 of **Activating `execution_ready`** under Troubleshooting.
3. Run Rollback, then check one Real/Real book.

## Release the one-package booklet update (P7)

Status 2026-12-20: the app and migrations `0008` and `0009` were released to staging that day
(`6bdc551d`; `0009` applied by hand); the second group (commit `0631edf9`, with `0010` applied by hand) was released the same day, and the journey-5 fixes (PR #249, promotion #250, commit `673d84ce`, no migration) the same day;
Manager package 0.6.0 is live on staging. The steps below are the plan of P7 of the [responsiveness plan](features/booklet-generation/responsiveness-plan.md#p7-release-and-staging-measurement)
and stay as its record; each live step needs the owner's approval for that action. The
app (P1 to P3), the specialist packages (P4) and Manager 0.5.0 (P5) ship together: the
app no longer reads `contextContract` or the 0.4.0 context, so Manager revision 31 stops
working against it. Production is inactive and holds no booklets; only staging changes.

**Order**

1. Record each Dify app's current version (five specialists and the Manager draft and
   registered revision) and the staging app release being replaced.
2. Merge the PR into `main`, then promote to `_staging`. Staging's migrations are applied by hand
   while the controller gap is open (see [Infrastructure's interim state](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/operations.md#unitale-staging-state-interim-data-operations-and-open-prerequisites)); `booklets:0008-reset` was applied that way, and
   the read-only migrations report confirms it. The reset
   refuses to start while a booklet Run is active or a credit hold is open (release holds
   through the existing settlement), deletes the stored image files, then every booklet
   production, revision, work, assessment, asset and booklet Run, and verifies none
   remain. Ledger and audit records stay.
3. `node scripts/dify/refresh-mcp.mjs --apply`; then publish and sync the five
   specialists (`node scripts/dify/publish-specialists.mjs [<service>]`) and check each
   Workflow Tool reads `synced`; then `node scripts/dify/sync-draft.mjs --apply` for the
   Manager draft. The owner registers the Manager revision in Administration.
4. Run 5 Fake journeys (`node scripts/staging/journey.mjs`; it prints exchanges, median
   exchange time and commands, refusals by class and the pause code), then the owner
   switches the AI modes to Real for 1 real journey. The 0.5.0 loop is first seen whole
   here.

**Abort rule.** Two `app_refused`, `invalid_request` or `loop_guard` pauses in the first
Fake journey, or a decision that fails its schema, stop the journeys and start the
rollback below.

**Transport probe.** `node scripts/dify/transport-probe.mjs --create` makes or updates the
"Unitale transport probe [staging]" app and `--run [N]` prints medians for an MCP tool node
against an HTTP request node, with no model calls and no booklet data. Run it after a Dify
or tunnel change, or when the exchange node's time (about 1.2 s on 0.4.0) moves, before
blaming the app. The 2026-12-17 result is in
[D17](features/booklet-generation/response-times.md#decisions-accepted).

**Joint rollback.** App, migration and Dify revert together; the earlier Manager revision 31
cannot run against the new app, nor the 0.5.0 Manager against the old one.

1. Stop starting booklets (the owner sets the AI modes so no new Run begins) and let or make
   active Runs end.
2. Roll back the app release through Rollback. The reverted app must start with
   `booklets:0008-reset` recorded as applied (a test proves it); the deleted booklets do not
   come back, so a backup taken before step 2 of the order is the only recovery of them.
3. Republish each specialist at its recorded version and check `synced`.
4. The owner re-registers Manager revision 31 and provisions the policy again, as in steps
   3-4 of **Activating `execution_ready`** under Troubleshooting.
5. Check one Real/Real book.

## Investigate staging with the Diagnostics API

Start every staging investigation here, before asking for host access (#91). The
[Diagnostics API](diagnostics-api.md) is read-only, needs no shell on srv1 and records
each request. Ask the owner for a host session only for what it can't answer, and say
which question is still open.

**Access.** An administrator creates a [grant](diagnostics-api.md#grants) in
**Administration → Application settings → Diagnostic access**, clicks the copy icon and
saves the string to the access file. Don't paste it into an agent chat or commit it:

```bash
# macOS
mkdir -p ~/.config/unitale/staging && (umask 077; pbpaste > ~/.config/unitale/staging/diagnostic-access.txt) && pbcopy < /dev/null
```

```powershell
# Windows PowerShell
$d = "$env:USERPROFILE\.config\unitale\staging"; New-Item -ItemType Directory -Force $d | Out-Null; Get-Clipboard | Set-Content "$d\diagnostic-access.txt"
```

The grant is permanent and reads everything, so revoke it in the same card when the
work no longer needs it. An agent that finds the file missing, or gets a 401, asks the
owner to save a new grant. It never asks for the credential itself.

**Requests.** Run the [helper](diagnostics-api.md#requests) from the repository root; it
reads the access file by itself:

```bash
npm run diagnostics -- reports.search '{"kind":"runtime","event":"mcp-tool"}'
```

| Question                                                       | Capability and payload                                                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Which inputs does each capability take?                        | `capabilities.list`                                                                                                                        |
| Is the web process deployed and can it reach its dependencies? | `runtime.status`                                                                                                                           |
| Are the workers alive, and which kinds are missing?            | `workers.status`                                                                                                                           |
| What happened to this Run and its attempts?                    | `run.diagnose` or `run.get` with `{"id":"RUN_ID"}`                                                                                         |
| How long did each stage of a Run take?                         | `run.events` with `{"id":"RUN_ID","type":"stage"}`                                                                                         |
| How fast were booklet rounds over a period?                    | `responsiveness.report` with `{"from":"YYYY-MM-DD","to":"YYYY-MM-DD"}` (at most 31 days)                                                   |
| How long did MCP tool calls take on a day?                     | `reports.search` with `{"kind":"runtime","event":"mcp-tool","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`                                        |
| Which errors did the app log on a day? (`"warn"` for warnings) | `reports.search` with `{"kind":"runtime","severity":"error","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`                                        |
| Which app record belongs to a failed or timed-out call?        | `reports.search` with `{"kind":"runtime","requestId":"REQUEST_ID"}`                                                                        |
| Which app records and Run belong to a Dify run ID?             | `reports.search` with `{"kind":"runtime","runId":"DIFY_RUN_ID"}`, then `run.diagnose` with the `ai-stream-attempt` record's `stream.jobId` |
| Which records belong to one Run attempt or booklet?            | `reports.search` with `{"kind":"runtime","attemptId":"ATTEMPT_ID"}` or `"productionId"`                                                    |

`REQUEST_ID` is the value Dify shows as "Request ID: …" only when a tool call fails or
times out; successful calls (including slow calls that finish before the timeout) do not
include it. The MCP handler stores that ID on the call's `mcp-tool` record. For a slow
call that succeeded, search `reports.search` by `{"kind":"runtime","event":"mcp-tool"}`
with a `from`/`to` time window or `runId`. That record also returns `toolName`,
`outcome`, `durationMs`, `phases` (including `accountCheck`, `scopeRead` and exchange
step timers), `dbCommands`, `dbMs` and `dbKiB`, with a follow-up `late` record if a
timed-out call finishes later; read
[how to interpret the phases](mcp.md#operations-verification-and-troubleshooting) to see
where a slow or timed-out call spent its time. The surrounding `mcp-request` record has
its own ID; find it by event and day. Runtime records are kept for 30 days. Search pages
hold 25 records; pass the returned cursor to read the next page.

`run.diagnose` and `run.get` show the attempt's status, failure and `failureDetail.reason`
when a worker attempt failed (#64), its Dify IDs and dispatch state
(`dispatch.providerRunId` is the Dify run ID), and, when the Run uses private context,
the recorded reason beside today's web and worker checks. `run.search` has no Dify run ID
filter, so go from the Dify ID through `reports.search`. Each `ai-stream-attempt` record
times one Dify stream: `firstEventMs`, `maxNodeLagMs`, `durationMs` and `observeMs`.

The API can't show the Dify side: no Manager logs or workflow runs. It also has no
timings for external calls other than `accountCheck` and `ai-stream-attempt`, no
database query plans, and no failure category field (#91); older failed Runs before
`failureDetail.reason` also have no recorded reason. Those questions may still need the
owner.

## Troubleshooting

- **Any unexplained staging failure or slow call:** first
  [investigate with the Diagnostics API](#investigate-staging-with-the-diagnostics-api).
- **First release stops at the data-operation report:** the controller must include
  [infrastructure#19](https://github.com/Uniwares-LTD/infrastructure/pull/19), which
  allows a project's first deployment without a current release. The owner installs
  it as root from an Infrastructure controller package (done for this rollout at
  Infrastructure `4ca5e6d`). Then rerun only the release job.
- **Unknown or interrupted operation:** read the original run and host state first. Plan-bound operations use `npm.cmd run deploy:ops -- status staging --plan-id <ID>`, or the [Data operations](https://github.com/Uniwares-LTD/unitale/actions/workflows/data-operations.yml) `status` action from a workstation without restricted transport. Never replay bootstrap or retry an uncertain write ([operations](https://github.com/Uniwares-LTD/infrastructure/blob/main/docs/operations.md#prepare-approve-apply-inspect)).
- **Helper "Prior provider operation recorded":** inspect that marker's resource before removing it or retrying.
- **Preflight configuration mismatch after registration:** bootstrap refuses a different revision. Use the reviewed operator configuration update or the approved-plan path, never a rebuilt bootstrap.
- **`update-app-config` interrupted:** inspect, then run the same tool with `--recover --apply` before retrying.
- **Terraform plan shows deletion or drift:** do not apply. Resolve it with the tunnel owner.
- **The Manager is greyed out in the Manager list, or Preview refuses "This orchestrator can’t be the Manager":** the reason follows, for example "It has required inputs." when the Manager has a required public Start input. Fix the package (see #51), republish the source, copy and register again.
- **Activating `execution_ready`:**
  1. Set the variable through Dify's `POST /apps/{id}/workflows/draft/environment-variables`, because draft sync rejected it in staging #21, then publish each specialist.
  2. Re-save each specialist's Workflow Tool until it reports `synced: true`. An unsynced tool may still run the previous version.
  3. Set the Manager copy's draft the same way, without publishing it. Re-register the copy, switching the version picker from the preselected current version to **Saved draft — publish if changed**. Check that the registered workflow ID changed before provisioning.
  4. In Administration → Booklets, open **Earlier policies** and press **Re-provision** on
     the previous row. The form fills with that row's exact settings. If the row says why
     it can't be re-provisioned instead, fix that first. Preview, then
     Provision. Re-registering detaches the Manager from Booklets, so Booklets stay
     unavailable until this step passes.
- **A booklet Run stops at about two minutes with "Tool execution failed":** the worker's 120-second stream attempt ended and a booklet check refused the `unknown` window. Fixed by #53. Inspect the Dify run's node executions before retrying, then continue the same booklet; continuing doesn't charge a new credit.
- **Updating the Manager after a package change** (used for #64). Each step changes
  staging or Dify and needs explicit session authorization. No Dify export or import in
  the UI is needed:
  1. Release the app change to `_staging` first, then run the deployment check from that
     branch. Dispatched from `main`, it fails with "Release branch mismatch":

     ```sh
     gh workflow run "Check Unitale deployment" --ref _staging -f environment=staging
     ```

  2. Replace the Manager copy's draft with `node scripts/dify/sync-draft.mjs`: without
     flags it only previews; `--apply` replaces the draft, keeping the copy's MCP and
     Workflow Tool bindings and `execution_ready`, and reads it back. It uses
     `POST /console/api/apps/{id}/workflows/draft` with the management key and
     `X-WORKSPACE-ID` (Dify answers 401 without it) and the previous draft `hash`.
     Don't publish it. Manager package 0.4.0 needs the app release that adds
     `booklet_exchange_v2`, and a Dify catalog refresh after it.
  3. Re-register and provision as in steps 3-4 of **Activating `execution_ready`** above.

  **Manager package 0.6.0 (K9 to K11; live on staging, 2026-12-20).** Order, each step with the owner's approval:

  1. Release the app and confirm readiness.
  2. Replace the Quality Reviewer's draft with the package (`node scripts/dify/sync-specialist.mjs --preview quality-reviewer`, then `--apply`), publish it (`node scripts/dify/publish-specialists.mjs quality-reviewer`) and confirm its Workflow Tool reads `synced`.
  3. Preview, then apply, the Manager draft (`node scripts/dify/sync-draft.mjs`, then `--apply`); the script does not publish it.
  4. In Administration → Orchestrators, re-register the Manager copy with **Saved draft — publish if changed** and confirm the registered workflow ID changed.
  5. In Administration → Booklets, open **Earlier policies**, press **Re-provision**, then Preview and Provision.

  Why: a 0.6.0 Manager against the old app is refused (it sends several items in one prepare); the new app with the registered 0.5.0 Manager works (single-item prepares; a stray `retain_original` is refused alone). Rollback: re-register the earlier Manager revision (and re-provision).

- **A Run ends with "Paused to stay within this run's step limit":** staging's Dify sets
  only `LOOP_NODE_MAX_COUNT=100` (read 2026-12-07). `WORKFLOW_MAX_EXECUTION_STEPS` and
  `WORKFLOW_MAX_EXECUTION_TIME` keep their defaults of 500 steps and 1,200 seconds. The
  Manager loop therefore ends itself, and everything is saved: package 0.4.0 after 71
  iterations of at most 7 steps, revision 29 after 20 turns of at most 24 (code
  `step_budget`). The owner continues the booklet. Raising the
  limits changes the Dify host and needs separate approval.
- **The book shows no effect of a Manager change:** the app runs the registered version,
  not the latest Dify publication. Compare the Run's workflow version in Dify with the
  Manager's publications, then re-register and provision as above.
- **A specialist's work stays `dispatching` after its Run failed:** the worker normally
  records the failure while the Run is observed. If it did not, the worker's reconcile
  marks the work `failed` with its reason until the job's review deadline (Reconciliation
  hours, 24 by default, from Run creation) or until its read retries run out; the
  Manager's `reconcile_work` does the same on any Continue. Two unresolved rows of the
  same specialist in one Run are left for inspection.
- **The Manager repeats a refused app action:** look at that turn's app tool node in the
  Dify run. Output `{"data": []}` with text `Tool execution failed. Request ID: …` means
  the call failed. Since #86 a fixed refusal or schema error ends with `. Reason: …`, which
  the model also sees in `lastResult.note`; no reason means a timeout or another failure.
  If the model still guesses, the prompt is missing that action's argument shape or ID
  rule (runs `a4cabac7` and `ff8c0300`, #64; see the package
  [authoring rules](features/booklet-generation/workflow-package/README.md#authoring-rules-from-staging-acceptance)).
- **The context call times out** (`Tool execution timeout` on the `context` or
  `after-context` node): compare the node's duration across turns. Growth with every turn
  means a context query is scanning history; see #86.
- **The Manager repeats one or two actions without progress:** read each decision's `reason` in the Dify run. Stop the Run, then fix the prompt and action set rather than retrying (see #53).

## Staging booklet policy settings

Administration → Booklets → **Provision workflow policy** needs the Manager and the
settings of the current policy, repeated exactly: capacity is fixed per profile revision.
After a re-registration, **Re-provision** on the earlier row fills them in for you, with
that row's profile revision; repeat it for every profile revision still in use. For a
fresh environment or a new profile revision, type them into the form from the record
below, and check that **Preview** shows the profile revision you want.

- Orchestrator ID: `dify-0bdd3f84-ffbc-487f-b6d9-fa47aa427f9a` (Dify app
  "Unitale: Booklet Manager [staging]").
- Settings of profile revision 2, provisioned on 2026-12-27 (configuration 67) for the
  4-character test book (#251). The Diagnostics API confirmed the revision, retry defaults
  and image checks; the other values are those given for the form, not read back from the
  row. In the form, each canvas and each language is one row: width, height and image
  type, or tag and direction. To check them against the host, read the row read-only (see
  below):

```json
{
  "capacity": {
    "id": "unitale-staging-acceptance",
    "revision": 2,
    "maxStoryPages": 4,
    "coverSupported": true,
    "maxCharacters": 4,
    "maxLocations": 3,
    "maxPanelsPerPage": 1,
    "maxStyleSamples": 1,
    "canvases": [{ "width": 1024, "height": 1024, "mime": "image/png" }],
    "languages": [{ "tag": "en", "direction": "ltr" }]
  },
  "retryDefaults": { "paidLlm": 1, "paidImage": 0, "nonPaid": 2 },
  "imageChecks": 1,
  "reviewer": { "id": "unitale-quality-default", "revision": 1 }
}
```

Profile revision 1 is also provisioned for configuration 67. It differs only in its size:
2 characters and 2 locations.

The default Commerce package is `consumption:unitale-staging-acceptance-booklet`. Its
revision 4, published on 2026-12-27, uses profile revision 2. To go back to the smaller
size, set the draft to the "Smaller size" values and publish it:

| Product setting            | Now | Smaller size |
| -------------------------- | --- | ------------ |
| Execution profile revision | 2   | 1            |
| Max characters             | 4   | 2            |
| Max locations              | 3   | 2            |
| Max image calls            | 19  | 20           |
| Max text calls             | 120 | 80           |

Provision a profile revision before publishing a package that uses it; otherwise the
package is unavailable and new booklets cannot start.

Update this record in the same change as any new profile revision, retry default,
image-check setting, reviewer policy or package size.

`imageChecks` (issue #64, D5) is 1 or 2 and optional; a policy without it, such as one
provisioned before the field existed, runs one check. With 2, each new picture is
reviewed together with its exact request in one Quality Reviewer call, and a failed
request check discards the picture, at most twice per booklet, after which the booklet
uses one check. Change it in Administration → Booklets → Image checks; a saved value
applies to booklets created afterwards, and setting 1 is the switch back. Before the
first two-check booklet on staging (stage 1 of the
[responsiveness plan](features/booklet-generation/responsiveness-plan.md#5-release-stage-1-and-the-gono-go-stage-2)):

- publish the reviewer's two branches with
  `node scripts/dify/publish-specialists.mjs quality-reviewer`, which also re-saves its
  workflow tool;
- raise `maxImageCalls` on the staging Commerce package to today's value plus 2, the
  discard cap, and give the new number in the stage 1 report.

`retryDefaults.paidImage` is the number of extra attempts a picture gets after it
fails. The product owner keeps it at 0 (2026-12-13), so a failed picture is not retried
automatically. Change it in Administration → Booklets → retry defaults ("Paid image
actions", 0 to 10); a saved value applies to booklets created afterwards. The same
value decides whether a picture stopped for taking too long is retried (issue #64,
[stopped steps](runs.md#stopped-steps)): at 0 the creator sees that the step cannot be
tried again; at 1 it is retried once on Continue.

Last provisioned on 2026-12-27, for both profile revisions, with orchestrator and
configuration revision 67 and Manager workflow `5fb98439-5465-4ac1-b805-bf400e391963`.

To read the stored settings, run this in a root session on srv1. It only reads and
prints no connection string:

```bash
C=$(docker ps --format '{{.Names}}' | grep -E '^unitale-staging-app-[0-9]+$' | head -n1); echo "container: $C"
docker exec -i "$C" sh -c 'cd /app 2>/dev/null; node -' <<'EOF'
const { MongoClient } = require("mongodb");
(async () => {
  const c = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  await c.connect();
  const db = c.db(process.env.MONGODB_DATABASE || "unitale_staging");
  const rows = await db.collection("bookletWorkflowPolicies")
    .find({ profileId: "unitale-staging-acceptance", profileRevision: 2 },
          { projection: { _id: 0, orchestratorId: 1, configurationRevision: 1, capacity: 1, retryDefaults: 1, imageChecks: 1, reviewer: 1 } })
    .sort({ configurationRevision: -1 }).limit(1).toArray();
  console.log(JSON.stringify(rows[0], null, 2));
  await c.close();
})().catch((e) => { console.error("read failed:", e.message.replace(/mongodb(\+srv)?:\/\/\S+/g, "[uri]")); process.exit(1); });
EOF
```

## Related workstream

Owner decision (2026-11-26): move server, tunnel, Dify and the other srv1 deployment
management from `karpishe-experiments/agentic-poc` into Uniwares-LTD/infrastructure,
then retire agentic-poc from that role without breaking current services. It runs in
parallel with this runbook as a separate, approval-gated migration
([infrastructure#14](https://github.com/Uniwares-LTD/infrastructure/issues/14)).
Unitale's A3 route is additive and moves with it.
