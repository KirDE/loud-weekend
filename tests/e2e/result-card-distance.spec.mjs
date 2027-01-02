import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";
import { closeFilters, openFilters } from "../support/open-filters.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const unlocated = { slug: "synthetic-south" };
let coordinates;

test.beforeAll(async () => {
  coordinates = await db.festival.findUniqueOrThrow({
    where: unlocated,
    select: { latitude: true, longitude: true },
  });
  await db.festival.update({ where: unlocated, data: { latitude: null, longitude: null } });
});
test.afterAll(async () => {
  if (coordinates) await db.festival.update({ where: unlocated, data: coordinates });
  await db.$disconnect();
});

const storageKey = "festival-radar-planner-v1";
const customOrigin = {
  name: "Fixture Harbour",
  countryCode: "PT",
  latitude: 38.72,
  longitude: -9.14,
};
const locales = {
  en: {
    from: "From ",
    distance: (km, origin) => `${km} km in a straight line from ${origin}`,
    customLabel: "Fixture Harbour, Portugal",
    farKm: "1,962",
    unavailable: "distance unavailable",
    compareRow: /^Location \/ distance from/,
  },
  de: {
    from: "Ab ",
    distance: (km, origin) => `${km} km Luftlinie von ${origin}`,
    customLabel: "Fixture Harbour, Portugal",
    farKm: "1.962",
    unavailable: "Entfernung nicht verfügbar",
    compareRow: /^Ort \/ Entfernung ab/,
  },
  ru: {
    from: "От ",
    distance: (km, origin) => `${km} км по прямой от ${origin}`,
    customLabel: "Fixture Harbour, Португалия",
    farKm: "1 962",
    unavailable: "расстояние недоступно",
    compareRow: /^Место \/ расстояние от/,
  },
};

for (const [locale, copy] of Object.entries(locales)) {
  test(`cards show straight-line distances only while distance matters (${locale})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 850 });
    await chooseLanguage(page, locale);
    await page.goto("/");
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    const card = (name) =>
      page
        .locator(".festivalCard")
        .filter({ has: page.getByRole("heading", { name, exact: true }) });
    const location = (name) => card(name).locator(".location");
    const select = (value) =>
      page.locator("select").filter({ has: page.locator(`option[value="${value}"]`) });
    const origin = select("berlin");
    const limit = select("500");
    const sort = select("distance");
    const choose = async (control, value) => {
      await openFilters(page);
      await control.selectOption(value);
      await closeFilters(page);
    };
    // The cards must name the origin exactly as the origin control does.
    const originName = async (value) => {
      const text = await origin.locator(`option[value="${value}"]`).textContent();
      expect(text).toMatch(new RegExp(`^${copy.from}\\S`));
      return text.slice(copy.from.length);
    };
    const berlin = await originName("berlin");
    const cologne = await originName("cologne");
    const expectCompactCards = async () => {
      await expect(page.locator(".festivalCard")).toHaveCount(4);
      for (const text of await page.locator(".location").allTextContents())
        expect(text).not.toMatch(/\d|Berlin|Берлин/);
      await expect(location("Synthetic South")).not.toContainText(copy.unavailable);
    };
    await expectCompactCards();

    // A limit alone shows the value it filters by, and a new preset origin replaces it.
    await choose(limit, "500");
    await expect(page.locator(".festivalCard")).toHaveCount(1);
    await expect(location("Synthetic Fest")).toContainText(copy.distance(367, berlin));
    await choose(origin, "cologne");
    await expect(page.locator(".festivalCard")).toHaveCount(2);
    await expect(location("Synthetic Fest")).toContainText(copy.distance(239, cologne));
    await expect(location("Synthetic West")).toContainText(copy.distance(485, cologne));

    // Sorting alone keeps a festival without coordinates and says that its distance is unknown.
    await choose(limit, "all");
    await expectCompactCards();
    await sort.selectOption("distance");
    await expect(page.locator(".festivalCard h2")).toHaveText([
      "Synthetic Fest",
      "Synthetic West",
      "Synthetic Alpine",
      "Synthetic South",
    ]);
    await expect(location("Synthetic Alpine")).toContainText(copy.distance(675, cologne));
    await expect(location("Synthetic South")).toContainText(copy.unavailable);

    const savedSort = () =>
      page.evaluate((key) => JSON.parse(localStorage.getItem(key)).savedFilters.sort, storageKey);
    await expect.poll(savedSort).toBe("distance");
    await page.evaluate(
      ([key, customOrigin]) => {
        const planner = JSON.parse(localStorage.getItem(key));
        planner.savedFilters.customOrigin = customOrigin;
        localStorage.setItem(key, JSON.stringify(planner));
      },
      [storageKey, customOrigin],
    );
    await page.reload();
    await expect(origin).toHaveValue("custom");
    await expect(location("Synthetic Fest")).toContainText(
      copy.distance(copy.farKm, copy.customLabel),
    );

    await card("Synthetic Fest").locator(".compareButton").click();
    await card("Synthetic South").locator(".compareButton").click();
    const compared = page
      .locator(".comparisonTable")
      .getByRole("row")
      .filter({ has: page.getByRole("rowheader", { name: copy.compareRow }) });
    await expect(compared).toContainText(copy.customLabel);
    await expect(compared).toContainText(copy.farKm);
    await expect(compared).toContainText(copy.unavailable);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(320);

    await page.locator(".clearFilters").click();
    await expect(origin).toHaveValue("berlin");
    await expectCompactCards();
  });
}
