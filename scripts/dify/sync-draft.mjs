// Replaces the staging Manager copy's Dify draft with the reviewed package, keeping the
// copy's Workflow Tool and MCP bindings and execution_ready. Run from the repository root.
//
//   node scripts/dify/sync-draft.mjs                    # read-only preview
//   node scripts/dify/sync-draft.mjs --apply            # replace the draft, read it back
//   node scripts/dify/sync-draft.mjs --apply --over-own-draft
//                                                       # also when the draft is unpublished
//   node scripts/dify/sync-draft.mjs --probe            # draft run with a dummy input, then stop it
//
// The draft is not live until the owner re-registers the Manager in Administration.
import { api, events, MANAGER_APP } from "./dify.mjs";
import { stop, syncDraft } from "./sync.mjs";

const args = process.argv.slice(2);
await syncDraft({
  app: MANAGER_APP,
  service: "manager",
  label: "Manager",
  apply: args.includes("--apply"),
  overOwnDraft: args.includes("--over-own-draft"),
  requireReady: true,
});

if (args.includes("--probe")) {
  // A dummy context fails at the first app tool, before any model call.
  const response = await api(`/apps/${MANAGER_APP}/workflows/draft/run`, {
    method: "POST",
    raw: true,
    body: {
      inputs: { context: "diagnosticDiagnosticDiagnosticDiagnostic000" },
    },
  });
  if (!response.ok)
    stop(
      `draft run -> HTTP ${response.status}: ${(await response.text()).slice(0, 400)}`,
    );
  let first;
  for await (const event of events(response))
    if (["workflow_started", "error"].includes(event.event)) {
      first = event;
      break;
    }
  if (first?.event === "workflow_started" && first.task_id) {
    await api(
      `/apps/${MANAGER_APP}/workflow-runs/tasks/${first.task_id}/stop`,
      {
        method: "POST",
        body: {},
      },
    );
    console.log(
      `Probe: workflow_started, run ${first.workflow_run_id}; stop requested.`,
    );
  } else
    console.log(`Probe: ${JSON.stringify(first ?? "no event").slice(0, 600)}`);
}
