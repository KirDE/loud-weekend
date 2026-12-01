import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import {
  LEYENDAS_ORIGIN as origin,
  LEYENDAS_ARTIST_REVIEW,
  leyendasNewsLinks,
} from "../lib/ingestion/adapters/leyendas.ts";
import { validateSource } from "../lib/sources/repository.ts";
const data = JSON.parse(
  await readFile(new URL("./fixtures/official-markup/leyendas-news.json", import.meta.url), "utf8"),
);
const source = {
  festivalSlug: "leyendas-del-rock",
  url: origin + "/",
  editionYear: 2027,
  enabled: true,
  refreshPolicy: "weekly",
  strategies: ["official_markup"],
};
const at = "2026-10-11T09:25:00Z";
// The independently reviewed image bill is a policy baseline, never an adapter
// lookup table. The incomplete textual announcements must retain EVERY name.
const current = {
  slug: source.festivalSlug,
  editionYear: 2027,
  startDate: "2027-08-11",
  endDate: "2027-08-14",
  status: "partial",
  ticketStatus: "available",
  ticketsUrl: origin + "/tickets/",
  headliners: ["Mercyful Fate", "Architects", "Saxon"],
  lineup: [
    "Halestorm",
    "Alestorm",
    "Skillet",
    "Angelus Apatrida",
    "Wind Rose",
    "Amaranthe",
    "Saltatio Mortis",
    "DevilDriver",
    "Doro",
    "Dethklok",
    "Therion",
    "Gloryhammer",
    "Tierra Santa",
    "Atreyu",
    "Celtian",
    "Make Them Suffer",
    "Shadow of Intent",
    "Twilight Force",
    "Gutalax",
    "Asomvel",
    "Party Cannon",
    "Roses of Thieves",
    "False Reality",
    "Revnoir",
    "Knocked Loose",
  ],
};
const parse = (input = data, config = source) =>
  extractFestivalCandidate(JSON.stringify(input), config, at);
const copy = () => structuredClone(data);
test("reproduces corrected textual acts, Saxon headliner and official current pass, not stale homepage stock", () => {
  const c = parse();
  assert.deepEqual(c.headliners, ["Saxon"]);
  assert.deepEqual(c.lineup, [
    "Knocked Loose",
    "Angelus Apatrida",
    "Gloryhammer",
    "Asomvel",
    "Party Cannon",
    "Skillet",
  ]);
  assert.equal(c.ticketStatus, "available");
  assert.equal(c.ticketsUrl, current.ticketsUrl);
  assert.equal(c.startDate, undefined);
  assert.equal(c.endDate, undefined);
  assert.equal(c.status, "partial");
  assert.equal(c.lineupScope, "announcement");
  assert.equal(c.artistListMode, "additive");
  assert.deepEqual(c.observedEditionYears, [2027]);
  assert.deepEqual(c.warnings, [LEYENDAS_ARTIST_REVIEW]);
  assert.equal(validateSource(source), "official_markup:leyendas-del-rock");
});
test(
  "all 28 independently corrected names and poster-only billing" +
    " are preserved: zero diff/review/provider work",
  () => {
    const r = evaluateCandidate(current, parse());
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.reviewReasons, []);
    assert.equal(r.publishable, false);
    assert.equal(r.candidate.headliners.includes("Halestorm"), false);
  },
);
test("guest/fan/song/individual mentions and archive sidebar are not festival artists", () => {
  const c = parse();
  for (const n of [
    "Metallica",
    "Motionless In White",
    "Poppy",
    "Turnstile",
    "Bryan Garris",
    "Counting Worms",
    "Paleface Swiss",
  ])
    assert.equal(c.lineup.includes(n), false);
});
test("original manual_review remains inert and reproduces unnecessary review until protected activation", () => {
  const c = parse(data, { ...source, strategies: ["manual_review"] });
  assert.equal(c.lineup, undefined);
  assert.match(c.warnings[0], /^Manual review only/);
});
test("future official single-band announcements add dynamic names, retain bill and require provider review", () => {
  const d = copy(),
    url = origin + "/a-new-artist-2027/";
  d.news += `<a href="${url}"><h2 class="lc_post_title">NEW ARTIST CONFIRMADO EN LEYENDAS DEL ROCK 2027!</h2></a>`;
  d.posts.push({
    url,
    html: '<h1 class="title_full_color">NEW ARTIST CONFIRMADO EN LEYENDAS DEL ROCK 2027!</h1>',
  });
  const r = evaluateCandidate(current, parse(d));
  assert.deepEqual(
    r.changes.map((c) => [c.kind, c.after]),
    [["artist_added", "New Artist"]],
  );
  assert.ok(r.reviewReasons.includes(LEYENDAS_ARTIST_REVIEW));
  assert.equal(r.publishable, false);
});
test("confirmed full bill is never downgraded by partial news", () =>
  assert.deepEqual(evaluateCandidate({ ...current, status: "confirmed" }, parse()).changes, []));
test("no document hash or frozen year: changed layout/copyright and next edition supported", () => {
  const d = JSON.parse(
    JSON.stringify(data).replaceAll("2027", "2028").replaceAll("transition4", "new-layout"),
  );
  const c = parse(d, { ...source, editionYear: 2028 });
  assert.deepEqual(c.headliners, ["Saxon"]);
  assert.equal(c.ticketStatus, "available");
  assert.deepEqual(c.observedEditionYears, [2028]);
});
test("unknown or image-only new announcement returns to review without guessing/removing artists", () => {
  const d = copy(),
    url = origin + "/new-poster-2027/";
  d.news += `<a href="${url}"><h2 class="lc_post_title">NUEVO CARTEL LEYENDAS DEL ROCK 2027!</h2></a>`;
  d.posts.push({
    url,
    html: '<h1 class="title_full_color">NUEVO CARTEL LEYENDAS DEL ROCK 2027!</h1><img src="/new-poster.png" alt="">',
  });
  const r = evaluateCandidate(current, parse(d));
  assert.deepEqual(r.changes, []);
  assert.match(r.reviewReasons.join(" "), /image review/);
});
test("cancellation of a known artist is reviewed instead of cleared or silently re-added", () => {
  const d = copy();
  d.posts[0].html += '<p class="wp-block-paragraph">Actuación cancelada</p>';
  const c = parse(d);
  assert.equal(c.lineup.includes("Knocked Loose"), false);
  assert.match(evaluateCandidate(current, c).reviewReasons.join(" "), /cancellation/);
});
for (const [label, modify] of [
  ["wrong ticket edition", (d) => (d.tickets = d.tickets.replaceAll("2027", "2026"))],
  [
    "sold out admission",
    (d) =>
      (d.tickets = d.tickets.replace(
        "Ya se pueden adquirir",
        "Abonos agotados. Ya se pueden adquirir",
      )),
  ],
  [
    "camping-only purchase",
    (d) => (d.tickets = d.tickets.replace("COMPRAR ABONO", "COMPRAR CAMPING")),
  ],
  [
    "disabled purchase",
    (d) =>
      (d.tickets = d.tickets.replace('target="_blank"', 'aria-disabled="true" target="_blank"')),
  ],
  [
    "foreign seller",
    (d) => (d.tickets = d.tickets.replaceAll("www.enterticket.es", "untrusted.example.test")),
  ],
  [
    "missing purchase link",
    (d) => (d.tickets = d.tickets.replaceAll("COMPRAR ABONO", "información")),
  ],
])
  test(label + " cannot claim tickets available from stale homepage", () => {
    const d = copy();
    modify(d);
    assert.equal(parse(d).ticketStatus, undefined);
  });
test("source origin and current edition are fenced", () => {
  assert.equal(parse(data, { ...source, url: "https://other.example/" }).lineup, undefined);
  assert.equal(parse(data, { ...source, editionYear: 2028 }).lineup, undefined);
});
test("discovery excludes external, archive, sidebar and navigation links", () => {
  const html =
    data.news +
    ('<a href="https://evil.example/next"><h2 class="lc_post_title' +
      '">BAD CONFIRMADO EN LEYENDAS DEL ROCK 2027</h2></a><a href="' +
      `${origin}` +
      '/archive/"><h2 class="lc_post_title">OLD CONFIRMADO EN LEYEN' +
      'DAS DEL ROCK 2026</h2></a><a href="' +
      `${origin}` +
      '/fake/">NEW CONFIRMADO EN LEYENDAS DEL ROCK 2027</a>');
  assert.equal(leyendasNewsLinks(html, source).length, 3);
});
function fetchFixture(d = data, hook) {
  const calls = [];
  const documents = new Map([
    [source.url, d.home],
    [origin + "/noticias/", d.news],
    [origin + "/tickets/", d.tickets],
    ...d.posts.map((p) => [p.url, p.html]),
  ]);
  return {
    calls,
    fetchImpl: async (url, options) => {
      calls.push(url);
      const override = hook?.(url, options);
      return (
        override ?? new Response(documents.get(url), { status: documents.has(url) ? 200 : 404 })
      );
    },
  };
}
test("fetches same-origin live news and pass documents plus each current article, not image guesses", async () => {
  const f = fetchFixture();
  const r = await fetchSource(source, { fetchImpl: f.fetchImpl, maxAttempts: 1 });
  assert.equal(r.response.status, 200);
  assert.equal(r.attempts, 6);
  assert.equal(parse(JSON.parse(await r.response.text())).ticketStatus, "available");
  assert.equal(f.calls.length, 6);
});
test("linked real HTTP403 remains source failure, never a pretend completed parse", async () => {
  const f = fetchFixture(data, (url) =>
    url.endsWith("/noticias/") ? new Response("Forbidden", { status: 403 }) : undefined,
  );
  const r = await fetchSource(source, { fetchImpl: f.fetchImpl, maxAttempts: 1 });
  assert.equal(r.response.status, 403);
  assert.equal(r.attempts, 2);
});
test("HTTP200 verification challenges are errors, not empty announcements", async () => {
  const f = fetchFixture(data, (url) =>
    url.endsWith("/noticias/")
      ? new Response(
          "<title>One moment, please...</title>Please wait while your request is being verified...",
        )
      : undefined,
  );
  await assert.rejects(
    fetchSource(source, { fetchImpl: f.fetchImpl, maxAttempts: 1 }),
    /verification challenge/,
  );
});
test("missing official routes fail safely and manual strategy does not activate discovery", async () => {
  const d = copy();
  d.home = "<title>Leyendas del Rock 2027</title>";
  await assert.rejects(
    fetchSource(source, { fetchImpl: fetchFixture(d).fetchImpl, maxAttempts: 1 }),
    /links are missing/,
  );
  const f = fetchFixture();
  await fetchSource(
    { ...source, strategies: ["manual_review"] },
    { fetchImpl: f.fetchImpl, maxAttempts: 1 },
  );
  assert.equal(f.calls.length, 1);
});

test("incomplete HTTP200 news template cannot silently ignore future lineup updates", async () => {
  const d = copy();
  d.news = "<html>Broken template</html>";
  assert.equal(parse(d).lineup, undefined);
  await assert.rejects(
    fetchSource(source, { fetchImpl: fetchFixture(d).fetchImpl, maxAttempts: 1 }),
    /index markup is missing/,
  );
});

test("only visible unique ordinary-pass sections and enabled controls establish stock", () => {
  for (const mutate of [
    (d) => {
      d.tickets = "<div hidden>" + d.tickets + "</div>";
    },
    (d) => {
      d.tickets = d.tickets.replace("<h2 style=", "<h2 hidden style=");
    },
    (d) => {
      d.tickets = d.tickets.replace(
        'class="vc_btn3-container',
        'aria-disabled="true" class="vc_btn3-container',
      );
    },
    (d) => {
      d.tickets = d.tickets.replace(
        'href="https://www.enterticket.es',
        'href="https://user@www.enterticket.es',
      );
    },
    (d) => {
      d.tickets = d.tickets.replace(
        "www.enterticket.es/eventos",
        "www.enterticket.es:8443/eventos",
      );
    },
    (d) => {
      d.tickets += "<h2>ABONO LEYENDAS DEL ROCK</h2><p>Another admission product</p>";
    },
    (d) => {
      d.tickets = d.tickets.replace(
        "COMPRAR ABONO</a>",
        'COMPRAR ABONO</a><a href="https://www.enterticket.es/eventos/leyendas-del-rock-273483">COMPRAR ABONO</a>',
      );
    },
  ]) {
    const d = copy();
    mutate(d);
    const c = parse(d);
    assert.equal(c.ticketStatus, undefined);
    assert(c.warnings.some((w) => w.includes("ordinary admission stock requires review")));
    assert.equal(evaluateCandidate(current, c).publishable, false);
    assert(
      !evaluateCandidate(current, c).changes.some((change) => change.field === "ticketStatus"),
    );
  }
});
test("footer copies and other product sellouts cannot override the current ordinary pass", () => {
  const d = copy();
  d.tickets +=
    "<h2>CAMPING</h2><p>Agotado</p><footer><h2>ABONO LEYENDAS DEL ROCK</h2><p>Abonos agotados en 2026</p></footer>";
  assert.equal(parse(d).ticketStatus, "available");
  const hidden = copy();
  hidden.tickets +=
    '<div style="display:none"><h2>ABONO LEYENDAS DEL ROCK</h2><p>Abonos agotados</p></div>';
  assert.equal(parse(hidden).ticketStatus, "available");
  assert.deepEqual(evaluateCandidate(current, parse(d)).changes, []);
});

test("nested subsequent product headings end ordinary admission scope in document order", () => {
  const d = copy();
  d.tickets += "<section><div><h2>CAMPING</h2><p>Agotado</p></div></section>";
  assert.equal(parse(d).ticketStatus, "available");
  const missing = copy();
  missing.tickets = missing.tickets.replace("COMPRAR ABONO", "Información");
  missing.tickets +=
    "<section><div><h2>CAMPING</h2><p>Ya se pueden adquirir los abonos para la XXI edición de Leyendas del Rock</p>" +
    '<a href="https://www.enterticket.es/eventos/leyendas-del-rock-999">COMPRAR ABONO</a></div></section>';
  assert.equal(parse(missing).ticketStatus, undefined);
  const disabled = copy();
  disabled.tickets = '<section aria-disabled="true">' + disabled.tickets + "</section>";
  assert.equal(parse(disabled).ticketStatus, undefined);
});

test("a visible disabled sold-out notice still contradicts an ordinary purchase link", () => {
  const sourceWithNotice = copy();
  sourceWithNotice.tickets = sourceWithNotice.tickets.replace(
    "Ya se pueden adquirir",
    '<span aria-disabled="true">Abonos agotados.</span> Ya se pueden adquirir',
  );
  const candidate = parse(sourceWithNotice);
  assert.equal(candidate.ticketStatus, undefined);
  assert.equal(evaluateCandidate(current, candidate).publishable, false);
});

test("block boundaries preserve contradictory ordinary-admission notices", () => {
  const unknownStock = { ...current, ticketStatus: "unknown" };
  assert.equal(evaluateCandidate(unknownStock, parse()).publishable, true);

  for (const notice of [
    "<div>No</div><div>disponibles</div>",
    "<div>Sold</div><div>out</div>",
    '<span style="display: block">Sold</span><span style="display: block">out</span>',
  ]) {
    const fixture = copy();
    fixture.tickets = fixture.tickets.replace(
      "Ya se pueden adquirir",
      notice + "Ya se pueden adquirir",
    );
    const candidate = parse(fixture);
    const result = evaluateCandidate(unknownStock, candidate);
    assert.equal(candidate.ticketStatus, undefined, notice);
    assert.equal(result.publishable, false, notice);
    assert.equal(
      result.changes.some(({ field }) => field === "ticketStatus"),
      false,
      notice,
    );
  }
});

test("commented purchase sections and headings do not affect live admission stock", () => {
  const { tickets } = copy();
  const heading = '<h2 style="text-align:center">ABONO LEYENDAS DEL ROCK</h2>';
  assert.ok(tickets.includes(heading));
  const hiddenOffer = [
    heading,
    "<p>Ya se pueden adquirir los abonos para la XXI edición de Leyendas del Rock</p>",
    '<a href="https://www.enterticket.es/eventos/leyendas-del-rock-999">COMPRAR ABONO</a>',
  ].join("");
  const soldOut = tickets.replace(heading, `<!--${hiddenOffer}-->${heading}<p>Agotado</p>`);
  assert.equal(parse({ ...copy(), tickets: soldOut }).ticketStatus, undefined);

  const liveOffer = tickets.replace(heading, `${heading}<!--<h2>CAMPING</h2>-->`);
  assert.equal(parse({ ...copy(), tickets: liveOffer }).ticketStatus, "available");
});

const decemberPosts = JSON.parse(
  await readFile(
    new URL("./fixtures/official-markup/leyendas-full-bill-news.json", import.meta.url),
    "utf8",
  ),
);
function withDecemberPosts() {
  const bundle = copy();
  bundle.posts = structuredClone(decemberPosts);
  bundle.news = "<h1>NOTICIAS</h1>";
  for (const post of bundle.posts) {
    const heading = post.html.match(/<h1[^>]*>(.*?)<\/h1>/s)[1];
    bundle.news += `<a href="${post.url}"><h2 class="lc_post_title">${heading}</h2></a>`;
  }
  return bundle;
}

test("extracts the six named 2027 headliners without treating the poster as a complete roster", () => {
  const candidate = parse(withDecemberPosts());
  assert.deepEqual(candidate.headliners, [
    "Knocked Loose",
    "Beast In Black",
    "Skillet",
    "Mercyful Fate",
    "Architects",
    "Saxon",
  ]);
  assert.equal(candidate.lineup, undefined);
  assert.equal(candidate.artistListMode, "additive");
  assert.equal(candidate.lineupScope, "announcement");
  assert.equal(candidate.ticketStatus, "available");
  assert.equal(
    candidate.evidence.find(({ field }) => field === "headliners").sourceUrl,
    decemberPosts[0].url,
  );
  assert.equal(
    candidate.evidence.find(({ field }) => field === "ticketStatus").sourceUrl,
    origin + "/tickets/",
  );
  assert.match(
    candidate.evidence.find(({ field }) => field === "headliners").excerpt,
    /cartel-completo/,
  );
  const review = evaluateCandidate(current, candidate);
  assert.equal(review.publishable, false);
  assert.ok(review.reviewReasons.includes(LEYENDAS_ARTIST_REVIEW));
  assert.deepEqual(
    review.changes.filter(({ kind }) => kind.endsWith("_removed")),
    [],
  );
  assert.ok(review.changes.some(({ after }) => after === "Beast In Black"));
  assert.equal(
    candidate.warnings.some((warning) => warning.includes("Tour")),
    false,
  );
});

test("future names are extracted from prose; incomplete or ambiguous evidence stays in review", () => {
  const bundle = withDecemberPosts();
  bundle.posts[0].html = bundle.posts[0].html.replace("Beast In Black", "New Band");
  assert.ok(parse(bundle).headliners.includes("New Band"));
  bundle.posts[0].html = bundle.posts[0].html.replace(" y Skillet", "");
  assert.equal(parse(bundle).headliners, undefined);
  assert.match(parse(bundle).warnings.join(" "), /full-bill announcement requires review/);
  bundle.posts[1].html += '<p class="wp-block-paragraph">Otra banda confirmada.</p>';
  assert.match(parse(bundle).warnings.join(" "), /Tour de Latinoamérica/);
});

test("added lineup prose inside the travel lead still requires review", () => {
  const bundle = withDecemberPosts();
  bundle.posts[1].html = bundle.posts[1].html.replace(
    "forma más comoda posible.",
    "forma más comoda posible. Otra banda confirmada.",
  );
  assert.match(parse(bundle).warnings.join(" "), /Tour de Latinoamérica/);
});

test("headline provenance does not attribute another article's artists to one announcement", () => {
  const bundle = withDecemberPosts();
  const url = origin + "/new-headliner/";
  const heading = "NEW BAND ENCABEZARÁ LEYENDAS DEL ROCK 2027";
  bundle.news += `<a href="${url}"><h2 class="lc_post_title">${heading}</h2></a>`;
  bundle.posts.push({
    url,
    html: `<h1 class="title_full_color">${heading}</h1><p class="wp-block-paragraph">Cabeza de cartel</p>`,
  });
  const result = parse(bundle);
  assert.ok(result.headliners.includes("New Band"));
  assert.equal(result.evidence.find(({ field }) => field === "headliners").sourceUrl, source.url);
});
