import assert from "node:assert/strict";
import test from "node:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "cheerio";
import { FestivalDetail } from "../components/FestivalDetail";
import { LanguageProvider, type Language } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { FestivalEditionContent } from "../components/PublicCatalogPages";
import type { FestivalEdition } from "../lib/domain/edition";
import type { Festival, PlaylistStatus } from "../lib/domain/festival";
import { ticketsCheckedAt } from "../lib/tickets";
import { catalogSeed, festival } from "./support/catalog";

const languages = ["en", "de", "ru"] as const;
const render = (language: Language, page: ReactNode) =>
  load(
    renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>{page}</LocalPlannerProvider>
      </LanguageProvider>,
    ),
  );
type Shown = Partial<Festival> & Partial<Pick<FestivalEdition, "recordState">>;
type Extra = { ticketsChecked?: string; alertsAvailable?: boolean; playlist?: PlaylistStatus };
/** The main page and the page of the edition with the same facts. */
const pages = (language: Language, facts: Shown, { ticketsChecked, ...extra }: Extra = {}) => {
  const item = { ...festival, ...facts };
  const provenance = ticketsChecked
    ? [{ field: "ticketStatus", url: item.officialUrl, note: "", checkedAt: ticketsChecked }]
    : [];
  return [
    render(
      language,
      <FestivalDetail
        item={item}
        festivals={[item]}
        artistSlugs={{}}
        ticketsChecked={ticketsChecked}
        {...extra}
      />,
    ),
    render(
      language,
      <FestivalEditionContent
        item={{ ...catalogSeed.editions[1], ...item, provenance }}
        {...extra}
      />,
    ),
  ];
};
const ticketsUrl = "https://festival.example.test/tickets/";
const checkedOn = "2026-12-23T10:00:00.000Z";

for (const language of languages) {
  test(`only a ticket that somebody can buy is the main action in ${language}`, () => {
    for (const [ticketStatus, primary] of [
      ["available", 1],
      ["low", 1],
      ["day_tickets_only", 1],
      ["not_on_sale", 0],
      ["sold_out", 0],
      ["sales_ended", 0],
      ["free", 0],
      ["unavailable", 0],
      ["unknown", 0],
    ] as const)
      for (const $ of pages(language, { ticketStatus, ticketsUrl })) {
        assert.equal($(".primaryButton").length, primary, ticketStatus);
        assert.equal(
          $(".pageActions a[data-ticket-status]").attr("data-ticket-status"),
          ticketStatus,
        );
        assert.equal($(".favoriteButton").length, 1);
      }
  });

  test(`the header names the check of the tickets, not of the whole source, in ${language}`, () => {
    const freshness = { checkedAt: "2026-12-30T10:00:00.000Z", sourceCheckStale: false };
    for (const $ of pages(language, { freshness, ticketsUrl }))
      assert.equal($(".festivalHeader time").length, 0);
    for (const $ of pages(language, { freshness, ticketsUrl }, { ticketsChecked: checkedOn }))
      assert.deepEqual(
        $(".festivalHeader time")
          .map((_, time) => $(time).attr("datetime"))
          .get(),
        [checkedOn],
      );
  });

  test(`an existing playlist has a listen button and a missing one no box in ${language}`, () => {
    for (const $ of pages(language, {})) assert.equal($("#playlist-heading, .disabled").length, 0);
    const playlist = {
      spotifyUrl: "https://open.spotify.com/playlist/header",
      artists: 1,
      tracks: 2,
      updatedAt: checkedOn,
    };
    for (const $ of pages(language, {}, { playlist })) {
      assert.equal($(`.pageActions a[href="${playlist.spotifyUrl}"]`).length, 1);
      assert.equal($(".playlistDetails").length, 1);
    }
  });
}

test("a festival without dates or acts leads to the alerts only when a channel can send them", () => {
  const missing = { startDate: undefined, endDate: undefined, headliners: [], lineup: [] };
  for (const facts of [
    missing,
    { ...missing, startDate: "2027-06-10" },
    { ...festival, ...missing, lineup: ["A"] },
  ]) {
    for (const $ of pages("en", facts, { alertsAvailable: true }))
      assert.equal($('.primaryButton[href^="/notifications"]').length, 1);
    for (const $ of pages("en", facts)) assert.equal($('[href^="/notifications"]').length, 0);
  }
  for (const $ of pages(
    "en",
    { ...missing, ticketStatus: "available", ticketsUrl },
    { alertsAvailable: true },
  )) {
    assert.equal($(".pageActions > .primaryButton:first-child").attr("href"), ticketsUrl);
    assert.equal($('.primaryButton + .outlineButton[href^="/notifications"]').length, 1);
  }
});

test("an archived edition keeps its facts and the share button without a sale or a saved plan", () => {
  const item = {
    ...catalogSeed.editions[1],
    recordState: "archived" as const,
    ticketStatus: "available" as const,
    ticketsUrl,
  };
  const $ = render("en", <FestivalEditionContent item={item} alertsAvailable />);
  assert.match($(".detailDate").text(), /June 10 – Sat, June 12, 2027/);
  assert.equal($(".pageActions button").text(), "Share");
  assert.equal($(".pageActions :is(a, select), [data-ticket-status]").length, 0);
});

test("a festival with a logo shows it, and one without a logo leaves no box", () => {
  for (const $ of pages("en", { hasLogo: true })) assert.equal($(".festivalHeader img").length, 1);
  for (const $ of pages("en", {})) assert.equal($(".festivalLogo").length, 0);
});

test("the ticket date is the newest evidence for the ticket state", () => {
  const evidence = [
    { field: "ticketStatus", checkedAt: "2026-12-01T00:00:00+01:00" },
    { field: "ticketStatus", checkedAt: "2026-12-05T00:00:00.000Z" },
    { field: "ticketStatus", checkedAt: "2026-12-02T00:00:00.000Z" },
    { field: "lineup", checkedAt: "2026-12-20T00:00:00.000Z" },
    { field: "ticketStatus", checkedAt: "2026-12-21T00:00:00.000Z", publishedOnly: true as const },
  ];
  assert.equal(ticketsCheckedAt({}, evidence), "2026-12-05T00:00:00.000Z");
  assert.equal(ticketsCheckedAt({}, evidence.slice(3)), undefined);
  const ticketOffers = {
    editionYear: 2027,
    sourceUrl: festival.officialUrl,
    observedAt: checkedOn,
    offers: [],
  };
  assert.equal(ticketsCheckedAt({ ticketOffers }, evidence), checkedOn);
});
