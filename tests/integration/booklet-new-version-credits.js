/* eslint-disable @typescript-eslint/no-unused-expressions -- Playwright CLI evaluates the function. */
// Returning from buying credits prices a short new version again, starting
// nothing. Run after booklet-conversation-browser.js, on its finished book, with
// the same browser session. Only the balance in the price response is replaced.
async (page) => {
  const require = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const price = "**/api/booklets?section=version*";
  let available = 0;
  let checks = 0;
  let posts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/booklets/"))
      posts += 1;
  });
  await page.route(price, async (route) => {
    const response = await route.fetch();
    checks += 1;
    await route.fulfill({
      response,
      json: { ...(await response.json()), availableCredits: available },
    });
  });
  const comeBack = () =>
    page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  const run = async (box) => {
    available = 0;
    await box.fill("Make the dragon purple.");
    await box.press("Enter");
    const credits = page.getByRole("link", { name: "Get credits" });
    await credits.waitFor();
    require(await page
      .getByText(/the price is checked again when you come back/)
      .isVisible(), "The return hint is missing");
    available = 1000;
    checks = 0;
    await comeBack();
    await button("Confirm and start").waitFor();
    require(checks === 1 &&
      !(await credits.count()), "Returning did not price the change once");
    await comeBack();
    await page.waitForTimeout(500);
    require(checks === 1, "A covered price was checked again");
    require((await box.inputValue()) ===
      "Make the dragon purple.", "Returning changed the text");
    await button("Cancel").click();
  };
  try {
    await page.reload();
    await button("Start a new version").waitFor({ state: "attached" });
    // A finished book may open its Reader first.
    await page.waitForTimeout(1500);
    await page.keyboard.press("Escape");
    await button("Start a new version").click();
    await run(page.locator("#book-change"));
    await button("Book details").click();
    await run(page.locator("#new-version-change"));
    require(posts === 0, "Returning from credits started work");
    // A finished book whose charge failed shows no change box (#64): Continue only retries the charge.
    // A finished book reads its conversation again only on a request, so the Book
    // details view read fails once and its Try again reads both.
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    const conversationRead =
      /\/api\/booklets\/[a-f0-9]{64}\?section=conversation$/;
    const viewRead = /\/api\/booklets\/[a-f0-9]{64}$/;
    let viewFails = 1;
    await page.route(conversationRead, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), charge: "failed" },
      });
    });
    await page.route(viewRead, async (route) => {
      if (route.request().method() !== "GET" || viewFails-- <= 0)
        return route.continue();
      await route.abort();
    });
    try {
      require((await button("Start a new version").count()) ===
        1, "The change box is missing before the failed charge");
      await button("Book details").click();
      await button("Try again").click();
      await page
        .getByText(/We could not confirm the charge/)
        .first()
        .waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      require(!(await button("Start a new version").count()) &&
        !(await page
          .locator("#book-change")
          .count()), "The change box shows after a failed charge");
    } finally {
      await page.unroute(conversationRead);
      await page.unroute(viewRead);
    }
    return { dock: true, details: true, chargeFailed: true, posts };
  } finally {
    await page.unroute(price);
  }
};
