import assert from "node:assert/strict";
import test from "node:test";
import { arrivalObservation, publishArrivalObservation } from "../lib/catalog/arrival-import.ts";
import { storedRows } from "./support/stored-rows.mjs";

const shuttle = {
  kind: "shuttle",
  description: { en: "Paid shuttle", de: "Kostenpflichtiger Shuttle", ru: "Платный шаттл" },
};
const record = {
  editionId: "edition",
  festivalSlug: "fixture",
  editionYear: 2027,
  city: "Fixture City",
  countryCode: "DE",
  organizerHost: "organizer.example",
  sourceUrl: "https://www.organizer.example/arrival",
  checkedOn: "2026-12-20",
  facts: [shuttle],
};
const edition = {
  year: 2027,
  recordState: "CURRENT",
  festival: {
    slug: "fixture",
    city: "Fixture City",
    countryCode: "DE",
    officialUrl: "https://organizer.example/",
  },
};

function store(current = edition) {
  const rows = new Map();
  const database = storedRows({
    FestivalEdition: [current],
    EditionArrivalFact: {
      rows: () => [...rows.values()],
      upsert: async ({ create, update }) => {
        const { kind } = create;
        rows.set(kind, rows.has(kind) ? { ...rows.get(kind), ...update } : create);
      },
    },
  });
  return { ...database, rows };
}

test("arrival facts are stored once, refreshed without a change and never overwritten by an older check", async () => {
  const tx = store();
  assert.equal(await publishArrivalObservation(tx, arrivalObservation.parse(record)), true);
  assert.equal(await publishArrivalObservation(tx, record), false);

  const later = { ...record, checkedOn: "2026-12-22" };
  assert.equal(await publishArrivalObservation(tx, later), false);
  assert.deepEqual(tx.rows.get("shuttle").checkedOn, "2026-12-22");
  await assert.rejects(publishArrivalObservation(tx, record), /more recently reviewed/);

  const description = { ...shuttle.description, de: "Shuttle ab dem Bahnhof" };
  assert.equal(
    await publishArrivalObservation(tx, { ...later, facts: [{ ...shuttle, description }] }),
    true,
  );
  assert.equal(tx.rows.get("shuttle").descriptionDe, description.de);
  assert.equal(tx.rows.size, 1);
});

test("arrival facts need the organizer page and place of the exact current edition", async () => {
  await assert.rejects(
    publishArrivalObservation(null, { ...record, sourceUrl: "https://unrelated.example/" }),
    /primary source/,
  );
  await assert.rejects(
    publishArrivalObservation(null, { ...record, facts: [shuttle, shuttle] }),
    /appear once/,
  );
  for (const current of [
    { ...edition, year: 2026 },
    { ...edition, recordState: "ARCHIVED" },
    { ...edition, festival: { ...edition.festival, city: "Other City" } },
    { ...edition, festival: { ...edition.festival, countryCode: "FR" } },
    { ...edition, festival: { ...edition.festival, slug: "other" } },
    { ...edition, festival: { ...edition.festival, officialUrl: "https://other.example/" } },
  ]) {
    const tx = store(current);
    await assert.rejects(publishArrivalObservation(tx, record), /exact catalogue edition/);
    assert.equal(tx.rows.size, 0);
  }
  for (const fact of [
    { ...shuttle, kind: "helicopter" },
    { ...shuttle, description: { ...shuttle.description, ru: " " } },
    { ...shuttle, distanceKm: 3 },
  ])
    assert.throws(() => arrivalObservation.parse({ ...record, facts: [fact] }));
});
