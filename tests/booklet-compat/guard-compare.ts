import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const python =
  process.env.BOOKLET_PYTHON ??
  (existsSync("output/tooling/python312/python.exe")
    ? resolve("output/tooling/python312/python.exe")
    : "python3");

/** Run one Code node's `main` from its source text. Isolated pure code, not a Dify engine. */
export function runCode(
  code: string,
  args: Record<string, unknown>,
  timeout = 5000,
) {
  const result = spawnSync(
    python,
    [
      "-c",
      "import json,sys; v=json.load(sys.stdin); s={}; exec(compile(v['code'],'<actual-dsl-code>','exec'),s); print(json.dumps(s['main'](**v['args']),ensure_ascii=False))",
    ],
    {
      input: JSON.stringify({ code, args }),
      encoding: "utf8",
      timeout,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}

/** Revision 29's Manager, frozen whole: package 0.4.0 removes most of its nodes (#64). */
export const managerRev29Path =
  "tests/booklet-compat/fixtures/manager-rev29.yaml";
