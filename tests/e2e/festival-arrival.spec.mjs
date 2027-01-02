import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

const headings = {
  en: "Venue and arrival",
  de: "Veranstaltungsort und Anreise",
  ru: "Место проведения и проезд",
};

const mapLabels = {
  en: { venue: "Find the venue on OpenStreetMap", city: "Find the city on OpenStreetMap" },
  de: { venue: "Festivalgelände auf OpenStreetMap suchen", city: "Stadt auf OpenStreetMap suchen" },
  ru: { venue: "Найти площадку на OpenStreetMap", city: "Найти город на OpenStreetMap" },
};

test("arrival details come from reviewed rows for the exact edition and organizer", async ({
  browser,
}) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const slug = "browser-arrival-fixture";
  const officialUrl = "https://www.arrival.example.test/";
  const review = {
    festivalSlug: slug,
    editionYear: 2030,
    countryCode: "DE",
    organizerHost: "arrival.example.test",
    facts: [
      {
        kind: "railShuttle",
        description: {
          en: "Coach from Central Station",
          de: "Bus ab Hauptbahnhof",
          ru: "Автобус от вокзала",
        },
        sourceUrl: officialUrl + "reviewed-travel/2030",
        checkedOn: "2026-11-23",
      },
    ],
  };
  const [fact] = review.facts;
  const edition = {
    status: "TBA",
    ticketStatus: "UNKNOWN",
    completeness: "TBA",
    sourceUpdatedAt: new Date(),
  };
  let festivalId;
  try {
    const festival = await db.festival.create({
      data: {
        slug,
        name: "Arrival fixture",
        country: "Germany",
        city: "Fixture City",
        countryCode: "DE",
        officialUrl,
        genres: [],
        catalogOrder: 9100,
        editions: {
          create: [
            { ...edition, year: 2030, recordState: "CURRENT" },
            { ...edition, year: 2029, recordState: "ARCHIVED" },
          ],
        },
      },
    });
    festivalId = festival.id;
    const editionRow = await db.festivalEdition.findUniqueOrThrow({
      where: { festivalId_year: { festivalId, year: 2030 } },
    });
    // This test isolates the generic public projection from importer code.
    await db.editionArrivalFact.create({
      data: {
        editionId: editionRow.id,
        editionYear: review.editionYear,
        countryCode: review.countryCode,
        organizerHost: review.organizerHost,
        kind: fact.kind,
        descriptionEn: fact.description.en,
        descriptionDe: fact.description.de,
        descriptionRu: fact.description.ru,
        sourceUrl: fact.sourceUrl,
        checkedOn: new Date(fact.checkedOn),
      },
    });

    for (const [locale, heading] of Object.entries(headings)) {
      const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
      try {
        const page = await context.newPage();
        await chooseLanguage(page, locale);
        await page.goto(`/festivals/${slug}/`);
        const panel = page.getByRole("region", { name: heading });
        await expect(panel.locator("dd")).toHaveCount(1);
        const cityMap = page.getByRole("link", { name: mapLabels[locale].city });
        await expect(cityMap).toHaveAttribute(
          "href",
          "https://www.openstreetmap.org/search?query=Fixture%20City%2C%20Germany",
        );
        await expect(page.getByRole("link", { name: mapLabels[locale].venue })).toHaveCount(0);
        await expect(page.locator('a[href*="google.com/maps/dir/"]')).toHaveCount(0);
        await expect(panel.getByText(fact.description[locale], { exact: false })).toBeVisible();
        await expect(panel.locator(`time[datetime="${fact.checkedOn}"]`)).toBeVisible();
        await expect(panel.locator(`a[href="${fact.sourceUrl}"]`)).toHaveAttribute(
          "rel",
          "noreferrer",
        );
        await expect
          .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
          .toBeLessThanOrEqual(320);
        await page.goto(`/festivals/${slug}/2030/`);
        await expect(panel.locator("dd")).toHaveCount(1);
        await page.goto(`/festivals/${slug}/2029/`);
        await expect(panel).toHaveCount(0);
      } finally {
        await context.close();
      }
    }

    const address = "Fixture Grounds, Gate 2 & 3, Fixture City, Germany";
    await db.editionArrivalFact.createMany({
      data: ["parking", "station", "venue"].map((kind) => ({
        editionId: editionRow.id,
        editionYear: review.editionYear,
        countryCode: review.countryCode,
        organizerHost: review.organizerHost,
        kind,
        descriptionEn: kind === "venue" ? address : `Fixture ${kind}`,
        descriptionDe: "Testgelände, Tor 2 und 3",
        descriptionRu: "Тестовая площадка, вход 2 и 3",
        sourceUrl: fact.sourceUrl,
        checkedOn: new Date(fact.checkedOn),
      })),
    });

    const page = await browser.newPage();
    try {
      await page.goto(`/festivals/${slug}/`);
      await expect(page.getByRole("region", { name: headings.en }).locator("dt")).toHaveText([
        "Festival venue",
        "Nearest station",
        "Shuttles from railway stations",
        "Parking",
      ]);
      const venueMap = page.getByRole("link", { name: mapLabels.en.venue });
      await expect(venueMap).toHaveAttribute(
        "href",
        `https://www.openstreetmap.org/search?query=${encodeURIComponent(address)}`,
      );
      await expect(venueMap).toHaveAttribute("rel", "noreferrer");
      await expect(page.getByRole("link", { name: mapLabels.en.city })).toHaveCount(0);

      await db.editionVenue.create({
        data: {
          editionId: editionRow.id,
          editionYear: review.editionYear,
          countryCode: review.countryCode,
          organizerHost: review.organizerHost,
          city: "Fixture City",
          name: "Fixture Grounds",
          latitude: 50.123,
          longitude: 8.456,
          sourceUrl: fact.sourceUrl,
          checkedOn: new Date(fact.checkedOn),
        },
      });
      await page.reload();
      await expect(venueMap).toHaveAttribute(
        "href",
        "https://www.openstreetmap.org/?mlat=50.123&mlon=8.456#map=17/50.123/8.456",
      );
      const presetRoute = page.locator('a[href*="google.com/maps/dir/"]');
      for (const [locale, label] of [
        ["de", "Route ab Berlin, Deutschland"],
        ["ru", "Маршрут из Берлина, Германия"],
        ["en", "Directions from Berlin, Germany"],
      ]) {
        await page.locator(".languagePicker select").selectOption(locale);
        await expect(presetRoute).toContainText(label);
      }

      for (const locale of ["en", "de", "ru"])
        for (const width of [320, 1280]) {
          const device = await browser.newContext({ viewport: { width, height: 900 } });
          try {
            await device.addInitScript(() =>
              localStorage.setItem(
                "festival-radar-planner-v1",
                JSON.stringify({
                  savedFilters: {
                    customOrigin: {
                      name: "Chosen origin",
                      countryCode: "DE",
                      latitude: 52.1,
                      longitude: 13.2,
                    },
                  },
                }),
              ),
            );
            const routePage = await device.newPage();
            await chooseLanguage(routePage, locale);
            await routePage.goto(`/festivals/${slug}/2030/`);
            const link = routePage.locator('a[href*="google.com/maps/dir/"]');
            await expect(link).toContainText("Chosen origin");
            const destination = new URL(await link.getAttribute("href"));
            expect(destination.searchParams.get("origin")).toBe("52.1,13.2");
            expect(destination.searchParams.get("destination")).toBe("50.123,8.456");
            await expect(link).toHaveAttribute("rel", "noreferrer");
            await link.focus();
            await expect(link).toBeFocused();
            expect(
              await routePage.evaluate(() => document.documentElement.scrollWidth),
            ).toBeLessThanOrEqual(width);
            await routePage.reload();
            await expect(link).toContainText("Chosen origin");
          } finally {
            await device.close();
          }
        }
      await db.festival.update({
        where: { id: festivalId },
        data: { officialUrl: "https://new.example.test/" },
      });
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "Arrival fixture", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("region", { name: headings.en }).locator("dd")).toHaveCount(0);
      await expect(venueMap).toHaveCount(0);
      await expect(page.locator('a[href*="google.com/maps/dir/"]')).toHaveCount(0);
      await expect(page.getByRole("link", { name: mapLabels.en.city })).toBeVisible();

      await db.festival.update({ where: { id: festivalId }, data: { officialUrl } });
      await db.festivalEdition.update({
        where: { festivalId_year: { festivalId, year: 2030 } },
        data: { year: 2032 },
      });
      await page.reload();
      await expect(page.getByRole("region", { name: headings.en }).locator("dd")).toHaveCount(0);
      await expect(venueMap).toHaveCount(0);
      await expect(page.locator('a[href*="google.com/maps/dir/"]')).toHaveCount(0);
      await expect(page.getByRole("link", { name: mapLabels.en.city })).toBeVisible();
    } finally {
      await page.close();
    }
  } finally {
    if (festivalId) await db.festival.delete({ where: { id: festivalId } });
    await db.$disconnect();
  }
});
