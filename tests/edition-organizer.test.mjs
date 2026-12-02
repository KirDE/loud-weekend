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
