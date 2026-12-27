import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";

const current = {
  slug: "example",
  name: "Example",
  country: "Example",
  countryCode: "EX",
  officialUrl: "https://example.test/",
  headliners: [],
  lineup: [],
  genres: [],
  status: "tba",
  ticketStatus: "unknown",
  updatedAt: "2026-09-22T00:00:00Z",
  editionYear: 2027,
};

const candidate = {
  schemaVersion: 1,
  festivalSlug: "example",
  sourceUrl: "https://example.test/news/2027-announcement",
  fetchedAt: "2026-09-22T13:55:00Z",
  startDate: "2027-06-23",
  endDate: "2027-06-26",
  lineup: ["Example Band"],
  evidence: [],
  warnings: [],
  observedEditionYears: [2027],
};

test("edition-matched first dates and lineup can publish without a pre-existing date", () => {
  const result = evaluateCandidate(current, candidate);
  assert.equal(result.publishable, true);
  assert.deepEqual(result.reviewReasons, []);
  assert.deepEqual(
    result.changes.map(({ field, reviewRequired }) => [field, reviewRequired]),
    [
      ["startDate", false],
      ["endDate", false],
      ["lineup", false],
    ],
  );
});

test("changing established dates still requires review", () => {
  const result = evaluateCandidate(
    { ...current, startDate: "2027-06-22", endDate: "2027-06-25" },
    candidate,
  );
  assert.equal(result.publishable, false);
  assert.ok(result.reviewReasons.includes("date_changed requires review"));
});

test("a lineup for another edition still fails closed", () => {
  const result = evaluateCandidate(current, { ...candidate, observedEditionYears: [2028] });
  assert.equal(result.publishable, false);
  assert.ok(
    result.reviewReasons.includes("Candidate edition 2028 does not match catalogue edition 2027"),
  );
});

test("headliner-only announcements still need matching edition evidence", () => {
  const headlinersOnly = { ...candidate, lineup: undefined, headliners: ["Example Band"] };
  assert.equal(evaluateCandidate(current, headlinersOnly).publishable, true);
  const unbound = evaluateCandidate(current, { ...headlinersOnly, observedEditionYears: [] });
  assert.equal(unbound.publishable, false);
  assert.match(unbound.reviewReasons.join("; "), /edition could not be verified/);
});

test("date additions cannot publish with impossible, reversed or out-of-edition dates", () => {
  for (const [startDate, endDate, reason] of [
    ["2027-02-29", undefined, /valid calendar dates/],
    ["2027-06-27", "2027-06-26", /end date cannot precede/],
    ["2028-06-23", undefined, /match the edition year/],
  ]) {
    const result = evaluateCandidate(current, { ...candidate, startDate, endDate });
    assert.equal(result.publishable, false);
    assert.match(result.reviewReasons.join("; "), reason);
  }
  const rollover = evaluateCandidate(current, {
    ...candidate,
    startDate: "2027-12-30",
    endDate: "2028-01-02",
  });
  assert.equal(rollover.publishable, true);
  const result = evaluateCandidate(
    { ...current, endDate: "2027-06-22" },
    { ...candidate, endDate: undefined },
  );
  assert.equal(result.publishable, false);
  assert.match(result.reviewReasons.join("; "), /end date cannot precede/);
});

test("a new billing claim for an already billed artist requires review", () => {
  const artist = {
    id: "fixture-artist",
    slug: "example-band",
    name: "Example Band",
    aliases: ["Earlier Name"],
  };
  for (const field of ["headliners", "lineup"]) {
    const opposite = field === "headliners" ? "lineup" : "headliners";
    const observation = {
      ...candidate,
      lineup: undefined,
      [field]: ["Earlier Name"],
      artistListMode: "additive",
    };
    const alreadyBilled = { ...current, [opposite]: [artist.name] };
    const result = evaluateCandidate(alreadyBilled, observation, [artist]);
    assert.equal(result.publishable, false);
    assert.deepEqual(result.reviewReasons, ["Billing changes require reviewed reclassification"]);
    assert.equal(
      result.changes.some((change) => change.field === field),
      true,
    );
    assert.deepEqual(result.candidate[field], ["Earlier Name"]);

    const unrelated = { ...current, [opposite]: ["Another Band"] };
    assert.equal(evaluateCandidate(unrelated, observation, [artist]).publishable, true);
  }
});

test("new artists cannot be added to both billing groups in one automatic change", () => {
  const result = evaluateCandidate(current, {
    ...candidate,
    headliners: ["example band"],
  });
  assert.equal(result.publishable, false);
  assert.deepEqual(result.reviewReasons, ["Billing changes require reviewed reclassification"]);
});

test("repeated headliners in an unranked announcement do not claim a new billing group", () => {
  const result = evaluateCandidate(
    { ...current, headliners: ["Example Band"] },
    { ...candidate, lineupScope: "announcement", lineup: ["Example Band", "Another Band"] },
  );
  assert.equal(result.publishable, true);
  assert.deepEqual(
    result.changes.filter(({ field }) => field === "lineup").map(({ after }) => after),
    ["Another Band"],
  );
});

test("an import keeps the confirmed status of an edition for every line-up scope", () => {
  const partial = { ...candidate, status: "partial" };
  const statusChanges = (status, observation) =>
    evaluateCandidate({ ...current, status }, observation)
      .changes.filter(({ field }) => field === "status")
      .map(({ before, after }) => [before, after]);
  for (const scope of [
    {},
    { artistListMode: "additive" },
    { artistListMode: "additive", lineupScope: "announcement" },
  ]) {
    assert.deepEqual(statusChanges("confirmed", { ...partial, ...scope }), []);
    assert.deepEqual(statusChanges("tba", { ...partial, ...scope }), [["tba", "partial"]]);
  }
});

test("a source that ranks its acts may not contradict the reviewed bill", () => {
  const billed = { ...current, headliners: ["Example Band"], lineup: ["Another Band"] };
  const ranked = {
    ...candidate,
    artistListMode: "additive",
    lineupScope: "announcement",
    headliners: ["New Headliner"],
  };
  // The additive diff alone reports only the new headliner.
  for (const observation of [
    { ...ranked, lineup: ["example band"] },
    { ...ranked, headliners: ["New Headliner", "ANOTHER BAND"], lineup: undefined },
  ]) {
    const result = evaluateCandidate(billed, observation);
    assert.equal(result.publishable, false);
    assert.deepEqual(result.reviewReasons, ["Billing changes require reviewed reclassification"]);
  }
  assert.equal(
    evaluateCandidate(billed, { ...ranked, lineup: ["Support Band"] }).publishable,
    true,
  );
});

test("the festival identity never changes the disposition of the same observation", () => {
  const artist = { id: "act", slug: "act", name: "The Fixture’s Act", aliases: [] };
  const observations = [
    { ...candidate, artistListMode: "additive", lineup: ["The Fixture's Act."] },
    { ...candidate, warnings: ["The source reported an ambiguity"] },
    { ...candidate, artistListMode: "additive", status: "partial", headliners: ["Headliner"] },
    { ...candidate, lineup: [] },
  ];
  const outcome = (slug, observation) => {
    const sourceUrl = `https://${slug}.example.test/`;
    const { changes, publishable, reviewReasons, ...rest } = evaluateCandidate(
      { ...current, slug, lineup: [artist.name] },
      { ...observation, festivalSlug: slug, sourceUrl },
      [artist],
    );
    assert.equal(rest.candidate.sourceUrl, sourceUrl);
    return { changes, publishable, reviewReasons };
  };
  for (const observation of observations)
    assert.deepEqual(outcome("first-fest", observation), outcome("second-fest", observation));
  // The formatting variant is the same artist, and an unchanged roster does not silence a warning.
  assert.deepEqual(
    outcome("first-fest", observations[0]).changes.filter(({ field }) => field === "lineup"),
    [],
  );
  assert.equal(outcome("first-fest", observations[1]).publishable, false);
});

test("a removal waits while the other changes of the check are published", () => {
  const stored = {
    ...current,
    startDate: candidate.startDate,
    endDate: candidate.endDate,
    headliners: ["Big Name"],
    lineup: ["First Act", "Second Act", "Third Act"],
  };
  const kept = ["First Act", "Second Act"];
  const observe = (lineup, changes = {}) =>
    evaluateCandidate(stored, { ...candidate, headliners: ["Big Name"], lineup, ...changes });
  const fields = ({ changes }) => changes.map(({ kind, before, after }) => [kind, after ?? before]);

  const mixed = observe([...kept, "Newcomer"], { ticketStatus: "available" });
  assert.deepEqual(
    [mixed.publishable, mixed.reviewReasons, fields(mixed)],
    [
      true,
      [],
      [
        ["artist_added", "Newcomer"],
        ["ticket_status_changed", "available"],
      ],
    ],
  );
  // The next check finds only the missing act, and then it needs a decision.
  const alone = observe(kept);
  assert.deepEqual(
    [alone.publishable, alone.reviewReasons, fields(alone)],
    [false, ["Removals require confirmation"], [["artist_removed", "Third Act"]]],
  );
  // The warning of a page sequence already asks for a review of the additions.
  const warning = "Agent review required before lineup-triggered provider activity";
  const reviewed = observe([...kept, "Newcomer"], { warnings: [warning] });
  assert.deepEqual(
    [reviewed.reviewReasons, fields(reviewed)],
    [[warning], [["artist_added", "Newcomer"]]],
  );

  // A name without a Latin letter is compared by its own letters.
  const cyrillic = { ...stored, lineup: [...kept, "Аркона"] };
  const other = (name) =>
    evaluateCandidate(cyrillic, {
      ...candidate,
      headliners: ["Big Name"],
      lineup: [...kept, name],
    });
  assert.equal(other("Аркноа").publishable, false);
  assert.equal(other("Ленинград").publishable, true);

  for (const [reason, lineup, changes] of [
    ["another spelling", [...kept, "Thrid Act"]],
    ["a longer name", [...kept, "The Third Act and Friends"]],
    ["another warning", [...kept, "Newcomer"], { warnings: ["Unclear page"] }],
    ["a date correction", [...kept, "Newcomer"], { startDate: "2027-06-22" }],
    ["another bill", ["Newcomer", "Stranger"]],
    ["a changed billing", [...kept, "Newcomer"], { headliners: ["Third Act", "Big Name"] }],
  ]) {
    const held = observe(lineup, changes);
    assert.equal(held.publishable, false, reason);
    assert.ok(held.reviewReasons.includes("Removals require confirmation"), reason);
    assert.ok(
      fields(held).some(([kind]) => kind === "artist_removed"),
      reason,
    );
  }
});
