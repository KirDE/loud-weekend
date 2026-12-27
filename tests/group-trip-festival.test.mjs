import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GroupTripFestival } from "../components/GroupTripFestival.tsx";
import { LanguageProvider, translate } from "../components/LanguageProvider.tsx";

const festival = {
  slug: "synthetic-fest",
  name: "Synthetic Fest",
  year: 2027,
  officialUrl: "https://festival.example.test/",
  city: "Sample City",
  countryCode: "BE",
  startDate: "2027-06-17",
  endDate: "2027-06-20",
  ticketStatus: "sold_out",
  ticketsUrl: "https://tickets.example.test/",
};
const notice = {
  festivalSlug: festival.slug,
  editionYear: festival.year,
  lifecycle: "hiatus",
  announcedReturnYear: null,
  alternativeEvent: null,
  sourceUrl: festival.officialUrl,
  observedAt: "2026-11-22T18:00:00.000Z",
  approvedAt: "2026-11-22T19:00:00.000Z",
};
const copy = {
  en: {
    facts: "Jun 17, 2027 – Jun 20, 2027 · Sample City, Belgium",
    tickets: "Tickets: Festival pass sold out",
    undated: "No confirmed dates yet · Belgium",
    unknown: "Tickets: Availability not verified",
    place: "Sample City, Belgium",
  },
  de: {
    facts: "17. Juni 2027 – 20. Juni 2027 · Sample City, Belgien",
    tickets: "Tickets: Festivalpass ausverkauft",
    undated: "Termine offen · Belgien",
    unknown: "Tickets: Verfügbarkeit nicht bestätigt",
    place: "Sample City, Belgien",
  },
  ru: {
    facts: "17 июн. 2027 г. – 20 июн. 2027 г. · Sample City, Бельгия",
    tickets: "Билеты: Абонементы на фестиваль распроданы",
    undated: "Даты уточняются · Бельгия",
    unknown: "Билеты: Доступность не подтверждена",
    place: "Sample City, Бельгия",
  },
};

for (const [language, t] of Object.entries(copy))
  test(`a trip option shows dates, place, tickets and its edition page (${language})`, () => {
    const render = (facts) =>
      renderToStaticMarkup(
        h(
          LanguageProvider,
          { initialLanguage: language },
          h(GroupTripFestival, { festival: { ...festival, ...facts } }),
        ),
      );
    const text = (html) => html.replaceAll(/<(?!\/p>)[^>]+>/g, "").split("</p>");

    const dated = render();
    assert.match(dated, /<h3><a href="\/festivals\/synthetic-fest\/2027\/"/);
    assert.match(dated, /<a href="https:\/\/tickets\.example\.test\/"/);
    assert.deepEqual(text(dated), [`Synthetic Fest 2027${t.facts}`, t.tickets, ""]);

    const undated = { startDate: undefined, endDate: undefined, city: undefined };
    const unknown = render({ ...undated, ticketStatus: "unknown", ticketsUrl: undefined });
    assert.deepEqual(text(unknown), [`Synthetic Fest 2027${t.undated}`, t.unknown, ""]);

    const paused = render({ editionLifecycle: notice });
    const hiatus = translate(language, "editionHiatus");
    assert.equal(text(paused)[0], `Synthetic Fest 2027${hiatus} · ${t.place}`);
    assert.doesNotMatch(paused, /tickets\.example\.test/);
  });
