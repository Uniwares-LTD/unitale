# Booklet responsiveness: requirements and decisions

Status: requirements and decisions accepted for #64 on 2026-12-11. Ready for planning;
nothing here is implemented yet.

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
- **D2. The [interaction targets](#interaction-targets-accepted) are accepted.**
- **D3. Review final artifacts only, but every final artifact.** An artifact may take
  many turns to shape (for example ten turns towards a character definition or an
  outline); the Quality Reviewer runs once on each final version (again after a
  correction makes a new one). That covers what the creator sees (concept, outline,
  characters, locations, manuscript, style, pages, the finished book) and internal
  artifacts that must be right too, such as page specifications. Prepared image requests
  follow D5 instead. Turns that ask questions or gather information never
  involve the reviewer.
- **D4. Keep it simple for the MVP: an artifact is final before anything uses it.** A
  later step uses only reviewed and accepted versions; no step builds on a draft. The one
  exception is a prepared image request, which the image call uses directly (D5).
- **D5. Image checks are configurable: one or two.** This is an exception to D3 and D4
  for prepared image requests. One check reviews only the generated image; the request
  itself is not reviewed. Two checks review the generated image and its exact request
  together, in parallel, after the image is generated; the image call does not wait for
  a request review. A failed request review discards that image, so it costs one image
  call.
- **D6. No unnecessary action, step or decision.** Bookkeeping is cut back, and what
  remains runs in parallel with the reply wherever it is not needed for it.
- **D7. Chunky, not chatty.** One request between Dify and the app carries several
  actions and asks for several pieces of information at once. The app runs independent
  reads and writes in parallel.
- **D8. One Manager decision may return several independent actions,** for example save
  a draft and ask the next question.
- **D9. A background write that still fails after its retries stops only the next step
  that depends on it.** That step pauses with a message naming what could not be saved;
  replies already shown stand.
- **D10. Routine Manager decisions use a faster model, chosen in administration,**
  without a package change.
- **D11. Measurement is passive.** Timings are written in the background as logs and
  audit records. Measurement never blocks or delays a reply and never gates other work.
- **D12. The HTTP transport probe is kept as a durable diagnostic tool** (see
  [Transport probe](#transport-probe)).

## Requirements

- **R1. Targets** (D2). Every interaction meets its typical and worst time, measured on a
  staging journey from idea to finished booklet.
- **R2. Model time dominates generation.** In a generation step, time beyond the
  specialists' and reviewers' model time stays within the table's allowance.
- **R3. Decisions only where judgement is needed** (D6). The Manager model is called only
  to choose what to make next, what to ask the creator, when a version is final, how to
  respond to a failed or inconclusive review, and when to complete. A conversation round
  makes one Manager decision.
- **R4. No redundant steps** (D6). Every Dify node execution and every app call in a
  round is needed for that round's result. There is no separate turn to:
  - send registered work;
  - read back a result the app already holds;
  - write a checkpoint before or after an action;
  - fetch context that the previous reply could have carried.
- **R5. One exchange per Manager turn** (D7, D8). One Dify-to-app request carries every
  action of the turn, and the reply holds each action's outcome and everything the next
  decision needs. The app runs the independent reads and writes in parallel.
- **R6. Bookkeeping off the reply path** (D6, D9). A write that the next creator-visible
  result does not depend on runs alongside or after the reply. It stays durable: no
  record is lost, a failed write is retried, and a step that depends on it waits for it.
  If it still fails, only the dependent steps stop, and the creator sees why.
- **R7. Reviews** (D3, D4, D5).
  - Each final version of an artifact is reviewed once, before it is shown as final or
    used by a later step; prepared image requests follow the image-check setting instead.
  - A conversation round never starts a review.
  - A booklet setting chooses one or two image checks; two run in parallel.
- **R8. Manager model in administration** (D10). Administration chooses the model for
  routine Manager decisions, starting with a faster one than today's.
- **R9. Passive instrumentation** (D11). The app records, in the background:
  - per round: action received, Run started, each Manager decision, result visible;
  - per call: the app time and its phases.

  Recording never runs on the reply path, and a failure to record is ignored.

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

The probe (D12) is a staging Dify app, "Unitale transport probe [staging]", that calls
the read-only `get_server_info_v1` tool through an MCP tool node and through an HTTP
request node, then checks both answers in a code node. It makes no model calls and
changes no data. The management key and the MCP client token are read from the protected
files under `~/.config/unitale/unitale/staging`; the token is stored only as a Dify
secret variable.

- Create the app or update its draft: `node scripts/dify-transport-probe.mjs --create`
- Run it N times and print medians: `node scripts/dify-transport-probe.mjs --run 30`

## For planning

- **Model route** (D10). A Dify LLM node names its model in the workflow graph, so the
  administration setting needs a route into the Manager, for example a model choice
  applied when the Manager is registered.
- **Product requirement update.** D3-D5 change how [R10](prd.md#r10--quality) reads:
  the image-request review becomes optional and no longer gates the image call. The PRD,
  [workflow design](workflow-design.md) and
  [first-package specification](workflow-package-spec.md) point here; their wording is
  reconciled with the plan.
