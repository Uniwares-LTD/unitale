# Values the booklet models produce

An audit of every value the booklet Manager and the six specialists produce, made for
issue #64 on 2026-12-17 at revision `90e8fa0`. It classifies each value by where it
should come from, records what happens when the model gets it wrong, and is the
inventory behind the [remaining work](responsiveness-plan.md#remaining-work-as-one-package-2026-12-17)
of the responsiveness plan.

**Status (historical audit; updated 2026-12-20).** The audit below describes revision `90e8fa0` of 2026-12-17 and is kept as the baseline. Its fixes (P1a to P5) are in the release of 2026-12-20 (`6bdc551d`); the later app changes (K9 to K11) are released with `0631edf9`, the journey-5 fixes with `673d84ce`, and Manager 0.6.0 is live.
P1a to P5 of the plan built its fixes: class 1 and 2 values are filled by `fills-v2.ts`, the
Manager reads `managerView` with omission lists (`indexOmitted`, `contentsOmitted`,
`workOmitted`, `assessmentsOmitted`, `correctionsOmitted`) and a marked `standIn` `latest`
instead of the `*Complete` flags, every refusal starts with its remedy (`refusal-hints.test.ts`),
the specialist code nodes fill identities and fail an item instead of the Run, and Manager
0.5.0 cites by artifact ID. The tables keep the `90e8fa0` figures as the baseline for P7's
comparison.

**The rule.** The model is never the source of a value the system already knows. A
model chooses, writes and judges; the app and the package's code fill in identities,
copies and anything that can be computed.

## Classes and their default treatment

| Class                      | Examples                                                                               | Default treatment                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 1. System-known identity   | revision IDs, content hashes, call and item IDs, asset IDs, positions, page IDs        | Code fills it. The model refers to the thing by its short artifact or subject ID, or not at all                          |
| 2. Copied content          | a style or specification, before and after texts, lettering, facts, quoted text        | The model names the source and code inlines the content. Where a quote must stay, code checks it against the stored text |
| 3. Choice from a known set | service, operation, kind, page role, speaker, a target or evidence among supplied ones | The valid set is in the schema or the context at run time, and code checks membership                                    |
| 4. Model-minted ID         | new subject and artifact IDs, unit, text, beat, panel and finding IDs                  | Allowed, with format, uniqueness and collision checks                                                                    |
| 5. Generation              | story, design, findings, questions, pause reasons                                      | The model's work. Where it states a fact about stored content, that fact is grounded or checked                          |

Outcomes when a value is wrong, from best to worst: refused naming the fix; repaired by
code; refused without naming the fix; the whole specialist run fails; silently accepted.

## Baseline from staging

The Manager's runs on staging Dify from 2026-11-29 to 2026-12-16 that reached the
exchange tool: 16 runs, 133 exchanges, **24 refusals (18 % of exchanges)**, read from
each run's exchange replies with `scripts/dify/refusal-scan.mjs`. The period mixes
package revisions and both AI modes, so it is a rough baseline;
R4's journeys are measured the same way on one revision.

| Class of the refused value | Refusals | What was refused                                                                                                                                                          |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shape of the request       | 10       | `items[].input` missing (4), correction metadata missing (3), a string for an object (1), the `save_revision` shape (1), revise without target, baseline and feedback (1) |
| 3. Known-set choice        | 8        | `pageRole` (5), an unsupported operation (2), a copied specification's `kind` (1)                                                                                         |
| 1. System identity         | 3        | a spliced `revisionId`, a record not found, a cited source that differed from its revision                                                                                |
| State already reached      | 2        | indexing what was already indexed                                                                                                                                         |
| 2. Copied content          | 1        | a style copy with words added                                                                                                                                             |

In `r2-after-1` the Manager's prompt at the failing turn was 52 KB, with 54 mentions of 9
distinct revision IDs and 101 mentions of 48 distinct 64-character hashes. The refused
`revisionId` joined the first half of the style's ID to the second half of the
specification's ID cited next to it.

## Manager: what it produces

Counted from the exchange tool's input schema (`mcp-tools-v2.ts`), the child request
checks (`work-v2.ts`, `repository-v2.ts`) and the 0.4.0 prompt. About 95 fields: some 50
of class 1, 14 of class 2, 15 of class 3, 8 of class 4 and 8 of class 5.

**Class 1 the Manager typed under the 0.4.0 prompt** (historical: since 0.5.0 the app fills
sources, the review attempt, pagination's page identities and the kept picture's `outputKey`,
and the prompt no longer uses `retain_original`)

| Field                                                                         | Where it gets it                                                       | If wrong                                                                                                     |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Service `sources[]` `{artifactId, revisionId, contentHash}`                   | `context.sources`, cut at 16 rows ordered by random revision ID        | Wrong `revisionId`: repaired when artifact and hash match once. Else refused without the value               |
| `record_acceptance` `revisionId`, `contentHash`, `targetIds`, `assetIds`      | `context.acceptanceReview`                                             | "Acceptance identity mismatch." without the value                                                            |
| `request_human` targets, repeated in each part, and `assetId`                 | `context.sources`, page-image contents                                 | Refused without the value                                                                                    |
| `complete.manifestRevisionId`                                                 | `lastResult` or `manifestReview`                                       | Refused without the value                                                                                    |
| Review `targetHash`, `targetIds`, `referencePositions`, `pageIds`             | sources, index, references order, manifest                             | Wrong hash refused; an in-range wrong position is **accepted** and reviews the wrong image                   |
| `retain_original` `callId`, `outputKey`; `save_revision` `content.asset`      | `latest.result` (dropped over 32 KiB), `lastResult` of the last action | Refused without the value                                                                                    |
| `registration.retryOf`, `correction.rootId`, `correction.findingIds`          | `work[]`, `assessments[]` (both cut)                                   | Refused without the value                                                                                    |
| `compose.pageIds`, `descriptionRevisionId`                                    | index                                                                  | Presence checked only: **accepted** when wrong                                                               |
| Service `constraints` (cast, locations, paginate limits)                      | The app fills them, then the model's own values override them          | **Accepted**: the model can raise a pack limit                                                               |
| Prepare `settings` (canvas, format, model)                                    | `imageSettings`, `creativeConfig`                                      | **Accepted** at registration; later failure after the paid generation unverified                             |
| `fence` inside a service request                                              | Shown at the top of the context though the prompt says never send it   | Unverified: likely refused as an unknown key                                                                 |
| A revision saved earlier in the same decision                                 | Not in the context: its hash exists only after the save                | The prompt asks for save, accept and the next specialist in one decision, which cannot cite the new revision |
| The Generate work's `sources` and `evidenceIds` for the picture fallback save | **Nowhere** in the context                                             | The prompt asks for them anyway                                                                              |

**Class 2 the Manager copies**: prepare specification and style (derived from sources
since Fix 1); revise `baseline`; correction `before`, `after` and `findings`; the
two-check `prepared` request (built by the app); a book manifest, whose shape the prompt
never states.

**Class 3**: `action`, `service`, `operation`, `intent`, `kind`, `pageRole`, `imageKind`,
`correction.family`, `final`. The valid sets are in prose only: the model's structured
output is two strings, `actions_json` and `reason`, so nothing constrains a choice
before the app parses it.

**Class 5 shown to the creator without grounding**: `request_human` text about stored
content (`overview.facts`, `synopsis.body`, character and location `description`), the
`milestone` label, and the pause `reason`. Only the targets and asset IDs are checked.

## Manager: what it reads

| Part                     | Cut rule                                                                        | Flag                                      | Prompt mentions it |
| ------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------- | ------------------ |
| `sources`                | 16 rows, 8 KiB, ordered by random revision ID                                   | `sourcesComplete`                         | No                 |
| `index`                  | 64 subjects, 8 KiB                                                              | `indexComplete`                           | No                 |
| `work`                   | newest 16, 8 KiB, Manager rows excluded                                         | `workComplete`                            | No                 |
| `assessments`            | newest 8, 8 KiB                                                                 | `assessmentsComplete`                     | No                 |
| `corrections`            | 16, 8 KiB                                                                       | `correctionsComplete`                     | No                 |
| `contents` (0.4.0)       | 48 KiB; a content that does not fit is skipped                                  | `contentsOmitted`                         | No                 |
| `latest`                 | result dropped over 32 KiB; after a refusal, the newest finished work stands in | `resultOmitted`; the stand-in is unmarked | No                 |
| `checkpoint`             | 64 KiB; drops `lastRead`, then `journal`                                        | `tooLarge`                                | No                 |
| 0.5.0 excerpts and trims | 24 KiB in all                                                                   | `contextTrimmed`, `contextOverCap`        | Not yet written    |

Identities repeat across parts: a call ID in up to five places, the production ID eight
times in pointers to read actions the 0.4.0 Manager does not have, and binding hashes in
every assessment row. Refusals that say "read its document" also assume a read action.

## Manager: refusals

The audit lists about 115 groups of refusal messages that can reach the Manager. 7 name
the correct value, about 40 name the field or the action that resolves it, and about 65
name neither: for example "Booklet record not found." (used for a subject, an artifact,
a revision and a work alike), "Acceptance identity mismatch.", "Cited source does not
match its stored revision.", the capacity messages (which do not name the limit) and
"Unsupported action" (which does not list the actions). The models to copy are the
index conflicts, which name the stored kind, label and page role.

Refusals reach the model only as notes in `checkpoint.refusals` (cut at 500 characters)
and the journal (cut at 160), so a hint late in a long message is lost.

## Class 4: IDs the model mints

New subject, artifact, unit, text, beat, panel and finding IDs are checked for format
and uniqueness. Two gaps: a new `index` subject ID is accepted as given, and a mismatch
with the subject ID in the story planner's proposal appears only at save; and
`callId`, `invocationId` and `mutationKey` have no check beyond reuse of a `callId`.

## Specialists: what they produce

The image executor has no model. The other five share one envelope.

| Field                                               | Class | Today                                                                               |
| --------------------------------------------------- | ----- | ----------------------------------------------------------------------------------- |
| `items[].itemId`                                    | 1     | Echoed by the model; a mismatch fails the **whole run**                             |
| `proposals[].subjectId` on revise                   | 1     | Echoed; a mismatch fails the **whole run**                                          |
| `proposals[].subjectId` on create                   | 1     | Echoed; format checked, a wrong value is refused later at save, after the paid call |
| `proposals[].kind` where the operation has one kind | 3     | Model writes it; item fails on a mismatch (the reviewer's code already sets it)     |
| `proposals[].sources`, `content.kind`               | 1     | Already filled by code                                                              |

| Specialist                              | Field                                                                | Class | Today                                                                  |
| --------------------------------------- | -------------------------------------------------------------------- | ----- | ---------------------------------------------------------------------- |
| Story planner                           | `beats[].subjects[]`                                                 | 3     | **Accepted** unchecked                                                 |
| Story planner, manuscript, art director | `{statement, source}` provenance                                     | 1, 3  | **Accepted** unchecked                                                 |
| Manuscript                              | `texts[].speaker`, `units[].subjects[]`                              | 3     | Format only: **accepted** when not in the roster                       |
| Manuscript                              | reconcile: the set of described subjects                             | 1     | Duplicates checked only                                                |
| Art director                            | `requiredFeatures[]` facts copied from the description               | 2     | Item fails on a missing fact                                           |
| Art director                            | `content.style`                                                      | 2     | **Accepted** unchecked; flows into the image prompt                    |
| Page composer                           | `canvas`, `direction`, `pages[].id` and `role`, `panels[].noText`    | 1, 2  | Item fails on a mismatch                                               |
| Page composer                           | `lettering[].text`, `kind`, `speaker` copied from the manuscript     | 2     | Item fails on a mismatch; character offsets are hard for a model       |
| Page composer                           | compose: `panels[].id`, `noText`, `lettering` copied from the layout | 2     | Item fails if changed                                                  |
| Reviewer                                | `coverage.targetIds`, `referencePositions`, `continuityPairs`        | 1     | Item fails on a mismatch (`assetIds`, hashes and mode are set by code) |
| Reviewer                                | `subjectId`                                                          | 1     | Replaced only when not ID-shaped: a wrong ID is **accepted**           |
| Reviewer                                | `findings[].evidenceIds`                                             | 3     | **Accepted** unchecked, in the package and the app                     |

Reviewer `continuityPairs`: when the sender gives none, a whole-book review window takes
the saved manifest's pairs that name the pages shown, and the app resolves them against
its references (`src/lib/server/booklets/fills-v2.ts`). Any other review gets an empty
list.

Inputs: specialists see the full request; nothing is excerpted. The reviewer prompt
refers to `orderedPixelInputs`, which nothing supplies. A request over 256 KiB fails the
whole run; the app refuses it at registration first.

Free text that can misquote stored content: reviewer `expected`, `observed` and
`correction`; restated facts in descriptions and concepts.
