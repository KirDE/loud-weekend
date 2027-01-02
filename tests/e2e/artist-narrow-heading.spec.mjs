import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const fixtures = [
  { slug: "layout-plain-fixture", name: "UnbrokenSyntheticArtistHeading", portrait: false },
  {
    slug: "layout-portrait-fixture",
    name: "AnotherUnbrokenSyntheticArtistHeading",
    portrait: true,
  },
];
const alias = "UnbrokenSyntheticAliasThatAlsoNeedsRoomToWrap";
const venue = "UnbrokenSyntheticVenueThatAlsoNeedsRoomToWrap, Synthetic City";
const slugs = fixtures.map(({ slug }) => slug);
const text = {
  language: "en",
  text: "This synthetic act from Synthetic City has played loud music since 1999.",
  title: "Synthetic act",
  revisionId: 5,
};
const bytes = await sharp({
  create: { width: 640, height: 427, channels: 3, background: "#4a5568" },
})
  .webp()
  .toBuffer();
const sizeBytes = bytes.length;
const sha256 = createHash("sha256").update(bytes).digest("hex");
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
        recentSetlists: [{ date: "2026-02-01", venue, url: "https://setlist.example.test/layout" }],
        freshness: {},
        ...(portrait
          ? {
              picture: {
                create: {
                  width: 640,
                  height: 427,
                  author: "UnbrokenSyntheticPhotographerNameThatNeedsRoom",
                  license: "CC BY-SA 4.0",
                  licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
                  sourceUrl: "https://commons.wikimedia.org/wiki/File:Synthetic.jpg",
                  fileSha1: "synthetic",
                  asset: { create: { sha256, mimeType: "image/webp", sizeBytes, bytes } },
                },
              },
              texts: { create: text },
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
  await db.assetBlob.deleteMany({ where: { sha256 } });
  await db.$disconnect();
});

async function measure(header) {
  return header.evaluate((section) => {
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
      alias: textBounds("p"),
      picture: section.querySelector(".artistPicture")?.getBoundingClientRect().toJSON(),
      actions: section.querySelector(".pageActions").getBoundingClientRect().toJSON(),
      fontSize: parseFloat(getComputedStyle(section.querySelector("h1")).fontSize),
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
}

test("a picture and a text name their sources and licences", async ({ page }) => {
  const [, { slug, name }] = fixtures;
  await page.goto(`/artists/${slug}/`);
  const image = page.getByRole("img", { name: `Photo: ${name}` });
  await expect
    .poll(() => image.evaluate(({ complete, naturalWidth }) => complete && naturalWidth))
    .toBe(640);
  const caption = page.locator(".artistPicture figcaption");
  await expect(caption).toHaveText(
    "Photo: UnbrokenSyntheticPhotographerNameThatNeedsRoom, CC BY-SA 4.0, Wikimedia Commons, resized",
  );
  await expect(page.getByText(text.text)).toBeVisible();
  const source = page.locator(".artistTextSource");
  await expect(source).toHaveText(
    "From the Wikipedia article Synthetic act, CC BY-SA 4.0, shortened",
  );
  await chooseLanguage(page, "de");
  await page.reload();
  await expect(page.getByText(text.text)).toHaveAttribute("lang", "en");
  await expect(source).toContainText("Text auf Englisch.");
});

for (const lang of ["en", "de", "ru"]) {
  test(`${lang} place of a show does not cover its setlist link`, async ({ page }) => {
    await chooseLanguage(page, lang);
    await page.goto(`/artists/${fixtures[0].slug}/`);
    const show = page.locator(".artistSetlists li");
    await expect(show).toContainText(venue);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const width of [320, 375, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      const layout = await show.evaluate((item) => {
        const bounds = (selector) => {
          const range = document.createRange();
          range.selectNodeContents(item.querySelector(selector));
          return range.getBoundingClientRect().toJSON();
        };
        const right = item.getBoundingClientRect().right;
        return { right, date: bounds("time"), place: bounds("span"), link: bounds("a") };
      });
      const { right, date, place, link } = layout;
      const detail = `${width}px: ${JSON.stringify(layout)}`;
      expect(place.right <= link.left || place.top >= link.bottom, detail).toBe(true);
      expect(date.right, detail).toBeLessThanOrEqual(link.left);
      expect(Math.max(place.right, link.right), detail).toBeLessThanOrEqual(right + 1);
    }
  });

  for (const { slug, name, portrait } of fixtures) {
    test(`${lang} unbroken artist name and alias fit ${portrait ? "beside" : "without"} a picture`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 340, height: 850 });
      await chooseLanguage(page, lang);
      await page.goto(`/artists/${slug}/`);
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      const header = page.locator(".festivalHeader");
      await expect(header.getByRole("heading", { name, exact: true })).toBeVisible();
      await expect(header.getByText(alias)).toBeVisible();
      await expect(header.getByRole("img")).toHaveCount(portrait ? 1 : 0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: info.outputPath("340px.png") });
      for (const width of [340, 320, 375, 390, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        const layout = await measure(header);
        const detail = `${width}px: ${JSON.stringify(layout)}`;
        expect(layout.scrollWidth, detail).toBeLessThanOrEqual(layout.viewport + 1);
        for (const bounds of [layout.name, layout.alias]) {
          expect(bounds.left, detail).toBeGreaterThanOrEqual(layout.left - 1);
          expect(bounds.right, detail).toBeLessThanOrEqual(layout.right + 1);
        }
        expect(layout.fontSize, detail).toBeGreaterThanOrEqual(28);
        if (width === 1280 && portrait)
          expect(layout.picture.left, detail).toBeGreaterThanOrEqual(layout.name.right);
        else if (portrait)
          expect(layout.picture.top, detail).toBeGreaterThanOrEqual(layout.actions.bottom);
      }
      await page.screenshot({ path: info.outputPath("1280px.png") });
    });
  }
}
