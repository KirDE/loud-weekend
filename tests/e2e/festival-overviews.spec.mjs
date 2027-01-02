import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "browser-overview-fixture";
const year = 2027;
const city = "Fixture City";
const officialUrl = "https://www.overview.example.test/";
const sourceUrl = officialUrl + "news/2027";
const checkedOn = "2026-11-23";
const summary = {
  en: "Fixture overview: eight stages and open-air camping.",
  de: "Testübersicht: acht Bühnen und Camping im Freien.",
  ru: "Тестовый обзор: восемь сцен и кемпинг под открытым небом.",
};

let festivalId;
let editionId;
test.beforeAll(async () => {
  const { id, editions } = await db.festival.create({
    data: {
      slug,
      name: "Fixture Festival",
      country: "France",
      countryCode: "FR",
      city,
      genres: [],
      officialUrl,
      catalogOrder: 9000,
      editions: {
        create: {
          year,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-10-01T00:00:00Z"),
        },
      },
    },
    include: { editions: true },
  });
  festivalId = id;
  editionId = editions[0].id;
  // Overviews were published by a retired importer; the public pages keep showing them.
  await db.editionOverview.create({
    data: {
      editionId,
      city,
      countryCode: "FR",
      organizerHost: "overview.example.test",
      checkedOn: new Date(checkedOn),
      sourceUrls: [sourceUrl],
      summaryEn: summary.en,
      summaryDe: summary.de,
      summaryRu: summary.ru,
    },
  });
});
test.afterAll(async () => {
  if (festivalId) await db.festival.delete({ where: { id: festivalId } });
  await db.$disconnect();
});

test("a stored overview is shown only while the catalogue city matches it", async ({ page }) => {
  const region = page.getByRole("region", { name: "About this festival" });
  await page.goto(`/festivals/${slug}/`);
  await expect(region.getByText(summary.en, { exact: true })).toBeVisible();
  await db.festival.update({ where: { id: festivalId }, data: { city: "Other City" } });
  try {
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fixture Festival");
    await expect(region).toHaveCount(0);
  } finally {
    await db.festival.update({ where: { id: festivalId }, data: { city } });
  }
});

for (const [lang, heading] of Object.entries({
  en: "About this festival",
  de: "Über dieses Festival",
  ru: "О фестивале",
})) {
  test(`${lang} shows the localized reviewed observation and provenance`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    const region = page.getByRole("region", { name: heading });
    await chooseLanguage(page, lang);
    for (const path of [`/festivals/${slug}/`, `/festivals/${slug}/${year}/`]) {
      await page.goto(path);
      await expect(region.getByText(summary[lang], { exact: true })).toBeVisible();
      await expect(region.locator(`a[href="${sourceUrl}"]`)).toBeVisible();
      await expect(region.locator("time")).toHaveAttribute("datetime", checkedOn);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        320,
      );
    }
    await page.goto("/festivals/synthetic-fest/2027/");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("2027");
    await expect(region).toHaveCount(0);
    await page.goto("/festivals/synthetic-fest/");
    await expect(region).toHaveCount(0);
  });
}
