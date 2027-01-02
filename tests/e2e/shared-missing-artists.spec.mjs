import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
import { openFilters } from "../support/open-filters.mjs";

const messages = {
  en: "Artists from this link ignored because no announced lineup includes them: 1.",
  de: "Künstler aus diesem Link ignoriert, weil sie in keinem angekündigten Line-up stehen: 1.",
  ru: "Не учтены исполнители из этой ссылки, которых нет ни в одном объявленном лайнапе: 1.",
};
const missing = "filters=1&matchArtist=gone-artist";
const notice = (page, message) =>
  page.locator("[aria-live=polite]").getByText(message, { exact: true });

for (const [locale, message] of Object.entries(messages)) {
  test(`a link announces an artist without a lineup until filters are cleared (${locale})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 850 });
    await chooseLanguage(page, locale);
    const response = await page.goto(`/?${missing}`);
    // Screen readers announce only text that enters an existing live region.
    const served = await response.text();
    expect(served).toContain('<div aria-live="polite"></div>');
    expect(served).not.toContain(message);
    await expect(notice(page, message)).toBeVisible();
    await expect(page.locator(".festivalCard")).toHaveCount(4);
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(pageWidth).toBeLessThanOrEqual(320);

    await page.locator(".clearFilters").press("Enter");
    await expect(page).toHaveURL("/");
    await expect(notice(page, message)).toHaveCount(0);
    await expect(page.locator(".search input")).toBeFocused();
  });
}

test("a link keeps its known artist, and other pages show no message", async ({ page }) => {
  const cards = page.locator(".festivalCard h2");
  const chosen = page.locator(".discoveryArtistPicker ul").first().getByRole("button");
  for (const mode of ["all", "any"]) {
    await page.goto(`/?${missing}&matchArtist=second-artist&artistMatch=${mode}`);
    await expect(notice(page, messages.en)).toBeVisible();
    await expect(cards).toHaveText(["Synthetic Fest"]);
    await openFilters(page);
    await expect(chosen).toHaveText(["Second Artist ×"]);
  }
  for (const query of ["?filters=1&matchArtist=second-artist", ""]) {
    await page.goto(`/${query}`);
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    await expect(page.locator(".explorer")).not.toContainText("Artists from this link ignored");
  }
});
