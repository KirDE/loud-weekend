import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "empty-roster-fixture";
const name = "Empty Roster Fest";
let editionId;

test.beforeAll(async () => {
  const festival = await db.festival.create({
    data: {
      slug,
      name,
      country: "Testland",
      countryCode: "DE",
      officialUrl: "https://empty-roster.example.test/",
      genres: [],
      editions: {
        create: {
          year: 2027,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-12-01"),
        },
      },
    },
    include: { editions: true },
  });
  editionId = festival.editions[0].id;
});
test.afterEach(() => db.lineupEntry.deleteMany({ where: { editionId } }));
test.afterAll(async () => {
  await db.festival.deleteMany({ where: { slug } });
  await db.$disconnect();
});

const locales = {
  en: {
    unlisted: "No artists listed",
    empty: `No artists are listed for ${name} yet.`,
    only: "Also select a festival with listed artists",
    mixed: "only artists from your other selected festivals",
    deselected: "All artists are deselected.",
    choose: "Choose artists",
    count: "0 artists",
  },
  de: {
    unlisted: "Keine Künstler gelistet",
    empty: `Für ${name} sind noch keine Künstler gelistet.`,
    only: "Wähle zusätzlich ein Festival mit gelisteten Künstlern",
    mixed: "nur Künstler deiner anderen ausgewählten Festivals",
    deselected: "Alle Künstler sind abgewählt.",
    choose: "Künstler auswählen",
    count: "0 Künstler",
  },
  ru: {
    unlisted: "Артисты не указаны",
    empty: `${name}: артисты пока не указаны.`,
    only: "выберите ещё и фестиваль с указанными артистами",
    mixed: "только артисты остальных выбранных фестивалей",
    deselected: "Все артисты исключены.",
    choose: "Выбрать артистов",
    count: "0 артистов",
  },
};

for (const [language, copy] of Object.entries(locales)) {
  test(`festival without listed artists is explained alone, mixed and restored (${language})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await chooseLanguage(page, language);
    await page.goto("/planner/playlist/");
    const section = page
      .locator(".plannerSection")
      .filter({ has: page.locator(".playlistFestivalGrid") });
    const festival = section.getByRole("checkbox", {
      name: `${name} — ${copy.unlisted}`,
      exact: true,
    });
    const notice = section.getByRole("status").first();
    const picker = section.locator(".playlistArtistPicker");
    const exported = section.locator('a[download="loud-weekend-playlist-artists.txt"]');

    await expect(festival).toBeEnabled();
    await expect(notice).toHaveText("");
    await festival.press("Space");
    await expect(festival).toBeChecked();
    await expect(notice).toContainText(copy.empty);
    await expect(notice).toContainText(copy.only);
    await expect(section.locator(".sectionHeading")).toContainText(copy.count);
    await expect(picker).toHaveCount(0);

    // Synthetic West shares its whole lineup with Synthetic Fest, so it is not an empty festival.
    for (const listed of ["Synthetic Fest", "Synthetic West"])
      await section.getByRole("checkbox", { name: listed, exact: true }).click();
    await expect(notice).toContainText(copy.empty);
    await expect(notice).toContainText(copy.mixed);
    await expect(notice).not.toContainText(copy.only);
    await expect(notice).not.toContainText("Synthetic");
    await expect(exported).toHaveAttribute("href", /,Sample%20Artist%0ASecond%20Artist$/);

    await picker.getByText(copy.choose, { exact: true }).click();
    await expect(picker.getByRole("checkbox")).toHaveCount(2);
    for (const artist of ["Sample Artist", "Second Artist"])
      await picker.getByRole("checkbox", { name: artist }).click();
    await expect(notice).toContainText(copy.deselected);
    await expect(exported).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );

    await page.reload();
    await expect(festival).toBeChecked();
    await expect(notice).toContainText(copy.empty);
    await expect(notice).toContainText(copy.deselected);
    await picker.getByText(copy.choose, { exact: true }).click();
    await picker.getByRole("checkbox", { name: "Sample Artist" }).click();
    await expect(notice).not.toContainText(copy.deselected);
    await expect(exported).toHaveAttribute("href", /,Sample%20Artist$/);

    const { id: artistId } = await db.artist.findUniqueOrThrow({
      where: { slug: "second-artist" },
    });
    await db.lineupEntry.create({ data: { editionId, artistId, billing: "LINEUP", position: 0 } });
    await page.reload();
    await expect(section.getByRole("checkbox", { name, exact: true })).toBeChecked();
    await expect(notice).toHaveText("");
  });
}
