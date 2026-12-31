import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const widths = [320, 360, 390, 430, 600];
const headings = [
  ["de", "/notifications/", "Benachrichtigungen"],
  ["de", "/submit/", "Festival vorschlagen"],
  ["de", "/editions/2027/", "Festivalausgaben 2027"],
  ["en", "/notifications/", "Notification settings"],
  ["en", "/countries/at/", "Festivals in Austria"],
  ["ru", "/planner/", "Мой фестивальный план"],
  ["de", "/planner/playlist/", "Meine Festival-Playlist"],
  ["ru", "/planner/playlist/", "Мой фестивальный плейлист"],
  ["ru", "/submit/", "Предложить фестиваль"],
];

function splitWords(elements) {
  return elements.flatMap((element) => {
    const text = element.firstChild;
    return [...text.data.matchAll(/\S+/g)]
      .filter(({ 0: word, index }) => {
        const range = document.createRange();
        range.setStart(text, index);
        range.setEnd(text, index + word.length);
        return new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size > 1;
      })
      .map(([word]) => word);
  });
}

for (const [language, path, name] of headings) {
  test(`${path} heading in ${language} keeps its words whole on phones`, async ({ page }) => {
    await page.setViewportSize({ width: widths[0], height: 844 });
    await chooseLanguage(page, language);
    await page.goto(path);
    const heading = page.getByRole("heading", { level: 1, name, exact: true });
    // The notification heading waits for the account check, which a cold dev server compiles first.
    await expect(heading).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 });
      expect(await heading.evaluateAll(splitWords), `${width}px`).toEqual([]);
    }
  });
}

test("lineup builder keeps one-word festival names whole on phones", async ({ page }) => {
  await chooseLanguage(page, "de");
  await page.goto("/planner/playlist/");
  const names = page.locator(".playlistFestivalGrid label span");
  await expect(names.first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Long enough to need the room a real one-word name takes.
  await names.first().evaluate((element) => (element.textContent = "Sommerfestival"));
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    expect(await names.evaluateAll(splitWords), `${width}px`).toEqual([]);
  }
});
