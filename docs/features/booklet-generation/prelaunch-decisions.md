# Pre-launch decisions for the booklet MVP

- Status: accepted
- Date: 2026-12-03
- Decided by: Sina, with the stated principle of acceptable quality at balanced effort

This record holds the decisions taken on issues #41, #59 and Uniwares-LTD/unibase#86.
It records decisions only. None of them is implemented by this document, and none
authorizes a deployment, a Dify change, a migration, a published package or AI spending.

## Creator journey (#41, section 3)

| Item                              | Decision                                                                                                                                                               | When                         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `T1` book title                   | Use the approved outline's story title. Fall back to the idea text until one exists.                                                                                   | Before launch                |
| `L1` phone Library frame          | `/books` uses the full app header with account, credits and language.                                                                                                  | Before launch                |
| Page edit and new version at once | Block one while the other is in progress. Only the latest finished version can be edited or start a new version.                                                       | Before launch                |
| `U2` Back with a dialog open      | Back closes the Reader or Book details dialog.                                                                                                                         | Before launch                |
| `R4` landscape phone Book View    | Hide the header and footer on short landscape screens, with a tap to show them. No new layout.                                                                         | Before launch                |
| `L4` Library status               | Book cards distinguish "needs your answer" from "working".                                                                                                             | Before launch                |
| `R3` whole-book PDF               | Deferred. Per-picture downloads remain.                                                                                                                                | After launch                 |
| Tier 2 extras                     | The 3D mascot and the photo and voice composer buttons are deferred. Sync the accepted dark-mode border tokens back to `unitale-design`.                               | After launch / before launch |
| Unpaid new version after a reload | Not needed now. Behaviour stays as it is.                                                                                                                              | Not planned                  |
| Stale prototype status line       | Open. [The re-edit prototype document](../book-reedit-prototype.md) still says "local prototype only", although the work is on `main`. It needs new wording from Sina. | Open                         |

Dify Manager prompt alignment is a live check on staging, not a decision. It stays open on #41.

## Packages, revisions and credits (#41, section 2)

- The number of launch packages, their sizes and their prices are not decided. Issue #64
  proposes them.
- Only the latest finished version can start a new version.
- A failed production keeps its charge until an administrator refunds it, and a retry
  never charges twice. This is the existing [R12 rule](prd.md#r12--consumption); manual
  refund is enough for launch.
- Any first-book offer is given as bonus credits, with no special first-book logic.

Starting revision values, accepted for now and to be replaced by the result of #64:

| Stage                 | Included          | Extra price                         |
| --------------------- | ----------------- | ----------------------------------- |
| Story                 | 2 revision rounds | 1 credit per round                  |
| Style                 | 1 change          | 2 credits per affected style sample |
| Character or location | 1 change each     | 2 credits per reference image       |
| Page                  | 3 page edits      | 2 credits per page                  |

The extra prices assume one credit is worth about US$0.05. That figure comes from the
example credit pack in the [payments guide](../../payments.md) and is not a decision.
These numbers are administrator values to enter in a package. They are not code defaults,
and the [R01 rule](prd.md#r01--configurable-creation) of no predefined launch packages stands.

## Real and Fake test modes (#59, D1–D12)

Issue #59's decision card proposed D1–D12. The rows in bold differ from its
recommendations. D8 and D12 include changes made after the code check below.

| ID      | Decision                                                                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1**  | **Keep the Manager's real `decide` call for now.** Replacing it with fixed rules is revisited only if its measured cost matters.                                                                                                                                                                                                                                          |
| **D2**  | Not needed, because D1 keeps the real call.                                                                                                                                                                                                                                                                                                                               |
| D3      | Real creative calls and real picture edits may use placeholders as references. Placeholders never go to the Reviewer.                                                                                                                                                                                                                                                     |
| **D4**  | **A missing setting means Real/Real**, which is today's behaviour. Staging does not pause for a missing setting. The card's pause while the new Manager is re-registered still applies.                                                                                                                                                                                   |
| D5      | Production ignores a saved Fake setting, uses Real and warns administrators.                                                                                                                                                                                                                                                                                              |
| D6      | Any active administrator can change the switches.                                                                                                                                                                                                                                                                                                                         |
| D7      | The Fake warning shows at the top of `/admin/booklets`.                                                                                                                                                                                                                                                                                                                   |
| **D8**  | **A part with no mode record counts as Real.** A book version counts as containing fake work once any fake part was used in it, permanently, and a new version started from it inherits that. No rule restricts real reviews of older pictures. Books made before mode records exist are not acceptance or cost evidence on an environment that has run `DIFY_MODE=fake`. |
| D9      | A review that includes both real and fake pictures gets one synthetic pass for the whole call.                                                                                                                                                                                                                                                                            |
| D10     | Placeholder download names start with `TEST-`.                                                                                                                                                                                                                                                                                                                            |
| D11     | The Manager's internal counts and timing may differ in Fake. Customer credits, charges and limits stay identical.                                                                                                                                                                                                                                                         |
| **D12** | **No rollback block is built.** Mode records are stored in their own collection, apart from existing records, so that an older release can still open every book. The limit is noted in the staging runbook.                                                                                                                                                              |

### Consequences

- **A fully fake book still pays for the Manager's text calls.** Issue #59's acceptance
  line "no text or image provider calls" must be reworded to cover specialist and image
  calls only. The Manager's cost per book has not been measured.
- **The real Manager is exercised in every test book.** This covers the part with the
  most staging risk. It also means the fixed fake text must be plausible enough for the
  Manager to accept. The existing limit of 64 actions per Run bounds a book that does not converge.
- **The test-only proof PR (PR 0 on the card) is no longer needed.**
- **A new Manager version is still needed**, so that it uses the app's fake result
  where it would otherwise call a specialist.
- **Fake labels can disappear after a rollback on staging.** An older release shows fake
  parts without their badge. Placeholder pictures stay visibly marked. Production never
  holds fake records.
- **Books with fake parts are not evidence** for staging acceptance (#21, checkpoint 12)
  or for cost measurement (#64). The D8 version flag identifies them.

### Checked against the code at `12e88c8`

- `decide` is a model node inside the Manager workflow
  ([workflow.yaml](workflow-package/manager/workflow.yaml)), separate from the
  `app-begin_work` tool call that the app approves. D1 therefore needs no app change.
- Work, production, revision, assessment and acceptance records are validated with strict
  schemas ([documents-v2.ts](../../../src/lib/server/booklets/documents-v2.ts)), which
  reject unknown fields. A mode field added to any of them would make an older release
  reject the record. This is why D12 keeps mode records in their own collection.
- Booklet settings are rows keyed by identifier
  ([settings.ts](../../../src/lib/server/booklets/settings.ts)), and a missing row
  already reads as "not set". A new switches row is invisible to an older release, and D4 fits.
- Several configuration readers treat a missing `APP_ENV` as `local`. The Fake check
  must read the original value, as the decision card says.
- `DIFY_MODE=fake` is accepted in every environment
  ([dify.ts](../../../src/lib/config/dify.ts)), so an existing book with no mode record
  is not proven Real. This is why D8 excludes older books from evidence.

Not checked: D3, D5, D6, D7 and D9–D11, which are accepted from the decision card
without a code check; whether an older release really opens every book under D12; how
the Manager behaves with fixed fake text; the live Dify versions; and the staging
settings. Of the creator-journey items, only `T1` and `L1` were located in the code.
No tests were run.

### Alternatives considered

- **D1, fixed rules inside the Manager:** meets "no provider calls", but it was unproven,
  needed a proof PR first, and would test a different Manager from the real one.
- **D4, Fake/Fake when the setting is missing:** safer against accidental spending, but
  it pauses booklet AI on staging until the new Manager is ready.
- **D8, tracking fake influence across reused work:** more exact, but it risked stopping
  Real/Real books and protects only staging evidence.
- **D12, a tested rollback block:** stronger, but it needs shared deployment work in
  Unibase first for a risk that exists only on local and staging.

## Cancelled page requests (unibase#86)

Option A is accepted: record a cancelled page-data request as a separate
`request-cancelled` event with status `499`, not as a `500`. The fix is made in Unibase
and reaches Unitale through the normal template update.
