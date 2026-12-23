import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

const festivalSlug = "venue-fixture";
const sourceUrl = "https://venue-fixture.example/about";
const countryCode = "CZ";
const edition = 2027;
const labels = {
  en: "Organizer-confirmed venue",
  de: "Vom Veranstalter bestätigter Ort",
  ru: "Место подтверждено организатором",
};

test("the public map shows only persisted venue evidence for the selected edition", async ({
  browser,
}) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  let festivalId;
  try {
    const festival = await db.festival.create({
      data: {
        slug: festivalSlug,
        name: "Venue fixture",
        officialUrl: sourceUrl,
        city: "Jaroměř",
        countryCode,
        country: "Czechia",
        latitude: 50,
        longitude: 15,
        genres: [],
        catalogOrder: 9000,
        editions: {
          create: {
            year: edition,
            startDate: new Date("2027-08-06T00:00:00Z"),
            status: "PARTIAL",
            ticketStatus: "UNKNOWN",
            recordState: "CURRENT",
            completeness: "TBA",
            sourceUpdatedAt: new Date(),
          },
        },
      },
      select: { id: true },
    });
    festivalId = festival.id;

    const venueInMapList = async (page, lang) => {
      await page.goto(`/${lang}/planner/`);
      const list = page.locator(".mapTextList");
      await list.locator("summary").click();
      return list
        .locator("li")
        .filter({ has: page.getByRole("link", { name: /^Venue fixture/ }) })
        .last();
    };

    const eventPlace = async (page, lang, path = "") => {
      await page.goto(`/${lang}/festivals/${festivalSlug}/${path}`);
      const event = JSON.parse(
        await page.locator('script[type="application/ld+json"]').textContent(),
      );
      expect(event["@type"]).toBe("MusicEvent");
      return event.location;
    };

    const before = await browser.newPage({ viewport: { width: 320, height: 844 } });
    try {
      await expect(await venueInMapList(before, "en")).toContainText("Approximate location");
      expect((await eventPlace(before, "en", `${edition}/`)).geo).toBeUndefined();
    } finally {
      await before.close();
    }
    const venue = { name: "Fixture Fortress", latitude: 50.25, longitude: 15.75 };
    await db.editionVenue.create({
      data: {
        ...venue,
        edition: { connect: { festivalId_year: { festivalId, year: edition } } },
        editionYear: edition,
        countryCode,
        city: "Jaroměř",
        organizerHost: "venue-fixture.example",
        sourceUrl,
        checkedOn: new Date("2026-11-01"),
      },
    });

    for (const [lang, confirmed] of Object.entries(labels)) {
      const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
      try {
        const location = await venueInMapList(page, lang);
        await expect(location).toContainText(`${venue.name} · ${confirmed}`);
        const place = {
          name: venue.name,
          geo: {
            "@type": "GeoCoordinates",
            latitude: venue.latitude,
            longitude: venue.longitude,
          },
        };
        expect(await eventPlace(page, lang)).toMatchObject(place);
        expect(await eventPlace(page, lang, `${edition}/`)).toMatchObject(place);
      } finally {
        await page.close();
      }
    }
    await db.festivalEdition.updateMany({ where: { festivalId }, data: { year: edition + 1 } });
    const changed = await browser.newPage({ viewport: { width: 320, height: 844 } });
    try {
      const location = await venueInMapList(changed, "en");
      await expect(location).toContainText("Approximate location");
      await expect(location).not.toContainText(venue.name);
      expect((await eventPlace(changed, "en", `${edition + 1}/`)).geo).toBeUndefined();
    } finally {
      await changed.close();
    }
  } finally {
    if (festivalId) await db.festival.delete({ where: { id: festivalId } });
    await db.$disconnect();
  }
});
