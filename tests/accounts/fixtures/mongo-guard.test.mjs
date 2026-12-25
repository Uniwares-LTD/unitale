// Run only by ../mongo-guard.test.ts, in its own process and Temp folder.
import { test } from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";

const mode = process.env.GUARD_FIXTURE;
if (mode === "import-throws") {
  await MongoMemoryServer.create();
  throw new Error("fixture failure");
}
test("fixture", async () => {
  const mongo = await MongoMemoryServer.create();
  if (mode === "setup-exits") process.exit(1);
  if (mode === "hangs") {
    console.log("fixture database ready");
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
  // The library also skips its cleanup, without an error, when a stop fails.
  if (mode === "stop-skips-cleanup")
    return mongo.stop({ doCleanup: false, force: false });
  await mongo.stop();
});
