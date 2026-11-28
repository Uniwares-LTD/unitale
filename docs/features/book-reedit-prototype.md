# Book re-edit prototype

Status: **local prototype only** on `feature/book-reedit-prototype`. It is not an
accepted product policy and must not reach staging or production without sign-off.

## What it does

A person opens any finished book from `/books`, types a free-text change in the
conversation composer, sees the credit price and their balance, and confirms. The
change starts a Story revision through the existing `quote-revision` and
`start-revision` commands. The text then answers the Manager's first question of
that revision Run, so it is an ordinary owner reply. The local scripted Manager
(`tests/integration/booklet-chat-manager.ts`) applies it as a new outline, layout
and finished-book manifest. Each change appears as a new step under
Book details > History > "Book-making steps"; "Versions of this book" still shows
one entry, because a change is a new step inside the same production. Whether
each change should count as its own version is a decision for Sina. This can repeat for as long as the person has credits.

## How it works

- `BOOK_REEDIT_PROTOTYPE` in `src/lib/server/booklets/settings.ts` turns it on.
  While it is on, a completed book offers a Story revision even though page pictures
  locked the story (`application.ts` revision list and `lifecycle.ts`
  `validateBookletRevisionScope`). Unfinished books keep the lock.
- Credits use the order's real Story allowance: the included rounds, then its
  `extraCredits` price for each further change. The wallet check is unchanged. The
  quote now also returns `availableCredits`. When the balance is too low, the
  composer says how many credits are missing and links to `/credits`.
- The composer is `src/project/booklets/conversation/change-dock.tsx`.
- Booklet model, schema and persistence are unchanged; the quote response gains
  one additive field.

## Needs Sina's sign-off

1. The credit price of each change (today the package's Story `extraCredits`), and
   whether a change after the included rounds should cost something else.
2. Any cap on the number of changes. Packages whose Story `extraCredits` is `null`
   still stop after the included rounds, and books with `entitlementDays` expire.
   Both rules live in shared commerce code and are left unchanged.
3. How the real Dify Manager applies a free-text change to a finished book. Its
   story, style and reference writes are still refused by the stage locks in
   `guards.ts` and `repository-v2.ts`; only the local scripted Manager bypasses them.
