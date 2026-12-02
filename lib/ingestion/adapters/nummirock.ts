import { load } from "cheerio";
import { editionDateProblem, isCalendarDate } from "../../domain/edition-dates.ts";
import type { FestivalSource } from "../types.ts";

export const NUMMIROCK_SLUG = "nummirock";
export const NUMMIROCK_REVIEW =
  "Nummirock announcement requires protected review without provider activity";
const origin = "https://www.nummirock.fi";
const homepage = origin + "/etusivu";

export function isNummirockSource(source: FestivalSource) {
  return (
    source.festivalSlug === NUMMIROCK_SLUG &&
    source.editionYear === 2027 &&
    source.url === homepage &&
    source.strategies.length === 1 &&
    source.strategies[0] === "official_markup" &&
    !source.fetchUrl &&
    !source.followLinkPattern
  );
}

function editionEvents(raw: string, year: number): Record<string, unknown>[] {
  try {
    const graph: unknown = JSON.parse(raw)?.["@graph"];
    if (!Array.isArray(graph)) return [];
    return graph.filter(
      (event): event is Record<string, unknown> =>
        event !== null &&
        typeof event === "object" &&
        event["@id"] === origin + "/#nummirock-" + year &&
        event?.["@type"] === "MusicEvent" &&
        event?.name === "Nummirock Metal Festival " + year &&
        event?.url === origin + "/",
    );
  } catch {
    return [];
  }
}

export function nummirock(html: string, source: FestivalSource) {
  if (!isNummirockSource(source)) return;
  const $ = load(html);
  const title = $("head title");
  if (title.length !== 1) return;
  const caption = title.text().trim();
  const dates = caption.match(
    /^Nummirock Metal Festival - Kesäkuu (\d{1,2})-(\d{1,2}) - June (20\d{2}) - /u,
  );
  if (!dates || Number(dates[3]) !== source.editionYear) return;
  const [, first, last, year] = dates;
  const iso = (day: string) => year + "-06-" + day.padStart(2, "0");
  const events = $('head script[type="application/ld+json"]')
    .toArray()
    .flatMap((element) => editionEvents($(element).text(), source.editionYear));
  if (events.length !== 1) return;
  const { startDate, endDate, eventStatus } = events[0];
  if (
    eventStatus !== "https://schema.org/EventScheduled" ||
    !isCalendarDate(startDate) ||
    !isCalendarDate(endDate) ||
    editionDateProblem(source.editionYear, startDate, endDate) ||
    startDate !== iso(first) ||
    endDate !== iso(last)
  )
    return;
  $("template, [hidden], [aria-hidden=true]").remove();
  const grid = $("body.etusivu section.BANDILOGOT ul.bandilogot_container_img");
  const cards = grid.children("li.bandstatus").toArray();
  if (grid.length !== 1 || cards.length < 1 || cards.length > 150) return;
  const names: string[] = [];
  for (const card of cards) {
    const logo = $(card).children("a").children("img");
    const path = logo.attr("src");
    const name = logo.attr("alt")?.trim();
    if (
      logo.length !== 1 ||
      !path?.startsWith("2017/images/bandit_" + year + "/") ||
      !name ||
      name.length > 100 ||
      /[<>]|\p{C}|^(?:tba|tbc|logo|artist)$/iu.test(name)
    )
      return;
    names.push(name);
  }
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) return;
  return {
    editionYear: source.editionYear,
    startDate,
    endDate,
    lineup: names,
    status: "partial" as const,
    artistListMode: "additive" as const,
    lineupScope: "announcement" as const,
    excerpt: caption + "; official current artist grid: " + names.join(", "),
  };
}
