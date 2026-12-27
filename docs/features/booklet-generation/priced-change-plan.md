# Priced changes the Manager proposes (G21)

Status: **implemented locally, not released** (2026-12-20, issue #256; planned under #64).
Checkpoints 1, 2 and 4 and the local part of 3 are built; decision 2 is built and off
(`reviseNeedsChange`). The paid replay, the Dify sync and the staging journey remain. On 2026-12-20 the owner
agreed that the Manager proposes a typed change and the app prices it, and accepted both
decisions below. This plan sits outside the frozen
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
- In scope (decision 1): retire the book page's own pricing of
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
      and the balance. When credits are short, the card offers Get credits and Cancel,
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
   derives the category and subjects from `targets` with the category rules `changeScope`
   uses today (`application.ts`), and it adds the revisions, the hashes and the price.
2. **One price path.** The card uses the existing `quote-revision` and `start-revision`
   commands and `useQuestionChange`. Its scope comes from the proposal part, not from the
   question the creator typed at. Confirming sends `start-revision` with `question` set to
   the proposal turn, so the existing route handles the rest: the waiting Run ends, the
   change is priced again on the book as that Run left it, and the revision Run starts.
3. **Declining is an answer.** The card's Cancel sends a plain reply to the proposal
   turn, which needs no new command. The proposal part has fixed options `confirm` and
   `decline`, which the app adds and labels in the book's language from the page's
   dictionary, so the Manager does not write them.
4. **Free text stays free.** The `reply` action keeps accepting typed text without a quote.
   At a question, only a confirmed proposal can start a revision; Book details and the page
   edit keep their own quotes.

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
   - `changeScope` is rewritten to read the open proposal part: its targets give the
     category and subjects, and its gate and lock checks stay. The path that derives a scope
     from the artifacts any question shows is deleted in checkpoint 4.
   - Decision 2: refuse `service` with `intent:"revise"` on an accepted artifact when no
     `humanInteraction.change` is present and no confirmed finding names it. This closes the
     free-revision side of G21 in code, not only in the prompt.
     - It is built here but switched on only after the checkpoint 3 replay shows that it
       refuses no legitimate repair.
   - Tests: module tests for the schema and guard, and account tests for confirm, decline,
     short credits and a lock that closes between proposal and confirmation.
2. **Book page.**
   - A proposal turn renders the summary, the targets' labels and the
     `QuestionChangeQuote` card, quoted as soon as the turn opens.
   - The card's Confirm and Cancel use the existing strings and primitives; any new string goes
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
   - Delete the artifact-derived path in `changeScope` (see checkpoint 1).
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

## Decisions and limits

1. Decision 1 (accepted 2026-12-20): the book page stops pricing typed text itself
   (checkpoint 4), so there is one route. Everything behaves the same way, and a plain
   answer at a checkpoint is no longer priced by mistake. The cost is about one Manager
   exchange (around 4 s at the journey 5 median) before the price shows.
2. Decision 2 (accepted 2026-12-20): the guard enforces "no free revision of accepted work",
   so the rule holds even when the prompt is ignored. The risk is refusing a genuine repair:
   the rule allows confirmed findings, but a repair outside them would pause. That is why it
   is switched on only after the replay.
3. Limit: the Manager judges whether text is a change, so a misjudged plain answer adds one
   proposal the creator declines, and a missed change is answered as a plain answer. The
   replay measures both.
4. Limit: a price can change between the proposal and the confirmation, for example when an
   allowance is used elsewhere. The existing re-quote on start refuses it with "The price of
   this change is different now", and the card prices it again.
5. Open, for review (found 2026-12-20, predates this plan): when the waiting Run does not end
   within about 25 s of Confirm, the start returns "Your change is saved. It starts when the
   current step ends. Try again." The confirmation is already sent, so the turn is no longer
   open and the reply dock, keyed on the open turn (`book-conversation.tsx`), remounts. The
   card's message and its retry are lost, and the page shows the change queued with no way
   to try again from the book page. The earlier typed-text quote had the same gap. A fix keeps
   the change state above the dock; it is left for review rather than built here.
6. Built 2026-12-25 from the owner decision of 2026-12-23 (#309): the card says what the
   change redoes, what stays and what locks next, from the app's saved work; typed text
   after a lock is an ordinary answer with a hint about a new paid version; each checkpoint
   says what locks. It follows what cites what, so it is the expected work, not a limit on
   it.
7. Built 2026-12-25 from the owner decisions of 2026-12-23 and 2026-12-25 (#309): each
   confirmed change brings its own calls, 8 text and 2 image for each item it redoes, counted
   by the app when the change starts ([model](model.md)). The price does not change. The two
   numbers are estimates from today's limits, one more try for a picture and four reviewed
   tries at a text, to be corrected from real use. A page's drawing instructions and picture
   reviews together, or a story with several documents, can need more than 8 text calls; the
   rest comes from what the book has left.
