import { endpoint, json, readJson } from "@/lib/server/http";
import { database } from "@/lib/server/mongo";
import { requireModule } from "@/lib/server/modules";
import {
  aiModesUpdateSchema,
  updateAiModes,
} from "@/lib/server/booklets/ai-modes";

export const dynamic = "force-dynamic";

export async function PUT(request: Request) {
  return endpoint(request, async (actor) => {
    requireModule("booklets");
    return json(
      await updateAiModes(
        database(),
        actor,
        await readJson(request, aiModesUpdateSchema, 4000),
      ),
    );
  });
}
