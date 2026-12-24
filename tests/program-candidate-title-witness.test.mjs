import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";

const url = "https://festival.example.test/bill/";
const observedAt = "2026-12-10T02:06:35.108Z";
const title = "Lineup - Example Festival 2027 - June 24-25-26";
const artist = "Silver Current";
const baseline = { version: 4, year: 2027, startDate: "2027-06-24", endDate: "2027-06-26" };
const authority = {
  sourceUrl: url,
  editionYear: 2027,
  festivalSlug: "title-witness-fixture",
  allowedFields: ["lineup"],
  evidenceAuthority: {
    catalogueTitle: {
      format: "englishMonthDayChain",
      template: "Lineup - Example Festival {year} - {range}",
      lineup: {
        scopeMarker: "#bill",
        cardMarker: ".card",
        nameAttribute: "data-credit",
        label: ".credit > .label",
        artistLink: "a",
        artistPathPrefix: "/artists/",
        minimumCards: 1,
      },
    },
  },
};
const fixture = [
  `<head><link rel="canonical" href="${url}"><title>${title}</title></head>`,
  "<body><main><article><section id='bill'>",
  "<div class='card' data-credit='silver current'>",
  `<a href='/artists/silver-current/' title='${artist}'>Details</a>`,
  `<div class='credit'><h3 class='label'>${artist}</h3></div>`,
  "</div></section></article></main></body>",
].join("");
const candidate = {
  schemaVersion: 1,
  festivalSlug: authority.festivalSlug,
  sourceUrl: url,
  fetchedAt: observedAt,
  observedEditionYears: [2027],
  warnings: [],
  evidence: [{ field: "lineup", sourceUrl: url, observedAt }],
  lineup: [artist],
};
const result = {
  candidate,
  sourceProof: { document: "entry", kind: "catalogueTitle", scope: "#bill" },
};
const verify = (body) =>
  verifyProgramCandidateEvidence(
    result,
    [{ stepId: "entry", url, observedAt, body, format: "html" }],
    authority,
    baseline,
  );
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" };

test("archive labels on the exact lineup and artist credit branches block titled proof", () => {
  assert.equal(verify(fixture).status, "verified");
  for (const [before, after] of [
    ["<main>", "<main data-edition='2026'>"],
    ["<article>", "<article aria-label='Archive 2026'>"],
    ["id='bill'", "id='bill' data-edition-year='2026'"],
    ["class='card'", "class='card' data-edition-year='2026'"],
    ["class='credit'", "class='credit' data-year='2026'"],
    ["class='label'", "class='label' aria-label='2026 Archive'"],
    ["<a href=", "<a data-edition-year='2026' href="],
    [">Details</a>", ">Details</a><h4>Example Festival Lineup 2026</h4>"],
    ["id='bill'>", "id='bill'><h2>Example Festival Lineup 2026<span hidden>Decoy</span></h2>"],
  ]) {
    assert.deepEqual(verify(fixture.replace(before, after)), blocked, after);
  }
});

test("headings that contain many other headings are ambiguous instead of being read repeatedly", () => {
  const read = (levels) => {
    const markup = "<h2><object>".repeat(levels) + "<i></i>".repeat(3000);
    const body = fixture.replace("</main>", "</main>" + markup);
    return withinCpuBudget(() => verify(body)).status;
  };
  assert.equal(read(8), "verified");
  assert.equal(read(300), "blocked");
});

test("only complete visible same-edition date headings can contradict the titled interval", () => {
  const different = title.replace("24-25-26", "25-26-27");
  const append = (markup) =>
    fixture.replace("</article></main>", "</article>" + markup + "</main>");
  assert.deepEqual(verify(append("<h2>" + different + "</h2>")), blocked);
  assert.deepEqual(verify(append('<div role="heading">' + different + "</div>")), blocked);
  const unrelated = append(
    "<section data-edition-year='2026'><h2>" +
      different.replace("2027", "2026") +
      "</h2></section>" +
      "<h4 hidden>" +
      different +
      "</h4><h4>" +
      title +
      "</h4>",
  );
  assert.equal(verify(unrelated).status, "verified");
});
