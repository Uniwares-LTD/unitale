import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { removeStale } from "../scripts/mongo-temp.mjs";

test("a sweep removes only database folders that no process uses", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mongo-sweep-"));
  const saved = ["TEMP", "TMP", "TMPDIR"].map(
    (name) => [name, process.env[name]] as const,
  );
  t.after(() => {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  for (const [name] of saved) process.env[name] = temp;
  assert.equal(os.tmpdir(), temp);

  const ended = spawnSync(process.execPath, ["-e", ""]).pid;
  const live = process.pid;
  function folder(
    name: string,
    state: { mongod?: number; owner?: number; old?: boolean },
  ) {
    const directory = path.join(temp, name);
    fs.mkdirSync(directory);
    if (state.mongod)
      fs.writeFileSync(
        path.join(directory, "mongod.lock"),
        `${state.mongod}\n`,
      );
    if (state.owner)
      fs.writeFileSync(
        path.join(directory, "test-owner.json"),
        JSON.stringify({ pid: state.owner, runner: ended }),
      );
    if (state.old) {
      const past = new Date(Date.now() - 3_600_000);
      for (const file of fs.readdirSync(directory))
        fs.utimesSync(path.join(directory, file), past, past);
      fs.utimesSync(directory, past, past);
    }
  }
  folder("mongo-mem-killed", { mongod: ended, owner: ended });
  folder("mongo-mem-killed-early", { owner: ended });
  folder("mongo-mem-unguarded-old", { mongod: ended, old: true });
  folder("mongo-mem-half-deleted.stale", {});
  folder("mongo-mem-running", { mongod: live, owner: ended, old: true });
  folder("mongo-mem-restarting", { mongod: ended, owner: live, old: true });
  folder("mongo-mem-unguarded-new", { mongod: ended });
  folder("mongo-mem-starting", {});
  folder("other-old", { old: true });

  assert.equal(removeStale(), 4);
  assert.deepEqual(fs.readdirSync(temp).sort(), [
    "mongo-mem-restarting",
    "mongo-mem-running",
    "mongo-mem-starting",
    "mongo-mem-unguarded-new",
    "other-old",
  ]);
});
