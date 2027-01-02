import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

test.use({ serviceWorkers: "block" });

const open = async (page, path, width, height) => {
  await page.setViewportSize({ width, height });
  await page.goto(path);
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
};
const bottom = (locator) =>
  locator.evaluate((node) => Math.ceil(node.getBoundingClientRect().bottom + scrollY));

for (const [locale, tag] of [
  ["en", "@smoke"],
  ["de", []],
  ["ru", []],
]) {
  test(`the first screen shows the search and festivals (${locale})`, { tag }, async ({ page }) => {
    // Otherwise axe can measure the cards while their colour still changes with the theme.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await chooseLanguage(page, locale);
    const cards = page.locator(".festivalCard");
    for (const path of ["/", "/countries/de/", "/months/06/"]) {
      await open(page, path, 1400, 851);
      const count = Math.min(await cards.count(), 3);
      expect(count).toBeGreaterThan(0);
      for (let index = 0; index < count; index++) {
        const card = cards.nth(index);
        for (const answer of [".date", "h2", ".location", ".artists", ".cardFoot > b"]) {
          await expect(card.locator(answer)).not.toBeEmpty();
          expect(await bottom(card.locator(answer)), `${path} ${answer}`).toBeLessThan(851);
        }
      }

      await open(page, path, 390, 844);
      expect(await bottom(page.locator(".search input"))).toBeLessThan(844);
      expect(await bottom(cards.first().locator("h2")), path).toBeLessThan(844);
      for (const theme of ["light", "dark"]) {
        await page.locator("html").evaluate((html, value) => (html.dataset.theme = value), theme);
        const audit = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(audit.violations, `${path} ${theme}`).toEqual([]);
      }

      // 700 pixels at 200% zoom have 350 CSS pixels.
      for (const width of [320, 350, 768]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
    }
  });
}
