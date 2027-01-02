import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { campingDescriptionFields } from "../lib/camping-fields.ts";
import { campingObservation, publishCampingObservation } from "../lib/catalog/camping-import.ts";
import { readCampingFacts } from "../lib/catalog/camping-facts.ts";
import { within } from "../lib/transaction-bridge.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test(
  "migrated amenities retain per-field provenance, qualifiers, no-op replay " +
    "and exact-edition isolation",
  async () => {
    const festival = await db.festival.create({
      data: {
        slug: "amenities-" + randomUUID(),
        name: "Synthetic reviewed amenities",
        city: "Fixture city",
        country: "Fixture country",
        countryCode: "DE",
        genres: [],
        officialUrl: "https://amenities.example.test/",
        catalogOrder: 9000,
        editions: {
          create: {
            year: 2027,
            status: "TBA",
            ticketStatus: "UNKNOWN",
            recordState: "CURRENT",
            completeness: "TBA",
            sourceUpdatedAt: new Date(),
          },
        },
      },
      include: { editions: true },
    });
    try {
      const kinds = await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
      WHERE t.typname='EditionCampingField'`;
      assert.deepEqual(
        new Set(kinds.map((r) => r.enumlabel)),
        new Set([...campingDescriptionFields, "arrival"]),
      );
      const record = campingObservation.parse({
        editionId: festival.editions[0].id,
        festivalSlug: festival.slug,
        editionYear: 2027,
        city: festival.city,
        countryCode: "DE",
        organizerHost: "amenities.example.test",
        sourceUrl: "https://amenities.example.test/conditions",
        checkedOn: "2026-11-29",
        facts: campingDescriptionFields.map((field) => ({
          field,
          description: {
            en: `Reviewed synthetic ${field} conditions; area-specific restrictions apply.`,
            de: `Geprüfte synthetische ${field}-Bedingungen; bereichsspezifische Einschränkungen gelten.`,
            ru: `Проверенные синтетические условия ${field}; действуют ограничения конкретной зоны.`,
          },
        })),
      });
      assert.equal(
        await databaseOf(db).transaction((tx) => publishCampingObservation(tx, record)),
        true,
      );
      assert.equal(
        await databaseOf(db).transaction((tx) => publishCampingObservation(tx, record)),
        false,
      );
      const item = {
        slug: festival.slug,
        editionYear: 2027,
        city: festival.city!,
        countryCode: "DE",
        officialUrl: festival.officialUrl,
      };
      const facts = await readCampingFacts(databaseOf(db), item);
      assert.equal(facts.length, campingDescriptionFields.length);
      assert.ok(
        facts.every((f) => f.sourceUrl === record.sourceUrl && f.checkedOn === record.checkedOn),
      );
      assert.deepEqual(await readCampingFacts(databaseOf(db), { ...item, editionYear: 2028 }), []);
      assert.deepEqual(await readCampingFacts(databaseOf(db), { ...item, city: "Other city" }), []);
      const changed = {
        ...record,
        facts: [
          {
            field: "electricity" as const,
            description: {
              en: "Medical equipment only, at the designated area.",
              de: "Nur medizinische Geräte im ausgewiesenen Bereich.",
              ru: "Только медицинское оборудование в выделенной зоне.",
            },
          },
        ],
      };
      assert.equal(
        await databaseOf(db).transaction((tx) => publishCampingObservation(tx, changed)),
        true,
      );
      const after = await readCampingFacts(databaseOf(db), item);
      assert.equal(after.length, campingDescriptionFields.length);
      assert.deepEqual(
        after.find((f) => f.field === "water"),
        facts.find((f) => f.field === "water"),
      );
      assert.match(
        (after.find((f) => f.field === "electricity") as { description: { en: string } })
          .description.en,
        /Medical equipment only/,
      );
      await assert.rejects(
        databaseOf(db).transaction((tx) =>
          publishCampingObservation(tx, { ...changed, checkedOn: "2026-11-28" }),
        ),
        /more recently reviewed/,
      );
      await assert.rejects(
        databaseOf(db).transaction((tx) =>
          publishCampingObservation(tx, {
            ...changed,
            sourceUrl: "https://foreign.example.test/conditions",
          }),
        ),
        /primary source/,
      );
      const rollback = new Error("Abort synthetic amenity update");
      await assert.rejects(
        db.$transaction(async (tx) => {
          await publishCampingObservation(await within(tx), record);
          throw rollback;
        }),
        rollback,
      );
      assert.deepEqual(await readCampingFacts(databaseOf(db), item), after);
    } finally {
      await db.festival.delete({ where: { id: festival.id } });
    }
  },
);
test.after(async () => {
  await db.$disconnect();
});
