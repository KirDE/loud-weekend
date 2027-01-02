import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";
import { hydrated } from "../support/hydrated.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const city = "Fixture City";
// Earlier than every seeded edition, so no other festival is in these months.
const january = {
  slug: "calendar-links-january",
  name: "Calendar Fixture With A Deliberately Long Festival Name",
  startDate: new Date("2027-01-08"),
  endDate: new Date("2027-01-10"),
};
const overlap = {
  slug: "calendar-links-overlap",
  name: "Calendar Overlap",
  startDate: new Date("2027-01-30"),
  endDate: new Date("2027-02-02"),
};
const slugs = [january.slug, overlap.slug];
const copy = {
  en: {
    calendar: "Festival calendar",
    previous: "Previous month",
    next: "Next month",
    empty: "No confirmed dates in this month yet.",
    download: "Download full festival calendar",
  },
  de: {
    calendar: "Festivalkalender",
    previous: "Vorheriger Monat",
    next: "Nächster Monat",
    empty: "Für diesen Monat gibt es noch keine bestätigten Termine.",
    download: "Vollständigen Festivalkalender herunterladen",
  },
  ru: {
    calendar: "Календарь фестивалей",
    previous: "Предыдущий месяц",
    next: "Следующий месяц",
    empty: "На этот месяц пока нет подтверждённых дат.",
    download: "Скачать полный календарь фестивалей",
  },
};

test.beforeAll(async () => {
  await db.festival.deleteMany({ where: { slug: { in: slugs } } });
  for (const { slug, name, startDate, endDate } of [january, overlap]) {
    await db.festival.create({
      data: {
        slug,
        name,
        country: "Testland",
        countryCode: "DE",
        city,
        officialUrl: `https://${slug}.example.test/`,
        genres: [],
        editions: {
          create: {
            year: 2027,
            recordState: "CURRENT",
            status: "CONFIRMED",
            ticketStatus: "UNKNOWN",
            completeness: "COMPLETE",
            sourceUpdatedAt: new Date(),
            startDate,
            endDate,
          },
        },
      },
    });
  }
});

test.afterAll(async () => {
  await db.festival.deleteMany({ where: { slug: { in: slugs } } });
  await db.$disconnect();
});

for (const [language, t] of Object.entries(copy)) {
  test(`every calendar entry is a list item with one edition link (${language})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await chooseLanguage(page, language);
    await page.goto("/planner/calendar/");
    const calendar = page.getByRole("region", { name: t.calendar, exact: true });
    await hydrated(calendar.getByRole("button").first());
    const items = calendar.getByRole("listitem");
    const links = calendar.getByRole("link");
    const download = calendar.getByRole("link", { name: t.download, exact: true });
    const next = calendar.getByRole("button", { name: t.next });
    const previous = calendar.getByRole("button", { name: t.previous });
    const expectEntries = async (entries) => {
      await expect(items).toHaveCount(entries.length);
      await expect(links).toHaveCount(entries.length + 1);
      await expect(download).toBeVisible();
      for (const [index, [day, { slug, name }]] of entries.entries()) {
        const link = items.nth(index).getByRole("link");
        await expect(link).toHaveCount(1);
        await expect(link).toHaveAttribute("href", `/festivals/${slug}/2027/`);
        await expect(link).toHaveAccessibleName(new RegExp(`^${day} ?${name} .*2027.* · ${city}$`));
      }
    };
    const expectFullCardTargets = async () => {
      const targets = await items.evaluateAll((cards) =>
        cards.map((card) => {
          card.scrollIntoView({ block: "center" });
          const { left, top, right, bottom } = card.getBoundingClientRect();
          return [
            [left + 1, top + 1],
            [right - 1, bottom - 1],
          ].map(([x, y]) => document.elementFromPoint(x, y)?.closest("a") === card.firstChild);
        }),
      );
      expect(targets).toEqual([
        [true, true],
        [true, true],
      ]);
    };

    // The calendar opens with the next festival, which depends on the day of the run.
    while (!(await items.filter({ hasText: january.name }).count())) await previous.click();
    await expectEntries([
      [8, january],
      [30, overlap],
    ]);
    await expectFullCardTargets();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    // Side by side, the shorter card stretches to the height of the longer one.
    await page.setViewportSize({ width: 1280, height: 844 });
    await expectFullCardTargets();
    await page.setViewportSize({ width: 320, height: 844 });

    await next.press("Enter");
    await expectEntries([[1, overlap]]);
    await next.press("Enter");
    await expectEntries([]);
    await expect(calendar.getByRole("list")).toHaveCount(0);
    await expect(calendar.getByText(t.empty, { exact: true })).toBeVisible();
    await next.press("Tab");
    await expect(download).toBeFocused();

    await previous.press("Enter");
    await expectEntries([[1, overlap]]);
    await previous.press("Enter");
    await next.focus();
    for (const index of [0, 1]) {
      await page.keyboard.press("Tab");
      const link = items.nth(index).getByRole("link");
      await expect(link).toBeFocused();
      await expect(link).toHaveCSS("outline-style", "solid");
    }
    await page.keyboard.press("Enter");
    await page.waitForURL(`**/festivals/${overlap.slug}/2027/`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(overlap.name);
  });
}
