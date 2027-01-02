import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
import { openFilters } from "../support/open-filters.mjs";

const longName = "Synthetic" + "VeryLongCityName".repeat(7);
const city = {
  id: "gn:1",
  name: longName,
  countryCode: "SJ",
  latitude: 60,
  longitude: 10,
  postalCode: null,
  region: "11",
};
const postal = {
  ...city,
  id: "postal:synthetic",
  countryCode: "DE",
  name: "Synthetic Town",
  postalCode: "72525",
  region: "Baden-Württemberg",
};

for (const [language, [region, empty, unavailable]] of Object.entries({
  en: ["Region code", "No matches", "The place index is unavailable"],
  de: ["Regionscode", "Keine Treffer", "Die Ortssuche ist nicht verfügbar"],
  ru: ["Код региона", "Ничего не найдено", "Поиск мест сейчас недоступен"],
})) {
  test(`origin controls and choices reflow in both themes (${language})`, async ({
    page,
  }, info) => {
    await page.route("**/api/locations/search/", (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({ json: { countries: ["SJ", "DE"] } });
      const { query } = route.request().postDataJSON();
      return route.fulfill(
        query === "unavailable"
          ? { status: 503, json: { available: false } }
          : { json: { available: true, places: query === "empty" ? [] : [city, postal] } },
      );
    });
    await chooseLanguage(page, language);
    await page.goto("/");
    await expect(page.locator(".filterBar .search")).toHaveAttribute("data-ready", "true");
    await openFilters(page);
    const panel = page.locator(".originSearch");
    await panel.locator("summary").click();
    const search = panel.getByRole("searchbox");
    const select = panel.getByRole("combobox");
    await expect(select).toBeEnabled();
    await search.fill("Synthetic");
    await search.press("Enter");
    const results = panel.getByRole("list").getByRole("button");
    await expect(results).toHaveCount(2);

    for (const theme of ["light", "dark"]) {
      await page.locator("html").evaluate((html, value) => (html.dataset.theme = value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await search.focus();
        await panel.screenshot({ path: info.outputPath(`${language}-${theme}-${width}.png`) });
        const heights = await panel
          .locator("form :is(input,select,button[type=submit])")
          .evaluateAll((elements) =>
            elements.map((element) => Math.round(element.getBoundingClientRect().height)),
          );
        expect.soft(heights).toHaveLength(3);
        expect.soft(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(2);
        expect.soft(Math.min(...heights)).toBeGreaterThanOrEqual(44);
        const bounds = await results.evaluateAll((elements) =>
          elements.map((element) => ({
            width: element.getBoundingClientRect().width,
            clipped: element.scrollWidth > element.clientWidth,
          })),
        );
        expect.soft(bounds[0].width).toBe(bounds[1].width);
        expect.soft(bounds.some(({ clipped }) => clipped)).toBe(false);
        expect
          .soft(await search.evaluate((element) => getComputedStyle(element).outlineColor))
          .toBe(await search.evaluate((element) => getComputedStyle(element).color));
        expect
          .soft(await page.evaluate(() => document.documentElement.scrollWidth))
          .toBeLessThanOrEqual(width);
      }
    }
    await expect.soft(results.first()).toContainText(`${region}: 11`);
    await expect(results.last()).toContainText("72525");
    await expect(results.last()).toContainText("Baden-Württemberg");
    await results.last().press("Enter");
    await expect(search).toBeFocused();
    await expect(panel.getByRole("status")).toContainText("Synthetic Town");
    await search.fill("empty");
    await search.press("Enter");
    await expect(panel.getByRole("status")).toContainText(empty);
    await search.fill("unavailable");
    await search.press("Enter");
    await expect(panel.getByRole("status")).toContainText(unavailable);
  });
}
