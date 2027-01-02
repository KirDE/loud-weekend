import { databaseOf } from "../../lib/database.ts";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { publishAgentEditionFacts } from "../../lib/catalog/publication.ts";
import { editionKey } from "../../lib/catalog/freshness.ts";
import { readSitemapPublications } from "../../lib/catalog/sitemap-publications.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

const year = 2027;
const slug = "browser-camping-fixture";
const city = "Fixture City";
const sourceUrl = "https://www.camping.example.test/camping";
const checkedOn = "2026-11-23";
const headings = {
  en: "Camping and on-site facilities",
  de: "Camping und Ausstattung",
  ru: "Кемпинг и удобства",
};
const description = {
  en: "Fixture tents and caravans are allowed.",
  de: "Testzelte und Wohnwagen sind erlaubt.",
  ru: "Тестовые палатки и автодома разрешены.",
};
const caveats = {
  en: "Fixture places are limited.",
  de: "Testplätze sind begrenzt.",
  ru: "Количество тестовых мест ограничено.",
};

test("reviewed edition camping facts are accessible in every locale", async ({ browser }) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const edition = { status: "TBA", ticketStatus: "UNKNOWN", sourceUpdatedAt: new Date() };
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Camping fixture",
      city,
      country: "Fixture country",
      countryCode: "DE",
      officialUrl: "https://www.camping.example.test/",
      genres: [],
      catalogOrder: 9000,
      editions: {
        create: [
          { ...edition, year, recordState: "CURRENT", completeness: "TBA" },
          {
            ...edition,
            year: year - 1,
            status: "CONFIRMED",
            recordState: "ARCHIVED",
            completeness: "COMPLETE",
            snapshotAt: new Date("2026-10-10T08:00:00Z"),
          },
        ],
      },
    },
    include: { editions: true },
  });
  const record = {
    editionId: festival.editions.find((item) => item.year === year).id,
    festivalSlug: slug,
    editionYear: year,
    city,
    countryCode: "DE",
    organizerHost: "camping.example.test",
    sourceUrl,
    checkedOn,
    facts: [
      { field: "arrival", earliestDate: "2027-07-26" },
      { field: "camping", description },
      { field: "caveats", description: caveats },
    ],
  };
  const publish = (camping) =>
    databaseOf(db).transaction((tx) =>
      publishAgentEditionFacts(tx, {
        sourceId: `camping:${randomUUID()}`,
        kind: "camping",
        value: camping,
        evidence: {},
      }),
    );
  const regionOf = (page, lang = "en") => page.getByRole("region", { name: headings[lang] });
  try {
    const page = await browser.newPage();
    for (const path of [`/festivals/${slug}/`, `/festivals/${slug}/${year}/`]) {
      await page.goto(path);
      await expect(regionOf(page)).toHaveCount(0);
    }
    expect((await publish(record)).fields).toEqual(["camping"]);
    expect(await publish(record), "an unchanged observation is not a publication").toBeNull();

    for (const lang of Object.keys(headings)) {
      const context = await browser.newContext({ viewport: { width: 320, height: 760 } });
      try {
        const small = await context.newPage();
        await chooseLanguage(small, lang);
        for (const path of [`/festivals/${slug}/`, `/festivals/${slug}/${year}/`]) {
          await small.goto(path);
          await expect(small.locator("html")).toHaveAttribute("lang", lang);
          const panel = regionOf(small, lang);
          await expect(panel.locator("dd")).toHaveCount(record.facts.length);
          await expect(panel.locator(`a[href="${sourceUrl}"]`)).toBeVisible();
          await expect(panel.locator(`time[datetime="${checkedOn}"]`)).toBeVisible();
          await expect(panel.locator('time[datetime="2027-07-26"]')).toBeVisible();
          for (const text of [description[lang], caveats[lang]])
            await expect(panel.getByText(text, { exact: true })).toBeVisible();
          expect(
            await small.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(320);
        }
        await small.goto("/festivals/synthetic-fest/");
        await expect(regionOf(small, lang)).toHaveCount(0);
      } finally {
        await context.close();
      }
    }
    await page.goto(`/festivals/${slug}/${year - 1}/`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(String(year - 1));
    await expect(regionOf(page)).toHaveCount(0);

    // A changed observation is one publication that moves only this edition's dates.
    const key = editionKey(slug, year);
    const before = await readSitemapPublications(databaseOf(db), new Date());
    const changed = structuredClone(record);
    changed.facts[0].earliestDate = "2027-07-27";
    const publication = await publish(changed);
    const createdAt = publication.createdAt.toISOString();
    const after = await readSitemapPublications(databaseOf(db), new Date());
    expect(after.get(key)).toEqual({
      ...before.get(key),
      festival: createdAt,
      edition: createdAt,
    });
    for (const [other, dates] of before) if (other !== key) expect(after.get(other)).toEqual(dates);
    await page.goto(`/festivals/${slug}/`);
    await expect(regionOf(page).locator('time[datetime="2027-07-27"]')).toBeVisible();

    await db.festivalEdition.update({
      where: { id: record.editionId },
      data: { year: year + 1 },
    });
    await page.reload();
    await expect(page.getByRole("heading", { name: "Camping fixture", exact: true })).toBeVisible();
    await expect(regionOf(page)).toHaveCount(0);
  } finally {
    await db.festival.delete({ where: { id: festival.id } });
    await db.$disconnect();
  }
});
