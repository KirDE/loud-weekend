import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const third = "Third Playlist Artist";
const thirdSlug = "third-playlist-artist";
test.beforeAll(async () => {
  const artist = await db.artist.upsert({
    where: { slug: thirdSlug },
    update: {},
    create: {
      slug: thirdSlug,
      name: third,
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-west" }, year: 2027 },
  });
  await db.lineupEntry.upsert({
    where: { editionId_artistId: { editionId: edition.id, artistId: artist.id } },
    update: {},
    create: { editionId: edition.id, artistId: artist.id, billing: "LINEUP", position: 50 },
  });
});
test.afterAll(async () => {
  await db.lineupEntry.deleteMany({ where: { artist: { slug: thirdSlug } } });
  await db.artist.deleteMany({ where: { slug: thirdSlug } });
  await db.$disconnect();
});

const copy = {
  en: [
    "Choose artists",
    "Sample Artist",
    "Second Artist",
    "Include only favorites",
    "Fallback: export deduplicated artist list",
    "Download artist list",
    "Create private Spotify playlist",
  ],
  de: [
    "Künstler auswählen",
    "Sample Artist",
    "Second Artist",
    "Nur Lieblingskünstler auswählen",
    "Alternative: eindeutige Künstlerliste exportieren",
    "Künstlerliste herunterladen",
    "Private Spotify-Playlist erstellen",
  ],
  ru: [
    "Выбрать артистов",
    "Sample Artist",
    "Second Artist",
    "Оставить только любимых",
    "Запасной вариант: экспорт уникального списка артистов",
    "Скачать список артистов",
    "Создать приватный плейлист Spotify",
  ],
};

const depthCopy = {
  en: ["Songs per artist", "Spotify's request limit was reached"],
  de: ["Songs pro Künstler", "Spotify-Anfragelimit erreicht"],
  ru: ["Треков на артиста", "Лимит запросов Spotify исчерпан"],
};

for (const [
  language,
  [choose, first, second, favorites, fallback, download, create],
] of Object.entries(copy)) {
  test(`selection is shared by download and request and survives reload (${language})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.addInitScript(() => {
      const key = "festival-radar-planner-v1";
      if (!localStorage.getItem(key))
        localStorage.setItem(
          key,
          JSON.stringify({
            favoriteArtists: ["artist:sample-artist", "artist:third-playlist-artist"],
            playlistFestivals: ["synthetic-fest", "synthetic-west"],
          }),
        );
    });
    await page.route("**/api/spotify/status/", (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route("**/api/spotify/selection-playlist", (route) =>
      route.fulfill({ status: 429, json: { error: "Synthetic quota" } }),
    );
    await chooseLanguage(page, language);
    await page.goto("/planner/playlist/");
    await page.getByText(choose, { exact: true }).click();
    const picker = page.locator(".playlistArtistPicker");
    await expect(picker.getByRole("checkbox")).toHaveCount(3);
    await expect(picker.getByRole("checkbox", { name: first })).toBeChecked();
    await picker.getByRole("button", { name: favorites }).click();
    await expect(picker.getByRole("checkbox", { name: second })).not.toBeChecked();
    const secondArtist = picker.getByRole("checkbox", { name: second });
    const firstArtist = picker.getByRole("checkbox", { name: first });
    await secondArtist.click();
    await expect(secondArtist).toBeChecked();
    await firstArtist.click();
    await expect(firstArtist).not.toBeChecked();
    await page.reload();
    await page.getByText(choose, { exact: true }).click();
    await expect(picker.getByRole("checkbox", { name: first })).not.toBeChecked();
    await expect(picker.getByRole("checkbox", { name: second })).toBeChecked();
    await expect(picker.getByRole("checkbox", { name: third })).toBeChecked();
    await page.getByText(fallback, { exact: true }).click();
    await expect(page.getByRole("link", { name: download })).toHaveAttribute(
      "href",
      "data:text/plain;charset=utf-8,Second%20Artist%0AThird%20Playlist%20Artist",
    );
    const [depthLabel, quotaLabel] = depthCopy[language];
    const depth = page.getByRole("combobox", { name: depthLabel });
    await expect(depth).toHaveValue("quick");
    await depth.selectOption("preview");
    const request = page.waitForRequest("**/api/spotify/selection-playlist");
    await page.getByRole("button", { name: create }).click();
    const body = (await request).postDataJSON();
    expect(body.artistSlugs).toEqual(["second-artist", thirdSlug]);
    expect(body.editions).toEqual([
      { festivalSlug: "synthetic-fest", editionYear: 2027 },
      { festivalSlug: "synthetic-west", editionYear: 2027 },
    ]);
    const json = page.locator('a[download="loud-weekend-playlist-artists.json"]');
    const uri = await json.getAttribute("href");
    const fallbackData = JSON.parse(decodeURIComponent(uri.split(",")[1]));
    expect(fallbackData).toEqual({
      version: 1,
      editions: body.editions,
      artists: [
        { slug: "second-artist", name: second, label: second },
        { slug: thirdSlug, name: third, label: third },
      ],
    });
    expect(body.depth).toBe("preview");
    await expect(page.getByText(quotaLabel, { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
  });
}

test("undo restores pre-reset exclusions without discarding new choices", async ({
  context,
  page,
}) => {
  await page.addInitScript(() => {
    const key = "festival-radar-planner-v1";
    if (!localStorage.getItem(key))
      localStorage.setItem(
        key,
        JSON.stringify({
          playlistFestivals: ["synthetic-fest", "synthetic-west"],
          playlistExcludedArtists: ["sample-artist"],
        }),
      );
  });
  await page.goto("/planner/");
  await page.getByRole("button", { name: "Clear local data" }).click();
  await page.getByRole("button", { name: "Reset local plan" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  // The undo button is gone once this tab opens another page.
  const builder = await context.newPage();
  await builder.goto("/planner/playlist/");
  const festival = builder.getByRole("checkbox", { name: "Synthetic Fest", exact: true });
  await festival.click();
  await expect(festival).toBeChecked();
  await builder.getByText("Choose artists", { exact: true }).click();
  const picker = builder.locator(".playlistArtistPicker");
  const secondArtist = picker.getByRole("checkbox", { name: "Second Artist", exact: true });
  await secondArtist.click();
  await expect(secondArtist).not.toBeChecked();
  await page.getByRole("button", { name: "Undo local reset" }).click();
  await expect(picker.getByRole("checkbox", { name: "Sample Artist" })).not.toBeChecked();
  await expect(picker.getByRole("checkbox", { name: "Second Artist" })).not.toBeChecked();
  await expect(picker.getByRole("checkbox", { name: third })).toBeChecked();
  await builder.getByText("Fallback: export deduplicated artist list", { exact: true }).click();
  await expect(builder.getByRole("link", { name: "Download artist list" })).toHaveAttribute(
    "href",
    "data:text/plain;charset=utf-8,Third%20Playlist%20Artist",
  );
});

for (const [language, [choose, first, , , , , create]] of Object.entries(copy)) {
  test(`Spotify result follows the submitted selection (${language})`, async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        "festival-radar-planner-v1",
        JSON.stringify({ playlistFestivals: ["synthetic-fest"] }),
      );
    });
    let release;
    const deferred = new Promise((resolve) => {
      release = resolve;
    });
    const messages = {
      en: [
        "Playlist creation failed.",
        "Check your Spotify library",
        "refused the request, so no playlist was created",
        "for any selected artist, so no playlist was created",
      ],
      de: [
        "Playlist konnte nicht erstellt werden.",
        "Spotify-Bibliothek",
        "es wurde keine Playlist erstellt",
        "daher wurde keine Playlist erstellt",
      ],
      ru: [
        "Не удалось создать плейлист.",
        "Проверьте медиатеку Spotify",
        "отклонил запрос, плейлист не создан",
        "не нашлось подходящего трека в Spotify, плейлист не создан",
      ],
    };
    const [failure, unconfirmed, refused, noTracks] = messages[language];
    const requests = [];
    const url = "https://example.invalid/selection-result";
    await page.route("**/api/spotify/status/", (route) =>
      route.fulfill({ json: { connected: true } }),
    );
    await page.route("**/api/spotify/selection-playlist", async (route) => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await deferred;
      if (requests.length === 2) {
        await route.fulfill({ status: 502, json: { error: "Fixture failure" } });
      } else if (requests.length === 4) {
        await route.fulfill({ status: 502, json: { code: "write_unconfirmed" } });
      } else if (requests.length === 5) {
        await route.fulfill({ status: 502, json: { code: "creation_refused" } });
      } else if (requests.length === 6) {
        await route.fulfill({ status: 409, json: { code: "no_suitable_tracks" } });
      } else {
        const unresolved = requests.length === 3 ? ["second-artist"] : [];
        await route.fulfill({ json: { playlistUrl: url, trackCount: 1, unresolved } });
      }
    });
    await chooseLanguage(page, language);
    await page.goto("/planner/playlist/");
    await page.getByText(choose, { exact: true }).click();
    const artist = page.locator(".playlistArtistPicker").getByRole("checkbox", { name: first });
    const festival = page.getByRole("checkbox", { name: "Synthetic West", exact: true });
    const depth = page.getByRole("combobox", { name: depthCopy[language][0] });
    await depth.selectOption("preview");
    const submit = () => page.getByRole("button", { name: create, exact: true }).click();
    await submit();
    try {
      await expect.poll(() => requests.length).toBe(1);
      await expect(festival).toBeDisabled({ timeout: 1500 });
      await expect(artist).toBeDisabled();
      await expect(depth).toBeDisabled();
    } finally {
      release();
    }
    expect(requests[0]).toMatchObject({
      depth: "preview",
      artistSlugs: expect.arrayContaining(["sample-artist"]),
      editions: [{ festivalSlug: "synthetic-fest", editionYear: 2027 }],
    });
    const link = page.locator(`a[href="${url}"]`);
    await expect(link).toBeVisible();
    await artist.click();
    await expect(artist).not.toBeChecked();
    await expect(link).toHaveCount(0);
    await submit();
    await expect(page.locator(".playlistStatus")).toContainText(failure);
    expect(requests[1].artistSlugs).not.toContain("sample-artist");
    await submit();
    await expect(link).toBeVisible();
    expect(requests[2]).toEqual(requests[1]);
    await expect(page.locator(".playlistStatus")).toContainText("Second Artist");
    await festival.click();
    await expect(festival).toBeChecked();
    await expect(link).toHaveCount(0);
    await submit();
    await expect(page.locator(".playlistStatus")).toContainText(unconfirmed);
    await depth.selectOption("quick");
    await expect(page.locator(".playlistStatus")).toContainText(unconfirmed);
    expect(requests).toHaveLength(4);
    await submit();
    await expect(page.locator(".playlistStatus")).toContainText(refused);
    await submit();
    await expect(page.locator(".playlistStatus")).toContainText(noTracks);
  });
}
