import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";

const url = "https://festival.example.test/secondary/";
const observedAt = "2026-12-10T02:34:01.288Z";
const title = "Example Festival 2027";
const dateCity = "7.–10. Juli 2027 · Stadt an der Elbe";
const baseline = { version: 5, year: 2027, city: "Stadt an der Elbe" };
const allowedFields = ["startDate", "endDate", "city"];
const authority = {
  sourceUrl: url,
  editionYear: 2027,
  festivalSlug: "locality-witness-fixture",
  allowedFields,
  evidenceAuthority: {
    visibleLocality: {
      title,
      format: "germanDottedDayRange",
      separator: " · ",
      primary: {
        scope: "#front > .hero",
        label: { selector: "h1", text: "Secondary Market" },
        statement: ".dates",
      },
      corroborating: {
        scope: "footer > .columns > div",
        label: { selector: "h5", text: "Festival Information" },
        statement: "p",
      },
    },
  },
};
const fixture = [
  "<head><title>" + title + "</title></head>",
  '<body><main id="front"><div class="hero"><h1>Secondary Market</h1>',
  '<p class="dates">' + dateCity + "</p></div><p>More resale details soon</p></main>",
  '<footer><div class="columns"><div><h5>Festival Information</h5><p>' + dateCity + "</p></div>",
  "<div><h5>Help</h5><p>Contact us</p></div></div></footer></body>",
].join("");
const candidate = {
  schemaVersion: 1,
  festivalSlug: authority.festivalSlug,
  sourceUrl: url,
  fetchedAt: observedAt,
  observedEditionYears: [2027],
  warnings: [],
  evidence: allowedFields.map((field) => ({ field, sourceUrl: url, observedAt })),
  startDate: "2027-07-07",
  endDate: "2027-07-10",
  city: "Stadt an der Elbe",
};
const proof = { document: "entry", kind: "visibleLocality" };
const verify = (body, claim = candidate, approved = authority, pinned = baseline) =>
  verifyProgramCandidateEvidence(
    { candidate: claim, sourceProof: proof },
    [{ stepId: "entry", url, observedAt, body, format: "html" }],
    approved,
    pinned,
  );
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" };

test("the two visible statements bind only dates and locality on V5", () => {
  const result = verify(fixture);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(result.fields, allowedFields);
  assert(
    result.verifiedEvidence.every(
      ({ excerpt, contentHash }) =>
        excerpt.includes(
          "Secondary Market | " + dateCity + " | Festival Information | " + dateCity,
        ) && contentHash === sha256Text(fixture),
    ),
  );
  assert.equal(verify(fixture.replace("More resale details soon", "Buy now")).status, "verified");
  assert.deepEqual(verify(fixture, candidate, authority, { ...baseline, version: 4 }), blocked);
  assert.deepEqual(verify(fixture, { ...candidate, city: "Somewhere else" }), blocked);
  assert.deepEqual(verify(fixture, { ...candidate, endDate: "2027-07-11" }), blocked);
  const offered = {
    ...candidate,
    ticketStatus: "available",
    evidence: [...candidate.evidence, { field: "ticketStatus", sourceUrl: url, observedAt }],
  };
  assert.deepEqual(
    verify(fixture, offered, { ...authority, allowedFields: [...allowedFields, "ticketStatus"] }),
    blocked,
  );
  const diagnostic = {
    ...candidate,
    startDate: undefined,
    endDate: undefined,
    city: undefined,
    evidence: [],
    warnings: ["No independently verified facts"],
  };
  assert.deepEqual(verify(fixture, diagnostic), blocked);
});

test("missing, hidden, mismatched, invalid and overlapping locality witnesses fail closed", () => {
  const different = dateCity.replace("Stadt an der Elbe", "Other city");
  for (const body of [
    fixture.replace(dateCity, different),
    fixture.replace(dateCity, dateCity.replace("10.", "11.")),
    fixture.replaceAll(dateCity, dateCity.replace("7.–10.", "7.–7.")),
    fixture.replaceAll(dateCity, dateCity.replace("7.–10.", "7.–18.")),
    fixture.replaceAll(dateCity, dateCity.replace("7.–10. Juli", "29.–31. Februar")),
    fixture.replaceAll(dateCity, dateCity.replace(" Juli 2027", " Juli 2026")),
    fixture.replace(/<footer>.*<\/footer>/, ""),
    fixture.replace("<footer>", '<footer style="opacity: 0%">'),
    fixture.replace('<p class="dates">', '<p class="dates"><span hidden>' + dateCity + "</span>"),
    fixture.replace("<h5>Festival Information</h5>", "<h5 hidden>Festival Information</h5>"),
    fixture.replace("<h5>Help</h5>", "<h5>Festival Information</h5>"),
  ]) {
    assert.deepEqual(verify(body), blocked);
  }
  const nested = fixture
    .replace("</main><footer>", "<footer>")
    .replace("</footer>", "</footer></main>");
  const { visibleLocality } = authority.evidenceAuthority;
  assert.deepEqual(
    verify(nested, candidate, {
      ...authority,
      evidenceAuthority: {
        visibleLocality: {
          ...visibleLocality,
          primary: {
            scope: "#front",
            label: { selector: ".hero > h1", text: "Secondary Market" },
            statement: ".hero > .dates",
          },
        },
      },
    }),
    blocked,
  );
});

test("registered page identity and credible extra date statements cannot be contradicted", () => {
  const head = (markup) => fixture.replace("</head>", markup + "</head>");
  const same =
    '<link rel="canonical" href="' + url + '"><meta property="og:url" content="' + url + '">';
  assert.equal(verify(head(same)).status, "verified");
  for (const body of [
    head(same.replace(url, "https://foreign.example.test/")),
    head(same.replace('content="' + url, 'content="https://foreign.example.test/')),
    head(same + same),
    head('<base href="https://foreign.example.test/">'),
    head("<title>" + title + "</title>"),
    fixture.replace(title, "Example Festival 2026"),
    fixture.replace("</body>", '<meta property="og:url" content="' + url + '"></body>'),
    fixture.replace(
      "</main>",
      "<p>" + dateCity.replace("Stadt an der Elbe", "Other city") + "</p></main>",
    ),
    fixture.replace("</main>", "<h2>8.–11. Juli 2027</h2></main>"),
    fixture.replace("</main>", "<h2>8.–11. Juli 2027<span hidden>Decoy</span></h2></main>"),
  ]) {
    assert.deepEqual(verify(body), blocked);
  }
  assert.equal(
    verify(fixture.replace("</main>", "<h2 hidden>8.–11. Juli 2027</h2></main>")).status,
    "verified",
  );
});

test("deeply nested statements do not repeat the checks of their shared ancestors", () => {
  const read = (markup) => {
    const body = fixture.replace("</body>", "<div>".repeat(400) + markup + "</body>");
    return withinCpuBudget(() => verify(body)).status;
  };
  assert.equal(read("<p>Term</p>".repeat(400)), "verified");
  assert.equal(read("<p><object>".repeat(400) + "<i></i>".repeat(4000)), "blocked");
});

test("a large approved region is searched for other dates without reading it for every element", () => {
  const read = (markup) => {
    const inner = "<div>".repeat(440) + markup + "x ".repeat(130_000) + "</div>".repeat(440);
    const body = fixture.replace(
      "</p></div><p>More resale",
      "</p>" + inner + "</div><p>More resale",
    );
    return withinCpuBudget(() => verify(body)).status;
  };
  assert.equal(read("<b>Tickets 2027</b>"), "verified");
  assert.equal(read("<b hidden>1.–2. Juli 2027</b>"), "verified");
  assert.equal(read("<b><i hidden>Not</i>1.–2. Juli 2027</b>"), "blocked");
});

test("each approved site checks complete visible date and city claims regardless of tag", () => {
  const hero = (markup) =>
    fixture.replace("</p></div><p>More resale", "</p>" + markup + "</div><p>More resale");
  const footer = (markup) =>
    fixture.replace("</p></div><div><h5>Help", "</p>" + markup + "</div><div><h5>Help");
  const otherCity = dateCity.replace("Stadt an der Elbe", "Other city");
  const otherDates = dateCity.replace("7.–10.", "8.–11.");
  assert.deepEqual(verify(hero("<div>" + otherCity + "</div>")), blocked);
  assert.deepEqual(verify(footer("<span>" + otherDates + "</span>")), blocked);
  assert.deepEqual(verify(hero("<div>8.–11. Juli 2027</div>")), blocked);
  assert.deepEqual(verify(footer("<span>8.–11. Juli 2027</span>")), blocked);
  assert.equal(verify(hero("<div>7.–10. Juli 2027</div>")).status, "verified");
  assert.equal(verify(hero("<div>8.–11. Juli 2027, see the archive</div>")).status, "verified");
  assert.deepEqual(
    verify(hero("<div><span>8.–11.</span> Juli 2027 · Stadt an der Elbe</div>")),
    blocked,
  );
  assert.equal(verify(hero("<div hidden>" + otherCity + "</div>")).status, "verified");
  assert.equal(
    verify(hero("<div><svg><desc>" + otherCity + "</desc></svg></div>")).status,
    "verified",
  );
  assert.equal(verify(footer("<span>" + dateCity + "</span>")).status, "verified");
  assert.deepEqual(verify(hero("<span></span>".repeat(501))), blocked);
});

test("archive markers veto only the branches that supply the dates and city", () => {
  for (const body of [
    fixture.replace('id="front"', 'id="front" data-edition="2026"'),
    fixture.replace('class="hero"', 'class="hero" data-edition-year="2026"'),
    fixture.replace('class="dates"', 'class="dates" data-year="2026"'),
    fixture.replace("<footer>", '<footer aria-label="Archived Edition 2026">'),
    fixture.replace('class="columns"', 'class="columns" data-edition-year="2026"'),
  ]) {
    assert.deepEqual(verify(body), blocked);
  }
  const competing = dateCity.replace("7.–10.", "8.–11.");
  const unrelated = fixture.replace(
    "<div><h5>Help</h5><p>Contact us</p></div>",
    '<div data-edition-year="2026"><h5>Archive</h5><p>' +
      competing +
      "</p></div>" +
      "<div><h5>FAQ</h5><details open><p>" +
      competing +
      "</p></details></div>",
  );
  assert.equal(verify(unrelated).status, "verified");
});

test("edition markers on visible descendants follow the text they contribute", () => {
  const primary = (value) => fixture.replace(dateCity, value);
  const supporting = (value) => fixture.replace("<p>" + dateCity, "<p>" + value);
  const marked = (year, value) => `<span data-edition-year="${year}">${value}</span>`;
  assert.deepEqual(verify(primary(marked(2026, dateCity))), blocked);
  assert.deepEqual(
    verify(supporting(marked(2026, "<strong>7.–10.</strong>") + dateCity.slice(6))),
    blocked,
  );
  assert.deepEqual(
    verify(fixture.replace("Festival Information", marked(2026, "Festival Information"))),
    blocked,
  );
  assert.equal(verify(primary(marked(2027, dateCity))).status, "verified");
  assert.equal(verify(primary(marked(2026, "") + dateCity)).status, "verified");
});
