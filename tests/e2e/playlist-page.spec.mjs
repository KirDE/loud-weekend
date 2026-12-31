import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

const copy = {
  en: {
    heading: "My festival playlist",
    search: "Find a festival",
    selected: "Selected",
    saved: "Saved",
    all: "All",
    noMatch: "No festival matches.",
    artists: "2 artists",
    fallback: "Fallback: export deduplicated artist list",
  },
  de: {
    heading: "Meine Festival-Playlist",
    search: "Festival finden",
    selected: "Ausgewählt",
    saved: "Gespeichert",
    all: "Alle",
    noMatch: "Kein Festival passt dazu.",
    artists: "2 Künstler",
    fallback: "Alternative: eindeutige Künstlerliste exportieren",
  },
  ru: {
    heading: "Мой фестивальный плейлист",
    search: "Найти фестиваль",
    selected: "Выбрано",
    saved: "Сохранённые",
    all: "Все",
    noMatch: "Подходящих фестивалей нет.",
    artists: "2 артиста",
    fallback: "Запасной вариант: экспорт уникального списка артистов",
  },
};

for (const [language, t] of Object.entries(copy))
  for (const width of [320, 1280])
    test(
      `festivals are found by keyboard and a hidden one stays selected (${language}, ${width}px)`,
      { tag: language === "en" && width === 320 ? "@smoke" : [] },
      async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.addInitScript(() => {
          const key = "festival-radar-planner-v1";
          if (!localStorage.getItem(key))
            localStorage.setItem(key, JSON.stringify({ favoriteFestivals: ["synthetic-west"] }));
        });
        await page.route("**/api/spotify/status/", (route) =>
          route.fulfill({ status: 401, json: {} }),
        );
        await chooseLanguage(page, language);
        await page.goto("/planner/playlist/");
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
        await expect(page.locator(".plannerHeading [aria-current=page]")).toHaveCount(1);
        const festivals = page.locator(".playlistFestivalGrid").first().getByRole("checkbox");
        const choice = (name) => page.getByRole("button", { name, exact: true });
        await expect(choice(t.saved)).toHaveAttribute("aria-pressed", "true");
        await expect(festivals).toHaveCount(1);
        await expect(choice(`${t.selected} (0)`)).toBeVisible();

        const search = page.getByRole("searchbox", { name: t.search });
        await search.focus();
        // Searches every festival, and forgives one wrong letter.
        await page.keyboard.type("synthetic fesst");
        await expect(choice(t.all)).toHaveAttribute("aria-pressed", "true");
        await expect(festivals).toHaveCount(1);
        const found = page.getByRole("checkbox", { name: "Synthetic Fest", exact: true });
        for (let step = 0; step < 4; step++) await page.keyboard.press("Tab");
        await expect(found).toBeFocused();
        await page.keyboard.press("Space");
        await expect(found).toBeChecked();

        await search.fill("no such festival");
        await expect(festivals).toHaveCount(0);
        await expect(page.getByText(t.noMatch, { exact: true })).toBeVisible();
        await expect(choice(`${t.selected} (1)`)).toBeVisible();
        await expect(page.locator(".playlistSummary h2")).toHaveText(t.artists);
        await page.getByText(t.fallback, { exact: true }).click();
        await expect(
          page.locator('a[download="loud-weekend-playlist-artists.txt"]'),
        ).toHaveAttribute("href", /,Sample%20Artist%0ASecond%20Artist$/);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        await page.reload();
        await choice(`${t.selected} (1)`).click();
        await expect(festivals).toHaveCount(1);
        await expect(found).toBeChecked();
        // It stays in the list, so that a wrong click can be taken back.
        await found.click();
        await expect(found).not.toBeChecked();
        await expect(choice(`${t.selected} (0)`)).toHaveAttribute("aria-pressed", "true");
      },
    );

test("a long list opens in full and the keyboard continues with its next festival", async ({
  page,
}) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const prefix = "playlist-page-fixture-";
  const remove = () => db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
  try {
    await remove();
    for (let index = 10; index < 24; index++) {
      const slug = prefix + index;
      await db.festival.create({
        data: {
          slug,
          name: `Long List ${index}`,
          country: "Testland",
          countryCode: "DE",
          officialUrl: `https://${slug}.example.test/`,
          genres: [],
          editions: {
            create: {
              year: 2027,
              recordState: "CURRENT",
              status: "TBA",
              ticketStatus: "UNKNOWN",
              completeness: "TBA",
              sourceUpdatedAt: new Date("2026-12-01"),
            },
          },
        },
      });
    }
    await page.goto("/planner/playlist/");
    await page.getByRole("searchbox", { name: "Find a festival" }).fill("long list");
    const festivals = page.locator(".playlistFestivalGrid").first().getByRole("checkbox");
    await expect(festivals).toHaveCount(12);
    await page.getByRole("button", { name: "Show all 14 festivals" }).press("Enter");
    await expect(festivals).toHaveCount(14);
    await expect(festivals.nth(12)).toBeFocused();
  } finally {
    await remove();
    await db.$disconnect();
  }
});
