import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parserSource } from "./support/parser-source.ts";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import {
  discoverTuskaAnnouncement,
  tuskaTicketsUrl,
  TUSKA_DOCUMENTS,
} from "../lib/ingestion/adapters/tuska.ts";

const observedAt = "2026-10-29T08:17:00.000Z";
const fixture = (name) =>
  readFile(
    new URL(`./fixtures/official-markup/tuska-${name}-20261029.html`, import.meta.url),
    "utf8",
  );
const source = (lang) =>
  parserSource("tuska", { url: `https://tuska.fi/${lang === "en" ? "en/" : ""}` });
const envelope = (home, html) =>
  JSON.stringify({
    kind: TUSKA_DOCUMENTS,
    home,
    article: { url: discoverTuskaAnnouncement(home, 2027), html },
  });
const current = {
  slug: "tuska",
  editionYear: 2027,
  startDate: "2027-07-02",
  endDate: "2027-07-04",
  status: "partial",
  headliners: ["Lorna Shore", "Children of Bodom"],
  lineup: [
    "Heaven Shall Burn",
    "Kanonenfieber",
    "Fox Lake",
    "Gaerea",
    "Avralize",
    "Sinizter",
    "Previously Reviewed Act",
  ],
};
const expected = [
  "Heaven Shall Burn",
  "Stratovarius",
  "Smash Into Pieces",
  "Guilt Trip",
  "Gaerea",
  "Fox Lake",
  "Conan",
  "The Baboon Show",
  "Sinizter",
  "I Prevail",
  "Turmion Kätilöt",
  "Danko Jones",
  "Kanonenfieber",
  "Speed",
  "Tukkanuotta",
  "Atlas",
  "Celestial Sanctuary",
  "Green Lung",
  "Avralize",
  "Split Dogs",
  "Orbit Culture",
  "The Devil Wears Prada",
  "Paradise Lost",
  "Fit For A King",
  "Cenobia",
  "SUN",
];

for (const lang of ["fi", "en"]) {
  test(`Tuska ${lang}: actual news cards discover and parse the current 29-act daily bill`, async () => {
    const home = await fixture(`home-${lang}`),
      article = await fixture(`news-${lang}`),
      tickets = await fixture(`tickets-${lang}`);
    const calls = [];
    const result = await fetchSource(source(lang), {
      maxAttempts: 1,
      fetchImpl: async (url, options) => {
        calls.push([url, options.redirect]);
        return new Response(calls.length === 1 ? home : calls.length === 2 ? article : tickets);
      },
    });
    const candidate = extractFestivalCandidate(
      await result.response.text(),
      source(lang),
      observedAt,
    );
    assert.equal(result.attempts, 3);
    assert.deepEqual(calls, [
      [source(lang).url, "follow"],
      [discoverTuskaAnnouncement(home, 2027), "error"],
      [tuskaTicketsUrl(home, source(lang)), "error"],
    ]);
    assert.deepEqual(candidate.headliners, ["Children Of Bodom", "Judas Priest", "Lorna Shore"]);
    assert.deepEqual(candidate.lineup, expected);
    assert.deepEqual(candidate.warnings, []);
    assert.equal(candidate.ticketStatus, "available");
    assert.equal(candidate.ticketsUrl, calls[2][0]);
    assert.ok(
      candidate.evidence
        .filter((e) => ["ticketStatus", "ticketsUrl"].includes(e.field))
        .every((e) => e.sourceUrl === calls[2][0]),
    );
    assert.deepEqual(candidate.observedEditionYears, [2027]);
    assert.equal(candidate.artistListMode, "additive");
    assert.equal(candidate.lineupScope, "announcement");
    for (const evidence of candidate.evidence.filter((e) =>
      ["lineup", "headliners"].includes(e.field),
    ))
      assert.equal(evidence.sourceUrl, calls[1][0]);
    const evaluation = evaluateCandidate(current, candidate);
    assert.equal(evaluation.publishable, true);
    assert.deepEqual(evaluation.reviewReasons, []);
    assert.equal(
      evaluation.changes.filter((c) => ["artist_added", "headliner_added"].includes(c.kind)).length,
      21,
    );
    assert.ok(!evaluation.changes.some((c) => c.kind.endsWith("_removed")));
    assert.ok(!JSON.stringify(candidate).includes("SLOMOSA"));
  });
}

test("Tuska discovery ignores scripts, footer, concerts, foreign origins and other editions", async () => {
  const home = await fixture("home-fi");
  for (const html of [
    `<script>${home}</script>`,
    `<footer>${home}</footer>`,
    home.replaceAll("https://tuska.fi/", "https://evil.test/"),
    home.replaceAll("tuska-2027-", "tuska-2026-"),
    home.replaceAll("tuska-2027-", "slomosa-2027-"),
  ]) {
    assert.equal(discoverTuskaAnnouncement(html, 2027), undefined);
  }
});

for (const [label, mutate] of [
  ["wrong article year", (html) => html.replaceAll("2027", "2026")],
  ["missing main", (html) => html.replaceAll("main", "aside")],
  [
    "wrong canonical",
    (html) => html.replace('href="https://tuska.fi/', 'href="https://evil.test/'),
  ],
  [
    "missing bill heading",
    (html) =>
      html.replace("Vahvistuneet Tuska 2027 -esiintyjät esiintymispäivittäin:", "Other news"),
  ],
  ["wrong day", (html) => html.replace("Lauantai 3.7.2027", "Lauantai 4.7.2027")],
  ["wrong weekday", (html) => html.replace("Perjantai 2.7.2027", "Sunnuntai 2.7.2027")],
  ["missing boundary", (html) => html.replace("Tarkat soittoaikataulut", "Something different")],
  [
    "duplicate artist",
    (html) => html.replace("Fit For A King, Cenobia, SUN", "Fit For A King, Cenobia, Lorna Shore"),
  ],
  [
    "ambiguous top billing",
    (html) => html.replace("Children Of Bodom <br>", "Children Of Bodom, Judas Priest <br>"),
  ],
])
  test(`Tuska fails closed on ${label}`, async () => {
    const candidate = extractFestivalCandidate(
      envelope(await fixture("home-fi"), mutate(await fixture("news-fi"))),
      source("fi"),
      observedAt,
    );
    assert.equal(candidate.lineup, undefined);
    assert.equal(candidate.headliners, undefined);
    assert.ok(candidate.warnings.length);
    assert.equal(evaluateCandidate(current, candidate).publishable, false);
  });

test("Tuska linked HTTP failures stay failures; redirected documents are refused", async () => {
  const home = await fixture("home-fi");
  for (const status of [403, 404, 500]) {
    let n = 0;
    const result = await fetchSource(source("fi"), {
      maxAttempts: 1,
      fetchImpl: async () =>
        ++n === 1 ? new Response(home) : new Response("unavailable", { status }),
    });
    assert.equal(result.response.status, status);
    assert.equal(result.attempts, 2);
  }
  let n = 0;
  await assert.rejects(
    fetchSource(source("fi"), {
      maxAttempts: 1,
      fetchImpl: async () => {
        const response = new Response(++n === 1 ? home : await fixture("news-fi"));
        Object.defineProperty(response, "url", {
          value: n === 1 ? source("fi").url : "https://evil.test/",
        });
        return response;
      },
    }),
    /official identity/,
  );
});

for (const [label, mutate] of [
  ["past-edition sales", (html) => html.replaceAll("2027", "2026")],
  ["future sales", (html) => html.replace("are now on sale!", "will go on sale tomorrow!")],
  [
    "sold-out weekend",
    (html) =>
      html
        .replace('class="ticket-info__ticket"', 'class="ticket-info__ticket sold-out"')
        .replace("€259", "SOLD OUT"),
  ],
  [
    "disabled purchase link",
    (html) =>
      html.replaceAll(
        'class="ticket-info__ticket-link"',
        'class="ticket-info__ticket-link" aria-disabled="true"',
      ),
  ],
  ["foreign vendor", (html) => html.replaceAll("https://www.tiketti.fi/", "https://evil.test/")],
  [
    "wrong canonical",
    (html) =>
      html.replace(
        'rel="canonical" href="https://tuska.fi/',
        'rel="canonical" href="https://evil.test/',
      ),
  ],
])
  test(`Tuska ticket status is not inferred from ${label}`, async () => {
    const home = await fixture("home-en");
    const body = JSON.stringify({
      kind: TUSKA_DOCUMENTS,
      home,
      tickets: {
        url: tuskaTicketsUrl(home, source("en")),
        html: mutate(await fixture("tickets-en")),
      },
    });
    const candidate = extractFestivalCandidate(body, source("en"), observedAt);
    assert.equal(candidate.ticketStatus, undefined);
    assert.ok(candidate.warnings.length);
  });

test("Tuska current sold-out declaration overrides stale buy links", async () => {
  const home = await fixture("home-en");
  const html = (await fixture("tickets-en")).replace(
    "All tickets for Tuska 2027 are now on sale!",
    "Tuska 2027 is sold out!",
  );
  const candidate = extractFestivalCandidate(
    JSON.stringify({
      kind: TUSKA_DOCUMENTS,
      home,
      tickets: { url: tuskaTicketsUrl(home, source("en")), html },
    }),
    source("en"),
    observedAt,
  );
  assert.equal(candidate.ticketStatus, "sold_out");
  assert.deepEqual(candidate.warnings, []);
});

test("Tuska preserves existing date-only pages and does not follow explicit source overrides", async () => {
  const existing = "<title>Tuska Festival - 02.–04.7.2027</title>";
  const candidate = extractFestivalCandidate(existing, source("fi"), observedAt);
  assert.equal(candidate.startDate, "2027-07-02");
  assert.equal(candidate.lineup, undefined);
  assert.deepEqual(candidate.warnings, []);
  for (const overrides of [
    { url: "https://source.example.test/" },
    { fetchUrl: "https://tuska.fi/" },
  ]) {
    let calls = 0;
    await fetchSource(
      { ...source("fi"), ...overrides },
      {
        maxAttempts: 1,
        fetchImpl: async () => {
          calls++;
          return new Response(await fixture("home-fi"));
        },
      },
    );
    assert.equal(calls, 1);
  }
});

async function distributorPage() {
  const home = await fixture("home-fi");
  const article = { url: discoverTuskaAnnouncement(home, 2027), html: await fixture("news-fi") };
  const sale = "Kaikki lipputyypit vuoden 2027 Tuskaan ovat nyt myynnissä!";
  const notice =
    "HUOM! Lippu.fi:stä voit ostaa ja päivittää Tuska-lippuja vain 31.12.2026 klo 23.59 asti. " +
    "Muuten lipunmyynti jatkuu normaalisti.";
  const html = (await fixture("tickets-fi")).replace(
    `${sale}</p>`,
    `${sale}</p>\n<p>${notice}</p>`,
  );
  const parse = (page, fetchedAt = observedAt) =>
    extractFestivalCandidate(
      JSON.stringify({
        kind: TUSKA_DOCUMENTS,
        home,
        article,
        tickets: { url: tuskaTicketsUrl(home, source("fi")), html: page },
      }),
      source("fi"),
      fetchedAt,
    );
  return { html, parse, sale, notice };
}

test("Tuska: a distributor cutoff does not end confirmed ordinary weekend sales", async () => {
  const { html, parse, sale, notice } = await distributorPage();
  for (const page of [html, html.replace("31.12.2026 klo 23.59", "5.1.2027 klo 10.00")]) {
    const candidate = parse(page);
    assert.equal(candidate.ticketStatus, "available");
    assert.deepEqual(candidate.warnings, []);
    assert.match(
      candidate.evidence.find((e) => e.field === "ticketStatus").excerpt,
      /lipunmyynti jatkuu normaalisti/,
    );
  }
  for (const page of [
    html.replace(sale, ""),
    html.replace("jatkuu normaalisti", "on päättynyt"),
    html.replace(notice, notice + " 3 päivän liput on loppuunmyyty."),
    html.replaceAll("www.tiketti.fi", "example.test"),
    html.replaceAll("3 PÄIVÄÄ", "3 PÄIVÄÄ VIP"),
    html.replaceAll("2027", "2026"),
  ]) {
    const candidate = parse(page);
    assert.equal(candidate.ticketStatus, undefined);
    assert.ok(candidate.warnings.length);
  }
});

test("Tuska: equivalent apostrophes retain evidence without inventing a lineup addition", async () => {
  const canonical = "Humanity's Last Breath";
  const billed = "Humanity’s Last Breath";
  const artist = { id: "one", slug: "humanitys-last-breath", name: canonical, aliases: [] };
  const candidate = extractFestivalCandidate(
    envelope(
      await fixture("home-fi"),
      (await fixture("news-fi")).replace(
        "Fit For A King, Cenobia, SUN",
        `Fit For A King, Cenobia, SUN, ${billed}`,
      ),
    ),
    source("fi"),
    observedAt,
  );
  assert.ok(candidate.lineup.includes(billed));
  const published = {
    ...current,
    headliners: candidate.headliners,
    lineup: [...expected, canonical],
  };
  const replay = evaluateCandidate(published, candidate, [artist]);
  assert.deepEqual(replay.changes, []);
  assert.deepEqual(replay.reviewReasons, []);
  assert.ok(replay.candidate.lineup.includes(billed));
  const added = evaluateCandidate(
    published,
    { ...candidate, lineup: [...candidate.lineup, "New Act"] },
    [artist],
  );
  assert.deepEqual(
    added.changes.map((c) => c.after),
    ["New Act"],
  );
  const ambiguous = evaluateCandidate(published, candidate, [
    artist,
    { ...artist, id: "two", name: billed },
  ]);
  assert.ok(ambiguous.reviewReasons.some((reason) => reason.includes("Ambiguous artist alias")));
  assert.equal(ambiguous.publishable, false);
});

for (const [label, before, after] of [
  ["invalid calendar day", "31.12.2026", "31.02.2026"],
  ["invalid hour", "23.59", "25.59"],
  ["invalid minute", "23.59", "23.88"],
  [
    "sold-out card",
    '<article class="ticket-info__ticket"',
    '<article class="ticket-info__ticket sold-out"',
  ],
  [
    "disabled Tiketti",
    'href="https://www.tiketti.fi',
    'aria-disabled = "true" href="https://www.tiketti.fi',
  ],
  ["VIP Tiketti label", "Tiketti: 3 PÄIVÄÄ, 3 PÄIVÄÄ", "Tiketti: VIP, 3 PÄIVÄÄ"],
  [
    "VIP Tiketti tier",
    'data-ticket-name="3 PÄIVÄÄ" data-link-label="Tiketti"',
    'data-ticket-name="VIP" data-link-label="Tiketti"',
  ],
  [
    "one-day Tiketti group",
    'data-group-name="3 PÄIVÄÄ" data-ticket-name="3 PÄIVÄÄ" data-link-label="Tiketti"',
    'data-group-name="1 PÄIVÄ" data-ticket-name="3 PÄIVÄÄ" data-link-label="Tiketti"',
  ],
]) {
  test(`Tuska holds a distributor notice with ${label}`, async () => {
    const { html, parse } = await distributorPage();
    const changed = html.replace(/\s+/g, " ").replace(before, after);
    assert.notEqual(changed, html.replace(/\s+/g, " "));
    const c = parse(changed);
    assert.equal(c.ticketStatus, undefined);
    assert.ok(c.warnings.length);
  });
}

test("Tuska keeps a verified Tiketti sale when only Lippu.fi is disabled", async () => {
  const { html, parse } = await distributorPage();
  const c = parse(
    html.replace('href="https://www.lippu.fi', 'aria-disabled="true" href="https://www.lippu.fi'),
  );
  assert.equal(c.ticketStatus, "available");
  assert.deepEqual(c.warnings, []);
});

test("Tuska ranked day bill retains review for a headliner moved to support", async () => {
  const original = extractFestivalCandidate(
    envelope(await fixture("home-fi"), await fixture("news-fi")),
    source("fi"),
    observedAt,
  );
  const name = "Humanity's Last Breath";
  const artist = { id: "one", slug: "humanitys-last-breath", name, aliases: [] };
  const published = {
    ...current,
    headliners: [...original.headliners, name],
    lineup: original.lineup,
  };
  for (const spelling of [name, "Humanity’s Last Breath"]) {
    const moved = { ...original, lineup: [...original.lineup, spelling, "New Act"] };
    const result = evaluateCandidate(published, moved, [artist]);
    assert.equal(result.publishable, false);
    assert.ok(result.reviewReasons.some((reason) => reason.includes("Billing changes")));
    assert.ok(result.changes.some((c) => c.after === "New Act"));
  }
});

for (const status of [
  '<span aria-label="Loppuunmyyty">—</span>',
  '<span title="Sold out">—</span>',
  '<span data-status="sold-out">—</span>',
  '<span data-sold-out="true">—</span>',
  "Myyty loppuun",
]) {
  test(`Tuska holds conflicting price evidence: ${status}`, async () => {
    const { html, parse } = await distributorPage();
    for (const page of [html, await fixture("tickets-fi")]) {
      assert.ok(page.includes("259 €"));
      const c = parse(page.replace("259 €", status));
      assert.equal(c.ticketStatus, undefined);
      assert.ok(c.warnings.length);
      assert.equal(evaluateCandidate(current, c).publishable, false);
    }
  });
}

test("Tuska reads the complete distributor lead, including text after nested blocks", async () => {
  const { html, parse, notice } = await distributorPage();
  const nested = html.replace(`<p>${notice}</p>`, `<div><p>${notice}</p></div>`);
  assert.notEqual(nested, html);
  assert.equal(parse(nested).ticketStatus, "available");
  const conflict = parse(
    nested.replace(
      `${notice}</p></div>`,
      `${notice}</p></div><p>3 päivän liput on loppuunmyyty.</p>`,
    ),
  );
  assert.equal(conflict.ticketStatus, undefined);
  assert.ok(conflict.warnings.length);
  assert.equal(evaluateCandidate(current, conflict).publishable, false);
});

test("Tuska distinguishes seller-only status from ordinary card status", async () => {
  const { html, parse } = await distributorPage();
  const page = html.replace("<span>Lippu.fi</span>", "<span>Lippu.fi: Myyty loppuun</span>");
  assert.notEqual(html, page);
  assert.equal(parse(page).ticketStatus, "available");
  assert.equal(parse(page.replace("259 €", "Myyty loppuun")).ticketStatus, undefined);
});

test("Tuska needs an affirmative ordinary weekend price, not a status or future offer", async () => {
  const { html, parse } = await distributorPage();
  for (const price of [
    "Ei myynnissä",
    "Ei saatavilla",
    "Myynti päättynyt",
    "Myynti alkaa 1.2.2027",
    "",
    "0 €",
    "TBA",
    "259 € VIP",
    "259 €<span>Ei saatavilla</span>",
  ]) {
    const candidate = parse(html.replace("259 €", price));
    assert.equal(candidate.ticketStatus, undefined, price);
    assert.equal(evaluateCandidate(current, candidate).publishable, false);
  }
  assert.equal(parse(html.replace("259 €", "275,50 €")).ticketStatus, "available");
});

test("Tuska requires consistent visible edition, ordinary panel, tab and weekend label", async () => {
  const { html, parse } = await distributorPage();
  const vip = html.replace(/(class="ticket-info__group-label">\s*)3 PÄIVÄÄ/, "$1VIP-LIPUT");
  for (const page of [
    html.replace(/(class="ticket-info__title">\s*)Liput vuoden 2027/, "$1Liput vuoden 2026"),
    vip,
    vip.replace('aria-labelledby="ticket-info-1-tab-0"', 'aria-labelledby="ticket-info-1-tab-3"'),
    html.replace('aria-labelledby="ticket-info-1-tab-0"', 'aria-labelledby="ticket-info-1-tab-3"'),
    html.replace('aria-controls="ticket-info-1-panel-0"', 'aria-controls="ticket-info-1-panel-3"'),
    html.replace("<span>3 PÄIVÄÄ</span>", "<span>VIP-LIPUT</span>"),
    html.replace("PE-SU", "PE-LA"),
    html.replace('class="ticket-info__ticket-price"', 'class="ticket-info__ticket-price" hidden'),
    html.replace(
      'class="ticket-info__ticket-price"',
      'class="ticket-info__ticket-price" title="Ei myynnissä"',
    ),
  ]) {
    assert.notEqual(page, html);
    const candidate = parse(page);
    assert.equal(candidate.ticketStatus, undefined);
    assert.ok(candidate.warnings.length);
  }
});

const continuation = "Muuten lipunmyynti jatkuu normaalisti.";
for (const [label, before, after] of [
  ["group status", "data-ticket-info-panel>", 'data-ticket-info-panel data-sold-out="true">'],
  [
    "group notice",
    '<div class="ticket-info__tickets">',
    "<p>3 päivän liput on loppuunmyyty.</p>$&",
  ],
  ["closed sales", "</article>", "<p>Lipunmyynti on päättynyt.</p>$&"],
  ["split closure", "</article>", "<p>Lipunmyynti on <strong>suljettu</strong>.</p>$&"],
  ...[
    "hidden",
    'aria-hidden="true"',
    'style="display: none"',
    'style="visibility:hidden"',
    "inert",
  ].map((attr) => [
    `hidden confirmation (${attr})`,
    continuation,
    `<span ${attr}><b>$&</b></span>`,
  ]),
  ["tab status", "data-ticket-info-tab", 'data-ticket-info-tab data-sold-out="true"'],
  ["unknown notice", "</article>", "<p>Tarkista saatavuus.</p>$&"],
  ["transparent confirmation", continuation, '<span style="opacity: 0">$&</span>'],
  ["hidden price digits", "259 €", "<span hidden>259</span> €"],
  ["hidden Tiketti label", "<span>Tiketti</span>", "<span hidden>Tiketti</span>"],
]) {
  test(`Tuska rejects ${label} despite a distributor notice`, async () => {
    const { html, parse } = await distributorPage();
    const changed = html.replace(before, after);
    assert.notEqual(changed, html, label);
    const candidate = parse(changed);
    assert.deepEqual(candidate.lineup, expected);
    assert.equal(candidate.ticketStatus, undefined);
    assert.ok(candidate.warnings.some((warning) => warning.includes("sale status")));
    assert.equal(evaluateCandidate(current, candidate).publishable, false);
  });
}

test("Tuska isolates a different sold-out ticket panel and preserves visible inline text", async () => {
  const { html, parse } = await distributorPage();
  const changed = html
    .replace(continuation, `<strong style="opacity: 0.9">${continuation}</strong>`)
    .replace(
      "data-ticket-info-panel>",
      'data-ticket-info-panel><section class="ticket-info__group-panel" data-ticket-info-panel ' +
        'data-sold-out="true">VIP-liput on loppuunmyyty.</section>',
    );
  assert.ok(changed.includes("VIP-liput"));
  const candidate = parse(changed);
  assert.equal(candidate.ticketStatus, "available");
  assert.deepEqual(candidate.warnings, []);
  assert.equal(evaluateCandidate(current, candidate).publishable, true);
});

for (const [label, before, replacement] of [
  ["section sellout", "data-ticket-info-title=", 'data-sold-out="true" $&'],
  [
    "weekend notice",
    '<div class="ticket-info__group-selector-wrap"',
    "<p>3 päivän liput on loppuunmyyty.</p>$&",
  ],
  [
    "second weekend offer",
    "</article>",
    '$&<article class="ticket-info__ticket"><h3>3 PÄIVÄÄ – LOPPUUNMYYTY</h3></article>',
  ],
  ["VIP details", 'data-ticket-name="3 PÄIVÄÄ"', 'data-ticket-name="VIP-LIPUT"'],
  ["suspended sales", "Kolmen päivän lippu", "Ticket sales suspended. $&"],
  ["transparent notice", continuation, '<span style="opacity: 0%">$&</span>'],
  ["popover price", "259 €", "<span popover>$&</span>"],
  ["deleted price", "259 €", "<del>$&</del>"],
  ["stale cutoff", "31.12.2026", "31.12.2024"],
  ["future edition cutoff", "31.12.2026", "31.12.2031"],
  ["post-festival cutoff", "31.12.2026", "31.12.2027"],
  ["struck price", "259 €", "<s>$&</s>"],
  ["closed details price", "259 €", "<details>$&</details>"],
  ["hidden sale wrapper", continuation, '<span style="content-visibility:hidden">$&</span>'],
  ["contradictory status", 'class="ticket-info__ticket-price"', '$& data-available="false"'],
]) {
  test(`Tuska holds ${label} on the full Finnish bill`, async () => {
    const { html, parse } = await distributorPage();
    const changed = html.replace(before, replacement);
    assert.notEqual(changed, html, label);
    const candidate = parse(changed);
    assert.deepEqual(candidate.lineup, expected);
    assert.equal(candidate.ticketStatus, undefined);
    assert.ok(candidate.warnings.some((warning) => warning.includes("sale status")));
    assert.equal(evaluateCandidate(current, candidate).publishable, false);
  });
}

test("Tuska keeps ordinary sales separate from VIP availability and FAQ text", async () => {
  const { html, parse } = await distributorPage();
  const other =
    '<section class="ticket-info__group-panel" data-ticket-info-panel data-sold-out="true">' +
    '<article class="ticket-info__ticket"><h3>VIP-LIPUT</h3>Myyty loppuun</article></section>' +
    '<div class="ticket-info__faq">What if VIP tickets are sold out?</div>';
  const changed = html.replace(/<section\s+class="ticket-info__group-panel/, `${other}$&`);
  assert.notEqual(changed, html);
  const candidate = parse(changed);
  assert.equal(candidate.ticketStatus, "available");
  assert.deepEqual(candidate.warnings, []);
  assert.equal(evaluateCandidate(current, candidate).publishable, true);
});

test("Tuska holds conflicting sibling weekend panels, even with an annotated heading", async () => {
  const { html, parse } = await distributorPage();
  const other =
    '<section class="ticket-info__group-panel" data-ticket-info-panel data-sold-out="true">' +
    '<p class="ticket-info__group-label">3 PÄIVÄÄ</p>' +
    '<article class="ticket-info__ticket"><h3>3 PÄIVÄÄ – LOPPUUNMYYTY</h3></article></section>';
  const changed = html.replace(/<section\s+class="ticket-info__group-panel/, `${other}$&`);
  assert.notEqual(changed, html);
  const c = parse(changed);
  assert.equal(c.ticketStatus, undefined);
  assert.equal(evaluateCandidate(current, c).publishable, false);
});

for (const details of [
  "Kolmen päivän lippujen myynti päättyi 15.12.2026.",
  "Kolmen päivän liput ovat loppuneet.",
  "Tuska 2026.",
  "VIP only.",
]) {
  test(`Tuska holds contradictory ticket details: ${details}`, async () => {
    const { html, parse } = await distributorPage();
    const changed = html.replace("Kolmen päivän lippu", `${details} $&`);
    assert.notEqual(changed, html);
    const c = parse(changed);
    assert.equal(c.ticketStatus, undefined);
    assert.equal(evaluateCandidate(current, c).publishable, false);
  });
}

for (const [label, css] of [
  ["transparent", "color:transparent"],
  ["invisible alpha", "color:rgba(255,255,255,0)"],
  ["clipped", "clip-path:inset(100%)"],
]) {
  test(`Tuska rejects ${label} continuation`, async () => {
    const { html, parse, notice } = await distributorPage();
    const c = parse(html.replace(notice, `<span style="${css}">$&</span>`));
    assert.equal(c.ticketStatus, undefined);
    assert.equal(evaluateCandidate(current, c).publishable, false);
  });
}

test("Tuska evaluates embedded hiding styles on evidence, not unrelated page elements", async () => {
  const { html, parse } = await distributorPage();
  for (const selector of [
    ".ticket-info__ticket-links",
    ".ticket-info__lead p",
    "article a[data-link-label=Tiketti]",
  ]) {
    const c = parse(`<style>${selector}{display:none}</style>${html}`);
    assert.equal(c.ticketStatus, undefined, selector);
    assert.equal(evaluateCandidate(current, c).publishable, false);
  }
  assert.equal(parse(`<style>.unrelated{display:none}</style>${html}`).ticketStatus, "available");
  const decoration = ".bg-main::before,.ticket-info__ticket-links::before{display:none}";
  assert.equal(parse(`<style>${decoration}</style>${html}`).ticketStatus, "available");
  const hidden = ".bg-main::before,.ticket-info__ticket-links{display:none}";
  assert.equal(parse(`<style>${hidden}</style>${html}`).ticketStatus, undefined);
});

test("Tuska sale evidence expires after the Helsinki festival end, not at a distributor cutoff", async () => {
  const { html, parse } = await distributorPage();
  for (const at of ["2027-01-03T11:00:00Z", "2027-07-04T20:59:59Z"]) {
    assert.equal(parse(html, at).ticketStatus, "available");
  }
  for (const at of ["2027-07-14T09:00:00.000Z", "2027-07-04T21:00:00Z"]) {
    const c = parse(html, at);
    assert.equal(c.ticketStatus, undefined);
    assert.equal(evaluateCandidate(current, c).publishable, false);
  }
});

const conflictingTab =
  '<button class="ticket-info__group-tab" id="other-tab" aria-controls="other-panel" ' +
  'data-panel-id="other-panel" data-group-name="3 PÄIVÄÄ" data-sold-out="true">' +
  "3 PÄIVÄÄ – LOPPUUNMYYTY</button>";
for (const [label, before, replacement] of [
  [
    "collapsed price",
    "<section",
    "<style>.ticket-info__ticket-price{height:0;overflow:hidden}</style>$&",
  ],
  [
    "offscreen notice",
    "<section",
    "<style>.ticket-info__lead{position:absolute;left:-9999px}</style>$&",
  ],
  ["out of stock", 'href="https://www.tiketti.fi', 'title="Out of stock" $&'],
  [
    "Finnish close date",
    'href="https://www.tiketti.fi',
    'title="Lipunmyynti päättyi 15.12.2026" $&',
  ],
  ["stale VIP price", 'class="ticket-info__ticket-price"', '$& aria-label="Tuska 2026 VIP only"'],
  ["VIP price", 'class="ticket-info__ticket-price"', '$& aria-label="VIP only"'],
  ["wrong edition", 'class="ticket-info__ticket"', '$& data-edition-year="2026"'],
  ["duplicate weekend selector", "</button>", `$&${conflictingTab}`],
  [
    "festival alert",
    /<section\b[^>]*data-ticket-info-title=/,
    '<p role="alert">Tuska 2027 on loppuunmyyty!</p>$&',
  ],
  [
    "ordinary alert",
    /<section\b[^>]*data-ticket-info-title=/,
    '<p role="alert">3 päivän liput ovat loppuneet.</p>$&',
  ],
]) {
  test(`Tuska holds ${label} after the distributor cutoff`, async () => {
    const { html, parse } = await distributorPage();
    const changed = html.replace(before, replacement);
    assert.notEqual(changed, html, label);
    const candidate = parse(changed, "2027-01-03T11:00:00Z");
    assert.equal(candidate.ticketStatus, undefined);
    assert.deepEqual(candidate.lineup, expected);
    assert.ok(candidate.warnings.some((warning) => warning.includes("sale status")));
    assert.equal(evaluateCandidate(current, candidate).publishable, false);
  });
}

test("Tuska treats visible layouts consistently and keeps unrelated alerts separate", async () => {
  const { html, parse } = await distributorPage();
  for (const page of [
    `<style>.ticket-info__ticket-links{display:flex}</style>${html}`,
    html.replace('class="ticket-info__ticket-links"', '$& style="display:flex"'),
    `<p role="alert">VIP-liput on loppuunmyyty.</p>${html}`,
  ]) {
    assert.notEqual(page, html);
    const candidate = parse(page, "2027-01-03T11:00:00Z");
    assert.equal(candidate.ticketStatus, "available");
    assert.deepEqual(candidate.warnings, []);
  }
});

test("Tuska checks each selector in long layout rules independently", async () => {
  const { html, parse } = await distributorPage();
  const titles = Array.from({ length: 24 }, (_, i) => `.article-title-${i}[style*=writing-mode]`);
  const layout = ".wrapper:has(> :nth-child(2)){padding:1.5rem;background:var(--color-black)}";
  const page = () => `<style>${layout}${titles.join(",")}{height:0;overflow:hidden}</style>${html}`;
  assert.equal(parse(page()).ticketStatus, "available");
  titles.push(".ticket-info__ticket-price");
  assert.equal(parse(page()).ticketStatus, undefined);
});

const beforeTicketSection = /<section\b[^>]*data-ticket-info-title=/;
const ticketPriceClass = 'class="ticket-info__ticket-price"';
for (const [label, before, replacement] of [
  ...[
    "3 päivän liput eivät ole enää myynnissä.",
    "3-day tickets are not currently available.",
    "Weekend passes cannot be purchased at present.",
    "VIP-liput ja kolmen päivän liput on loppuunmyyty.",
    "VIP tickets and ordinary 3-day tickets sold out.",
    "VIP tickets sold out. Weekend passes also sold out.",
  ].map((text) => [text, beforeTicketSection, `<p role="alert">${text}</p>$&`]),
  ...["", "<h3>VIP-LIPUT</h3>"].map((heading) => [
    `mixed panel ${heading}`,
    /<section\s+class="ticket-info__group-panel/,
    '<section class="ticket-info__group-panel" data-ticket-info-panel>' +
      `${heading}VIP-liput ja 3 päivän liput on loppuunmyyty.</section>$&`,
  ]),
  [
    "mixed sellers",
    "<span>Lippu.fi</span>",
    "<span>Lippu.fi ja Tiketti: 3 päivän liput on loppuunmyyty.</span>",
  ],
  ["mixed seller metadata", "Lippu.fi: 3 PÄIVÄÄ, 3 PÄIVÄÄ", "Lippu.fi and Tiketti sold out"],
  ...[
    'data-sales-ended="true"',
    'data-expired="true"',
    'data-sold-out="true"',
    'data-sales-suspended="1"',
    'style="opacity:0.00000001"',
    'style="opacity:0"',
    'style="margin-inline-start:99999px"',
  ].map((attribute) => [attribute, 'href="https://www.tiketti.fi', `${attribute} $&`]),
  ...["opacity:0.00000001", "margin-inline-start:99999px"].map((style) => [
    `embedded ${style}`,
    beforeTicketSection,
    `<style>.ticket-info__ticket-link{${style}}</style>$&`,
  ]),
  [
    "nested CSS",
    "<section",
    "<style>.ticket-info__ticket-price{@media all{display:none}}</style>$&",
  ],
  [
    "nested supports",
    "<section",
    "<style>.ticket-info__lead{@supports (display:grid){opacity:0}}</style>$&",
  ],
  ...[
    'aria-label="1 päivän lippu 259 €"',
    'data-ticket-type="VIP"',
    'data-ticket-year="2026"',
    'data-product-tier="1 DAY"',
    'data-product-year="2028"',
  ].map((attribute) => [attribute, ticketPriceClass, `$& ${attribute}`]),
  ...['data-sold-out="true"', 'data-edition-year="2026"', 'data-available="false"'].map(
    (attribute) => [`ancestor ${attribute}`, beforeTicketSection, `<main ${attribute}><div>$&`],
  ),
]) {
  test(`Tuska holds conflicting context: ${label}`, async () => {
    const { html, parse } = await distributorPage();
    const changed = html.replace(before, replacement);
    assert.notEqual(changed, html, label);
    const c = parse(changed, "2027-01-03T11:00:00Z");
    assert.deepEqual(c.lineup, expected);
    assert.equal(c.ticketStatus, undefined);
    assert.ok(c.warnings.some((warning) => warning.includes("sale status")));
    assert.equal(evaluateCandidate(current, c).publishable, false);
  });
}

test("Tuska preserves other-tier-only notices and positive parent and product metadata", async () => {
  const { html, parse } = await distributorPage();
  const page = html
    .replace(beforeTicketSection, '<main data-edition-year="2027" data-sold-out="false">$&')
    .replace(ticketPriceClass, '$& data-ticket-year="2027" data-ticket-type="3 PÄIVÄÄ"');
  for (const text of [
    "VIP tickets sold out.",
    "VIP-liput on loppuunmyyty.",
    "1 päivän liput on loppuunmyyty.",
  ]) {
    const c = parse(`<p role="alert">${text}</p>${page}`, "2027-01-03T11:00:00Z");
    assert.equal(c.ticketStatus, "available");
    assert.deepEqual(c.warnings, []);
  }
});

test("Tuska keeps an active Tiketti offer after a distributor-only cutoff", async () => {
  const { html, parse } = await distributorPage();
  const positive = html.replace(
    'href="https://www.tiketti.fi',
    'data-sales-ended="false" data-expired="0" style="opacity:0.9;margin:8px" $&',
  );
  assert.notEqual(positive, html);
  for (const page of [
    html,
    positive,
    positive.replace("<span>Lippu.fi</span>", "<span>Lippu.fi: Myyty loppuun</span>"),
    positive.replace(beforeTicketSection, '<p role="alert">VIP-liput on loppuunmyyty.</p>$&'),
  ]) {
    const c = parse(page, "2027-01-03T11:00:00Z");
    assert.deepEqual(c.lineup, expected);
    assert.equal(c.ticketStatus, "available");
    assert.deepEqual(c.warnings, []);
    assert.equal(evaluateCandidate(current, c).publishable, true);
  }
});
