import { expect, test } from "@playwright/test";
import { databaseOf } from "../../lib/database.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { campingDescriptionFields } from "../../lib/camping-fields.ts";
import { publishCampingObservation } from "../../lib/catalog/camping-import.ts";
import { chooseLanguage } from "../support/browser-language.mjs";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient(),
  slug = "synthetic-reviewed-amenities";
let id;
test.beforeAll(async () => {
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Synthetic reviewed amenities",
      city: "Fixture city",
      country: "Fixture country",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://amenities.example.test/",
      catalogOrder: 9000,
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  id = festival.id;
  await databaseOf(db).transaction((tx) =>
    publishCampingObservation(tx, {
      editionId: festival.editions[0].id,
      festivalSlug: slug,
      editionYear: 2027,
      city: "Fixture city",
      countryCode: "DE",
      organizerHost: "amenities.example.test",
      sourceUrl: "https://amenities.example.test/conditions",
      checkedOn: "2026-11-29",
      facts: campingDescriptionFields.map((field) => ({
        field,
        description: {
          en: `Reviewed synthetic ${field}; conditions apply.`,
          de: `Geprüfte synthetische ${field}-Angaben mit Bedingungen.`,
          ru: `Проверенные синтетические условия: ${field}.`,
        },
      })),
    }),
  );
});
test.afterAll(async () => {
  if (id) await db.festival.delete({ where: { id } });
  await db.$disconnect();
});
const copy = {
  en: [
    "Camping and on-site facilities",
    "Electricity (location and restrictions)",
    "Camping",
    "Not verified",
  ],
  de: [
    "Camping und Ausstattung",
    "Strom (Bereich und Einschränkungen)",
    "Camping",
    "Nicht verifiziert",
  ],
  ru: ["Кемпинг и удобства", "Электричество: зона и ограничения", "Кемпинг", "Не подтверждено"],
};
for (const [lang, [heading, power, camping, unknown]] of Object.entries(copy))
  for (const width of [320, 1280])
    test(`${lang} qualified amenities and comparison at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await chooseLanguage(page, lang);
      await page.goto(`/festivals/${slug}/`);
      const panel = page.getByRole("region", { name: heading });
      await expect(panel.locator("dt")).toHaveCount(campingDescriptionFields.length);
      expect(
        (await panel.locator("dt").allTextContents()).every(
          (t) => t.trim() && !t.includes("undefined"),
        ),
      ).toBe(true);
      await expect(panel.getByText(power, { exact: true })).toBeVisible();
      const source = panel.locator('a[href="https://amenities.example.test/conditions"]');
      await source.focus();
      await expect(source).toBeFocused();
      await expect(panel.locator('time[datetime="2026-11-29"]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await page.goto("/");
      await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
      for (const name of ["Synthetic reviewed amenities", "Synthetic Fest"]) {
        await page
          .locator(".festivalCard")
          .filter({ has: page.getByRole("heading", { name, exact: true }) })
          .locator(".compareButton")
          .click();
      }
      const row = page
        .locator(".comparisonTable")
        .getByRole("row")
        .filter({ has: page.getByRole("rowheader", { name: camping, exact: true }) });
      await expect(row.getByText(power, { exact: true })).toBeVisible();
      await expect(row.getByText(unknown, { exact: true })).toBeVisible();
      await expect(row.locator("dt")).toHaveCount(campingDescriptionFields.length);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    });
