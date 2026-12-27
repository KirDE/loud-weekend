import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const saveFilters = (page, savedFilters) =>
  page.addInitScript((planner) => {
    if (!localStorage.getItem("festival-radar-planner-v1"))
      localStorage.setItem("festival-radar-planner-v1", planner);
  }, JSON.stringify({ savedFilters }));

async function openHome(page, path) {
  await page.goto(path);
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
}

test("the date panel stays open while its values are deleted and retyped", async ({ page }) => {
  await openHome(page, "/");
  const panel = page.locator(".discoveryDates").first();
  const from = panel.getByLabel("From", { exact: true });
  const maxDays = panel.getByLabel("Maximum festival days", { exact: true });
  const weekend = panel.getByLabel("Includes a Saturday or Sunday", { exact: true });
  const expectInUse = async (control) => {
    await expect(panel).toHaveAttribute("open");
    await expect(control).toBeFocused();
  };
  await panel.locator("summary").press("Enter");

  await maxDays.press("5");
  await expect(maxDays).toHaveValue("5");
  await page.keyboard.press("Backspace");
  await expect(maxDays).toHaveValue("");
  await expectInUse(maxDays);
  await page.keyboard.press("3");
  await expect(maxDays).toHaveValue("3");
  await page.keyboard.press("Backspace");
  await expectInUse(maxDays);

  await from.focus();
  await page.keyboard.type("06122027");
  await expect(from).toHaveValue("2027-06-12");
  await page.keyboard.press("Backspace");
  await expect(from).toHaveValue("");
  await expectInUse(from);
  await page.keyboard.type("2028");
  await expect(from).toHaveValue("2028-06-12");
  await from.fill("");
  await expectInUse(from);

  await weekend.press("Space");
  await expect(weekend).toBeChecked();
  await page.keyboard.press("Space");
  await expect(weekend).not.toBeChecked();
  await expectInUse(weekend);
});

test("dates from a link or saved filters open the panel, which can still be closed", async ({
  page,
}) => {
  await saveFilters(page, { weekendOnly: true });
  const panel = page.locator(".discoveryDates").first();
  for (const path of ["/", "/?maxDays=3"]) {
    await openHome(page, path);
    await expect(panel).toHaveAttribute("open");
    await panel.locator("summary").press("Enter");
    await expect(panel).not.toHaveAttribute("open");
    await page.locator(".filterToggles input").first().press("Space");
    await expect(panel).not.toHaveAttribute("open");
  }
});

for (const [locale, { none, one, all, other }] of Object.entries({
  en: { none: "0 festivals", one: "1 festival", all: "4 festivals", other: "de" },
  de: { none: "0 Festivals", one: "1 Festival", all: "4 Festivals", other: "ru" },
  ru: { none: "0 фестивалей", one: "1 фестиваль", all: "4 фестиваля", other: "en" },
})) {
  test(`each filter change announces the number of results once (${locale})`, async ({ page }) => {
    await saveFilters(page, { country: "FR" });
    await page.clock.install();
    await chooseLanguage(page, locale);
    await openHome(page, "/?maxDays=2");
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const cards = page.locator(".festivalCard");
    const search = page.locator(".search input");
    const country = page.locator(".filterBar select").first();
    const status = page.locator('.filterBar > [role="status"]');

    // Filters from a link or an earlier visit are not a change made by the visitor.
    await expect(cards).toHaveCount(0);
    await page.clock.runFor(5000);
    await expect(status).toBeEmpty();

    // Record everything a screen reader could announce from the live region.
    await status.evaluate((region) => {
      window.__announced = [];
      new MutationObserver(() => {
        if (region.textContent) window.__announced.push(region.textContent);
      }).observe(region, { characterData: true, childList: true, subtree: true });
    });
    const announced = async () => {
      await page.clock.runFor(5000);
      return page.evaluate(() => window.__announced.splice(0));
    };

    // Leaving the link brings the saved country back.
    await page.locator(".clearFilters").click();
    await expect(cards).toHaveCount(1);
    expect(await announced()).toEqual([one]);
    for (const key of "west") {
      await search.press(key);
      await page.clock.runFor(200);
    }
    await expect(search).toHaveValue("west");
    expect(await announced()).toEqual([one]);
    // The number stays the same, but the visitor still learns that the filter was applied.
    await country.selectOption("all");
    expect(await announced()).toEqual([one]);
    await search.fill("QuietWeekendNoMatch");
    await expect(cards).toHaveCount(0);
    expect(await announced()).toEqual([none]);
    await page.locator(".clearFilters").click();
    await expect(cards).toHaveCount(4);
    expect(await announced()).toEqual([all]);

    // Neither another order nor another language changes the results.
    await page.locator(".discoveryOrder select").selectOption("name");
    expect(await announced()).toEqual([]);
    await page.locator(".languagePicker select").selectOption(other);
    await expect(page.locator("html")).toHaveAttribute("lang", other);
    expect(await announced()).toEqual([]);
  });
}
