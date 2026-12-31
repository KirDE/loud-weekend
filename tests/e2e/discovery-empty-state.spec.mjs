import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
import { closeFilters, openFilters } from "../support/open-filters.mjs";

const storageKey = "festival-radar-planner-v1";
const labels = {
  en: {
    noMatches: "No matching festivals.",
    checkSearch: "Check the spelling or try another festival, artist or city.",
    removeSearch: "Remove search text",
    reversed: "The end date must be on or after the start date.",
    correctRange: "Correct the date range or clear it.",
    clearRange: "Clear date range",
    comparison: "Your comparison selections are preserved.",
    showMap: "Show map",
    noCoordinates: "No coordinates for these festivals.",
    dates: "Date filters",
    from: "From",
    to: "Through",
  },
  de: {
    noMatches: "Keine passenden Festivals.",
    checkSearch:
      "Prüfe die Schreibweise oder suche nach einem anderen Festival, " +
      "einem anderen Künstler oder einer anderen Stadt.",
    removeSearch: "Suchtext entfernen",
    reversed: "Das Enddatum darf nicht vor dem Startdatum liegen.",
    correctRange: "Korrigiere den Zeitraum oder lösche ihn.",
    clearRange: "Zeitraum löschen",
    comparison: "Deine Vergleichsauswahl bleibt erhalten.",
    showMap: "Karte anzeigen",
    noCoordinates: "Für diese Festivals fehlen Koordinaten.",
    dates: "Datumsfilter",
    from: "Von",
    to: "Bis einschließlich",
  },
  ru: {
    noMatches: "Подходящих фестивалей нет.",
    checkSearch: "Проверьте написание или поищите другой фестиваль, артиста или город.",
    removeSearch: "Убрать текст поиска",
    reversed: "Дата окончания не может быть раньше даты начала.",
    correctRange: "Исправьте период или очистите его.",
    clearRange: "Очистить период",
    comparison: "Выбранные для сравнения фестивали сохранятся.",
    showMap: "Показать карту",
    noCoordinates: "Координаты этих фестивалей неизвестны.",
    dates: "Фильтры по датам",
    from: "С",
    to: "По включительно",
  },
};

async function expectNoOverflow(page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
}

for (const [locale, t] of Object.entries(labels)) {
  test(`an empty result explains its own cause and recovers by keyboard (${locale})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 850 });
    await chooseLanguage(page, locale);
    await page.goto("/");
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    const cards = page.locator(".festivalCard");
    const total = await cards.count();
    expect(total).toBeGreaterThan(1);
    const search = page.locator(".search input");
    const empty = page.locator(".empty");
    const map = page.locator(".festivalLocationMap");
    await map.getByRole("button", { name: t.showMap }).click();

    await search.fill("QuietWeekendNoMatch");
    await expect(cards).toHaveCount(0);
    await expect(empty.locator("strong")).toHaveText(t.noMatches);
    await expect(empty.locator("p")).toHaveText([t.checkSearch]);
    await expect(empty.getByRole("button")).toHaveText([t.removeSearch]);
    await expect(map.getByText(t.noCoordinates)).toHaveCount(0);
    await expectNoOverflow(page);
    await empty.getByRole("button", { name: t.removeSearch }).press("Enter");
    await expect(cards).toHaveCount(total);
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();

    const compared = page.locator(".compareHeading button");
    for (const index of [0, 1]) await cards.nth(index).locator(".compareButton").click();
    await expect(compared).toHaveCount(2);
    const dates = (await openFilters(page)).locator(".discoveryDates");
    await expect(dates.getByRole("group", { name: t.dates, exact: true })).toBeVisible();
    const from = dates.getByLabel(t.from, { exact: true });
    const to = dates.getByLabel(t.to, { exact: true });
    await from.fill("2027-08-01");
    await to.fill("2027-06-30");
    await expect(cards).toHaveCount(0);
    await expect(dates.getByText(t.reversed)).toBeVisible();
    await closeFilters(page);
    await expect(empty.locator("strong")).toHaveText(t.reversed);
    await expect(empty.locator("p")).toHaveText([t.correctRange, t.comparison]);
    await expect(empty.getByRole("button")).toHaveText([t.clearRange]);
    await expectNoOverflow(page);
    await empty.getByRole("button", { name: t.clearRange }).press("Enter");
    await expect(cards).toHaveCount(total);
    await expect(from).toHaveValue("");
    await expect(to).toHaveValue("");
    await expect(page.locator(".resultMeta")).toBeFocused();
    await expect(compared).toHaveCount(2);
  });
}

test("each active filter can be removed on its own until festivals match again", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 850 });
  const saved = {
    query: "Synthetic",
    country: "DE",
    month: "06",
    genre: "doom metal",
    maxDistance: "500",
    dateFrom: "2027-06-01",
    dateTo: "2027-06-30",
    maxDays: "3",
    weekendOnly: true,
    announcedOnly: true,
    ticketsOnly: true,
    artistSelection: ["second-artist"],
  };
  await page.addInitScript(
    ({ key, savedFilters }) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ savedFilters }));
    },
    { key: storageKey, savedFilters: saved },
  );
  await page.goto("/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  const cards = page.locator(".festivalCard");
  const empty = page.locator(".empty");
  const removals = {
    "Remove search text": { query: "" },
    "Remove filter “Germany”": { country: "all" },
    "Remove filter “June”": { month: "all" },
    "Remove filter “doom metal”": { genre: "all" },
    "Remove filter “Within 500 km”": { maxDistance: "all" },
    "Remove filter “From: Jun 1, 2027”": { dateFrom: "" },
    "Remove filter “Through: Jun 30, 2027”": { dateTo: "" },
    "Remove filter “Maximum festival days: 3”": { maxDays: "all" },
    "Remove filter “Includes a Saturday or Sunday”": { weekendOnly: false },
    "Remove filter “With announced acts”": { announcedOnly: false },
    "Remove filter “Artists: 1”": { artistSelection: [] },
    // No fixture festival has verified tickets, so the list stays empty until this one goes.
    "Remove filter “Official tickets only”": { ticketsOnly: false },
  };
  await expect(empty.locator("p")).toHaveText(["Change or remove an active filter."]);
  await expect(empty.getByRole("button")).toHaveCount(Object.keys(removals).length);
  await expectNoOverflow(page);
  let expected = saved;
  for (const [name, patch] of Object.entries(removals)) {
    await expect(cards).toHaveCount(0);
    await empty.getByRole("button", { name, exact: true }).click();
    expected = { ...expected, ...patch };
    await expect
      .poll(() =>
        page.evaluate((key) => JSON.parse(localStorage.getItem(key)).savedFilters, storageKey),
      )
      .toMatchObject(expected);
  }
  await expect(cards).toHaveCount(4);
  await expect(empty).toHaveCount(0);
});
