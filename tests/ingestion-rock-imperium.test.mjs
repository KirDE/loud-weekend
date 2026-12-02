import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIngestion } from "../lib/ingestion/run.ts";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import {
  collectRockImperiumOffers,
  runRockImperiumCollection,
} from "../scripts/collect-rock-imperium-offers.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import {
  createRockImperiumPreviewSource,
  envelopeKind,
  isRockImperiumOfferTarget,
  isRockImperiumSource,
  findRockImperiumProduct,
  extractRockImperiumOffers,
} from "../lib/ingestion/adapters/rock-imperium.ts";
const fixture = (n) =>
  readFileSync(new URL(`./fixtures/rock-imperium/${n}.html`, import.meta.url), "utf8");
const source = {
  festivalSlug: "rock-imperium",
  url: "https://www.rockimperiumfestival.es/",
  strategies: ["json_ld_event", "html_fallback"],
  editionYear: 2027,
  enabled: true,
  refreshPolicy: "daily",
};
const landing = "https://www.madnesslive.es/es/pagina/377-rock-imperium-festival-2027";
const category = "https://www.madnesslive.es/es/85-rock-imperium-festival-2027";
const product =
  "https://www.madnesslive.es/es/rock-imperium-festival-2027/20" +
  "41-comprar-entrada-abono-rock-imperium-festival-2027-cartage" +
  "na.html";
const files = () =>
  new Map([
    [source.url, fixture("home")],
    [landing, fixture("landing")],
    [category, fixture("category")],
    [product, fixture("product")],
  ]);
const envelope = () => ({
  kind: envelopeKind,
  home: fixture("home"),
  documents: [
    { url: landing, html: fixture("landing") },
    { url: category, html: fixture("category") },
    { url: product, html: fixture("product") },
  ],
});
const extract = (e = envelope(), s = source) =>
  extractFestivalCandidate(JSON.stringify(e), s, "2026-10-10T15:30:00Z");

const direct = () => ({
  kind: envelopeKind,
  home: fixture("direct-home"),
  documents: envelope().documents.slice(1),
});
test("2026-10-21 real homepage bypasses the landing and still verifies the current general pass", async () => {
  const pages = new Map([
    [source.url, fixture("direct-home")],
    [category, fixture("category")],
    [product, fixture("product")],
  ]);
  const requests = [];
  const fetched = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url, options) => {
      requests.push(url);
      assert.ok(pages.has(url));
      if (url !== source.url) assert.equal(options.redirect, "error");
      return new Response(pages.get(url));
    },
  });
  assert.deepEqual(requests, [...pages.keys()]);
  assert.equal(fetched.attempts, 3);
  const c = extractFestivalCandidate(await fetched.response.text(), source, "2026-10-21T13:47:35Z");
  assert.equal(c.ticketStatus, "available");
  assert.equal(c.ticketsUrl, source.url);
  assert.equal(c.startDate, "2027-07-02");
  assert.equal(c.endDate, "2027-07-04");
  assert.deepEqual(c.warnings, []);
  assert.equal(c.lineup, undefined);
  assert.equal(c.status, undefined);
  const r = evaluateCandidate(
    {
      slug: "rock-imperium",
      editionYear: 2027,
      startDate: "2027-07-02",
      endDate: "2027-07-04",
      ticketsUrl: source.url,
      ticketStatus: "available",
      status: "partial",
      headliners: ["Bruce Dickinson", "Children of Bodom", "Helloween"],
      lineup: ["Mayhem", "Erik Grönwall"],
    },
    c,
  );
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.reviewReasons, []);
});
test("direct category supports later years and changing category/product IDs", () => {
  const e = JSON.parse(
    JSON.stringify(direct())
      .replaceAll("2027", "2028")
      .replaceAll("/85-", "/999-")
      .replaceAll("2041-", "8888-"),
  );
  assert.equal(extract(e, { ...source, editionYear: 2028 }).ticketStatus, "available");
});
test("translated navigation to the same category is one gateway, with the requested language preferred", async () => {
  const enSource = { ...source, url: source.url + "en/" };
  const enCategory = category.replace("/es/", "/en/"),
    enProduct = product.replace("/es/", "/en/");
  const pages = new Map([
    [enSource.url, fixture("direct-home")],
    [enCategory, fixture("category").replaceAll("/es/", "/en/")],
    [enProduct, fixture("product")],
  ]);
  const requests = [];
  const r = await fetchSource(enSource, {
    maxAttempts: 1,
    fetchImpl: async (url) => {
      requests.push(url);
      assert.ok(pages.has(url));
      return new Response(pages.get(url));
    },
  });
  assert.deepEqual(requests, [...pages.keys()]);
  assert.equal(
    extractFestivalCandidate(await r.response.text(), enSource, "now").ticketStatus,
    "available",
  );
});
test("direct gateway remains ambiguous with another current landing or category", () => {
  for (const other of [landing, category.replace("/85-", "/999-")]) {
    const e = direct();
    e.home += `<a href="${other}">Entradas</a>`;
    assert.equal(extract(e).ticketsUrl, undefined);
  }
});
test("direct gateway cannot use stale, foreign, query-bearing or commented links", () => {
  for (const url of [
    category.replace("2027", "2026"),
    category.replace("www.madnesslive.es", "evil.example"),
    category + "?redirect=elsewhere",
  ]) {
    const e = direct();
    e.home =
      '<title>Rock Imperium Festival 2027</title><a href="' +
      `${url}` +
      '">Tickets</a><!-- <a href="' +
      `${category}` +
      '">Tickets</a> -->';
    assert.equal(extract(e).ticketsUrl, undefined);
  }
  const e = direct();
  e.documents[0].html = e.documents[0].html.replaceAll("2027", "2026");
  assert.equal(extract(e).ticketStatus, undefined);
});
test("direct category requires actual enabled general pass and preserves seller HTTP failures", async () => {
  const e = direct();
  e.documents[1].html = e.documents[1].html.replace('type="submit"', 'type="submit" disabled');
  assert.equal(extract(e).ticketStatus, undefined);
  const r = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url) =>
      url === source.url
        ? new Response(fixture("direct-home"))
        : new Response("blocked", { status: 403 }),
  });
  assert.equal(r.response.status, 403);
  assert.equal(r.attempts, 2);
});

test("real correction: stale navigation loses to verified current gateway and enabled general pass", () => {
  const c = extract();
  assert.equal(c.startDate, "2027-07-02");
  assert.equal(c.endDate, "2027-07-04");
  assert.equal(c.ticketsUrl, source.url);
  assert.equal(c.ticketStatus, "available");
  assert.equal(c.lineup, undefined);
  assert.equal(c.headliners, undefined);
  assert.equal(c.status, undefined);
  assert.deepEqual(c.warnings, []);
  assert.deepEqual(c.observedEditionYears, [2027]);
  assert.equal(c.evidence.find((e) => e.field === "ticketStatus").sourceUrl, product);
});
test("corrected partial bill, dates and tickets remain untouched by the corrected parse", () => {
  const current = {
    slug: "rock-imperium",
    editionYear: 2027,
    startDate: "2027-07-02",
    endDate: "2027-07-04",
    ticketsUrl: source.url,
    ticketStatus: "available",
    status: "partial",
    headliners: ["Bruce Dickinson", "Children of Bodom", "Helloween"],
    lineup: ["Mayhem", "Erik Grönwall"],
  };
  const r = evaluateCandidate(current, extract());
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.reviewReasons, []);
});
test("later edition, dates, landing/category/product identifiers are discovered, never frozen", () => {
  const e = JSON.parse(
    JSON.stringify(envelope())
      .replaceAll("2027", "2028")
      .replaceAll("377-", "888-")
      .replaceAll("/85-", "/99-")
      .replaceAll("2041-", "9000-")
      .replaceAll("2-3-4 Julio", "4-5-6 Agosto"),
  );
  const c = extract(e, { ...source, editionYear: 2028 });
  assert.equal(c.ticketStatus, "available");
  assert.equal(c.startDate, "2028-08-04");
  assert.equal(c.endDate, "2028-08-06");
});
for (const change of ["disabled", 'disabled="disabled"', 'aria-disabled="true"'])
  test(`disabled current pass is not available: ${change}`, () => {
    const e = envelope();
    e.documents[2].html = e.documents[2].html.replace('type="submit"', `type="submit" ${change}`);
    assert.equal(extract(e).ticketStatus, undefined);
  });
test("sold-out, early-bird exhaustion and generic gateway CTA never prove pass availability", () => {
  const e = envelope();
  e.documents[2].html =
    e.documents[2].html.replace("Comprar\n", "Agotado\n") +
    "<p>Early bird tickets sold out</p><a>Buy tickets</a>";
  assert.equal(extract(e).ticketStatus, undefined);
  e.documents.pop();
  assert.equal(extract(e).ticketStatus, undefined);
});

test("visible singular and plural unavailable notices override an enabled general pass", () => {
  const current = {
    slug: source.festivalSlug,
    editionYear: source.editionYear,
    startDate: "2027-07-02",
    endDate: "2027-07-04",
    ticketsUrl: source.url,
    ticketStatus: "unknown",
    headliners: [],
    lineup: [],
  };
  assert.equal(evaluateCandidate(current, extract()).publishable, true);

  for (const notice of [
    "No disponible",
    "No disponibles",
    "Entradas no disponibles",
    "<div>No</div><div>disponibles</div>",
    '<span style="display: block !important">No</span><span>disponibles</span>',
    "No dispo<strong>nibles</strong>",
  ]) {
    for (const scope of ["availability", "form"]) {
      const docs = envelope();
      const { html } = docs.documents[2];
      docs.documents[2].html =
        scope === "availability"
          ? html + `<section id="product-availability">${notice}</section>`
          : html.replace("</form>", `${notice}</form>`);
      const candidate = extract(docs);
      const result = evaluateCandidate(current, candidate);
      assert.equal(candidate.ticketStatus, undefined, notice);
      assert.equal(result.publishable, false, notice);
      assert.equal(
        result.changes.some(({ field }) => field === "ticketStatus"),
        false,
        notice,
      );
    }
  }
});
test("stale title or wrong general-pass edition fails closed", () => {
  const e = envelope();
  e.home = e.home.replaceAll("2027", "2026");
  assert.equal(extract(e).ticketsUrl, undefined);
  const p = envelope();
  p.documents[2].html = p.documents[2].html.replaceAll("2027", "2026");
  assert.equal(extract(p).ticketStatus, undefined);
});
test("impossible calendar dates are not published", () => {
  const e = envelope();
  e.home = e.home.replace("2-3-4 Julio", "29-30-31 Febrero");
  const c = extract(e);
  assert.equal(c.startDate, undefined);
  assert.equal(c.endDate, undefined);
});
test("ambiguous current seller gateways do not select the first link", () => {
  const e = envelope();
  e.home += `<a href="${landing.replace("377-", "888-")}">Entradas</a>`;
  assert.equal(extract(e).ticketsUrl, undefined);
});
test("missing primary purchase form or only related product buttons do not prove availability", () => {
  const e = envelope();
  e.documents[2].html = e.documents[2].html.replace(
    'id="add-to-cart-or-refresh"',
    'id="related-product"',
  );
  assert.equal(extract(e).ticketStatus, undefined);
});
test("commented gateway and foreign seller are ignored; no lineup replacement from old news", () => {
  const e = envelope();
  e.home =
    '<title>Rock Imperium Festival 2027</title><!-- <a href="' +
    `${landing}` +
    '">Entradas</a> --><a href="https://evil.example/es/pagina/37' +
    '7-rock-imperium-festival-2027">Entradas</a><section class="l' +
    'ineup">Old artist</section>';
  const c = extract(e);
  assert.equal(c.ticketsUrl, undefined);
  assert.equal(c.lineup, undefined);
});
test("fetch discovers exactly four live documents and skips stale navigation/PMR products", async () => {
  const pages = files(),
    requests = [];
  const result = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url, options) => {
      requests.push(url);
      assert.ok(pages.has(url));
      if (url !== source.url) assert.equal(options.redirect, "error");
      return new Response(pages.get(url));
    },
  });
  assert.deepEqual(requests, [...pages.keys()]);
  assert.equal(result.attempts, 4);
  assert.equal(
    extractFestivalCandidate(await result.response.text(), source, "now").ticketStatus,
    "available",
  );
});
test("future live link IDs are followed rather than pinned to historical documents", async () => {
  const pages = new Map(
    [...files()].map(([u, html]) => [
      u.replaceAll("377-", "888-").replaceAll("/85-", "/99-").replaceAll("2041-", "9000-"),
      html.replaceAll("377-", "888-").replaceAll("/85-", "/99-").replaceAll("2041-", "9000-"),
    ]),
  );
  const result = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (u) => {
      assert.ok(pages.has(u));
      return new Response(pages.get(u));
    },
  });
  assert.equal(
    extractFestivalCandidate(await result.response.text(), source, "now").ticketStatus,
    "available",
  );
});
test("genuine linked seller 403 remains HTTP failure and source-backoff input", async () => {
  const pages = files();
  const result = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (u) =>
      u === product ? new Response("blocked", { status: 403 }) : new Response(pages.get(u)),
  });
  assert.equal(result.response.status, 403);
  assert.equal(result.attempts, 4);
});
test("network failure is not converted into parser success", async () => {
  await assert.rejects(
    fetchSource(source, {
      maxAttempts: 1,
      fetchImpl: async (u) => {
        if (u !== source.url) throw new Error("network");
        return new Response(fixture("home"));
      },
    }),
    /network/,
  );
});
test("ambiguous general-pass product cards are not selected", async () => {
  const pages = files();
  pages.set(category, fixture("category") + fixture("category").replaceAll("2041-", "9999-"));
  const requests = [];
  const result = await fetchSource(source, {
    fetchImpl: async (u) => {
      requests.push(u);
      return new Response(pages.get(u));
    },
  });
  assert.equal(requests.length, 3);
  assert.equal(
    extractFestivalCandidate(await result.response.text(), source, "now").ticketStatus,
    undefined,
  );
});
test("product redirect mismatch is rejected, not used as general-pass evidence", async () => {
  const pages = files();
  await assert.rejects(
    fetchSource(source, {
      fetchImpl: async (u) => {
        const r = new Response(pages.get(u));
        if (u === product) Object.defineProperty(r, "url", { value: "https://evil.example/" });
        return r;
      },
    }),
    /redirected/,
  );
});
test("unrelated festivals and manual-review strategy keep existing behavior", () => {
  const c = extractFestivalCandidate(
    '<a href="https://tickets.example/">Tickets</a>',
    { ...source, festivalSlug: "other" },
    "now",
  );
  assert.equal(c.ticketsUrl, "https://tickets.example/");
  const m = extractFestivalCandidate(
    fixture("home"),
    { ...source, strategies: ["manual_review"] },
    "now",
  );
  assert.equal(m.ticketsUrl, undefined);
  assert.match(m.warnings[0], /Manual review/);
});

test("production bot English navigation follows translated product slug and Buy control", async () => {
  const pages = new Map(
    [...files()].map(([u, html]) => [
      u === source.url
        ? u
        : u.replaceAll("/es/", "/en/").replaceAll("comprar-entrada", "buy-tickets"),
      html
        .replaceAll("/es/", "/en/")
        .replaceAll("comprar-entrada", "buy-tickets")
        .replaceAll("Comprar entradas", "Buy tickets")
        .replaceAll("Comprar\n", "Buy\n"),
    ]),
  );
  const r = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (u) => {
      assert.ok(pages.has(u));
      return new Response(pages.get(u));
    },
  });
  const c = extractFestivalCandidate(await r.response.text(), source, "now");
  assert.equal(c.ticketStatus, "available");
  assert.deepEqual(c.warnings, []);
});

const announced = () => {
  const e = envelope();
  e.documents[0].html += fixture("announcement");
  return e;
};
test("real second correction: current linked promoter prose supplies Mayhem and Erik without stale Venom", () => {
  const c = extract(announced());
  assert.deepEqual(c.lineup, ["Helloween", "Children Of Bodom", "Mayhem", "Erik Grönwall"]);
  assert.equal(c.lineupScope, "announcement");
  assert.equal(c.status, "partial");
  assert.equal(c.headliners, undefined);
  assert.equal(c.ticketStatus, "available");
  assert.equal(c.ticketsUrl, source.url);
  assert.equal(c.evidence.find((e) => e.field === "lineup").sourceUrl, landing);
  const current = {
    slug: "rock-imperium",
    editionYear: 2027,
    startDate: "2027-07-02",
    endDate: "2027-07-04",
    ticketsUrl: source.url,
    ticketStatus: "available",
    status: "partial",
    headliners: ["Bruce Dickinson", "Children of Bodom", "Helloween"],
    lineup: ["Mayhem", "Erik Grönwall"],
  };
  const r = evaluateCandidate(current, c);
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.reviewReasons, []);
  const missing = evaluateCandidate({ ...current, lineup: [] }, c);
  assert.deepEqual(
    missing.changes.map((x) => x.after),
    ["Mayhem", "Erik Grönwall"],
  );
});
test("future named confirmations and entity-encoded artists are parsed, not a frozen bill", () => {
  const e = announced();
  e.documents[0].html = e.documents[0].html
    .replaceAll("Helloween", "The Offspring")
    .replaceAll("Children Of Bodom", "Sons Of Apollo")
    .replaceAll("Mayhem", "Parkway Drive")
    .replaceAll("Erik Grönwall", "Rock &amp; Roll");
  assert.deepEqual(extract(e).lineup, [
    "The Offspring",
    "Sons Of Apollo",
    "Parkway Drive",
    "Rock & Roll",
  ]);
});
test("first-wave absence never removes reviewed acts or downgrades a full bill", () => {
  const r = evaluateCandidate(
    {
      slug: "rock-imperium",
      editionYear: 2027,
      status: "confirmed",
      headliners: ["Helloween"],
      lineup: ["Venom", "Bruce Dickinson", "Children Of Bodom", "Mayhem", "Erik Grönwall"],
    },
    extract(announced()),
  );
  assert.ok(!r.changes.some((x) => /removed/.test(x.kind) || x.field === "status"));
});
for (const phrase of ["cancelación", "retirada", "no actuará", "sustituye"])
  test(`cancellation/replacement language blocks additive announcement: ${phrase}`, () => {
    const e = announced();
    e.documents[0].html = e.documents[0].html.replace("auténtico lujo", phrase);
    assert.equal(extract(e).lineup, undefined);
    assert.ok(extract(e).warnings.some((w) => /announcement/.test(w)));
  });
test("wrong edition promoter title and unlinked document cannot supply lineup", () => {
  const e = announced();
  e.documents[0].html = e.documents[0].html.replaceAll("2027", "2026");
  assert.equal(extract(e).lineup, undefined);
  const u = envelope();
  u.documents.push({
    url: "https://www.rockimperiumfestival.es/es/primeras-bandas-anunciadas-para-rock-imperium-2027/",
    html: fixture("announcement") + "<p>Venom</p>",
  });
  assert.equal(extract(u).lineup, undefined);
});
test("current year header does not license old-edition announcement paragraphs", () => {
  const e = announced();
  e.documents[0].html = e.documents[0].html.replace("España de 2027", "España de 2026");
  assert.equal(extract(e).lineup, undefined);
});
test("unknown prose subjects fail closed, never becoming artist names", () => {
  const e = announced();
  e.documents[0].html = e.documents[0].html.replace(
    "Mayhem, estandartes",
    "La formación, estandartes",
  );
  assert.equal(extract(e).lineup, undefined);
});
test("future edition follows live prose but never pins poster names or hashes", () => {
  const e = JSON.parse(JSON.stringify(announced()).replaceAll("2027", "2028"));
  assert.deepEqual(extract(e, { ...source, editionYear: 2028 }).lineup, [
    "Helloween",
    "Children Of Bodom",
    "Mayhem",
    "Erik Grönwall",
  ]);
});

test("live English promoter text supplies the same additive confirmations", () => {
  const e = envelope();
  e.documents[0].html += fixture("announcement-en");
  assert.deepEqual(extract(e).lineup, [
    "Helloween",
    "Children Of Bodom",
    "Mayhem",
    "Erik Grönwall",
  ]);
  assert.deepEqual(extract(e).warnings, []);
});
test("English later announcement uses new subjects and blocks explicit withdrawals", () => {
  const e = envelope();
  e.documents[0].html += fixture("announcement-en")
    .replaceAll("Mayhem", "New Band")
    .replaceAll("Erik Grönwall", "Another Artist");
  assert.deepEqual(extract(e).lineup, [
    "Helloween",
    "Children Of Bodom",
    "New Band",
    "Another Artist",
  ]);
  e.documents[0].html += "<p>New Band will not perform.</p>";
  assert.equal(extract(e).lineup, undefined);
});

test("only a unique visible current admission form with trusted action can establish availability", () => {
  for (const change of [
    (h) => "<div hidden>" + h + "</div>",
    (h) => h.replace("<form action=", '<form style="display:none" action='),
    (h) => h.replace("<form action=", '<form aria-disabled="true" action='),
    (h) => h.replace("https://www.madnesslive.es/es/carrito", "https://evil.example/cart"),
    (h) =>
      h.replace(
        "https://www.madnesslive.es/es/carrito",
        "https://user@www.madnesslive.es/es/carrito",
      ),
    (h) =>
      h.replace(
        "https://www.madnesslive.es/es/carrito",
        "https://www.madnesslive.es:8443/es/carrito",
      ),
    (h) => h.replace('method="post"', 'method="get"'),
    (h) => h + h,
    (h) => h.replace("</form>", "<p>Abono agotado</p></form>"),
    (h) => h + '<span id="product-availability">Fuera de stock</span>',
  ]) {
    const e = envelope();
    e.documents[2].html = change(e.documents[2].html);
    const c = extract(e);
    assert.equal(c.ticketStatus, undefined);
    assert(c.warnings.length);
    const r = evaluateCandidate(
      {
        slug: "rock-imperium",
        editionYear: 2027,
        ticketStatus: "available",
        lineup: [],
        headliners: [],
      },
      c,
    );
    assert.equal(r.publishable, false);
    assert(!r.changes.some((change) => change.field === "ticketStatus"));
  }
  const e = envelope();
  e.documents.push({ ...e.documents[2] });
  assert.equal(extract(e).ticketStatus, undefined);
});
test("hidden controls and historical footer sellout copy do not create or negate live current stock", () => {
  const e = envelope();
  e.documents[2].html += "<footer>Rock Imperium 2026: Abono agotado</footer>";
  assert.equal(extract(e).ticketStatus, "available");
  const hidden = envelope();
  hidden.documents[2].html = hidden.documents[2].html.replace(
    'type="submit"',
    'hidden type="submit"',
  );
  assert.equal(extract(hidden).ticketStatus, undefined);
});

test("reviewed English cart path aliases both preserve the current ordinary pass", () => {
  for (const action of [
    "https://www.madnesslive.es/en/carrito",
    "https://www.madnesslive.es/en/cart",
  ]) {
    const e = envelope();
    e.documents[2].html = e.documents[2].html.replace(
      "https://www.madnesslive.es/es/carrito",
      action,
    );
    assert.equal(extract(e).ticketStatus, "available");
  }
});

test("inert links cannot establish or contradict the live organizer-to-seller route", () => {
  const ghost = direct();
  ghost.home = `<title>Rock Imperium Festival 2027</title><template><a href="${category}">Tickets</a></template>`;
  assert.equal(extract(ghost).ticketStatus, undefined);

  const mixed = direct();
  mixed.home += `<div hidden><a href="${landing}">Archived gateway</a></div>`;
  assert.equal(extract(mixed).ticketStatus, "available");

  const staged = direct();
  staged.documents[0].html = `<title>Rock Imperium Festival 2027</title>
    <section inert><h2 class="product-title"><a href="${product}">Abono Rock Imperium Festival 2027</a></h2></section>`;
  assert.equal(extract(staged).ticketStatus, undefined);
});

// Reduced from the official 2026-11-26 category: product-title moved onto the anchor.
const anchorCategory = () =>
  fixture("category")
    .replace(/<h5[^>]*>\s*<a /g, '<a class="h3 product-title d-block" ')
    .replace(/<\/a>\s*<\/h5>/g, "</a>");
test("current anchor product headings retain unique ordinary-pass discovery", () => {
  assert.equal(findRockImperiumProduct({ url: category, html: anchorCategory() }, 2027), product);
  for (const wrapper of ["hidden", 'aria-hidden="true"', 'style="display:none"']) {
    assert.equal(
      findRockImperiumProduct(
        { url: category, html: `<div ${wrapper}>${anchorCategory()}</div>` },
        2027,
      ),
      undefined,
    );
  }
  assert.equal(
    findRockImperiumProduct(
      { url: category, html: anchorCategory().replaceAll("2041-", "9999-") + anchorCategory() },
      2027,
    ),
    undefined,
  );
  assert.equal(
    findRockImperiumProduct(
      {
        url: category,
        html: anchorCategory().replace("Abono Rock Imperium", "VIP Abono Rock Imperium"),
      },
      2027,
    ),
    undefined,
  );
});
test("four-day title starts at the first day; invalid sequences cannot match a valid suffix", () => {
  for (const [days, start, end] of [
    ["1-2-3-4", "01", "04"],
    ["29-30-31", "29", "31"],
    ["2-3", "02", "03"],
    ["1-3-4", undefined],
    ["0-1-2-3", undefined],
    ["30-31-32", undefined],
    ["1-2-3-4-5-6-7-8", undefined],
    ["4-3-2", undefined],
  ]) {
    const e = direct();
    e.home = e.home.replace("2-3-4", days);
    const c = extract(e);
    assert.equal(c.startDate, start && `2027-07-${start}`);
    assert.equal(c.endDate, end && `2027-07-${end}`);
  }
});
test("four-day current anchor category fetches the ordinary product and keeps dates review-gated", async () => {
  const pages = new Map([
    [source.url, fixture("direct-home").replace("2-3-4", "1-2-3-4")],
    [category, anchorCategory()],
    [product, fixture("product")],
  ]);
  const requests = [];
  const r = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url) => {
      requests.push(url);
      assert(pages.has(url));
      return new Response(pages.get(url));
    },
  });
  assert.deepEqual(requests, [...pages.keys()]);
  const c = extractFestivalCandidate(await r.response.text(), source, "2026-11-26T18:44:40Z");
  assert.equal(c.ticketStatus, "available");
  assert.equal(c.startDate, "2027-07-01");
  assert.equal(c.endDate, "2027-07-04");
  assert.deepEqual(c.warnings, []);
  assert.equal(c.lineup, undefined);
  const review = evaluateCandidate(
    {
      slug: "rock-imperium",
      editionYear: 2027,
      headliners: [],
      lineup: [],
      status: "partial",
      startDate: "2027-07-02",
      endDate: "2027-07-04",
      ticketStatus: "available",
      ticketsUrl: source.url,
    },
    c,
  );
  assert(review.reviewReasons.length > 0);
});

const listedPrice =
  '<div class="product-prices"><span class="current-price">' +
  '<span class="current-price-value" content="215">215,00&nbsp;€</span></span></div>';
const observedAt = "2026-12-01T17:00:00.000Z";

test("the linked product supplies only its displayed standard-pass price with unknown fees", () => {
  const bundle = direct();
  bundle.documents.at(-1).html +=
    listedPrice +
    '<p><input type="checkbox">Garantía de devolución: 19,00 €</p>' +
    '<aside><span class="current-price-value">10,00 €</span></aside>';
  const proposal = extractRockImperiumOffers(bundle, source, observedAt);
  assert.equal(proposal.sourceUrl, product);
  assert.equal(proposal.offers.length, 1);
  assert.equal(proposal.offers[0].kind, "standard_pass");
  assert.deepEqual(proposal.offers[0].price, {
    amountMinor: 21500,
    currency: "EUR",
    fees: "unknown",
  });
  assert.equal(proposal.offers[0].status, "unknown");
  assert.equal(proposal.offers[0].saleDateText, null);
});

test("Rock Imperium price fails closed on hidden, contradictory, duplicate or wrong-product evidence", () => {
  for (const html of [
    "",
    '<div style="display:none">' + listedPrice + "</div>",
    listedPrice.replace('content="215"', 'content="234"'),
    listedPrice + listedPrice,
    listedPrice.replace("€", "$"),
  ]) {
    const bundle = direct();
    bundle.documents.at(-1).html += html;
    assert.throws(() => extractRockImperiumOffers(bundle, source, observedAt));
  }
  const bundle = direct();
  bundle.documents.at(-1).html += listedPrice;
  bundle.documents.at(-1).url = product + "?session=not-stable";
  assert.throws(() => extractRockImperiumOffers(bundle, source, observedAt));
});

test("the adapter's default source drives the database-free preview", async () => {
  const previewSource = createRockImperiumPreviewSource(source.editionYear);
  assert.equal(previewSource.url, source.url);
  assert.ok(isRockImperiumSource(previewSource));
  assert.ok(isRockImperiumOfferTarget(previewSource.festivalSlug, previewSource.url));
  const pages = new Map([
    [source.url, fixture("direct-home")],
    [category, fixture("category")],
    [product, fixture("product") + listedPrice],
  ]);
  const requests = [];
  const preview = await collectRockImperiumOffers(["--year=2027"], {
    fetchImpl: async (url) => {
      requests.push(url);
      assert.ok(pages.has(url));
      return new Response(pages.get(url));
    },
  });
  assert.deepEqual(requests, [...pages.keys()]);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.writes, false);
  assert.equal(preview.proposal.sourceUrl, product);
});

test("collection and disconnect errors yield distinct diagnostics without driver details", async () => {
  const diagnostics = [];
  const code = await runRockImperiumCollection(
    ["--year=2027", "--stage-pending", "--edition-id=test"],
    {
      openDatabase: async () => ({
        festivalSource: {
          findMany: async () => {
            throw new Error("private connection details");
          },
        },
        $disconnect: async () => {
          throw new Error("private disconnect details");
        },
      }),
      output: {
        log: () => assert.fail("Failed collection cannot report success"),
        error: (message) => diagnostics.push(message),
      },
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(diagnostics, [
    "rock_imperium_collection_failed: check exact edition, source and product; no approval performed",
    "rock_imperium_disconnect_failed: check the command result before retrying",
  ]);
});

const newsUrl = source.url + "es/official-announcement-rock-imperium-festival-2027/";
const newsTitle = "ROCK IMPERIUM FESTIVAL 2027 CIERRA SU CARTEL Y ANUNCIA LA DISTRIBUCIÓN POR DÍAS";
const newsCard = (url = newsUrl) => `<div class="dt-blog-shortcode">
  <article class="category-noticias"><h2 class="entry-title">
    <a href="${url}">${newsTitle}</a>
  </h2></article>
</div>`;
const newsArticle = `<head><link rel="canonical" href="${newsUrl}"></head><h1>${newsTitle}</h1>
<article class="type-post category-noticias"><div class="wpb_text_column">
<p>Rock Imperium Festival 2027 presenta su cartel completo y la distribución de bandas por días
para su sexta edición.</p>
<p>A los nombres ya anunciados, encabezados por EVANESCENCE y EDGUY, se incorporan ahora ACCEPT y OVERKILL.</p>
<p>A historical reference mentions HELLOWEEN.</p>
</div></article>`;

test("Rock Imperium follows the current organizer news card and reviews only additive names", async () => {
  const pages = files();
  pages.set(source.url, pages.get(source.url) + newsCard());
  pages.set(newsUrl, newsArticle);
  const seen = [];
  const fetched = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url, opts) => {
      seen.push(url);
      assert.ok(pages.has(url));
      if (url === newsUrl) assert.equal(opts.redirect, "error");
      return new Response(pages.get(url));
    },
  });
  assert.equal(seen.at(-1), newsUrl);
  const c = extractFestivalCandidate(await fetched.response.text(), source, "2026-12-01T22:00:00Z");
  assert.deepEqual(c.lineup, ["EVANESCENCE", "EDGUY", "ACCEPT", "OVERKILL"]);
  assert.equal(c.headliners, undefined);
  assert.equal(c.status, undefined);
  assert.equal(c.lineupScope, "announcement");
  assert.equal(c.evidence.find((e) => e.field === "lineup").sourceUrl, newsUrl);
  assert.equal(c.ticketStatus, "available");
  const current = {
    ...c,
    slug: source.festivalSlug,
    headliners: ["Evanescence"],
    lineup: ["Previously reviewed"],
    status: "confirmed",
  };
  const proposal = evaluateCandidate(current, c);
  assert.equal(proposal.publishable, false);
  assert.deepEqual(
    proposal.changes.map((item) => item.kind),
    ["artist_added", "artist_added", "artist_added"],
  );
  assert.deepEqual(proposal.reviewReasons, [
    "Rock Imperium lineup announcement requires protected review",
  ]);
  const replay = evaluateCandidate(
    { ...current, lineup: [...current.lineup, "Edguy", "Accept", "Overkill"] },
    c,
  );
  assert.deepEqual(replay.changes, []);
  assert.deepEqual(replay.reviewReasons, []);
});

test("Rock Imperium rejects the wrong organizer article without losing independent ticket evidence", () => {
  const e = envelope();
  e.home += newsCard();
  for (const html of [
    newsArticle.replace(newsUrl, source.url + "es/old/"),
    newsArticle.replace("Festival 2027 presenta", "Festival 2026 presenta"),
    newsArticle.replace("ACCEPT y OVERKILL", "ACCEPT y ACCEPT"),
    newsArticle.replace("</article>", ""),
    newsArticle.replace("</article>", "<p>ACCEPT no podrá actuar en Cartagena.</p></article>"),
  ]) {
    const c = extract({ ...e, documents: [...e.documents, { url: newsUrl, html }] });
    assert.equal(c.lineup, undefined);
    assert.equal(c.ticketStatus, "available");
    const current = {
      ...c,
      slug: source.festivalSlug,
      lineup: [],
      headliners: [],
      ticketStatus: "unknown",
    };
    const result = evaluateCandidate(current, c);
    assert.deepEqual(result.reviewReasons, []);
    assert.deepEqual(
      result.changes.map(({ field }) => field),
      ["ticketStatus"],
    );
    assert.equal(result.publishable, true);
  }
});

test("Rock Imperium refuses off-origin, wrong-season and ambiguous organizer news links", async () => {
  const { findRockImperiumLineupArticle } =
    await import("../lib/ingestion/adapters/rock-imperium.ts");
  const home = envelope().home;
  for (const card of [
    newsCard(newsUrl.replace("www.rockimperiumfestival.es", "example.com")),
    newsCard(newsUrl.replace("2027", "2026")),
    newsCard() + newsCard(newsUrl.replace("official-", "second-")),
  ])
    assert.equal(findRockImperiumLineupArticle(home + card, source), undefined);
});

test("the English gateway follows only its verified Spanish edition alternate for lineup evidence", async () => {
  const alternate = source.url + "es/";
  const pages = files();
  const home = pages.get(source.url);
  pages.set(
    source.url,
    home.replace(
      "</title>",
      `</title>
    <link rel="canonical" href="${source.url}en/">
    <link rel="alternate" hreflang="es" href="${alternate}">
  `,
    ),
  );
  pages.set(
    alternate,
    home.replace("</title>", `</title><link rel="canonical" href="${alternate}">`) + newsCard(),
  );
  pages.set(newsUrl, newsArticle);
  const seen = [];
  const fetched = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url, opts) => {
      seen.push(url);
      assert.ok(pages.has(url));
      if ([alternate, newsUrl].includes(url)) assert.equal(opts.redirect, "error");
      return new Response(pages.get(url));
    },
  });
  assert.deepEqual(seen.slice(-2), [alternate, newsUrl]);
  const c = extractFestivalCandidate(await fetched.response.text(), source, "2026-12-01T22:00:00Z");
  assert.deepEqual(c.lineup, ["EVANESCENCE", "EDGUY", "ACCEPT", "OVERKILL"]);
  assert.equal(c.ticketStatus, "available");
});

test("an organizer cancellation amendment invalidates the closing lineup", () => {
  const amendment = "<p>Por motivos ajenos al festival, ACCEPT no actuarán en Cartagena.</p>";
  const e = envelope();
  e.home += newsCard();
  e.documents.push({
    url: newsUrl,
    html: newsArticle.replace("</article>", amendment + "</article>"),
  });
  const c = extract(e);
  assert.equal(c.lineup, undefined);
  assert.equal(c.ticketStatus, "available");
});

test("Rock Imperium retains official lineup evidence when the unrelated ticket gateway is absent", () => {
  const e = envelope();
  e.home = "<title>Rock Imperium Festival 2027</title>" + newsCard();
  e.documents = [{ url: newsUrl, html: newsArticle }];
  const c = extract(e);
  assert.deepEqual(c.lineup, ["EVANESCENCE", "EDGUY", "ACCEPT", "OVERKILL"]);
  assert.equal(c.ticketStatus, undefined);
});

test("Rock Imperium counts exhausted supplemental network retries without inventing evidence", async () => {
  const pages = files();
  pages.set(source.url, pages.get(source.url) + newsCard());
  const seen = [];
  const fetched = await fetchSource(source, {
    maxAttempts: 2,
    sleep: async () => {},
    fetchImpl: async (url) => {
      seen.push(url);
      if (url === newsUrl) throw new Error("Synthetic network error");
      return new Response(pages.get(url));
    },
  });
  assert.equal(fetched.attempts, seen.length);
  assert.equal(seen.filter((url) => url === newsUrl).length, 2);
  const c = extractFestivalCandidate(await fetched.response.text(), source, "2026-12-01T22:00:00Z");
  assert.equal(c.lineup, undefined);
  assert.equal(c.ticketStatus, "available");
});

test("seller HTTP and transport failures retain independently verified organizer lineup", async () => {
  for (const transport of [false, true]) {
    const pages = files();
    pages.set(source.url, pages.get(source.url) + newsCard());
    pages.set(newsUrl, newsArticle);
    const seen = [];
    const fetched = await fetchSource(source, {
      maxAttempts: 2,
      sleep: async () => {},
      fetchImpl: async (url) => {
        seen.push(url);
        if (url === landing) {
          if (transport) throw new Error("Synthetic ticket gateway failure");
          return new Response("Seller unavailable", { status: 503 });
        }
        return new Response(pages.get(url));
      },
    });
    assert.equal(fetched.attempts, seen.length);
    assert.ok(seen.includes(newsUrl));
    assert.equal(fetched.response.status, 200);
    assert.deepEqual(fetched.partialFailure, {
      error: "Rock Imperium ticket seller check failed",
      httpStatus: transport ? undefined : 503,
    });
    const c = extractFestivalCandidate(
      await fetched.response.text(),
      source,
      "2026-12-01T22:00:00Z",
    );
    assert.deepEqual(c.lineup, ["EVANESCENCE", "EDGUY", "ACCEPT", "OVERKILL"]);
    assert.equal(c.ticketStatus, undefined);
  }
});

test("the ingestion runner preserves lineup evidence without resetting seller failure health", async () => {
  const directory = mkdtempSync(join(tmpdir(), "rock-imperium-health-"));
  try {
    const pages = files();
    pages.set(source.url, pages.get(source.url) + newsCard());
    pages.set(newsUrl, newsArticle);
    const current = {
      ...extract(envelope()),
      slug: source.festivalSlug,
      lineup: [],
      headliners: [],
      status: "confirmed",
    };
    let sellerDown = false;
    let now = new Date("2026-12-01T22:00:00Z");
    const stateFile = join(directory, "state.json");
    const run = () =>
      runIngestion({
        sources: [source],
        festivals: [current],
        outputDirectory: directory,
        stateFile,
        failureThreshold: 2,
        now: () => now,
        fetchOptions: {
          maxAttempts: 1,
          fetchImpl: async (url) =>
            sellerDown && url === landing
              ? new Response("", { status: 503 })
              : new Response(pages.get(url)),
        },
      });
    assert.equal((await run()).status, "healthy");
    sellerDown = true;
    now = new Date("2026-12-02T22:00:00Z");
    assert.equal((await run()).status, "degraded");
    now = new Date("2026-12-03T22:00:00Z");
    const result = await run();
    assert.equal(result.status, "failed");
    assert.equal(result.fetchErrors, 1);
    assert.equal(result.reviewRequired, 1);
    const state = JSON.parse(readFileSync(stateFile, "utf8")).sources[source.festivalSlug];
    assert.equal(state.consecutiveFailures, 2);
    assert.equal(state.lastSuccessfulCheck, "2026-12-01T22:00:00.000Z");
    assert.equal(state.lastSuccessfulExtraction, now.toISOString());
    assert.equal(state.lastFailure.httpStatus, 503);
    const artifact = JSON.parse(
      readFileSync(join(directory, source.festivalSlug + ".json"), "utf8"),
    );
    assert.deepEqual(artifact.result.candidate.lineup, [
      "EVANESCENCE",
      "EDGUY",
      "ACCEPT",
      "OVERKILL",
    ]);
    assert.equal(artifact.result.candidate.ticketStatus, undefined);
    sellerDown = false;
    now = new Date("2026-12-04T22:00:00Z");
    assert.equal((await run()).status, "healthy");
    const recovered = JSON.parse(readFileSync(stateFile, "utf8")).sources[source.festivalSlug];
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.lastSuccessfulCheck, now.toISOString());
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
