import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { accountSuites } from "../scripts/validation-project.mjs";
import { checkTimeout, select } from "../scripts/validation-scope.mjs";

const names = (file: string) => select([file]).map((check) => check.name);
test("theme and conversation edits route to rendering and keyboard review", () => {
  for (const file of [
    "src/project/theme.css",
    "src/project/components/conversation/composer.tsx",
  ]) {
    const checks = names(file);
    for (const check of ["manual:ui", "manual:composer-keyboard"])
      assert.ok(checks.includes(check));
    for (const check of ["test:accounts", "test:deployment", "audit:quality"])
      assert.ok(!checks.includes(check));
  }
});
test("Booklet persistence, schemas and account dependencies select their consumers", () => {
  for (const file of [
    "src/lib/server/booklets/repository-v2.ts",
    "src/project/booklets/contracts-v2.ts",
  ]) {
    const checks = names(file);
    for (const check of [
      "test:booklet-repositories",
      "test:booklet-application",
      "test:booklet-modules",
      "check:docs",
    ])
      assert.ok(checks.includes(check));
  }
  const creditChecks = names("src/lib/server/credits.ts");
  assert.ok(creditChecks.includes("test:accounts"));
  assert.ok(creditChecks.includes("test:booklet-modules"));
});
test("a complete account run is not followed by the Booklet suites it contains", () => {
  const repository = "src/lib/server/booklets/repository-v2.ts";
  // Without the complete run, a Booklet change still selects each of them.
  for (const suite of accountSuites)
    assert.ok(names(repository).includes(suite));
  assert.ok(!names(repository).includes("test:accounts"));

  const both = select([repository, "scripts/dify/sync.mjs"]);
  const selected = both.map((check) => check.name);
  assert.deepEqual(
    selected.filter((name) => accountSuites.includes(name)),
    [],
  );
  // The suites outside tests/accounts still run, and the path is still reported.
  for (const suite of ["test:booklet-modules", "test:booklet-compat"])
    assert.ok(selected.includes(suite));
  assert.ok(
    both
      .find((check) => check.name === "test:accounts")
      ?.paths.includes(repository),
  );
});
test("every skipped Booklet suite runs only files of the account suite", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const complete = "tests/accounts/*.test.ts";
  assert.ok(scripts["test:accounts"].endsWith(" " + complete));
  const command = scripts["test:accounts"].slice(0, -complete.length);
  for (const suite of accountSuites) {
    assert.ok(scripts[suite].startsWith(command), suite);
    for (const file of scripts[suite].slice(command.length).split(" "))
      assert.match(file, /^tests\/accounts\/[^/*]+\.test\.ts$/, suite);
  }
});
test("account checks get a longer time limit, and one setting overrides every limit", () => {
  for (const name of ["test:accounts", "test:accounts:files", ...accountSuites])
    assert.equal(checkTimeout(name), 1200000, name);
  for (const name of ["typecheck", "test", "test:booklet-compat"])
    assert.equal(checkTimeout(name), 300000, name);
  assert.equal(checkTimeout("test:accounts", "1500"), 1500);
  for (const invalid of ["", "0", "-1", "1.5", "soon", "2147483648"])
    assert.throws(
      () => checkTimeout("test", invalid),
      /Invalid VALIDATE_CHECK_TIMEOUT_MS/,
    );
});
