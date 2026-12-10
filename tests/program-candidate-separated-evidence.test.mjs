import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const source = {
  festivalSlug: "resurrection-fest",
  editionYear: 2027,
  url: "https://www.resurrectionfest.es/",
  strategies: ["json_ld_event", "html_fallback"],
  refreshPolicy: "daily",
  enabled: true,
};
const observedAt = "2026-12-10T01:45:42.022Z";
const ticketsUrl = source.url + "entradas/";
const authority = {
  sourceUrl: source.url,
  festivalSlug: source.festivalSlug,
  editionYear: source.editionYear,
  allowedFields: ["startDate", "endDate", "ticketsUrl"],
  evidenceAuthority: {
    dateStatement: {
      scopeMarker: ".section--accommodations",
      format: "spanishNamedMonthRange",
      template: "Resurrection Fest EG {year}. {range}",
    },
    tickets: { scopeMarker: "#menu-header-nav-right", text: "Tickets", url: ticketsUrl },
  },
};
const sourceProof = {
  document: "entry",
  scope: ".section--accommodations",
  interval: ".container-fluid > .section__accommodations-wrapper > .section__title > h3",
  ticketsLink: ".button-menu-item > a",
};
const statement = "Resurrection Fest EG 2027. 30 JUNIO - 3 DE JULIO DE 2027";
const regularLink = '<a href="/entradas/">Tickets</a>';
const fixture = ({
  heading = statement,
  extraDates = "",
  extraContexts = "",
  navigation = regularLink,
  extraLinks = "",
} = {}) => `
  <head><link rel="canonical" href="${source.url}"></head>
  <body>
    <header>
      <ul id="menu-header-nav-right">
        <li class="button-menu-item">${navigation}</li>
        <li class="button-menu-item"><a href="/cashless/">Cashless</a></li>
        ${extraLinks}
      </ul>
    </header>
    <main>
      <section id="lineup">
        <h3>Primeros artistas confirmados</h3>
        <img src="/artists-poster.jpg" alt="Lineup">
      </section>
      <section class="section--accommodations">
        <div class="container-fluid">
          <div class="section__accommodations-wrapper">
            <div class="section__title"><h3>${heading}</h3></div>
          </div>
        </div>
        ${extraDates}
      </section>
      ${extraContexts}
      <section>${"<div></div>".repeat(510)}</section>
    </main>
  </body>`;
const rejected = { status: "blocked", reason: "programCandidateEvidenceUnproven" };
const legacy = (body) => extractFestivalCandidate(body, source, observedAt);
const verify = (body, candidate = legacy(body), proof = sourceProof, approved = authority) =>
  verifyProgramCandidateEvidence(
    { candidate, sourceProof: proof },
    { stepId: "entry", url: source.url, format: "html", observedAt, body },
    approved,
  );

test("the complete Spanish statement and separate nav preserve exact legacy dates and ticket link", () => {
  const body = fixture();
  const candidate = legacy(body);
  assert.deepEqual([candidate.startDate, candidate.endDate], ["2027-06-30", "2027-07-03"]);
  assert.equal(candidate.ticketsUrl, ticketsUrl);
  assert.equal(candidate.ticketStatus, undefined);
  assert.match(candidate.warnings.join(" "), /image requires review/u);
  const result = verify(body, candidate);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(
    result.verifiedEvidence,
    [
      { field: "startDate", excerpt: statement },
      { field: "endDate", excerpt: statement },
      { field: "ticketsUrl", excerpt: "Tickets | " + ticketsUrl },
    ].map((item) => ({
      ...item,
      sourceUrl: source.url,
      observedAt,
      contentHash: sha256Text(body),
      adapter: "recipe-program",
    })),
  );
});

test("the approved date region rejects conflicts, reversed dates and a mismatched edition", () => {
  const candidate = legacy(fixture());
  for (const body of [
    fixture({ heading: statement.replace("30 JUNIO", "31 JUNIO") }),
    fixture({ heading: statement.replace("30 JUNIO - 3 DE JULIO", "3 JULIO - 30 DE JUNIO") }),
    fixture({ heading: statement.replace("DE 2027", "DE 2026") }),
    fixture({ extraDates: "<p>" + statement.replace("30 JUNIO", "29 JUNIO") + "</p>" }),
    fixture({
      extraDates:
        "<p>" + statement.replace("30 JUNIO", "29<b> JUNIO</b>") + "<span hidden>old</span></p>",
    }),
    fixture({ heading: "<span hidden>" + statement + "</span>" }),
  ]) {
    assert.deepEqual(verify(body, candidate), rejected);
  }
  const outOfScope = fixture({
    extraDates: "<p hidden>" + statement.replace("30 JUNIO", "29 JUNIO") + "</p>",
    extraContexts: "<section><h3>" + statement.replaceAll("2027", "2026") + "</h3></section>",
  });
  assert.equal(verify(outOfScope, candidate).status, "verified");
  assert.deepEqual(verify(fixture(), candidate, { ...sourceProof, scope: "body" }), rejected);
  const moved = fixture({ heading: statement.replace(" - 3 DE JULIO", "–4 DE JULIO") });
  assert.equal(verify(moved).status, "verified");
  assert.deepEqual(verify(moved, candidate), rejected);
});

test("the bound ticket navigation cannot be replaced by an archive, duplicate or disabled link", () => {
  const candidate = legacy(fixture());
  for (const body of [
    fixture({ navigation: regularLink.replace("/entradas/", "https://elsewhere.test/entradas/") }),
    fixture({ navigation: regularLink.replace("<a ", '<a aria-disabled="true" ') }),
    fixture({ navigation: regularLink.replace("<a ", "<a hidden ") }),
    fixture({ extraLinks: '<li><a href="/support/">Tickets</a></li>' }),
    fixture({
      extraLinks:
        '<li><a href="/support/" aria-label="Help">Tickets<span hidden>old</span></a></li>',
    }),
    fixture({ extraLinks: "<li>" + regularLink + "</li>" }),
    fixture({ navigation: "", extraContexts: regularLink }),
  ]) {
    assert.deepEqual(verify(body, candidate), rejected);
  }
  const irrelevant = fixture({
    extraLinks: '<li hidden><a href="/archive/">Tickets</a></li>',
    extraContexts: '<a href="/archive/">Tickets</a>',
  });
  assert.equal(verify(irrelevant, candidate).status, "verified");
  assert.deepEqual(
    verify(fixture(), candidate, { ...sourceProof, ticketsLink: "script" }),
    rejected,
  );
  const stockClaim = {
    ...candidate,
    ticketStatus: "available",
    evidence: [...candidate.evidence, { field: "ticketStatus", sourceUrl: source.url, observedAt }],
  };
  assert.deepEqual(
    verify(fixture(), stockClaim, sourceProof, {
      ...authority,
      allowedFields: [...authority.allowedFields, "ticketStatus"],
    }),
    rejected,
  );
});
