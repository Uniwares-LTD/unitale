# The child's age before paid story work

Status: **live on staging since 2027-01-01** (issue #455, PR #460, promotion #461). No real book has
been made on it yet.

## Rule

A new book starts no paid story work until the app has recorded who it is for: the creator's own
words for the child's age or a clear description of the child, or their answer to the age question.
It is not an age restriction. It decides the words, length and tone of the story. The policy is
[ADR 0002](../../decisions/0002-child-safety-policy.md); who enforces it is
[D22](response-times.md#decisions-accepted).

Before this, 3 of 16 staging books (20 to 31 December 2026) started from an idea without an age, and
the Manager never asked.

## How it works

1. **The app refuses the first service step** of a new book while nothing is recorded, before
   anything is paid. The refusal is the only place the Manager learns the rule.
2. **The idea says it:** the Manager sends the step again with the creator's exact words, for example
   `"reader": "my six-year-old"`. The app checks that the words are in the idea or an answer; the
   Manager judges whether they describe the child.
3. **The idea does not say it:** the Manager asks one question with the ID `reader`: 2 to 4, 5 to 7,
   8 to 10, or typed. It asks even when the creator wanted no questions, and says why.

A typed reply without an age settles it too, and means ages 4 to 8. Books that already have story
work and new versions of finished books are not affected.

The record is `checkpoint.reader` ([model](model.md)). The Manager and the specialists read it as the
brief's audience; the stored brief does not change. The code is `src/lib/server/booklets/reader-v2.ts`,
called from `exchange-v2.ts`. A refusal holds at most 500 characters, and a test checks that this one
arrives whole.

## Owner decisions

1. The Manager asks this one question even after "don't ask me anything", and says why (2026-12-31).
2. There is no "Prefer not to say" choice (2026-12-31).
3. The app's refusal states the rule, for this question only (2027-01-01).
4. A needless age question is accepted for now (2027-01-01).

## Paid replays

On the staging model, `gpt-6-luna`; the ledger stands at 2,264 of 2,275 calls.

| What was tried                                     | Result                                                                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| The rule in the Manager prompt                     | The 8 new cases passed, but the 97 existing cases fell to 83 acceptable against 88 for the live prompt the same day. Dropped |
| The rule in the refusal, first wording             | 22 of 24; two questions used an option ID with spaces, which the app refuses                                                 |
| The rule in the refusal, with the IDs named (live) | 21 of 24; three asked although the idea described the child                                                                  |

No answer in the two refusal rounds started a story without the age. Repeat them with
`decide-score.mjs --cases reader`, with the owner's approval.

## Still to do

Five staging books: at least two from an idea without an age, and at least two with a creator's
change. Each must have a reader recorded before its first paid step, and none may pause over this
rule. Count the needless age questions.

To undo it, revert the app change; the older app ignores `checkpoint.reader`.
