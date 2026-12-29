/* eslint-disable @typescript-eslint/no-explicit-any -- Model answers are read as untyped JSON, as Dify reads them. */
// Opt-in: one small book with a real model behind the package's real prompts (#271). The
// simulator's own Manager never reads a prompt, so it cannot slip as a model does.
//
//   SIM_CLAUDE=haiku node --conditions=react-server --require ./scripts/mongo-guard.mjs \
//     --import tsx --test tests/simulation/claude-smoke.ts
//
// - SIM_CLAUDE   the model, and the opt-in: without it nothing runs. It is not a
//                `.test.ts`, so no test command picks it up. It uses your own Claude sign-in
//                and its allowance.
// - SIM_PARTS    who the model plays, by comma: "manager" (default), "story-planner",
//                "manuscript", "art-director", "page-composer", "quality-reviewer".
// - SIM_CALLS    it stops before one call more (60).
// - CLAUDE_BIN   the command (claude).
//
// It finds slips to look at. It accepts no prompt: staging runs another model, with its own
// settings, and `scripts/dify/decide-score.mjs` replays that one. A slip worth keeping
// becomes a journey in `booklet-faults.test.ts`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { startSimulation, type ModelCall } from "./booklet-simulation";

const model = process.env.SIM_CLAUDE;
const known = [
  "manager",
  "story-planner",
  "manuscript",
  "art-director",
  "page-composer",
  "quality-reviewer",
];
const parts = (process.env.SIM_PARTS ?? "manager")
  .split(",")
  .map((part) => part.trim());
const most = Number(process.env.SIM_CALLS ?? 60);

/** One answer of `claude -p`: no tools, no settings, no repository files: only the package's prompt. */
const claude = ({ messages, schema }: ModelCall) =>
  new Promise<any>((resolve, reject) => {
    const child = spawn(
      process.env.CLAUDE_BIN ?? "claude",
      // prettier-ignore
      [
        "-p", "--model", model!, "--tools", "", "--setting-sources", "",
        "--strict-mcp-config", "--no-session-persistence",
        "--output-format", "json", "--json-schema", JSON.stringify(schema),
        "--system-prompt", messages[0].text,
      ],
      {
        // Away from the repository's guides, and without the keys in this shell.
        cwd: tmpdir(),
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          USER: process.env.USER,
        },
        timeout: 300_000,
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (err += data));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code, signal) => {
      try {
        const result = JSON.parse(out);
        assert.ok(!result.is_error, String(result.result));
        assert.ok(result.structured_output, "No structured answer");
        resolve(result);
      } catch (error) {
        reject(
          new Error(
            `claude (${signal ?? code}): ${(error as Error).message} ${err}`,
          ),
        );
      }
    });
    child.stdin.end(messages.at(-1)!.text);
  });

test(
  "a real model makes a small book",
  { skip: !model && "opt-in: set SIM_CLAUDE to a model" },
  async (t) => {
    assert.ok(most > 0, "SIM_CALLS is a number of calls");
    for (const part of parts)
      assert.ok(known.includes(part), `SIM_PARTS: no part "${part}"`);
    mkdirSync("output", { recursive: true });
    const file = `output/claude-smoke-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
    const failed: string[] = [];
    let calls = 0;
    let listUsd = 0;
    const sim = await startSimulation(t);
    try {
      const b = await sim.newBook(
        // As the example book's brief: Mira, and no place.
        {
          characters: [
            { id: "hero", name: "Mira" },
            { id: "friend", name: "Leo" },
          ],
          places: [],
          pages: 2,
        },
        {
          model: {
            parts,
            async ask(call) {
              try {
                assert.ok(calls < most, `Stopped at ${most} calls (SIM_CALLS)`);
                calls++;
                const { structured_output: answer, total_cost_usd } =
                  await claude(call);
                listUsd += total_cost_usd ?? 0;
                const { part, node, messages } = call;
                appendFileSync(
                  file,
                  JSON.stringify({
                    part,
                    node,
                    asked: messages.at(-1)!.text,
                    answer,
                  }) + "\n",
                );
                return answer;
              } catch (error) {
                // A specialist's failed call is an ordinary failure to the app.
                failed.push(`${call.part}: ${(error as Error).message}`);
                throw error;
              }
            },
          },
        },
      );
      let run;
      let runs = 0;
      do {
        run = await b.run(({ options }) =>
          options?.length
            ? { choices: [options[0].id] }
            : { text: "Yes. Please go on with the book." },
        );
        for (const { action, reason } of run.refusals)
          t.diagnostic(`refused ${action}: ${reason}`);
      } while (
        /step limit/.test(run.view.text) &&
        !failed.length &&
        ++runs < 5
      );
      t.diagnostic(`${run.end}: ${run.view.text}`);
      assert.equal(run.end, "complete", run.view.text);
    } finally {
      for (const reason of failed) t.diagnostic(`failed ${reason}`);
      t.diagnostic(
        `${calls} calls, about $${listUsd.toFixed(2)} at list price; ${file}`,
      );
      await sim.stop();
    }
    assert.ok(calls > 0, "The model was never asked");
    assert.deepEqual(failed, []);
  },
);
