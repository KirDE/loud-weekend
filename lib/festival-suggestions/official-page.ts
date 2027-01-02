import robotsParser from "robots-parser";
import { readEditionAnnouncement } from "../ingestion/next-edition-announcement.ts";
import { nonCreditMarkup } from "../ingestion/recipe-program/candidate-edition-witness.ts";
import { admissionVisible } from "../ingestion/recipes/admission-evidence.ts";
import { isInside, loadPage } from "../ingestion/recipes/page-branches.ts";
import { SOURCE_HTTP_HEADERS } from "../ingestion/source-http-headers.ts";
import { isOnOfficialSite } from "../official-site.ts";
import { type PublicAnswer, requestPublic } from "../public-request.ts";
import { includesWords } from "../submission-follow-on-edition.ts";
import type { FestivalSuggestion } from "./suggestion.ts";

const bot = SOURCE_HTTP_HEADERS["user-agent"];
/** Robots files can have up to 500 KiB (RFC 9309). */
const maxRobotsBytes = 512_000;
const maxPageBytes = 2_000_000;
const maxRequests = 4;

/** A hint for the reviewer, never a catalogue fact. `unreadable` proves nothing about the festival. */
export type UpcomingEdition =
  Pick<FestivalSuggestion, "edition" | "editionYear"> | "silent" | "unreadable";

/** Follows redirects only with HTTPS and only on the official site. Null: no answer. */
async function follow(
  start: string,
  officialUrl: string,
  request: (url: string) => Promise<PublicAnswer | null>,
) {
  let url = start;
  for (let requests = 0; requests < maxRequests; requests++) {
    const answer = await request(url);
    if (!answer || answer.status < 300 || answer.status > 399) return answer && { ...answer, url };
    const target = answer.location && URL.parse(answer.location, url)?.href;
    if (!target || !isOnOfficialSite(target, officialUrl, { reviewedSubdomain: true })) return null;
    url = target;
  }
  return null;
}

/** Navigation and footer do not count, because their year is often only the copyright year. */
function namesYear(body: string, year: number) {
  const html = loadPage(body);
  const number = new RegExp(String.raw`(?<!\d)${year}(?!\d)`);
  return html("title, body, body *")
    .contents()
    .toArray()
    .some(
      (node) =>
        node.type === "text" &&
        number.test(node.data) &&
        !isInside(html, html(node), nonCreditMarkup) &&
        admissionVisible(html, html(node)),
    );
}

/** Look once at the official home page, if the site allows it. */
export async function readUpcomingEdition(
  officialUrl: string,
  names: string[],
  { request = requestPublic, now = new Date() } = {},
): Promise<UpcomingEdition> {
  const ask = (maxBytes: number) => (url: string) => request(url, { maxBytes }).catch(() => null);
  const page = await follow(officialUrl, officialUrl, async (url) => {
    const robotsUrl = new URL("/robots.txt", url).href;
    const file = await follow(robotsUrl, officialUrl, ask(maxRobotsBytes));
    // A missing file allows everything. After an error of the server the rules are unknown.
    if (!file || file.status >= 500) return null;
    const allowed = !robotsParser(robotsUrl, file.body ?? "").isDisallowed(url, bot);
    return allowed ? ask(maxPageBytes)(url) : null;
  });
  if (!page?.body || !/html/i.test(page.contentType ?? "")) return "unreadable";

  const { body } = page;
  const { origin, pathname, search } = new URL(page.url);
  // The evidence has no query, and without it the address can show another edition.
  if (search) return "unreadable";
  const url = origin + pathname;
  const thisYear = now.getUTCFullYear();
  const today = now.toISOString().slice(0, 10);
  const namesFestival = (text: string) => names.some((name) => includesWords(text, name));
  for (const editionYear of [thisYear, thisYear + 1]) {
    const dates = readEditionAnnouncement(body, editionYear, namesFestival);
    if (dates && dates.endDate >= today) return { editionYear, edition: { url, ...dates } };
    // From July, or after its dates, this year usually describes the past edition.
    const over = editionYear === thisYear && (dates || now.getUTCMonth() >= 6);
    if (!over && namesYear(body, editionYear)) return { editionYear, edition: { url } };
  }
  return "silent";
}
