# Pre-launch decisions for the booklet MVP

- Status: accepted
- Date: 2026-12-03
- Decided by: Sina, with the stated principle of acceptable quality at balanced effort

This record holds the decisions taken on issues #41, #59 and Uniwares-LTD/unibase#86.
It records decisions only. None of them is implemented by this document, and none
authorizes a deployment, a Dify change, a migration, a published package or AI spending.

## Creator journey (#41, section 3)

| Item                              | Decision                                                                                                                                                                                          | When          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `T1` book title                   | Use the approved outline's story title. Fall back to the idea text until one exists.                                                                                                              | Before launch |
| `L1` phone Library frame          | `/books` uses the full app header with account, credits and language.                                                                                                                             | Before launch |
| Page edit and new version at once | Block one while the other is in progress. Only the latest finished version can be edited or start a new version.                                                                                  | Before launch |
| `U2` Back with a dialog open      | Back closes the Reader or Book details dialog.                                                                                                                                                    | Before launch |
| `R4` landscape phone Book View    | Hide the header and footer on short landscape screens, with a tap to show them. No new layout.                                                                                                    | Before launch |
| `L4` Library status               | Book cards distinguish "needs your answer" from "working".                                                                                                                                        | Before launch |
| `R3` whole-book PDF               | Deferred past launch, not removed. The [R13 requirement](prd.md#r13--delivery) stands, and the PDF remains task T23 in the [delivery plan](implementation-plan.md). Per-picture downloads remain. | After launch  |
| Tier 2 extras                     | The 3D mascot and the photo and voice composer buttons are deferred.                                                                                                                              | After launch  |
| Dark-mode border tokens           | Sync the accepted tokens back to `unitale-design`.                                                                                                                                                | Before launch |
| Unpaid new version after a reload | Not needed now. Behaviour stays as it is.                                                                                                                                                         | Not planned   |
| Stale prototype status line       | [The re-edit prototype document](../book-reedit-prototype.md) now says the work is on `main` and approved for staging testing, and not approved for production without sign-off.                  | Done          |

Dify Manager prompt alignment is a live check on staging, not a decision. It stays open on #41.

## Packages, revisions and credits (#41, section 2)

- The number of launch packages, their sizes, their prices and the price of a new version
  are not decided. Issue #64 proposes them.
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

The [re-edit prototype document](../book-reedit-prototype.md) lists four "Decisions for
Sina". This record answers the first (the table above) and the third (latest version
only). The second, the new-version price, waits on #64, and the fourth stays open. The
placeholder allowances in that document are fixture numbers, not the accepted values.

## Real and Fake test modes (#59, D1–D12)

Issue #59's decision card proposed D1–D12. The four rows in bold differ from its
recommendations. The code check behind D8 and D12 is in the
[decision comment on #59](https://github.com/Uniwares-LTD/unitale/issues/59#issuecomment-7368049778).

| ID      | Decision                                                                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1**  | **Keep the Manager's real `decide` call for now.** Replacing it with fixed rules is revisited only if its measured cost matters.                                                                                                                                                                                                                                          |
| D2      | Not needed, because D1 keeps the real call.                                                                                                                                                                                                                                                                                                                               |
| D3      | Real creative calls and real picture edits may use placeholders as references. Placeholders never go to the Reviewer.                                                                                                                                                                                                                                                     |
| **D4**  | **A missing setting means Real/Real**, which is today's behaviour. Staging does not pause for a missing setting. The card's pause while the new Manager is re-registered still applies.                                                                                                                                                                                   |
| D5      | Production ignores a saved Fake setting, uses Real and warns administrators.                                                                                                                                                                                                                                                                                              |
| D6      | Any active administrator can change the switches.                                                                                                                                                                                                                                                                                                                         |
| D7      | The Fake warning shows at the top of `/admin/booklets`.                                                                                                                                                                                                                                                                                                                   |
| **D8**  | **A part with no mode record counts as Real.** A book version counts as containing fake work once any fake part was used in it, permanently, and a new version started from it inherits that. No rule restricts real reviews of older pictures. Books made before mode records exist are not acceptance or cost evidence on an environment that has run `DIFY_MODE=fake`. |
| D9      | A review that includes both real and fake pictures gets one synthetic pass for the whole call.                                                                                                                                                                                                                                                                            |
| D10     | Placeholder download names start with `TEST-`.                                                                                                                                                                                                                                                                                                                            |
| D11     | The Manager's internal counts and timing may differ in Fake. Customer credits, charges and limits stay identical.                                                                                                                                                                                                                                                         |
| **D12** | **No rollback block is built.** Mode records go in their own collection, apart from existing records, with the aim that an older release still opens every book. This is not yet verified. The limit is to be noted in the staging runbook.                                                                                                                               |

### Consequences

- **A fully fake book still pays for the Manager's text calls.** Issue #59's acceptance
  line was reworded to "no specialist or image provider calls". The Manager's cost per
  book has not been measured.
- **The real Manager is exercised in every test book.** This covers the part with the
  most staging risk. It also means the fixed fake text must be plausible enough for the
  Manager to accept. The existing limit of 64 actions per Run bounds a book that does not converge.
- **The test-only proof PR (PR 0 on the card) is no longer needed.**
- **A new Manager version is still needed**, so that it uses the app's fake result
  where it would otherwise call a specialist.
- **Fake labels can disappear after a rollback on staging.** An older release shows fake
  parts without their badge. Placeholder pictures stay visibly marked. Production is
  meant never to use Fake (D5).
- **Books with fake parts are not evidence** for staging acceptance (#21, checkpoint 12)
  or for cost measurement (#64). The D8 version flag identifies them.

### Constraints behind D8 and D12

- **Stored records reject unknown fields.** Work, assessment and acceptance records use
  strict schemas in [documents-v2.ts](../../../src/lib/server/booklets/documents-v2.ts),
  and production and revision records inherit them from
  [documents.ts](../../../src/lib/server/booklets/documents.ts). A mode field added to
  any of them would make an older release reject the record, so D12 keeps mode records
  in their own collection.
- **`DIFY_MODE=fake` is accepted in every environment**
  ([dify.ts](../../../src/lib/config/dify.ts)). An existing book with no mode record is
  therefore not proven Real, so D8 excludes older books from evidence.
- **Several configuration readers treat a missing `APP_ENV` as `local`.** The Fake check
  must read the original value.

D3, D5–D7 and D9–D11 are accepted from the decision card without a code check. How the
Manager behaves with fixed fake text, the live Dify versions and the staging settings
are not verified.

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

## Finishing as is at the book-limit pause

Accepted by the owner on 2026-12-22, after a Fable review of the code and workflows. A
staging book used all 80 of its text calls while a late change was still being reviewed.
It could not be finished, because one description the Manager had used for pictures was
never reviewed. The page could only say "Contact us to carry on".

**Decision.** At the book-limit pause (`production_usage_bound_reached` or
`manager_turn_bound_reached`), the book's owner can choose **Finish with what's done**.
The book is finished on its accepted manifest, with no Run, no paid call and no charge.
A pause the Manager chose itself after the book used all its text calls is the same
pause: on staging the Manager paused with its own reason, and Continue would only pause
again, spending a Manager turn each time. The page shows the book-limit message for it.

- **When it is offered:** the book is unfinished and not expired. Its newest Run ended at
  the book limit, and no Run or saved step is still to run. The manifest is accepted,
  covers every purchased page, and is newer than the one the book was last finished with.
  No paid work is unresolved. The page asks the server, and the server checks again when
  the button is pressed.
- **What it accepts:** the completion walk is the Manager's own, with one exception. A
  source may be the current, unaccepted revision of work the reader never shows, such as
  a description or a picture spec. The manifest, layout and page pictures must be
  accepted. Work replaced since it was used is still refused.
- **The whole-book review is not skipped.** Accepting the manifest already required the
  review of every page of it (the guard's `wholeBookPass`).
- **No fallback to older accepted revisions.** The pictures were made from the newer
  text, so a fallback would record a history that never happened.
- **What is recorded:** `lifecycleState: completed` and `currentManifestRevisionId`, as a
  normal completion. The production also gets `completedAsIs {at, unreviewed[]}`, for
  audit only and not shown to anyone. No acceptance, work, usage or charge record is
  written.
- **A finished book reopened by a paid change:** finishing is refused until the change
  produces a newer accepted manifest, so the paid change is never dropped.
- **Who:** the book's owner, from the pause message. It costs nothing and ends further
  work; a new paid version can still change the book. Administration has no booklet
  actions today.

This amends [PRD R10](prd.md): a completion over unaccepted work is refused, except
this one case. D22 holds, because this is a creator command like Continue, not a question
the Manager asks.

### Alternatives considered

- **Raise the book's limit from Administration:** finishes books that have no accepted
  manifest too, but it spends provider money and needs a new admin action and a model
  field. It is kept as the support fallback.
- **A paid change brings its own allowance:** a pricing and consent change that belongs
  with the change-checkpoint review (#309).
