import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
import { hydrated } from "../support/hydrated.mjs";

const key = "festival-radar-planner-v1";
// The development server compiles a route at its first request.
const firstVisit = { timeout: 30_000 };
const paths = [
  "/planner/",
  "/planner/calendar/",
  "/planner/budget/",
  "/planner/playlist/",
  "/planner/artists/",
];
const copy = {
  en: {
    navigation: "Planner",
    links: ["My plan", "Calendar and map", "Budgets", "Playlist", "My artists"],
    empty: "Save festivals to see their dates, overlaps and costs here.",
    find: "Find festivals",
    remove: "Remove: Synthetic Fest",
  },
  de: {
    navigation: "Planer",
    links: ["Mein Plan", "Kalender und Karte", "Budgets", "Playlist", "Meine Künstler"],
    empty: "Speichere Festivals, um hier Termine, Überschneidungen und Kosten zu sehen.",
    find: "Festivals finden",
    remove: "Entfernen: Synthetic Fest",
  },
  ru: {
    navigation: "Планировщик",
    links: ["Мой план", "Календарь и карта", "Бюджеты", "Плейлист", "Мои артисты"],
    empty: "Сохраняйте фестивали, чтобы видеть здесь даты, пересечения и расходы.",
    find: "Найти фестивали",
    remove: "Удалить: Synthetic Fest",
  },
};

const savePlan = (page, plan) =>
  page.addInitScript(
    ([name, value]) => localStorage.getItem(name) ?? localStorage.setItem(name, value),
    [key, JSON.stringify(plan)],
  );

for (const [language, t] of Object.entries(copy)) {
  test(
    `the plan starts with the visitor's own festivals (${language})`,
    { tag: language === "en" ? "@smoke" : [] },
    async ({ page }) => {
      const estimate = { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 25000 };
      await savePlan(page, {
        favoriteFestivals: ["synthetic-fest"],
        attendance: { "synthetic-fest": "going" },
        tripBudgets: { "synthetic-fest:2027": estimate },
      });
      await chooseLanguage(page, language);
      await page.goto("/planner/");
      const row = page.locator(".planList article");
      const remove = row.getByRole("button", { name: t.remove, exact: true });
      for (const [width, height] of [
        [1400, 851],
        [390, 844],
      ]) {
        await page.setViewportSize({ width, height });
        const { y, height: rowHeight } = await remove.boundingBox();
        expect(y + rowHeight, `${width}px`).toBeLessThan(height);
      }
      // DM Sans has no Cyrillic letters. Without another name the browser takes its serif font.
      await expect(page.locator(".planList h2 small")).toHaveCSS("font-family", /sans-serif$/);
      await expect(page.locator(".calendarGrid, .festivalLocationMap")).toHaveCount(0);
      await expect(page.locator('a[href="#account-sync"]')).toBeVisible();
      await expect(page.locator("#account-sync")).toBeVisible();

      // The budget of the row opens with its edition.
      const budget = row.getByRole("link", { name: /250/ });
      await hydrated(budget);
      await budget.click();
      await expect(page.locator(".tripBudgetEdition select")).toHaveValue(
        "synthetic-fest:2027",
        firstVisit,
      );
      await expect(page.locator(".tripBudgetTotal output")).toContainText("250");
      await page.goBack();

      await remove.click();
      await expect(row).toHaveCount(0);
      await expect(page.locator(".planList")).toBeFocused();
      await expect(page.getByText(t.empty, { exact: true })).toBeVisible();
      const saved = await page.evaluate((name) => JSON.parse(localStorage.getItem(name)), key);
      expect(saved.favoriteFestivals).toEqual([]);
      expect(saved.attendance).toEqual({});
      expect(saved.tripBudgets).toEqual({ "synthetic-fest:2027": estimate });
    },
  );

  test(`an empty plan leads to the festivals, and each view has its address (${language})`, async ({
    page,
  }) => {
    test.slow();
    await page.setViewportSize({ width: 360, height: 844 });
    await chooseLanguage(page, language);
    await page.goto("/planner/");
    await expect(page.getByText(t.empty, { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: t.find, exact: true })).toHaveAttribute(
      "href",
      "/",
    );
    await expect(page.locator(".calendarGrid, .festivalLocationMap")).toHaveCount(0);
    const mapFiles = [];
    page.on("request", (request) => {
      if (/maplibre/i.test(request.url())) mapFiles.push(request.url());
    });
    const links = page.getByRole("navigation", { name: t.navigation }).getByRole("link");
    await expect(links).toHaveText(t.links);
    for (const [index, path] of paths.entries()) {
      await expect(links.nth(index)).toHaveAttribute("href", path);
      const response = await page.goto(path);
      expect(response.status()).toBe(200);
      await expect(links.nth(index)).toHaveAttribute("aria-current", "page");
      await expect(page.locator(".plannerHeading [aria-current]")).toHaveCount(1);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        `https://loudweekend.eu${path}`,
      );
      if (path === "/planner/calendar/") {
        const show = page.locator(".festivalLocationMap > button");
        await hydrated(show);
        expect(mapFiles).toEqual([]);
        await show.click();
        await expect.poll(() => mapFiles.length).toBeGreaterThan(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    }
  });
}

test("the links below the plan do not stand in its place while the page loads", async ({
  page,
}) => {
  await savePlan(page, { favoriteFestivals: ["synthetic-fest"] });
  let load;
  const wait = new Promise((resolve) => (load = resolve));
  await page.route("**/_next/static/**/*.js*", async (route) => {
    await wait;
    await route.continue();
  });
  await page.goto("/planner/", { waitUntil: "commit" });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const trips = page.locator('.planMore a[href^="/group-trips"]');
  await expect(trips).toBeAttached();
  await expect(trips).toBeHidden();
  load();
  await expect(page.locator(".planList article")).toBeVisible(firstVisit);
  await expect(trips).toBeVisible();
});

test("the plan reports a Spotify connection that failed, once", async ({ page }) => {
  await page.route("**/api/auth/me*", (route) =>
    route.fulfill({ json: { user: { id: "fixture", email: "fixture@example.test" } } }),
  );
  await page.route("**/api/sync/**", (route) => route.fulfill({ json: { document: null } }));
  await page.goto("/planner/?spotify=failed");
  const panel = page.locator("#account-sync");
  await expect(panel.getByRole("alert")).toHaveText(/^Spotify could not be connected/);
  await expect(page).toHaveURL(/\/planner\/$/);
  await expect(panel.getByRole("link", { name: "Connect or reconnect Spotify" })).toHaveAttribute(
    "href",
    "/api/spotify/connect/?planner=1",
  );
  await page.reload();
  await expect(panel.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

for (const theme of ["light", "dark"])
  test(`the planner pages meet the accessibility rules (${theme})`, async ({ page, baseURL }) => {
    test.slow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);
    await page.route("**/api/auth/me*", (route) =>
      route.fulfill({ json: { user: { id: "fixture", email: "fixture@example.test" } } }),
    );
    await page.route("**/api/sync/**", (route) => route.fulfill({ json: { document: null } }));
    await savePlan(page, {
      attendance: {
        "synthetic-fest": "going",
        "synthetic-alpine": "maybe",
        "synthetic-west": "not-going",
      },
      favoriteArtists: ["artist:sample-artist"],
      playlistFestivals: ["synthetic-fest"],
      tripBudgets: { "synthetic-fest:2027": { currency: "EUR", people: 1, nights: 1, days: 1 } },
    });
    for (const path of [
      "/planner/",
      ...paths.slice(1),
      "/planner/budget/?edition=synthetic-fest:2027",
    ]) {
      await page.goto(path);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      if (path === "/planner/")
        await expect(page.locator(".accountSync")).toHaveAttribute("aria-busy", "false");
      for (const summary of await page.locator("main summary").all()) await summary.click();
      const audit = await new AxeBuilder({ page })
        .include("main")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect
        .soft(
          audit.violations.map(({ id, nodes }) => [id, nodes.map(({ target }) => target)]),
          path,
        )
        .toEqual([]);
    }
  });
