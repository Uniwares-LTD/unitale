// The widths booklet pictures are served in, and the version of the recipe that makes
// them (part of the picture URL, so a changed recipe never meets a cached copy). Safe for
// the browser: the server derives its size table from these.
export const pictureWidths = [160, 480, 1080] as const;
export type PictureWidth = (typeof pictureWidths)[number];
// Bump with any change to the recipe (the size table in runs/asset-variants.ts); a test
// ties this number to a hash of that table.
export const pictureRecipe = 1;

/** The width a picture request asks for, or null for the original: only an exact ladder
 * width in the first `w`, and never for a download. */
export function pictureWidthOf(query: URLSearchParams): PictureWidth | null {
  if (query.has("download")) return null;
  const asked = query.get("w");
  return pictureWidths.find((width) => String(width) === asked) ?? null;
}

/** A picture URL for one width, or the original when no width is given. */
export function sizedPictureUrl(url: string, width?: PictureWidth) {
  return width ? `${url}?w=${width}&v=${pictureRecipe}` : url;
}
/** A `srcset` over the whole ladder, for the widths smaller than the original. */
export const pictureSrcSet = (url: string) =>
  url.includes("?")
    ? undefined
    : pictureWidths
        .map((width) => `${sizedPictureUrl(url, width)} ${width}w`)
        .join(", ");

/**
 * A `next/image` loader for booklet pictures: the smallest stored width that covers the
 * requested one (the largest for anything wider). Other sources are left as they are.
 */
export const pictureLoader = ({
  src,
  width,
}: {
  src: string;
  width: number;
}) => {
  if (!src.startsWith("/api/booklets/") || src.includes("?")) return src;
  return sizedPictureUrl(
    src,
    pictureWidths.find((candidate) => candidate >= width) ??
      pictureWidths[pictureWidths.length - 1],
  );
};
