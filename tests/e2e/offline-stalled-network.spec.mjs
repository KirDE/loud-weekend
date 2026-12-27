import { expect, test } from "@playwright/test";

const TRIP = {
  version: 1,
  slug: "withdrawn-trip",
  year: 2027,
  name: "Withdrawn Trip",
  startDate: "2027-06-11",
  endDate: "2027-06-13",
  location: "Testland",
  updatedAt: "2026-11-12T10:00:00.000Z",
  timetable: [],
};

test("a stalled network still opens the saved trips and catalogue, and a late answer is saved", async ({
  page,
  context,
}) => {
  const status = page.locator("#catalog-status");
  const festival = page.locator("#catalog").getByRole("heading", { name: "Synthetic Fest" });
  const trip = page.locator("#trips article");
  const checkedAt = () =>
    page.evaluate(async () => {
      const saved = await caches.match("/api/offline/catalog");
      return Number(saved?.headers.get("x-festival-radar-cached-at"));
    });

  // The first visit has no service worker, so nothing keeps the catalogue.
  await page.goto("/offline.html");
  await expect(festival).toBeVisible();
  await expect(status).toHaveText(/was not saved on this device/);

  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  await page.evaluate((value) => {
    const record = { trip: value, savedAt: value.updatedAt };
    localStorage.setItem(
      `festival-radar-offline-trip:v1:${value.slug}:${value.year}`,
      JSON.stringify(record),
    );
  }, TRIP);

  for (const [language, message] of [
    ["de", /^Diese Festivalausgabe ist nicht mehr veröffentlicht/],
    ["ru", /^Этот выпуск фестиваля больше не опубликован/],
    ["en", /^This festival edition is no longer published/],
  ]) {
    await page.evaluate((value) => {
      localStorage.setItem("loud-weekend-offline-language", value);
    }, language);
    await page.goto("/offline.html");
    await trip.getByRole("button").first().click();
    await expect(trip.getByRole("status")).toHaveText(message);
    await page.reload();
    await expect(trip.getByRole("heading", { name: "Withdrawn Trip 2027" })).toBeVisible();
  }
  await expect(status).toHaveText(/^Saved public festival/);

  const before = await checkedAt();
  const held = [];
  await context.route("**/*", (route) =>
    route.request().serviceWorker() ? void held.push(route) : route.continue(),
  );
  await page.goto("/offline.html", { timeout: 3_000 });
  await expect(trip.getByRole("heading", { name: "Withdrawn Trip 2027" })).toBeVisible();
  await expect(festival).toBeVisible({ timeout: 10_000 });
  await expect(status).toHaveText(/^Could not check for updates/);
  expect(held.map((route) => new URL(route.request().url()).pathname)).toEqual([
    "/api/offline/catalog/",
  ]);
  expect(await checkedAt()).toBe(before);
  await held[0].continue();
  await expect.poll(checkedAt).toBeGreaterThan(before);
});
