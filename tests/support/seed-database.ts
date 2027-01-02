import "dotenv/config";
import { databaseOf } from "../../lib/database.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./disposable-db.ts";
import { seedCatalog } from "./seed-catalog.ts";
import { logoFixture } from "./logo-fixtures.ts";
import { saveFestivalLogo } from "../../lib/catalog/logo-assets.ts";
import { catalogSeed, festival, artist } from "./catalog.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const fixtures = [
  festival,
  {
    ...festival,
    slug: "synthetic-alpine",
    name: "Synthetic Alpine",
    country: "Austria",
    countryCode: "AT",
    coordinates: { latitude: 47, longitude: 14 },
  },
  {
    ...festival,
    slug: "synthetic-west",
    name: "Synthetic West",
    country: "France",
    countryCode: "FR",
    coordinates: { latitude: 48, longitude: 2 },
  },
  {
    ...festival,
    slug: "synthetic-south",
    name: "Synthetic South",
    country: "Spain",
    countryCode: "ES",
    coordinates: { latitude: 40, longitude: -3 },
  },
];
try {
  // Remove historical data inserted by migrations and previous test runs.
  // The guard above restricts this reset to a local disposable database.
  await db.festivalSource.deleteMany();
  await db.festival.deleteMany();
  await db.artist.deleteMany();
  await seedCatalog(db, {
    ...catalogSeed,
    festivals: fixtures,
    artists: [
      artist,
      {
        ...artist,
        name: "Second Artist",
        slug: "second-artist",
        aliases: ["Fixture Stage Name"],
        recentSetlists: [],
      },
    ],
    editions: fixtures.map((row) => ({
      ...row,
      lineup: row.slug === festival.slug ? ["Second Artist"] : [],
      editionYear: 2027,
      recordState: "current",
      completeness: "complete",
      provenance: [],
    })),
  });
  // Only this festival has a logo. No other test deletes an image of this colour.
  const logo = await logoFixture("image/png", "#445566");
  await saveFestivalLogo(databaseOf(db), festival.slug, logo.bytes, logo.mimeType);
} finally {
  await db.$disconnect();
}
