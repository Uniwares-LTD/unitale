import "server-only";

// One response for an owned picture, original or width variant. A picture's ID (with a
// width) never points to different content, so the browser keeps its private copy; only
// a stand-in for a copy that could not be made this time (`transient`) is not kept.
export function pictureResponse({
  bytes,
  mime,
  disposition,
  transient = false,
}: {
  bytes: Buffer;
  mime: string;
  disposition: string;
  transient?: boolean;
}) {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": mime,
      "Content-Length": String(bytes.length),
      "Content-Disposition": disposition,
      "Cache-Control": transient
        ? "private, no-store"
        : "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
