import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

const sourceUrl = "https://festival.example.test/2027/by-day";
const namesakeSlug = "cancelled-sample-artist-namesake";
const day = (date) => new Date(`${date}T00:00:00Z`);
let edition;
let archive;

test.beforeAll(async () => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  try {
    edition = await db.festivalEdition.findFirstOrThrow({
      where: { year: 2027, festival: { slug: "synthetic-fest" } },
    });
    archive = await db.festivalEdition.create({
      data: {
        festivalId: edition.festivalId,
        year: 2026,
        status: "TBA",
        ticketStatus: "UNKNOWN",
        recordState: "ARCHIVED",
        completeness: "TBA",
        sourceUpdatedAt: day("2026-10-01"),
        snapshotAt: day("2026-10-01"),
      },
    });
    const artist = await db.artist.findUniqueOrThrow({ where: { slug: "sample-artist" } });
    await db.editionLineupDayAllocation.create({
      data: {
        editionId: edition.id,
        artistId: artist.id,
        dates: [day("2027-06-11")],
        status: "CANCELLED",
        startDate: edition.startDate,
        endDate: edition.endDate,
        sourceUrl,
        observedAt: day("2026-10-02"),
      },
    });
    await db.artist.create({
      data: {
        slug: namesakeSlug,
        name: artist.name,
        identityState: "UNRESOLVED",
        recentSetlists: [],
        freshness: {},
        appearances: {
          create: { editionId: edition.id, billing: "LINEUP", position: 900, status: "CANCELLED" },
        },
        lineupDays: {
          create: {
            editionId: edition.id,
            dates: [day("2027-06-12")],
            status: "CANCELLED",
            startDate: edition.startDate,
            endDate: edition.endDate,
            sourceUrl,
            observedAt: day("2026-10-02"),
          },
        },
      },
    });
  } finally {
    await db.$disconnect();
  }
});

test.afterAll(async () => {
  if (!edition) return;
  const db = createPrismaClient();
  try {
    await db.editionLineupDayAllocation.deleteMany({ where: { editionId: edition.id, sourceUrl } });
    await db.lineupEntry.deleteMany({
      where: { editionId: edition.id, artist: { slug: namesakeSlug } },
    });
    await db.artist.deleteMany({ where: { slug: namesakeSlug } });
    if (archive) await db.festivalEdition.delete({ where: { id: archive.id } });
  } finally {
    await db.$disconnect();
  }
});

for (const [language, labels] of Object.entries({
  en: ["Lineup by day", "Show lineup day", "Day not announced", "Cancelled"],
  de: ["Line-up nach Tagen", "Line-up-Tag anzeigen", "Tag nicht angekündigt", "Abgesagt"],
  ru: ["Лайнап по дням", "День выступления", "День не объявлен", "Отменено"],
})) {
  test(`${language} shows verified days independently of a timetable at 320px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await chooseLanguage(page, language);
    await page.addInitScript(() => {
      const planner = { favoriteArtists: ["artist:sample-artist"] };
      localStorage.setItem("festival-radar-planner-v1", JSON.stringify(planner));
    });
    const panel = page.getByRole("region", { name: labels[0] });
    const filter = page.getByRole("combobox", { name: labels[1] });
    const dayOf = (date) =>
      new Intl.DateTimeFormat(language, { dateStyle: "full", timeZone: "UTC" }).format(day(date));
    const inDay = (date) =>
      panel.locator("section").filter({
        has: page.getByRole("heading", { name: dayOf(date), exact: true }),
      });
    for (const path of ["/festivals/synthetic-fest/", "/festivals/synthetic-fest/2027/"]) {
      await page.goto(path);
      // The whole bill comes first, and the page has no timetable.
      await expect(page.locator(".headlinerGrid a")).toHaveText(`Sample Artist — ${labels[3]}`);
      await expect(page.locator(".lineupGrid a")).toHaveText(["Second Artist"]);
      await expect(page.locator(".savedActs a")).toHaveText(`Sample Artist — ${labels[3]}`);
      await expect(page.locator(".lineupHeading > span")).toContainText(/(^|\D)1(\D|$)/);
      await expect(panel).toHaveCount(0);
      await expect(page.locator("#timetable")).toHaveCount(0);
      // Attendance waits for the saved plan, so the page answers from here on.
      await expect(page.locator(".pageActions select")).toBeEnabled();

      await filter.selectOption({ label: labels[0] });
      await expect(panel.getByRole("heading")).toHaveText([
        dayOf("2027-06-11"),
        dayOf("2027-06-12"),
        labels[2],
      ]);
      await expect(panel.getByText(labels[3], { exact: false })).toHaveCount(2);
      await expect(panel.locator(`a[href="${sourceUrl}"]`)).toHaveCount(1);
      // Two acts share the name. Each day links to the act that it means.
      await expect(
        inDay("2027-06-12").getByRole("link", { name: "Sample Artist" }),
      ).toHaveAttribute("href", `/artists/${namesakeSlug}/`);
      await expect(
        inDay("2027-06-11").getByRole("link", { name: "Sample Artist" }),
      ).toHaveAttribute("href", "/artists/sample-artist/");
      // Only one of them is a headliner.
      await expect(inDay("2027-06-11").locator(".headlinerGrid a")).toHaveCount(1);
      await expect(inDay("2027-06-12").locator(".headlinerGrid a")).toHaveCount(0);
      await expect(inDay("2027-06-12").locator(".lineupGrid a")).toHaveCount(1);
      await expect(panel.getByRole("link", { name: "Second Artist" })).toBeVisible();

      await filter.focus();
      await filter.press("ArrowDown");
      await expect(filter).toHaveValue("2027-06-11");
      await expect(panel.getByRole("heading")).toHaveText([dayOf("2027-06-11")]);
      await expect(panel.getByRole("link", { name: "Second Artist" })).toHaveCount(0);
      await filter.selectOption("unassigned");
      await expect(panel.getByRole("link", { name: "Sample Artist" })).toHaveCount(0);
      await expect(panel.getByRole("link", { name: "Second Artist" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
      await filter.selectOption("");
      await expect(panel).toHaveCount(0);
    }

    await page.goto("/festivals/synthetic-fest/2026/");
    await expect(
      page.getByRole("heading", { level: 1, name: /Synthetic Fest 2026/ }),
    ).toBeVisible();
    await expect(panel).toHaveCount(0);

    await page.goto("/artists/sample-artist/");
    await expect(page.locator('.appearances a[href*="/synthetic-fest/"] strong')).toHaveText(
      `Synthetic Fest — ${labels[3]}`,
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  });
}
