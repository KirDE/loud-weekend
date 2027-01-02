import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = `synthetic-collapsed-sections-${process.pid}`;
const note = "Synthetic reviewed dates";
const evidence = "https://festival.example.test/2027/";

test.use({ hasTouch: true });

test.beforeAll(async () => {
  await db.festival.create({
    data: {
      slug,
      name: "Synthetic Collapsed Sections",
      officialUrl: "https://festival.example.test/",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      catalogOrder: 9998,
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-10-10T08:00:00Z"),
          provenance: {
            create: { field: "dates", url: evidence, note, checkedAt: new Date("2026-10-10") },
          },
        },
      },
    },
  });
  await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: `${slug}:dates`,
      actorLabel: "fixture editor",
      festivalSlug: slug,
      editionYear: 2027,
      fields: ["startDate"],
      createdAt: new Date("2026-10-08T08:00:00Z"),
    },
  });
});
test.afterAll(async () => {
  // Publications are append-only. Their dedicated fixture slug is no longer public.
  await db.festival.deleteMany({ where: { slug } });
  await db.$disconnect();
});

const locales = {
  en: ["Provenance", "Published changes"],
  de: ["Quellenangaben", "Veröffentlichte Änderungen"],
  ru: ["Источники данных", "Опубликованные изменения"],
};

for (const [language, [provenance, changes]] of Object.entries(locales)) {
  for (const width of [320, 1280]) {
    test(`source notes and history open independently (${language}, ${width}px)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await chooseLanguage(page, language);
      await page.goto(`/festivals/${slug}/2027/`);
      const sources = page.getByRole("region", { name: provenance });
      const history = page.getByRole("region", { name: changes });
      const source = sources.locator(`p:has-text("${note}")`);
      const entry = history.locator("time");
      await expect(sources.getByRole("heading", { name: provenance })).toBeVisible();
      await expect(history.getByRole("heading", { name: changes })).toBeVisible();
      await expect(source).toBeHidden();
      await expect(entry).toBeHidden();

      await sources.locator("summary").tap();
      await expect(source).toBeVisible();
      await expect(source.getByRole("link")).toHaveAttribute("href", evidence);
      await expect(entry).toBeHidden();

      const control = history.locator("summary");
      await control.focus();
      await control.press("Enter");
      await expect(entry).toBeVisible();
      await expect(control).toHaveCSS("outline-style", "solid");
      await expect(source).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );

      await control.press("Space");
      await expect(entry).toBeHidden();
      await expect(source).toBeVisible();
    });
  }
}

test("links into the change history still show their target", async ({ page }) => {
  await page.goto(`/festivals/${slug}/2027/#edition-history`);
  const history = page.getByRole("region", { name: "Published changes" });
  await expect(history.getByRole("heading")).toBeInViewport();

  const entry = history.locator("li");
  await expect(entry).toBeHidden();
  await entry.evaluate((element) => {
    element.id = "synthetic-entry";
    location.hash = element.id;
  });
  await expect(entry).toBeInViewport();
});
