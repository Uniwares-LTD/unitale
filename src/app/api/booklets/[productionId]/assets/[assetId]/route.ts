import { requestBookletApplication } from "@/lib/server/booklets/application-request";
import { pictureResponse } from "@/lib/server/booklets/picture-response";
import { endpoint } from "@/lib/server/http";
import { requireVerified } from "@/lib/server/session";
import { pictureDisposition } from "@/project/booklets/download-name";
import { pictureWidthOf } from "@/project/booklets/picture-sizes";

export const dynamic = "force-dynamic";

// Owned picture bytes. Booklet IDs never go through generic Run asset routes. Every
// read rechecks session, ownership and attachment (#64). `?w=` picks one of the stored
// WebP widths; anything else, and every download, is the original.
export async function GET(
  request: Request,
  context: { params: Promise<{ productionId: string; assetId: string }> },
) {
  return endpoint(request, async (actor) => {
    const session = requireVerified(actor);
    const { productionId, assetId } = await context.params;
    const application = requestBookletApplication(session);
    const query = new URL(request.url).searchParams;
    const width = pictureWidthOf(query);
    const picture = width
      ? await application.picture(productionId, assetId, width)
      : null;
    if (picture?.variant)
      return pictureResponse({ ...picture.variant, disposition: "inline" });
    const original = await application.original(productionId, assetId);
    return pictureResponse({
      bytes: original.bytes,
      mime: original.mime,
      disposition: pictureDisposition(
        query.get("download"),
        original.mime,
        original.simulated,
      ),
      transient: picture?.transient,
    });
  });
}
