import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { editionDateProblem } from "../../domain/edition-dates.ts";

const siteUrl = "https://www.provinssi.fi/en/";
const siteId = siteUrl + "#website";
export const PROVINSSI_TERMS = siteUrl + "terms-and-conditions/";

const graph = z.object({
  "@context": z.literal("https://schema.org"),
  "@graph": z.array(
    z.object({
      "@id": z.string(),
      "@type": z.union([z.string(), z.array(z.string())]),
      url: z.string().optional(),
      name: z.string().optional(),
      description: z.string().optional(),
      isPartOf: z.object({ "@id": z.string() }).optional(),
    }),
  ),
});

export function parseProvinssiDates($: CheerioAPI, year: number) {
  const script = $("head script.yoast-schema-graph[type='application/ld+json']");
  if (script.length !== 1) return;
  let json: unknown;
  try {
    json = JSON.parse(script.text());
  } catch {
    return;
  }

  const parsed = graph.safeParse(json);
  if (!parsed.success) return;
  const pages = parsed.data["@graph"].filter((node) => node["@id"] === PROVINSSI_TERMS);
  const sites = parsed.data["@graph"].filter((node) => node["@id"] === siteId);
  if (pages.length !== 1 || sites.length !== 1) return;
  const [page] = pages;
  const [site] = sites;
  if (
    page["@type"] !== "WebPage" ||
    page.url !== PROVINSSI_TERMS ||
    page.name !== `Terms and conditions | Provinssi ${year}` ||
    page.isPartOf?.["@id"] !== siteId ||
    site["@type"] !== "WebSite" ||
    site.url !== siteUrl ||
    site.name !== `Provinssi ${year}`
  )
    return;

  const date = /^Provinssi (\d{1,2})\.[-–](\d{1,2})\.(\d{1,2})\.(\d{4})(?=\s+\S)/.exec(
    site.description ?? "",
  );
  if (!date || Number(date[4]) !== year) return;
  const month = date[3].padStart(2, "0");
  const startDate = `${year}-${month}-${date[1].padStart(2, "0")}`;
  const endDate = `${year}-${month}-${date[2].padStart(2, "0")}`;
  if (editionDateProblem(year, startDate, endDate)) return;
  return { startDate, endDate };
}

const plain = (value: string) => value.replace(/\s+/g, " ").trim();

export function parseProvinssiOrganizer(
  $: CheerioAPI,
  dates: { startDate: string; endDate: string },
) {
  const main = $("main#content");
  const heading = main.find("h1");
  const content = main.find(".page-content");
  if (
    main.length !== 1 ||
    heading.length !== 1 ||
    plain(heading.text()) !== "Terms and conditions" ||
    content.length !== 1
  )
    return;

  const webstore = content.find("p").filter((_, node) => {
    return plain($(node).text()) === "WEBSTORE TERMS AND CONDITIONS";
  });
  if (webstore.length !== 1) return;
  const paragraphs = webstore.nextUntil("p:has(strong)", "p");
  const role =
    "For event tickets, the contractual relationship involves Provinssi " +
    "as the event organiser and Lippupiste as the official ticketing provider.";
  const roles = paragraphs.filter((_, node) =>
    plain($(node).text()).startsWith("For event tickets,"),
  );
  const prefix = "The products and services available through the webstore are provided by ";
  const definitions = paragraphs.filter((_, node) => plain($(node).text()).startsWith(prefix));
  if (
    roles.length !== 1 ||
    plain(roles.text()) !== role ||
    definitions.length !== 1 ||
    plain(definitions.prevAll("ol").first().text()) !== "General" ||
    plain(roles.prevAll("ol").first().text()) !== "Contracting Parties"
  )
    return;

  const definition = plain(definitions.text());
  const name = /^([\p{L}\p{N}][\p{L}\p{N} &'./()-]{1,146} Oy) \(“Provinssi”\)\.$/u.exec(
    definition.slice(prefix.length),
  )?.[1];
  if (!name || name.length > 150) return;
  return { ...dates, name, excerpt: `${definition} ${role}` };
}
