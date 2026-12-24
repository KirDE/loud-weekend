import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";

const url = "https://festival.example.test/";
const observedAt = "2026-12-10T01:45:42.022Z";
const source = {
  festivalSlug: "program-structured-fixture",
  editionYear: 2027,
  url,
};
const event = {
  "@type": "MusicEvent",
  "@id": "#festival",
  name: "Official Festival 2027",
  url,
  startDate: "2027-06-30T21:00:00-03:00",
  endDate: "2027-07-03",
  location: {
    "@type": "Place",
    address: { "@type": "PostalAddress", addressLocality: "São Tomé" },
  },
  performer: [{ name: "Last But First" }, { name: "Iron & Friends" }],
};
const authority = {
  sourceUrl: url,
  festivalSlug: source.festivalSlug,
  editionYear: source.editionYear,
  allowedFields: ["startDate", "endDate", "city", "lineup", "ticketsUrl"],
  evidenceAuthority: {
    dateStatement: {
      scopeMarker: "#current",
      format: "spanishNamedMonthRange",
      template: "Official Festival {year}. {range}",
    },
    structuredEvent: { id: url + "#festival", name: event.name },
  },
};
const proof = { document: "entry", scope: "#current", interval: "h1" };
const script = (value) =>
  '<script type="application/ld+json">' + JSON.stringify(value) + "</script>";
const fixture = (head = "", body = "") =>
  `<head><link rel="canonical" href="${url}">${head}</head>` +
  `<body><section id="current"><h1>Official Festival 2027. 30 junio - 3 de julio de 2027</h1></section>` +
  body +
  "</body>";
const facts = {
  startDate: "2027-06-30",
  endDate: "2027-07-03",
  city: "São Tomé",
  lineup: ["Last But First", "Iron & Friends"],
};
const verify = (body, candidate, approved = authority) =>
  verifyProgramCandidateEvidence(
    { candidate, sourceProof: proof },
    [{ stepId: "entry", url, format: "html", observedAt, body }],
    approved,
  );
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" };
const current = fixture(script({ "@graph": [event] }));
const original = proposedCandidate(source, observedAt, facts);
const oneDay = proposedCandidate(source, observedAt, { ...facts, startDate: facts.endDate });

test("the approved current Event corroborates the exact captured locality and ordered names", () => {
  const result = verify(current, original);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, original);
  for (const [field, values] of [
    ["city", [original.city]],
    ["lineup", original.lineup],
  ]) {
    const item = result.verifiedEvidence.find((item) => item.field === field);
    assert.equal(item.sourceUrl, url);
    assert.equal(item.observedAt, observedAt);
    assert.equal(item.contentHash, sha256Text(current));
    for (const value of values) assert(item.excerpt.includes(value));
  }
  assert.deepEqual(verify(current, { ...original, city: "Different City" }), blocked);
  assert.deepEqual(
    verify(current, { ...original, lineup: [...original.lineup].reverse() }),
    blocked,
  );
  const withoutCity = {
    ...original,
    city: undefined,
    evidence: original.evidence.filter(({ field }) => field !== "city"),
    fieldEditionYears: Object.fromEntries(
      Object.entries(original.fieldEditionYears).filter(([field]) => field !== "city"),
    ),
  };
  assert.deepEqual(verify(current, withoutCity), blocked);
  assert.equal(
    verify(current, original, { ...authority, allowedFields: ["startDate", "endDate"] }).reason,
    "programCandidateOutOfScope",
  );
});

test("a performer whose name contains a day or time word does not block the Event", () => {
  const withPerformers = (...names) => {
    const lineup = [...facts.lineup, ...names];
    const performer = lineup.map((name) => ({ name }));
    return verify(
      fixture(script({ ...event, performer })),
      proposedCandidate(source, observedAt, { ...facts, lineup }),
    );
  };
  assert.equal(
    withPerformers("Three Days Grace", "Sam Fender", "Stagecoach", "Thursday").status,
    "verified",
  );
  for (const labels of [
    ["Main Stage"],
    ["Friday, September 18"],
    ["Friday 18: Tora Vale"],
    ["Friday", "Saturday"],
  ])
    assert.deepEqual(withPerformers(...labels), blocked);
});

test("an Event with competing, stale or poisoned identity cannot justify structured facts", () => {
  for (const contradictory of [
    fixture(script({ ...event, "@id": "#different" })),
    fixture(script({ ...event, url: "https://foreign.example.test/" })),
    fixture(script({ ...event, startDate: "2027-06-29" })),
    fixture(script({ ...event, eventStatus: "https://schema.org/EventCancelled" })),
    fixture(script({ ...event, startDate: "2026-06-30", endDate: "2026-07-03" })),
    fixture(script({ ...event, performer: [...event.performer, event.performer[0]] })),
    fixture(script({ "@graph": [event, event] })),
    fixture(script({ "@graph": [event, { "@id": "#festival", name: "Other event" }] })),
    fixture(script([event, { ...event, "@id": "#other" }])),
    fixture(
      script([event, { ...event, "@id": "#other", "@type": "http://elsewhere.test/DeviceEvent" }]),
    ),
    fixture("", "<div hidden>" + script(event) + "</div>"),
    fixture("", "<template>" + script(event) + "</template>"),
    fixture(script(event).replace("<script ", '<script aria-hidden="true" ')),
    fixture(script({ ...event, description: "x".repeat(65_536) })),
  ]) {
    assert.deepEqual(verify(contradictory, original), blocked);
  }
  const archived = {
    ...event,
    "@id": "#archived",
    startDate: "2026-06-30",
    endDate: "2026-07-03",
  };
  assert.equal(
    verify(fixture(script({ "@included": [event, archived] })), original).status,
    "verified",
  );
});

test("many scripts below shared ancestors do not repeat the search for their document part", () => {
  const unrelated = "<div hidden>" + "<b>".repeat(2000) + script({}).repeat(5000);
  const body = fixture(script(event), unrelated);
  assert.equal(withinCpuBudget(() => verify(body, original)).status, "verified");
});

test("the structured event must agree with the visible days and order explicit instants in UTC", () => {
  const sameDay = (startDate, endDate) =>
    fixture(script({ ...event, startDate, endDate })).replace(
      "30 junio - 3 de julio",
      "3 julio - 3 de julio",
    );
  const orderedInUtc = sameDay("2027-07-03T21:00:00+05:00", "2027-07-03T19:00:00Z");
  assert.equal(verify(orderedInUtc, oneDay).status, "verified");
  assert.equal(
    verify(sameDay("2027-07-03T20:00:00+02:00", "2027-07-03T18:00:00Z"), oneDay).status,
    "verified",
  );
  for (const body of [
    sameDay("2027-07-03T22:00:00+00:00", "2027-07-03T18:00:00+00:00"),
    sameDay("2027-07-03T18:00:00+02:00", "2027-07-03T19:00:00+05:00"),
  ]) {
    assert.deepEqual(verify(body, oneDay), blocked);
  }
  assert.deepEqual(
    verify(sameDay("2027-07-03T24:15:00Z", "2027-07-03T21:00:00Z"), oneDay),
    blocked,
  );
});

test("local and date-only evidence use calendar days without inferring an offset", () => {
  for (const [startDate, endDate] of [
    ["2027-07-03T22:00:00", "2027-07-03T18:00:00"],
    ["2027-07-03T22:00:00+03:00", "2027-07-03T18:00:00"],
    ["2027-07-03T22:00:00+03:00", "2027-07-03"],
  ]) {
    const body = fixture(script({ ...event, startDate, endDate })).replace(
      "30 junio - 3 de julio",
      "3 julio - 3 de julio",
    );
    assert.equal(verify(body, oneDay).status, "verified");
  }
});

test("an absent Event permits the proven visible facts and preserves a poster-only warning", () => {
  const noEvent = fixture(script({ "@type": "WebSite", url }));
  const poster = {
    ...original,
    city: undefined,
    lineup: undefined,
    warnings: ["Lineup poster has no individual artist markup"],
    evidence: original.evidence.filter(({ field }) => field === "startDate" || field === "endDate"),
    fieldEditionYears: { startDate: [2027], endDate: [2027] },
  };
  const verified = verify(noEvent, poster);
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.candidate, poster);
  assert.deepEqual(verified.fields, ["startDate", "endDate"]);
});
