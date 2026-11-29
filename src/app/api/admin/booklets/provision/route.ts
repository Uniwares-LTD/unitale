import { endpoint, json, readJson } from "@/lib/server/http";
import { database } from "@/lib/server/mongo";
import { requireModule } from "@/lib/server/modules";
import {
  bookletProvisionSchema,
  provisionBookletPolicy,
} from "@/lib/server/booklets/provisioning";

export const dynamic = "force-dynamic";

// Preview (apply: false) or apply one trusted booklet workflow policy.
export async function POST(request: Request) {
  return endpoint(request, async (actor) => {
    requireModule("booklets");
    return json(
      await provisionBookletPolicy(
        database(),
        actor,
        await readJson(request, bookletProvisionSchema, 16000),
      ),
    );
  });
}
