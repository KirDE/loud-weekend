import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { db } from "./support/db.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import {
  catalogueContextMatches,
  decodeRecipeCatalogueContext,
  readRecipeCatalogueContext,
} from "../lib/ingestion/recipes/catalogue-context.ts";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";
import type { FestivalCandidate } from "../lib/ingestion/types.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

async function fixture(t: TestContext, city: string | null) {
  const slug = "candidate-city-" + randomUUID().replaceAll("-", "");
  const sourceUrl = "https://" + slug + ".example.test/";
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Synthetic Festival",
      country: "Germany",
      countryCode: "DE",
      officialUrl: sourceUrl,
      city,
      genres: [],
    },
  });
  t.after(() => db.festival.delete({ where: { id: festival.id } }));
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      recordState: "CURRENT",
      startDate: new Date("2027-07-07"),
      endDate: new Date("2027-07-10"),
      status: "PARTIAL",
      completeness: "PARTIAL",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(0),
    },
  });
  const archived = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2026,
      recordState: "ARCHIVED",
      status: "PARTIAL",
      completeness: "PARTIAL",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(0),
    },
  });
  const candidate = (city?: string): FestivalCandidate => {
    const observedAt = new Date().toISOString();
    return {
      schemaVersion: 1,
      festivalSlug: slug,
      sourceUrl,
      fetchedAt: observedAt,
      evidence: city === undefined ? [] : [{ field: "city", sourceUrl, observedAt }],
      warnings: [],
      observedEditionYears: [edition.year],
      ...(city === undefined ? {} : { city }),
    };
  };
  return { festival, edition, archived, candidate };
}

test("V5 pins the exact series city for a current edition without altering historical contexts", async (t) => {
  const f = await fixture(t, "Old Town");
  const v3 = await readRecipeCatalogueContext(databaseOf(db), f.edition.id);
  const v4 = await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 4);
  const v5 = await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 5);
  const { organizerPublicationId: _publication, ...v2Fields } = v3;
  const v2 = { ...v2Fields, version: 2 as const };
  const v1 = { ...v2, version: 1 as const };
  const { tickets: _tickets, ...v3Fields } = v4;
  assert.deepEqual(v3, { ...v3Fields, version: 3 });
  assert.deepEqual(v5, { ...v4, version: 5, city: "Old Town" });
  assert.equal(Object.hasOwn(v4, "city"), false);
  for (const context of [v1, v2, v3, v4, v5])
    assert.deepEqual(decodeRecipeCatalogueContext(context, f.edition.id), context);
  assert.equal(decodeRecipeCatalogueContext(v5, f.archived.id), null);
  assert.equal(decodeRecipeCatalogueContext({ ...v4, city: v5.city }, f.edition.id), null);
  assert.equal(decodeRecipeCatalogueContext({ ...v4, version: 5 }, f.edition.id), null);
  assert.equal(catalogueContextMatches(v3, v2), true);
  assert.equal(catalogueContextMatches(v5, v4), false);
  await assert.rejects(
    readRecipeCatalogueContext(databaseOf(db), f.archived.id, 5),
    /edition is not current/,
  );

  const digest = jsonDigest(v4);
  await db.festival.update({ where: { id: f.festival.id }, data: { city: "Edited Town" } });
  const reread = (version: 3 | 4 | 5) =>
    readRecipeCatalogueContext(databaseOf(db), f.edition.id, version);
  const currentV4 = await reread(4);
  const currentV5 = await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 5);
  assert.equal(jsonDigest(currentV4), digest);
  assert.equal(catalogueContextMatches(currentV4, v4), true);
  assert.equal(currentV5.city, "Edited Town");
  assert.equal(catalogueContextMatches(currentV5, v5), false);
  assert.deepEqual(
    await databaseOf(db).transaction((tx) =>
      planProgramCandidate(tx, v5, f.candidate("Proposed Town")),
    ),
    { status: "blocked", reason: "catalogueChanged" },
  );
  assert.equal(
    (await databaseOf(db).transaction((tx) => planProgramCandidate(tx, v4, f.candidate()))).status,
    "planned",
  );
});

for (const city of ["Old Town", null]) {
  test(
    "whole-candidate city planning uses the pinned " + (city ?? "null") + " baseline",
    async (t) => {
      const f = await fixture(t, city);
      const v4 = await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 4);
      const v5 = await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 5);
      assert.equal(v5.city, city);
      const unchanged = await databaseOf(db).transaction((tx) =>
        planProgramCandidate(tx, v5, f.candidate(city ?? undefined)),
      );
      assert(unchanged.status === "planned");
      assert.deepEqual(unchanged.result.changes, []);
      assert.deepEqual(unchanged.result.reviewReasons, []);
      assert.deepEqual(
        await databaseOf(db).transaction((tx) =>
          planProgramCandidate(tx, v4, f.candidate("Proposed Town")),
        ),
        { status: "blocked", reason: "missingBaseline" },
      );
      const result = await databaseOf(db).transaction((tx) =>
        planProgramCandidate(tx, v5, f.candidate("Proposed Town")),
      );
      assert(result.status === "planned");
      assert.deepEqual(
        result.result.changes.map(({ field, before, after, reviewRequired }) => ({
          field,
          before,
          after,
          reviewRequired,
        })),
        [
          {
            field: "city",
            before: city ?? undefined,
            after: "Proposed Town",
            reviewRequired: true,
          },
        ],
      );
      assert.equal(result.result.publishable, false);
      assert.deepEqual(result.result.reviewReasons, [
        "The festival city is shared across editions and requires protected review",
      ]);
      assert.deepEqual(await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 5), v5);
    },
  );
}
