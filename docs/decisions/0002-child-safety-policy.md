# Every booklet is safe for children

- Status: accepted
- Date: 2026-12-23
- Decided by: the repository owner (issue #271)

## Context

A review of the booklet prompts on 2026-12-23 found one content-safety rule: the picture
review may fail a picture for "content that is unsafe for the book's audience". It did not
say what is unsafe, and there was no such rule for story text. The Manager also started books
without knowing who they were for.

## Decision

- **Who creates:** adults only, for the MVP. Letting children create books needs legal advice
  on children's privacy first.
- **Who reads:** every book is for children.
- **Age:** when the creator has not given the child's age, the Manager asks before any paid
  story work. A clear description, such as "for my six-year-old", counts as an answer. When the
  creator won't say, write for ages 4 to 8.
- **Never allowed:** sexual content or nudity, graphic violence or injury, self-harm,
  encouraging dangerous acts, drug or alcohol use, hatred or bullying shown as good, and
  anything that sexualises or demeans a child.
- **Allowed with care:** mild danger, villains, sadness, illness and death. Keep them gentle
  and suited to the age, and give the child some comfort by the end.
- **Religious stories:** allowed, told respectfully. They must not insult another faith or
  pressure the reader. The "never allowed" list still applies, so violent scenes are told
  gently.
- **Real people:** no living public figures. Family members' names are fine, but never
  addresses, schools or contact details.
- **An idea that breaks a rule:** tell the creator plainly which part can't be used, suggest a
  safe version, and don't start paid work on it.
- **Checks:** the same list applies to story text and pictures. A breach must be fixed before
  the book can finish.

The Manager still asks every question; the app holds no questioning policy
([D22](../features/booklet-generation/response-times.md#decisions-accepted), updated with this
decision).

**Amended 2026-12-31 (repository owner, issue #455):** the app refuses paid story work until an
age or a clear description of the child is recorded. The Manager still asks, even when the creator
wanted no questions, and says why it needs to know. The question offers no "prefer not to say"
choice; a typed reply that gives no age still means ages 4 to 8
([plan](../features/booklet-generation/child-age-plan.md)).

## Implementation status

Not implemented. Until it is, the picture-review clause and the AI provider's own filters are
the only content checks. Planned:

- The rules in the specialists' and the Quality Reviewer's prompts, for text and pictures, and
  the age question in the Manager's prompt, in the next prompt edit of #271 and its replay.
- The app's refusal of paid story work until the age is settled, with the age question (#455): built
  on 2026-12-31, not released yet.
- Test cases for both sides: ideas that break a rule, and gently scary stories that must pass.
- A separate app fix, so a provider's refusal of content is recognised and not reported as a
  lost result.

Not decided here: an automatic content check in the app, a way for creators to report content,
and terms of use.
