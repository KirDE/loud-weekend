import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { artist as catalogueFixture } from "../support/catalog.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const fixtures = [
  { slug: "layout-monogram-fixture", name: "UnbrokenSyntheticArtistHeading", portrait: false },
  {
    slug: "layout-portrait-fixture",
    name: "AnotherUnbrokenSyntheticArtistHeading",
    portrait: true,
  },
];
const alias = "UnbrokenSyntheticAliasThatAlsoNeedsRoomToWrap";
const slugs = fixtures.map(({ slug }) => slug);
test.beforeAll(async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, year: 2027 },
  });
  for (const { slug, name, portrait } of fixtures) {
    const artist = await db.artist.create({
      data: {
        slug,
        name,
        aliases: [alias],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: catalogueFixture.freshness,
        ...(portrait
          ? {
              imageUrl: "/icons/icon-192.png",
              imageAlt: "Synthetic portrait",
              imageWidth: 192,
              imageHeight: 192,
            }
          : {}),
      },
    });
    await db.lineupEntry.create({
      data: {
        editionId: edition.id,
        artistId: artist.id,
        billing: "LINEUP",
        position: portrait ? 91 : 90,
      },
    });
  }
});

test.afterAll(async () => {
  await db.lineupEntry.deleteMany({ where: { artist: { slug: { in: slugs } } } });
  await db.artist.deleteMany({ where: { slug: { in: slugs } } });
  await db.$disconnect();
});

async function measure(hero) {
  return hero.evaluate((section) => {
    const textBounds = (selector) => {
      const element = section.querySelector(selector);
      const range = document.createRange();
      range.selectNodeContents(element);
      const { left, right } = range.getBoundingClientRect();
      return { left, right };
    };
    const { left, right } = section.getBoundingClientRect();
    return {
      left,
      right,
      name: textBounds("h1"),
      alias: textBounds("small"),
      fontSize: parseFloat(getComputedStyle(section.querySelector("h1")).fontSize),
      flow: getComputedStyle(section).flexDirection,
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
}

for (const lang of ["en", "de", "ru"]) {
  for (const { slug, name, portrait } of fixtures) {
    test(`${lang} unbroken artist name and alias fit with ${portrait ? "portrait" : "monogram"}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 340, height: 850 });
      await page.goto(`/${lang}/artists/${slug}/`);
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      const hero = page.locator(".artistHero");
      await expect(hero.getByRole("heading", { name, exact: true })).toBeVisible();
      await expect(hero.locator("small")).toContainText(alias);
      await expect(hero.locator(portrait ? ".artistPortrait" : ".artistMonogram")).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: info.outputPath("340px.png") });
      for (const width of [340, 320, 375, 390, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        const layout = await measure(hero);
        const detail = `${width}px: ${JSON.stringify(layout)}`;
        expect(layout.scrollWidth, detail).toBeLessThanOrEqual(layout.viewport + 1);
        for (const bounds of [layout.name, layout.alias]) {
          expect(bounds.left, detail).toBeGreaterThanOrEqual(layout.left - 1);
          expect(bounds.right, detail).toBeLessThanOrEqual(layout.right + 1);
        }
        expect(layout.flow).toBe(width === 1280 ? "row" : "column");
        expect(layout.fontSize).toBe(width === 1280 ? 89.6 : 45);
      }
      await page.screenshot({ path: info.outputPath("1280px.png") });
    });
  }
}
