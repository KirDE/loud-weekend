import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slugs = Array.from({ length: 8 }, (_, index) => `the-filter-fixture-${index + 1}`);

test.beforeAll(async () => {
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
  await db.lineupEntry.deleteMany({ where: { artist: { slug: { in: slugs } } } });
  await db.artist.deleteMany({ where: { slug: { in: slugs } } });
  await db.$disconnect();
});

const box = (locator) => locator.evaluate((node) => node.getBoundingClientRect().toJSON());

// A switch is a visually hidden checkbox, so its label is what the visitor sees.
const exposed = (locator) =>
  locator.evaluate((node) => {
    const target = node.closest(".toggle") ?? node;
    const { left, right, top, bottom } = target.getBoundingClientRect();
    const x = (Math.max(left, 0) + Math.min(right, innerWidth)) / 2;
    const y = (Math.max(top, 0) + Math.min(bottom, innerHeight)) / 2;
    return target.contains(document.elementFromPoint(x, y));
  });

async function openHome(page, locale, width, height) {
  await page.setViewportSize({ width, height });
  await chooseLanguage(page, locale);
  await page.goto("/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
}

// Tabs until the last of the named controls has focus. No control on the way may be covered.
async function tabThrough(page, controls) {
  const names = Object.keys(controls);
  const visited = new Set();
  for (let step = 0; step < 60; step++) {
    await expect
      .poll(() => exposed(page.locator(":focus")), `focus is visible at Tab ${step}`)
      .toBe(true);
    for (const name of names)
      if (await controls[name].evaluate((node) => node === document.activeElement))
        visited.add(name);
    if (visited.has(names.at(-1))) break;
    await page.keyboard.press("Tab");
  }
  expect([...visited]).toEqual(names);
}

for (const [locale, width, height] of [
  ["en", 1363, 936],
  ["de", 1280, 720],
  ["ru", 390, 844],
]) {
  test(`results stay usable below fully expanded filters (${locale}, ${width}x${height})`, async ({
    page,
  }) => {
    await openHome(page, locale, width, height);
    const bar = page.locator(".filterBar");
    const month = bar.locator("select").nth(1);
    const cards = page.locator(".festivalCard");
    const compared = page.locator(".compareHeading button");
    await month.selectOption("06");
    await cards.nth(0).locator(".compareButton").click();
    await cards.nth(1).locator(".compareButton").click();
    for (const summary of await bar.locator("summary").all()) await summary.click();
    const artist = bar.locator(".discoveryArtistPicker input");
    const suggestions = bar.locator(".discoveryArtistChoices button");
    await artist.fill("the");
    await expect(suggestions).toHaveCount(8);

    // Keyboard: from the suggestions, through the last filter, into the comparison and the cards.
    const comparison = page.locator(".comparisonScroll");
    const thirdCard = cards.nth(2).locator(".compareButton");
    await suggestions.first().focus();
    await tabThrough(page, { lastFilter: bar.locator("input").last(), comparison, thirdCard });
    await page.keyboard.press("Enter");
    await expect(compared).toHaveCount(3);
    await compared.last().focus();
    await page.keyboard.press("Enter");
    await expect(compared).toHaveCount(2);

    // Pointer: the bar must leave the comparison and a card free, wherever the page is scrolled.
    for (const content of [comparison, cards.first()]) {
      await content.evaluate((node) =>
        node.scrollIntoView({ block: "start", behavior: "instant" }),
      );
      expect((await box(bar)).bottom).toBeLessThanOrEqual((await box(content)).top);
    }
    await compared.last().click();
    await expect(compared).toHaveCount(1);
    await expect(month).toHaveValue("06");
    await expect(artist).toHaveValue("the");
    await expect(suggestions).toHaveCount(8);
    await expect(bar.locator("details[open]")).toHaveCount(3);
    await cards.first().getByRole("link").click();
    await page.waitForURL("**/festivals/synthetic-*/**");
  });
}

test("the bar stays sticky while it fits and keeps the control in use on screen", async ({
  page,
}) => {
  await openHome(page, "en", 1363, 1080);
  const bar = page.locator(".filterBar");
  const card = page.locator(".festivalCard").first();
  const readResults = () =>
    card.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
  await readResults();
  expect((await box(bar)).top).toBe(12);
  const [dates, artists] = await bar.locator("summary").all();
  await dates.click();
  await artists.click();
  expect((await box(bar)).top).toBe(12);

  // Suggestions outgrow the stuck bar: it joins the page without moving under the visitor.
  const artist = bar.locator(".discoveryArtistPicker input");
  await artist.click();
  const { top } = await box(artist);
  await artist.pressSequentially("the");
  await expect(bar.locator(".discoveryArtistChoices button")).toHaveCount(8);
  await expect(bar).toHaveCSS("position", "relative");
  await expect(artist).toBeFocused();
  expect((await box(artist)).top).toBeCloseTo(top, 0);
  await readResults();
  expect((await box(bar)).bottom).toBeLessThanOrEqual((await box(card)).top);

  await artist.fill("");
  await expect(bar).toHaveCSS("position", "sticky");
  await readResults();
  expect((await box(bar)).top).toBe(12);

  // Nobody is using the filters here, so a smaller window must not move the results.
  await page.evaluate(() => document.activeElement.blur());
  const scrolled = await page.evaluate(() => scrollY);
  await page.setViewportSize({ width: 1363, height: 600 });
  await expect.poll(async () => (await box(bar)).top).toBeLessThan(0);
  expect(await page.evaluate(() => scrollY)).toBe(scrolled);
});

test("focus does not move behind a bar that stays sticky", async ({ page }) => {
  await openHome(page, "en", 1920, 1080);
  const bar = page.locator(".filterBar");
  const cards = page.locator(".festivalCard .compareButton");
  await cards.nth(0).click();
  await cards.nth(1).click();
  await bar.locator("summary").nth(1).click();
  await bar.locator(".discoveryArtistPicker input").fill("filter fixture 8");
  const suggestion = bar.locator(".discoveryArtistChoices button");
  await expect(suggestion).toHaveCount(1);

  // The page is scrolled a little past the bar. The next controls are inside the viewport, so the
  // browser alone sees no reason to scroll to them, but the stuck bar covers them.
  const tray = page.locator(".compareTray");
  const origin = page.locator(".originSearch summary");
  await tray.evaluate((node) =>
    window.scrollBy({ top: node.getBoundingClientRect().top - 200, behavior: "instant" }),
  );
  expect((await box(bar)).top).toBe(12);
  expect((await box(origin)).top).toBeGreaterThan(12);
  expect((await box(bar)).bottom).toBeGreaterThan((await box(tray.locator("thead"))).bottom);

  await suggestion.focus();
  await tabThrough(page, {
    lastFilter: bar.locator("input").last(),
    origin,
    firstRemoveButton: tray.locator(".compareHeading button").first(),
    comparison: tray.locator(".comparisonScroll"),
    lastFestivalLink: tray.locator("thead a").last(),
  });
  await expect(bar).toHaveCSS("position", "sticky");
});
