import {
  CanonicalReviewConflict,
  catalogueConflict,
  invalidValues,
} from "../admin-request-error.ts";
import { recordArtistLineupAdditions } from "./artist-notifications.ts";
import { publishArrivalObservation, type ArrivalObservation } from "./arrival-import.ts";
import { publishCampingObservation, type CampingObservation } from "./camping-import.ts";
import { isDeepStrictEqual } from "node:util";
import { countryList } from "../country-names.ts";
import { editionDateProblem } from "../domain/edition-dates.ts";
import type { Coordinates } from "../festival-discovery.ts";
import { isFestivalLink } from "../festival-input.ts";
import type { OrganizerObservation } from "./edition-organizer.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { artistOrthographyKey } from "./artist-orthography.ts";
import { artistSlug, artistSlugOwners } from "./artist-slug.ts";
import {
  AdminRunStatus,
  ArtistIdentityState,
  CatalogPublicationSource,
  FestivalStatus,
  LineupBilling,
  Prisma,
  TicketStatus,
  type Festival,
  type PrismaClient,
} from "@prisma/client";
import {
  notificationEventsForChanges,
  reviewedAdmissionEffects,
  uniqueNotificationEvents,
  type PublishedNotificationEvent,
} from "../ingestion/notification-events.ts";
import {
  requiresProgramCandidateDateDecision,
  type FestivalCandidate,
  type FestivalChange,
  type IngestionResult,
} from "../ingestion/types.ts";
import type { ReviewedDateChange } from "../ingestion/recipes/review-date-changes.ts";
import { readActiveStoredRecipe } from "../ingestion/recipes/active-recipe.ts";
import { candidateEvidenceRows } from "../ingestion/repository.ts";
import { verifyRoleBoundStoredCandidate } from "../ingestion/recipe-program/stored-verification.ts";
import {
  decodeRecipeCapturePayload,
  RECIPE_WORKER_LABEL,
} from "../ingestion/recipes/capture-store.ts";
import {
  programCaptureInput,
  requiredProgramHtmlChild,
} from "../ingestion/recipes/program-captures.ts";
import {
  hasVerifiedFestivalProgram,
  hasVerifiedPageRoster,
  programPairSha256,
} from "../ingestion/recipes/program-selection.ts";
import { inventoryRoute } from "../ingestion/recipes/inventory-document.ts";
import {
  optionalProgramHtml,
  recipeBinding,
  recipeEntryFetchUrl,
} from "../ingestion/recipes/schema.ts";
import {
  programAcquisitionMatches,
  readSealedRecipeManifest,
  verifyRetainedProgramCaptures,
} from "../ingestion/recipes/sealed-replay.ts";

type Database = PrismaClient | Prisma.TransactionClient;
type CatalogChange = { field: string; before?: unknown; after?: unknown };

const festivalStatuses = {
  confirmed: FestivalStatus.CONFIRMED,
  partial: FestivalStatus.PARTIAL,
  tba: FestivalStatus.TBA,
} as const;
const ticketStatuses = {
  available: TicketStatus.AVAILABLE,
  low: TicketStatus.LOW,
  not_on_sale: TicketStatus.NOT_ON_SALE,
  sold_out: TicketStatus.SOLD_OUT,
  day_tickets_only: TicketStatus.DAY_TICKETS_ONLY,
  sales_ended: TicketStatus.SALES_ENDED,
  free: TicketStatus.FREE,
  unavailable: TicketStatus.UNAVAILABLE,
  unknown: TicketStatus.UNKNOWN,
} as const;
const json = (value: unknown) => value as Prisma.InputJsonValue;
const isoDate = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const trimFact = (value: unknown) => (typeof value === "string" ? value.trim() : value);
const normalizeTicketLink = (value: unknown) =>
  typeof value === "string" ? value.trim() || null : value;

export const storedCoordinates = ({ latitude, longitude }: Festival) =>
  latitude === null || longitude === null ? null : { latitude, longitude };

/**
 * The name and the code always describe the same country. The stored coordinates belong to the old
 * city or country, and an unknown place is better than a wrong one.
 */
function movedPlace(festival: Festival, field: string, next: string) {
  const cleared = { latitude: null, longitude: null };
  if (field === "city") return next === trimFact(festival.city) ? null : cleared;
  if (field !== "country") return null;
  const countryCode = countryList("en").find(({ name }) => name === next)?.code;
  if (!countryCode) throw invalidValues("Invalid country");
  return countryCode === festival.countryCode ? null : { countryCode, ...cleared };
}

/** A draft can also change the city and the country, and each change has its own approval. */
function coordinatesForPlace(value: unknown, { city, country }: Festival) {
  const place = value as (Pick<Festival, "city" | "country"> & Coordinates) | null;
  if (!place) return null;
  if (trimFact(place.city) !== trimFact(city) || place.country !== trimFact(country))
    throw catalogueConflict("Approve the city and country of these coordinates first");
  return { latitude: place.latitude, longitude: place.longitude };
}

function dateOnly(value: unknown) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isFinite(date.getTime()) && isoDate(date) === value) return date;
  }
  throw new Error("Invalid catalogue date");
}

/** List names that cannot become new artists, each with the owner of that name or catalogue address. */
export function reviewedLineupNameConflicts(
  names: readonly string[],
  artists: Parameters<typeof artistAliasIndex>[0],
) {
  type Owner = { id: string | null; name: string };
  const lookup = artistAliasIndex(artists, { orthography: true });
  const slugs: Map<string, Owner> = artistSlugOwners(artists);
  const approvedNames = new Map<string, Owner>();
  return names.flatMap((name) => {
    const slug = artistSlug(name);
    const key = artistOrthographyKey(name.normalize("NFC"));
    const owner = slugs.get(slug) ?? approvedNames.get(key);
    const owners: Owner[] = owner ? [owner] : lookup(name);
    if (!slug || owners.length) return [{ name, artists: owners }];
    const proposed = { id: null, name };
    slugs.set(slug, proposed);
    approvedNames.set(key, proposed);
    return [];
  });
}

function stringList(value: unknown, field: string) {
  // A structured roster is a full replacement, so dropping an invalid slot
  // could silently remove existing artists. Only text accepts blank lines, and it
  // has one artist per line because an official name can contain a comma.
  if (Array.isArray(value) && value.some((item) => typeof item !== "string" || !item.trim()))
    throw invalidValues(`Invalid ${field} list`);
  const values: string[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/\r?\n/)
      : [];
  const cleaned = values.map((item) => item.trim()).filter(Boolean);
  if (!cleaned.length && value !== "" && (!Array.isArray(value) || value.length))
    throw invalidValues(`Invalid ${field} list`);
  const keys = cleaned.map((item) => item.toLocaleLowerCase());
  if (new Set(keys).size !== keys.length)
    throw invalidValues(`Ambiguous duplicate ${field} artist`);
  return cleaned;
}

function artistResolver(db: Database, observedAt: Date) {
  // One lazy global read per publication; newly created identities enter the
  // same index immediately, including slug collisions within this roster.
  const load = async () => {
    const all = await db.artist.findMany({
      select: { id: true, slug: true, name: true, aliases: true },
    });
    return {
      lookup: artistAliasIndex(all, { orthography: true }),
      bySlug: artistSlugOwners(all),
    };
  };
  let snapshot: ReturnType<typeof load> | undefined;
  const index = () => (snapshot ??= load());
  const ensure = async (name: string, requireNew = false) => {
    const { lookup, bySlug } = await index();
    const slug = artistSlug(name);
    const matches = lookup(name);
    if (matches.length > 1) throw catalogueConflict(`Ambiguous artist identity for ${name}`);
    const matched = matches[0];
    if (matched) {
      if (requireNew) throw new Error("Reviewed lineup artist already has a canonical owner");
      return matched;
    }
    const collision = bySlug.get(slug);
    if (collision)
      throw catalogueConflict(`Artist slug collision: ${slug} (${collision.name} / ${name})`);
    if (!slug) throw invalidValues(`Cannot derive artist slug for ${name}`);
    const checkedAt = observedAt.toISOString().slice(0, 10);
    const created = await db.artist.create({
      data: {
        slug,
        name,
        aliases: [],
        genres: [],
        identityState: ArtistIdentityState.UNRESOLVED,
        topTracks: [],
        recentSetlists: json([]),
        freshness: json({
          profile: { checkedAt, cadenceDays: 90, refreshAfter: checkedAt },
          music: { checkedAt, cadenceDays: 14, refreshAfter: checkedAt },
          setlists: { checkedAt, cadenceDays: 7, refreshAfter: checkedAt },
        }),
      },
    });
    lookup.add(created);
    bySlug.set(created.slug, created);
    return created;
  };
  return Object.assign(ensure, {
    async observedIn(name: string, roster: unknown) {
      if (!Array.isArray(roster)) return false;
      const { lookup } = await index();
      const owners = lookup(name);
      if (owners.length > 1) throw new Error(`Ambiguous artist identity for ${name}`);
      if (!owners.length) return roster.includes(name);
      return roster.some((entry) => {
        if (typeof entry !== "string") return false;
        const matches = lookup(entry);
        return matches.length === 1 && matches[0].id === owners[0].id;
      });
    },
  });
}

type EnsureArtist = ReturnType<typeof artistResolver>;

type RosterEntry = {
  artistId: string;
  billing: LineupBilling;
  position: number;
};

function rosterPositions(
  billing: LineupBilling,
  artistIds: string[],
  cancelled: RosterEntry[],
): RosterEntry[] {
  const occupied = new Set(
    cancelled.filter((entry) => entry.billing === billing).map((entry) => entry.position),
  );
  let position = 0;
  return artistIds.map((artistId) => {
    while (occupied.has(position)) position++;
    return { artistId, billing, position: position++ };
  });
}

async function updateAnnouncedRoster(
  db: Database,
  editionId: string,
  announced: (RosterEntry & { id: string })[],
  cancelled: RosterEntry[],
  next: RosterEntry[],
) {
  const byArtist = new Map(announced.map((entry) => [entry.artistId, entry]));
  const nextIds = new Set(next.map((entry) => entry.artistId));
  const removed = announced.filter((entry) => !nextIds.has(entry.artistId));
  if (removed.length)
    await db.lineupEntry.deleteMany({ where: { id: { in: removed.map((entry) => entry.id) } } });

  const additions: RosterEntry[] = [];
  const moves: { id: string; billing: LineupBilling; position: number }[] = [];
  for (const { artistId, billing, position } of next) {
    const existing = byArtist.get(artistId);
    if (!existing) additions.push({ artistId, billing, position });
    else if (existing.billing !== billing || existing.position !== position)
      moves.push({ id: existing.id, billing, position });
  }

  // Move surviving rows temporarily out of occupied positions before swaps
  // or billing changes. The caller's transaction hides intermediate positions.
  const occupied = new Set([...announced, ...cancelled, ...next].map((entry) => entry.position));
  let temporary = -1;
  for (const { id } of moves) {
    while (occupied.has(temporary)) temporary--;
    await db.lineupEntry.update({ where: { id }, data: { position: temporary-- } });
  }
  for (const { id, billing, position } of moves) {
    await db.lineupEntry.update({ where: { id }, data: { billing, position } });
  }

  if (additions.length)
    await db.lineupEntry.createMany({ data: additions.map((entry) => ({ ...entry, editionId })) });

  // Position shifts alone do not announce an artist.
  return [
    ...removed.map(({ artistId }) => artistId),
    ...additions.map(({ artistId }) => artistId),
    ...next
      .filter(
        ({ artistId, billing }) =>
          byArtist.has(artistId) && byArtist.get(artistId)?.billing !== billing,
      )
      .map(({ artistId }) => artistId),
  ];
}

async function replaceLineup(
  db: Database,
  editionId: string,
  billing: LineupBilling,
  names: string[],
  ensureArtist: EnsureArtist,
  expected?: string[],
) {
  const otherBilling =
    billing === LineupBilling.HEADLINER ? LineupBilling.LINEUP : LineupBilling.HEADLINER;
  const existing = await db.lineupEntry.findMany({
    where: { editionId, billing },
    include: { artist: true },
    orderBy: { position: "asc" },
  });
  const announced = existing.filter(({ status }) => status === "ANNOUNCED");
  const cancelled = existing.filter(({ status }) => status === "CANCELLED");
  const current = announced.map(({ artist }) => artist.name);
  if (same(current, names)) return null;
  if (expected && !same(current, expected))
    throw new CanonicalReviewConflict("Stale reviewed lineup");
  const other = await db.lineupEntry.findMany({
    where: { editionId, billing: otherBilling },
    include: { artist: true },
  });
  const otherNames = new Set(other.map(({ artist }) => artist.name.toLocaleLowerCase()));
  if (names.some((name) => otherNames.has(name.toLocaleLowerCase())))
    throw catalogueConflict("Artist cannot have ambiguous lineup billing");
  const artists = [];
  for (const name of names) artists.push(await ensureArtist(name));
  if (
    new Set(artists.map((a) => a.id)).size !== artists.length ||
    artists.some((a) => other.some((entry) => entry.artistId === a.id))
  )
    throw catalogueConflict(
      "Artist cannot have ambiguous lineup billing or duplicate alias identities",
    );
  if (artists.some((artist) => cancelled.some((entry) => entry.artistId === artist.id)))
    throw catalogueConflict("Cancellation requires separate explicit review");
  if (
    same(
      announced.map((entry) => entry.artistId),
      artists.map((a) => a.id),
    )
  )
    return null;
  return updateAnnouncedRoster(
    db,
    editionId,
    announced,
    cancelled,
    rosterPositions(
      billing,
      artists.map((a) => a.id),
      cancelled,
    ),
  );
}

async function addLineupArtist(
  db: Database,
  editionId: string,
  billing: LineupBilling,
  name: string,
  ensureArtist: EnsureArtist,
) {
  const artist = await ensureArtist(name);
  const existing = await db.lineupEntry.findUnique({
    where: { editionId_artistId: { editionId, artistId: artist.id } },
  });
  if (existing) {
    if (existing.status === "CANCELLED")
      throw new Error("Cancellation requires separate explicit review");
    if (existing.billing !== billing) throw new Error(`Ambiguous billing change for ${name}`);
    return null;
  }
  await appendLineupArtists(db, editionId, billing, [artist.id]);
  return artist.id;
}

async function appendLineupArtists(
  db: Database,
  editionId: string,
  billing: LineupBilling,
  artistIds: string[],
) {
  if (!artistIds.length) return;
  const last = await db.lineupEntry.aggregate({
    where: { editionId, billing },
    _max: { position: true },
  });
  const firstPosition = (last._max.position ?? -1) + 1;
  await db.lineupEntry.createMany({
    data: artistIds.map((artistId, offset) => ({
      editionId,
      artistId,
      billing,
      position: firstPosition + offset,
    })),
  });
}

async function advanceEditionSourceClock(db: Database, editionId: string, observedAt: Date) {
  await db.festivalEdition.updateMany({
    where: { id: editionId, sourceUpdatedAt: { lt: observedAt } },
    data: { sourceUpdatedAt: observedAt },
  });
}

async function applyFestivalChanges(
  db: Database,
  input: {
    festivalSlug: string;
    expectedYear?: number;
    expectedEditionId?: string;
    changes: CatalogChange[];
    strictBefore: boolean;
  },
  ensureArtist: EnsureArtist,
) {
  const festival = await db.festival.findUnique({
    where: { slug: input.festivalSlug },
    include: { editions: { where: { recordState: "CURRENT" } } },
  });
  if (!festival) throw catalogueConflict(`Unknown catalogue festival: ${input.festivalSlug}`);
  if (festival.editions.length !== 1)
    throw catalogueConflict(`Ambiguous current edition for ${input.festivalSlug}`);
  const edition = festival.editions[0];
  if (input.expectedEditionId !== undefined && edition.id !== input.expectedEditionId)
    throw new CanonicalReviewConflict("Reviewed edition is no longer current");
  if (input.expectedYear !== undefined && edition.year !== input.expectedYear)
    throw new Error(
      `Candidate edition ${input.expectedYear} does not match catalogue edition ${edition.year}`,
    );

  const previousArtistIds = input.changes.some(({ field }) =>
    ["lineup", "headliners"].includes(field),
  )
    ? (
        await db.lineupEntry.findMany({
          where: { editionId: edition.id },
          select: { artistId: true },
        })
      ).map(({ artistId }) => artistId)
    : undefined;
  const dateChanges = input.changes.filter(
    ({ field }) => field === "startDate" || field === "endDate",
  );
  const proposed = new Map(
    dateChanges.map(({ field, after }) => [field, after === "" ? null : after]),
  );
  if (dateChanges.length) {
    if (proposed.size !== dateChanges.length) throw new Error("Duplicate festival date changes");
    const start = proposed.has("startDate")
      ? proposed.get("startDate")
      : isoDate(edition.startDate);
    const end = proposed.has("endDate") ? proposed.get("endDate") : isoDate(edition.endDate);
    const problem = editionDateProblem(edition.year, start, end);
    if (problem) throw invalidValues(problem);
  }

  const changedFields: string[] = [];
  const replacedValues = new Map<string, unknown>();
  const affectedArtistIds: string[] = [];
  let clearedCoordinates: Coordinates | null = null;
  for (const change of input.changes) {
    let current: unknown;
    let changed = false;
    switch (change.field) {
      case "city":
      case "name":
      case "country":
      case "officialUrl": {
        current = trimFact(festival[change.field]);
        const before = trimFact(change.before);
        const next = trimFact(change.after);
        if (typeof next !== "string" || !next) throw invalidValues(`Invalid ${change.field}`);
        if (change.field === "officialUrl" && !isFestivalLink("officialUrl", next))
          throw invalidValues("Invalid officialUrl");
        const moved = movedPlace(festival, change.field, next);
        if (input.strictBefore && !same(current, before) && !same(current, next))
          throw new CanonicalReviewConflict(
            `Stale ${change.field} value for ${input.festivalSlug}`,
          );
        if (!same(current, next) || moved) {
          if (moved) clearedCoordinates = storedCoordinates(festival);
          if (moved && "countryCode" in moved) changedFields.push("countryCode");
          await db.festival.update({
            where: { id: festival.id },
            data: { [change.field]: next, ...moved },
          });
          changed = true;
        }
        break;
      }
      case "coordinates": {
        current = storedCoordinates(festival);
        const next = coordinatesForPlace(change.after, festival);
        // Unknown coordinates are not a newer value: approving the city or the country cleared them.
        if (
          current &&
          !isDeepStrictEqual(current, change.before) &&
          !isDeepStrictEqual(current, next)
        )
          throw new CanonicalReviewConflict(`Stale coordinates for ${input.festivalSlug}`);
        if (!isDeepStrictEqual(current, next)) {
          await db.festival.update({
            where: { id: festival.id },
            data: next ?? { latitude: null, longitude: null },
          });
          changed = true;
        }
        break;
      }
      case "startDate":
      case "endDate": {
        current = isoDate(edition[change.field]);
        const next = proposed.get(change.field);
        const before = change.before === "" ? null : change.before;
        if (input.strictBefore && !same(current, before) && !same(current, next))
          throw new CanonicalReviewConflict(
            `Stale ${change.field} value for ${input.festivalSlug}`,
          );
        changed = !same(current, next);
        break;
      }
      case "ticketsUrl": {
        current = normalizeTicketLink(edition.ticketsUrl);
        const next = normalizeTicketLink(change.after);
        if ((next !== null && typeof next !== "string") || !isFestivalLink("ticketsUrl", next))
          throw invalidValues("Invalid ticketsUrl");
        if (
          input.strictBefore &&
          !same(current, normalizeTicketLink(change.before)) &&
          !same(current, next)
        )
          throw new CanonicalReviewConflict(`Stale ticketsUrl value for ${input.festivalSlug}`);
        if (!same(current, next)) {
          await db.festivalEdition.update({
            where: { id: edition.id },
            data: { ticketsUrl: next },
          });
          changed = true;
        }
        break;
      }
      case "status": {
        current = edition.status.toLocaleLowerCase();
        const next =
          festivalStatuses[
            String(change.after).toLocaleLowerCase() as keyof typeof festivalStatuses
          ];
        if (!next) throw invalidValues(`Invalid festival status: ${String(change.after)}`);
        if (input.strictBefore && !same(current, change.before) && !same(current, change.after))
          throw new CanonicalReviewConflict(`Stale status value for ${input.festivalSlug}`);
        if (edition.status !== next) {
          await db.festivalEdition.update({ where: { id: edition.id }, data: { status: next } });
          changed = true;
        }
        break;
      }
      case "ticketStatus": {
        current = edition.ticketStatus.toLocaleLowerCase();
        const next =
          ticketStatuses[String(change.after).toLocaleLowerCase() as keyof typeof ticketStatuses];
        if (!next) throw invalidValues(`Invalid ticket status: ${String(change.after)}`);
        if (input.strictBefore && !same(current, change.before) && !same(current, change.after))
          throw new CanonicalReviewConflict(`Stale ticketStatus value for ${input.festivalSlug}`);
        if (edition.ticketStatus !== next) {
          await db.festivalEdition.update({
            where: { id: edition.id },
            data: { ticketStatus: next },
          });
          changed = true;
        }
        break;
      }
      case "lineup":
      case "headliners": {
        const billing =
          change.field === "headliners" ? LineupBilling.HEADLINER : LineupBilling.LINEUP;
        // Admin replacements arrive as arrays; an ingestion diff adds one
        // artist verbatim, including commas in an official billing name.
        if (Array.isArray(change.after)) {
          const affected = await replaceLineup(
            db,
            edition.id,
            billing,
            stringList(change.after, change.field),
            ensureArtist,
            input.expectedEditionId ? stringList(change.before, change.field) : undefined,
          );
          changed = affected !== null;
          if (affected) affectedArtistIds.push(...affected);
        } else {
          if (typeof change.after !== "string" || !change.after.trim())
            throw new Error("Invalid announced artist");
          const artistId = await addLineupArtist(
            db,
            edition.id,
            billing,
            change.after,
            ensureArtist,
          );
          changed = artistId !== null;
          if (artistId) affectedArtistIds.push(artistId);
        }
        break;
      }
      default:
        throw new Error(`Unsupported catalogue publication field: ${change.field}`);
    }
    if (changed) {
      changedFields.push(change.field);
      replacedValues.set(change.field, current);
    }
  }
  // One statement for both dates: the database refuses an end before the start even between two updates.
  const newDates = [...proposed].filter(([field]) => changedFields.includes(field));
  if (newDates.length)
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: Object.fromEntries(newDates.map(([field, date]) => [field, dateOnly(date)])),
    });
  return {
    edition,
    festivalName: festival.name,
    resultingDates: {
      startDate: proposed.has("startDate")
        ? isoDate(dateOnly(proposed.get("startDate")))
        : isoDate(edition.startDate),
      endDate: proposed.has("endDate")
        ? isoDate(dateOnly(proposed.get("endDate")))
        : isoDate(edition.endDate),
    },
    changedFields: [...new Set(changedFields)],
    replacedValues,
    clearedCoordinates,
    affectedArtistIds,
    previousArtistIds,
  };
}

export async function createPublication(
  db: Database,
  input: {
    source: CatalogPublicationSource;
    sourceId: string;
    festivalSlug: string;
    editionYear: number;
    actorLabel: string;
    fields: string[];
    affectedArtistIds?: string[];
    previousArtistIds?: string[];
    evidence: unknown;
    playlistRefreshDeferral?: { policy: string; reason: string };
  },
) {
  if (!input.fields.length) return null;
  const lineupChanged = input.fields.some((field) => field === "lineup" || field === "headliners");
  const publication = await db.catalogPublication.create({
    data: {
      source: input.source,
      sourceId: input.sourceId,
      festivalSlug: input.festivalSlug,
      editionYear: input.editionYear,
      actorLabel: input.actorLabel,
      fields: input.fields,
      affectedArtistIds: [...new Set(input.affectedArtistIds)].sort(),
      lineupChanged,
      evidence: json(input.evidence),
    },
  });
  if (lineupChanged && input.previousArtistIds) {
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: input.festivalSlug }, year: input.editionYear },
      select: { id: true },
    });
    await recordArtistLineupAdditions(db, edition.id, input.previousArtistIds, publication.id);
  }
  const playlistRefreshRequested = lineupChanged && !input.playlistRefreshDeferral;
  if (playlistRefreshRequested)
    await db.catalogPlaylistRefresh.create({
      data: { publicationId: publication.id, festivalSlug: input.festivalSlug },
    });
  return { ...publication, playlistRefreshRequested };
}

async function stagePublicationNotifications(
  db: Prisma.TransactionClient,
  publication: { id: string; festivalSlug: string; editionYear: number },
  events: PublishedNotificationEvent[],
) {
  if (!events.length) return;
  const { id: publicationId, festivalSlug, editionYear } = publication;
  if (events.some(({ festivalId }) => festivalId !== `${festivalSlug}:${editionYear}`))
    throw new Error("Notification edition mismatch");
  await db.ingestionNotificationOutbox.createMany({
    data: uniqueNotificationEvents(events).map((event) => ({
      publicationId,
      dedupeKey: event.dedupeKey,
      event: json(event),
    })),
  });
}

/** Commit a reconciled ingestion publication and its effects in the caller's locked transaction. */
async function commitIngestionPublication(
  db: Prisma.TransactionClient,
  input: {
    candidate: { id: string; evidence: readonly { id: string }[] };
    result: Pick<IngestionResult, "festivalSlug" | "sourceUrl">;
    sourceCommit: string;
    applied: Awaited<ReturnType<typeof applyFestivalChanges>>;
    playlistRefreshDeferral?: { policy: string; reason: string };
    notificationEvents?: PublishedNotificationEvent[];
    reviewedSourceId?: string;
  },
) {
  const {
    candidate,
    result,
    sourceCommit,
    applied,
    playlistRefreshDeferral,
    notificationEvents,
    reviewedSourceId,
  } = input;
  const publication = await createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: reviewedSourceId ?? `ingestion:${candidate.id}`,
    festivalSlug: result.festivalSlug,
    editionYear: applied.edition.year,
    actorLabel: reviewedSourceId ? "administrator" : "automatic-ingestion",
    fields: applied.changedFields,
    affectedArtistIds: applied.affectedArtistIds,
    previousArtistIds: applied.previousArtistIds,
    evidence: {
      candidateId: candidate.id,
      sourceCommit,
      sourceUrl: result.sourceUrl,
      evidenceIds: candidate.evidence.map(({ id }) => id),
      ...(playlistRefreshDeferral ? { playlistRefresh: playlistRefreshDeferral } : {}),
    },
    playlistRefreshDeferral,
  });
  // The due-worker event batch is committed atomically with the catalogue.
  if (publication && notificationEvents)
    await stagePublicationNotifications(db, publication, notificationEvents);
  if (!reviewedSourceId)
    await db.ingestionCandidate.update({
      where: { id: candidate.id },
      data: {
        reviewState: publication ? "PUBLISHED" : "SUPERSEDED",
        reviewActor: "automatic-ingestion",
        reviewedAt: new Date(),
        publishedAt: publication ? new Date() : null,
        catalogueVersion: publication?.id ?? null,
      },
    });
  return publication;
}

type IngestionPublicationInput = {
  attemptId: string;
  captureId: string;
  editionId: string;
  result: IngestionResult;
  sourceCommit: string;
  notificationEvents: PublishedNotificationEvent[];
};

function assertAutomaticIngestionResult(result: IngestionResult) {
  if (
    !result.publishable ||
    result.reviewReasons.length ||
    result.changes.some(({ reviewRequired }) => reviewRequired)
  )
    throw new Error(`Refusing ambiguous ingestion publication for ${result.festivalSlug}`);
}

/** Apply a native result within the transaction that locked its sealed capture and active source lease. */
export function publishLockedProgramCandidate(
  tx: Prisma.TransactionClient,
  input: IngestionPublicationInput,
) {
  assertAutomaticIngestionResult(input.result);
  return applyPersistedIngestionResult(tx, input);
}

/** Keep the same writer for a positively reviewed, sealed known-date correction. */
export function publishReviewedProgramCandidate(
  tx: Prisma.TransactionClient,
  input: IngestionPublicationInput & { reviewedSourceId: string },
) {
  if (!requiresProgramCandidateDateDecision(input.result))
    throw new Error("Unproved reviewed ingestion correction");
  return applyPersistedIngestionResult(tx, input);
}

async function readStoredProgramPublication(
  db: Prisma.TransactionClient,
  { attemptId, captureId, editionId, result }: IngestionPublicationInput,
  ticket: boolean,
) {
  const capture = await db.importerRecipeCaptureRun.findFirst({
    where: { id: captureId, stagedAttempt: { id: attemptId }, draft: { editionId } },
    select: {
      revision: true,
      sourceId: true,
      recordedBy: true,
      manifest: true,
      manifestSha256: true,
      pin: { select: { generation: true } },
      draft: { select: { binding: true } },
    },
  });
  const savedBinding = recipeBinding.safeParse(capture?.draft.binding);
  if (!capture || !savedBinding.success)
    throw new Error("Recipe publication lacks its current capture");
  const sequence = savedBinding.data.pageSequence;
  if (!ticket && !sequence) return;
  const chained = Boolean(savedBinding.data.linkedHtmlChain);
  const optional = optionalProgramHtml(savedBinding.data);
  const inventory = inventoryRoute(savedBinding.data.pageSequence);
  if (
    !sequence &&
    !chained &&
    !requiredProgramHtmlChild(savedBinding.data) &&
    !savedBinding.data.ticketSupplement &&
    !optional
  )
    return;
  const selection = await readActiveStoredRecipe(db, capture.sourceId, "preview");
  const full = selection?.kind === "program" && hasVerifiedFestivalProgram(selection);
  const announcement =
    full || (!ticket && selection?.kind === "program" && hasVerifiedPageRoster(selection));
  if (!announcement && (!ticket || (sequence && !inventory))) return;
  if (
    selection?.kind !== "program" ||
    !("profile" in selection.programAuthority) ||
    !selection.programAuthority.evidenceAuthority.storedVerification?.documentRoles
  )
    throw new Error("Composed publication lacks its current sealed candidate");
  const {
    binding,
    programAuthority: { evidenceAuthority, sourceUrl, festivalSlug },
  } = selection;
  const verification = evidenceAuthority.storedVerification;
  const role = inventory
    ? "pages"
    : chained
      ? "entry"
      : optional
        ? optionalProgramHtml(binding)?.find((item) => item.kind === "pinnedLink")?.role
        : (binding.ticketSupplement?.role ?? requiredProgramHtmlChild(binding)?.role);
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  const invalidTicketRole =
    !role ||
    (inventory &&
      (!verification?.completeCandidate?.pageSequence ||
        !isDeepStrictEqual(inventory, inventoryRoute(binding.pageSequence)))) ||
    (chained &&
      (!binding.linkedHtmlChain ||
        !verification?.partialAnnouncement ||
        !result.changes.length ||
        result.changes.some(({ field }) => field !== "ticketStatus" && field !== "ticketsUrl") ||
        (result.candidate.ticketStatus !== "available" &&
          result.candidate.ticketStatus !== "sold_out"))) ||
    role !== verification?.documentRoles?.ticketStatus ||
    (role !== verification?.documentRoles?.ticketsUrl &&
      !(inventory && verification?.documentRoles?.ticketsUrl === "entry-and-pages"));
  if (
    (!announcement && invalidTicketRole) ||
    capture.recordedBy !== RECIPE_WORKER_LABEL ||
    capture.pin?.generation !== selection.generation ||
    capture.revision !== selection.revision ||
    selection.editionId !== editionId ||
    sourceUrl !== result.sourceUrl ||
    festivalSlug !== result.festivalSlug ||
    manifest?.version !== 3 ||
    manifest.programSha256 !== selection.programSha256 ||
    manifest.pairSha256 !== programPairSha256(selection) ||
    manifest.programResult?.outcome.status !== "candidate" ||
    manifest.programResult.outcome.diagnostic ||
    !programAcquisitionMatches(
      binding,
      manifest.documents,
      manifest.linkedHtml,
      manifest.pageSequence,
    )
  )
    throw new Error("Composed publication lacks its current sealed candidate");
  const approved = optional && manifest.linkedHtml?.find((item) => item.role === role);
  const document = optional
    ? approved?.outcome === "approved" &&
      manifest.documents.find((item) => item.url === approved.url)
    : chained
      ? manifest.documents[0]
      : manifest.documents.at(-1);
  if (!document) throw new Error("Missing verified ticket document");
  if (!verification?.completeCandidate) return { document, chained, purchaseUrl: document.url };

  // Recover the evidence from the sealed pair, never from a caller's diff or a mutable link.
  const rows = await db.importerRecipeCaptureBody.findMany({
    where: { runId: captureId },
    select: { position: true, body: true },
  });
  const payload = decodeRecipeCapturePayload(manifest, rows);
  const sealed =
    payload &&
    (await verifyRetainedProgramCaptures(
      binding,
      selection.recipe,
      capture.manifestSha256,
      manifest,
      payload.captures,
      new Date().toISOString(),
      payload.programPayload,
    ));
  if (sealed?.status !== "verified" || sealed.programResult?.status !== "parsed")
    throw new Error("Missing sealed program observation");
  const { documents } = programCaptureInput(binding, sealed.captures, sealed.chainProof);
  const proof = verifyRoleBoundStoredCandidate(
    sealed.programResult.value.candidate,
    documents,
    binding,
    { ...selection.programAuthority, evidenceAuthority: { storedVerification: verification } },
    sealed.verificationResult,
  );
  if (announcement) {
    if (
      proof.status !== "verified" ||
      proof.candidate.warnings.length ||
      proof.candidate.status !== "partial" ||
      proof.candidate.artistListMode !== "additive" ||
      proof.candidate.lineupScope !== "announcement" ||
      result.changes.some(({ field, kind, after }) => {
        if (field === "lineup") return kind !== "artist_added";
        if (!full) return true;
        if (field === "headliners") return kind !== "headliner_added";
        if (field === "ticketsUrl" || field === "ticketStatus") {
          const stock = proof.verifiedEvidence.find((e) => e.field === "ticketStatus");
          const link = proof.verifiedEvidence.find((e) => e.field === "ticketsUrl");
          return (
            !stock ||
            !link ||
            !proof.candidate.ticketsUrl ||
            stock.sourceUrl !== link.sourceUrl ||
            !same(after, proof.candidate[field])
          );
        }
        return (
          (field !== "startDate" && field !== "endDate" && field !== "status") ||
          !same(after, proof.candidate[field])
        );
      }) ||
      !isDeepStrictEqual({ ...proof.candidate, evidence: proof.verifiedEvidence }, result.candidate)
    )
      throw new Error("Roster publication does not match the verified announcement");
    return recipeEntryFetchUrl(binding);
  }
  if (
    proof.status !== "verified" ||
    !proof.candidate.ticketSupplement ||
    !proof.candidate.ticketsUrl ||
    proof.candidate.warnings.length ||
    proof.candidate.fetchedAt !== result.fetchedAt ||
    proof.candidate.ticketStatus !== result.candidate.ticketStatus ||
    !isDeepStrictEqual(proof.verifiedEvidence, result.candidate.evidence)
  )
    throw new Error("Ticket publication does not match the verified ordinary admission");
  if (
    inventory &&
    (!("editionInterval" in proof) ||
      !proof.editionInterval ||
      !isDeepStrictEqual(proof.candidate.ticketSupplement, result.candidate.ticketSupplement) ||
      proof.candidate.ticketsUrl !== result.candidate.ticketsUrl ||
      proof.candidate.startDate !== result.candidate.startDate ||
      proof.candidate.endDate !== result.candidate.endDate)
  )
    throw new Error("Missing inventory edition evidence");
  const supplement: FestivalCandidate["ticketSupplement"] = proof.candidate.ticketSupplement;
  return {
    document,
    chained,
    purchaseUrl: proof.candidate.ticketsUrl,
    complete: true,
    inventory: inventory
      ? {
          scope: supplement.scope,
          interval: "editionInterval" in proof ? proof.editionInterval : undefined,
        }
      : undefined,
  };
}

const evidenceKey = (
  item: Omit<ReturnType<typeof candidateEvidenceRows>[number], "excerpt" | "observedValue"> & {
    excerpt?: string | null;
    observedValue: unknown;
  },
) => [
  item.field,
  item.sourceUrl,
  item.adapter,
  item.contentHash,
  item.excerpt ?? null,
  item.observedAt.toISOString(),
  item.observedValue,
];

async function applyPersistedIngestionResult(
  db: Prisma.TransactionClient,
  input: IngestionPublicationInput & { reviewedSourceId?: string },
) {
  const { reviewedSourceId } = input;
  const candidate = await db.ingestionCandidate.findUnique({
    where: { attemptId: input.attemptId, attempt: { recipeCaptureId: input.captureId } },
    include: {
      diffs: true,
      evidence: true,
      attempt: {
        select: {
          festivalSlug: true,
          requestedUrl: true,
          finalUrl: true,
          httpStatus: true,
          endedAt: true,
        },
      },
    },
  });
  if (!candidate || candidate.publishable === Boolean(reviewedSourceId))
    throw new Error("Publishable ingestion candidate was not persisted");
  const observed = input.result.candidate;
  const stored = candidate.normalized as unknown as FestivalCandidate;
  if (
    [candidate.festivalSlug, candidate.attempt.festivalSlug, observed.festivalSlug].some(
      (slug) => slug !== input.result.festivalSlug,
    ) ||
    [candidate.attempt.requestedUrl, observed.sourceUrl].some(
      (url) => url !== input.result.sourceUrl,
    ) ||
    observed.observedEditionYears.length > 1
  )
    throw new Error(
      "Ingestion publication scope does not match the persisted festival, source and edition",
    );
  // The persisted candidate and its evidence are the reviewed record; publish nothing else.
  const saved = candidate.evidence.map((item) => JSON.stringify(evidenceKey(item))).sort();
  const expectedEvidence = candidateEvidenceRows(observed).map((item) =>
    JSON.stringify(evidenceKey(item)),
  );
  if (
    !isDeepStrictEqual(stored, JSON.parse(JSON.stringify(observed))) ||
    !isDeepStrictEqual(saved, expectedEvidence.sort()) ||
    candidate.evidence.some(({ observedAt }) => observedAt > candidate.attempt.endedAt)
  )
    throw new Error("Ingestion publication does not match the persisted candidate evidence");
  for (const { field, after } of input.result.changes) {
    const roster = field === "lineup" || field === "headliners";
    if (!roster && !same(after, (observed as unknown as Record<string, unknown>)[field]))
      throw new Error(`Published ${field} does not match the observed value`);
    if (!observed.evidence.some((item) => item.field === field && item.excerpt?.trim()))
      throw new Error(`Published ${field} has no official evidence`);
  }
  // Free admission needs its own statement on the fetched page of one exact edition.
  if (
    observed.ticketStatus === "free" &&
    !(
      candidate.attempt.httpStatus === 200 &&
      observed.observedEditionYears.length === 1 &&
      (candidate.sourceYear === null ||
        candidate.sourceYear === observed.observedEditionYears[0]) &&
      !observed.warnings.length &&
      observed.evidence.some(
        ({ field, sourceUrl, observedAt }) =>
          field === "ticketStatus" &&
          sourceUrl === candidate.attempt.finalUrl &&
          observedAt === observed.fetchedAt,
      )
    )
  )
    throw new Error(
      "Free admission publication requires matching persisted official edition evidence",
    );
  const sourceId = reviewedSourceId ?? `ingestion:${candidate.id}`;
  const existing = await db.catalogPublication.findUnique({
    where: { sourceId },
    include: { playlistRefresh: { select: { id: true } } },
  });
  // Replay reports the persisted queue relation, never creating a new job.
  if (existing) return { ...existing, playlistRefreshRequested: Boolean(existing.playlistRefresh) };
  if (candidate.reviewState !== "PENDING")
    throw new Error(`Candidate is not pending: ${candidate.reviewState}`);
  const observedAt = new Date(stored.fetchedAt);
  if (!Number.isFinite(observedAt.getTime()) || stored.fetchedAt !== input.result.fetchedAt) {
    throw new Error("Ingestion publication does not match the persisted observation time");
  }
  if (observedAt > candidate.attempt.endedAt || observedAt.getTime() > Date.now()) {
    throw new Error(
      "Ingestion observation time is later than the completed attempt or current time",
    );
  }
  if (!reviewedSourceId && candidate.diffs.some(({ reviewRequired }) => reviewRequired))
    throw new Error("Persisted candidate requires review");
  const normalizedDiffs = (
    values: {
      field: string;
      before: unknown;
      after: unknown;
      reviewRequired: boolean;
    }[],
  ) => values.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  const expected = normalizedDiffs(
    input.result.changes.map(({ field, before, after, reviewRequired }) => ({
      field,
      reviewRequired,
      before: before ?? null,
      after: after ?? null,
    })),
  );
  const persisted = normalizedDiffs(
    candidate.diffs.map(({ field, beforeValue, afterValue, reviewRequired }) => ({
      field,
      reviewRequired,
      before: beforeValue,
      after: afterValue,
    })),
  );
  if (!same(expected, persisted))
    throw new Error("Persisted ingestion diff does not match publication request");
  const expectedYear = stored.observedEditionYears[0] ?? candidate.sourceYear ?? undefined;
  const artistChanges = input.result.changes.filter(
    ({ field }) => field === "lineup" || field === "headliners",
  );
  if (artistChanges.length && !stored.observedEditionYears[0])
    throw new Error("Cannot publish a lineup without one verified edition year");
  const ensureArtist = artistResolver(db, observedAt);
  for (const { kind, field, after } of artistChanges) {
    const billing = field === "headliners" ? "headliners" : "lineup";
    if (
      kind !== (billing === "headliners" ? "headliner_added" : "artist_added") ||
      typeof after !== "string" ||
      !after.trim()
    )
      throw new Error("Invalid automatic lineup addition");
    if (!(await ensureArtist.observedIn(after, stored[billing])))
      throw new Error("Lineup addition is missing from the observed billing");
  }
  const hasTicketChange = input.result.changes.some(
    ({ field }) => field === "ticketStatus" || field === "ticketsUrl",
  );
  const publication = await readStoredProgramPublication(
    db,
    input,
    hasTicketChange || !!observed.ticketSupplement,
  );
  const sealedAnnouncement = typeof publication === "string";
  const storedTicket = sealedAnnouncement ? undefined : publication;
  if (
    sealedAnnouncement &&
    (candidate.sourceYear !== expectedYear ||
      candidate.attempt.httpStatus !== 200 ||
      candidate.attempt.finalUrl !== publication)
  )
    throw new Error("Roster publication does not match persisted announcement evidence");
  if (!sealedAnnouncement && (storedTicket || observed.ticketSupplement)) {
    const { document, purchaseUrl, inventory } = storedTicket ?? {};
    const valid =
      document &&
      isDeepStrictEqual(observed.ticketSupplement, {
        sourceUrl: input.result.sourceUrl,
        ticketUrl: document.url,
        editionYear: expectedYear,
        ...(inventory?.scope ? { scope: inventory.scope } : {}),
      }) &&
      same(observed.observedEditionYears, [expectedYear]) &&
      observed.ticketsUrl === purchaseUrl &&
      ["ticketStatus", "ticketsUrl"].every((field) =>
        observed.evidence.some(
          (item) =>
            item.field === field &&
            item.sourceUrl === document.url &&
            item.adapter === "recipe-program" &&
            item.contentHash === document.sha256 &&
            item.observedAt === document.observedAt,
        ),
      );
    if (!valid)
      throw new Error(
        "Ticket supplement publication requires matching persisted official ticket evidence",
      );
  }
  const applied = await applyFestivalChanges(
    db,
    {
      festivalSlug: input.result.festivalSlug,
      expectedYear,
      expectedEditionId: input.editionId,
      changes: input.result.changes,
      strictBefore: true,
    },
    ensureArtist,
  );
  if (applied.changedFields.length)
    await advanceEditionSourceClock(db, applied.edition.id, observedAt);
  const inventory = storedTicket?.inventory;
  if (
    inventory &&
    (!inventory.interval ||
      !isDeepStrictEqual(inventory.interval, applied.resultingDates) ||
      !["startDate", "endDate"].every((field) =>
        observed.evidence.some(
          (item) => item.field === field && item.sourceUrl === input.result.sourceUrl,
        ),
      ) ||
      input.result.changes.some(
        (change) =>
          ![
            "startDate",
            "endDate",
            "lineup",
            "city",
            "status",
            "ticketStatus",
            "ticketsUrl",
          ].includes(change.field) ||
          (change.field === "lineup" && change.kind !== "artist_added"),
      ))
  )
    throw new Error("Inventory does not match the persisted edition and primary facts");
  if (
    inventory &&
    observed.status === "partial" &&
    input.result.changes.some(({ kind }) => kind === "artist_added") &&
    applied.edition.completeness === "TBA"
  ) {
    await db.festivalEdition.update({
      where: { id: applied.edition.id },
      data: { completeness: "PARTIAL" },
    });
    applied.changedFields.push("completeness");
  }
  const playlistRefreshDeferral = inventory
    ? {
        policy: "explicit-refresh-only",
        reason:
          "Verified reviewed announcement catalog additions do not authorize provider activity",
      }
    : undefined;
  return commitIngestionPublication(db, {
    candidate,
    result: input.result,
    sourceCommit: input.sourceCommit,
    applied,
    playlistRefreshDeferral,
    notificationEvents: input.notificationEvents,
    reviewedSourceId,
  });
}

/** Record the transition that was applied. */
async function appliedAdminChange(
  db: Database,
  applied: Awaited<ReturnType<typeof applyFestivalChanges>>,
  field: string,
  after: unknown,
) {
  const { clearedCoordinates } = applied;
  if (field !== "lineup" && field !== "headliners")
    return {
      field,
      before: applied.replacedValues.get(field),
      after: after === "" ? null : after,
      ...(clearedCoordinates && { clearedCoordinates }),
    };
  const artists = await db.artist.findMany({
    where: { id: { in: applied.affectedArtistIds } },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  const names = (listed: boolean) =>
    artists
      .filter(({ id }) => applied.previousArtistIds?.includes(id) === listed)
      .map(({ name }) => name);
  return { field, added: names(false), removed: names(true) };
}

export async function publishAdminFestivalChange(
  db: Prisma.TransactionClient,
  input: {
    change: {
      id: string;
      resourceKey: string;
      field: string;
      beforeValue: unknown;
      afterValue: unknown;
      sourceEvidence: unknown;
      parserRunId: string | null;
      draftId?: string | null;
    };
    actorLabel: string;
  },
) {
  const sourceId = `admin:${input.change.id}`;
  const existing = await db.catalogPublication.findUnique({ where: { sourceId } });
  if (existing) return { ...existing, playlistRefreshRequested: existing.lineupChanged };
  let observedAt = new Date();
  if (input.change.parserRunId) {
    const run = await db.adminParserRun.findUnique({ where: { id: input.change.parserRunId } });
    if (
      !run?.finishedAt ||
      run.festivalSlug !== input.change.resourceKey ||
      (run.status !== AdminRunStatus.SUCCEEDED && run.status !== AdminRunStatus.PARTIAL) ||
      run.finishedAt < run.startedAt ||
      run.finishedAt > observedAt
    ) {
      throw catalogueConflict("Admin change has no completed source check for this festival");
    }
    observedAt = run.finishedAt;
  }
  const afterValue =
    input.change.field === "lineup" || input.change.field === "headliners"
      ? stringList(input.change.afterValue, input.change.field)
      : input.change.afterValue;
  const evidence = input.change.sourceEvidence as {
    kind?: string;
    editionYear?: number;
    editionId?: string;
  } | null;
  const scoped = input.change.parserRunId || input.change.draftId ? evidence : null;
  // Older parser runs recorded field evidence but not the edition that was read.
  // Never recover that binding from today's source configuration or current edition.
  if (
    input.change.parserRunId &&
    (scoped?.kind !== "scoped-refresh" ||
      typeof scoped.editionId !== "string" ||
      !scoped.editionId.trim() ||
      !Number.isInteger(scoped.editionYear))
  ) {
    throw catalogueConflict(
      "Refresh proposal is missing its edition binding. Run an edition-scoped refresh and review the new proposal.",
    );
  }
  // Drafts queued before this binding existed cannot show whether the catalogue has changed since.
  if (input.change.draftId && scoped?.kind !== "festival-draft")
    throw new CanonicalReviewConflict(
      "This draft does not record the catalogue value that it replaces. Queue the edit again.",
    );
  const applied = await applyFestivalChanges(
    db,
    {
      festivalSlug: input.change.resourceKey,
      expectedYear: scoped?.editionYear,
      expectedEditionId: scoped?.editionId,
      changes: [{ field: input.change.field, before: input.change.beforeValue, after: afterValue }],
      strictBefore: Boolean(scoped),
    },
    artistResolver(db, observedAt),
  );
  if (applied.changedFields.length)
    await advanceEditionSourceClock(db, applied.edition.id, observedAt);
  return createPublication(db, {
    source: CatalogPublicationSource.ADMIN,
    sourceId,
    festivalSlug: input.change.resourceKey,
    editionYear: applied.edition.year,
    actorLabel: input.actorLabel,
    fields: applied.changedFields,
    affectedArtistIds: applied.affectedArtistIds,
    previousArtistIds: applied.previousArtistIds,
    evidence: {
      adminChangeId: input.change.id,
      sourceEvidence: input.change.sourceEvidence,
      changes: [await appliedAdminChange(db, applied, input.change.field, afterValue)],
    },
  });
}

type ReviewedRosterPublication = {
  sourceId: string;
  editionId: string;
  festivalSlug: string;
  editionYear: number;
  evidence: unknown;
};

type ReviewedRosterGroup = {
  artistIds: string[];
  lineupSource: { url: string; observedAt: string };
};

type ReviewedRosterAdditions = ReviewedRosterPublication & ReviewedRosterGroup;
type ReviewedRosterGroups = ReviewedRosterPublication & {
  headliners?: ReviewedRosterGroup;
  lineup?: ReviewedRosterGroup;
};
const reviewedArtistCreation = Symbol("reviewedArtistCreation");

/** Only for an exact, serializable reviewed candidate with verified official name evidence. */
export async function createReviewedLineupArtists(
  db: Prisma.TransactionClient,
  names: readonly string[],
  observedAt: string,
) {
  const ensure = artistResolver(db, new Date(observedAt));
  const artists = [];
  for (const name of names) {
    const artist = await ensure(name, true);
    artists.push({ ...artist, identityState: ArtistIdentityState.UNRESOLVED });
  }
  return { artists, [reviewedArtistCreation]: db };
}

type ScopedLineupEffects = {
  created?: Awaited<ReturnType<typeof createReviewedLineupArtists>>;
};

/** Callers own the serializable candidate decision and verify exact catalogue identities. */
export function publishReviewedLineupAdditions(
  db: Prisma.TransactionClient,
  { effects, ...input }: ReviewedRosterAdditions & { effects?: ScopedLineupEffects },
) {
  return publishReviewedRoster(db, { ...input, lineup: input }, effects);
}

/** Publish one exact, already-reviewed roster delta with its per-field evidence. */
export function publishReviewedRosterAdditions(
  db: Prisma.TransactionClient,
  input: ReviewedRosterGroups,
  { advanceSourceClock = false } = {},
) {
  return publishReviewedRoster(db, input, undefined, advanceSourceClock);
}

async function scopedLineupPublicationEffects(
  db: Prisma.TransactionClient,
  input: ReviewedRosterPublication,
  { artistIds, lineupSource }: ReviewedRosterGroup,
  { created }: ScopedLineupEffects,
) {
  const observedAt = new Date(lineupSource.observedAt);
  if (!Number.isFinite(observedAt.getTime()))
    throw new Error("Invalid reviewed lineup observation time");
  const edition = await db.festivalEdition.findUniqueOrThrow({
    where: {
      id: input.editionId,
      year: input.editionYear,
      recordState: "CURRENT",
      festival: { slug: input.festivalSlug },
    },
    select: { festival: { select: { slug: true, name: true } } },
  });
  const createdNames = new Map(created?.artists.map(({ id, name }) => [id, name]));
  if (
    (created && created[reviewedArtistCreation] !== db) ||
    [...createdNames.keys()].some((id) => !artistIds.includes(id))
  )
    throw new Error("Reviewed lineup creation belongs to a different publication");
  const artists = await db.artist.findMany({
    where: { id: { in: artistIds } },
    select: { id: true, name: true, identityState: true },
  });
  if (
    artists.length !== artistIds.length ||
    artists.some(({ id, name, identityState }) =>
      createdNames.has(id)
        ? createdNames.get(id) !== name || identityState !== "UNRESOLVED"
        : identityState !== "LINKED",
    )
  )
    throw new Error("Reviewed lineup addition identity changed");
  const names = new Map(artists.map(({ id, name }) => [id, name]));
  return {
    observedAt,
    notificationEvents: notificationEventsForChanges(
      { ...edition.festival, editionYear: input.editionYear },
      artistIds.map((id) => ({
        kind: "artist_added",
        field: "lineup",
        after: names.get(id)!,
        reviewRequired: false,
      })),
      lineupSource.observedAt,
    ),
  };
}

async function publishReviewedRoster(
  db: Prisma.TransactionClient,
  input: ReviewedRosterGroups,
  effects?: ScopedLineupEffects,
  advanceSourceClock = false,
) {
  const groups = [
    { field: "headliners", billing: LineupBilling.HEADLINER, group: input.headliners },
    { field: "lineup", billing: LineupBilling.LINEUP, group: input.lineup },
  ] as const;
  const affectedArtistIds = groups.flatMap(({ group }) => group?.artistIds ?? []);
  if (!affectedArtistIds.length) return null;
  if (new Set(affectedArtistIds).size !== affectedArtistIds.length)
    throw new Error("Reviewed roster additions require distinct artist IDs");
  const scopedEffects =
    effects && input.lineup
      ? await scopedLineupPublicationEffects(db, input, input.lineup, effects)
      : null;
  const previous = await db.lineupEntry.findMany({
    where: { editionId: input.editionId },
    select: { artistId: true },
  });
  // Only the first line-up of an edition starts its playlists. An operator can request a later refresh.
  const firstLineup =
    !previous.length &&
    !(await db.festivalPlaylist.count({ where: { editionId: input.editionId } })) &&
    !(await db.catalogPublication.count({
      where: {
        festivalSlug: input.festivalSlug,
        editionYear: input.editionYear,
        lineupChanged: true,
      },
    }));
  const fields: string[] = [];
  let latestObservation = 0;
  for (const { field, billing, group } of groups) {
    if (!group?.artistIds.length) continue;
    const observedAt = new Date(group.lineupSource.observedAt);
    latestObservation = Math.max(latestObservation, observedAt.getTime());
    await appendLineupArtists(db, input.editionId, billing, group.artistIds);
    await db.editionProvenance.create({
      data: {
        editionId: input.editionId,
        field,
        url: group.lineupSource.url,
        checkedAt: observedAt,
        note:
          billing === LineupBilling.HEADLINER
            ? "Reviewed official headliner additions"
            : "Reviewed official lineup additions",
      },
    });
    fields.push(field);
  }
  if (scopedEffects || advanceSourceClock)
    await advanceEditionSourceClock(
      db,
      input.editionId,
      scopedEffects?.observedAt ?? new Date(latestObservation),
    );
  const publication = await createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: input.sourceId,
    festivalSlug: input.festivalSlug,
    editionYear: input.editionYear,
    actorLabel: "administrator",
    fields,
    affectedArtistIds,
    previousArtistIds: previous.map(({ artistId }) => artistId),
    evidence: input.evidence,
    playlistRefreshDeferral:
      scopedEffects || firstLineup
        ? undefined
        : {
            policy: "recipe-phase-1",
            reason: "Additive recipe review does not generate or refresh playlists",
          },
  });
  if (scopedEffects && publication)
    await stagePublicationNotifications(db, publication, scopedEffects.notificationEvents);
  return publication;
}

export type ReviewedAdmissionChange = FestivalChange & {
  field: "startDate" | "endDate" | "ticketsUrl" | "ticketStatus";
  after: string;
  evidence: { url: string; observedAt: string; excerpt: string };
};

type ReviewedSourceFields = {
  sourceId: string;
  editionId: string;
  festivalSlug: string;
  editionYear: number;
  changes: ReviewedAdmissionChange[];
  observedAt: string;
  reviewedAt: string;
  evidence: unknown;
};

/** Apply only the fields established by a locked, completed admission review. */
export function publishReviewedLinkedAdmission(
  db: Prisma.TransactionClient,
  input: ReviewedSourceFields,
) {
  return applyReviewedSourceFields(db, input);
}

/** Apply the reviewed interval and its normal date-change effects. */
export function publishReviewedDateInterval(
  db: Prisma.TransactionClient,
  input: Omit<ReviewedSourceFields, "changes"> & {
    changes: ReviewedDateChange[];
  },
) {
  if (
    input.changes.some(
      ({ field, kind }) =>
        (field !== "startDate" && field !== "endDate") || kind !== "date_changed",
    )
  )
    throw new Error("Invalid reviewed date interval change");
  return applyReviewedSourceFields(db, input);
}

async function applyReviewedSourceFields(
  db: Prisma.TransactionClient,
  input: ReviewedSourceFields,
) {
  const { changes, editionId, festivalSlug, editionYear } = input;
  if (!changes.length) return { status: "unchanged" as const };
  const reviewedAt = Date.parse(input.reviewedAt);
  const observedAt = Date.parse(input.observedAt);
  const fields = changes.map(({ field }) => field);
  if (
    new Set(fields).size !== fields.length ||
    fields.some(
      (field) => !["startDate", "endDate", "ticketsUrl", "ticketStatus"].includes(field),
    ) ||
    !Number.isFinite(observedAt) ||
    !Number.isFinite(reviewedAt) ||
    observedAt > reviewedAt
  )
    throw new Error("Invalid reviewed admission change");
  const sourceProof = changes.map(({ field, evidence }) => ({
    field,
    url: evidence.url,
    checkedAt: new Date(evidence.observedAt),
    note: evidence.excerpt,
  }));
  if (
    sourceProof.some(
      ({ checkedAt }) => !Number.isFinite(checkedAt.getTime()) || checkedAt.getTime() > observedAt,
    )
  )
    throw new Error("Invalid reviewed admission field observation");
  const latest = await db.editionProvenance.groupBy({
    by: ["field"],
    where: { editionId, field: { in: fields } },
    _max: { checkedAt: true },
  });
  if (
    sourceProof.some(({ field, checkedAt }) =>
      latest.some(
        (entry) =>
          entry.field === field && entry._max.checkedAt && entry._max.checkedAt > checkedAt,
      ),
    )
  )
    return { status: "blocked" as const, reason: "admissionFreshnessStale" as const };

  const applied = await applyFestivalChanges(
    db,
    {
      festivalSlug,
      expectedYear: editionYear,
      expectedEditionId: editionId,
      changes,
      strictBefore: true,
    },
    artistResolver(db, new Date(observedAt)),
  );
  if (applied.changedFields.length !== fields.length)
    throw new Error("Reviewed admission fields changed since the locked decision");
  await db.editionProvenance.createMany({
    data: sourceProof.map((proof) => ({ editionId, ...proof })),
  });
  const newestField = Math.max(...sourceProof.map(({ checkedAt }) => checkedAt.getTime()));
  await advanceEditionSourceClock(db, editionId, new Date(newestField));
  const publication = await createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: input.sourceId,
    festivalSlug,
    editionYear,
    actorLabel: "administrator",
    fields,
    evidence: input.evidence,
  });
  if (!publication) throw new Error("Reviewed admission publication missing");
  await stagePublicationNotifications(
    db,
    publication,
    reviewedAdmissionEffects(
      {
        slug: festivalSlug,
        name: applied.festivalName,
        editionYear,
        startDate: isoDate(applied.edition.startDate) ?? undefined,
        endDate: isoDate(applied.edition.endDate) ?? undefined,
      },
      changes,
      input.observedAt,
    ).notifications,
  );
  return { status: "published" as const, publicationId: publication.id };
}

export async function publishReviewedEditionOrganizer(
  db: Prisma.TransactionClient,
  input: {
    sourceId: string;
    organizer: Omit<OrganizerObservation, "sourceId" | "observedAt" | "excerpt">;
    evidence: unknown;
    actorLabel?: string;
  },
) {
  const { editionId, festivalSlug, editionYear, name, startDate, endDate, sourceUrl, contentHash } =
    input.organizer;
  const editions = await db.$queryRaw<{ id: string }[]>`
    SELECT e.id FROM "FestivalEdition" e JOIN "Festival" f ON f.id = e."festivalId"
    WHERE e.id = ${editionId} AND f.slug = ${festivalSlug} AND e.year = ${editionYear}
      AND e."recordState" = 'CURRENT' AND e."startDate" = ${startDate}::date AND e."endDate" = ${endDate}::date
    FOR UPDATE OF e
  `;
  if (editions.length !== 1) throw new Error("Reviewed organizer edition changed");
  const previous = await db.editionOrganizer.findUnique({ where: { editionId } });
  // Document hash changes are retained by the protected review audit, not republished.
  if (
    previous &&
    previous.name === name &&
    previous.sourceUrl === sourceUrl &&
    isoDate(previous.startDate) === startDate &&
    isoDate(previous.endDate) === endDate
  )
    return null;
  const publication = await createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: input.sourceId,
    festivalSlug,
    editionYear,
    actorLabel: input.actorLabel ?? "OpenClaw import-conflict agent",
    fields: ["organizer"],
    evidence: input.evidence,
  });
  const data = {
    publicationId: publication!.id,
    name,
    startDate: new Date(startDate),
    endDate: new Date(endDate),
    sourceUrl,
    contentHash,
  };
  await db.editionOrganizer.upsert({
    where: { editionId },
    create: { editionId, ...data },
    update: data,
  });
  return publication;
}

/** Store the reviewed facts of one kind. Unchanged facts create no publication. */
export async function publishAgentEditionFacts(
  db: Prisma.TransactionClient,
  input: { sourceId: string; evidence: unknown } & (
    { kind: "camping"; value: CampingObservation } | { kind: "arrival"; value: ArrivalObservation }
  ),
) {
  const { kind, value } = input;
  const changed =
    kind === "camping"
      ? await publishCampingObservation(db, value)
      : await publishArrivalObservation(db, value);
  if (!changed) return null;
  return createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: input.sourceId,
    festivalSlug: value.festivalSlug,
    editionYear: value.editionYear,
    actorLabel: "OpenClaw import-conflict agent",
    fields: [kind],
    evidence: input.evidence,
  });
}
