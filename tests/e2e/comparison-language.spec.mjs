import { expect, test } from "@playwright/test";

const copy = {
  en: {
    preset: ["From Berlin, Germany", "Location / distance from Berlin, Germany"],
    custom: ["From Münsingen, Germany", "Location / distance from Münsingen, Germany"],
  },
  de: {
    preset: ["Ab Berlin, Deutschland", "Ort / Entfernung ab Berlin, Deutschland"],
    custom: ["Ab Münsingen, Deutschland", "Ort / Entfernung ab Münsingen, Deutschland"],
  },
  ru: {
    preset: ["От Берлина, Германия", "Место / расстояние от Берлина, Германия"],
    custom: ["От Münsingen, Германия", "Место / расстояние от Münsingen, Германия"],
  },
};

async function openComparison(page, savedFilters) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(
    (planner) => localStorage.setItem("festival-radar-planner-v1", planner),
    JSON.stringify({ savedFilters }),
  );
  await page.goto("/en/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  for (const name of ["Synthetic Fest", "Synthetic West"]) await compare(page, name);
}
const compare = (page, name) =>
  page
    .locator(".festivalCard")
    .filter({ has: page.getByRole("heading", { name, exact: true }) })
    .locator(".compareButton")
    .click();
async function switchLanguage(page, language) {
  await page.locator(".languagePicker select").selectOption(language);
  await expect(page.locator("html")).toHaveAttribute("lang", language);
}
const originSelect = (page) => page.locator('.filterBar select:has(option[value="berlin"])');
async function expectOrigin(page, [option, heading]) {
  await expect(originSelect(page).locator("option:checked")).toHaveText(option);
  const header = page.getByRole("rowheader", { name: heading, exact: true });
  await expect(header).toBeVisible();
  expect(await header.evaluate((cell) => cell.scrollWidth <= cell.clientWidth)).toBe(true);
  const cells = await page.getByRole("row").filter({ has: header }).getByRole("cell").all();
  return Promise.all(cells.map(async (cell) => (await cell.textContent()).replace(/\D/g, "")));
}

test("language switches keep the comparison without repeating its announcements", async ({
  page,
}) => {
  await openComparison(page, {});
  const status = page.locator('.explorer > [role="status"]');
  const chosen = page.locator(".compareHeading button");
  await expect(status).toHaveText("Synthetic West selected for comparison (2 of 3)");
  const names = await chosen.allTextContents();
  const kilometers = await expectOrigin(page, copy.en.preset);

  // Record everything a screen reader could announce from the live region.
  await status.evaluate((region) => {
    window.__announced = [];
    new MutationObserver(() => {
      if (region.textContent) window.__announced.push(region.textContent);
    }).observe(region, { characterData: true, childList: true, subtree: true });
  });
  const announced = () => page.evaluate(() => window.__announced.splice(0));

  for (const language of ["ru", "de", "en", "ru"]) {
    await switchLanguage(page, language);
    await expect(status).toBeEmpty();
    expect(await announced()).toEqual([]);
    await expect(chosen).toHaveText(names);
    expect(await expectOrigin(page, copy[language].preset)).toEqual(kilometers);
  }

  await chosen.filter({ hasText: "Synthetic West" }).click();
  await expect(status).toHaveText("Synthetic West убран из сравнения (1 из 3)");
  expect(await announced()).toEqual(["Synthetic West убран из сравнения (1 из 3)"]);
  await switchLanguage(page, "de");
  await expect(status).toBeEmpty();
  expect(await announced()).toEqual([]);
  await expect(chosen).toHaveCount(1);
  await compare(page, "Synthetic Alpine");
  await expect(status).toHaveText("Synthetic Alpine zum Vergleich ausgewählt (2 von 3)");
});

test("a custom origin keeps its name and localizes its country", async ({ page }) => {
  await openComparison(page, {
    customOrigin: { name: "Münsingen", countryCode: "DE", latitude: 48.41, longitude: 9.5 },
  });
  await expectOrigin(page, copy.en.custom);
  for (const language of ["ru", "de"]) {
    await switchLanguage(page, language);
    await expectOrigin(page, copy[language].custom);
    // The closed control clips long places, so the complete name is also its tooltip.
    await expect(originSelect(page)).toHaveAttribute("title", copy[language].custom[0]);
  }
});
