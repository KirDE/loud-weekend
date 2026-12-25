import assert from "node:assert/strict";
import test from "node:test";
import { publishVenueObservation, venueObservation } from "../lib/catalog/venue-import.ts";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const point = { name: "Fixture Fortress", latitude: 50.25, longitude: 15.75 };
const place = {
  editionId: "edition",
  city: "Town",
  countryCode: "DE",
  organizerHost: "organizer.example",
};
const sourceUrl = "https://www.organizer.example/venue";
const record = {
  ...place,
  festivalSlug: "fixture",
  editionYear: 2027,
  sourceUrl,
  checkedOn: "2026-12-20",
  facts: [point],
};
const outsideMap = [
  { ...point, latitude: 90 },
  { ...point, longitude: 181 },
  { ...point, latitude: "50.25" },
  { ...point, latitude: undefined },
  { ...point, name: " " },
  { ...point, city: "Town" },
];

test("a venue recipe supplies one confirmed point of its exact edition", () => {
  const document = {
    stepId: "entry",
    format: "html",
    observedAt: "2026-12-20T10:00:00.000Z",
    url: sourceUrl,
    body: "<p>Festival 2027: Fixture Fortress, GPS 50.25, 15.75</p>",
  };
  const authority = {
    festivalSlug: "fixture",
    sourceUrl,
    editionYear: 2027,
    allowedFields: ["venue"],
    evidenceAuthority: { venue: { ...place, sha256: "1".repeat(64) } },
  };
  const baseline = { version: 5, editionId: "edition", city: "Town", year: 2027 };
  const verify = ({ facts = [point], witness = facts, ...changes } = {}) =>
    verifyProgramCandidateEvidence(
      { candidate: { status: "parsed", facts } },
      [document],
      { ...authority, ...changes.authority },
      { ...baseline, ...changes.baseline },
      undefined,
      { status: "parsed", value: { status: "parsed", editionYear: 2027, facts: witness } },
    );
  const accepted = verify();
  assert.equal(accepted.status, "verified");
  assert.deepEqual(accepted.candidate.venue, record);
  assert.deepEqual(
    accepted.verifiedEvidence.map(({ field, contentHash }) => [field, contentHash]),
    [["venue", sha256Text(document.body)]],
  );
  const { venue } = authority.evidenceAuthority;
  for (const change of [
    { witness: [{ ...point, longitude: 15.76 }] },
    { baseline: { city: "Other" } },
    { baseline: { year: 2028 } },
    { authority: { allowedFields: ["arrival"] } },
    { authority: { evidenceAuthority: { arrival: venue } } },
    { authority: { evidenceAuthority: { venue: { ...venue, organizerHost: "other.example" } } } },
    ...[[], [point, point], ...outsideMap.map((fact) => [fact])].map((facts) => ({ facts })),
  ])
    assert.equal(verify(change).status, "blocked", JSON.stringify(change));
});

test("a venue is stored once, refreshed without a change and only for its own place", async () => {
  const edition = {
    year: 2027,
    recordState: "CURRENT",
    festival: { slug: "fixture", ...place, officialUrl: "https://organizer.example/" },
  };
  let current = edition;
  let row = null;
  const tx = {
    festivalEdition: { findUniqueOrThrow: async () => current },
    editionVenue: {
      findUnique: async () => row,
      upsert: async ({ create, update }) => (row = row ? { ...row, ...update } : create),
    },
  };
  for (const festival of [
    { city: "Other City" },
    { countryCode: "FR" },
    { officialUrl: "https://other.example/" },
  ]) {
    current = { ...edition, festival: { ...edition.festival, ...festival } };
    await assert.rejects(publishVenueObservation(tx, record), /exact catalogue edition/);
  }
  current = edition;
  assert.equal(row, null);

  assert.equal(await publishVenueObservation(tx, venueObservation.parse(record)), true);
  const { festivalSlug: _slug, facts: _facts, ...stored } = record;
  assert.deepEqual(row, { ...stored, ...point, checkedOn: new Date("2026-12-20") });
  assert.equal(await publishVenueObservation(tx, record), false);

  const later = { ...record, checkedOn: "2026-12-22" };
  assert.equal(await publishVenueObservation(tx, later), false);
  assert.deepEqual(row.checkedOn, new Date("2026-12-22"));
  await assert.rejects(publishVenueObservation(tx, record), /more recently reviewed/);

  const moved = { ...later, facts: [{ ...point, latitude: 50.26 }] };
  assert.equal(await publishVenueObservation(tx, moved), true);
  assert.equal(row.latitude, 50.26);
});
