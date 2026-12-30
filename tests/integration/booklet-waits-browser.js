/* eslint-disable @typescript-eslint/no-unused-expressions -- Playwright CLI evaluates the function. */
// #64, checkpoint 7: the step line, the long-wait line, the four stages and the
// drafted pause message with Continue. Run with the owned browser fixture, the
// booklet seed, the scripted Manager and output/playwright/runs-state.json loaded.
// The conversation read is patched in the browser, so no step has to be stopped.
async (page) => {
  const origin = "http://127.0.0.1:3101";
  const errors = [];
  const require = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const copy = {
    en: {
      idea: "Your story idea",
      start: "Start my book",
      picture: "Picture 2 of 5",
      long: "This is taking longer than usual. Your work so far is saved.",
      stopped: "This step took too long, so we stopped it.",
      final: "This step failed and cannot be tried again.",
      continue: "Continue",
      starting: "Starting again…",
      charge: "We could not confirm the charge for this step.",
      guard: {
        "step-refused": [
          "This step is paused because what our system prepared did not pass our own checks.",
          "This is on our side, not about your credits or your connection. Your work so far is saved. Nothing new was charged. Press Continue to try this step again. If it stops again, contact us.",
        ],
        "no-progress": [
          "This step stopped because our system kept working without getting any further.",
          "This is on our side, not about your credits or your connection. Your work so far is saved. Nothing new was charged. Press Continue to try this step again. If it stops again, contact us.",
        ],
        "picture-not-kept": [
          "The picture for this step could not be kept. Your work so far is saved. Press Continue to make it again.",
        ],
        "keeps-stopping": [
          "This step has stopped the same way more than once, so trying again now may not help.",
          "This is on our side, not about your credits or your connection. Your work so far is saved. Nothing new was charged. Wait a while before you press Continue, or contact us.",
        ],
      },
    },
    ar: {
      idea: "فكرة قصتك",
      start: "ابدأ كتابي",
      picture: "الصورة 2 من 5",
      long: "يستغرق هذا وقتًا أطول من المعتاد. عملك حتى الآن محفوظ.",
      stopped: "استغرقت هذه الخطوة وقتًا طويلًا، فأوقفناها.",
      final: "تعذّر إكمال هذه الخطوة ولا يمكن إعادة محاولتها.",
      continue: "متابعة",
      starting: "جارٍ البدء من جديد…",
      charge: "تعذّر تأكيد الرسوم لهذه الخطوة.",
      guard: {
        "step-refused": [
          "أوقفنا هذه الخطوة مؤقتًا لأن ما أعدّه نظامنا لم يجتز فحوصاتنا.",
          "السبب من جانبنا، ولا علاقة له برصيدك أو باتصالك. عملك حتى الآن محفوظ. لم تُحصَّل أي رسوم جديدة. اضغط «متابعة» لإعادة محاولة هذه الخطوة. إذا توقف مرة أخرى، فتواصل معنا.",
        ],
        "no-progress": [
          "توقفت هذه الخطوة لأن نظامنا ظل يعمل دون أن يحرز أي تقدم.",
          "السبب من جانبنا، ولا علاقة له برصيدك أو باتصالك. عملك حتى الآن محفوظ. لم تُحصَّل أي رسوم جديدة. اضغط «متابعة» لإعادة محاولة هذه الخطوة. إذا توقف مرة أخرى، فتواصل معنا.",
        ],
        "picture-not-kept": [
          "تعذّر حفظ الصورة الخاصة بهذه الخطوة. عملك حتى الآن محفوظ. اضغط «متابعة» لإنشائها مرة أخرى.",
        ],
        "keeps-stopping": [
          "توقفت هذه الخطوة بالطريقة نفسها أكثر من مرة، لذا قد لا تفيد المحاولة مرة أخرى الآن.",
          "السبب من جانبنا، ولا علاقة له برصيدك أو باتصالك. عملك حتى الآن محفوظ. لم تُحصَّل أي رسوم جديدة. انتظر بعض الوقت قبل الضغط على «متابعة»، أو تواصل معنا.",
        ],
      },
    },
  };
  page.on("pageerror", (error) => errors.push(error.message));
  const context = page.context();
  // What the next conversation read returns on top of the real one.
  let patch = null;
  await page.route(
    /\/api\/booklets\/[a-f0-9]{64}\?section=conversation$/,
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({
        response,
        json: patch ? { ...body, ...patch(body) } : body,
      });
    },
  );
  // The page starts from its server-rendered state; while a patch is set, the
  // long poll reports a change at once, so the page reads the patched state.
  let changes = 0;
  await page.route(
    /\/api\/booklets\/[a-f0-9]{64}\?section=changes/,
    async (route) => {
      if (!patch) return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fulfill({ json: { stamp: `patched-${++changes}` } });
    },
  );
  for (const locale of ["en", "ar"]) {
    const c = copy[locale];
    const main = page.locator("#main-content");
    const capture = (name) =>
      page.screenshot({
        path: `output/playwright/waits-${locale}-${name}.png`,
      });
    await context.clearCookies({ name: "unitale-locale" });
    await context.addCookies([
      { name: "unitale-locale", value: locale, url: origin },
    ]);
    await page.setViewportSize({ width: 390, height: 844 });
    patch = null;
    await page.goto(origin + "/books/new");
    const idea = page.getByRole("textbox", { name: c.idea });
    await idea.fill("A lantern leads its friends home.");
    await idea.press("Enter");
    const start = page.getByRole("button", { name: c.start, exact: true });
    await start.waitFor();
    // A press right after the card appears is ignored as a double press.
    await page.waitForTimeout(900);
    await start.click();
    await page.waitForURL(/\/books\/[a-f0-9]{64}$/);
    const conversation = page.url();

    // A picture runs: its drafted line, the fourth stage, then the long-wait line.
    patch = () => ({
      working: true,
      activity: "images",
      turns: [],
      step: { stage: "images", line: "picture", index: 2, total: 5 },
      pause: null,
    });
    await page.goto(conversation);
    await main
      .getByText(c.picture, { exact: false })
      .first()
      .waitFor({ timeout: 30000 });
    require((await page.locator("html").getAttribute("dir")) ===
      (locale === "ar" ? "rtl" : "ltr"), `${locale}: direction`);
    require(!(await main
      .getByText(c.long)
      .count()), `${locale}: long-wait line before 20 s`);
    await main.getByText(c.long).first().waitFor({ timeout: 25000 });
    require(await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ), `${locale}: overflow at 390px`);
    await capture("390-long-wait");
    // A review of the concept after the pictures keeps the indicator on Pictures.
    patch = () => ({
      working: true,
      activity: "story",
      turns: [],
      step: { stage: "story", line: "check-concept", index: null, total: null },
      pause: null,
    });
    await page.waitForTimeout(3000);
    await capture("390-no-step-back");

    // A stopped step that can be tried again: its message and Continue.
    patch = () => ({
      working: false,
      activity: null,
      turns: [],
      step: null,
      pause: "step-too-long",
      state: "in-progress",
      completed: false,
      charge: null,
    });
    await page.goto(conversation);
    await main
      .getByText(c.stopped, { exact: false })
      .first()
      .waitFor({ timeout: 30000 });
    require((await page
      .getByRole("button", { name: c.continue, exact: true })
      .count()) === 1, `${locale}: Continue missing`);
    await capture("390-stopped");
    // Continue says at once that the book starts again, before the server answers
    // (#64, question d); a refused Continue drops the line.
    const command = /\/api\/booklets\/[a-f0-9]{64}$/;
    await page.route(command, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "BOOKLET_CONFLICT", message: "Fixture refusal." },
        }),
      });
    });
    await page.getByRole("button", { name: c.continue, exact: true }).click();
    await main
      .getByText(c.starting, { exact: true })
      .first()
      .waitFor({ timeout: 2000 });
    await capture("390-starting-again");
    await main
      .getByText(c.starting, { exact: true })
      .first()
      .waitFor({ state: "detached", timeout: 15000 });
    await page.unroute(command);
    await page.keyboard.press("Escape");
    // The Manager's own pause: the general message, its reason under it and Continue
    // (owner decision 2026-12-15). The reason is model text in the book's language.
    const reason =
      locale === "ar"
        ? "وجدت المراجعة عدم تطابق في العنوان لا يمكنني تصحيحه الآن."
        : "The review found a title mismatch I cannot correct yet.";
    patch = () => ({
      working: false,
      activity: null,
      turns: [],
      step: null,
      pause: "general",
      pauseReason: reason,
      state: "in-progress",
      completed: false,
      charge: null,
    });
    await page.goto(conversation);
    const said = main.getByText(reason, { exact: true }).first();
    await said.waitFor({ timeout: 30000 });
    require((await said.getAttribute("dir")) ===
      "auto", `${locale}: the reason is not dir=auto`);
    require((await page
      .getByRole("button", { name: c.continue, exact: true })
      .count()) === 1, `${locale}: Continue missing after a Manager pause`);
    await capture("390-manager-pause");
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture("desktop-manager-pause");
    await page.setViewportSize({ width: 390, height: 844 });
    // The app guard's stops (P3, #64): each names its kind of stop in plain words,
    // shows no Manager reason, and offers Continue.
    for (const [pause, [text, advice]] of Object.entries(c.guard)) {
      patch = () => ({
        working: false,
        activity: null,
        turns: [],
        step: null,
        pause,
        pauseReason: null,
        state: "in-progress",
        completed: false,
        charge: null,
      });
      await page.goto(conversation);
      await main.getByText(text, { exact: true }).first().waitFor({
        timeout: 30000,
      });
      if (advice)
        require(await main
          .getByText(advice, { exact: true })
          .count(), `${locale}: no advice under ${pause}`);
      require((await main.getByText(reason, { exact: true }).count()) ===
        0, `${locale}: a Manager reason shown under ${pause}`);
      require((await page
        .getByRole("button", { name: c.continue, exact: true })
        .count()) === 1, `${locale}: Continue missing after ${pause}`);
      await capture(`390-${pause}`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture("desktop-keeps-stopping");
    await page.setViewportSize({ width: 390, height: 844 });
    // A step that cannot be tried again offers no Continue.
    patch = () => ({
      working: false,
      activity: null,
      turns: [],
      step: null,
      pause: "step-cannot-retry",
      state: "in-progress",
      completed: false,
      charge: null,
    });
    await page.goto(conversation);
    await main
      .getByText(c.final, { exact: false })
      .first()
      .waitFor({ timeout: 30000 });
    require(!(await page
      .getByRole("button", { name: c.continue, exact: true })
      .count()), `${locale}: Continue shown for a final stop`);
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture("desktop-final");
    // A charge that could not be made says to press Continue, and offers it.
    await page.setViewportSize({ width: 390, height: 844 });
    patch = () => ({
      working: false,
      activity: null,
      turns: [],
      step: null,
      pause: null,
      state: "in-progress",
      completed: false,
      charge: "failed",
    });
    await page.goto(conversation);
    await main
      .getByText(c.charge, { exact: false })
      .first()
      .waitFor({ timeout: 30000 });
    require((await page
      .getByRole("button", { name: c.continue, exact: true })
      .count()) === 1, `${locale}: Continue missing after a failed charge`);
    await capture("390-charge-failed");
    // A finished book offers Continue too, which only retries the charge (#64, question a):
    // no "Starting again" line follows it (its change box: booklet-new-version-credits.js).
    patch = () => ({
      working: false,
      activity: null,
      turns: [],
      step: null,
      pause: null,
      state: "completed",
      completed: true,
      charge: "failed",
    });
    await page.goto(conversation);
    await main
      .getByText(c.charge, { exact: false })
      .first()
      .waitFor({ timeout: 30000 });
    require((await page
      .getByRole("button", { name: c.continue, exact: true })
      .count()) === 1, `${locale}: Continue missing for a finished book`);
    await page.route(command, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "BOOKLET_CONFLICT", message: "Fixture refusal." },
        }),
      });
    });
    await page.getByRole("button", { name: c.continue, exact: true }).click();
    await page.waitForTimeout(1000);
    require(!(await main
      .getByText(c.starting, { exact: true })
      .count()), `${locale}: a charge retry said Starting again`);
    await page.waitForTimeout(2000);
    await page.unroute(command);
    await page.keyboard.press("Escape");
  }
  require(!errors.length, errors.join("\n"));
  return "booklet waits: en and ar at 390 px and desktop";
};
