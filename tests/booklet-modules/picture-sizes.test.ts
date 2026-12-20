import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { pictureResponse } from "../../src/lib/server/booklets/picture-response";
import {
  assetSizes,
  bookletSizes,
  buildAssetVariants,
} from "../../src/lib/server/runs/asset-variants";
import {
  pictureLoader,
  pictureRecipe,
  pictureSrcSet,
  pictureWidthOf,
  pictureWidths,
  sizedPictureUrl,
} from "../../src/project/booklets/picture-sizes";

const image = (width: number, height: number) =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background: "#775533",
      noise: { type: "gaussian", mean: 128, sigma: 50 },
    },
  })
    .png()
    .toBuffer();

test("the booklet size table matches the widths the browser asks for", () => {
  assert.deepEqual(
    Object.values(bookletSizes).map((size) => size.width),
    [...pictureWidths],
  );
  assert.deepEqual(
    Object.keys(bookletSizes),
    pictureWidths.map((w) => `w${w}`),
  );
});

test("a booklet table gives width-bound WebP copies, never an enlargement", async () => {
  const original = await image(1300, 2000);
  const variants = await buildAssetVariants(original, true, bookletSizes);
  assert.deepEqual(Object.keys(variants), ["w160", "w480", "w1080"]);
  for (const [size, { width }] of Object.entries(bookletSizes)) {
    const info = await sharp(
      Buffer.from(
        (variants as Record<string, { base64?: string }>)[size].base64!,
        "base64",
      ),
    ).metadata();
    assert.equal(info.format, "webp");
    assert.equal(info.width, width);
    assert.equal(info.height, Math.round((2000 * width) / 1300));
  }
  const small = await buildAssetVariants(
    await image(300, 300),
    true,
    bookletSizes,
  );
  for (const variant of Object.values(small)) assert.ok(variant!.width <= 300);
});

test("the Run table is unchanged by default", async () => {
  const variants = await buildAssetVariants(await image(1600, 800));
  assert.deepEqual(Object.keys(variants), Object.keys(assetSizes));
  assert.equal(variants.thumb!.width, 400);
});

test("picture URLs and the loader snap to the ladder", () => {
  const url = "/api/booklets/p/assets/a";
  assert.equal(sizedPictureUrl(url), url);
  assert.equal(sizedPictureUrl(url, 160), `${url}?w=160&v=${pictureRecipe}`);
  assert.equal(pictureLoader({ src: url, width: 300 }), `${url}?w=480&v=1`);
  assert.equal(pictureLoader({ src: url, width: 4000 }), `${url}?w=1080&v=1`);
  assert.equal(
    pictureLoader({ src: "/elsewhere.png", width: 300 }),
    "/elsewhere.png",
  );
  assert.equal(
    pictureLoader({ src: `${url}?w=160`, width: 300 }),
    `${url}?w=160`,
  );
  assert.match(
    String(pictureSrcSet(url)),
    /w=160&v=1 160w, .*w=480&v=1 480w, .*w=1080&v=1 1080w$/,
  );
});

test("only an exact ladder width, first of several, and never a download, picks a copy", () => {
  const width = (query: string) => pictureWidthOf(new URLSearchParams(query));
  for (const accepted of pictureWidths)
    assert.equal(width(`w=${accepted}`), accepted);
  for (const refused of [
    "w=0",
    "w=-1",
    "w=1e3",
    "w=0480",
    "w=%20160",
    "w=159",
    "w=99999",
    "w=abc",
    "w=",
    "",
  ])
    assert.equal(width(refused), null, refused);
  assert.equal(width("w=480&w=160"), 480);
  assert.equal(width("w=abc&w=160"), null);
  assert.equal(width("download=1&w=160"), null);
  assert.equal(width("w=160&download="), null);
});

test("a source that already has a query gets no srcset", () => {
  assert.equal(pictureSrcSet("/api/booklets/p/assets/a?w=160"), undefined);
});

test("the recipe number moves with the size table", () => {
  // Change the recipe number with the table: a cached copy is keyed by it.
  const hash = createHash("sha256")
    .update(JSON.stringify(bookletSizes))
    .digest("hex")
    .slice(0, 12);
  assert.deepEqual([pictureRecipe, hash], [1, "50e5d9478399"]);
});

test("a copy that could not be made is not cached as final", () => {
  const real = pictureResponse({
    bytes: Buffer.from("x"),
    mime: "image/webp",
    disposition: "inline",
  });
  assert.equal(
    real.headers.get("cache-control"),
    "private, max-age=31536000, immutable",
  );
  assert.equal(real.headers.get("content-type"), "image/webp");
  assert.equal(real.headers.get("content-disposition"), "inline");
  assert.equal(real.headers.get("x-content-type-options"), "nosniff");
  const stand = pictureResponse({
    bytes: Buffer.from("x"),
    mime: "image/png",
    disposition: "inline",
    transient: true,
  });
  assert.equal(stand.headers.get("cache-control"), "private, no-store");
});
