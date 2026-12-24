import { expect, test } from "@playwright/test";

const TRIP = {
  version: 1,
  slug: "independent-trip",
  year: 2027,
  name: "Independent Trip",
  startDate: "2027-06-11",
  endDate: "2027-06-13",
  location: "Testland",
  updatedAt: "2026-11-12T10:00:00.000Z",
  timetable: [],
};

test("the offline catalogue survives compression and tells a failed refresh from an empty device", async ({
  page,
  context,
}) => {
  const answers = [];
  // The production proxy compresses the catalogue and therefore weakens its ETag, except on a 304.
  const compressed = async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    if (response.status() === 200) headers.etag = `W/${headers.etag}`;
    answers.push(response.status());
    await route.fulfill({ response, headers });
  };
  const refuse = (route) => route.fulfill({ status: 502 });
  let workerReply = compressed;
  // The page's own request must reach the worker; only the worker's network request is replaced.
  await context.route("**/api/offline/catalog/", (route) =>
    route.request().serviceWorker() ? workerReply(route) : route.continue(),
  );
  const status = page.locator("#catalog-status");
  const festival = page.locator("#catalog").getByRole("heading", { name: "Synthetic Fest" });
  const trip = page.locator("#trips").getByRole("heading", { name: "Independent Trip 2027" });
  const open = async (language) => {
    await page.evaluate((value) => {
      localStorage.setItem("festival-radar-language", value);
    }, language);
    await page.goto("/offline.html");
  };
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/en/");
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

  await open("en");
  await expect(status).toHaveText(/^Saved public festival/);
  await expect(festival).toBeVisible();
  await expect(page.getByRole("button", { name: "Load festival data again" })).toBeHidden();
  expect(answers[0]).toBe(200);
  expect(answers.at(-1), "The saved copy is revalidated").toBe(304);

  workerReply = refuse;
  for (const [language, message, retry] of [
    ["en", /^Could not check for updates\. .*Last checked: .*\d/, "Load festival data again"],
    ["de", /^Die Suche nach Updates .*Zuletzt geprüft: .*\d/, "Festivaldaten erneut laden"],
    ["ru", /^Не удалось проверить .*проверка: .*\d/, "Загрузить данные фестивалей ещё раз"],
  ]) {
    await open(language);
    await expect(status).toHaveText(message);
    await expect(page.getByRole("button", { name: retry })).toBeVisible();
    await expect(festival).toBeVisible();
    await expect(trip).toBeVisible();
  }

  workerReply = (route) => route.continue();
  await context.setOffline(true);
  await open("en");
  await expect(status).toHaveText(/^Could not check for updates/);
  await expect(festival).toBeVisible();
  await expect(trip).toBeVisible();

  await page.evaluate(async (path) => {
    for (const key of await caches.keys()) await (await caches.open(key)).delete(path);
  }, "/api/offline/catalog");
  await page.reload();
  await expect(status).toHaveText(/^No saved festival data is available\. Open Loud Weekend/);
  await expect(trip).toBeVisible();

  workerReply = refuse;
  await context.setOffline(false);
  for (const [language, message] of [
    ["de", /^Keine gespeicherten Festivaldaten: Der Download ist fehlgeschlagen/],
    ["ru", /^Нет сохранённых данных фестивалей: загрузка не удалась/],
    ["en", /^No saved festival data: the download failed/],
  ]) {
    await open(language);
    await expect(status).toHaveText(message);
    await expect(trip).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
  }

  const retry = page.getByRole("button", { name: "Load festival data again" });
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(status).toHaveText(/the download failed/);
  await expect(retry).toBeFocused();
  await expect(retry).not.toHaveAttribute("aria-disabled");
  workerReply = compressed;
  await page.keyboard.press("Enter");
  await expect(festival).toBeVisible();
  await expect(status).toHaveText(/^Saved public festival/);
  await expect(retry).toBeHidden();
  await expect(page.getByRole("region", { name: "Saved festivals" })).toBeFocused();

  workerReply = (route) => route.continue();
  await context.setOffline(true);
  await page.reload();
  await expect(festival).toBeVisible();
});
