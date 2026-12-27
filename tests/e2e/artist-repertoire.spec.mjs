import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "repertoire-fixture";
const trackId = "a".repeat(22);
const videoId = "abc-DEF_123";
const longTitle = "UnbrokenSyntheticSongTitleThatNeedsRoomToWrapOnAPhone";
const songs = (longTitleId, anthemId) => [
  { title: longTitle, trackId: longTitleId, reason: "recent_setlist" },
  { title: "Anthem", trackId: anthemId, reason: "top_track" },
];
const checkedAt = new Date("2026-12-01T09:00:00Z");

test.beforeAll(async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, year: 2027 },
  });
  await db.artist.create({
    data: {
      slug,
      name: "Repertoire Fixture",
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      appearances: { create: { editionId: edition.id, billing: "LINEUP", position: 80 } },
      repertoires: {
        create: [
          { provider: "spotify", checkedAt, songs: songs("b".repeat(22), trackId) },
          { provider: "youtube_music", checkedAt, songs: songs(null, videoId) },
        ],
      },
    },
  });
});

test.afterAll(async () => {
  await db.lineupEntry.deleteMany({ where: { artist: { slug } } });
  await db.artist.deleteMany({ where: { slug } });
  await db.$disconnect();
});

const copy = {
  en: {
    region: "Listen to this artist",
    open: "Open player",
    close: "Close player",
    missing: "No verified match",
    none: "No verified songs yet.",
  },
  de: {
    region: "Musik zum Reinhören",
    open: "Player öffnen",
    close: "Player schließen",
    missing: "Kein geprüfter Treffer",
    none: "Noch keine geprüften Titel.",
  },
  ru: {
    region: "Послушать артиста",
    open: "Открыть плеер",
    close: "Закрыть плеер",
    missing: "Нет подтверждённого совпадения",
    none: "Проверенных песен пока нет.",
  },
};

for (const [language, t] of Object.entries(copy)) {
  test(`@smoke ${language} players open by keyboard and contact nobody before`, async ({
    page,
  }) => {
    const contacted = [];
    await page.route(
      ({ hostname }) => hostname !== "localhost",
      (route) => {
        contacted.push(route.request().url());
        return route.fulfill({ contentType: "text/html", body: "<title>Player</title>" });
      },
    );
    await page.setViewportSize({ width: 320, height: 850 });
    await chooseLanguage(page, language);
    await page.goto(`/artists/${slug}/`);
    const section = page.getByRole("region", { name: t.region });
    await expect(section.getByRole("listitem")).toHaveCount(4);
    await expect(section.getByRole("listitem").nth(2)).toHaveText(longTitle + t.missing);
    const audit = await new AxeBuilder({ page }).include(".artistRepertoire").analyze();
    expect(audit.violations).toEqual([]);

    const player = section.locator("iframe");
    const spotifySong = section.getByRole("link", { name: "Anthem" }).first();
    await expect(spotifySong).toHaveAttribute("href", `https://open.spotify.com/track/${trackId}`);
    const open = (provider) =>
      section.getByRole("button", { name: `${t.open}: Anthem (${provider})` });
    await expect
      .poll(() =>
        open("Spotify").evaluate((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactProps")),
        ),
      )
      .toBe(true);
    await spotifySong.focus();
    await page.keyboard.press("Tab");
    await expect(open("Spotify")).toBeFocused();
    await expect(player).toHaveCount(0);
    expect(contacted).toEqual([]);

    await page.keyboard.press("Enter");
    await expect(page.getByTitle("Spotify: Anthem")).toBeVisible();
    const close = section.getByRole("button", { name: `${t.close}: Anthem` });
    await expect(close).toBeFocused();
    await expect.poll(() => contacted).toEqual([`https://open.spotify.com/embed/track/${trackId}`]);

    await open("YouTube Music").press("Enter");
    await expect(page.getByTitle("YouTube Music: Anthem")).toBeVisible();
    await expect(player).toHaveCount(1);
    await expect
      .poll(() => contacted.slice(1))
      .toEqual([`https://www.youtube-nocookie.com/embed/${videoId}`]);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 850 });
      const { scrollWidth, clientWidth } = await page.evaluate(() => {
        const { scrollWidth, clientWidth } = document.documentElement;
        return { scrollWidth, clientWidth };
      });
      expect(scrollWidth, `${width}px`).toBeLessThanOrEqual(clientWidth);
    }
    await close.press("Enter");
    await expect(player).toHaveCount(0);

    await page.goto("/artists/sample-artist/");
    await expect(section.getByText(t.none)).toBeVisible();
    await expect(section.getByRole("list")).toHaveCount(0);
  });
}
