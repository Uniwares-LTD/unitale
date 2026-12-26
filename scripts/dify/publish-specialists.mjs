// Publishes each staging specialist's draft and re-saves its Workflow Tool until Dify
// reports it synced (for example after the child gained an input).
//
//   node scripts/dify/publish-specialists.mjs [<service>] [<version name>]
//
// Without a service it publishes the five text specialists. The Image Executor makes the paid
// pictures, so it is published only when named.
// Publishing changes what the registered Manager calls at once.
import { api, resync, SPECIALIST_APPS } from "./dify.mjs";

const [only, name = "unitale package"] = process.argv.slice(2);
if (only && !SPECIALIST_APPS[only])
  throw new Error(
    `Unknown service "${only}"; one of ${Object.keys(SPECIALIST_APPS).join(", ")}.`,
  );
for (const [service, app] of Object.entries(SPECIALIST_APPS).filter(([s]) =>
  only ? s === only : s !== "image-executor",
)) {
  const before = await api(`/apps/${app}/workflows/publish`);
  await api(`/apps/${app}/workflows/publish`, {
    method: "POST",
    body: { marked_name: name, marked_comment: "" },
  });
  const after = await api(`/apps/${app}/workflows/publish`);
  const synced = await resync(app);
  console.log(
    service,
    "published",
    before?.id?.slice(0, 8) ?? "none",
    "->",
    after.id.slice(0, 8),
    "tool synced:",
    synced,
  );
}
