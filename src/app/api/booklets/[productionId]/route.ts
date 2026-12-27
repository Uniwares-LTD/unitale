import { bookletProductionCommandSchema } from "@/project/booklets/application-contract";
import { requestBookletApplication } from "@/lib/server/booklets/application-request";
import { checkMutation, endpoint, json, readJson } from "@/lib/server/http";
import { requireSession, requireVerified } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// GET: the owned, allowlisted production view, or `section=history` pages.
// `section=changes&after=<stamp>` is the book page's long poll (#64): it waits
// up to 25 s for a change, checking the session and ownership before the wait
// and again after it.
export async function GET(
  request: Request,
  context: { params: Promise<{ productionId: string }> },
) {
  return endpoint(request, async (actor) => {
    const session = requireVerified(actor);
    const { productionId } = await context.params;
    const query = new URL(request.url).searchParams;
    const app = requestBookletApplication(session);
    if (query.get("section") === "changes") {
      const changes = await app.changes(
        productionId,
        query.get("after"),
        request.signal,
      );
      requireVerified(await requireSession(false));
      return json(changes);
    }
    return json(
      query.get("section") === "conversation"
        ? await app.conversation(productionId)
        : query.get("section") === "history"
          ? await app.history(productionId, {
              kind: query.get("kind"),
              artifactId: query.get("artifactId"),
              cursor: query.get("cursor"),
            })
          : await app.view(productionId),
    );
  });
}

// POST: revision quote/start, retry, continue, delete and restore. Each command has a strict
// schema and a stable key; ownership is rechecked fresh by the facade.
export async function POST(
  request: Request,
  context: { params: Promise<{ productionId: string }> },
) {
  return endpoint(request, async () => {
    await checkMutation(request);
    const session = await requireSession();
    const command = await readJson(
      request,
      bookletProductionCommandSchema,
      8000,
    );
    const { productionId } = await context.params;
    const result = await requestBookletApplication(session).command(
      productionId,
      command,
    );
    // Work that a Run carries on answers 202; these three are done when they answer.
    return json(
      result,
      ["quote-revision", "delete", "restore"].includes(command.action)
        ? 200
        : 202,
    );
  });
}
