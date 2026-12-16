import { endpoint, json, readJson } from "@/lib/server/http";
import { database } from "@/lib/server/mongo";
import { requireModule } from "@/lib/server/modules";
import {
  managerModelUpdateSchema,
  updateManagerModel,
} from "@/lib/server/booklets/manager-model";

export const dynamic = "force-dynamic";

export async function PUT(request: Request) {
  return endpoint(request, async (actor) => {
    requireModule("booklets");
    return json(
      await updateManagerModel(
        database(),
        actor,
        await readJson(request, managerModelUpdateSchema, 4000),
      ),
    );
  });
}
