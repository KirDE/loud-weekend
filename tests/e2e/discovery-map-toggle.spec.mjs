import { expect, test } from "@playwright/test";
import { mapLoad } from "../support/map-load.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";

test.use({ serviceWorkers: "block" });

const labels = {
  en: {
    show: "Show festival map",
    hide: "Hide festival map",
    loading: "Loading map…",
    unavailable: "Map unavailable. Use the festival list below.",
    list: "Festivals by country (list)",
    sort: "Sort festivals",
    width: 1280,
  },
  de: {
    show: "Festivalkarte anzeigen",
    hide: "Festivalkarte ausblenden",
    loading: "Karte wird geladen…",
    unavailable: "Karte nicht verfügbar. Nutze die Festivalliste unten.",
    list: "Festivals nach Land (Liste)",
    sort: "Festivals sortieren",
    width: 375,
  },
  ru: {
    show: "Показать карту фестивалей",
    hide: "Скрыть карту фестивалей",
    loading: "Загрузка карты…",
    unavailable: "Карта недоступна. Используйте список фестивалей ниже.",
    list: "Фестивали по странам (список)",
    sort: "Сортировка фестивалей",
    width: 320,
  },
};

async function openDiscovery(page, lang) {
  await page.addInitScript(() => {
    window.mapContexts = [];
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (!type.includes("webgl")) return getContext.call(this, type, ...args);
      const context = window.webglBlocked ? null : getContext.call(this, type, ...args);
      window.mapContexts.push(context);
      return context;
    };
  });
  const t = labels[lang];
  await page.setViewportSize({ width: t.width, height: 844 });
  await chooseLanguage(page, lang);
  await page.goto("/");
  await expect(page.locator(".filterBar .search")).toHaveAttribute("data-ready", "true");
  const map = page.locator(".festivalLocationMap");
  const contexts = () => page.evaluate(() => window.mapContexts.length);
  await expect(map.getByRole("button", { name: t.show })).toBeVisible();
  await expect(map.getByRole("region")).toHaveCount(0);
  expect(await contexts()).toBe(0);
  return {
    t,
    map,
    contexts,
    async show(pointer) {
      const button = map.getByRole("button", { name: t.show, exact: true });
      await (pointer ? button.click() : button.press("Enter"));
      await expect(map.getByRole("region")).toBeFocused();
    },
    async hide(pointer) {
      const button = map.getByRole("button", { name: t.hide, exact: true });
      // A click waits until the page has stopped scrolling, for example to an opened result. A key press does not.
      await (await button.elementHandle()).waitForElementState("stable");
      await (pointer ? button.click() : button.press("Space"));
      const toggle = map.getByRole("button", { name: t.show, exact: true });
      await expect(toggle).toBeFocused();
      // The page scrolls smoothly, so wait until the focused toggle has left the sticky filter bar.
      await expect
        .poll(() =>
          toggle.evaluate((element) => {
            const { left, top, width, height } = element.getBoundingClientRect();
            return document.elementFromPoint(left + width / 2, top + height / 2) === element;
          }),
        )
        .toBe(true);
      await expect(map.getByRole("region")).toHaveCount(0);
      await expect(map.locator(".mapTextList")).toHaveCount(0);
      await expect.poll(() => page.workers().length).toBe(0);
      expect(
        await page.evaluate(() => window.mapContexts.every((gl) => !gl || gl.isContextLost())),
      ).toBe(true);
    },
  };
}

for (const lang of Object.keys(labels)) {
  test(`${lang}: hide and show a working or empty map without losing discovery choices`, async ({
    page,
  }) => {
    const { t, map, show, hide } = await openDiscovery(page, lang);
    const country = page.locator("select").filter({ has: page.locator('option[value="AT"]') });
    const sort = page.getByRole("combobox", { name: t.sort });
    const card = page.locator(".festivalCard");
    await country.selectOption("AT");
    await sort.selectOption("name");
    await card.locator(".compareButton").click();
    const choicesKept = async () => {
      await expect(country).toHaveValue("AT");
      await expect(sort).toHaveValue("name");
      await expect(card).toHaveCount(1);
      await expect(card.locator(".compareButton")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".compareTray")).toContainText("(1/3)");
    };
    for (const pointer of [false, true]) {
      await show(pointer);
      const marker = map.locator(".festivalLocationMarker");
      await expect(marker).toHaveCount(1, mapLoad);
      await marker.click();
      await expect(map.locator(".festivalLocationPopup").getByRole("link").first()).toBeFocused();
      await choicesKept();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(t.width);
      await hide(pointer);
      await choicesKept();
    }

    await page.locator(".filterBar .search input").fill("no such festival");
    await expect(card).toHaveCount(0);
    for (const pointer of [false, true]) {
      await show(pointer);
      await hide(pointer);
    }
  });

  test(`${lang}: reopening the map recovers from a failed first load`, async ({ page }) => {
    const { t, map, contexts, show, hide } = await openDiscovery(page, lang);
    let fail;
    const pending = new Promise((resolve) => (fail = resolve));
    const chunks = "**/_next/static/**";
    await page.route(chunks, async (route) => {
      await pending;
      await route.abort();
    });
    await show(false);
    await expect(map.getByRole("status")).toHaveText(t.loading);
    await hide(false);
    await show(true);
    await expect(map.getByRole("status")).toHaveText(t.loading);
    fail();
    await expect(map.getByRole("status")).toHaveText(t.unavailable);
    await map.getByText(t.list, { exact: true }).click();
    await expect(map.locator(".mapTextList").getByRole("link")).toHaveCount(4);
    await hide(true);
    expect(await contexts()).toBe(0);

    await page.unroute(chunks);
    await show(false);
    await expect(map.locator(".festivalLocationMarker").first()).toBeVisible(mapLoad);
    await expect(map.getByText(t.unavailable)).toHaveCount(0);
    await hide(false);
  });
}

test("a persistent map failure makes one attempt per opening and keeps the list", async ({
  page,
}) => {
  const { t, map, contexts, show, hide } = await openDiscovery(page, "en");
  await page.evaluate(() => (window.webglBlocked = true));
  for (const pointer of [false, true]) {
    const before = await contexts();
    await show(pointer);
    await expect(map.getByRole("status")).toHaveText(t.unavailable);
    const attempted = await contexts();
    expect(attempted).toBeGreaterThan(before);
    await page.getByRole("combobox", { name: t.sort }).selectOption(pointer ? "name" : "distance");
    await map.getByText(t.list, { exact: true }).click();
    await expect(map.locator(".mapTextList").getByRole("link")).toHaveCount(4);
    await expect(map.getByRole("status")).toHaveText(t.unavailable);
    await hide(pointer);
    expect(await contexts()).toBe(attempted);
  }
});
