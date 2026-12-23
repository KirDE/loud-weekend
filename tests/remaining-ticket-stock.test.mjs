import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { load } from "cheerio";
import {
  observeTicketSupplement,
  ticketSupplementPurchaseUrl,
  ticketSupplementUrl,
  TICKET_SUPPLEMENT,
} from "../lib/ingestion/ticket-supplements.ts";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { parserSource } from "./support/parser-source.ts";

for (const [slug, url, primaryPath, strategy, providerId, replacement, dates] of [
  [
    "pinkpop",
    "https://www.pinkpop.nl/",
    "official-markup/pinkpop-lineup-2027.html",
    "official_markup",
    "1884453946",
    "1334453947",
    { startDate: "2027-06-18", endDate: "2027-06-20" },
  ],
  [
    "eurockeennes",
    "https://www.eurockeennes.fr/",
    "ticket-status/eurockeennes-primary.html",
    "html_fallback",
    "https://www.eurockeennes.fr/achat",
    "https://www.eurockeennes.fr/achat/",
    { startDate: "2027-07-02", endDate: "2027-07-05" },
  ],
]) {
  const source = parserSource(slug, { url, strategies: [strategy] });
  const stockUrl = ticketSupplementUrl(source);
  const stock = readFileSync(
    new URL(`./fixtures/ticket-status/${slug}-ordinary-stock.html`, import.meta.url),
    "utf8",
  );
  const primary = readFileSync(new URL(`./fixtures/${primaryPath}`, import.meta.url), "utf8");
  const observe = (html, proof = dates) => observeTicketSupplement(html, source, stockUrl, proof);
  const extract = (body, html) =>
    extractFestivalCandidate(
      JSON.stringify({ kind: TICKET_SUPPLEMENT, body, ticket: { url: stockUrl, html } }),
      source,
      "2026-11-22T12:25:00Z",
    );

  test(`${slug}: reads the purchase control and current price`, () => {
    const changed = stock
      .replaceAll(providerId, replacement)
      .replace(slug === "pinkpop" ? "€ 315" : "219€", slug === "pinkpop" ? "€ 267" : "267€");
    const candidate = extract(primary, changed);
    assert.equal(candidate.ticketStatus, "available", candidate.warnings.join("; "));
    assert.equal(candidate.ticketsUrl, ticketSupplementPurchaseUrl(source));
    const proof = candidate.evidence.find((item) => item.field === "ticketStatus");
    assert.equal(proof.sourceUrl, stockUrl);
    assert.ok(proof.excerpt.includes(replacement));
    assert.ok(proof.excerpt.includes("267"));
    if (slug === "pinkpop") assert.ok(!proof.excerpt.includes(providerId));
  });

  for (const [label, change] of [
    ["prior edition", (html) => html.replaceAll("2027", "2026")],
    ["block page", () => "<html><title>Access denied</title></html>"],
    [
      "hidden controls",
      (html) =>
        html.replace("<body>", "<body><section hidden>").replace("</body>", "</section></body>"),
    ],
    [
      "disabled controls",
      (html) =>
        html
          .replace("<body>", "<body><section aria-disabled='true'>")
          .replace("</body>", "</section></body>"),
    ],
    [
      "missing provider",
      (html) =>
        html.replaceAll(
          /(?:www\.ticketmaster\.nl|www\.eurockeennes\.fr(?=\/achat))/g,
          "foreign.test",
        ),
    ],
    [
      "sold out",
      (html) =>
        slug === "pinkpop"
          ? html.replace("Regulier</h3>", "Regulier</h3><span>Uitverkocht</span>")
          : html.replaceAll('spandispo">Disponible', 'spandispo">Épuisé'),
    ],
  ])
    test(`${slug}: ${label} never establishes availability`, () => {
      const observation = observe(change(stock));
      assert.equal(observation.status, undefined);
      assert.ok(observation.warning);
    });

  test(`${slug}: missing primary dates cannot be supplied by the secondary stock document`, () => {
    const candidate = extract("<html></html>", stock);
    assert.equal(candidate.ticketSupplement, undefined);
    assert.equal(candidate.ticketStatus, undefined);
    assert.ok(
      candidate.warnings.some((warning) =>
        warning.includes("current organizer edition dates absent"),
      ),
    );
  });

  test(`${slug}: only the registered organizer endpoint may produce the supplement`, () => {
    assert.equal(
      observeTicketSupplement(stock, source, "https://foreign.test/tickets", dates).status,
      undefined,
    );
    for (const change of [
      { url: "https://foreign.test/" },
      { fetchUrl: url },
      { strategies: ["manual_review"] },
    ]) {
      assert.equal(ticketSupplementUrl({ ...source, ...change }), undefined);
    }
  });

  if (slug === "eurockeennes") {
    function lowStock(change = () => {}) {
      const $ = load(stock);
      const card = $(".unbilletjour:contains('4 JOURS')");
      card.removeClass("disponible").addClass("bientotepuise");
      card.find("#blocdispomin").html('<span class="spanepui">Bientôt épuisé</span>');
      card.find("#blocdispo").addClass("lesderniersbill");
      change(card);
      return $.html();
    }

    test("Eurockéennes records low stock and its four-day evidence from the ticket page", () => {
      const candidate = extract(primary, lowStock());
      assert.equal(candidate.ticketStatus, "low", candidate.warnings.join("; "));
      assert.deepEqual(candidate.warnings, []);
      assert.equal(candidate.ticketsUrl, ticketSupplementPurchaseUrl(source));
      assert.equal(candidate.ticketSupplement.ticketUrl, stockUrl);
      assert.deepEqual(candidate.fieldEditionYears.ticketStatus, [source.editionYear]);
      for (const field of ["ticketStatus", "ticketsUrl"]) {
        const proof = candidate.evidence.find((item) => item.field === field);
        assert.equal(proof.sourceUrl, stockUrl);
        assert.ok(proof.excerpt.includes("4 JOURS; 219€; Bientôt épuisé"));
        assert.ok(proof.excerpt.includes(providerId));
        assert.ok(!proof.excerpt.includes("Disponible"));
      }
    });

    test("Eurockéennes reads the low pass price and ignores scarcity on a shorter pass", () => {
      const changed = lowStock((card) => card.find(".prixbill").text("237€"));
      assert.equal(observe(changed).status, "low");
      assert.match(observe(changed).excerpt, /237€/);
      const swapped = changed.replace("4 JOURS", "2 JOURS").replace("3 JOURS", "4 JOURS");
      assert.equal(observe(swapped).status, "available");
    });

    for (const [label, change] of [
      ["missing card class", (card) => card.removeClass("bientotepuise")],
      ["conflicting card class", (card) => card.addClass("disponible")],
      ["sold-out card", (card) => card.addClass("epuise")],
      ["sold-out label", (card) => card.find(".spanepui").text("Épuisé")],
      ["future sale", (card) => card.find(".spanepui").text("Bientôt disponible")],
      ["wrong label class", (card) => card.find(".spanepui").removeClass("spanepui")],
      ["misplaced label", (card) => card.find(".spanepui").wrap("<div>")],
      ["extra label", (card) => card.find("#blocdispomin").append("<span>Disponible</span>")],
      ["separate sellout", (card) => card.find("a").append("<strong>Épuisé</strong>")],
      ["unavailable pass", (card) => card.append("<span>Indisponible</span>")],
      ["missing reservation class", (card) => card.find("#blocdispo").removeClass()],
      ["wrong reservation text", (card) => card.find("#blocdispo").text("Liste d’attente")],
      ["disabled reservation", (card) => card.find("#blocdispo").attr("aria-disabled", "true")],
      ["hidden reservation", (card) => card.find("#blocdispo").attr("hidden", "")],
      ["disabled checkout", (card) => card.find("a").addClass("disabled")],
      ["foreign checkout", (card) => card.find("a").attr("href", "https://foreign.test/achat")],
      ["missing price", (card) => card.find(".prixbill").remove()],
      ["other tariff", (card) => card.find(".datebilletjour").text("4 JOURS VIP")],
      ["wrong section", (card) => card.closest(".secpass27").removeClass("secpass27")],
      ["duplicate pass", (card) => card.after(card.clone())],
    ]) {
      test(`Eurockéennes rejects low stock with ${label}`, () => {
        const observation = observe(lowStock(change));
        assert.equal(observation.status, undefined);
        assert.ok(observation.warning);
        assert.equal(observation.excerpt, "");
      });
    }

    test("Eurockéennes rejects low stock when ticket dates differ from the primary dates", () => {
      const candidate = extract(primary, lowStock().replace("2, 3, 4 et 5", "3, 4, 5 et 6"));
      assert.equal(candidate.ticketStatus, undefined);
      assert.equal(candidate.ticketSupplement, undefined);
      assert.ok(candidate.warnings.some((warning) => warning.includes("dates disagree")));
    });

    test("Eurockéennes keeps checkout separate from the exact stock evidence route", () => {
      assert.equal(stockUrl, "https://www.eurockeennes.fr/billetterie/");
      assert.equal(ticketSupplementPurchaseUrl(source), "https://www.eurockeennes.fr/achat/");
      assert.equal(
        observeTicketSupplement(stock, source, ticketSupplementPurchaseUrl(source), dates).status,
        undefined,
      );
    });

    for (const [label, html] of [
      ["different dates in the same year", stock.replace("2, 3, 4 et 5", "3, 4, 5 et 6")],
      [
        "foreign canonical URL",
        stock.replace("https://www.eurockeennes.fr/billetterie/", "https://foreign.test/"),
      ],
      ["only shorter passes available", stock.replace("4 JOURS", "5 JOURS")],
      ["duplicate four-day passes", stock.replace("3 JOURS", "4 JOURS")],
      ["only commented-out four-day card", stock.replace("4 JOURS", "<!-- 4 JOURS -->")],
    ]) {
      test(`Eurockéennes rejects ${label}`, () => {
        assert.equal(observe(html).status, undefined);
      });
    }
  }
}

test("Pinkpop weekend benefits may include an extra opening show without losing stock evidence", () => {
  const source = parserSource("pinkpop", { url: "https://www.pinkpop.nl/" });
  const stock = readFileSync(
    new URL("./fixtures/ticket-status/pinkpop-ordinary-stock.html", import.meta.url),
    "utf8",
  );
  const observe = (summary) =>
    observeTicketSupplement(
      stock.replace("Toegang tot het festivalterrein en de Festivalcamping", summary),
      source,
      ticketSupplementUrl(source),
      { startDate: "2027-06-18", endDate: "2027-06-20" },
    );
  assert.equal(
    observe(
      "Toegang tot het festivalterrein (incl. openingsshow op donderdag 17 juni) en festivalcamping",
    ).status,
    "available",
  );
  for (const summary of [
    "Alleen festivalcamping",
    "Toegang tot het festivalterrein",
    "Toegang tot het festivalterrein (incl. uitverkocht) en festivalcamping",
    "Geen toegang tot het festivalterrein en de Festivalcamping",
  ])
    assert.equal(observe(summary).status, undefined);
});
