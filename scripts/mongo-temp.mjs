import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// mongodb-memory-server keeps each disposable database in a `mongo-mem-*` folder
// in Temp and deletes it only after a complete stop. This file removes the folders
// that killed runs leave behind. It never touches a database that is still in use.
const PREFIX = "mongo-mem-";
const STALE = ".stale";
const OWNER = "test-owner.json";
// Without an owner record (runs started without the guard) a folder with no live
// mongod may still be starting or restarting, so only an idle one is stale.
const IDLE_MS = 10 * 60_000;

export const pause = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code !== "ESRCH";
  }
}

function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    // Any other error means that something holds the file, so it is in use.
    return error.code === "ENOENT" ? "" : null;
  }
}

function owner(directory) {
  try {
    return JSON.parse(read(path.join(directory, OWNER)) || "null");
  } catch {
    return null;
  }
}

function idle(directory) {
  const newest = Math.max(
    fs.statSync(directory).mtimeMs,
    ...fs
      .readdirSync(directory)
      .map((name) => fs.statSync(path.join(directory, name)).mtimeMs),
  );
  return Date.now() - newest > IDLE_MS;
}

/** Records which test process, and which test runner, a folder belongs to. */
export function claim(directory) {
  fs.writeFileSync(
    path.join(directory, OWNER),
    JSON.stringify({ pid: process.pid, runner: process.ppid }),
  );
}

/** Deletes a folder, waiting for Windows to release the files of a dead mongod. */
export function remove(directory, waitMs = 5000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
      return true;
    } catch {
      if (Date.now() >= deadline) return false;
      pause(100);
    }
  }
}

/** One pass. `pending` counts folders whose processes are only now ending. */
function sweep() {
  let removed = 0;
  let pending = 0;
  for (const entry of fs.readdirSync(os.tmpdir(), { withFileTypes: true })) {
    // A link is not a directory here, so a sweep never follows one.
    if (!entry.name.startsWith(PREFIX) || !entry.isDirectory()) continue;
    let directory = path.join(os.tmpdir(), entry.name);
    try {
      if (!directory.endsWith(STALE)) {
        const lock = read(path.join(directory, "mongod.lock"));
        const running = lock === null || alive(Number.parseInt(lock, 10));
        const record = owner(directory);
        if (running || (record ? alive(record.pid) : !idle(directory))) {
          if (record && (record.runner === process.pid || !alive(record.pid)))
            pending++;
          continue;
        }
        // Claim it in one step: Windows refuses to rename a folder in use, and
        // only one of several sweeps running at the same time can succeed.
        fs.renameSync(directory, directory + STALE);
        directory += STALE;
      }
      if (remove(directory, 0)) removed++;
      else pending++;
    } catch (error) {
      // Another sweep or the database's own cleanup got there first.
      if (error.code !== "ENOENT") pending++;
    }
  }
  return { removed, pending };
}

/**
 * Removes the folders of runs that have ended. With `waitMs`, also waits that long
 * for processes that were just killed: the library ends an orphaned mongod within
 * about two seconds. Cleanup must never fail a run, so errors are only reported.
 */
export function removeStale(waitMs = 0) {
  const deadline = Date.now() + waitMs;
  let removed = 0;
  try {
    for (;;) {
      const pass = sweep();
      removed += pass.removed;
      if (!pass.pending || Date.now() >= deadline) break;
      pause(200);
    }
  } catch (error) {
    console.warn("Could not check Temp for old test databases:", error.message);
  }
  if (removed)
    console.log(
      `Removed ${removed} test database folder${removed === 1 ? "" : "s"} left in Temp by ended runs.`,
    );
  return removed;
}
