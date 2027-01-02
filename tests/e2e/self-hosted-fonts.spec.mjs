import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

test("a first visit contacts no other host", { tag: "@smoke" }, async ({ page, baseURL }) => {
  const foreign = [];
  page.on("request", (request) => {
    const { host, protocol } = new URL(request.url());
    if (/^https?:$/.test(protocol) && host !== new URL(baseURL).host) foreign.push(host);
  });
  await chooseLanguage(page, "de");
  await page.goto("/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => document.fonts.ready.then(() => null));
  expect([...new Set(foreign)]).toEqual([]);
});

// The fonts the browser really draws the element with, not the requested families.
async function drawnFonts(page, selector) {
  const client = await page.context().newCDPSession(page);
  await client.send("DOM.enable");
  await client.send("CSS.enable");
  const { root } = await client.send("DOM.getDocument");
  const { nodeId } = await client.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  const { fonts } = await client.send("CSS.getPlatformFontsForNode", { nodeId });
  await client.detach();
  return fonts.map((font) => (font.isCustomFont ? font.familyName : font.postScriptName));
}

test("Latin text uses the downloaded typefaces", async ({ page }) => {
  await chooseLanguage(page, "de");
  await page.goto("/submit/");
  await expect.poll(() => drawnFonts(page, "h1")).toEqual(["Archivo Black"]);
  // The file names its optical size too: "DM Sans 9pt".
  await expect
    .poll(() => drawnFonts(page, ".directoryPage > p"))
    .toEqual([expect.stringMatching(/^DM Sans/)]);
});

function textRight(element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return Math.max(...[...range.getClientRects()].map((box) => box.right));
}

for (const [path, selectors] of [
  ["planner/calendar", [".plannerHeading h1", ".viewHeading h2"]],
  ["submit", [".directoryPage > h1"]],
  ["notifications", [".notificationPage h1"]],
]) {
  test(`large Russian headings stay heavy without Cyrillic glyphs (${path})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await chooseLanguage(page, "ru");
    await page.goto(`/${path}/`);
    for (const selector of selectors) {
      const heading = page.locator(selector).first();
      await expect(heading).toHaveText(/\p{Script=Cyrillic}/u);
      await expect(heading).toHaveCSS("font-weight", "700");
      // The display font has one weight: the browser must not embolden its Latin letters and digits.
      await expect(heading).toHaveCSS("font-synthesis-weight", "none");
      // The page clips a word that is too wide, so its scroll width would not show it.
      await expect.poll(() => heading.evaluate(textRight)).toBeLessThanOrEqual(320);
    }
  });
}
