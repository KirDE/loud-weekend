import assert from "node:assert/strict";
import { test } from "node:test";
import { readProgramCandidate } from "../lib/ingestion/recipe-program/candidate-result.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

import { recordsCompleteCandidateAuthority } from "../lib/ingestion/recipes/source-authority.ts";

const sourceUrl = "https://festival.example/";
const observedAt = "2026-12-10T01:00:00.000Z";
const document = {
  body: "<main>2027 Programme</main>",
  format: "html",
  stepId: "entry",
  url: sourceUrl,
  observedAt,
};
const allowedFields = ["startDate", "endDate", "lineup", "status", "ticketsUrl", "ticketStatus"];
const authority = { sourceUrl, festivalSlug: "test-festival", editionYear: 2027, allowedFields };
const candidate = {
  schemaVersion: 1,
  festivalSlug: authority.festivalSlug,
  sourceUrl,
  fetchedAt: observedAt,
  warnings: [],
  observedEditionYears: [2027],
  fieldEditionYears: { lineup: [2027], ticketStatus: [2027] },
  startDate: "2027-07-14",
  endDate: "2027-07-17",
  lineup: ["Sólstafir", "Queensrÿche"],
  status: "partial",
  ticketsUrl: "https://tickets.example/2027",
  ticketStatus: "available",
  evidence: allowedFields.map((field) => ({
    field,
    sourceUrl,
    observedAt,
    contentHash: sha256Text(document.body),
  })),
};

test("a whole parser candidate retains its original result, field evidence and ordered credits", () => {
  const result = readProgramCandidate(candidate, document, authority);
  assert.equal(result.status, "decoded");
  if (result.status === "decoded") assert.deepEqual(result.candidate, candidate);
});

test("a program result keeps a complete bill of up to 500 acts and refuses a longer one", () => {
  const bill = (count) => ({
    ...candidate,
    lineup: Array.from({ length: count }, (_, index) => `Synthetic Act ${index}`),
  });
  for (const count of [306, 500]) {
    const result = readProgramCandidate(bill(count), document, authority);
    assert.equal(result.status, "decoded");
    assert.deepEqual(result.candidate, bill(count));
  }
  assert.deepEqual(readProgramCandidate(bill(501), document, authority), {
    status: "blocked",
    reason: "programCandidateOutOfScope",
  });
});

test("a program result cannot widen its registered publication scope or omit field evidence", () => {
  for (const [result, scope] of [
    [{ ...candidate, city: "Example" }, authority],
    [candidate, { ...authority, allowedFields: ["startDate", "endDate"] }],
    [{ ...candidate, evidence: candidate.evidence.slice(1) }, authority],
    [{ ...candidate, fieldEditionYears: { city: [2027] } }, authority],
    [{ ...candidate, ticketsUrl: "https://user:pass@tickets.example/" }, authority],
    [{ ...candidate, endDate: "2027-07-13" }, authority],
  ]) {
    assert.deepEqual(readProgramCandidate(result, document, scope), {
      status: "blocked",
      reason: "programCandidateOutOfScope",
    });
  }
});

test("a program result must match the exact retained observation and registered edition", () => {
  for (const result of [
    { ...candidate, sourceUrl: "https://unrelated.example/" },
    { ...candidate, fetchedAt: "2026-12-10T00:00:00.000Z" },
    { ...candidate, festivalSlug: "another-festival" },
    { ...candidate, observedEditionYears: [2027, 2026] },
    { ...candidate, fieldEditionYears: { lineup: [2026] } },
    {
      ...candidate,
      evidence: [
        { ...candidate.evidence[0], sourceUrl: "https://unrelated.example/" },
        ...candidate.evidence.slice(1),
      ],
    },
  ]) {
    assert.deepEqual(readProgramCandidate(result, document, authority), {
      status: "blocked",
      reason: "programCaptureMismatch",
    });
  }
});

test("a legacy wrong-edition warning is retained without conferring publication authority", () => {
  const diagnostic = {
    schemaVersion: 1,
    festivalSlug: authority.festivalSlug,
    sourceUrl,
    fetchedAt: observedAt,
    evidence: [],
    warnings: ["Official page is for a different edition"],
    observedEditionYears: [2028],
  };
  assert.deepEqual(readProgramCandidate(diagnostic, document, authority), {
    status: "diagnostic",
    candidate: diagnostic,
  });
  assert.equal(
    readProgramCandidate({ ...diagnostic, warnings: [] }, document, authority).status,
    "blocked",
  );
});

test("whole-source authority must cover effects and accepts the same fields in any order", () => {
  const review = {
    transport: "directEntry",
    fields: ["lineup", "ordinaryAdmission", "startDate", "endDate", "status"],
    effects: ["publication", "provider", "dateMovedNotification", "otherNotifications"],
  };
  assert.equal(recordsCompleteCandidateAuthority({ review }, allowedFields.toReversed()), true);
  for (const effect of review.effects) {
    const narrower = { ...review, effects: review.effects.filter((item) => item !== effect) };
    assert.equal(recordsCompleteCandidateAuthority({ review: narrower }, allowedFields), false);
  }
  assert.equal(
    recordsCompleteCandidateAuthority(
      { review },
      allowedFields.filter((field) => field !== "lineup"),
    ),
    false,
  );
});
