import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

function run(temp: string, mode: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    GUARD_FIXTURE: mode,
  };
  // Otherwise the nested runner reports to this one instead of running files.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const child = spawn(
    process.execPath,
    [
      "--require",
      "./scripts/mongo-guard.mjs",
      "--test",
      "tests/accounts/fixtures/mongo-guard.test.mjs",
    ],
    {
      env,
      // On POSIX, a group of its own so that the test file can be killed too.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (output += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (output += text));
  return { child, output: () => output };
}
const folders = (temp: string) =>
  fs.readdirSync(temp).filter((name) => name.startsWith("mongo-mem-"));
const ended = async (child: ChildProcess) => (await once(child, "close"))[0];

test(
  "runs leave no database folder in Temp",
  { concurrency: true },
  async (t) => {
    const subtest = (
      name: string,
      body: (temp: string) => Promise<void>,
    ): Promise<void> =>
      t.test(name, async (s) => {
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mongo-guard-"));
        s.after(() =>
          fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10 }),
        );
        await body(temp);
      });
    await Promise.all([
      ...(
        [
          ["passes", 0],
          ["stop-skips-cleanup", 0],
          ["setup-exits", 1],
          ["import-throws", 1],
        ] as const
      ).map(([mode, code]) =>
        subtest(mode, async (temp) => {
          const { child, output } = run(temp, mode);
          assert.equal(await ended(child), code, output());
          assert.deepEqual(folders(temp), [], output());
        }),
      ),
      subtest("a killed run is cleaned by the next one", async (temp) => {
        const { child, output } = run(temp, "hangs");
        const closed = ended(child);
        while (
          !folders(temp).some((name) =>
            fs.existsSync(path.join(temp, name, "mongod.lock")),
          )
        ) {
          assert.equal(child.exitCode, null, output());
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid!, "SIGKILL");
        await closed;
        // Its database may still be ending, so this run may need its own exit sweep.
        const next = run(temp, "passes");
        assert.equal(await ended(next.child), 0, next.output());
        assert.deepEqual(folders(temp), [], next.output());
      }),
    ]);
  },
);
