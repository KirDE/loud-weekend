import assert from "node:assert/strict";
import test from "node:test";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";

const sourceUrl = "https://festival.example.test/edition/";
const fetchedAt = "2026-12-10T01:00:00.000Z";
const artists = ["Billed Artist", "Known Artist", "Withdrawn Artist"].map((name, index) => ({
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
  const planned = await planProgramCandidate(tx, baseline, {
    schemaVersion: 1,
    festivalSlug: "example-festival",
    sourceUrl,
    fetchedAt,
    artistListMode: "additive",
    observedEditionYears: [2027],
    lineup: [billed.name, ...additions],
    warnings: [],
    evidence: [],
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
