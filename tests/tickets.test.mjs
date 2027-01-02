import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ticketPresentation, hasAvailableTickets } from "../lib/tickets.ts";
import { festivalMusicEvent } from "../lib/seo.ts";
import { FestivalComparisonTicket } from "../components/FestivalComparison.tsx";
import { FestivalDetail } from "../components/FestivalDetail.tsx";
import { LanguageProvider, translate } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { festival } from "./support/catalog.ts";

const cases = [
  ["available", "officialTickets"],
  ["low", "ticketsLow"],
  ["not_on_sale", "ticketsNotOnSale"],
  ["sold_out", "ticketsSoldOut"],
  ["day_tickets_only", "ticketsDayOnly"],
  ["sales_ended", "ticketsSalesEnded"],
  ["unavailable", "ticketsUnavailable"],
  ["unknown", "ticketsUnknown"],
];
// The organizer can still sell other tickets, so these states always lead to its site.
const passSoldOut = ["sold_out", "day_tickets_only"];

for (const [status, label] of cases) {
  test(`${status} preserves ticket UI and filters without an unpriced structured offer`, () => {
    const item = {
      ...festival,
      ticketStatus: status,
      ticketsUrl: "https://festival.example.test/tickets",
    };
    const before = structuredClone(item);
    assert.deepEqual(ticketPresentation(item), { status, href: item.ticketsUrl, label });
    assert.equal(hasAvailableTickets(item), ["available", "low"].includes(status));
    const event = festivalMusicEvent(item);
    assert.equal(event.offers, undefined);
    for (const language of ["en", "de", "ru"]) {
      const html = renderToStaticMarkup(
        h(
          LanguageProvider,
          { initialLanguage: language },
          h(
            LocalPlannerProvider,
            null,
            h(FestivalDetail, { item, festivals: [item], artistSlugs: {} }),
          ),
        ),
      );
      assert.ok(html.includes(`data-ticket-status="${status}"`));
      assert.ok(html.includes(translate(language, label).replaceAll("&", "&amp;")));
      if (status !== "available") assert.ok(!html.includes(translate(language, "officialTickets")));
    }
    assert.deepEqual(item, before);
  });
}

test("a pass sellout names the pass and mentions day tickets only in their own state", () => {
  const texts = {
    en: ["Festival pass sold out", "Festival pass sold out, day tickets on sale"],
    de: ["Festivalpass ausverkauft", "Festivalpass ausverkauft, Tagestickets im Verkauf"],
    ru: [
      "Абонементы на фестиваль распроданы",
      "Абонементы на фестиваль распроданы, в продаже билеты на отдельные дни",
    ],
  };
  for (const [language, expected] of Object.entries(texts))
    for (const [index, ticketStatus] of passSoldOut.entries()) {
      const item = { ...festival, ticketStatus, ticketsUrl: undefined };
      const html = renderToStaticMarkup(
        h(
          LanguageProvider,
          { initialLanguage: language },
          h(
            LocalPlannerProvider,
            null,
            h(FestivalDetail, { item, festivals: [item], artistSlugs: {} }),
          ),
        ),
      );
      const [, link] = html.match(/<a ([^>]*data-ticket-status="[^"]*"[^>]*>[^<]*)</);
      assert.ok(link.startsWith(`href="${item.officialUrl}"`));
      assert.ok(link.endsWith(`>${translate(language, "festivalWebsite")}`));
      const state = `<p data-ticket-status="${ticketStatus}"><strong>${expected[index]}</strong>`;
      assert.ok(html.includes(state));
    }
});

test("missing links and legacy unavailable never invent sold-out or actionable offers", () => {
  for (const [status] of cases) {
    const item = { ...festival, ticketStatus: status, ticketsUrl: undefined };
    assert.equal(festivalMusicEvent(item).offers, undefined);
    assert.equal(hasAvailableTickets(item), false);
    const presentation = ticketPresentation(item);
    assert.equal(presentation.href, passSoldOut.includes(status) ? item.officialUrl : undefined);
    assert.equal(presentation.status, status === "available" ? "unknown" : status);
  }
  for (const status of ["unknown", "unavailable"]) {
    assert.equal(
      festivalMusicEvent({
        ...festival,
        ticketStatus: status,
        ticketsUrl: "https://festival.example.test/tickets",
      }).offers,
      undefined,
    );
  }
});

test("unticketed admission is explicit across ingestion, EN/DE/RU, filters and SEO", () => {
  for (const ticketsUrl of [undefined, "https://festival.example.test/camping"]) {
    const item = { ...festival, ticketStatus: "free", ticketsUrl };
    assert.deepEqual(ticketPresentation(item), {
      status: "free",
      href: item.officialUrl,
      label: "ticketsFree",
    });
    assert.equal(hasAvailableTickets(item), false); // The filter is paid ticket inventory, not admission.
    assert.equal(festivalMusicEvent(item).isAccessibleForFree, true);
    assert.equal(festivalMusicEvent(item).offers, undefined);
    for (const language of ["en", "de", "ru"]) {
      const html = renderToStaticMarkup(
        h(
          LanguageProvider,
          { initialLanguage: language },
          h(
            LocalPlannerProvider,
            null,
            h(FestivalDetail, { item, festivals: [item], artistSlugs: {} }),
          ),
        ),
      );
      assert.ok(html.includes('data-ticket-status="free"'));
      assert.ok(html.includes(translate(language, "ticketsFree")));
      assert.ok(!html.includes(translate(language, "officialTickets")));
      assert.ok(!html.includes(translate(language, "ticketsInfo")));
      assert.ok(!html.includes("https://festival.example.test/camping"));
    }
  }
  assert.equal(festivalMusicEvent(festival).isAccessibleForFree, undefined);
});

// Render the very same ticket cell used by mixed-festival comparisons, including
// ancillary links and missing official URLs (never fall back to a paid extras URL).
test("comparison ticket cells preserve free and paid semantics in EN/DE/RU", () => {
  for (const language of ["en", "de", "ru"]) {
    for (const [status, label] of [["free", "ticketsFree"], ...cases]) {
      for (const ticketsUrl of [undefined, "https://festival.example.test/camping"]) {
        for (const officialUrl of [undefined, "https://festival.example.test/"]) {
          const item = { ...festival, ticketStatus: status, ticketsUrl, officialUrl };
          const html = renderToStaticMarkup(
            h(
              LanguageProvider,
              { initialLanguage: language },
              h(FestivalComparisonTicket, { item }),
            ),
          );
          const expectedLabel = status === "available" && !ticketsUrl ? "ticketsUnknown" : label;
          assert.ok(html.includes(translate(language, expectedLabel).replaceAll("&", "&amp;")));
          if (status === "free") {
            assert.ok(!html.includes("https://festival.example.test/camping"));
            assert.ok(!html.includes(translate(language, "officialTickets")));
            assert.equal(
              html.includes('<a href="https://festival.example.test/"'),
              Boolean(officialUrl),
            );
          } else
            assert.equal(
              html.includes('<a href="https://festival.example.test/camping"'),
              Boolean(ticketsUrl),
            );
          if (passSoldOut.includes(status) && !ticketsUrl)
            assert.equal(
              html.includes('<a href="https://festival.example.test/"'),
              Boolean(officialUrl),
            );
        }
      }
    }
  }
});
