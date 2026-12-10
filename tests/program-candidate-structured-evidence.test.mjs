import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const url = "https://festival.example.test/";
const observedAt = "2026-12-10T01:45:42.022Z";
const source = {
  festivalSlug: "program-structured-fixture",
  editionYear: 2027,
  url,
  strategies: ["json_ld_event", "html_fallback"],
  refreshPolicy: "daily",
  enabled: true,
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
const legacy = (body) => extractFestivalCandidate(body, source, observedAt);
const verify = (body, candidate, approved = authority) =>
  verifyProgramCandidateEvidence(
    { candidate, sourceProof: proof },
    { stepId: "entry", url, format: "html", observedAt, body },
    approved,
  );
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" };
const current = fixture(script({ "@graph": [event] }));
const original = legacy(current);

test("the approved current Event corroborates the exact captured locality and ordered names", () => {
  assert.equal(original.city, "São Tomé");
  assert.deepEqual(original.lineup, ["Last But First", "Iron & Friends"]);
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
