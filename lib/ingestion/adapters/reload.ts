import { load } from "cheerio";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { FestivalSource } from "../types.ts";

export const RELOAD_SLUG = "reload-festival";
export const RELOAD_REVIEW = "Reload announcement requires review without provider activity";
const origin = "https://reload-festival.de";
const articleUrl = origin + "/kreator-komplettieren-das-headliner-trio-beim-reload-2027";

export function isReloadSource(source: FestivalSource) {
  return (
    source.festivalSlug === RELOAD_SLUG &&
    source.editionYear === 2027 &&
    source.url === articleUrl &&
    source.strategies.length === 1 &&
    source.strategies[0] === "official_markup" &&
    !source.fetchUrl &&
    !source.followLinkPattern
  );
}

export function reload(input: string, source: FestivalSource) {
  if (!isReloadSource(source)) return;
  const $ = load(input);
  const canonical = $('head link[rel="canonical"]');
  if (canonical.length !== 1 || canonical.attr("href") !== articleUrl) return;
  const article = $("main#main article#post-9784");
  const content = article.find(".entry-content");
  if (article.length !== 1 || content.length !== 1 || !/<\/article>/i.test(input)) return;
  const heading = article.find("h1.entry-title");
  if (
    heading.length !== 1 ||
    !/^KREATOR KOMPLETTIEREN DAS HEADLINER-TRIO BEIM RELOAD 2027$/i.test(heading.text().trim())
  )
    return;
  content.find("script, style, template, [hidden], [aria-hidden=true]").remove();
  const paragraphs = content
    .find("p")
    .toArray()
    .map((p) => renderedTicketText($(p)));
  const lead = paragraphs.find((text) => /^Mit KREATOR steht der dritte Headliner/i.test(text));
  if (!lead || !/für unser RELOAD 2027 fest\./i.test(lead)) return;
  const top = lead.match(/Neben KREATOR sind es ([\p{Lu} ]+) und ([\p{Lu} ]+)\./u);
  const a = lead.match(/Vom (\d{1,2})\. bis (\d{1,2})\. August (20\d{2})\b/i);
  const date = paragraphs
    .map((text) =>
      text.match(
        /^Reload Festival (20\d{2}) [–-] (\d{1,2})\. [–-] (\d{1,2})\. August [–-] WELCOME HOME!$/i,
      ),
    )
    .filter((match) => match !== null);
  if (!top || !a || date.length !== 1) return;
  const [, first, last, year] = a;
  if (
    date[0][1] !== year ||
    date[0][2] !== first ||
    date[0][3] !== last ||
    Number(year) !== source.editionYear ||
    +first < 1 ||
    +last > 31 ||
    +last < +first ||
    +last - +first > 4
  )
    return;
  const bills = paragraphs.filter((text) => text.startsWith("Mit: "));
  if (bills.length !== 1) return;
  const parts = bills[0].slice(5).split(/,\s+/);
  const tail = parts.pop()?.match(/^(.+) und ([^,]+)$/u);
  if (!tail || parts.length < 3) return;
  const billed = [...parts, tail[1], tail[2]];
  const lower = (name: string) => name.toLowerCase();
  const names = new Map(billed.map((name) => [lower(name), name]));
  if (
    names.size !== billed.length ||
    billed.some(
      (name) =>
        !name || name.length > 100 || /[<>]|\p{C}|&(?:#|\w+;)|\b(?:tba|20\d{2})\b/iu.test(name),
    )
  )
    return;
  const headliners = ["KREATOR", top[1], top[2]].map((name) => names.get(lower(name)));
  if (!headliners.every((name) => name !== undefined) || new Set(headliners).size !== 3) return;
  const iso = (day: string) => `${year}-08-${day.padStart(2, "0")}`;
  return {
    editionYear: Number(year),
    startDate: iso(first),
    endDate: iso(last),
    headliners,
    lineup: billed.filter((name) => !headliners.includes(name)),
    status: "partial" as const,
    artistListMode: "additive" as const,
    lineupScope: "announcement" as const,
    excerpt: `${heading.text().trim()}. ${lead}`,
  };
}
