import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { databaseOf } from "../../lib/database.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { publishAgentEditionFacts } from "../../lib/catalog/publication.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";
import { hydrated } from "../support/hydrated.mjs";

const festivalSlug = "venue-fixture";
const sourceUrl = "https://venue-fixture.example/about";
const countryCode = "CZ";
const edition = 2027;
const labels = {
  en: "Organizer-confirmed venue",
  de: "Vom Veranstalter bestätigter Ort",
  ru: "Место подтверждено организатором",
};

test("the public map shows only an approved venue of the selected edition", async ({ browser }) => {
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
      select: { id: true, editions: { select: { id: true } } },
    });
    festivalId = festival.id;
    const venue = { name: "Fixture Fortress", latitude: 50.25, longitude: 15.75 };
    const record = {
      editionId: festival.editions[0].id,
      festivalSlug,
      editionYear: edition,
      city: "Jaroměř",
      countryCode,
      organizerHost: "venue-fixture.example",
      sourceUrl,
      checkedOn: "2026-11-01",
      facts: [venue],
    };
    const approve = (value) =>
      databaseOf(db).transaction((tx) =>
        publishAgentEditionFacts(tx, {
          sourceId: `venue:${randomUUID()}`,
          kind: "venue",
          value,
          evidence: {},
        }),
      );

    const venueInMapList = async (page, lang) => {
      await chooseLanguage(page, lang);
      await page.goto("/planner/calendar/");
      const show = page.locator(".festivalLocationMap > button");
      await hydrated(show);
      await show.click();
      const list = page.locator(".mapTextList");
      await list.locator("summary").click();
      return list
        .locator("li")
        .filter({ has: page.getByRole("link", { name: /^Venue fixture/ }) })
        .last();
    };

    const eventPlace = async (page, lang, path = "") => {
      await page.goto(`/festivals/${festivalSlug}/${path}`);
      const event = JSON.parse(
        await page.locator('script[type="application/ld+json"]').textContent(),
      );
      expect(event["@type"]).toBe("MusicEvent");
      return event.location;
    };

    await expect(approve({ ...record, city: "Other City" })).rejects.toThrow(
      /exact catalogue edition/,
    );
    const before = await browser.newPage({ viewport: { width: 320, height: 844 } });
    try {
      await expect(await venueInMapList(before, "en")).toContainText("Approximate location");
      expect((await eventPlace(before, "en", `${edition}/`)).geo).toBeUndefined();
    } finally {
      await before.close();
    }
    expect((await approve(record)).fields).toEqual(["venue"]);
    expect(await approve(record), "an unchanged venue is not a publication").toBeNull();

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
