# Booklet response-time targets

Status: draft plan for #64, not yet accepted. Nothing here is implemented.

## Outcome

A creator working on a booklet gets each reply about as fast as a chat app: a few
seconds for a question or acknowledgement. Longer waits come only from real model
generation (story text, images), never from workflow bookkeeping. The Manager stays a
Dify workflow so its behaviour can still be changed without an app release.

## Interaction categories and targets

Times run from the creator's action to the first visible result in the book page.
"Typical" is the median and "worst" the 95th percentile over a staging journey.

| #   | Interaction             | Example                                                               | Typical                   | Worst            | Allowed to exceed only by              |
| --- | ----------------------- | --------------------------------------------------------------------- | ------------------------- | ---------------- | -------------------------------------- |
| 1   | Acknowledge an action   | Press Send or Continue; the page shows it is working                  | 0.5 s                     | 1 s              | nothing                                |
| 2   | Conversation round      | Answer the audience question; the next question or reply appears      | 3 s                       | 5 s              | nothing                                |
| 3   | Text generation step    | Concept, outline, manuscript, style or specification, with its review | model time + 3 s          | model time + 5 s | the specialist and reviewer model time |
| 4   | Image generation step   | Prepare, generate and review one image                                | model time + 5 s          | model time + 8 s | image and reviewer model time          |
| 5   | Progress during 3 and 4 | "Writing the manuscript…" appears                                     | 2 s after the step starts | 3 s              | nothing                                |
| 6   | Finish or pause         | The run's result, pause reason or failure shows                       | 2 s after the last step   | 5 s              | nothing                                |

"Model time" is the time the specialist's own model calls take, as Dify reports it for
the child workflow. Overhead is everything else: Manager turns that make no creative
choice, app calls, Dify code nodes, transport, and the AI worker.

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

## Scope

- In scope:
  - the Manager's Dify loop shape;
  - the booklet MCP tools it calls and their app-side cost;
  - the AI worker's Run start, pause and settlement path;
  - progress lines in the book chat;
  - measurement against the targets above.
- Out of scope:
  - moving the Manager out of Dify;
  - specialist prompt quality;
  - provider or model changes for specialists;
  - public UI redesign;
  - image pricing.

## Approach

Each checkpoint lands and is measured before the next starts.

1. **Measure first** (read-only, no paid calls).
   - Record one timing per creator round: action received, Run started, first and last
     decision, question or result visible.
   - Find out why one Dify-to-app MCP call costs about 0.6 s beyond the app's own time,
     for example whether Dify opens a new MCP session for every call.
   - If a plain HTTP tool node is much faster than the MCP tool node, record that as a
     decision for checkpoint 3.
2. **Make app calls cheap.** Target: 150 ms typical app time per call, from 0.6-2.9 s.
   - Verify access and Run scope once per Run context and reuse the result for its
     lifetime.
   - Keep the policy row in memory per binding (it is immutable).
   - Keep cost and bound totals as counters updated with each write.
   - Cut the round trips inside begin_work, save_revision and the record transactions.
3. **One app call per Manager turn.** The action call applies the action, writes the
   checkpoint and returns the next context in one reply.
   - The separate context, before, brief-context and after calls go.
   - A turn becomes about five Dify nodes: decide, one check node, the app call, the loop
     edge, and the child tool when one runs. Today it is 16-23.
   - The guard's checks stay, merged into the one check node.
4. **Fixed steps in code, decisions in the model.** The model chooses only:
   - what to make next;
   - whether to ask the creator;
   - how to respond to a failed or inconclusive review;
   - when to complete.

   Code runs the rest of each step without a Manager turn:
   - register the artifact slot;
   - register and send the work in the same turn;
   - save the result;
   - send its review;
   - on a pass, record the assessment and accept.

   The app already enforces these rules, so no check moves to the model. The decide
   prompt shrinks with the rules it no longer needs, which also shortens each decision.

5. **Start, pause and finish without waiting.**
   - Wake the AI worker when the creator acts instead of on its 5-second poll.
   - Show the next question as soon as the Run pauses for it.
   - Drop the terminal trace pass, or skip nodes already recorded; the brief-context
     readback already records specialist results.
   - Post a progress line when a specialist step starts.
6. **Staging acceptance.** Run a fresh book from idea to finished booklet, then report
   each category's typical and worst time against the table above.

## Acceptance

- [ ] The staging journey in checkpoint 6 meets every typical and worst target in the
      table.
- [ ] Re-doing the baseline run's work takes at most 60 Dify node executions, down from
      352, and no more than one Manager decision per artifact when its review passes.
- [ ] App time per booklet MCP call is at most 150 ms typical and 400 ms worst, read from
      the runtime `mcp-tool` reports.
- [ ] A conversation round makes at most one Manager decision and one app call before
      the question shows.
- [ ] The Run's result shows within 5 s after Dify finishes.
- [ ] Each checkpoint's measurement is recorded in this document.

## Validation

- **Unit and integration:** `tests/booklet-compat/*.test.ts` for the package and
  `tests/accounts/booklet-*.test.ts` for the app tools, Run start and settlement. Each
  checkpoint adds tests for the step it removes or merges.
- **Timing:**
  - the runtime `mcp-tool` reports, read with `npm run diagnostics -- reports.search`;
  - Dify's node executions for each staging Run;
  - the per-round timings from checkpoint 1.
- **Replays:** draft replays of the decide step on recorded contexts, with authorization,
  as in the package's authoring rules. One replay proves nothing; report rates.

## Documentation impact

Each checkpoint that changes a tool, the loop or a record updates, in the same change:

- [MCP guidance](../../mcp.md) and [service contracts](../../services.md) for tool
  contracts;
- the [workflow package README](workflow-package/README.md) and
  [integration handoff](workflow-package/integration-handoff.md) for the loop and its step
  count;
- the [booklet model guide](model.md) and both Mermaid versions if a stored record
  changes, or a note saying why they are unaffected.

## Open questions and limits

- **Automatic acceptance (needs a decision):** should a passing review accept the
  artifact without a Manager turn? Checkpoint 4 assumes yes. Creative checkpoints that
  ask the creator to approve stay model decisions.
- **Transport:** the 3-second conversation target needs each Dify-to-app call under
  about 0.2 s; today it is about 0.6 s, of which the MCP handshake is 0.19 s. Checkpoint
  1 compares a Dify HTTP request node (one request, no handshake) with the MCP tool node
  before checkpoint 3 chooses one.
- **Decision time:** the Manager model took 1.9 s on average with a 17,000-character
  prompt. A conversation round has about 1 s left for everything else at the typical
  target. A shorter prompt helps; a faster Manager model is an option this plan does
  not take.
- **Step limit:** the Dify step-limit decision is moot once turns cost about five nodes,
  so it is not taken here.
