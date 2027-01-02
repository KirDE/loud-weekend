import { randomUUID } from "node:crypto";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.use({ serviceWorkers: "block" });

const db = createPrismaClient();
const prefix = "festival-page-fixture-";
const slug = prefix + randomUUID();
const officialUrl = "https://festival-page.example.test/";
const ticketsUrl = `${officialUrl}tickets/`;
const playlistUrl = `https://open.spotify.com/playlist/${slug}`;
const checkedAt = new Date("2026-12-23T10:00:00Z");
const day = (date) => new Date(`${date}T00:00:00Z`);
const headliners = ["blink-fixture", "KoЯn Fixture"];
const names = [
  ...headliners,
  "MØL Fixture",
  ...Array.from({ length: 117 }, (_, index) => `Page Act ${index + 1}`),
];
/** The dates of three acts, with their place in the names above. */
const dayActs = [
  ["2027-06-28", 0],
  ["2027-06-29", 2],
  ["2027-06-29", 3],
];
const actSlug = (index) => `${slug}-${index}`;
const path = `/festivals/${slug}/`;

const removeFixtures = async () => {
  await db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
  await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
};

test.beforeAll(async () => {
  await removeFixtures();
  await db.artist.createMany({
    data: names.map((name, index) => ({
      slug: actSlug(index),
      name,
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
    })),
  });
  const acts = await db.artist.findMany({ where: { slug: { startsWith: slug } } });
  const ids = new Map(acts.map(({ slug, id }) => [slug, id]));
  await db.festival.create({
    data: {
      slug,
      name: "Freiluftfestival am Fixture-Hafen",
      country: "Germany",
      countryCode: "DE",
      city: "Mönchengladbach",
      officialUrl,
      genres: [],
      catalogOrder: 9200,
      editions: {
        create: {
          year: 2027,
          startDate: day("2027-06-28"),
          endDate: day("2027-07-04"),
          status: "CONFIRMED",
          ticketStatus: "AVAILABLE",
          ticketsUrl,
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: checkedAt,
          provenance: {
            create: { field: "ticketStatus", url: ticketsUrl, note: "Fixture", checkedAt },
          },
          playlistLinks: { create: { provider: "spotify", url: playlistUrl } },
          lineup: {
            create: names.map((_, index) => ({
              artistId: ids.get(actSlug(index)),
              billing: index < headliners.length ? "HEADLINER" : "LINEUP",
              position: index < headliners.length ? index : index - headliners.length,
            })),
          },
          lineupDays: {
            create: dayActs.map(([date, index]) => ({
              artistId: ids.get(actSlug(index)),
              dates: [day(date)],
              status: "ANNOUNCED",
              startDate: day("2027-06-28"),
              endDate: day("2027-07-04"),
              sourceUrl: officialUrl,
              observedAt: checkedAt,
            })),
          },
        },
      },
    },
  });
});
test.afterAll(async () => {
  await removeFixtures();
  await db.$disconnect();
});

/** Attendance waits for the saved plan, so the page answers from then on. */
const open = async (page, address = path) => {
  await page.goto(address);
  await expect(page.locator(".pageActions select")).toBeEnabled();
};

for (const [language, tickets, place] of [
  ["en", "Tickets available", "Mönchengladbach, Germany"],
  ["de", "Tickets verfügbar", "Mönchengladbach, Deutschland"],
  ["ru", "Билеты в продаже", "Mönchengladbach, Германия"],
])
  test(`dates, place, tickets and every action fit on the first screen of a phone (${language})`, async ({
    page,
  }) => {
    const mismatches = [];
    page.on("pageerror", ({ message }) => mismatches.push(message));
    await page.setViewportSize({ width: 390, height: 844 });
    await chooseLanguage(page, language);
    await open(page);
    const header = page.locator(".festivalHeader");
    const facts = [
      page.getByRole("heading", { level: 1 }),
      header.locator(".detailDate"),
      header.getByText(place),
      header.getByText(tickets),
      header.locator(`time[datetime="${checkedAt.toISOString()}"]`),
      header.locator(`a[href="${ticketsUrl}"]`),
      header.locator(`a[href="${playlistUrl}"]`),
      ...(await header.locator(".pageActions :is(button, select)").all()),
    ];
    expect(facts).toHaveLength(10);
    for (const fact of facts) {
      const { x, y, width, height } = await fact.boundingBox();
      expect(y + height, await fact.textContent()).toBeLessThanOrEqual(844);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + width).toBeLessThanOrEqual(390);
    }
    for (const action of await header.locator(".pageActions :is(a, button, select)").all())
      expect((await action.boundingBox()).height).toBeGreaterThanOrEqual(44);
    const small = await page
      .locator("main :is(a, button, select, input, summary)")
      .evaluateAll((targets) =>
        targets
          .filter((target) => target.checkVisibility())
          .map((target) => [target.outerHTML.slice(0, 90), target.getBoundingClientRect()])
          .filter(([, { width, height }]) => width < 24 || height < 24)
          .map(([html]) => html),
      );
    expect(small).toEqual([]);
    expect(mismatches).toEqual([]);
  });

test("the share button passes the public address to the device or copies it", async ({ page }) => {
  await page.addInitScript(() => {
    window.shared = [];
    window.copied = [];
    window.shareResult = undefined;
    navigator.share = async (data) => {
      if (window.shareResult) throw window.shareResult;
      window.shared.push(data);
    };
    navigator.clipboard.writeText = async (text) => {
      if (window.clipboardBlocked) throw new DOMException("", "NotAllowedError");
      window.copied.push(text);
    };
  });
  await open(page, `${path}?utm_source=fixture&day=1#lineup`);
  const address = new URL(path, page.url()).href;
  const share = page.getByRole("button", { name: "Share", exact: true });
  const status = page.locator(".pageActions").getByText("Link copied.");
  const field = page.getByRole("textbox", { name: "Address of this page" });

  await share.click();
  expect(await page.evaluate(() => window.shared)).toEqual([
    { title: "Freiluftfestival am Fixture-Hafen", url: address },
  ]);

  // The visitor closes the dialog: nothing went wrong and nothing is copied.
  await page.evaluate(() => (window.shareResult = new DOMException("", "AbortError")));
  await share.click();
  await expect(share).toBeEnabled();
  expect(await page.evaluate(() => window.copied)).toEqual([]);
  await expect(status).toHaveCount(0);
  await expect(field).toHaveCount(0);

  await page.evaluate(() => {
    delete navigator.share;
    delete Navigator.prototype.share;
  });
  await share.click();
  await expect(status).toHaveRole("status");
  expect(await page.evaluate(() => window.copied)).toEqual([address]);

  await page.evaluate(() => (window.clipboardBlocked = true));
  await share.focus();
  await share.press("Enter");
  await expect(field).toHaveValue(address);
  await expect(field).toBeFocused();
  expect(await field.evaluate((input) => input.selectionEnd - input.selectionStart)).toBe(
    address.length,
  );
  await expect(status).toHaveCount(0);

  await open(page, `${path}2027/`);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  expect(await page.evaluate(() => window.shared[0].url)).toBe(`${address}2027/`);
});

test(
  "a long bill can be searched by keyboard and marks the saved artists",
  { tag: "@smoke" },
  async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(
      (favoriteArtists) =>
        localStorage.setItem("festival-radar-planner-v1", JSON.stringify({ favoriteArtists })),
      [`artist:${actSlug(1)}`, `artist:${actSlug(40)}`, "artist:not-in-this-lineup"],
    );
    await open(page);
    const lineup = page.getByRole("region", { name: "2027 lineup" });
    const acts = lineup.getByRole("listitem");
    await expect(acts).toHaveCount(names.length);
    await expect(lineup.getByRole("list", { name: "Headliners & highlights" })).toContainText(
      headliners.join(""),
    );
    // One act per line would need 48px for each of them.
    expect((await lineup.boundingBox()).height).toBeLessThan(0.6 * 48 * names.length);

    await expect(lineup.locator(".savedActs").getByRole("link")).toHaveText([names[1], names[40]]);
    await expect(acts.filter({ hasText: "(saved)" })).toHaveText([
      `${names[1]} (saved)`,
      `${names[40]} (saved)`,
    ]);

    const search = lineup.getByRole("searchbox", { name: "Find an act in this lineup" });
    const status = lineup.getByRole("status");
    await search.focus();
    await page.keyboard.type("mol");
    await expect(acts).toHaveText(["MØL Fixture"]);
    await expect(status).toHaveText("1 act found");
    await page.keyboard.type("zzzz");
    await expect(acts).toHaveCount(0);
    await expect(status).toHaveText("No act found");
    await search.fill("");
    await expect(acts).toHaveCount(names.length);
    await expect(status).toBeEmpty();

    // Only the days of the found acts keep their heading.
    const days = lineup.getByRole("combobox", { name: "Show lineup day" });
    const headings = lineup.getByRole("heading", { level: 3 });
    await days.selectOption("each");
    await expect(headings).toHaveText([
      "Monday, June 28, 2027",
      "Tuesday, June 29, 2027",
      "Day not announced",
    ]);
    await search.fill("mol");
    await expect(headings).toHaveText(["Tuesday, June 29, 2027"]);
    await expect(acts).toHaveText(["MØL Fixture"]);
    await days.selectOption("2027-06-28");
    await expect(headings).toHaveCount(0);
    await expect(status).toHaveText("No act found");
  },
);

test(
  "the section navigation leads by keyboard to a visible heading",
  { tag: "@smoke" },
  async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    // A smooth scroll to the focused link would still run when the jump starts.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    const links = page.getByRole("navigation", { name: "On this page" }).getByRole("link");
    await expect(links).toHaveText(["Lineup", "Travel", "Calendar"]);
    for (const [index, heading] of ["2027 lineup", "Venue and arrival", "Calendar"].entries()) {
      await links.nth(index).focus();
      await page.keyboard.press("Enter");
      const target = page.getByRole("heading", { level: 2, name: heading, exact: true });
      await expect(target).toBeInViewport({ ratio: 1 });
      const visible = await target.evaluate((element) => {
        const { x, y, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + 4, y + height / 2));
      });
      expect(visible, heading).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  },
);

for (const theme of ["light", "dark"])
  test(`the festival page meets WCAG 2.2 AA in ${theme}`, async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);
    await page.addInitScript(
      (favoriteArtists) =>
        localStorage.setItem("festival-radar-planner-v1", JSON.stringify({ favoriteArtists })),
      [`artist:${actSlug(1)}`],
    );
    for (const width of [390, 1280])
      for (const address of [path, `${path}2027/`]) {
        await page.setViewportSize({ width, height: 900 });
        await open(page, address);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const { violations } = await new AxeBuilder({ page })
          .include("main")
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        const found = violations.flatMap(({ id, nodes }) =>
          nodes.map(({ html }) => `${id}: ${html.slice(0, 120)}`),
        );
        expect.soft(found, `${address} at ${width}px`).toEqual([]);
        const levels = await page
          .locator("main :is(h1, h2, h3, h4)")
          .evaluateAll((headings) => headings.map(({ tagName }) => Number(tagName[1])));
        expect(levels[0]).toBe(1);
        for (const [index, level] of levels.entries())
          if (index) expect(level - levels[index - 1], levels.join()).toBeLessThanOrEqual(1);
      }
  });
