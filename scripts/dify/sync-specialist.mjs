// Replaces a staging specialist's Dify draft with the reviewed package workflow, keeping
// its bindings and environment variables. Run from the repository root. Publish it
// afterwards with publish-specialists.mjs.
//
//   node scripts/dify/sync-specialist.mjs --preview <service>
//   node scripts/dify/sync-specialist.mjs --apply <service> [--over-own-draft]
import { SPECIALIST_APPS } from "./dify.mjs";
import { stop, syncDraft } from "./sync.mjs";

const [mode, service] = process.argv.slice(2);
const app = SPECIALIST_APPS[service];
if (!app || !["--preview", "--apply"].includes(mode))
  stop(
    `Usage: sync-specialist.mjs --preview|--apply <${Object.keys(SPECIALIST_APPS).join("|")}>`,
  );
await syncDraft({
  app,
  service,
  label: service,
  apply: mode === "--apply",
  overOwnDraft: process.argv.includes("--over-own-draft"),
  requireReady: false,
});
