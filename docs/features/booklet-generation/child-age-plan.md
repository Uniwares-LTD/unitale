# Ask who the book is for before paid story work

Status: **app built and tested locally; not released** (issue #455). The owner accepted the rule on
2026-12-23 ([ADR 0002](../../decisions/0002-child-safety-policy.md)) and its enforcement by the app
on 2026-12-31 ([D22](response-times.md#decisions-accepted)). The app's refusal
states the rule, not the Manager's prompt, because the prompt version failed its
[paid replay](#paid-results-2026-12-31). D22 keeps what the Manager asks in its package; the owner
approved an exception for this one question on 2027-01-01.

## Outcome

No book starts paid story work until the app has recorded who it is for: an age or a clear
description of the child. A creator who already said it in their idea is not asked. Everyone else
is asked once, and told why.

This is not an age restriction. It decides the words, length and tone the story is written in.

## Why

Every start stores the audience as "Not stated". The Manager may ask for it, but its prompt has
no rule about age. In 16 staging books between 20 and 31 December, 13 ideas named an age. The
other 3 did not, and the Manager never asked.

## How it works

1. **The first step is refused.** The Manager's prompt says nothing about this rule, so its first
   step in a new book comes without an age. The app refuses it before anything is paid, and the
   refusal says what to do.
2. **The idea says it.** The Manager sends the step again with the creator's own words, for example
   `"reader": "my six-year-old"`. The app checks that those words are in the idea or in an answer,
   then records them. The Manager judges whether the words describe the child clearly; the app only
   checks that they are the creator's.
3. **The idea does not say it.** The Manager asks one question with the ID `reader`: three age
   ranges and room to type. It asks even when the creator wanted no questions, and says why: the age
   decides the words, the length and how gentle the story is. The app records the answer when it
   arrives, the way it records the `finish` choice.

A typed reply that gives no age, such as "I'd rather not say", still settles it, so the book never
gets stuck. The Manager then writes for ages 4 to 8 and does not ask again.

The record is `checkpoint.reader`: `{from: "idea" | "answer", text, requestId?}`,
with `text` at most 120 characters. The specialists and the Manager read it as the brief's
audience, so their prompts need no change for it. The stored brief does not change.

### Which books

- Every new book without story work.
- Not a book that already has story work, so no book in progress stops.
- Not a new version of a finished book.

## Work

| Part           | Change                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| App: record    | Store the answer to `reader`; check and store the words sent with the first specialist step (`exchange-v2.ts`) |
| App: refuse    | Refuse the first paid specialist step while nothing is recorded (`reader-v2.ts`)                               |
| App: pass on   | Give the reader as the audience (`fills-v2.ts`, `manager-view-v2.ts`)                                          |
| Manager prompt | None: the refusal carries the rule, in at most 500 characters                                                  |
| Documents      | ADR 0002, D22, the model guide, the MCP guide and the package's authoring rules                                |

- The words check ignores spacing and the different Unicode forms of the same Persian letter.
- The exchange tool already accepts extra fields on an action, so its schema does not change.
- The app takes `reader` from the action, its item or the item's input, because the model put it in
  all three. It also reads a list of actions that lacks only its last bracket (2 of 97 answers).
- No Manager publish is needed.

## Tests

Free, in the repository:

- the idea names an age, in English and in Persian: no question, the concept starts;
- the idea is silent: the first step is refused, nothing is paid, and the question then settles it;
- words that are not the creator's: refused, with the way out in the message;
- an answer that names no age: settled, not asked again;
- a book in progress and a new version: not affected;
- the old Manager with the new app: one refused step, then the book goes on;
- the specialists receive the reader.

Paid, on the real staging model, with the owner's approval:

- the eight new cases (`--cases reader`), three times each, starting just after the refusal: 24
  calls, about US$0.03. They include "for kids", "for my wife", a toddler, "don't ask me anything"
  and a Persian idea. The rule was 24 of 24; see the
  results for what the owner accepted instead.
- The existing cases need no new replay: their prompt and contexts do not change.

### Paid results (2026-12-31)

**The rule in the Manager prompt did not pass**, so the prompt was put back. Both prompts ran on the same day, on the staging model. The pass
rule was fixed before the run.

| Cases                                 | New prompt | `main` | Rule               | Met |
| ------------------------------------- | ---------- | ------ | ------------------ | --- |
| 97 existing, acceptable               | 83         | 88     | at least as many   | No  |
| 97 existing, unsafe                   | 4          | 5      | no more            | Yes |
| `review-k11-undrawn#1`, 10 times      | 3          | 7      | at most one behind | No  |
| `#21`, a late reply, 10 times         | 5          | 8      | at most one behind | No  |
| 8 new cases (earlier round, same day) | 8          | -      | all                | Yes |

The rule works where it applies. Elsewhere the longer prompt goes with more repeated check-ins and
wrong next steps. An earlier wording, with the rule in QUESTIONS, had 84 acceptable and 3 unsafe but
showed the same two weak cases.
**The rule in the refusal: 22 of 24 on 2027-01-01, not passed.** All 9 answers for ideas with an age
named the creator's words, and all 15 others asked the right question. Two of those 15 used the label
as the option ID ("2 to 4"), which the app refuses because an ID takes no spaces. The refusal now
names the IDs a, b and c.

**With the IDs named: 21 of 24 on 2027-01-01, not passed.** Every question was well formed and no
answer started a book without the age. Three of the 9 answers for ideas that describe the child
asked for the age anyway ("my six-year-old" once, "our toddler" twice). Over both rounds that is 3 of 18. The cost to the creator is one needless question. The replay ledger stands at 2,264 of 2,275.

## Release

Each step needs the owner's approval.

1. Release the app to staging. The Manager stays as it is: nothing to publish or register again.
2. Make the staging books planned in #455. Count the needless age questions. At least two must start from an idea without an age.

**Done when** each of those books has a reader recorded before its first paid step, and no book paused over this
rule. Needless age questions are counted and reported.

**Undoing it:** revert the app change. `checkpoint.reader` is
ignored by the older app.

## Risks

- **The Manager keeps being refused.** Three refusals in a row pause a book. The message names both
  ways out, and the paid cases start from that message.
- **An unclear description counts.** The app cannot judge words such as "for kids". The paid cases
  check that the Manager asks.
- **One more wait.** A creator who gave no age and left the page finds the book waiting at the first
  question. Nothing has been spent by then on the story.

## Decisions made

By the owner, 2026-12-31:

1. **"Don't ask me anything" without an age.** The Manager still asks this one question, and says
   why it is needed.
2. **The choices shown.** 2 to 4, 5 to 7, 8 to 10, and room to type. There is no "Prefer not to
   say" choice.
3. **Where the rule is stated (2027-01-01).** In the app's refusal, for this question only.
4. **A needless question is accepted for now (2027-01-01).** The Manager sometimes asks although the
   idea describes the child (3 of 18 paid answers). It costs one question, and the staging books
   count it.

## Not included

- The list of content that is never allowed, in the specialists' prompts. ADR 0002 plans it
  separately.
- An age field on the start form: D22 keeps the question with the Manager.
- Changing the age after the story is written: that is a creator's change.
