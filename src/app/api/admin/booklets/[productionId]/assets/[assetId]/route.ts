import { adminBookletPicture } from "@/lib/server/booklets/admin-books";
import { endpoint } from "@/lib/server/http";
import { database } from "@/lib/server/mongo";
import { pictureDisposition } from "@/project/booklets/download-name";

export const dynamic = "force-dynamic";

// A booklet picture for the administrator's read-only view (#228). Reads only:
// no wallet, account or booklet writes. Opening the book is audited; each
// picture is not, so a 10-page book does not add 11 audit rows.
export async function GET(
  request: Request,
  context: { params: Promise<{ productionId: string; assetId: string }> },
) {
  return endpoint(request, async (actor) => {
    const { productionId, assetId } = await context.params;
    const original = await adminBookletPicture(
      database(),
      actor,
      productionId,
      assetId,
    );
    return new Response(new Uint8Array(original.bytes), {
      headers: {
        "Content-Type": original.mime,
        "Content-Length": String(original.bytes.length),
        "Content-Disposition": pictureDisposition(
          new URL(request.url).searchParams.get("download"),
          original.mime,
          original.simulated,
        ),
        // Never shared: another administrator's later access check must run.
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
