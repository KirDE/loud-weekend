import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { jobFailureReason } from "../lib/catalog/job-failure.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import {
  readUpcomingEdition,
  type UpcomingEdition,
} from "../lib/festival-suggestions/official-page.ts";
import {
  countWaitingSuggestions,
  readKnownFestivals,
  storeFestivalSuggestion,
} from "../lib/festival-suggestions/queue.ts";
import { festivalSuggestion, suggestedSlug } from "../lib/festival-suggestions/suggestion.ts";
import {
  fetchWikidataFestivals,
  type WikidataFestival,
} from "../lib/festival-suggestions/wikidata.ts";
import { requestPublic } from "../lib/public-request.ts";
import { sameFestival } from "../lib/submission-new-festival.ts";

const stateKey = "festival-suggestions";
const smallestSize = 10_000;
const pageCheckMs = 60 * 86_400_000;
/** The lease ends after two hours, and one slow site can need several minutes. */
const longestRunMs = 60 * 60_000;
/** Every festival has exactly one of them. docs/festival-suggestions.md has the rules. */
const outcomes = [
  "ended",
  "noOfficialSite",
  "known",
  "waiting",
  "rejected",
  "belowThreshold",
  "silent",
  "unreadable",
  "new",
  "deferred",
] as const;
type Outcome = (typeof outcomes)[number];
type Result = { outcome: Outcome; match?: string } & Partial<Exclude<UpcomingEdition, string>>;
type PageCheck = { checkedAt: string; outcome: Extract<UpcomingEdition, string> };

/** Suggests festivals that the catalogue does not have. Without a lease it is a dry run and stores nothing. */
export async function findMissingFestivals({
  db,
  lease,
  festivals,
  requestPage = requestPublic,
  now = new Date(),
  maxPages = 100,
  maxWaiting = 20,
}: {
  db: PrismaClient;
  lease?: Omit<Awaited<ReturnType<typeof claimOperationalState>>, "release">;
  festivals: WikidataFestival[];
  requestPage?: typeof requestPublic;
  now?: Date;
  maxPages?: number;
  maxWaiting?: number;
}) {
  const state = lease ?? (await db.operationalState.findUnique({ where: { key: stateKey } }));
  /** By the address of the page. An entry of the open data can get another address, and two can share one. */
  const { checks: earlier, ...lastReport } = (state?.payload ?? {}) as {
    checks?: Record<string, PageCheck>;
  };
  const isRecent = ({ checkedAt }: PageCheck) =>
    now.getTime() - Date.parse(checkedAt) < pageCheckMs;
  // A recent look stays, also while the open data does not have its festival.
  const checks = Object.fromEntries(
    Object.entries(earlier ?? {}).filter(([, check]) => isRecent(check)),
  );
  const known = await readKnownFestivals(db);
  let places = maxWaiting - (await countWaitingSuggestions(db));
  let pages = maxPages;
  const deadline = Date.now() + longestRunMs;

  async function settle(festival: WikidataFestival): Promise<Result> {
    const { name, aliases, countryCodes, officialUrl, genres, size, sourceUrl } = festival;
    if (festival.ended) return { outcome: "ended" };
    if (!officialUrl) return { outcome: "noOfficialSite" };
    const names = [name, ...aliases];
    const found = known.find(sameFestival(names, officialUrl));
    if (found) return { outcome: found.state, match: found.match };
    if (size && size.visitors < smallestSize) return { outcome: "belowThreshold" };
    const last = checks[officialUrl] ?? earlier?.[officialUrl];
    if (last) checks[officialUrl] = last;
    if (last && isRecent(last)) return { outcome: last.outcome };
    if (pages <= 0 || places <= 0 || Date.now() >= deadline) return { outcome: "deferred" };

    pages--;
    const page = await readUpcomingEdition(officialUrl, names, { request: requestPage, now });
    const withoutSuggestion = async (outcome: PageCheck["outcome"]) => {
      checks[officialUrl] = { checkedAt: now.toISOString(), outcome };
      // A run that fails later must not make the next one read this page again.
      await lease?.save({ ...lastReport, checks });
      return { outcome };
    };
    if (typeof page === "string") return withoutSuggestion(page);
    const suggestion = festivalSuggestion.safeParse({
      festival: {
        slug: suggestedSlug(name, officialUrl),
        name,
        aliases: aliases.slice(0, 10),
        ...(countryCodes.length === 1 && { countryCode: countryCodes[0] }),
        officialUrl,
      },
      countryCodes,
      ...page,
      genres,
      size,
      sourceUrl,
    }).data;
    // Facts that do not fit into a suggestion must not stop the search for the other festivals.
    if (!suggestion) return withoutSuggestion("unreadable");
    const { state, match } = lease
      ? await storeFestivalSuggestion(db, lease, suggestion)
      : { state: "new" as const, match: sourceUrl };
    if (state === "new") places--;
    // The open data can have a second entry for the same festival.
    known.push({ state: state === "new" ? "waiting" : state, match, names, officialUrl });
    return { outcome: state, match, ...page };
  }

  const lastCheck = ({ officialUrl }: WikidataFestival) =>
    earlier?.[officialUrl ?? ""]?.checkedAt ?? "";
  const visitors = ({ size }: WikidataFestival) => size?.visitors ?? 0;
  const results: (Partial<WikidataFestival> & Result)[] = [];
  for (const festival of festivals.toSorted(
    (left, right) =>
      lastCheck(left).localeCompare(lastCheck(right)) || visitors(right) - visitors(left),
  )) {
    const { name, countryCodes, officialUrl, size } = festival;
    results.push({ name, countryCodes, officialUrl, size, ...(await settle(festival)) });
  }

  const count = (outcome: Outcome) => results.filter((result) => result.outcome === outcome).length;
  const report = {
    finishedAt: new Date().toISOString(),
    found: results.length,
    counts: Object.fromEntries(outcomes.map((outcome) => [outcome, count(outcome)])),
  };
  await lease?.save({ ...report, checks });
  return { ...report, festivals: results };
}

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
  const { db } = await import("../lib/db.ts");
  let lease;
  try {
    if (!values["dry-run"]) lease = await claimOperationalState(db, stateKey);
    const festivals = await fetchWikidataFestivals();
    console.log(JSON.stringify(await findMissingFestivals({ db, lease, festivals }), null, 2));
  } finally {
    await lease?.release();
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(`Festival search failed: ${jobFailureReason(error)}`);
    process.exitCode = 1;
  });
}
