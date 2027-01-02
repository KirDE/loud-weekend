import { z } from "zod";
import { artistLinkAddress } from "../catalog/artist-link-sources.ts";
import { SOURCE_HTTP_HEADERS } from "../ingestion/source-http-headers.ts";
import { isOnOfficialSite } from "../official-site.ts";
import { officialEvidenceUrl } from "../submission-follow-on-edition.ts";
import { newFestivalEvidence } from "../submission-new-festival.ts";
import type { FestivalSuggestion } from "./suggestion.ts";

export type WikidataFestival = {
  id: string;
  name: string;
  /** All other names, the most common one first. */
  aliases: string[];
  officialUrl: string | null;
  ended: boolean;
} & Pick<FestivalSuggestion, "countryCodes" | "genres" | "size" | "sourceUrl">;

/** Version 2. Version 1 at query.wikidata.org ends in June 2027. */
const endpoint = "https://query-next.wikidata.org/sparql";
/** The service stops a query after 60 seconds. */
const timeoutMs = 70_000;

/**
 * Rock festivals (Q1154859), and music festivals (Q868557) with a genre of rock (Q11399), metal (Q12326776) or
 * punk (Q25554481), in Europe (Q46). An edition of a single year (Q27968055) is no festival.
 */
const festivals = `{ SELECT DISTINCT ?festival ?countryCode WHERE {
  { ?festival wdt:P31/wdt:P279* wd:Q1154859 }
  UNION
  { VALUES ?root { wd:Q11399 wd:Q12326776 wd:Q25554481 }
    ?festival wdt:P31/wdt:P279* wd:Q868557 ; wdt:P136/wdt:P279* ?root }
  ?festival wdt:P17 ?country .
  ?country wdt:P30 wd:Q46 ; wdt:P297 ?countryCode .
  MINUS { ?festival wdt:P31/wdt:P279* wd:Q27968055 }
} }`;

/** A filter on the language of the names would make the query too slow for the service. */
const facts = {
  country: "BIND(?countryCode AS ?value)",
  label: "?festival rdfs:label ?value .",
  alias: "?festival skos:altLabel ?value .",
  website: "?festival wdt:P856 ?value .",
  end: "?festival wdt:P576|wdt:P582|wdt:P2669 ?value .",
  genre: '?festival wdt:P136/rdfs:label ?value . FILTER(LANG(?value) = "en")',
  // Attendance and visitors per year with their date, without the statements that are marked as wrong.
  size: `?festival p:P1110|p:P1174 ?statement .
  ?statement ps:P1110|ps:P1174 ?value ; wikibase:rank ?rank .
  FILTER(?rank != wikibase:DeprecatedRank)
  OPTIONAL { ?statement pq:P585 ?date }`,
};

/** The service evaluates each branch of a UNION on its own, so each one repeats the selection. */
const query = `PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX p: <http://www.wikidata.org/prop/>
PREFIX ps: <http://www.wikidata.org/prop/statement/>
PREFIX pq: <http://www.wikidata.org/prop/qualifier/>
PREFIX wikibase: <http://wikiba.se/ontology#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
SELECT DISTINCT ?festival ?fact ?value ?date WHERE {
${Object.entries(facts)
  .map(([fact, pattern]) => `{ ${festivals} ${pattern} BIND("${fact}" AS ?fact) }`)
  .join("\nUNION\n")}
}`;

const term = z.object({ value: z.string(), "xml:lang": z.string().optional() });
const row = z.object({ festival: term, fact: term, value: term, date: term.optional() });
const sparqlAnswer = z.object({ results: z.object({ bindings: z.array(row) }) });
type Row = z.infer<typeof row>;

/** Wikidata states an unknown value as an address, and that is neither a date nor a website. */
const isDate = (value: string) => /^\d{4}-\d\d-\d\dT/.test(value);
const isUnknown = (value: string) => value.includes("/.well-known/genid/");

/** Latin, Cyrillic and Greek letters. Names in other scripts are only transcriptions of a European festival. */
const europeanName = /^[\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Greek}\p{sc=Common}\p{sc=Inherited}]+$/u;

/** The name for all languages (`mul`), then the English one, then the others by the number of their languages. */
function readNames(rows: Row[]) {
  const labels = rows.filter(({ fact }) => fact.value === "label");
  const inLanguage = (language: string) =>
    labels.filter(({ value }) => value["xml:lang"] === language);
  const common = [...Map.groupBy(rows, ({ value }) => value.value).values()]
    .sort((left, right) => right.length - left.length)
    .map(([first]) => first);
  const names = [...inLanguage("mul"), ...inLanguage("en"), ...common].map(
    ({ value }) => value.value,
  );
  const accepted = newFestivalEvidence.shape.name.regex(europeanName);
  return [...new Set(names)].filter((name) => accepted.safeParse(name).success);
}

/** The shortest address on the main host of the site. Addresses of different sites contradict each other. */
function readOfficialUrl(values: string[]) {
  const sites = values
    .filter((value) => !isUnknown(value))
    .map(artistLinkAddress)
    .flatMap((address) => (address?.kind === "Website" ? [address.url] : []))
    .filter((url) => officialEvidenceUrl.safeParse(url).success)
    .sort((left, right) => left.length - right.length);
  const holdsAll = (site: string) =>
    sites.every((url) => isOnOfficialSite(url, site, { reviewedSubdomain: true }));
  return sites.find(holdsAll) ?? null;
}

/** The value with the newest date. Without any date, the largest one. */
function readSize(rows: Row[]) {
  const [newest] = rows
    .map(({ value, date }) => ({
      visitors: Number(value.value),
      date: date && isDate(date.value) ? date.value : "",
    }))
    .filter(({ visitors }) => Number.isSafeInteger(visitors) && visitors > 0)
    .sort((left, right) => right.date.localeCompare(left.date) || right.visitors - left.visitors);
  if (!newest) return null;
  const { visitors, date } = newest;
  return { visitors, ...(date && { year: Number(date.slice(0, 4)) }) };
}

export function readWikidataFestivals(answer: unknown, now = new Date()): WikidataFestival[] {
  const { bindings } = sparqlAnswer.parse(answer).results;
  const found = [...Map.groupBy(bindings, ({ festival }) => festival.value)].flatMap(
    ([item, rows]) => {
      const rowsOf = (...wanted: (keyof typeof facts)[]) =>
        rows.filter(({ fact }) => (wanted as string[]).includes(fact.value));
      const values = (fact: keyof typeof facts) =>
        [...new Set(rowsOf(fact).map(({ value }) => value.value))].sort();
      const [name, ...aliases] = readNames(rowsOf("label", "alias"));
      const countryCodes = values("country");
      if (!name || !countryCodes.length) return [];
      const id = item.replace("http://www.wikidata.org/entity/", "");
      const genres = values("genre");
      return {
        id,
        name,
        aliases,
        countryCodes,
        officialUrl: readOfficialUrl(values("website")),
        // An unknown date still says that the festival has ended.
        ended: values("end").some((end) => !isDate(end) || end <= now.toISOString()),
        size: readSize(rowsOf("size")),
        // The query needs a genre, unless the item itself is a rock festival.
        genres: genres.length ? genres : ["rock festival"],
        sourceUrl: `https://www.wikidata.org/wiki/${id}`,
      };
    },
  );
  // A changed data model must not look like a search without a result.
  if (!found.length) throw new Error("wikidata_empty");
  return found;
}

/** The rock, metal and punk festivals of Europe, with one query. */
export async function fetchWikidataFestivals() {
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      body: new URLSearchParams({ query }),
      headers: {
        accept: "application/sparql-results+json",
        "user-agent": SOURCE_HTTP_HEADERS["user-agent"],
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error("wikidata_unavailable");
  }
  if (!response.ok) throw new Error(`wikidata_http_${response.status}`);
  return readWikidataFestivals(await response.json());
}
