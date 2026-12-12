import { bookletRoundReportSchema } from "@/project/booklets/responsiveness-contract";
import { acceptRoundReport } from "@/lib/server/booklets/responsiveness";
import { AppError } from "@/lib/auth-policy";
import { releaseCommit } from "@/lib/server/health";
import { endpoint, readJson } from "@/lib/server/http";
import { database } from "@/lib/server/mongo";
import { requireVerified } from "@/lib/server/session";
import { readSettings } from "@/lib/server/settings";

export const dynamic = "force-dynamic";

// POST: the book page's background timing of one round (#64). Owner-checked, strict
// and content-free. Recording is advisory: whether it was recorded, switched off,
// not owned or failed, the page gets 204 and never retries or shows anything.
export async function POST(
  request: Request,
  context: { params: Promise<{ productionId: string }> },
) {
  return endpoint(request, async (actor) => {
    const session = requireVerified(actor);
    const report = await readJson(request, bookletRoundReportSchema, 1000);
    const { productionId } = await context.params;
    if (!/^[a-f0-9]{64}$/.test(productionId))
      throw new AppError("BOOKLET_NOT_FOUND", "Booklet not found.", 404);
    const db = database();
    await acceptRoundReport(
      db,
      { uid: session.uid, productionId, report },
      async () =>
        (await readSettings(db)).settings.runs.responsivenessRecording,
      releaseCommit() ?? "local",
    );
    return new Response(null, { status: 204 });
  });
}
