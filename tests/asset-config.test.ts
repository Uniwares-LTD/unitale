import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseAssetConfig,
  assetByteLimit,
  imageByteLimit,
} from "../src/lib/config/assets";
test("private asset config defaults to Mongo and validates explicit server-only S3 settings", () => {
  assert.deepEqual(parseAssetConfig({}), { mode: "mongo" });
  assert.equal(assetByteLimit(parseAssetConfig({})), 8 * 1024 * 1024);
  const env = {
    APP_ENV: "production",
    ASSET_STORE: "s3",
    ASSET_S3_ENDPOINT: "https://objects.example.test",
    ASSET_S3_REGION: "us-east-1",
    ASSET_S3_BUCKET: "private-assets",
    ASSET_S3_ACCESS_KEY_ID: "fixture",
    ASSET_S3_SECRET_ACCESS_KEY: "secret-fixture",
  };
  const config = parseAssetConfig(env);
  assert.equal(assetByteLimit(config), 64 * 1024 * 1024);
  assert.equal(imageByteLimit(config), 20 * 1024 * 1024);
  for (const override of [
    { ASSET_STORE: "public" },
    { ASSET_S3_ENDPOINT: "http://objects.example.test" },
    { ASSET_S3_ENDPOINT: "https://name:secret-fixture@objects.example.test" },
    { ASSET_S3_ENDPOINT: "https://objects.example.test/path" },
    { ASSET_S3_ENDPOINT: "https://objects.example.test?key=secret-fixture" },
    { ASSET_S3_PREFIX: "../other" },
    { ASSET_S3_BUCKET: "bad..bucket" },
    { ASSET_S3_FORCE_PATH_STYLE: "yes" },
    { ASSET_S3_SECRET_ACCESS_KEY: "" },
  ]) {
    assert.throws(
      () => parseAssetConfig({ ...env, ...override }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes("secret-fixture"));
        return true;
      },
    );
  }
  assert.equal(
    parseAssetConfig({
      ...env,
      APP_ENV: "local",
      ASSET_S3_ENDPOINT: "http://127.0.0.1:9000",
    }).mode,
    "s3",
  );
  assert.throws(() =>
    parseAssetConfig({ ...env, ASSET_S3_ENDPOINT: "http://127.0.0.1:9000" }),
  );
});

test("the MongoDB byte store, explicit or by default, is refused outside local work", () => {
  for (const APP_ENV of ["staging", "production"])
    for (const env of [{ APP_ENV }, { APP_ENV, ASSET_STORE: "mongo" }])
      assert.throws(
        () => parseAssetConfig(env),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /ASSET_STORE=s3/);
          assert.match(error.message, /ASSET_STORE=fs/);
          return true;
        },
      );
  // Local work keeps the credential-free default; an unset APP_ENV is local.
  for (const env of [
    {},
    { APP_ENV: "local" },
    { APP_ENV: "local", ASSET_STORE: "mongo" },
  ])
    assert.deepEqual(parseAssetConfig(env), { mode: "mongo" });
});

test("the file store is selected only locally with an absolute root", () => {
  const env = {
    APP_ENV: "local",
    ASSET_STORE: "fs",
    ASSET_FS_ROOT: process.cwd(),
  };
  const config = parseAssetConfig(env);
  assert.equal(config.mode, "fs");
  assert.equal(assetByteLimit(config), 64 * 1024 * 1024);
  for (const override of [
    { ASSET_FS_ROOT: "" },
    { ASSET_FS_ROOT: "relative/path" },
    { APP_ENV: undefined },
    { APP_ENV: "staging" },
    { APP_ENV: "production" },
  ])
    assert.throws(() => parseAssetConfig({ ...env, ...override }));
});

test("the module selections that need the asset store match the shared table used by the deployment tooling", async () => {
  const { readFile } = await import("node:fs/promises");
  const { requiredConfigurationsFor } = await import("../src/lib/project");
  const table = JSON.parse(
    await readFile(
      new URL("./fixtures/asset-module-rule.json", import.meta.url),
      "utf8",
    ),
  ) as { cases: { modules: string[]; assets: boolean }[] };
  assert.equal(table.cases.length, 128);
  for (const { modules, assets } of table.cases) {
    const required = requiredConfigurationsFor(modules as never[]);
    assert.equal(
      required.has("assets") || required.has("runs"),
      assets,
      modules.join(",") || "(none)",
    );
  }
});
