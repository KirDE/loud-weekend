import { randomUUID } from "node:crypto";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { hydrated } from "../support/hydrated.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.use({ serviceWorkers: "block" });

const db = createPrismaClient();
const prefix = "playlist-card-fixture-";
const slug = prefix + randomUUID();
const listId = randomUUID().replaceAll("-", "");
const path = `/festivals/${slug}/`;
const syncedAt = new Date("2026-12-02T09:17:29.690Z");
const playlist = (provider, url, tracks, counts) => ({
  provider,
  url,
  artistCount: counts.matchedArtists,
  trackCount: tracks,
  syncedAt,
  coverageEvidence: { ...counts, recordedAt: syncedAt.toISOString() },
});
const removeFixtures = () => db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });

test.beforeAll(async () => {
  await removeFixtures();
  await db.festival.create({
    data: {
      slug,
      name: "Playlist Card Fixture",
      country: "Germany",
      countryCode: "DE",
      // The travel section makes the column of the playlists sticky in a wide window.
      city: "Example City",
      officialUrl: "https://playlist-card.example.test/",
      genres: [],
      catalogOrder: 9300,
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-06-28T00:00:00Z"),
          endDate: new Date("2027-07-04T00:00:00Z"),
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: syncedAt,
          playlists: {
            create: [
              playlist("spotify", `https://open.spotify.com/playlist/${listId.slice(0, 22)}`, 356, {
                matchedArtists: 74,
                eligibleArtists: 74,
              }),
              playlist(
                "youtube_music",
                `https://music.youtube.com/playlist?list=PL${listId}`,
                340,
                {
                  matchedArtists: 67,
                  eligibleArtists: 74,
                  unmatchedReasons: { noEligibleTrack: 4, duplicateTrack: 2, lookupIncomplete: 1 },
                },
              ),
            ],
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

const open = async (page) => {
  await page.goto(path);
  const cards = page.locator(".playlistDetails");
  await expect(cards).toHaveCount(2);
  await hydrated(cards.last().getByRole("button"));
  return ["Spotify", "YouTube Music"].map((provider, index) => {
    const card = cards.nth(index);
    return {
      link: card.getByRole("link"),
      icon: card.getByRole("button", { name: `${provider}: ` }),
      details: card.getByRole("tooltip", { includeHidden: true }),
    };
  });
};
const centre = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return [x + width / 2, y + height / 2];
};

test(
  "hover, focus and Escape control the details without opening the playlist",
  { tag: "@smoke" },
  async ({ page, context }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    const [spotify, youtube] = await open(page);
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    await test.step("the pointer can move onto the details", async () => {
      for (const { icon, details, link } of [spotify, youtube]) {
        await icon.hover();
        await expect(details).toBeVisible();
        await page.mouse.move(...(await centre(details)), { steps: 12 });
        await expect(details).toBeVisible();
        await page.mouse.down();
        await page.mouse.up();
        await expect(details).toBeVisible();
        const [x, y] = await centre(link);
        const covered = await link.evaluate(
          (element, [x, y]) => !element.contains(document.elementFromPoint(x, y)),
          [x, y],
        );
        expect(covered, "the details leave the link of their card free").toBe(false);
        await page.mouse.move(5, 5);
        await expect(details).toBeHidden();
      }
    });

    await test.step("Escape closes them under the pointer", async () => {
      await youtube.icon.hover();
      await expect(youtube.details).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(youtube.details).toBeHidden();
      await page.mouse.move(5, 5);
    });

    await test.step("the keyboard focus opens and closes them", async () => {
      await spotify.link.focus();
      await page.keyboard.press("Tab");
      await expect(spotify.icon).toBeFocused();
      await expect(spotify.details).toBeVisible();
      await expect(spotify.icon).toHaveAccessibleDescription(
        /All eligible artists matched Artists eligible at the recorded sync: 74 /,
      );
      await page.keyboard.press("Escape");
      await expect(spotify.details).toBeHidden();
      await expect(spotify.icon).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(spotify.details).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(youtube.link).toBeFocused();
      await expect(spotify.details).toBeHidden();
    });

    await test.step("only one card shows them", async () => {
      await youtube.icon.click();
      await spotify.icon.hover();
      await expect(spotify.details).toBeVisible();
      await expect(youtube.details).toBeHidden();
      await page.mouse.move(5, 5);
      await expect(spotify.details).toBeHidden();
    });

    await test.step("a click keeps them until a press elsewhere", async () => {
      await youtube.icon.click();
      await page.mouse.move(5, 5);
      await expect(youtube.details).toBeVisible();
      await page.mouse.down();
      await expect(youtube.details).toBeHidden();
      await page.mouse.up();

      // Safari does not focus a pressed button, so the press itself has to close them.
      await youtube.icon.hover();
      const [x, y] = await centre(youtube.icon);
      await page.mouse.move(x - 40, y);
      await expect(youtube.details).toBeVisible();
      await page.mouse.down();
      await expect(youtube.details).toBeHidden();
      await page.mouse.up();
      await page.mouse.move(5, 5);
    });

    await test.step("they open on the side where they fit", async () => {
      await page.setViewportSize({ width: 1400, height: 600 });
      for (const side of ["start", "end"]) {
        await youtube.icon.evaluate(
          (element, block) => element.scrollIntoView({ block, behavior: "instant" }),
          side,
        );
        await youtube.icon.hover();
        await expect(youtube.details).toBeInViewport({ ratio: 1 });
        await page.mouse.move(5, 5);
        await expect(youtube.details).toBeHidden();
      }
    });

    expect(context.pages()).toHaveLength(1);
    expect(new URL(page.url()).pathname).toBe(path);
  },
);

test("a tap shows the details and a tap elsewhere hides them", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    const [spotify, youtube] = await open(page);
    for (const { icon, details } of [spotify, youtube]) {
      const { width, height } = await icon.boundingBox();
      expect(Math.min(width, height)).toBeGreaterThanOrEqual(24);
      await icon.tap();
      await expect(details).toBeVisible();
      await details.tap();
      await expect(details).toBeVisible();
      await page.getByRole("heading", { name: "Playlist", exact: true }).tap();
      await expect(details).toBeHidden();
    }
    await spotify.icon.tap();
    await expect(spotify.details).toBeVisible();
    expect(context.pages()).toHaveLength(1);
  } finally {
    await context.close();
  }
});

for (const [language, theme] of [
  ["en", "light"],
  ["de", "dark"],
  ["ru", "light"],
])
  test(`long details fit at every width and text size (${language}, ${theme})`, async ({
    page,
    baseURL,
  }) => {
    test.slow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);
    await chooseLanguage(page, language);
    const cards = await open(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const size of ["100%", "200%"])
      for (const width of [320, 360, 390, 768, 1400]) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), size);
        for (const { icon, details } of cards) {
          await icon.focus();
          await expect(details).toBeVisible();
          // The place of each line, read where the page shows it, and whether something covers or cuts it.
          const problems = await details.evaluate((tooltip) => {
            const page = document.documentElement;
            const box = tooltip.getBoundingClientRect();
            const found = [];
            if (box.left < 0 || box.right > page.clientWidth) found.push("outside the window");
            if (box.top + scrollY < 0 || box.bottom + scrollY > page.scrollHeight)
              found.push("outside the page");
            for (const line of tooltip.querySelectorAll("p, li")) {
              line.scrollIntoView({ block: "center" });
              if (line.scrollWidth > line.clientWidth) found.push(`cut: ${line.textContent}`);
              const range = document.createRange();
              range.selectNodeContents(line);
              for (const { left, right, top, bottom } of range.getClientRects())
                for (const x of [left + 1, right - 1])
                  if (!tooltip.contains(document.elementFromPoint(x, (top + bottom) / 2)))
                    found.push(`covered: ${line.textContent}`);
            }
            return found;
          });
          expect(problems, `${width}px, ${size}`).toEqual([]);
          if (width === 320 || width === 1400) {
            const { violations } = await new AxeBuilder({ page })
              .include("section:has(> .playlistDetails)")
              .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
              .analyze();
            expect(violations.map(({ id }) => id)).toEqual([]);
          }
        }
      }
  });
