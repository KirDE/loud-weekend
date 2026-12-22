import { load, type CheerioAPI } from "cheerio";
import { extractEurockeennesCandidate } from "./adapters/eurockeennes.ts";
import type { FestivalCandidate, FestivalSource } from "./types.ts";
import type { TicketObservation } from "./ticket-supplements.ts";

const EUROCK_TICKET_SUMMARY = "https://www.eurockeennes.fr/billetterie/";
export const EUROCK_TICKET_CHECKOUT = "https://www.eurockeennes.fr/achat/";

/** Fixed organizer routes, not edition facts or provider product identifiers. */
export function remainingTicketUrl(source: FestivalSource): string | undefined {
  if (source.festivalSlug === "pinkpop" && source.url === "https://www.pinkpop.nl/")
    return "https://www.pinkpop.nl/tickets/";
  if (source.festivalSlug === "eurockeennes" && source.url === "https://www.eurockeennes.fr/")
    return EUROCK_TICKET_SUMMARY;
}

const text = (value: string) => value.replace(/\s+/g, " ").trim();
const disabled = "[disabled],[aria-disabled='true'],.disabled,.sold-out,.soldout";
function enabled($: CheerioAPI, node: Parameters<CheerioAPI>[0]) {
  const element = $(node);
  return !element.is(disabled) && !element.parents(disabled).length;
}

const negative =
  /sold\s*out|uitverkocht|épuisé|indisponible|bientôt|prochainement|not\s+(?:yet\s+)?(?:on sale|available)/i;
type Dates = Pick<FestivalCandidate, "startDate" | "endDate">;

export function observeRemainingTicket(
  html: string,
  source: FestivalSource,
  dates?: Dates,
): TicketObservation {
  const fail = (reason: string): TicketObservation => ({
    excerpt: "",
    warning: `Official ${source.festivalSlug} ticket source requires review: ${reason}`,
  });
  const year = source.editionYear;
  if (!dates?.startDate?.startsWith(`${year}-`) || !dates.endDate?.startsWith(`${year}-`))
    return fail("current organizer edition dates absent");

  const $ = load(html);
  $(
    "script,style,noscript,template,nav,footer,.hidden,.d-none,[hidden],[inert],[aria-hidden='true']",
  ).remove();
  $("[style]").each((_, element) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(element).attr("style") ?? ""))
      $(element).remove();
  });
  const title = text($("title").text());

  if (source.festivalSlug === "pinkpop") {
    if (
      !new RegExp(`^Tickets [–—-] Pinkpop ${year}$`).test(title) ||
      text($("h1").text()) !== "Tickets"
    )
      return fail("current ticket page identity absent");
    const sale = new RegExp(`^De reguliere ticketverkoop voor Pinkpop ${year} is reeds gestart\\.`);
    const statements = $("p").filter((_, element) => {
      const copy = text($(element).text());
      return (
        sale.test(copy) &&
        copy.includes("Tickets zijn beschikbaar voor iedereen, zolang de voorraad strekt") &&
        !negative.test(copy)
      );
    });
    if (statements.length !== 1)
      return fail("current ordinary on-sale assertion absent or ambiguous");
    const cards = $("article.product").filter(
      (_, element) =>
        text($(element).find("h3").text()) === "Regulier" &&
        $(element).find(
          "[data-src='https://www.pinkpop.nl/tickets/festivaltickets-weekend-regulier/?ajax=1']",
        ).length > 0,
    );
    if (cards.length !== 1) return fail("ordinary weekend card absent or duplicated");
    const card = cards.first();
    const purchase = card
      .find("a.ticket")
      .filter(
        (_, element) =>
          enabled($, element) &&
          /^https:\/\/www\.ticketmaster\.nl\/event\/\d+$/.test($(element).attr("href") ?? "") &&
          text($(element).text()) === "Koop ticket",
      );
    const price = text(card.find(".price").text());
    if (
      !enabled($, card) ||
      negative.test(text(card.text())) ||
      purchase.length !== 1 ||
      !/^€\s*\d+(?:[.,]\d+)?$/.test(price) ||
      !/^Toegang tot het festivalterrein(?: \(incl\. [^()]+\))? en (?:de )?festivalcamping$/i.test(
        text(card.find(".summary").text()),
      )
    )
      return fail("ordinary weekend stock/control missing or conflicting");
    return {
      status: "available",
      excerpt: `${title}; Regulier weekend; ${price}; ${text(statements.text())}; ${purchase.attr("href")}`,
    };
  }

  if (
    !title.startsWith("Billetterie | Les Eurockéennes de Belfort") ||
    text($("h1.entry-title").text()) !== "Billetterie" ||
    $("link[rel=canonical]").length !== 1 ||
    $("link[rel=canonical]").attr("href") !== EUROCK_TICKET_SUMMARY
  )
    return fail("ticket page identity absent");
  const edition = extractEurockeennesCandidate($.html(), source, "");
  if (edition.startDate !== dates.startDate || edition.endDate !== dates.endDate)
    return fail("ticket page dates disagree with the organizer edition");

  const section = $(`[id='sectionbilletjour'].secpass${String(year).slice(-2)}`);
  const cards = section
    .find("div.unbilletjour")
    .filter((_, element) => text($(element).find(".datebilletjour").text()) === "4 JOURS");
  if (section.length !== 1 || cards.length !== 1)
    return fail("ordinary four-day pass absent or ambiguous");
  const card = cards.first();
  const purchase = card.children("a");
  const href = purchase.attr("href");
  const price = text(purchase.find(".prixbill").text());
  if (
    purchase.length !== 1 ||
    !enabled($, purchase) ||
    (href !== EUROCK_TICKET_CHECKOUT && href !== EUROCK_TICKET_CHECKOUT.slice(0, -1)) ||
    !/^\d+\s*€$/.test(price)
  )
    return fail("ordinary pass availability/control missing or conflicting");

  if (card.hasClass("bientotepuise")) {
    const stock = purchase.find("#blocdispomin");
    const badge = stock.children("span.spanepui");
    const label = text(badge.text());
    const reserve = purchase.find("#blocdispo");
    if (
      card.is(".disponible,.epuise,.complet") ||
      card.find(".spandispo,.epuise,.complet").length ||
      text(purchase.find(".datebilletjour").text()) !== "4 JOURS" ||
      purchase.find(".prixbill").length !== 1 ||
      stock.length !== 1 ||
      badge.length !== 1 ||
      !enabled($, badge) ||
      label !== "Bientôt épuisé" ||
      text(stock.text()) !== label ||
      reserve.length !== 1 ||
      !reserve.hasClass("lesderniersbill") ||
      !enabled($, reserve) ||
      text(reserve.text()) !== "Je réserve"
    )
      return fail("ordinary pass low stock/control missing or conflicting");

    // Only the verified badge may contain the otherwise negative words “bientôt” and “épuisé”.
    badge.remove();
    const remaining = text(card.text());
    if (negative.test(remaining) || /disponible|complet/i.test(remaining))
      return fail("conflicting ordinary pass stock");
    return {
      status: "low",
      ticketsUrl: EUROCK_TICKET_CHECKOUT,
      excerpt: `${title}; 4 JOURS; ${price}; ${label}; Je réserve; ${href}`,
    };
  }

  const availability = purchase.find("#blocdispomin .spandispo");
  if (
    !card.hasClass("disponible") ||
    negative.test(text(purchase.text())) ||
    availability.length !== 1 ||
    text(availability.text()) !== "Disponible"
  )
    return fail("ordinary pass availability/control missing or conflicting");
  return {
    status: "available",
    ticketsUrl: EUROCK_TICKET_CHECKOUT,
    excerpt: `${title}; 4 JOURS; ${price}; Disponible; ${href}`,
  };
}
