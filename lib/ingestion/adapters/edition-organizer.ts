import { load } from "cheerio";

export const ROCK_WERCHTER_TERMS = "https://www.rockwerchter.be/en/conditions-of-sale";

const plain = (text: string) => text.replace(/\s+/g, " ").trim();

export function parseEditionOrganizer(html: string, slug: string, year: number, url: string) {
  if (
    slug !== "rock-werchter" ||
    url !== ROCK_WERCHTER_TERMS ||
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2099
  )
    return;

  const $ = load(html);
  $("script,style,noscript,template,footer,nav,[hidden],[inert],[aria-hidden='true']").remove();
  $("[style]").each((_, node) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(node).attr("style") ?? ""))
      $(node).remove();
  });
  const title = $("title");
  const canonical = $("link[rel='canonical']");
  const date = $("header .header__content time");
  const main = $("main");
  if (
    title.length !== 1 ||
    plain(title.text()) !== `Conditions of sale | Rock Werchter ${year}` ||
    canonical.length !== 1 ||
    canonical.attr("href") !== url ||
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
