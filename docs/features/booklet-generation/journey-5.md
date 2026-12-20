# Issue #64: real journey 5 on staging, "The Fox and the Lantern" (2026-12-20)

The fifth of the owner's 8 real journeys. It was made with `scripts/staging/journey.mjs` through the Dify Manager (package 0.6.0) on staging. Production id: `247a262765aaed546799e19d769aaaff844ec9cc4c29b7eb0a0c80dace4785c0`. Journeys 1 to 4 are in [journeys-1-4.md](journeys-1-4.md).

Times are UTC. Figures are those of the session record; nothing else is claimed.

## What was tested

- Manager 0.6.0: part 1 with the prompt as first published, after its paid replay (71 calls, 69 acceptable, 0 unsafe, 0 answers the app would refuse); part 2 with the journey-5 prompt revision, replayed on its five checkpoint cases (48 calls, ledger 850 of 900).
- The checkpoints (story, style, characters), several pictures in one decision (K11) and page references (K10), and picture sizes (G18).

## Timeline

### Part 1: Manager 0.6.0, before the fix

- The concept, outline, cast and manuscript were written and reviewed in about 90 s, with no refusals.
- The story checkpoint was asked five times: twice at 11:57, then at 12:45:52, 12:46:05 and 12:46:34. The later asks came after style work, with the answers recorded and acted on. The finish option was worded "Finish the book here".
- The style sample was drawn (43 s) and reviewed. Then the Manager paused itself: its prompt asked for 2 to 3 style samples and the staging package gives one.
- The journey script also sat for 43 minutes, because it answered each question wording only once.

### Fixes

- **G25, released in `673d84ce`** (PR #249, promotion #250, no migration). The app guard refuses a `request_human` that (A) repeats the question just answered, (C) repeats an answered turn exactly, or (D) asks an answered question id again with the same options and the same work shown. Answered entries carry the question id and hidden hashes.
- **Prompt, inside 0.6.0.** Fixed checkpoint ids `story`, `style` and `characters`. A single style sample is shown as an image with a checkpoint question. The options are "Looks good, continue" and "Make the rest without asking me", in the book's language. The reply is tied to the answered interaction.
- **Journey script.** It answers a repeated wording after 30 s and resumes at an open question.

### Part 2: after the release

Resumed at 14:10 and finished at 14:20:41.

- One Manager run of 442 s, 40 exchanges, median exchange 4.0 s.
- The style checkpoint showed the single sample with "Does this visual direction look right?". The characters checkpoint showed both references. Each was asked once. The story checkpoint was not asked again.
- Two refusals, each corrected in the next decision: one immediate repeat of the style question (the G25 guard) and one whole-book review sent before the manifest was saved.
- Pictures: the character references were one prepare of two. The cover and pages 1 to 3 were one prepare of four, citing the style, the layout and both character references (K10, K11). Page 4 was one prepare. One page composition returned no proposals and was retried.
- No typed change, no "finish" choice and no step limit.

### Browser check

The cover and four pages were opened and the fox was consistent. Pictures were served as WebP at `w=1080`, 75 to 160 KB, with `Cache-Control: private, max-age=31536000, immutable` and a `srcset` (G18).

## Findings

| Finding                                                                | Fix                                                        |
| ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| The story checkpoint was asked five times                              | G25 guard (A, C, D) and the prompt's fixed checkpoint ids  |
| The Manager paused for 2 to 3 style samples that the package never has | The prompt shows a single sample as a checkpoint question  |
| The script waited 43 minutes on a repeated wording                     | It answers a repeat after 30 s and resumes at an open item |

## Verified and not verified

Verified on a real book: G25, K10, K11 (one prepare of four pictures citing style, layout and both character references), G18 in a browser, and Manager 0.6.0 finishing a book with no refusal of the kinds C5, C6 and C8 fixed (its two refusals were the G25 repeat and an ordering refusal: a whole-book review before the manifest was saved).

Not verified on a real book yet:

- auto-continue at a step limit (none was reached);
- the waiting-panel strip;
- Cancel on a short-credit quote;
- the cap of 16 references and the four-reference limit on the Manager's own references;
- G11 (a lost picture's redraw against the review discard cap);
- the character picker test;
- the first-exchange command count;
- a typed change and the "finish" choice (C7, G7, G9), which this journey did not make;
- the recovery the app now does itself (C4), which this journey did not need.

The retain-phase timing was not separated, so the G5 decision is still open.

## Evidence

Git-ignored, under `output/journeys/`:

- `p7-real-5d/`
- `p7-real-5d-view/`

The record of the package's status is the [package review](package-review.md#state-as-of-2026-12-20).
