import { arrivalFactSelect, publicArrivalFacts } from "./arrival-facts.ts";
import { campingFactSelect, publicCampingFacts } from "./camping-facts.ts";
import { publicFestivalVenue } from "./festival-venues.ts";
import { readApprovedTicketOffers } from "../ingestion/ticket-offer-proposal-store.ts";
import type { PublicTicketOffers } from "../domain/ticket-offer-proposal.ts";
import { timetableEntrySchema } from "../timetables.ts";
import { cache } from "react";
import { YOUTUBE_URL } from "./youtube-playlist-queue.ts";
import { playlistCoverage } from "../playlist-coverage.ts";
import { uniqueFavoriteSlugs, type DiscoveryLineups } from "../discovery-sort.ts";
import { favoriteArtistKey } from "../favorite-artists.ts";
import { rosterFingerprint } from "./lineup-proof.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { artistSetlists } from "./artist-json.ts";
import { verifiedSpotifyArtistId } from "../artist-spotify-identity.ts";
import { announcedArtists } from "../festival-lineup.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { ArtistProfile } from "../domain/artist.ts";
import type { FestivalEdition } from "../domain/edition.ts";
import type { Festival, PlaylistStatus, TimetableEntry } from "../domain/festival.ts";
import { readPublicTicketStatus } from "./day-ticket-evidence.ts";
import { editionKey, latestDate, readFreshnessEvidence } from "./freshness.ts";
import { createKeptReads, type ReuseRead } from "./kept-reads.ts";
import { catalogReadLimits } from "./read-limits.ts";
import { createReadQueue } from "./read-queue.ts";
import type { CatalogFreshness } from "../domain/freshness.ts";
import { publicSeasonEditions } from "./seasons.ts";

export type CatalogSnapshot = Readonly<{
  festivals: Festival[];
  editions: readonly FestivalEdition[];
  /** Acts of current editions. Search, matching and playlists use only these. */
  artists: ArtistProfile[];
  /** Acts of archived public editions only. They keep their page. */
  pastArtists: ArtistProfile[];
  /** Archived public editions by the slug of an announced act. */
  pastAppearances: Readonly<Record<string, readonly FestivalEdition[]>>;
  /** Playlists of current editions by festival slug. */
  playlists: Readonly<Record<string, PlaylistStatus>>;
  /** Playlists of current and archived editions by `editionKey`. */
  editionPlaylists: Readonly<Record<string, PlaylistStatus>>;
  discoveryLineups: DiscoveryLineups;
  freshness: CatalogFreshness;
}>;
type CatalogReadOptions = {
  includeFreshness?: boolean;
  requireTimetableEvidence?: boolean;
  includeComparisonTripFacts?: boolean;
};

export interface CatalogRepository {
  read(): Promise<CatalogSnapshot>;
}

const dateOnly = (value: Date | null) => value?.toISOString().slice(0, 10);
const instant = (value: Date | null) => value?.toISOString();
const lower = <T extends string>(value: T) => value.toLocaleLowerCase() as Lowercase<T>;

type CatalogReader = Pick<PrismaClient, "$transaction">;

export class DatabaseCatalogRepository implements CatalogRepository {
  private readonly client: CatalogReader;

  constructor(client: CatalogReader) {
    this.client = client;
  }

  async read(
    options: CatalogReadOptions = {},
    reuse: ReuseRead<CatalogSnapshot> = (_tx, read) => read(),
  ): Promise<CatalogSnapshot> {
    return this.client.$transaction((tx) => reuse(tx, () => this.readInSnapshot(tx, options)), {
      isolationLevel: "RepeatableRead",
      ...catalogReadLimits,
    });
  }

  /** Read within a caller-owned RepeatableRead transaction. */
  async readInSnapshot(
    tx: Prisma.TransactionClient,
    {
      includeFreshness = false,
      requireTimetableEvidence = false,
      includeComparisonTripFacts = false,
    }: CatalogReadOptions = {},
  ): Promise<CatalogSnapshot> {
    const now = new Date();
    // A transaction has one connection, so start each query after the previous one.
    const editionRows = await tx.festivalEdition.findMany({
      include: {
        festival: { include: { logo: { select: { festivalId: true } } } },
        archivedFestival: true,
        venue: true,
        organizer: true,
        ...(includeComparisonTripFacts && {
          arrivalFacts: { select: arrivalFactSelect, orderBy: { kind: "asc" } },
          campingFacts: { select: campingFactSelect, orderBy: { field: "asc" } },
        }),
        sources: { where: { enabled: true }, select: { deprecatedAt: true } },
        lineup: {
          include: { artist: { select: { id: true, slug: true, name: true, aliases: true } } },
          orderBy: [{ billing: "asc" }, { position: "asc" }],
        },
        provenance: { orderBy: [{ field: "asc" }, { checkedAt: "asc" }] },
        lineupDays: { include: { artist: { select: { name: true, slug: true } } } },
        timetable: {
          // Legacy display defaults are not evidence for data-quality coverage.
          ...(requireTimetableEvidence && {
            where: {
              sourceUrl: { not: null },
              observedAt: { not: null },
              timeZone: { not: null },
            },
          }),
          orderBy: [{ date: "asc" }, { start: "asc" }, { stage: "asc" }],
        },
        playlists: { orderBy: { provider: "asc" } },
        playlistLinks: { select: { provider: true, url: true } },
      },
      orderBy: [{ year: "asc" }, { festival: { catalogOrder: "asc" } }],
    });
    const artistRows = await tx.artist.findMany({
      include: {
        identities: { orderBy: { position: "asc" } },
        links: { orderBy: { position: "asc" } },
        provenance: { orderBy: { position: "asc" } },
        formerArtists: { select: { slug: true } },
      },
      orderBy: { slug: "asc" },
    });
    const freshnessEvidence = includeFreshness ? await readFreshnessEvidence(tx, now) : undefined;
    if (!editionRows.length || !artistRows.length)
      throw new Error("database catalogue is empty or incomplete");

    const currentIds = editionRows
      .filter((row) => row.recordState === "CURRENT")
      .map((row) => row.id);
    const lifecycles = await readApprovedEditionLifecyclesInSnapshot(tx, currentIds);
    const ticketStatusOf = await readPublicTicketStatus(tx, editionRows, now);
    const approvedTiers = new Map<string, PublicTicketOffers>();
    for (const { editionId, proposal } of await readApprovedTicketOffers(tx, currentIds)) {
      const { editionYear, sourceUrl, observedAt, offers } = proposal;
      approvedTiers.set(editionId, {
        editionYear,
        sourceUrl,
        observedAt,
        ...(proposal.resale
          ? {
              resale: {
                url: proposal.resale.url,
                sourceUrl: proposal.resale.sourceUrl,
                observedAt: proposal.resale.observedAt,
              },
            }
          : {}),
        offers: offers.map(({ key, kind, label, status, price, saleDateText, days }) => ({
          key,
          kind,
          label,
          status,
          price,
          saleDateText,
          days,
        })),
      });
    }
    const editions = editionRows.map((row) => {
      const festival = row.archivedFestival ?? row.festival;
      const announced = row.lineup.filter(({ status }) => status === "ANNOUNCED");
      const billed = (as: "HEADLINER" | "LINEUP") =>
        announced.filter(({ billing }) => billing === as).map(({ artist }) => artist);
      const topActs = billed("HEADLINER");
      const otherActs = billed("LINEUP");
      const headliners = topActs.map(({ name }) => name);
      const lineup = otherActs.map(({ name }) => name);
      const sharedNames = [...Map.groupBy([...topActs, ...otherActs], ({ name }) => name)]
        .filter(([, acts]) => acts.length > 1)
        .map(([name, acts]) => [name, acts.map(({ slug }) => slug)] as const);
      const checks = freshnessEvidence?.checksByEdition.get(row.id) ?? [];
      const lastSuccessfulSourceCheckAt = latestDate(
        checks.map(({ checkedAt }) => instant(checkedAt)),
      );
      const provenanceCheckedAt = latestDate(
        row.provenance
          .filter(({ checkedAt }) => checkedAt <= now)
          .map(({ checkedAt }) => checkedAt.toISOString()),
      );
      const allocations = new Map(
        row.lineupDays
          .filter(
            (allocation) =>
              dateOnly(allocation.startDate) === dateOnly(row.startDate) &&
              dateOnly(allocation.endDate) === dateOnly(row.endDate),
          )
          .map((allocation) => [allocation.artistId, allocation]),
      );
      const lineupDays = row.lineup
        .filter(({ artistId, status }) => status === "ANNOUNCED" || allocations.has(artistId))
        .map(({ artist, status, billing }) => {
          const allocation = allocations.get(artist.id);
          return {
            artist: artist.name,
            artistSlug: artist.slug,
            dates: allocation?.dates.map((date) => dateOnly(date)!) ?? [],
            cancelled: status === "CANCELLED" || allocation?.status === "CANCELLED",
            ...(status === "ANNOUNCED" && billing === "HEADLINER" && { headliner: true as const }),
            sourceUrl: allocation?.sourceUrl,
            observedAt: allocation?.observedAt.toISOString(),
          };
        });
      const rosterIds = new Set(row.lineup.map(({ artistId }) => artistId));
      for (const allocation of allocations.values()) {
        if (allocation.status !== "CANCELLED" || rosterIds.has(allocation.artistId)) continue;
        lineupDays.push({
          artist: allocation.artist.name,
          artistSlug: allocation.artist.slug,
          dates: allocation.dates.map((date) => dateOnly(date)!),
          cancelled: true,
          sourceUrl: allocation.sourceUrl,
          observedAt: allocation.observedAt.toISOString(),
        });
      }
      const roster = announced.map(({ artist }) => artist);
      const aliases = row.timetable.length ? artistAliasIndex(roster) : undefined;
      const rosterById = new Map(roster.map((artist) => [artist.id, artist.name]));
      return {
        ...(lifecycles.has(row.id) ? { editionLifecycle: lifecycles.get(row.id)! } : {}),
        lineupDays: lineupDays.some(({ sourceUrl }) => sourceUrl) ? lineupDays : undefined,
        ...(freshnessEvidence && {
          freshness: {
            lastSuccessfulSourceCheckAt,
            checkedAt: latestDate([
              lastSuccessfulSourceCheckAt,
              provenanceCheckedAt,
              lifecycles.get(row.id)?.observedAt,
            ]),
            lastPublishedAt: freshnessEvidence.publishedByEdition.get(
              editionKey(row.festival.slug, row.year),
            ),
            sourceCheckStale: checks.some(({ stale }) => stale),
          },
        }),
        slug: row.festival.slug,
        name: festival.name,
        country: festival.country,
        countryCode: festival.countryCode,
        city: festival.city ?? undefined,
        startDate: dateOnly(row.startDate),
        endDate: dateOnly(row.endDate),
        dateLabel: row.dateLabel ?? undefined,
        ...(row.recordState === "CURRENT" &&
          row.organizer &&
          dateOnly(row.organizer.startDate) === dateOnly(row.startDate) &&
          dateOnly(row.organizer.endDate) === dateOnly(row.endDate) && {
            organizer: { editionYear: row.year, name: row.organizer.name },
          }),
        reviewedPlaylistLinks:
          row.recordState !== "TRACKING" && row.playlistLinks.length
            ? {
                spotify: row.playlistLinks.find(({ provider }) => provider === "spotify")?.url,
                youtube_music: row.playlistLinks.find(
                  ({ provider }) => provider === "youtube_music",
                )?.url,
              }
            : undefined,
        headliners,
        lineup,
        ...(sharedNames.length && { namesakes: Object.fromEntries(sharedNames) }),
        ...(row.finalLineupFingerprint &&
        announced.length &&
        row.finalLineupFingerprint === rosterFingerprint(row.id, row.lineup)
          ? { finalLineup: true as const }
          : {}),
        officialUrl: festival.officialUrl,
        ...(row.festival.logo ? { hasLogo: true as const } : {}),
        ticketsUrl: row.ticketsUrl ?? undefined,
        setlistUrl: row.festival.setlistUrl ?? undefined,
        status: lower(row.status),
        editionYear: row.year,
        sourceDeprecated:
          !!row.sources?.length && row.sources.every((s) => s.deprecatedAt !== null),
        sourceDeprecatedAt:
          row.sources?.length && row.sources.every((s) => s.deprecatedAt !== null)
            ? row.sources.map((s) => s.deprecatedAt!.toISOString()).sort()[0]
            : undefined,
        ...(approvedTiers.has(row.id) ? { ticketOffers: approvedTiers.get(row.id)! } : {}),
        ticketStatus: ticketStatusOf(row),
        updatedAt: row.sourceUpdatedAt.toISOString(),
        genres: row.festival.genres,
        coordinates:
          festival.latitude === null || festival.longitude === null
            ? undefined
            : { latitude: festival.latitude, longitude: festival.longitude },
        venue: publicFestivalVenue(row.venue, {
          editionYear: row.year,
          city: festival.city ?? undefined,
          countryCode: festival.countryCode,
          officialUrl: festival.officialUrl,
        }),
        timetable: row.timetable.length
          ? row.timetable.map((performance): TimetableEntry => {
              const owners = performance.artistId ? [] : aliases!(performance.artistName);
              const name =
                (performance.artistId && rosterById.get(performance.artistId)) ||
                (owners.length === 1 ? owners[0].name : performance.artistName);
              const entry: TimetableEntry = {
                date: dateOnly(performance.date)!,
                stage: performance.stage,
                start: performance.start,
                artist: name,
                timeZone: performance.timeZone ?? "UTC",
                sourcePerformanceId: performance.sourcePerformanceId ?? undefined,
                status: performance.status === "CANCELLED" ? "cancelled" : "scheduled",
                sourceUrl: performance.sourceUrl ?? festival.officialUrl,
                observedAt: instant(performance.observedAt) ?? row.sourceUpdatedAt.toISOString(),
              };
              const { startsAt, endsAt, timeZone, sourceUrl, observedAt } = performance;
              if (!startsAt || !endsAt || !timeZone || !sourceUrl || !observedAt) return entry;
              const window = { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() };
              return timetableEntrySchema.safeParse({ ...entry, window }).success
                ? { ...entry, window }
                : entry;
            })
          : undefined,
        recordState: lower(row.recordState),
        completeness: lower(row.completeness),
        snapshotAt: instant(row.snapshotAt),
        provenance: row.provenance.map((source) => ({
          field: source.field,
          url: source.url,
          checkedAt: source.checkedAt.toISOString(),
          note: source.note,
        })),
      } satisfies FestivalEdition & Pick<Festival, "reviewedPlaylistLinks">;
    });
    const currentEditions = editions.filter(({ recordState }) => recordState === "current");
    const currentArtistNames = new Set(
      currentEditions.flatMap((edition) => announcedArtists(edition)),
    );
    const pastAppearances = new Map<string, FestivalEdition[]>();
    for (const [index, { lineup }] of editionRows.entries()) {
      const edition = editions[index];
      if (edition.recordState !== "archived" || !publicSeasonEditions([edition]).length) continue;
      for (const { artist, status } of lineup) {
        if (status !== "ANNOUNCED") continue;
        pastAppearances.set(artist.slug, [...(pastAppearances.get(artist.slug) ?? []), edition]);
      }
    }
    const tripFactsBySlug = new Map<string, NonNullable<Festival["comparisonTripFacts"]>>();
    if (includeComparisonTripFacts) {
      for (const row of editionRows) {
        if (row.recordState !== "CURRENT" || lifecycles.has(row.id)) continue;
        const item = {
          ...row.festival,
          city: row.festival.city ?? undefined,
          editionYear: row.year,
        };
        const camping = publicCampingFacts(item, row.campingFacts);
        const arrival = publicArrivalFacts(item, row.arrivalFacts);
        if (camping.length || arrival.length) tripFactsBySlug.set(item.slug, { camping, arrival });
      }
    }
    const festivalsFromDatabase: Festival[] = currentEditions.map((edition) => {
      const {
        recordState: _recordState,
        snapshotAt: _snapshotAt,
        provenance: _provenance,
        ...festival
      } = edition;
      return {
        ...festival,
        comparisonTripFacts: tripFactsBySlug.get(festival.slug),
        headliners: [...festival.headliners],
        lineup: [...festival.lineup],
        timetable: festival.timetable?.map((performance) => ({ ...performance })),
      };
    });
    const profiles: ArtistProfile[] = artistRows
      .filter((row) => currentArtistNames.has(row.name) || pastAppearances.has(row.slug))
      .map((row) => ({
        name: row.name,
        slug: row.slug,
        aliases: row.aliases,
        origin: row.origin ?? undefined,
        genres: row.genres,
        biography: row.biography ?? undefined,
        identities: Object.fromEntries(
          row.identities.map(({ provider, externalId }) => [provider, externalId]),
        ) as ArtistProfile["identities"],
        identityState: lower(row.identityState),
        links: row.links
          .filter(({ withdrawnReason }) => !withdrawnReason)
          .map(({ label, url, source, verified }) => ({
            label,
            url,
            source: source as ArtistProfile["links"][number]["source"],
            verified,
          })),
        spotifyStats:
          row.spotifyStatsCheckedAt &&
          row.spotifyStatsArtistId &&
          row.spotifyStatsArtistId === verifiedSpotifyArtistId(row) &&
          row.spotifyStatsSourceUrl
            ? {
                popularity: row.spotifyPopularity,
                followers: row.spotifyFollowers === null ? null : Number(row.spotifyFollowers),
                checkedAt: row.spotifyStatsCheckedAt.toISOString(),
                artistId: row.spotifyStatsArtistId!,
                sourceUrl: row.spotifyStatsSourceUrl,
              }
            : undefined,
        topTracks: row.topTracks,
        recentSetlists: artistSetlists(row.recentSetlists),
        provenance: row.provenance.map(({ field, source, url, checkedAt }) => ({
          field,
          source: source as ArtistProfile["provenance"][number]["source"],
          url,
          checkedAt: checkedAt.toISOString().slice(0, 10),
        })),
        profileCheckedAt: row.enrichmentReason
          ? undefined
          : row.enrichmentCheckedAt?.toISOString().slice(0, 10),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    const artists = profiles.filter(({ name }) => currentArtistNames.has(name));
    const pastArtists = profiles.filter(({ name }) => !currentArtistNames.has(name));
    const playlists: Record<string, PlaylistStatus> = {};
    const editionPlaylists: Record<string, PlaylistStatus> = {};
    for (const row of editionRows.filter(({ recordState }) => recordState !== "TRACKING")) {
      const spotify = row.playlists.find(
        ({ provider, url }) =>
          provider === "spotify" &&
          /^https:\/\/open\.spotify\.com\/playlist\/[A-Za-z0-9]{22}(?:\?[^\s#]*)?$/.test(url),
      );
      const youtube = row.playlists.find(
        ({ provider, url }) => provider === "youtube_music" && YOUTUBE_URL.test(url),
      );
      if (!spotify && !youtube) continue;
      const spotifyCoverage = playlistCoverage(spotify);
      const status: PlaylistStatus = {
        spotifyUrl: spotify?.url,
        youtubeMusicUrl: youtube?.url,
        youtubeMusicArtists: youtube?.artistCount ?? undefined,
        youtubeMusicTracks: youtube?.trackCount ?? undefined,
        artists:
          spotify?.artistCount ?? row.lineup.filter(({ status }) => status === "ANNOUNCED").length,
        tracks: spotify?.trackCount ?? 0,
        updatedAt:
          instant(spotify?.syncedAt ?? youtube?.syncedAt ?? null) ??
          row.sourceUpdatedAt.toISOString(),
        coverage: {
          spotify: spotifyCoverage?.verified ? spotifyCoverage : undefined,
          youtubeMusic: playlistCoverage(youtube),
        },
      };
      if (row.recordState === "CURRENT") playlists[row.festival.slug] = status;
      editionPlaylists[editionKey(row.festival.slug, row.year)] = status;
    }
    const freshness = {
      checkedAt: latestDate(currentEditions.map(({ freshness }) => freshness?.checkedAt)),
      lastPublishedAt: latestDate(
        currentEditions.map(({ freshness }) => freshness?.lastPublishedAt),
      ),
    };
    const artistSlugsByFestival = Object.fromEntries(
      editionRows
        .filter((row) => row.recordState === "CURRENT")
        .map((row) => [
          row.festival.slug,
          lifecycles.has(row.id)
            ? []
            : [
                ...new Set(
                  row.lineup
                    .filter(
                      ({ status, billing }) =>
                        status === "ANNOUNCED" && (billing === "HEADLINER" || billing === "LINEUP"),
                    )
                    .map((entry) => entry.artist.slug),
                ),
              ],
        ]),
    );
    const visibleSlugs = new Set(artists.map((artist) => artist.slug));
    const discoveryLineups = {
      artistSlugsByFestival,
      artistNamesBySlug: Object.fromEntries(
        artistRows
          .filter((artist) => visibleSlugs.has(artist.slug))
          .map(({ slug, name }) => [slug, name]),
      ),
      legacyFavoriteSlugs: {
        ...uniqueFavoriteSlugs(artistRows, visibleSlugs),
        ...Object.fromEntries(
          artistRows
            .filter((artist) => visibleSlugs.has(artist.slug))
            .flatMap(({ slug, formerArtists }) =>
              formerArtists.map((former) => [favoriteArtistKey(former.slug), slug]),
            ),
        ),
      },
    };
    return Object.freeze({
      festivals: festivalsFromDatabase,
      editions,
      artists,
      pastArtists,
      // The keys are artist addresses: without a prototype, "constructor" is no key by itself.
      pastAppearances: Object.assign(Object.create(null), Object.fromEntries(pastAppearances)),
      playlists,
      editionPlaylists,
      discoveryLineups,
      freshness,
    });
  }
}

export async function readCatalog({
  database,
  reuse,
  ...options
}: CatalogReadOptions & {
  database?: PrismaClient;
  reuse?: ReuseRead<CatalogSnapshot>;
} = {}): Promise<CatalogSnapshot> {
  const client = database ?? (await import("../db.ts")).db;
  return new DatabaseCatalogRepository(client).read(options, reuse);
}

const queueRead = createReadQueue<CatalogSnapshot>();
const keptRead = createKeptReads<CatalogSnapshot>();

// Normalize options so equivalent reads share a projection within a request and among requests.
const getRequestCatalog = cache(
  (
    includeFreshness: boolean,
    requireTimetableEvidence: boolean,
    includeComparisonTripFacts: boolean,
  ) => {
    const options = { includeFreshness, requireTimetableEvidence, includeComparisonTripFacts };
    const key = JSON.stringify(options);
    return queueRead(key, () => readCatalog({ ...options, reuse: keptRead(key) }));
  },
);

export function getCatalog(options?: CatalogReadOptions) {
  return getRequestCatalog(
    options?.includeFreshness === true,
    options?.requireTimetableEvidence === true,
    options?.includeComparisonTripFacts === true,
  );
}
