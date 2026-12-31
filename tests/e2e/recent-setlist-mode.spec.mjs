import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
const copy = {
  en: [
    "Songs per artist",
    "Create private Spotify playlist",
    "Only verified songs played in the last year",
    "No verified recent-setlist matches",
    "The setlist provider request limit",
    "Created with 2 tracks; artists that could not be matched: 1",
    "Fallback: export deduplicated artist list",
    "Download artist list",
  ],
  de: [
    "Songs pro Künstler",
    "Private Spotify-Playlist erstellen",
    "Nur bestätigte Songs aus dem letzten Jahr",
    "Keine bestätigten aktuellen Setlisten-Treffer",
    "Setlisten-Anfragelimit erreicht",
    "Mit 2 Titeln erstellt; nicht zugeordnete Künstler: 1",
    "Alternative: eindeutige Künstlerliste exportieren",
    "Künstlerliste herunterladen",
  ],
  ru: [
    "Треков на артиста",
    "Создать приватный плейлист Spotify",
    "Только подтверждённые песни за последний год",
    "Нет подтверждённых совпадений по недавним сетлистам",
    "Лимит запросов сервиса сетлистов",
    "Создано треков: 2; не удалось сопоставить артистов: 1",
    "Запасной вариант: экспорт уникального списка артистов",
    "Скачать список артистов",
  ],
};
for (const [
  language,
  [label, create, help, missing, quota, created, fallback, download],
] of Object.entries(copy))
  for (const width of [320, 1280])
    test(`${language} recent evidence status and fallback at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() =>
        localStorage.setItem(
          "festival-radar-planner-v1",
          JSON.stringify({ playlistFestivals: ["synthetic-fest", "synthetic-west"] }),
        ),
      );
      let attempt = 0;
      const payloads = [];
      await page.route("**/api/spotify/status/", (route) =>
        route.fulfill({ json: { connected: true } }),
      );
      await page.route("**/api/spotify/selection-playlist", (route) => {
        payloads.push(route.request().postDataJSON());
        attempt++;
        return route.fulfill(
          attempt === 1
            ? {
                status: 409,
                json: { code: "recent_unavailable", error: "Synthetic missing evidence" },
              }
            : attempt === 2
              ? { status: 429, json: { code: "setlist_rate_limited", error: "Synthetic quota" } }
              : {
                  status: 200,
                  json: {
                    trackCount: 2,
                    unresolved: ["Unresolved synthetic"],
                    playlistUrl: "https://open.spotify.com/playlist/synthetic",
                  },
                },
        );
      });
      await chooseLanguage(page, language);
      await page.goto("/planner/playlist/");
      const depth = page.getByRole("combobox", { name: label });
      await expect(depth.locator("option")).toHaveCount(4);
      await depth.focus();
      await depth.press("Home");
      await depth.press("ArrowDown");
      await depth.press("ArrowDown");
      await expect(depth).toHaveValue("recent");
      await expect(depth).toBeFocused();
      const status = page.locator(".playlistStatus");
      await expect(status).toContainText(help);
      const button = page.getByRole("button", { name: create });
      await button.focus();
      await button.press("Enter");
      await expect(status).toContainText(missing);
      await page.getByText(fallback, { exact: true }).click();
      const exported = page.getByRole("link", { name: download });
      await expect(exported).toHaveAttribute("href", /^data:text\/plain/);
      await button.click();
      await expect(status).toContainText(quota);
      await button.click();
      await expect(status).toContainText(created);
      await expect(status.locator("a")).toHaveAttribute(
        "href",
        "https://open.spotify.com/playlist/synthetic",
      );
      expect(payloads).toHaveLength(3);
      expect(payloads.every((p) => p.depth === "recent")).toBe(true);
      expect(payloads.every((p) => !Object.hasOwn(p, "recentEvidence"))).toBe(true);
      expect(
        await page.evaluate(
          () => JSON.parse(localStorage.getItem("festival-radar-planner-v1")).playlistFestivals,
        ),
      ).toEqual(["synthetic-fest", "synthetic-west"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    });
