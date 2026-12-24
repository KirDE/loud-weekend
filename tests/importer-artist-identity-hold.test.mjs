import assert from "node:assert/strict";
import test from "node:test";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";

const sourceUrl = "https://festival.example.test/edition/";
const fetchedAt = "2026-12-10T01:00:00.000Z";
const artists = [
  "Billed Artist",
  "Known Artist",
  "Withdrawn Artist",
  "Nordic Sound",
  "Ash & Ember",
  "Lead feat. Guest",
  "One",
  "N.O.V.A.",
].map((name, index) => ({
  id: "artist-" + index,
  slug: name.toLowerCase().replace(" ", "-"),
  name,
  aliases: [],
  identityState: "LINKED",
}));
const [billed, known, withdrawn] = artists;
const entry = ({ id, name }, status, position) => ({
  artistId: id,
  artist: { name, aliases: [] },
  billing: "LINEUP",
  position,
  status,
});
const baseline = {
  version: 4,
  editionId: "edition",
  festivalId: "festival-id",
  year: 2027,
  startDate: "2027-08-19",
  endDate: "2027-08-22",
  status: "PARTIAL",
  completeness: "PARTIAL",
  lineup: [entry(billed, "ANNOUNCED", 0), entry(withdrawn, "CANCELLED", 1)],
  tickets: { ticketStatus: "UNKNOWN", ticketsUrl: null },
};
const tx = {
  festival: {
    findUnique: async () => ({
      slug: "example-festival",
      name: "Example Festival",
      country: "France",
      countryCode: "FR",
      officialUrl: sourceUrl,
      updatedAt: new Date(fetchedAt),
      genres: [],
    }),
  },
  artist: { findMany: async () => artists },
};

async function plan(...additions) {
  return observe({ lineup: [billed.name, ...additions] });
}

async function observe(facts) {
  const planned = await planProgramCandidate(tx, baseline, {
    schemaVersion: 1,
    festivalSlug: "example-festival",
    sourceUrl,
    fetchedAt,
    artistListMode: "additive",
    observedEditionYears: [2027],
    warnings: [],
    evidence: [],
    ...facts,
  });
  assert.equal(planned.status, "planned");
  return planned.result;
}

test("additions the catalogue can create or already owns stay publishable", async () => {
  const { publishable, changes, reviewReasons } = await plan(known.name, "New Artist", "Синтетика");
  assert.equal(publishable, true);
  assert.deepEqual(reviewReasons, []);
  assert.deepEqual(
    changes.map(({ after, reviewRequired }) => [after, reviewRequired]),
    [
      [known.name, false],
      ["New Artist", false],
      ["Синтетика", false],
    ],
  );
});

test("an act that the publisher would refuse holds the bill for review and is named", async () => {
  // No slug, the slug of another artist, a cancelled entry, and the slug of an earlier addition.
  for (const name of ["???", "Known-Artist", withdrawn.name, "New-Artist"]) {
    const { publishable, changes, reviewReasons } = await plan("New Artist", name);
    assert.equal(publishable, false, name);
    assert.equal(reviewReasons.length, 1);
    assert.deepEqual(
      changes.filter(({ reviewRequired }) => reviewRequired).map(({ after }) => after),
      [name],
    );
    assert.equal(changes.find(({ after }) => after === name).reason, reviewReasons[0]);
  }
});

test("a respelled artist holds the bill with a reason that names both spellings", async () => {
  for (const [name, known] of [
    ["ASH AND EMBER", "Ash & Ember"],
    ["Nørdic Soûnd", "Nordic Sound"],
    ["Lead ft. Guest", "Lead feat. Guest"],
    ["Lead featuring Guest", "Lead feat. Guest"],
    ["NOVA", "N.O.V.A."],
    ["NordicSound", "Nordic Sound"],
    // The other spelling is new on the same bill.
    ["First Act & Friend", "First Act and Friend"],
  ]) {
    const { publishable, changes, reviewReasons } = await plan("First Act and Friend", name);
    assert.equal(publishable, false, name);
    assert.deepEqual(reviewReasons, [`Artist name "${name}" nearly matches "${known}"`]);
    assert.deepEqual(
      changes.filter(({ reviewRequired }) => reviewRequired).map(({ after }) => after),
      [name],
    );
  }
});

test("a date correction does not hide a respelled artist from the review", async () => {
  const { reviewReasons } = await observe({
    lineup: [billed.name, "Ash and Ember"],
    startDate: "2027-08-20",
    endDate: "2027-08-22",
  });
  assert.deepEqual(reviewReasons, [
    "date_changed requires review",
    'Artist name "Ash and Ember" nearly matches "Ash & Ember"',
  ]);
});

test("another act with a similar name is published without a review", async () => {
  const names = ["Nordic Sounds", "Ash", "Lead", "Guest feat. Lead", "And One", "Ember and Ash"];
  const { publishable, reviewReasons } = await plan(...names);
  assert.deepEqual(reviewReasons, []);
  assert.equal(publishable, true);
});
