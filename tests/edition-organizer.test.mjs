import assert from "node:assert/strict";
import test from "node:test";
import {
  parseEditionOrganizer,
  ROCK_WERCHTER_TERMS as terms,
} from "../lib/ingestion/adapters/edition-organizer.ts";

const seller = "<p>TICKET DISTRIBUTOR refers to SELLER BELGIUM NV - BRUSSELS.</p>";
const organizer = "<p>ORGANISER refers to SAMPLE FESTIVALS SA/NV - Example Street - MECHELEN.</p>";
const html = `<!doctype html>
<title>Conditions of sale | Rock Werchter 2027</title>
<link rel="canonical" href="${terms}">
<header><div class="header__content"><time>1-2-3-4 July 2027</time></div></header>
<main><h1>Conditions of sale</h1>
<div data-cb-wysiwyg><h3>1. Preamble</h3>${seller}${organizer}<h3>2. Tickets</h3></div></main>`;
const parse = (input) => parseEditionOrganizer(input, "rock-werchter", 2027, terms);

test("extracts organizer, not ticket distributor, from the official edition terms", () => {
  assert.deepEqual(parse(html), {
    name: "SAMPLE FESTIVALS SA/NV",
    startDate: "2027-07-01",
    endDate: "2027-07-04",
    excerpt: "ORGANISER refers to SAMPLE FESTIVALS SA/NV - Example Street - MECHELEN.",
  });
  assert.equal(parse(html.replace(organizer, "")), undefined);
});

test("rejects foreign, contradictory, or out-of-edition evidence", () => {
  assert.equal(parseEditionOrganizer(html, "other-festival", 2027, terms), undefined);
  assert.equal(parseEditionOrganizer(html, "rock-werchter", 2028, terms), undefined);
  assert.equal(
    parseEditionOrganizer(html, "rock-werchter", 2027, "https://other.example/"),
    undefined,
  );
  assert.equal(parse(html.replace(terms, "https://other.example/")), undefined);
  assert.equal(parse(html.replace("July 2027", "July 2026")), undefined);
  assert.equal(parse(html.replace("1-2-3-4", "1-2-4-5")), undefined);
});

test("rejects hidden, duplicate, or unrelated organizer definitions", () => {
  assert.equal(parse(html.replace(organizer, organizer.replace("<p>", "<p hidden>"))), undefined);
  assert.equal(
    parse(html.replace(organizer, organizer.replace("<p>", '<p style="display: none">'))),
    undefined,
  );
  assert.equal(parse(html.replace(organizer, organizer + organizer)), undefined);
  assert.equal(parse(html.replace("1. Preamble", "Another contract")), undefined);
});

test("collector binds the exact document hash and edition, and refuses overrides before fetching", async () => {
  const { collectEditionOrganizerObservation, organizerObservation } =
    await import("../lib/ingestion/edition-organizer-collector.ts");
  const { createHash } = await import("node:crypto");
  const source = {
    id: "organizer-source-fixture",
    editionId: "rock-werchter-2027-fixture",
    enabled: true,
    festivalSlug: "rock-werchter",
    editionYear: 2027,
    url: terms,
    parserKey: "manual_review",
    strategies: ["manual_review"],
  };
  let fetched = 0;
  const fetchTerms = async (url, options) => {
    fetched++;
    assert.equal(url, terms);
    assert.equal(options.redirect, "error");
    const response = new Response(html, { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: terms });
    return response;
  };
  for (const patch of [
    { editionId: null },
    { enabled: false },
    { fetchUrl: "https://other.example/" },
    { strategies: ["manual_review", "html_fallback"] },
  ]) {
    await assert.rejects(
      collectEditionOrganizerObservation({ ...source, ...patch }, fetchTerms),
      /Unbound/,
    );
  }
  assert.equal(fetched, 0);
  const observation = await collectEditionOrganizerObservation(source, fetchTerms);
  assert.equal(fetched, 1);
  assert.equal(observation.editionId, source.editionId);
  assert.equal(observation.sourceId, source.id);
  assert.equal(observation.name, "SAMPLE FESTIVALS SA/NV");
  assert.equal(observation.contentHash, createHash("sha256").update(html).digest("hex"));
  assert.equal(
    organizerObservation.safeParse({ ...observation, endDate: "2027-06-30" }).success,
    false,
  );
  await assert.rejects(
    collectEditionOrganizerObservation({ ...source, editionYear: 2028 }, fetchTerms),
    /No verified organizer definition/,
  );
});

const ringUrl = "https://www.rock-am-ring.com/terms-and-conditions";
const ringDefinition =
  "Diese allgemeinen Geschäftsbedingungen für Veranstaltungen der Example GmbH & Co. KG („wir“, „uns“, „Veranstalter“)";
const ring = `<!doctype html>
<title>AGB - Rock am Ring | 4 - 6 Juni 2027 | Nürburgring</title>
<link rel="canonical" href="${ringUrl}">
<section><h1>AGB</h1><div class="page-body"><div>
<p><strong>Rock am Ring</strong><br><strong>Allgemeine Geschäftsbedingungen des Veranstalters</strong></p>
<p>${ringDefinition} gelten für den Erwerb von Tickets.</p>
<p>Tickets können nur bei der CTS EVENTIM AG & Co. KGaA erworben werden.</p></div></div></section>`;
const parseRing = (input, year = 2027, url = ringUrl) =>
  parseEditionOrganizer(input, "rock-am-ring", year, url);

test("Rock am Ring uses the contractual organizer and the edition interval, not the seller", () => {
  assert.deepEqual(parseRing(ring), {
    name: "Example GmbH & Co. KG",
    startDate: "2027-06-04",
    endDate: "2027-06-06",
    excerpt: ringDefinition,
  });
  assert.equal(parseRing(ring, 2028), undefined);
  assert.equal(parseRing(ring, 2027, ringUrl + "/"), undefined);
  assert.equal(
    parseRing(ring.replace('href="' + ringUrl, 'href="https://other.example/')),
    undefined,
  );
  assert.equal(parseRing(ring.replace("4 - 6 Juni", "31 - 32 Juni")), undefined);
  assert.equal(
    parseRing(ring.replace("<strong>Rock am Ring", "<strong>Another festival")),
    undefined,
  );
  assert.equal(parseRing(ring.replace("4 - 6 Juni", "6 - 4 Juni")), undefined);
  assert.equal(parseRing(ring.replace(ringDefinition, "Keine Veranstalterangabe")), undefined);
  assert.equal(
    parseRing(ring.replace(ringDefinition, ringDefinition.replace("Veranstalter", "Verkäufer"))),
    undefined,
  );
  assert.equal(
    parseRing(ring.replace("<p>" + ringDefinition, '<p style="opacity: 0">' + ringDefinition)),
    undefined,
  );
  assert.equal(
    parseRing(ring.replace("</section>", `<div class="page-body"></div></section>`)),
    undefined,
  );
  assert.equal(
    parseRing(
      ring.replace("</div></div>", `<p>${ringDefinition} gelten für Tickets.</p></div></div>`),
    ),
    undefined,
  );
});

test("Rock am Ring evidence only stages against matching current dates", async () => {
  const { collectEditionOrganizerCandidate } =
    await import("../lib/ingestion/edition-organizer-collector.ts");
  const source = {
    id: "ring-source-fixture",
    editionId: "ring-2027-fixture",
    enabled: true,
    festivalSlug: "rock-am-ring",
    editionYear: 2027,
    url: ringUrl,
    parserKey: "manual_review",
    strategies: ["manual_review"],
  };
  const fetchTerms = async () => {
    const response = new Response(ring, { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: ringUrl });
    return response;
  };
  const dates = { startDate: "2027-06-04", endDate: "2027-06-06" };
  const result = await collectEditionOrganizerCandidate(source, fetchTerms, dates);
  assert.equal(result.publishable, false);
  assert.deepEqual(result.changes, []);
  assert.equal(result.candidate.organizer.name, "Example GmbH & Co. KG");
  await assert.rejects(
    collectEditionOrganizerCandidate(source, fetchTerms, { ...dates, endDate: "2027-06-07" }),
    /do not match/,
  );
});

test("Rock am Ring terms attempts are isolated from the main festival history", async () => {
  const { ingestionQueries } = await import("../lib/ingestion/repository.ts");
  const db = { ingestionAttempt: { findFirst: ({ where }) => where.requestedUrl } };
  const festivalScope = ingestionQueries.latestResult(db, "rock-am-ring");
  assert.ok(festivalScope.notIn.includes(ringUrl));
  assert.ok(!ingestionQueries.latestResult(db, "rock-werchter").notIn.includes(ringUrl));
  assert.equal(ingestionQueries.latestResult(db, "rock-am-ring", ringUrl), ringUrl);
});

const provinssiUrl = "https://www.provinssi.fi/en/terms-and-conditions/";
const provinssiSite = "https://www.provinssi.fi/en/#website";
const provinssiTitle = "Terms and conditions | Provinssi 2027";
const provinssiCompany =
  "The products and services available through the webstore are provided by " +
  "Sample Festivals Oy (“Provinssi”).";
const provinssiRole =
  "For event tickets, the contractual relationship involves Provinssi " +
  "as the event organiser and Lippupiste as the official ticketing provider.";
const provinssiHtml = `<!doctype html>
<title>${provinssiTitle}</title><link rel="canonical" href="${provinssiUrl}">
<script type="application/ld+json" class="yoast-schema-graph">${JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebPage",
      "@id": provinssiUrl,
      url: provinssiUrl,
      name: provinssiTitle,
      isPartOf: { "@id": provinssiSite },
    },
    {
      "@type": "WebSite",
      "@id": provinssiSite,
      url: "https://www.provinssi.fi/en/",
      name: "Provinssi 2027",
      description: "Provinssi 1.-3.7.2027 Seinäjoki, Finland",
    },
  ],
})}</script>
<main id="content"><h1>Terms and conditions</h1><div class="page-content"><div>
<p><strong>WEBSTORE TERMS AND CONDITIONS</strong></p><ol><li>General</li></ol>
<p>${provinssiCompany}</p><ol><li>Contracting Parties</li></ol>
<p>${provinssiRole}</p><ol><li>Use of the Webstore</li></ol>
<p><strong>PACKAGE TRAVEL TERMS AND CONDITIONS</strong></p>
<p>Another company is the package organiser.</p></div></div></main>`;
const parseProvinssi = (markup) => parseEditionOrganizer(markup, "provinssi", 2027, provinssiUrl);

test("recognizes the Provinssi contract organizer, not its ticket provider", () => {
  assert.deepEqual(parseProvinssi(provinssiHtml), {
    name: "Sample Festivals Oy",
    startDate: "2027-07-01",
    endDate: "2027-07-03",
    excerpt: `${provinssiCompany} ${provinssiRole}`,
  });
});

test("rejects mismatched graph identity, impossible dates and unclear Provinssi roles", () => {
  for (const markup of [
    provinssiHtml.replace("1.-3.7.2027", "30.-31.6.2027"),
    provinssiHtml.replace("1.-3.7.2027", "1.-3.7.2026"),
    provinssiHtml.replace('"isPartOf":{"@id":"', '"isPartOf":{"@id":"https://other.example/'),
    provinssiHtml.replace(provinssiCompany, ""),
    provinssiHtml.replace(provinssiRole, ""),
    provinssiHtml.replace(`<p>${provinssiRole}</p>`, `<p hidden>${provinssiRole}</p>`),
    provinssiHtml.replace(
      provinssiRole,
      provinssiRole.replace("the event organiser", "a retailer"),
    ),
    provinssiHtml.replace(provinssiCompany, `${provinssiCompany}</p><p>${provinssiCompany}`),
    provinssiHtml.replace("Contracting Parties", "Package Organiser"),
  ])
    assert.equal(parseProvinssi(markup), undefined);
});

test("Provinssi terms must match the current edition and can only stage a review", async () => {
  const { collectEditionOrganizerCandidate } =
    await import("../lib/ingestion/edition-organizer-collector.ts");
  const source = {
    id: "provinssi-terms-source-fixture",
    editionId: "provinssi-2027-fixture",
    enabled: true,
    festivalSlug: "provinssi",
    editionYear: 2027,
    url: provinssiUrl,
    parserKey: "manual_review",
    strategies: ["manual_review"],
  };
  const fetchTerms = async (url, options) => {
    assert.equal(url, provinssiUrl);
    assert.equal(options.redirect, "error");
    const response = new Response(provinssiHtml, { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: provinssiUrl });
    return response;
  };
  const dates = { startDate: "2027-07-01", endDate: "2027-07-03" };
  const result = await collectEditionOrganizerCandidate(source, fetchTerms, dates);
  assert.equal(result.publishable, false);
  assert.deepEqual(result.changes, []);
  assert.equal(result.candidate.organizer.name, "Sample Festivals Oy");
  assert.equal(result.candidate.organizer.contentHash, result.candidate.evidence[0].contentHash);
  await assert.rejects(
    collectEditionOrganizerCandidate(source, fetchTerms, { ...dates, endDate: "2027-07-04" }),
    /do not match the current edition/,
  );
});
