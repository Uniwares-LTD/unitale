/* eslint-disable @typescript-eslint/no-unused-expressions -- Playwright CLI evaluates the function. */
// #64 R2 item 6: how changes reach the book page. Run with the owned browser
// fixture, booklet seed, scripted Manager and output/playwright/runs-state.json
// loaded into the named Playwright session.
// 1. A woken long poll carries the conversation: the page shows it without a
//    `section=conversation` request after it.
// 2. A woken poll's copy that arrives after a later read is dropped, so the page
//    never steps back to it.
async (page) => {
  const origin = "http://127.0.0.1:3101";
  const errors = [];
  const require = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const chat = page.getByRole("list", { name: "Conversation" });
  const send = button("Send");
  const marker = "STALE COPY";
  const started = Date.now();
  const events = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (
      url.pathname.startsWith("/api/booklets/") &&
      url.searchParams.get("section") === "conversation"
    )
      events.push({ kind: "read-done", at: Date.now() - started });
    if (
      url.pathname.startsWith("/api/booklets/") &&
      response.request().method() === "POST"
    )
      events.push({ kind: "post-done", at: Date.now() - started });
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/booklets/")) return;
    const section = url.searchParams.get("section");
    if (section === "conversation")
      events.push({ kind: "read", at: Date.now() - started });
    if (section === "changes")
      events.push({ kind: "poll", at: Date.now() - started });
    if (request.method() === "POST") {
      events.push({ kind: "post", at: Date.now() - started });
      if (armed) postAt = Math.min(postAt, Date.now());
    }
  });

  // Every woken poll is recorded. The poll waiting when the reply is sent is held and
  // answered with the older copy once the read after the reply has shown the newer
  // state; the page sent that read later, so it must keep it.
  let armed = false;
  let postAt = Infinity;
  let held = 0;
  let stale = null;
  let waitingSince = null;
  const changes = async (route) => {
    const sentAt = Date.now();
    waitingSince = sentAt;
    const response = await route.fetch();
    waitingSince = null;
    const body = await response.json();
    if (body.conversation) {
      if (armed && !held && sentAt < postAt) {
        held += 1;
        await new Promise((resolve) => setTimeout(resolve, 2500));
        events.push({ kind: "held", at: Date.now() - started });
        return route.fulfill({
          response,
          json: { stamp: body.stamp, conversation: stale },
        });
      }
      events.push({ kind: "carried", at: Date.now() - started });
    }
    return route.fulfill({ response, json: body });
  };
  await page.route(/\/api\/booklets\/[a-f0-9]{64}\?section=changes/, changes);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(origin + "/books/new");
  const idea = page.getByRole("textbox", { name: "Your story idea" });
  await idea.fill("A small fox learns to wait for the tide.");
  await idea.press("Enter");
  await button("Start my book").click();
  await page.waitForURL(/\/books\/[a-f0-9]{64}$/);
  const productionId = new URL(page.url()).pathname.split("/").at(-1);
  const conversationApi = `${origin}/api/booklets/${productionId}?section=conversation`;
  await chat.getByText(/What a lovely idea/).waitFor();
  await button("My child").waitFor();

  // An older copy of the conversation, marked so the page can be watched for it.
  const snapshot = await (await page.request.get(conversationApi)).json();
  stale = JSON.parse(
    JSON.stringify(snapshot).replace(
      "What a lovely idea",
      `${marker} What a lovely idea`,
    ),
  );
  require(JSON.stringify(stale).includes(
    marker,
  ), "The fixture question text was not found");
  await page.evaluate((text) => {
    window.__staleSeen = false;
    new MutationObserver(() => {
      if (document.body.innerText.includes(text)) window.__staleSeen = true;
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }, marker);

  // Send while a poll has been waiting quietly, so it is the one woken by the reply.
  for (
    let i = 0;
    i < 100 && !(waitingSince && Date.now() - waitingSince > 1000);
    i++
  )
    await page.waitForTimeout(100);
  require(waitingSince, "No long poll was waiting before the reply");
  armed = true;
  await button("My child").click();
  await send.click();
  await page.getByRole("button", { name: /^4.5$/ }).waitFor();
  await page.waitForTimeout(4000);
  require(held ===
    1, `Expected the waiting poll to be held, saw ${held}: ${JSON.stringify(events)}`);
  require(!(await page.evaluate(
    () => window.__staleSeen,
  )), `The page stepped back to an older copy: ${JSON.stringify(events)}`);
  await page.getByRole("button", { name: /^4.5$/ }).waitFor({ timeout: 1000 });
  armed = false;

  // Later turns: each carried conversation is shown without a read right after it.
  await page.getByRole("button", { name: /^4.5$/ }).click();
  await send.click();
  await button("Kindness").waitFor();
  await page.waitForTimeout(1500);
  await page.unroute(/\/api\/booklets\/[a-f0-9]{64}\?section=changes/, changes);

  const carried = events.filter((event) => event.kind === "carried");
  require(carried.length >
    0, `No woken poll carried the conversation: ${JSON.stringify(events)}`);
  // The page also reads once after each reply it sends; only other reads count.
  const afterPost = (read) =>
    events.some(
      (other) =>
        other.kind === "post" &&
        other.at <= read.at &&
        read.at - other.at < 3000,
    );
  for (const event of carried) {
    const read = events.find(
      (other) =>
        other.kind === "read" &&
        other.at >= event.at &&
        other.at - event.at <= 500,
    );
    require(!read ||
      afterPost(
        read,
      ), `A conversation read followed a carried poll: ${JSON.stringify(events)}`);
  }
  require(errors.length === 0, errors.join("\n"));
  return { held, carried: carried.length, events };
};
