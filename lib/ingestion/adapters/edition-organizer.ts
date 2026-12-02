import { load, type CheerioAPI } from "cheerio";
import {
  parseProvinssiDates,
  parseProvinssiOrganizer,
  PROVINSSI_TERMS,
} from "./provinssi-organizer.ts";
import { editionDateProblem } from "../../domain/edition-dates.ts";

export const ROCK_WERCHTER_TERMS = "https://www.rockwerchter.be/en/conditions-of-sale";

const ROCK_AM_RING_TERMS = "https://www.rock-am-ring.com/terms-and-conditions";

export function editionOrganizerSourceUrl(slug: string): string | undefined {
  switch (slug) {
    case "rock-werchter":
      return ROCK_WERCHTER_TERMS;
    case "rock-am-ring":
      return ROCK_AM_RING_TERMS;
    case "provinssi":
      return PROVINSSI_TERMS;
    default:
      return undefined;
  }
}

const plain = (text: string) => text.replace(/\s+/g, " ").trim();

export function parseEditionOrganizer(html: string, slug: string, year: number, url: string) {
  if (
    url !== editionOrganizerSourceUrl(slug) ||
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2099
  )
    return;

  const $ = load(html);
  const provinssiDates = slug === "provinssi" ? parseProvinssiDates($, year) : undefined;
  $("script,style,noscript,template,footer,nav,[hidden],[inert],[aria-hidden='true']").remove();
  $("[style]").each((_, node) => {
    const style = $(node).attr("style") ?? "";
    if (
      /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/i.test(style) ||
      /(?:^|;)\s*opacity\s*:\s*(?:0(?:\.0*)?|\.0+)%?\s*(?:!\s*important\s*)?(?:;|$)/i.test(style)
    )
      $(node).remove();
  });
  const title = $("title");
  const canonical = $("link[rel='canonical']");
  if (title.length !== 1 || canonical.length !== 1 || canonical.attr("href") !== url) return;
  const titleText = plain(title.text());
  if (slug === "provinssi")
    return titleText === `Terms and conditions | Provinssi ${year}` && provinssiDates
      ? parseProvinssiOrganizer($, provinssiDates)
      : undefined;
  if (slug === "rock-am-ring") return parseRockAmRing($, titleText, year);
  return parseRockWerchter($, titleText, year);
}

function parseRockWerchter($: CheerioAPI, title: string, year: number) {
  const date = $("header .header__content time");
  const main = $("main");
  if (
    title !== `Conditions of sale | Rock Werchter ${year}` ||
    date.length !== 1 ||
    main.length !== 1
  )
    return;

  const interval = /^(\d{1,2})-(\d{1,2})-(\d{1,2})-(\d{1,2}) July (\d{4})$/.exec(
    plain(date.text()),
  );
  if (!interval || Number(interval[5]) !== year) return;
  const days = interval.slice(1, 5).map(Number);
  if (days[0] < 1 || days[3] > 31 || days.some((day, index) => day !== days[0] + index)) return;

  const headings = main.find("h1");
  if (headings.length !== 1 || plain(headings.text()) !== "Conditions of sale") return;
  const definitions = main
    .find("p")
    .filter((_, node) => /^organiser\s+refers\s+to\b/i.test(plain($(node).text())));
  if (definitions.length !== 1 || !definitions.parent().is("[data-cb-wysiwyg]")) return;
  const section = definitions.prevAll("h3").first();
  if (plain(section.text()) !== "1. Preamble") return;
  const excerpt = plain(definitions.text());
  const name = /^ORGANISER refers to ([\p{L}\p{N}][\p{L}\p{N} &'./()]{1,149}) [-–] \S.{0,200}$/u
    .exec(excerpt)?.[1]
    .trim();
  if (!name) return;

  const iso = (day: number) => `${year}-07-${String(day).padStart(2, "0")}`;
  return { name, startDate: iso(days[0]), endDate: iso(days[3]), excerpt };
}

function parseRockAmRing($: CheerioAPI, title: string, year: number) {
  const interval = /^AGB - Rock am Ring \| (\d{1,2}) - (\d{1,2}) Juni (\d{4}) \| Nürburgring$/.exec(
    title,
  );
  if (!interval || Number(interval[3]) !== year) return;
  const startDate = `${year}-06-${interval[1].padStart(2, "0")}`;
  const endDate = `${year}-06-${interval[2].padStart(2, "0")}`;
  if (editionDateProblem(year, startDate, endDate)) return;

  const heading = $("h1");
  const body = $(".page-body");
  if (heading.length !== 1 || plain(heading.text()) !== "AGB" || body.length !== 1) return;
  if (heading.closest("section").find(".page-body").get(0) !== body.get(0)) return;

  const introduction = "Diese allgemeinen Geschäftsbedingungen für Veranstaltungen der ";
  const definitions = body
    .find("p")
    .filter((_, node) => plain($(node).text()).startsWith(introduction));
  if (definitions.length !== 1) return;
  const headers = definitions.prevAll("p").filter((_, node) => {
    const labels = $(node).children("strong");
    return (
      labels.length === 2 &&
      plain(labels.first().text()) === "Rock am Ring" &&
      plain(labels.last().text()) === "Allgemeine Geschäftsbedingungen des Veranstalters"
    );
  });
  if (headers.length !== 1) return;
  const text = plain(definitions.text()).slice(introduction.length);
  const proof =
    /^([\p{L}\p{N}][\p{L}\p{N} &'./()-]{1,149}) \(„wir“, „uns“, „Veranstalter“\)(?= gelten\b)/u.exec(
      text,
    );
  if (!proof) return;
  return { name: proof[1].trim(), startDate, endDate, excerpt: introduction + proof[0] };
}
