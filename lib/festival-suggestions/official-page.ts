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

/** Follows redirects only to allowed addresses. Null: no answer. */
async function follow(
  start: string,
  allowed: (target: string) => boolean,
  request: (url: string) => Promise<PublicAnswer | null>,
) {
  let url = start;
  for (let requests = 0; requests < maxRequests; requests++) {
    const answer = await request(url);
    if (!answer || answer.status < 300 || answer.status > 399) return answer && { ...answer, url };
    const target = answer.location && URL.parse(answer.location, url)?.href;
    if (!target || !allowed(target)) return null;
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

/** Read one page of the official site, if the site allows it. */
export async function readOfficialPage(
  pageUrl: string,
  officialUrl: string,
  request: typeof requestPublic = requestPublic,
) {
  const ask = (maxBytes: number) => (url: string) => request(url, { maxBytes }).catch(() => null);
  // The review accepts evidence only from the address of the festival itself, not from a subdomain of it.
  const ofReview = (url: string) =>
    isOnOfficialSite(url, officialUrl, { withinOfficialPath: true });
  const ofSite = (url: string) => isOnOfficialSite(url, officialUrl, { reviewedSubdomain: true });
  const page = await follow(pageUrl, ofReview, async (url) => {
    const robotsUrl = new URL("/robots.txt", url).href;
    const file = await follow(robotsUrl, ofSite, ask(maxRobotsBytes));
    // A missing file allows everything. After an error of the server the rules are unknown.
    if (!file || file.status >= 500) return null;
    const refused = robotsParser(robotsUrl, file.body ?? "").isDisallowed(url, bot);
    return refused ? null : ask(maxPageBytes)(url);
  });
  if (!page?.body || !/html/i.test(page.contentType ?? "")) return null;
  const { origin, pathname, search } = new URL(page.url);
  // The evidence has no query, and without it the address can show another edition.
  return search ? null : { url: origin + pathname, body: page.body };
}

/** Look once at the official home page. */
export async function readUpcomingEdition(
  officialUrl: string,
  names: string[],
  { request = requestPublic, now = new Date() } = {},
): Promise<UpcomingEdition> {
  const page = await readOfficialPage(officialUrl, officialUrl, request);
  if (!page) return "unreadable";
  const { url, body } = page;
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
