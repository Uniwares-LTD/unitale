import { createRequire } from "node:module";
import { claim, remove, removeStale } from "./mongo-temp.mjs";

// Loaded with `--require` by the test commands that start a disposable MongoDB, and
// imported by the scripts that do. Node loads `--import` only in the test files, but
// `--require` also in the test runner, which has to clean up after files it stopped.
// So this file must not use top-level await. A test's own `stop()` stays the normal cleanup.
// This covers what it cannot: errors before `stop()`, a `stop()` that fails, a
// process that exits early, and (at the next start) runs that were killed.
const require = createRequire(import.meta.url);
const GRACE_MS = 15_000;
// The environment is inherited, so also check that this process is a test file.
const testFile =
  !!process.env.NODE_TEST_CONTEXT &&
  /\.test\.[cm]?[jt]sx?$/.test(process.argv[1] ?? "");
const runner = !testFile && process.execArgv.includes("--test");

if (!testFile) removeStale();
if (runner) {
  // Test files that the runner stopped could not clean up after themselves.
  process.on("exit", () => removeStale(5000));
} else {
  const { MongoMemoryServer } = require("mongodb-memory-server");
  const folders = new Map();
  const start = MongoMemoryServer.prototype.getStartOptions;
  if (typeof start !== "function")
    throw new Error("mongodb-memory-server changed: update mongo-guard.mjs.");
  MongoMemoryServer.prototype.getStartOptions = async function (...args) {
    const options = await start.apply(this, args);
    // Set only for the library's own Temp folder, never for a chosen dbPath.
    const directory = options.data.tmpDir;
    if (directory) {
      claim(directory);
      folders.set(directory, this);
    }
    return options;
  };
  process.on("exit", () => {
    for (const [directory, server] of folders) {
      server.instanceInfo?.instance.mongodProcess?.kill("SIGKILL");
      if (!remove(directory))
        console.warn(`Could not remove the test database in ${directory}.`);
    }
  });
  if (testFile) {
    const { after } = require("node:test");
    // A database that nothing stops keeps the file running forever. Runs before the
    // file's own `after` hooks, so give those time to stop it first.
    // Node also runs it early if a file awaits at top level between its tests, so
    // register all tests before such an await.
    after(() => {
      const check = () => {
        const instances = [...folders.values()]
          .map((server) => server.instanceInfo?.instance)
          .filter(
            (instance) =>
              instance?.mongodProcess?.exitCode === null &&
              instance.mongodProcess.signalCode === null,
          );
        if (!instances.length) return;
        if (instances.some((instance) => instance.stopPromise)) {
          setTimeout(check, 1000).unref();
          return;
        }
        console.error("The test file ended without stopping its database.");
        process.exit(process.exitCode || 1);
      };
      setTimeout(check, GRACE_MS).unref();
    });
  } else {
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ])
      process.once(signal, () => {
        // Leave a clean shutdown to a host that has its own handler, such as Vitest.
        if (!process.listenerCount(signal)) process.exit(code);
      });
  }
}
