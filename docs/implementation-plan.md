# Implementation plan

Current state and open work for Unitale. Accepted milestones authorize implementation
without a new issue; add them here as they are agreed. Closed milestones are in the
[implementation history](implementation-history.md).

## Current state

Checked on 2027-01-01.

- **Template:** created from 0.4.0; `project.source.json` records the current adoption (0.5.0).
- **Booklets:** the creator journey, the seven Dify workflows and the admin pages are live on
  staging.
- **Staging:** follows promotions of `main`; see
  [how to read the serving release](deployment.md#current-staging-release).
- **Production:** not active. It still needs its storage keys and recovery set-up.

## Open work

GitHub owns status and assignment. This table gives each open issue its subject and what it waits for.

| Issue                                                      | Outcome                                                                                                                          | State                                                                                                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#455](https://github.com/Uniwares-LTD/unitale/issues/455) | The app owns book state; the Manager chooses the steps ([D22](features/booklet-generation/response-times.md#decisions-accepted)) | Finish choice and [child's age](features/booklet-generation/child-age-plan.md) live. Open: naming every next step after a change, a replay of real failures, five staging books |
| [#447](https://github.com/Uniwares-LTD/unitale/issues/447) | One lost provider answer no longer blocks a book                                                                                 | Open                                                                                                                                                                            |
| [#442](https://github.com/Uniwares-LTD/unitale/issues/442) | Clean up the staging database                                                                                                    | Open; comes before any paid Atlas plan                                                                                                                                          |
| [#441](https://github.com/Uniwares-LTD/unitale/issues/441) | A creator's photo as a character's reference                                                                                     | Plan first                                                                                                                                                                      |
| [#271](https://github.com/Uniwares-LTD/unitale/issues/271) | Review of the workflows and prompts, with the [child-safety policy](decisions/0002-child-safety-policy.md)                       | Open                                                                                                                                                                            |
| [#251](https://github.com/Uniwares-LTD/unitale/issues/251) | QA of booklet creation on staging                                                                                                | Open                                                                                                                                                                            |
| [#309](https://github.com/Uniwares-LTD/unitale/issues/309) | What a change may touch after a stage locks                                                                                      | Lock rule live; each change's own allowance waits for #264                                                                                                                      |
| [#256](https://github.com/Uniwares-LTD/unitale/issues/256) | Priced changes the Manager proposes ([plan](features/booklet-generation/priced-change-plan.md))                                  | Draft PRs #264 and #301                                                                                                                                                         |
| [#257](https://github.com/Uniwares-LTD/unitale/issues/257) | Style gallery                                                                                                                    | Parked until after the first tests with parents; draft PR #263                                                                                                                  |
| [#258](https://github.com/Uniwares-LTD/unitale/issues/258) | Checkpoint versioning, shared Redis and picture read limits                                                                      | Open                                                                                                                                                                            |
| [#322](https://github.com/Uniwares-LTD/unitale/issues/322) | Phone book reader                                                                                                                | Open                                                                                                                                                                            |
| [#325](https://github.com/Uniwares-LTD/unitale/issues/325) | People can delete a book and their account                                                                                       | Open                                                                                                                                                                            |
| [#401](https://github.com/Uniwares-LTD/unitale/issues/401) | Local agents register and provision Dify changes on staging                                                                      | Open                                                                                                                                                                            |
| [#228](https://github.com/Uniwares-LTD/unitale/issues/228) | Admins view a user's booklet read-only                                                                                           | Released 2026-12-25 (#233); issue still open                                                                                                                                    |

Without an issue:

- PDF (T23), sharing (T24) and the whole-product items T25 to T28
  ([delivery map](features/booklet-generation/implementation-plan.md#issue-10-deliverables-and-dependency-map)).
- Saving pictures in a background job: agreed in a narrow form; needs a short plan first.
- Five pages drawn together: the app's half is built and unused (#424). The Manager's half waits
  until staging books finish reliably.
- Production activation, a restore rehearsal and shared-service consolidation
  ([deployment](deployment.md#deferred-compatibility-and-recovery-work)).
- Smaller gaps in the [package review](features/booklet-generation/package-review.md#gaps).
