import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";
import { closeFilters, openFilters } from "../support/open-filters.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.use({ serviceWorkers: "block" });
const db = createPrismaClient();
const prefix = "the-filter-fixture-";
const slugs = Array.from({ length: 8 }, (_, index) => `${prefix}${index + 1}`);
const removeArtists = async () => {
  await db.lineupEntry.deleteMany({ where: { artist: { slug: { startsWith: prefix } } } });
  await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
};

test.beforeAll(async () => {
  await removeArtists();
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, year: 2027 },
  });
  for (const [index, slug] of slugs.entries())
    await db.artist.create({
      data: {
        slug,
        name: `The Filter Fixture ${index + 1}`,
        aliases: [],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        appearances: { create: { editionId: edition.id, billing: "LINEUP", position: 60 + index } },
      },
    });
});
test.afterAll(async () => {
  await removeArtists();
  await db.$disconnect();
});

const copy = {
  en: {
    button: "More filters",
    active: (count) => `More filters, ${count} active`,
    artists: "Match artists",
    tickets: "Official tickets only",
    weekend: "Includes a Saturday or Sunday",
    show: ["Show 4 festivals", "Show 1 festival", "Show 0 festivals"],
    clear: "Clear all",
  },
  de: {
    button: "Weitere Filter",
    active: (count) => `Weitere Filter, ${count} aktiv`,
    artists: "Nach Künstlern filtern",
    tickets: "Nur offizielle Tickets",
    weekend: "Mit Samstag oder Sonntag",
    show: ["4 Festivals anzeigen", "1 Festival anzeigen", "0 Festivals anzeigen"],
    clear: "Alles zurücksetzen",
  },
  ru: {
    button: "Другие фильтры",
    active: (count) => `Другие фильтры, активно: ${count}`,
    artists: "Фильтр по исполнителям",
    tickets: "Только официальные билеты",
    weekend: "Захватывает субботу или воскресенье",
    show: ["Показать 4 фестиваля", "Показать 1 фестиваль", "Показать 0 фестивалей"],
    clear: "Очистить всё",
  },
};

for (const [locale, width, height, tag] of [
  ["en", 1363, 936, "@smoke"],
  ["de", 1280, 720, []],
  ["ru", 390, 844, []],
]) {
  test(
    `the filter panel works by keyboard and shows what is active (${locale})`,
    { tag },
    async ({ page }) => {
      const t = copy[locale];
      await page.setViewportSize({ width, height });
      await chooseLanguage(page, locale);
      await page.goto("/");
      const panel = await openFilters(page);
      const dialog = page.getByRole("dialog", { name: t.button, exact: true });
      await expect(dialog).toBeVisible();
      const show = panel.locator("footer .primaryButton");
      await expect(show).toHaveText(t.show[0]);

      // Eight suggestions scroll inside the panel. Its buttons stay on the screen.
      await panel.getByText(t.artists, { exact: true }).press("Enter");
      const artist = panel.locator(".discoveryArtistPicker input");
      const suggestions = panel.locator(".discoveryArtistChoices button");
      await artist.fill("the");
      await expect(suggestions).toHaveCount(8);
      await expect(show).toBeInViewport({ ratio: 1 });
      const box = await panel.boundingBox();
      expect(box.height).toBeLessThanOrEqual(height * 0.9 + 1);
      if (width <= 600) expect([box.x, box.width, box.y + box.height]).toEqual([0, width, height]);

      // Tab reaches every control of the panel and none of the page behind it.
      const visited = new Set();
      for (let step = 0; step < 60; step++) {
        await page.keyboard.press("Tab");
        const place = await page.evaluate(() => {
          const element = document.activeElement;
          if (element === document.body) return "browser";
          const { top, bottom } = element.getBoundingClientRect();
          return element.closest(".filterPanel") && top >= 0 && bottom <= innerHeight
            ? element.className || element.localName
            : "outside";
        });
        expect(place, `step ${step}`).not.toBe("outside");
        visited.add(place);
      }
      expect([...visited]).toEqual(expect.arrayContaining(["input", "select", "primaryButton"]));

      await suggestions.first().press("Enter");
      await expect(show).toHaveText(t.show[1]);
      // The page behind the dialog is silent for a screen reader, so the panel names the result.
      await expect(panel.locator(':scope > [role="status"]')).toHaveText(/^1 /);
      await panel.getByLabel(t.tickets, { exact: true }).check();
      await panel.getByLabel(t.weekend, { exact: true }).check();
      await expect(show).toHaveText(t.show[2]);
      const audit = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(audit.violations).toEqual([]);

      await closeFilters(page);
      const button = page.getByRole("button", { name: t.active(3), exact: true });
      await expect(button).toBeFocused();
      await expect(button).toHaveText(`${t.button} (3)`);
      await openFilters(page);
      await panel.getByRole("button", { name: t.clear, exact: true }).press("Enter");
      await expect(show).toHaveText(t.show[0]);
      await expect(panel.getByLabel(t.weekend, { exact: true })).not.toBeChecked();
      await show.press("Enter");
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("button", { name: t.button, exact: true })).toBeFocused();
    },
  );
}
