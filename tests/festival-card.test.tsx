import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalExplorer } from "../components/FestivalExplorer";
import { LanguageProvider, translate, type Language } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { TodayProvider } from "../components/Today";
import type { Festival } from "../lib/domain/festival";
import { festival } from "./support/catalog";

const base: Festival = { ...festival, ticketsUrl: "https://festival.example.test/tickets/" };
const observed = { sourceUrl: festival.officialUrl, observedAt: "2026-11-22T18:56:40.000Z" };

function readCard(language: Language, fields: Partial<Festival>) {
  const $ = load(
    renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>
          <TodayProvider today="2027-01-10">
            <FestivalExplorer festivals={[{ ...base, ...fields }]} />
          </TodayProvider>
        </LocalPlannerProvider>
      </LanguageProvider>,
    ),
  );
  const card = $(".festivalCard");
  assert.equal(card.length, 1);
  const text = (selector: string) => card.find(selector).text();
  return {
    tickets: text(".cardFoot > b"),
    badge: text(".festivalCard > a .status"),
    date: text(".date").trim(),
    place: text(".location"),
    acts: text(".artists"),
    logo: card.find(".festivalLogo").length,
  };
}

const tickets: Record<Language, Partial<Record<Festival["ticketStatus"], string>>> = {
  en: {
    available: "Tickets available",
    low: "Few tickets left",
    not_on_sale: "Not yet on sale",
    sold_out: "Festival pass sold out",
    day_tickets_only: "Festival pass sold out, day tickets on sale",
    sales_ended: "Ticket sales ended",
    free: "Free admission — no ticket needed",
    unavailable: "No ticket sale confirmed",
    unknown: "Tickets: not confirmed yet",
  },
  de: {
    available: "Tickets verfügbar",
    low: "Nur noch wenige Tickets",
    unknown: "Tickets: noch nicht bestätigt",
  },
  ru: {
    available: "Билеты в продаже",
    low: "Осталось мало билетов",
    unknown: "Наличие билетов пока не подтверждено",
  },
};
const byCategory = {
  en: "Availability differs by ticket",
  de: "Verfügbarkeit je nach Ticket",
  ru: "Наличие зависит от вида билета",
};

for (const language of ["en", "de", "ru"] as const) {
  test(`a card names the ticket state and shows no badge for the usual state (${language})`, () => {
    for (const [ticketStatus, label] of Object.entries(tickets[language])) {
      const card = readCard(language, { ticketStatus: ticketStatus as Festival["ticketStatus"] });
      assert.deepEqual([card.tickets, card.badge], [label, ""], ticketStatus);
    }
    // A sale without an official address is not advertised.
    const unlinked = readCard(language, { ticketStatus: "available", ticketsUrl: undefined });
    assert.equal(unlinked.tickets, tickets[language].unknown);
    const ticketOffers = { ...observed, editionYear: 2027, offers: [] };
    assert.equal(readCard(language, { ticketOffers }).tickets, byCategory[language]);
  });

  test(`a badge marks a verified, ended or paused edition only (${language})`, () => {
    const verified = readCard(language, { finalLineup: true, ticketStatus: "low" });
    assert.equal(verified.badge, translate(language, "finalLineup"));
    assert.equal(verified.tickets, tickets[language].low);
    const ended = readCard(language, { startDate: "2027-01-07", endDate: "2027-01-09" });
    assert.deepEqual([ended.badge, ended.tickets], [translate(language, "editionEnded"), ""]);
    const old = readCard(language, { sourceDeprecated: true });
    assert.equal(old.badge, translate(language, "sourceDeprecated"));

    const paused = readCard(language, {
      ticketStatus: "available",
      editionLifecycle: {
        ...observed,
        festivalSlug: festival.slug,
        editionYear: 2027,
        lifecycle: "hiatus",
        announcedReturnYear: null,
        alternativeEvent: null,
        approvedAt: "2026-11-22T19:00:00.000Z",
      },
    });
    const hiatus = translate(language, "editionHiatus");
    assert.deepEqual([paused.badge, paused.date], [hiatus, hiatus]);
    assert.deepEqual([paused.tickets, paused.acts], ["", ""]);
  });

  test(`missing facts leave no gap in a card (${language})`, () => {
    const bare = readCard(language, {
      startDate: undefined,
      endDate: undefined,
      city: undefined,
      headliners: [],
    });
    assert.equal(bare.date, translate(language, "datesTba"));
    assert.equal(bare.acts, translate(language, "noCurrentActs"));
    assert.equal(bare.place, { en: "Germany", de: "Deutschland", ru: "Германия" }[language]);
    assert.equal(bare.logo, 0);
    assert.equal(readCard(language, { hasLogo: true }).logo, 1);
  });
}

test("a card shows a short date with the days of the week and the year", () => {
  assert.equal(readCard("en", {}).date, "Jun 10 – 12 Thu–Sat · 2027");
  const oneDay = readCard("en", { endDate: undefined });
  assert.equal(oneDay.date, "Jun 10 Thu · 2027");
  const newYear = readCard("en", { startDate: "2027-12-30", endDate: "2028-01-02" });
  assert.equal(newYear.date, "Dec 30, 2027 – Jan 2, 2028 Thu–Sun");
});
