# Book changes after delivery (R06 prototype)

Status: **on `main` and approved for staging testing** (PR #44). It is not approved for
production: a production release needs Sina's sign-off and published package values.
It follows [PRD R06 — Revision gates](booklet-generation/prd.md#r06--revision-gates),
which replaced the earlier "unlimited free-text Story changes on finished books"
prototype.

## What a person sees

Book details opens with **What you can still change**, three plain stages read
from the server's view (`gates`):

| Stage                    | Category              | Opens / locks                                                                              |
| ------------------------ | --------------------- | ------------------------------------------------------------------------------------------ |
| Before pictures (Gate 1) | Story, Style          | Story locks at the first reference generation; Style at the first character/location sheet |
| Before pages (Gate 2)    | Characters and places | Lock at the first page or cover generation                                                 |
| Page edits               | Pages                 | Open until the entitlement expires or the book closes                                      |

Each open category shows the included changes left and the extra price
("then 2 credits each"), or that no extra changes can be bought. Locked ones
say "Locked"; a finished book adds that locked parts change only in a new version.

A finished book has two distinct paths, from the library card, Book details and
the conversation:

1. **Edit pages.** Choose pages, describe the edit, review the price (included
   page revisions first, then the package's extra price), confirm. The text
   answers the Manager's first question of that revision Run. The story, style
   and characters stay locked; the local scripted Manager changes only the
   chosen pages (`tests/integration/booklet-chat-manager.ts`).
2. **Start a new version.** Paid at the default package's price. It explains
   that the finished book is kept, takes a free-text brief for what to change,
   and creates a successor production in the same book
   (`sourceProductionId` = the finished book). It appears under Book details >
   History > "Versions of this book", and the library opens the new version.

Too few credits shows how many are missing and a `/credits` link (both paths).

## How it works

- The earlier `BOOK_REEDIT_PROTOTYPE` / `reeditReopensStory` bypass is removed,
  so `application.ts` (revision list) and `lifecycle.ts`
  (`validateBookletRevisionScope`) refuse Story, Style and Reference revisions
  once their stage lock exists, and always on a finished book
  (`bookletStageLocked` in `lifecycle.ts`). Locks are still set transactionally when the
  generation is authorized (`lifecycle.ts`, `repository-v2.ts`); failure or an
  unknown outcome never clears them.
- `view()` adds `gates` (lock and remaining included revisions per category,
  from the order's frozen allowances and `consumptionAllocations`) and
  `newVersion` (true for a completed book that is not running a page edit and
  has no started newer version). Display only; quotes and starts recheck
  everything.
- `view()` and `conversation()` add `locks` (#41, 2026-12-03): for `pages` and
  `version`, `"newer-version"` once a newer version of the book has started
  (an unpaid draft successor does not count), `"busy"` for both while any work
  on the finished book is in progress (a page edit, another working Run or a
  saved step not yet started), otherwise null. Page-edit quotes and
  starts are refused on an older version (after the same-key replay check),
  and a new version is refused while that work runs. The paying transactions
  recheck both and both write the book, so overlapping starts always
  conflict and one retries: a page edit rechecks the latest version, and the
  new version's paid start rechecks that its source is still finished, so a
  page edit that won the race leaves the new version unpaid instead of
  running both. The Library, Reader, Book details and change dock keep closed
  paths visible but disabled, with the reason. The
  [booklet model](booklet-generation/model.md) is unaffected: locks and
  library status are view contracts only, with no persistence change.
- `start-version` is a production command. It accepts only the book's latest
  finished version, reuses the paid start path with the existing book and the
  predecessor id, and keeps the predecessor unchanged. A same-key retry resumes
  the same successor.
- The successor becomes the book's current production before its paid start.
  Until that start succeeds, the library (`picker`) keeps listing the finished
  version it came from, so a failed start never hides the book.
- Booklet model, schema and persistence are unchanged (`sourceProductionId`
  already existed); only the public view and command contract gain additive
  fields.
- UI: `src/project/booklets/revision-gates.tsx`, `new-version.tsx`,
  `conversation/change-dock.tsx` and `book-library.tsx`.

## Placeholder allowances

Only the local default package (`tests/integration/booklet-fixture-seed.ts`,
`placeholderAllowances`) has these numbers. The UI shows whatever the published
package says. They are test values. The starting values accepted for launch are in the
[pre-launch decisions](booklet-generation/prelaunch-decisions.md#packages-revisions-and-credits-41-section-2).

| Category              | Unit             | Included | Extra credits |
| --------------------- | ---------------- | -------- | ------------- |
| Story                 | request          | 1        | 5             |
| Style                 | per style sample | 1        | 3             |
| Characters and places | per reference    | 1        | 3             |
| Pages                 | per page         | 2        | 2             |

## Decisions for Sina

Items 1 and 3 were answered on 2026-12-03 in the
[pre-launch decisions](booklet-generation/prelaunch-decisions.md). Items 2 and 4 are open.

1. **Answered.** The real included and extra-credit numbers per category: starting
   values are accepted until issue #64 replaces them.
2. **Open, waits on issue #64.** The price of a new version: today the default
   package's full price. Should it be discounted, or reuse approved references from
   the predecessor?
3. **Answered.** A new version may start only from the latest finished version.
4. **Open.** How the real Dify Manager applies a page edit under locked sources, and
   whether the library should list each version separately (today it shows
   the book's latest version).
