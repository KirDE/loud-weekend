import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const endpoint = "/api/locations/search/";
const countryCode = "DE";
const rows = [
  {
    id: "origin-stuttgart",
    name: "Stuttgart",
    searchName: "stuttgart",
    region: "Baden-Württemberg",
    latitude: 48.78,
    longitude: 9.18,
  },
  {
    id: "origin-small-town",
    name: "Münsingen",
    searchName: "munsingen",
    region: "Baden-Württemberg",
    latitude: 48.41,
    longitude: 9.5,
  },
  {
    id: "origin-postal",
    name: "Münsingen",
    searchName: "munsingen",
    region: "Baden-Württemberg",
    postalCode: "72525",
    postalKey: "72525",
    latitude: 48.41,
    longitude: 9.5,
  },
];
const collisions = [
  {
    id: "origin-long-country",
    countryCode: "SJ",
    name: "Long Country Fixture",
    searchName: "long country fixture",
    latitude: 60,
    longitude: 10,
  },
  ...Array.from({ length: 16 }, (_, index) => ({
    id: `origin-collision-${index}`,
    countryCode: "PL",
    name: `A Fixture ${index}`,
    searchName: `a fixture ${index}`,
    postalCode: "22100",
    postalKey: "22100",
    latitude: 50,
    longitude: 10,
  })),
  {
    id: "origin-hidden-country",
    countryCode: "AX",
    name: "ZZ Island Town",
    searchName: "zz island town",
    postalCode: "22100",
    postalKey: "22100",
    latitude: 60.1,
    longitude: 20.2,
  },
];
test.beforeAll(async () => {
  await db.geographicOrigin.createMany({
    data: [...rows.map((row) => ({ ...row, countryCode })), ...collisions],
  });
});
test.afterAll(async () => {
  await db.geographicOrigin.deleteMany({
    where: { id: { in: [...rows, ...collisions].map(({ id }) => id) } },
  });
  await db.$disconnect();
});

for (const [lang, labels] of Object.entries({
  en: ["Find another origin", "City or postal code", "Find places", "No matches"],
  de: ["Anderen Startort finden", "Ort oder Postleitzahl", "Orte suchen", "Keine Treffer"],
  ru: [
    "Найти другой пункт отправления",
    "Город или почтовый индекс",
    "Найти места",
    "Ничего не найдено",
  ],
})) {
  test(`${lang} searches indexed cities and postal codes, then restores the selected origin`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await chooseLanguage(page, lang);
    await page.goto("/");
    await page.getByText(labels[0], { exact: true }).click();
    const input = page.getByRole("searchbox", { name: labels[1] });
    await expect
      .poll(() =>
        input.evaluate((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactProps")),
        ),
      )
      .toBe(true);
    await input.fill("stuttgart");
    await input.press("Enter");
    const city = page.getByRole("button", { name: /Stuttgart/ });
    await expect(city).toBeVisible();
    await page.locator(".themeToggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const metadataContrast = () =>
      city.locator(".originSearchPlaceMeta").evaluate((meta) => {
        function luminance(color) {
          const channels = color
            .match(/\d+/g)
            .slice(0, 3)
            .map((value) => {
              const v = Number(value) / 255;
              return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            });
          return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
        }
        const text = luminance(getComputedStyle(meta).color);
        const background = luminance(getComputedStyle(meta.closest("button")).backgroundColor);
        return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
      });
    await city.hover();
    expect.soft(await metadataContrast()).toBeGreaterThanOrEqual(4.5);
    await page.mouse.move(0, 0);
    await input.focus();
    await input.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(city).toBeFocused();
    expect(await city.evaluate((button) => button.matches(":focus-visible"))).toBe(true);
    expect.soft(await metadataContrast()).toBeGreaterThanOrEqual(4.5);
    await input.fill("Munsing");
    await expect(page.getByRole("button", { name: /Stuttgart/ })).toHaveCount(0);
    await page.getByRole("button", { name: labels[2] }).click();
    await expect(page.getByRole("button", { name: /Münsingen/ })).toBeVisible();
    await input.fill("72525");
    await input.press("Enter");
    const result = page.getByRole("button", { name: /Münsingen, 72525/ });
    await result.focus();
    await result.press("Enter");
    await expect(input).toBeFocused();
    await expect(page.locator(".originSearch").getByRole("status")).toContainText("Münsingen");
    await expect(page.locator('.filterBar select option[value="custom"]')).toContainText(
      "Münsingen",
    );
    await page.reload();
    await expect(page.locator('.filterBar select option[value="custom"]')).toContainText(
      "Münsingen",
    );
    await page.getByText(labels[0], { exact: true }).click();
    await input.fill("no-match");
    await input.press("Enter");
    await expect(page.getByText(labels[3], { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
  });
}

test("search uses same-origin POST and distinguishes missing index from no match", async ({
  request,
  baseURL,
}) => {
  const data = { query: "unknown", countryCode };
  const foreign = await request.post(endpoint, {
    headers: { Origin: "https://other.example.test" },
    data,
  });
  expect(foreign.status()).toBe(403);
  const empty = await request.post(endpoint, { headers: { Origin: baseURL }, data });
  expect(empty.status()).toBe(200);
  expect(await empty.json()).toEqual({ available: true, places: [] });
  const unavailable = await request.post(endpoint, {
    headers: { Origin: baseURL },
    data: { ...data, countryCode: "ZZ" },
  });
  expect(unavailable.status()).toBe(503);
});

test("editing a pending search keeps keyboard focus and ignores the superseded response", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const requests = [];
  await page.route("**/api/locations/search/", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const { query } = route.request().postDataJSON();
    requests.push(query);
    if (query !== "Stuttgart") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.goto("/");
  const panel = page.locator(".originSearch");
  await panel.getByText("Find another origin", { exact: true }).click();
  const input = panel.getByRole("searchbox", { name: "City or postal code" });
  await expect
    .poll(() =>
      input.evaluate((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    )
    .toBe(true);
  await input.fill("Stuttgart");
  try {
    await input.press("Enter");
    await expect(panel.getByRole("status")).toHaveText("Searching…");
    await expect(input).toBeFocused();
    await expect.poll(() => requests).toEqual(["Stuttgart"]);
    await input.fill("72525");
    await expect(panel.getByRole("status")).toHaveText("");
    expect(requests).toEqual(["Stuttgart"]);
    await input.press("Enter");
    await expect(panel.getByRole("button", { name: /Münsingen, 72525/ })).toBeVisible();
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  expect(requests).toEqual(["Stuttgart", "72525"]);
  await expect(panel.getByRole("button", { name: /Stuttgart/ })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /Münsingen, 72525/ })).toBeVisible();
});

for (const [lang, countryLabel] of Object.entries({
  en: "Country (optional)",
  de: "Land (optional)",
  ru: "Страна (необязательно)",
})) {
  test(`${lang} refines ambiguous postal codes by indexed country with keyboard and reload`, async ({
    page,
  }) => {
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      await chooseLanguage(page, lang);
      await page.goto("/");
      await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
      const panel = page.locator(".originSearch");
      await panel.locator("summary").click();
      const input = panel.getByRole("searchbox");
      const seen = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && new URL(r.url()).pathname === endpoint)
          seen.push(r.postDataJSON());
      });
      await input.fill("22100");
      await input.press("Enter");
      await expect(panel.locator("li button")).toHaveCount(15);
      await expect(panel.getByRole("button", { name: /ZZ Island Town/ })).toHaveCount(0);
      const country = panel.getByRole("combobox", { name: countryLabel });
      await expect(country).toBeEnabled({ timeout: 5000 });
      await country.focus();
      const optionIndex = await country
        .locator("option")
        .evaluateAll((options) => options.findIndex((option) => option.value === "AX"));
      await country.press("Home");
      for (let index = 0; index < optionIndex; index++) await country.press("ArrowDown");
      await country.press("Enter");
      await expect(country).toHaveValue("AX");
      await expect(panel.locator("li button")).toHaveCount(0);
      await input.focus();
      await input.press("Enter");
      const match = panel.getByRole("button", { name: /ZZ Island Town, 22100/ });
      await expect(match).toBeVisible();
      await match.focus();
      await match.press("Enter");
      await expect(input).toBeFocused();
      const saved = await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("festival-radar-planner-v1")).savedFilters.customOrigin,
      );
      expect(saved).toMatchObject({ countryCode: "AX", latitude: 60.1, longitude: 20.2 });
      expect(seen).toContainEqual({ query: "22100", countryCode: null });
      expect(seen).toContainEqual({ query: "22100", countryCode: "AX" });
      await page.reload();
      await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
      await expect(page.locator('.filterBar select option[value="custom"]')).toContainText(
        "ZZ Island Town",
      );
      expect(new URL(page.url()).search).toBe("");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await page.evaluate(() => localStorage.clear());
    }
  });
}

test("country metadata is query-free, bounded and retryable without blocking global search", async ({
  page,
  request,
}) => {
  const metadata = await request.get(endpoint);
  expect(metadata.status()).toBe(200);
  expect(metadata.headers()["cache-control"]).toContain("private, no-store");
  const data = await metadata.json();
  expect(Object.keys(data)).toEqual(["countries"]);
  expect(data.countries).toEqual(expect.arrayContaining(["AX", "DE", "PL"]));
  expect(new Set(data.countries).size).toBe(data.countries.length);
  expect(data.countries.every((code) => /^[A-Z]{2}$/.test(code))).toBe(true);
  let attempts = 0;
  await page.route("**/api/locations/search/", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    expect(new URL(route.request().url()).search).toBe("");
    if (++attempts === 1) return route.fulfill({ status: 503, json: { countries: [] } });
    return route.continue();
  });
  await page.goto("/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  const panel = page.locator(".originSearch");
  await panel.locator("summary").click();
  await expect(panel.getByRole("alert")).toContainText("Country choices are unavailable");
  const input = panel.getByRole("searchbox");
  await input.fill("Stuttgart");
  await input.press("Enter");
  await expect(panel.getByRole("button", { name: /Stuttgart/ })).toBeVisible();
  const retry = panel.getByRole("button", { name: "Retry countries" });
  await retry.focus();
  await retry.press("Enter");
  const country = panel.getByRole("combobox", { name: "Country (optional)" });
  await expect(country).toBeEnabled();
  await expect(country.locator('option[value="AX"]')).toHaveCount(1);
  expect(attempts).toBe(2);
});

test("changing country cancels pending results and preserves keyboard focus", async ({ page }) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/locations/search/", async (route) => {
    if (route.request().method() !== "POST" || route.request().postDataJSON().countryCode !== "AX")
      return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.goto("/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  const panel = page.locator(".originSearch");
  await panel.locator("summary").click();
  const country = panel.getByRole("combobox", { name: "Country (optional)" });
  await expect(country).toBeEnabled();
  await country.selectOption("AX");
  const input = panel.getByRole("searchbox");
  await input.fill("22100");
  try {
    await input.press("Enter");
    await expect(panel.getByRole("status")).toHaveText("Searching…");
    await country.focus();
    await country.selectOption("DE");
    await expect(country).toBeFocused();
    await expect(panel.getByRole("status")).toHaveText("");
    await input.focus();
    await input.press("Enter");
    await expect(panel.getByRole("status")).toContainText("No matches");
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  await expect(panel.getByRole("button", { name: /ZZ Island Town/ })).toHaveCount(0);
});

for (const [lang, prefix] of Object.entries({
  en: "Selected origin:",
  de: "Ausgewählter Startort:",
  ru: "Выбранный пункт отправления:",
})) {
  test(`${lang} origin status follows effective filters, including browser history`, async ({
    page,
  }) => {
    await chooseLanguage(page, lang);
    await page.goto("/");
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    const finder = page.locator(".originSearch");
    const summary = finder.locator("summary");
    const origin = page.locator(".filterBar select").filter({
      has: page.locator('option[value="berlin"]'),
    });
    const status = finder.getByRole("status");
    const pick = async () => {
      const input = finder.getByRole("searchbox");
      await input.fill("Stuttgart");
      await input.press("Enter");
      const place = finder.getByRole("button", { name: /Stuttgart/ });
      await place.press("Enter");
      await expect(input).toBeFocused();
      await expect(origin).toHaveValue("custom");
      await expect(status).toContainText(prefix + " Stuttgart");
    };
    await summary.press("Enter");
    await pick();
    await page.reload();
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    await summary.press("Enter");
    await expect(origin).toHaveValue("custom");
    await expect(status).toContainText(prefix + " Stuttgart");

    // A shared snapshot has no custom coordinates. Returning to saved filters restores the city.
    await page.evaluate(() => history.pushState(null, "", "?filters=1&sort=distance"));
    await expect(origin).toHaveValue("berlin");
    await expect(status).toBeEmpty();
    await page.goBack();
    await expect(origin).toHaveValue("custom");
    await expect(status).toContainText(prefix + " Stuttgart");
    await page.goForward();
    await expect(origin).toHaveValue("berlin");
    await expect(status).toBeEmpty();
    await page.goBack();
    await expect(origin).toHaveValue("custom");

    await page.locator(".clearFilters").press("Enter");
    await expect(origin).toHaveValue("berlin");
    await expect(status).toBeEmpty();
    await summary.press("Enter");
    await summary.press("Enter");
    await expect(status).toBeEmpty();

    await pick();
    await origin.selectOption("berlin");
    await expect(status).toBeEmpty();
    await expect(page).toHaveURL("/");
  });
}
