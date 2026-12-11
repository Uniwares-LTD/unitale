# Booklet responsiveness: requirements and decisions

Status: requirements and decisions recorded for #64 on 2026-12-11. Planning starts once
the [open gaps](#open-gaps) are closed. Nothing here is implemented.

## Outcome

A creator working on a booklet gets each reply about as fast as a chat app: a few
seconds for a question or acknowledgement. Longer waits come only from real model
generation (story text, images), never from workflow bookkeeping. The Manager stays a
Dify workflow so its behaviour can still be changed without an app release.

## Interaction targets (accepted)

Times run from the creator's action to the first visible result in the book page.
"Typical" is the median and "worst" the 95th percentile.

| #   | Interaction             | Example                                                          | Typical                   | Worst            | May exceed only by                                                 |
| --- | ----------------------- | ---------------------------------------------------------------- | ------------------------- | ---------------- | ------------------------------------------------------------------ |
| 1   | Acknowledge an action   | Press Send or Continue; the page shows it is working             | 0.5 s                     | 1 s              | nothing                                                            |
| 2   | Conversation round      | Answer the audience question; the next question or reply appears | 3 s                       | 5 s              | nothing                                                            |
| 3   | Text generation step    | Concept, outline, manuscript, style or specification             | model time + 3 s          | model time + 5 s | specialist model time, and reviewer model time for a final version |
| 4   | Image generation step   | Generate one image                                               | model time + 5 s          | model time + 8 s | image model time, and reviewer model time where a review applies   |
| 5   | Progress during 3 and 4 | "Writing the manuscript…" appears                                | 2 s after the step starts | 3 s              | nothing                                                            |
| 6   | Finish or pause         | The run's result, pause reason or failure shows                  | 2 s after the last step   | 5 s              | nothing                                                            |

"Model time" is the time the specialist's own model calls take, as Dify reports it for
the child workflow. Overhead is everything else: Manager turns that make no creative
choice, app calls, Dify code nodes, transport and the AI worker.

## Decisions

Made by the product owner in the #64 session on 2026-12-11.

- **D1. The Manager stays a Dify workflow,** for flexibility. Moving its loop into the
  app is out of scope.
- **D2. The interaction targets above are accepted.**
- **D3. The Quality Reviewer checks final artifacts only.** An artifact may take many
  turns to shape (for example ten turns towards a character definition or a story
  outline). The reviewer runs once on the final version, right before it is shown to
  the creator as final. Turns that ask questions or gather information never involve
  the reviewer, and intermediate drafts are not reviewed. This matches
  [R10](prd.md#r10--quality) ("not every temporary draft"); the current Manager prompt,
  which reviews every specialist output, over-applies it.
- **D4. Measurement is passive.** Timings are written in the background as logs and audit
  records. Measurement never blocks or delays a reply and never gates other work.
- **D5. Reduce bookkeeping, and run what remains in parallel, not as a blocker,** as far
  as possible.
- **D6. Round trips between Dify and the app are chunky, not chatty.** One request carries
  several actions and asks for several pieces of information at once. The app runs
  independent reads and writes in parallel.
- **D7. No unnecessary action, step or decision.**
- **D8. The HTTP transport probe is approved and kept as a durable diagnostic tool:** a
  staging Dify app that times an HTTP request node against the MCP tool node calling the
  app.

## Requirements

- **R1. Targets.** Every interaction meets its typical and worst time in the
  [targets table](#interaction-targets-accepted), measured on a staging journey from
  idea to finished booklet.
- **R2. Model time dominates generation.** In a generation step, time beyond the
  specialist's and reviewer's model time stays within the table's allowance.
- **R3. Decisions only where judgement is needed.** The Manager model is called only for
  choices that need judgement: what to make next, what to ask the creator, when a version
  is final, how to respond to a failed or inconclusive review, and when to complete. A
  conversation round makes one Manager decision.
- **R4. No redundant steps.** Every Dify node execution and every app call in a round is
  needed for that round's result. There is no separate turn to:
  - send registered work;
  - read back a result the app already holds;
  - write a checkpoint before or after an action;
  - fetch context that the previous reply could have carried.
- **R5. One chunky exchange per Manager turn.** One Dify-to-app request carries every
  action of the turn and returns everything the next decision needs. The app runs the
  independent reads and writes of that request in parallel.
- **R6. Bookkeeping off the reply path.** A write that the next creator-visible result
  does not depend on runs alongside or after the reply, not before it. It stays durable:
  no record is lost, a failed write is retried, and a later step that depends on it
  waits for it.
- **R7. Review final artifacts only** (D3). A conversation round never starts a review.
- **R8. Passive instrumentation** (D4). The app records, in the background:
  - per round: action received, Run started, each Manager decision, result visible;
  - per call: the app time and its phases.

  Recording never runs on the reply path, and a failure to record is ignored.

- **R9. Durable transport probe** (D8). A staging Dify diagnostic app compares an HTTP
  request node with the MCP tool node calling the app. It makes no model calls and
  changes no data, and stays available for re-measurement.
- **R10. Existing guarantees hold.** The app still verifies evidence authenticity and
  integrity, fences, spending and limit gates, and never replays unknown paid work.
  Speed comes from removing and merging steps, not from dropping these checks.

## Measured baseline (2026-12-11)

Staging run `09d3d823` (release `97eb869`, Manager revision 29) re-reviewed the outline,
wrote, reviewed and accepted the manuscript, and created the style. It ran 20 Manager
turns in 311 s and 352 Dify node executions.

| Where the time went                                 | Calls | Seconds | Share |
| --------------------------------------------------- | ----- | ------- | ----- |
| App tool time inside the app                        | 104   | 172     | 55%   |
| Dify-to-app transport around those calls            | 104   | ~61     | 20%   |
| Manager decisions (model)                           | 16    | 30.5    | 10%   |
| Specialists (model): two reviews, manuscript, style | 4     | 14      | 4%    |
| Code nodes and Dify gaps                            | ~200  | ~34     | 11%   |

Inside the app's 172 s:

- **Access checks:** every call re-checks access and Run scope, 0.57 s × 104 calls.
- **Policy reads:** every full context re-reads the immutable policy row, 1.15 s × 20.
- **Totals:** cost and bound totals are recomputed from history, about 0.8 s × 20.
- **Checkpoints:** the before and after writes cost about 0.55 s each in the app.
- **Actions:** begin_work, save_revision and the record tools cost 2.3-2.9 s each.

The database answers a ping in 14 ms, so these costs come from many round trips per
call, not from a slow database.

Only 3 of the 20 turns made a creative choice: review the outline again, write the
manuscript, create the style. The other 17 turns were fixed steps:

- send registered work;
- read a result;
- save a revision;
- register a review;
- record its assessment;
- accept;
- register an artifact slot;
- one refused request.

Each turn runs 16 Dify nodes, five of them app calls; a dispatch turn runs 23.

Other measured points:

- **Run start:** Continue to Dify Run start took 2 s. The first decision finished 9 s
  after Continue.
- **Finish:** Dify finished at 02:45:07. The AI worker started its terminal trace pass at
  02:46:31 and settled the Run at 02:47:44, 0.21 s per node.
- **Transport:** every Dify MCP tool call is three HTTP requests to the app: `initialize`,
  the `initialized` notification, then `tools/call`. The app serves the two handshake
  requests in 59 ms, but they delay each call by 194 ms (median of 104 calls, 220 ms at
  the 90th percentile). The remaining ~0.4 s of the 0.6 s per call is inside Dify, before
  the first request and after the reply.
- **Node types** (transport probe, 30 runs, same read-only tool, near-zero app time):

  | Dify node                                     | Median | Max    |
  | --------------------------------------------- | ------ | ------ |
  | MCP tool node                                 | 598 ms | 704 ms |
  | HTTP request node, one stateless `tools/call` | 96 ms  | 209 ms |
  | Python code node                              | 123 ms | 169 ms |

  The app accepts a single `tools/call` without the handshake. An HTTP request node
  saves about 0.5 s per app call, and every code node costs about 0.12 s.

## Transport probe

The probe (D8) is a staging Dify app, "Unitale transport probe [staging]", that calls
the read-only `get_server_info_v1` tool through an MCP tool node and through an HTTP
request node, then checks both answers in a code node. It makes no model calls and
changes no data. The management key and the MCP client token are read from the protected
files under `~/.config/unitale/unitale/staging`; the token is stored only as a Dify
secret variable.

- Create the app or update its draft: `node scripts/dify-transport-probe.mjs --create`
- Run it N times and print medians: `node scripts/dify-transport-probe.mjs --run 30`

## Open gaps

These need an answer before planning starts.

1. **Which artifacts count as final.** The creator sees the concept, outline, characters,
   locations, manuscript, style, pages and the finished book. The Manager also makes
   internal artifacts the creator never sees as such, such as page specifications and
   prepared image requests. Are internal artifacts reviewed, and if so when?
2. **Image checks.** [R10](prd.md#r10--quality) requires a review of each exact image
   request before the paid image call (preflight) and a review of the generated image.
   Keep both, keep only one, or review only the finished pages?
3. **Downstream use before final.** If the manuscript is written from an outline the
   creator has not yet seen as final, may it use the unreviewed outline? Or does
   "final" for the outline come first?
4. **Failed background writes** (R6). If a background write still fails after retries,
   once the creator has already seen the reply, should the booklet pause with a
   message, or should only the next dependent step stop?
5. **Several actions per decision** (R5). May one Manager decision return several
   independent actions, for example save a draft and ask the next question?
6. **Faster Manager model.** A Manager decision took 1.9 s on average, which leaves about
   1 s for everything else in a 3 s round. May a faster model be used for routine
   decisions if the prompt cuts are not enough?
