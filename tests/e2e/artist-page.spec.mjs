import { createHash, randomUUID } from "node:crypto";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.use({ serviceWorkers: "block" });

const db = createPrismaClient();
const prefix = "artist-page-fixture-";
const slug = prefix + randomUUID();
const name = "KoЯn Fixture";
const otherAct = `Unrelated act ${randomUUID()}`;
const path = `/artists/${slug}/`;
const spotifyUrl = `https://open.spotify.com/artist/${"a".repeat(22)}`;
const day = (date) => new Date(`${date}T00:00:00Z`);
const checkedAt = day("2026-12-23");
const songs = ["Anthem", "UnbrokenSyntheticSongTitleThatNeedsRoom"].map((title, index) => ({
  title,
  trackId: "bc"[index].repeat(22),
  reason: "top_track",
}));
const festivals = [
  // The longest ticket state, which needs no evidence of its own.
  ["Freiluftfestival am Fixture-Hafen", "2027-06-28", "2027-07-04", "FREE"],
  ["Second Fixture", "2027-08-06", "2027-08-08", "SOLD_OUT"],
  ["Undated Fixture", null, null, "UNKNOWN"],
];
const bytes = await sharp({
  create: { width: 640, height: 427, channels: 3, background: "#4a5569" },
})
  .webp()
  .toBuffer();
const sha256 = createHash("sha256").update(bytes).digest("hex");

const removeFixtures = async () => {
  await db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.assetBlob.deleteMany({ where: { sha256 } });
};

test.beforeAll(async () => {
  await removeFixtures();
  const act = { identityState: "UNRESOLVED", recentSetlists: [], freshness: {} };
  const artist = await db.artist.create({
    data: {
      ...act,
      slug,
      name,
      aliases: ["Fixture Stage Name"],
      origin: "Norway",
      genres: ["doom metal", "sludge"],
      topTracks: ["Anthem"],
      recentSetlists: [
        { date: "2026-02-01", venue: "Sample Hall", url: "https://setlist.example.test/page" },
      ],
      links: {
        create: [
          { label: "Spotify", url: spotifyUrl, source: "spotify", verified: true },
          {
            label: "Official site",
            url: "https://artist-page.example.test/",
            source: "official",
            verified: true,
          },
        ],
      },
      picture: {
        create: {
          width: 640,
          height: 427,
          author: "Jane Example",
          license: "CC BY-SA 4.0",
          licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
          sourceUrl: "https://commons.wikimedia.org/wiki/File:Synthetic.jpg",
          fileSha1: "synthetic",
          asset: {
            create: { sha256, mimeType: "image/webp", sizeBytes: bytes.length, bytes },
          },
        },
      },
      texts: {
        create: { language: "en", text: "A synthetic act.", title: "Synthetic act", revisionId: 5 },
      },
      repertoires: {
        create: ["spotify", "youtube_music"].map((provider) => ({ provider, checkedAt, songs })),
      },
    },
  });
  const other = await db.artist.create({ data: { ...act, slug: `${slug}-other`, name: otherAct } });
  for (const [index, [title, startDate, endDate, ticketStatus]] of festivals.entries())
    await db.festival.create({
      data: {
        slug: `${slug}-${index}`,
        name: title,
        country: "Germany",
        countryCode: "DE",
        city: "Mönchengladbach",
        officialUrl: `https://artist-page-${index}.example.test/`,
        genres: [],
        catalogOrder: 9300 + index,
        editions: {
          create: {
            year: 2027,
            startDate: startDate && day(startDate),
            endDate: endDate && day(endDate),
            status: startDate ? "CONFIRMED" : "TBA",
            ticketStatus,
            recordState: "CURRENT",
            completeness: "PARTIAL",
            sourceUpdatedAt: checkedAt,
            lineup: {
              create: [artist, other].map(({ id }, position) => ({
                artistId: id,
                billing: "LINEUP",
                position,
              })),
            },
          },
        },
      },
    });
});
test.afterAll(async () => {
  await removeFixtures();
  await db.$disconnect();
});

/** Saving waits for the stored plan, so the page answers from then on. */
const open = async (page) => {
  await page.goto(path);
  await expect(page.locator(".favoriteButton")).toBeEnabled();
};

test(
  "name, actions and the first festival come first on a phone",
  { tag: "@smoke" },
  async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    const save = page.getByRole("button", { name: `Save: ${name}` });
    const listen = page.getByRole("link", { name: "Listen on Spotify" });
    const share = page.getByRole("button", { name: "Share", exact: true });
    const appearances = page.getByRole("region", { name: "2027 appearances" });
    const rows = appearances.getByRole("listitem");
    const heading = page.getByRole("heading", { level: 1, name, exact: true });
    for (const first of [heading, save, listen, share, rows.first()])
      await expect(first).toBeInViewport({ ratio: 1 });
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toHaveText(
      "Jun 28 – Jul 4 Mon–Sun · 2027Freiluftfestival am Fixture-Hafen" +
        "Mönchengladbach, GermanyFree admission — no ticket needed",
    );
    await expect(rows.last()).toHaveText(
      "No confirmed dates yetUndated Fixture 2027Mönchengladbach, Germany",
    );

    // The keyboard follows the order on the screen.
    await page.locator("main .back").focus();
    for (const next of [save, listen, share]) {
      await page.keyboard.press("Tab");
      await expect(next).toBeFocused();
    }
    for (const source of await page.locator(".artistPicture a").all()) {
      await page.keyboard.press("Tab");
      await expect(source).toBeFocused();
    }
    await page.keyboard.press("Tab");
    await expect(rows.first().getByRole("link")).toBeFocused();
    await save.press("Enter");
    await expect(page.getByRole("button", { name: `Saved: ${name}` })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // The page sends the rows, not the whole bill of each festival.
    expect(await (await page.request.get(path)).text()).not.toContain(otherAct);
  },
);

for (const language of ["en", "de", "ru"])
  test(`the page fits every width with large enough targets (${language})`, async ({ page }) => {
    const mismatches = [];
    page.on("pageerror", ({ message }) => mismatches.push(message));
    await chooseLanguage(page, language);
    await open(page);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const image = page.locator(".artistPicture img");
    await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBe(640);
    // 640px is also a window of 1280px at 200% zoom.
    for (const width of [320, 360, 390, 601, 640, 768, 901, 1101, 1400]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        `${width}px`,
      ).toBeLessThanOrEqual(width);
      const picture = await image.boundingBox();
      expect(picture.width / picture.height, `${width}px`).toBeCloseTo(640 / 427, 1);
      const small = await page.locator("main :is(a, button, summary)").evaluateAll((targets) =>
        targets
          .filter((target) => target.checkVisibility())
          .filter((target) => {
            const { width, height } = target.getBoundingClientRect();
            return Math.min(width, height) < (target.closest(".pageActions") ? 44 : 24);
          })
          .map((target) => target.outerHTML.slice(0, 120)),
      );
      expect(small, `${width}px`).toEqual([]);
    }
    expect(mismatches).toEqual([]);
  });

for (const theme of ["light", "dark"])
  test(`the artist page meets WCAG 2.2 AA in ${theme}`, async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const { violations } = await new AxeBuilder({ page })
        .include("main")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      const found = violations.flatMap(({ id, nodes }) =>
        nodes.map(({ html }) => `${id}: ${html.slice(0, 120)}`),
      );
      expect.soft(found, `${width}px`).toEqual([]);
    }
    const levels = await page
      .locator("main :is(h1, h2, h3, h4)")
      .evaluateAll((headings) => headings.map(({ tagName }) => Number(tagName[1])));
    expect(levels.filter((level) => level === 1)).toEqual([1]);
    expect(levels[0]).toBe(1);
    for (const [index, level] of levels.entries())
      if (index) expect(level - levels[index - 1], levels.join()).toBeLessThanOrEqual(1);
  });
