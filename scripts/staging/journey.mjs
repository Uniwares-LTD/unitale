// A booklet journey on staging, used by the #64 measurements (stage 2 and the remaining
// checkpoints). It signs in as the staging test account, read from
// ~/.config/unitale/staging/test-account.json and never printed, starts a booklet (or
// presses Continue on one), and answers the Manager the way a hurried creator would: the
// first option of a choice, a short text for an open question, Approve for a version.
// It stops at a pause, a finished book or 15 minutes without a change.
//
// At the end it prints one summary line (also written to summary.txt): exchanges, median
// exchange time and database commands, refusals by class (the classes of
// scripts/dify/refusal-scan.mjs) and the final pause code. Exchanges, their times and
// refusals are read from the Manager's Dify runs created since the journey began, with the
// scan's read-only calls; commands are the median `dbCommands` of the app's `mcp-tool`
// runtime-log lines for this book, read from the file named by JOURNEY_RUNTIME_LOG (JSON
// lines, e.g. an export of the staging log). Without a source a figure is `n/a`.
//
// Usage: node scripts/staging/journey.mjs <label> [idea | resume:<productionId>]
// Evidence goes to output/journeys/<label>/ (git-ignored): log.jsonl, production.txt and
// screenshots. Playwright is not a dependency of the app: run
// `npx --yes --package @playwright/cli playwright-cli --version` once so the npx cache
// holds it, or point PLAYWRIGHT_MODULE at a folder whose node_modules has playwright.
import { createRequire } from "node:module";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  countByClass,
  finalCode,
  formatCounts,
  median,
  scanRuns,
} from "../dify/refusal-classes.mjs";

const ORIGIN = "https://unitale-staging.uniwares.co.uk";
const label = process.argv[2];
const idea =
  process.argv[3] ??
  "A small fox who learns to share her blanket on a cold night";
if (!label || !/^[\w.-]+$/.test(label)) {
  console.error(
    "Usage: node scripts/staging/journey.mjs <label> [idea | resume:<productionId>]",
  );
  process.exit(2);
}

function playwright() {
  const roots = process.env.PLAYWRIGHT_MODULE
    ? [process.env.PLAYWRIGHT_MODULE]
    : readdirSync(join(process.env.LOCALAPPDATA ?? "", "npm-cache/_npx"), {
        withFileTypes: true,
      })
        .filter((entry) => entry.isDirectory())
        .map((entry) =>
          join(process.env.LOCALAPPDATA, "npm-cache/_npx", entry.name),
        );
  for (const root of roots)
    if (existsSync(join(root, "node_modules/playwright")))
      return createRequire(join(root, "node_modules/"))("playwright");
  throw new Error(
    "Playwright not found: run `npx --yes --package @playwright/cli playwright-cli --version` or set PLAYWRIGHT_MODULE.",
  );
}

const dir = join("output/journeys", label);
mkdirSync(dir, { recursive: true });
const t0 = Date.now();
const log = (event) => {
  const line = JSON.stringify({
    s: Math.round((Date.now() - t0) / 1000),
    at: new Date().toISOString(),
    ...event,
  });
  appendFileSync(join(dir, "log.jsonl"), line + "\n");
  console.log(line);
};
let shots = 0;
const shot = (page, name) =>
  page
    .screenshot({
      path: join(dir, `${String(++shots).padStart(2, "0")}-${name}.png`),
    })
    .catch(() => {});

/** Opens a page, once more if the first load times out (stage 2a book 2). */
async function open(page, url) {
  try {
    await page.goto(url, { timeout: 45000 });
  } catch {
    log({ event: "retry-load", url });
    await page.goto(url, { timeout: 45000 });
  }
}

const account = JSON.parse(
  readFileSync(
    join(homedir(), ".config/unitale/staging/test-account.json"),
    "utf8",
  ),
);
const { chromium } = playwright();
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
let productionId;
/** The one summary line; every figure that cannot be read is `n/a`. */
async function summary() {
  const na = "n/a";
  try {
    const rows = (await scanRuns(Math.floor(t0 / 1000) - 60)).filter(
      (row) => row.exchanges > 0,
    );
    const times = rows.flatMap((row) => row.elapsed);
    const exchanges = rows.reduce((sum, row) => sum + row.exchanges, 0);
    const reasons = rows.flatMap((row) =>
      row.refusals.map((refusal) => refusal.reason),
    );
    let commands = [];
    const source = process.env.JOURNEY_RUNTIME_LOG;
    if (source && productionId)
      for (const line of readFileSync(source, "utf8").split("\n"))
        try {
          const entry = JSON.parse(line);
          if (
            entry.event === "mcp-tool" &&
            entry.productionId === productionId &&
            typeof entry.phases?.dbCommands === "number"
          )
            commands.push(entry.phases.dbCommands);
        } catch {
          // Not a log line.
        }
    const last = rows.sort((a, b) => b.createdAt - a.createdAt)[0];
    const code = last ? await finalCode(last.runId).catch(() => null) : null;
    const seconds = median(times);
    const cmds = median(commands);
    return (
      `summary: exchanges ${exchanges}, median exchange ${seconds === null ? na : seconds.toFixed(1) + " s"}, ` +
      `median commands ${cmds === null ? na : cmds}, refusals ${reasons.length} (${formatCounts(countByClass(reasons))}), ` +
      `final pause code ${code ?? na}`
    );
  } catch (error) {
    return `summary: unavailable (${String(error).slice(0, 120)})`;
  }
}
page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
try {
  await open(page, ORIGIN + "/account");
  await page.locator('input[type="email"]').first().fill(account.email);
  await page.locator('input[type="password"]').first().fill(account.password);
  await page.locator('input[type="password"]').first().press("Enter");
  await page.waitForFunction(
    () => !document.querySelector('input[type="password"]'),
    null,
    { timeout: 30000 },
  );
  log({ event: "signed-in" });

  if (idea.startsWith("resume:")) {
    productionId = idea.slice(7);
    await open(page, ORIGIN + "/books/" + productionId);
    const cont = page.getByRole("button", { name: "Continue", exact: true });
    // After the automatic allowance is used Book details offers "Retry failed step";
    // the creator presses that instead of Continue.
    const retry = page.getByRole("button", {
      name: "Retry failed step",
      exact: true,
    });
    // A book waiting for an answer has no Continue: the loop below answers its question.
    const waiting = await Promise.race([
      cont.waitFor({ timeout: 30000 }).then(
        () => false,
        () => null,
      ),
      page
        .locator("#book-question")
        .waitFor({ timeout: 30000 })
        .then(
          () => true,
          () => null,
        ),
    ]);
    if (waiting === null)
      throw new Error("The book shows neither Continue nor a question.");
    await shot(page, waiting ? "open-question" : "before-continue");
    if (!waiting) {
      // The retry lives in Book details; the pause notice offers only Continue.
      await page.getByRole("button", { name: "Book details" }).click();
      const retrying = await retry
        .waitFor({ timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      if (retrying) await retry.click();
      else {
        await page.keyboard.press("Escape");
        await cont.click();
      }
      log({ event: retrying ? "retried" : "continued", productionId });
    } else log({ event: "resumed-at-question", productionId });
  } else {
    await open(page, ORIGIN + "/books/new");
    await page.getByLabel("Your story idea").fill(idea);
    await page.getByRole("button", { name: "Send" }).click();
    const start = page.getByRole("button", { name: "Start my book" });
    await start.waitFor({ timeout: 30000 });
    await shot(page, "consent");
    await start.click();
    await page.waitForURL(/\/books\/[0-9a-f]{64}$/, { timeout: 90000 });
    productionId = page.url().split("/").pop();
    log({ event: "started", productionId });
  }
  writeFileSync(join(dir, "production.txt"), productionId);

  let lastAction = Date.now();
  // A question is answered once. It shows again only as a new question, after the book
  // has worked on the answer (stage 2a book 1 typed into a busy composer).
  // The same wording asked again 30 s after its answer was taken is a new question
  // (journey 5: the Manager repeated a checkpoint), answered again and logged.
  const answered = new Map();
  let notTaken = 0;
  const deadline = t0 + 60 * 60 * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    const approve = page.getByRole("button", { name: "Approve this version" });
    const legend = page.locator("#book-question");
    const reply = page.locator("#book-reply");
    const send = page.getByRole("button", { name: "Send" });
    if (
      (await approve.isVisible().catch(() => false)) &&
      (await approve.isEnabled().catch(() => false))
    ) {
      const subject = await page
        .locator("#book-change-target")
        .innerText()
        .catch(() => "");
      await shot(page, "approval");
      await approve.click();
      log({ event: "approved", subject: subject.slice(0, 120) });
      answered.clear();
      lastAction = Date.now();
      continue;
    }
    if (await legend.isVisible().catch(() => false)) {
      const prompt = (await legend.innerText().catch(() => "")).slice(0, 160);
      const before = answered.get(prompt);
      if (before && Date.now() - before < 30000) continue;
      if (before) log({ event: "question-repeated", prompt });
      const group = page
        .locator(
          '[aria-labelledby="book-question"], fieldset:has(#book-question)',
        )
        .first();
      const options = group.locator(
        'button:enabled, [role="checkbox"]:enabled, [role="radio"]:enabled, input:enabled',
      );
      const count = await options.count().catch(() => 0);
      if (count > 0) {
        const first = options.first();
        const text = (await first.innerText().catch(() => "")).slice(0, 60);
        await first.click();
        await page.waitForTimeout(400);
        if (await send.isEnabled().catch(() => false)) await send.click();
        // Answered only once the page took it: the question changed or its options closed.
        const taken = await page
          .waitForFunction(
            (before) => {
              const legend = document.querySelector("#book-question");
              return (
                !legend ||
                legend.textContent?.slice(0, 160) !== before ||
                !legend
                  .closest("fieldset, [aria-labelledby='book-question']")
                  ?.querySelector("button:enabled, input:enabled")
              );
            },
            prompt,
            { timeout: 10000 },
          )
          .then(() => true)
          .catch(() => false);
        if (!taken) {
          log({ event: "choice-not-taken", prompt });
          // Clicking again could toggle a multi-select off; three misses end the journey.
          if (++notTaken >= 3) {
            await shot(page, "stuck");
            break;
          }
          continue;
        }
        notTaken = 0;
        log({ event: "chose", prompt, option: text, options: count });
      } else if (await reply.isEnabled().catch(() => false)) {
        await reply.fill("Whatever you think is best, please go ahead.");
        await page.waitForTimeout(300);
        // The composer is ready only when Send is; a busy book keeps it disabled.
        if (!(await send.isEnabled().catch(() => false))) {
          await reply.fill("");
          continue;
        }
        await send.click();
        log({ event: "typed", prompt });
      } else continue;
      await shot(page, "answered");
      answered.set(prompt, Date.now());
      lastAction = Date.now();
      continue;
    }
    const body = await page
      .locator("main")
      .innerText()
      .catch(() => "");
    if (
      /your book is ready|read your book|download/i.test(body) &&
      Date.now() - lastAction > 30000
    ) {
      log({ event: "finished-text" });
      break;
    }
    if (
      Date.now() - lastAction > 20000 &&
      /Continue/.test(body) &&
      (await page
        .getByRole("button", { name: "Continue", exact: true })
        .isVisible()
        .catch(() => false))
    ) {
      await shot(page, "paused");
      log({ event: "paused", tail: body.slice(-400) });
      break;
    }
    if (Date.now() - lastAction > 15 * 60 * 1000) {
      log({ event: "idle-15min", tail: body.slice(-300) });
      break;
    }
  }
  await shot(page, "end");
  log({ event: "end", url: page.url(), errors: errors.slice(0, 5) });
  const line = await summary();
  writeFileSync(join(dir, "summary.txt"), line + "\n");
  console.log(line);
} catch (error) {
  await shot(page, "error");
  log({
    event: "error",
    message: String(error).slice(0, 400),
    url: page.url(),
  });
  process.exitCode = 1;
} finally {
  await browser.close();
}
