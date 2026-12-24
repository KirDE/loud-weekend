import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";

const source = {
  festivalSlug: "resurrection-fest",
  editionYear: 2027,
  url: "https://www.resurrectionfest.es/",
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
  credits = "",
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
        ${credits}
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
const facts = {
  startDate: "2027-06-30",
  endDate: "2027-07-03",
  ticketsUrl,
  warnings: ["The lineup image requires review"],
};
const proposed = (changed) => proposedCandidate(source, observedAt, { ...facts, ...changed });
const verify = (body, candidate = proposed(), proof = sourceProof, approved = authority) =>
  verifyProgramCandidateEvidence(
    { candidate, sourceProof: proof },
    [{ stepId: "entry", url: source.url, format: "html", observedAt, body }],
    approved,
  );

test("the complete Spanish statement and separate nav preserve exact dates and ticket link", () => {
  const body = fixture();
  const candidate = proposed();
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
  const candidate = proposed();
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
  assert.equal(verify(moved, proposed({ endDate: "2027-07-04" })).status, "verified");
  assert.deepEqual(verify(moved, candidate), rejected);
});

test("visible sibling headings cannot contradict the approved current edition's complete interval", () => {
  const candidate = proposed();
  const conflict = statement.replace("30 JUNIO", "29 JUNIO");
  assert.deepEqual(
    verify(fixture({ extraContexts: "<section><h2>" + conflict + "</h2></section>" }), candidate),
    rejected,
  );
  const irrelevant = fixture({
    extraContexts:
      "<h4>" +
      statement +
      "</h4>" +
      "<h4>" +
      conflict.replaceAll("2027", "2026") +
      "</h4>" +
      "<h4>" +
      conflict.replace("Resurrection Fest EG", "Summer catalogue") +
      "</h4>" +
      "<section hidden><h3>" +
      conflict +
      "</h3></section>",
  });
  assert.equal(verify(irrelevant, candidate).status, "verified");
});

const approvedLineup = {
  ...authority,
  allowedFields: [...authority.allowedFields, "lineup"],
  evidenceAuthority: {
    ...authority.evidenceAuthority,
    separateLineup: {
      scopeMarker: "#lineup",
      channels: [{ kind: "dataAttribute", attribute: "data-artist" }, { kind: "performerText" }],
    },
  },
};
const lineupProof = { ...sourceProof, lineup: { kind: "separate", scope: "#lineup" } };
const withCredits = proposed({
  lineup: ["First Signal", "Silver Current", "Third Static", "Fourth Echo"],
  warnings: [],
});
const credits = [
  '<p itemprop="performer">Third Static</p>',
  '<div data-artist="First Signal"><img src="/first.jpg" alt=""></div>',
  '<div data-artist="Silver Current"><a href="/bands/silver">Read bio</a></div>',
  '<p itemprop="performer">Fourth Echo</p>',
].join("");

test("the approved separate region preserves complete channel grouping and encounter order", () => {
  const body = fixture({ credits });
  const candidate = withCredits;
  const verified = verify(body, candidate, lineupProof, approvedLineup);
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.candidate, candidate);
  assert.deepEqual(
    verified.verifiedEvidence.find(({ field }) => field === "lineup"),
    {
      field: "lineup",
      sourceUrl: source.url,
      observedAt,
      contentHash: sha256Text(body),
      excerpt: "First Signal | Silver Current | Third Static | Fourth Echo",
      adapter: "recipe-program",
    },
  );
  assert.deepEqual(verify(body, candidate, sourceProof, approvedLineup), rejected);
  assert.deepEqual(
    verify(
      body,
      { ...candidate, lineup: candidate.lineup.toReversed() },
      lineupProof,
      approvedLineup,
    ),
    rejected,
  );
  assert.deepEqual(
    verify(
      body,
      { ...candidate, lineup: candidate.lineup.slice(0, -1) },
      lineupProof,
      approvedLineup,
    ),
    rejected,
  );
  assert.equal(verify(fixture(), proposed(), sourceProof, approvedLineup).status, "verified");
  assert.deepEqual(verify(body, proposed(), sourceProof, approvedLineup), rejected);
  assert.deepEqual(
    verify(body, candidate, lineupProof, {
      ...approvedLineup,
      evidenceAuthority: authority.evidenceAuthority,
    }),
    rejected,
  );
});

test("a separate credit whose name contains a day or time word does not block the region", () => {
  const withCredit = (name) =>
    verify(
      fixture({ credits: credits.replace("Third Static", name) }),
      { ...withCredits, lineup: withCredits.lineup.with(2, name) },
      lineupProof,
      approvedLineup,
    );
  for (const name of ["Three Days Grace", "Sam Fender", "Thursday"])
    assert.equal(withCredit(name).status, "verified");
  for (const label of ["Main Stage", "12 days left"]) assert.deepEqual(withCredit(label), rejected);
});

test("a separate lineup region cannot offer visibly archived credits as the current edition", () => {
  const current = fixture({ credits });
  const candidate = withCredits;
  const heading = "<h3>Primeros artistas confirmados</h3>";
  for (const body of [
    current.replace(heading, "<h3>Lineup 2026</h3>"),
    current.replace(heading, "<div role='heading'>Lineup 2026</div>"),
    current.replace('<section id="lineup">', '<section id="lineup" aria-label="Lineup 2026">'),
    current.replace('<section id="lineup">', '<section id="lineup" data-edition-year="2026">'),
    current.replace(
      '<p itemprop="performer">',
      '<p itemprop="performer" data-edition-year="2026">',
    ),
    current.replace(
      '<p itemprop="performer">Fourth Echo</p>',
      '<div data-edition-year="2026">$&</div>',
    ),
    current.replace(
      /<section id="lineup">[\s\S]*?<\/section>/u,
      '<div aria-label="Festival lineup 2026">$&</div>',
    ),
    current.replace(
      /<section id="lineup">[\s\S]*?<\/section>/u,
      "<div><h2>Festival lineup 2026</h2>$&</div>",
    ),
  ]) {
    assert.deepEqual(verify(body, candidate, lineupProof, approvedLineup), rejected);
  }
  for (const body of [
    current.replace(heading, "<h3>Lineup 2027</h3>"),
    current.replace(heading, heading + "<h3 hidden>Lineup 2026</h3>"),
    current.replace("</main>", "<section><h3>Festival archive 2026</h3></section></main>"),
  ]) {
    assert.equal(verify(body, candidate, lineupProof, approvedLineup).status, "verified");
  }
});

test("headings around a separate lineup that contain each other are not read repeatedly", () => {
  const { dateStatement: _, ...shared } = approvedLineup.evidenceAuthority;
  const evidenceAuthority = { ...shared, editionText: "Edition 2027" };
  const candidate = { ...withCredits, startDate: "2027-07-08", endDate: "2027-07-11" };
  const proof = { ...lineupProof, edition: "em", interval: "strong" };
  const read = (levels) => {
    const body = fixture({
      heading: "Alojamientos",
      extraDates: "<em>Edition 2027</em><strong>08-11.07.2027</strong>",
      extraContexts: "<i></i>".repeat(600),
      credits,
    }).replace('<section id="lineup">', '<div role="heading">'.repeat(levels) + "$&");
    const approved = { ...approvedLineup, evidenceAuthority };
    return withinCpuBudget(() => verify(body, candidate, proof, approved)).status;
  };
  assert.equal(read(7), "verified");
  assert.equal(read(600), "blocked");
});

test("a separate performer claim requires unique visible individual credits in the approved region", () => {
  const baseline = fixture({ credits });
  const candidate = withCredits;
  for (const body of [
    baseline.replace('<section id="lineup">', '<section id="lineup" hidden>'),
    baseline.replace('<section id="lineup">', '<section id="lineup" style="opacity: 0%">'),
    baseline.replace('<p itemprop="performer">', '<p itemprop="performer" hidden>'),
    baseline.replace('<p itemprop="performer">', '<p itemprop="artist performer">'),
    baseline.replace("/first.jpg", ""),
    baseline.replace(
      '<p itemprop="performer">Third Static</p>',
      '<p itemprop="performer"><svg><title>Third Static</title></svg></p>',
    ),
    baseline.replace(
      '<p itemprop="performer">Third Static</p>',
      '<meta itemprop="performer" content="Third Static">',
    ),
    baseline.replace(
      '<p itemprop="performer">Third Static</p>',
      '<nav><p itemprop="performer">Third Static</p></nav>',
    ),
    baseline.replace(
      '<p itemprop="performer">Third Static</p>',
      '<div itemprop="performer"><nav>Third Static</nav></div>',
    ),
    baseline.replace(
      '<div data-artist="First Signal">',
      '<div data-artist="First Signal" itemprop="performer">',
    ),
    baseline.replace("Fourth Echo", "third static"),
    baseline.replace("</main>", '</main><section id="lineup"></section>'),
    baseline.replace("<main>", "<main></main>").replace("</body>", "<main></body>"),
    baseline.replace("</section>", "").replace("</main>", "</section></main>"),
  ]) {
    assert.deepEqual(verify(body, candidate, lineupProof, approvedLineup), rejected);
  }
  const unrelated = fixture({
    credits,
    extraContexts: '<section><p data-artist="Foreign Credit">Foreign Credit</p></section>',
  });
  assert.equal(verify(unrelated, candidate, lineupProof, approvedLineup).status, "verified");
});

test("the bound ticket navigation cannot be replaced by an archive, duplicate or disabled link", () => {
  const candidate = proposed();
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
