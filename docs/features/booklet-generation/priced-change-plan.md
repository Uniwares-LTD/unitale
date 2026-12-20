# Priced changes the Manager proposes (G21)

Status: **draft plan, not implemented** (2026-12-20, issue #64). The owner agreed to the
direction on 2026-12-20 ("I agree" to "the Manager proposes the change, the app prices it").
The owner accepted both recommended decisions on 2026-12-20 (decisions 1 and 2 below). This plan sits outside the frozen
[responsiveness plan](responsiveness-plan.md).

## Outcome

When a creator types a change to work the book has already shown or accepted, the change
is priced and confirmed before anything is revised, wherever they typed it. Today this only
happens in one case, at an open question that shows an artifact with no option selected
([G21](package-review.md)). Typed anywhere else, the text goes to the Manager as a plain
answer, and the Manager may not revise anything accepted. Either the change is silently
not made, or open work changes for free. Under this plan the Manager reads the text, and
when it asks for a change it proposes that change to the creator. The app derives the
scope from the proposal, prices it under the [R06 gates](prd.md#r06--revision-gates) and
shows the price. The revision runs only after the creator confirms.

## Scope

- In scope:
  - a new turn part through which the Manager proposes a change;
  - the app's checks, scope and price for that part;
  - the book page's proposal card (price, confirm, decline);
  - confirming starts the existing paid revision;
  - the Manager prompt and corpus cases;
  - the docs listed under [Documentation](#documentation).
- In scope (decision 1, accepted 2026-12-20): retire the book page's own pricing of
  typed text, so that every typed change goes through the Manager.
- Out of scope:
  - changes on a finished book: those stay with the page edit and new version, and G23 is
    separate;
  - new categories, allowances or prices;
  - the style gallery (its own issue after QA);
  - Manager-side prices: the Manager never writes a price, a category or a subject list
    (D22, and "the model is never the source of a value the app knows").

## Acceptance

- [ ] A change typed in any of the four gap cases is shown as a proposal with its price:
  - with an option selected;
  - inside a batch of questions;
  - after the question expired;
  - at a question that shows nothing revisable.
- [ ] Before the creator confirms, no revision is made and no credit or allowance is spent.
- [ ] The price comes from `quoteRevision` on the book as it stands. A change the order's
      package already includes shows as included, and one needing credits shows the credits
      and the balance. When credits are short, the card offers Get credits and Don't change,
      and the composer stays usable.
- [ ] Confirming starts the same revision a book-page quote starts today: the same
      category, subjects, allowance use and lock checks. The Manager then sees
      `humanInteraction.change` and revises with the creator's text as feedback.
- [ ] Declining continues the book without a change. Nothing is consumed and the Manager
      does not ask the same proposal again (the G25 guard applies to it).
- [ ] A proposal the app cannot price is refused to the Manager with a reason it can pass on
      in the book's language: a locked category, no allowance, or a target that is not shown or
      not saved. An unclear target is resolved by the Manager asking which one; the app does not
      guess.
- [ ] Text that is an ordinary answer (a name, a preference for open work) is still answered
      for free, with no proposal.
- [ ] The paid replay of the Manager on the new corpus cases proposes in each change case
      and answers in each plain-answer case.
- [ ] A real journey on staging confirms one included change and declines one. This also
      closes C7, G7 and G9 if that journey reaches them.

## Approach

### Design commitments

1. **The Manager asks; the app prices.** The proposal is a `request_human` turn part
   `{type:"change", id, targets:[artifact IDs], summary}`. `summary` is one sentence in the
   book's language saying what will change. The Manager writes nothing else: the app
   derives the category and subjects from `targets` with the rules `changeScope` uses today
   (`application.ts`), and it adds the revisions, the hashes and the price.
2. **One price path.** The card uses the existing `quote-revision` and `start-revision`
   commands and `useQuestionChange`. Its scope comes from the proposal part, not from the
   question the creator typed at. Confirming sends `start-revision` with `question` set to
   the proposal turn, so the existing route handles the rest: the waiting Run ends, the
   change is priced again on the book as that Run left it, and the revision Run starts.
3. **Declining is an answer.** The card's Don't change sends a plain reply to the proposal
   turn, which needs no new command. The proposal part has fixed options `confirm` and
   `decline`, which the app adds and labels in the book's language from the page's
   dictionary, so the Manager does not write them.
4. **Free text stays free.** The `reply` action keeps accepting typed text without a quote.
   Only a confirmed proposal or a book-page quote can start a revision.

### Checkpoints

1. **Contract and guard** (app only, no package change yet).
   - `turn-contract.ts`: the `change` part schema. At most one per turn, with no other
     question beside it.
   - `guard-v2.ts`: check the proposal at `request_human`:
     - its targets are in the index, saved and of one category;
     - the category's gate is open and the order has an allowance or a price;
     - the book has no manifest.
       Otherwise refuse with one of the reasons `change-locked`, `change-not-offered` or
       `change-target`. The answered-proposal guard (rule D) keys on the part `id`.
   - The conversation's `change` scope is read from an open proposal turn; `changeScope`
     keeps the rest of its rules.
   - Decision 2 (accepted 2026-12-20), switched on only after the checkpoint 3 replay shows no refused legitimate repairs: refuse `service` with `intent:"revise"` on an accepted
     artifact when no `humanInteraction.change` is present and no confirmed finding names
     it. This closes the free-revision side of G21 in code, not only in the prompt.
   - Tests: module tests for the schema and guard, and account tests for confirm, decline,
     short credits and a lock that closes between proposal and confirmation.
2. **Book page.**
   - A proposal turn renders the summary, the targets' labels and the
     `QuestionChangeQuote` card, quoted as soon as the turn opens.
   - Confirm and Don't change use existing strings and primitives; any new string goes
     through the typed catalog.
   - The character and place picker still applies when a reference proposal names several
     subjects.
   - Checks: the `build-ui` checks, LTR and RTL, and the leave guard while a start is
     pending.
3. **Package.**
   - The Manager prompt (both decide nodes): when an answer's text asks to change shown or
     accepted work and `humanInteraction.change` is absent, propose it with a `change` part
     instead of revising it or ignoring it. Answer plain text as today. Pass a refusal
     reason on to the creator.
   - Manifest pins and the prompt cap.
   - Corpus: one `view: true` case per gap case, plus two plain-answer cases.
   - Replay: a dry run first, then a paid replay of about 12 calls. The ledger stands at
     850 of 900, so this fits.
4. **Retire the book page's pre-quote** (decision 1).
   - `book-conversation.tsx` stops calling `changing.review` on typed text. All typed text
     is sent, and the Manager proposes.
   - Remove the derived scope from `changeScope` callers, or leave only what the proposal
     card needs.
5. **Docs, review, release.**
   - Update the docs below, run two reviews, then one release.
   - Sync Dify; the owner then re-registers and re-provisions.
   - Run a browser check on staging, then the real journey from the acceptance list.

### Documentation

- PRD R06 paragraph: a typed change is priced once the Manager proposes it.
- [model.md](model.md), its JSON example and both Mermaid versions (the new turn part),
  then `docs:booklet-model` and `check:docs`.
- [contracts.md](contracts.md), [workflow-design.md](workflow-design.md) and the package
  README authoring rules.
- [package-review.md](package-review.md): G21 moves to released, and C7, G7 and G9 move if
  they are verified.
- [implementation-plan.md](../../implementation-plan.md).

## Validation

- `npm run test:booklet-modules`, booklet-compat (with `BOOKLET_PYTHON`), unit tests, `tsc`,
  eslint and prettier on changed files, and the docs checks.
- The account suites through the lock script: exchange, loop, application, mcp and
  auto-continue.
- Corpus rescoring at no cost, then the paid replay.
- A staging browser check, then one real journey.

## Open questions and limits

1. _Accepted 2026-12-20:_ retire the book page's own pricing of typed text (checkpoint 4) so there
   is one route? The benefit is one behaviour everywhere, and a plain answer at a checkpoint
   is no longer priced by mistake. The cost is about one Manager exchange (around 4 s at the
   journey 5 median) before the price shows. **Recommended: yes.**
2. _Accepted 2026-12-20:_ also enforce "no free revision of accepted work" in the guard? It makes
   the rule hold even when the prompt is ignored. The risk is refusing a genuine repair: the
   rule allows confirmed findings, but a repair outside the findings would pause.
   **Recommended: yes, after the replay shows no refusals of legitimate repairs.**
3. Limit: the Manager judges whether text is a change, so a misjudged plain answer adds one
   proposal the creator declines, and a missed change is answered as a plain answer. The
   replay measures both.
4. Limit: a price can change between the proposal and the confirmation, for example when an
   allowance is used elsewhere. The existing re-quote on start refuses it with "The price of
   this change is different now", and the card prices it again.
