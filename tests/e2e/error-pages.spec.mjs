import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

const copy = {
  en: {
    missing: "Page not found",
    failed: "This page could not be loaded",
    search: "Search festivals, artists or cities",
    festivals: "All festivals",
    retry: "Try again",
    reference: "Error reference",
  },
  de: {
    missing: "Seite nicht gefunden",
    failed: "Die Seite konnte nicht geladen werden",
    search: "Festivals, Künstler oder Städte durchsuchen",
    festivals: "Alle Festivals",
    retry: "Erneut versuchen",
    reference: "Fehlerkennung",
  },
  ru: {
    missing: "Страница не найдена",
    failed: "Не удалось загрузить страницу",
    search: "Поиск по фестивалям, артистам и городам",
    festivals: "Все фестивали",
    retry: "Повторить",
    reference: "Код ошибки",
  },
};

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test.afterAll(() => db.$disconnect());

/**
 * Every catalogue read fails while the check runs: it waits for a lock and is cancelled.
 * PostgreSQL drops the lock together with this connection, so an aborted run leaves nothing behind.
 */
async function withoutCatalogue(check) {
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE "FestivalEdition"`;
      let checking = true;
      const cancelReads = async () => {
        while (checking) {
          await tx.$queryRaw`SELECT pg_cancel_backend(pid) FROM pg_locks
            WHERE NOT granted AND relation = '"FestivalEdition"'::regclass`;
          await delay(50);
        }
      };
      await Promise.all([check().finally(() => (checking = false)), cancelReads()]);
    },
    { timeout: 60_000 },
  );
}

async function expectSiteAround(page, lang) {
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
  await expect(page.locator(".siteHeader a.brand")).toBeVisible();
  await expect(page.locator(".siteFooter")).toBeVisible();
  const main = page.getByRole("main");
  await expect(main.getByRole("searchbox", { name: copy[lang].search })).toBeVisible();
  await expect(main.getByRole("link", { name: copy[lang].festivals })).toHaveAttribute("href", "/");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(320);
}

for (const [lang, labels] of Object.entries(copy)) {
  test(`${lang}: not-found and error pages keep the site around them without the database`, async ({
    context,
    page,
  }) => {
    await context.addCookies([{ name: "lw_theme", value: "dark", url: "http://localhost:3245" }]);
    await page.setViewportSize({ width: 320, height: 850 });
    await withoutCatalogue(async () => {
      // The first address has no route. The second one has a route, which calls notFound() itself.
      for (const path of ["no-such-page", "guides/unrecognized"]) {
        await chooseLanguage(page, lang);
        const missing = await page.goto(`/${path}/`);
        expect(missing.status()).toBe(404);
        const html = await missing.text();
        expect(html).toContain('name="robots" content="noindex');
        expect(html).not.toContain('content="index');
        await expect(page).toHaveTitle(`${labels.missing} · Loud Weekend`);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(labels.missing);
        await expectSiteAround(page, lang);
      }

      const failed = await page.goto("/artists/second-artist/");
      expect(failed.status()).toBe(500);
      expect(await failed.text()).toContain('name="robots" content="noindex');
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(labels.failed);
      await expect(page).toHaveTitle(`${labels.failed} · Loud Weekend`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await expectSiteAround(page, lang);
      const main = page.getByRole("main");
      await expect(main).toContainText(new RegExp(`${labels.reference}: \\w+`));
      await expect(main).not.toContainText(/prisma|FestivalEdition/i);
    });
    await page.getByRole("button", { name: labels.retry }).press("Enter");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Second Artist");
  });
}

test("unknown festival and artist addresses suggest close catalogue pages", async ({ page }) => {
  const main = page.getByRole("main");
  for (const [language, path, name, target] of [
    ["de", "/artists/secnd-&-artist/", "Second Artist", "/artists/second-artist/"],
    ["ru", "/festivals/synthetic-fst/", "Synthetic Fest 2027", "/festivals/synthetic-fest/2027/"],
    [
      "ru",
      "/festivals/synthetic-fest/2031/",
      "Synthetic Fest 2027",
      "/festivals/synthetic-fest/2027/",
    ],
  ]) {
    await chooseLanguage(page, language);
    const response = await page.goto(path);
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain('content="index');
    await expect(page).toHaveTitle(`${copy[language].missing} · Loud Weekend`);
    await main.getByRole("link", { name, exact: true }).press("Enter");
    await expect(page).toHaveURL(target);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/Second Artist|Synthetic/);
  }
  const invalid = await page.request.get("/api/catalog/address-matches/?kind=users&slug=sample");
  expect(invalid.status()).toBe(400);
  await page.goto("/artists/zzzz-nothing-like-it/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.ru.missing);
});

test(
  "the search of a not-found page opens the matching festivals",
  { tag: "@smoke" },
  async ({ page }) => {
    await page.goto("/no-such-page/");
    await page.getByRole("searchbox", { name: copy.en.search }).fill("Synthetic Alpine");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/?filters=1&q=Synthetic+Alpine");
    await expect(page.locator(".festivalCard")).toHaveCount(1);
  },
);

test("a failed site layout keeps the language of the page", async ({ context, page }) => {
  await context.addCookies([{ name: "lw_theme", value: "dark", url: "http://localhost:3245" }]);
  // The layout fails while it renders, so it cannot save a language before the error page does.
  await page.route("**/_next/static/chunks/**", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      "function ServiceWorkerRegistration() {",
      '$& throw new Error("synthetic layout failure");',
    );
    await route.fulfill({ response, body });
  });
  await chooseLanguage(page, "ru");
  await page.goto("/no-such-page/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.ru.failed);
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("a.brand")).toBeVisible();
  await expect(page.getByRole("button", { name: copy.ru.retry })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("synthetic layout failure");
  await page.unrouteAll({ behavior: "wait" });
  await page.getByRole("button", { name: copy.ru.retry }).press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.ru.missing);
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
});
