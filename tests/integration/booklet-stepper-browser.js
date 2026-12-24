/* eslint-disable @typescript-eslint/no-unused-expressions -- Playwright CLI evaluates the function. */
// #64, checkpoint 4: questions asked together. Run with the owned browser
// fixture, booklet seed, the scripted Manager started with
// UNITALE_CHAT_BATCHED=1, and output/playwright/runs-state.json loaded.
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
      send: "Send",
      back: "Back",
      chat: "Conversation",
      library: "Your library",
      keep: "Keep editing",
      discard: "Discard & exit",
      of: (n) => `Question ${n} of 3`,
    },
    ar: {
      idea: "فكرة قصتك",
      start: "ابدأ كتابي",
      send: "إرسال",
      back: "رجوع",
      chat: "المحادثة",
      library: "مكتبتك",
      keep: "متابعة التحرير",
      discard: "تجاهل التغييرات والخروج",
      of: (n) => `السؤال ${n} من 3`,
    },
  };
  let sent = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /^\/api\/booklets\/[^/]+$/.test(new URL(request.url()).pathname)
    )
      sent += 1;
  });
  const context = page.context();
  for (const locale of ["en", "ar"]) {
    const c = copy[locale];
    const button = (name) => page.getByRole("button", { name, exact: true });
    // A navigation can briefly keep the previous page's dock; read the current one.
    const stepper = (n) =>
      page.locator("#main-content").getByText(c.of(n), { exact: true });
    const back = () =>
      stepper(2)
        .or(stepper(3))
        .locator("..")
        .getByRole("button", { name: c.back, exact: true });
    // #64: a step change keeps focus in the dock, on the new question's first control.
    const focusInDock = () =>
      page.evaluate(() => {
        const active = document.activeElement;
        return (
          !!active &&
          active !== document.body &&
          !active.disabled &&
          !!active.closest("[data-slot=conversation-dock]") &&
          !active.closest("[data-stepper]")
        );
      });
    const capture = (name) =>
      page.screenshot({
        path: `output/playwright/stepper-${locale}-${name}.png`,
      });
    await context.clearCookies({ name: "unitale-locale" });
    await context.addCookies([
      { name: "unitale-locale", value: locale, url: origin },
    ]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + "/books/new");
    const idea = page.getByRole("textbox", { name: c.idea });
    await idea.fill("A lantern leads its friends home.");
    await idea.press("Enter");
    await button(c.start).click();
    await page.waitForURL(/\/books\/[a-f0-9]{64}$/);
    const conversation = page.url();
    require((await page.locator("html").getAttribute("dir")) ===
      (locale === "ar" ? "rtl" : "ltr"), `${locale}: direction`);
    await stepper(1).waitFor({ timeout: 30000 });
    require(!(await back().count()), `${locale}: Back shows on the first question`);
    const before = sent;
    // One question at a time; nothing is sent until the last.
    await button("My child").click();
    await button(c.send).click();
    await stepper(2).waitFor();
    require(sent ===
      before, `${locale}: an answer was sent before the last question`);
    await page
      .waitForFunction(() => document.activeElement !== document.body, null, {
        timeout: 3000,
      })
      .catch(() => undefined);
    require(await focusInDock(), `${locale}: Next dropped focus`);
    // The live text names the place and the question shown (in the book's language).
    const live = await page.locator("[data-stepper] [aria-live]").textContent();
    require(live.includes(c.of(2)) &&
      live.includes(
        "How old are they?",
      ), `${locale}: the question is not announced`);
    await capture("390-second");
    await back().click();
    await stepper(1).waitFor();
    await page
      .waitForFunction(() => document.activeElement !== document.body, null, {
        timeout: 3000,
      })
      .catch(() => undefined);
    require(await focusInDock(), `${locale}: Back dropped focus`);
    require((await button("My child").getAttribute("aria-pressed")) ===
      "true", `${locale}: Back lost the first answer`);
    await button(c.send).click();
    await stepper(2).waitFor();
    await page.locator("#book-reply").fill("She is five");
    await page.keyboard.press("Enter");
    await stepper(3).waitFor();
    require(await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ), `${locale}: overflow at 390px`);
    await capture("390-third");
    // Leaving part-way asks first (#64, question f), then sends nothing;
    // coming back starts again.
    const library = page
      .locator("#main-content")
      .getByRole("link", { name: c.library, exact: true })
      .first();
    const leave = page.getByRole("alertdialog");
    await library.click();
    await leave.waitFor({ timeout: 5000 });
    await capture("390-leave");
    await leave.getByRole("button", { name: c.keep, exact: true }).click();
    await leave.waitFor({ state: "hidden" });
    require(await stepper(
      3,
    ).isVisible(), `${locale}: Keep editing left the questions`);
    await library.click();
    await leave.getByRole("button", { name: c.discard, exact: true }).click();
    await page.waitForURL(/\/books$/);
    await page.goto(conversation);
    await stepper(1).waitFor({ timeout: 30000 });
    require(sent === before, `${locale}: leaving part-way sent an answer`);
    // Desktop: answer all three, sent as one reply.
    await page.setViewportSize({ width: 1440, height: 900 });
    await button("A friend's child").click();
    await button(c.send).click();
    await stepper(2).waitFor();
    await page.getByRole("button", { name: /^4.5$/ }).click();
    await button(c.send).click();
    await stepper(3).waitFor();
    await capture("1440-third");
    await button("Kindness").click();
    await button("Friendship").click();
    await page.locator("#book-reply").fill("And sharing");
    await button(c.send).click();
    const chat = page.getByRole("list", { name: c.chat });
    // The sent answers, each under its question.
    await chat
      .getByText("A friend's child", { exact: true })
      .waitFor({ timeout: 30000 });
    require((await chat.getByText("She is five").count()) ===
      0, `${locale}: the abandoned answer was kept`);
    require(sent ===
      before + 1, `${locale}: ${sent - before} posts for one batched reply`);
    await stepper(1).waitFor({ state: "detached", timeout: 30000 });
    // The last answer's text does not carry into the next turn.
    await chat.getByText("And sharing").waitFor();
    // It is cleared once the server accepts the reply.
    await page
      .waitForFunction(
        () => document.querySelector("#book-reply")?.value === "",
        null,
        { timeout: 15000 },
      )
      .catch(() => {
        throw new Error(`${locale}: the last answer stayed in the reply box`);
      });
    await capture("1440-sent");
  }
  require(!errors.length, errors.join("\n"));
};
