import {
  AdminRequestError,
  CanonicalReviewConflict,
  catalogueConflict,
  invalidValues,
} from "../admin-request-error.ts";
import { adminFestivalAlert, readOtherHalf } from "./admin-change-alerts.ts";
import { publishArrivalObservation, type ArrivalObservation } from "./arrival-import.ts";
import { openHiddenEdition } from "./new-edition.ts";
import { publishCampingObservation, type CampingObservation } from "./camping-import.ts";
import { publishOverviewObservation, type OverviewObservation } from "./overview-import.ts";
import { publishSaleStartObservation, type SaleStartObservation } from "./sale-start-import.ts";
import {
  publishTicketCategories,
  type TicketCategoriesObservation,
} from "./ticket-categories-import.ts";
import { publishVenueObservation, type VenueObservation } from "./venue-import.ts";
import { isDeepStrictEqual } from "node:util";
import { and } from "@prisma/orm-postgres/orm-client";
import { countryList } from "../country-names.ts";
import type { DatabaseReader, EnumValue, Row } from "../database.ts";
import { listValues } from "../database-values.ts";
import { editionDateProblem, isCalendarDate } from "../domain/edition-dates.ts";
import type { Coordinates } from "../festival-discovery.ts";
import { isFestivalLink, removedActs } from "../festival-input.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { nearArtistIndex, nearNameReason } from "./artist-near-names.ts";
import { artistSlug } from "./artist-slug.ts";
import { createArtist, freeArtistSlug } from "./new-artist.ts";
import {
  createPublication,
  type PublicationEffects,
  type SourceNote,
} from "./publication-effects.ts";
import {
  notificationEventsForChanges,
  type PublishedNotificationEvent,
} from "../ingestion/notification-events.ts";
import {
  requiresProgramCandidateDateDecision,
  type FestivalCandidate,
  type IngestionResult,
} from "../ingestion/types.ts";
import { checkAddressChange } from "../ingestion/edition-lifecycle-proposal-store.ts";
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

type LineupBilling = EnumValue<"LineupBilling">;
type CatalogChange = { field: string; before?: unknown; after?: unknown };

const festivalStatuses = {
  confirmed: "CONFIRMED",
  partial: "PARTIAL",
  tba: "TBA",
} as const satisfies Record<string, EnumValue<"FestivalStatus">>;
const ticketStatuses = {
  available: "AVAILABLE",
  low: "LOW",
  not_on_sale: "NOT_ON_SALE",
  sold_out: "SOLD_OUT",
  day_tickets_only: "DAY_TICKETS_ONLY",
  sales_ended: "SALES_ENDED",
  free: "FREE",
  unavailable: "UNAVAILABLE",
  unknown: "UNKNOWN",
} as const satisfies Record<string, EnumValue<"TicketStatus">>;
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const trimFact = (value: unknown) => (typeof value === "string" ? value.trim() : value);
const optionalLink = (value: unknown) => (typeof value === "string" ? value.trim() || null : value);

export const storedCoordinates = ({
  latitude,
  longitude,
}: Pick<Row<"Festival">, "latitude" | "longitude">) =>
  latitude === null || longitude === null ? null : { latitude, longitude };

/**
 * The name and the code always describe the same country. The stored coordinates belong to the old
 * city or country, and an unknown place is better than a wrong one.
 */
function movedPlace(festival: Row<"Festival">, field: string, next: string) {
  const cleared = { latitude: null, longitude: null };
  if (field === "city") return next === trimFact(festival.city) ? null : cleared;
  if (field !== "country") return null;
  const countryCode = countryList("en").find(({ name }) => name === next)?.code;
  if (!countryCode) throw invalidValues("Invalid country");
  return countryCode === festival.countryCode ? null : { countryCode, ...cleared };
}

/** A draft can also change the city and the country, and each change has its own approval. */
function coordinatesForPlace(value: unknown, { city, country }: Row<"Festival">) {
  const place = value as (Pick<Row<"Festival">, "city" | "country"> & Coordinates) | null;
  if (!place) return null;
  if (trimFact(place.city) !== trimFact(city) || place.country !== trimFact(country))
    throw catalogueConflict("Approve the city and country of these coordinates first");
  return { latitude: place.latitude, longitude: place.longitude };
}

// Saving a draft and approving it share the next checks.

export function requiredText(value: unknown, field: string) {
  const text = trimFact(value);
  if (typeof text !== "string" || !text) throw invalidValues(`Invalid ${field}`);
  return text;
}

function statusOf<T extends object>(statuses: T, value: unknown, label: string) {
  const name = String(value).toLocaleLowerCase();
  if (!Object.hasOwn(statuses, name)) throw invalidValues(`Invalid ${label}: ${name}`);
  return statuses[name as keyof T];
}
export const festivalStatus = (value: unknown) =>
  statusOf(festivalStatuses, value, "festival status");
export const ticketStatus = (value: unknown) => statusOf(ticketStatuses, value, "ticket status");

/** What is wrong with new dates. An empty one removes the stored date, and a missing one keeps it. */
export function newDatesProblem(
  edition: { year: number; startDate: string | null; endDate: string | null },
  dates: Record<string, unknown>,
) {
  const date = (field: "startDate" | "endDate") => {
    if (!Object.hasOwn(dates, field)) return edition[field];
    return dates[field] === "" ? null : dates[field];
  };
  return editionDateProblem(edition.year, date("startDate"), date("endDate"));
}

function dateOnly(value: unknown) {
  if (value == null || value === "") return null;
  if (isCalendarDate(value)) return value;
  throw new Error("Invalid catalogue date");
}

/** List names that cannot become new artists, each with the artists or earlier names that it nearly matches. */
export function reviewedLineupNameConflicts(
  names: readonly string[],
  artists: Parameters<typeof artistAliasIndex>[0],
) {
  type Named = Omit<(typeof artists)[number], "id"> & { id: string | null };
  const near = nearArtistIndex<Named>(artists);
  return names.flatMap((name) => {
    const slug = artistSlug(name);
    const owners = near(name);
    if (!slug || owners.length) return [{ name, artists: owners }];
    near.add({ id: null, slug, name, aliases: [] });
    return [];
  });
}

export function stringList(value: unknown, field: string) {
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

function artistResolver(tx: DatabaseReader, observedAt: Date) {
  // One lazy global read per publication; newly created identities enter the
  // same index immediately, including near matches within this roster.
  const load = async () => {
    const stored = await tx.orm.public.Artist.select("id", "slug", "name", "aliases").all();
    const all = stored.map((artist) => ({ ...artist, aliases: listValues(artist.aliases) }));
    return {
      all,
      lookup: artistAliasIndex(all, { orthography: true }),
      near: nearArtistIndex(all),
    };
  };
  let snapshot: ReturnType<typeof load> | undefined;
  const index = () => (snapshot ??= load());
  const ensure = async (name: string, requireNew = false) => {
    const { all, lookup, near } = await index();
    const slug = artistSlug(name);
    const matches = lookup(name);
    if (matches.length > 1) throw catalogueConflict(`Ambiguous artist identity for ${name}`);
    const matched = matches[0];
    if (matched) {
      if (requireNew) throw new Error("Reviewed lineup artist already has a canonical owner");
      return matched;
    }
    const rivals = near(name);
    if (rivals.length) throw catalogueConflict(nearNameReason(name, rivals));
    if (!slug) throw invalidValues(`Cannot derive artist slug for ${name}`);
    const created = await createArtist(tx, {
      slug: await freeArtistSlug(tx, slug, all),
      name,
      observedAt,
    });
    all.push(created);
    lookup.add(created);
    near.add(created);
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
  tx: DatabaseReader,
  editionId: string,
  announced: (RosterEntry & { id: string })[],
  cancelled: RosterEntry[],
  next: RosterEntry[],
) {
  const { LineupEntry } = tx.orm.public;
  const byArtist = new Map(announced.map((entry) => [entry.artistId, entry]));
  const nextIds = new Set(next.map((entry) => entry.artistId));
  const removed = announced.filter((entry) => !nextIds.has(entry.artistId));
  if (removed.length)
    await LineupEntry.where((entry) => entry.id.in(removed.map(({ id }) => id))).deleteAll();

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
    await LineupEntry.where({ id }).updateAll({ position: temporary-- });
  }
  for (const { id, billing, position } of moves) {
    await LineupEntry.where({ id }).updateAll({ billing, position });
  }

  if (additions.length)
    await LineupEntry.createAll(additions.map((entry) => ({ ...entry, editionId })));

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
  tx: DatabaseReader,
  editionId: string,
  billing: LineupBilling,
  names: string[],
  ensureArtist: EnsureArtist,
  expected?: string[],
) {
  const otherBilling = billing === "HEADLINER" ? "LINEUP" : "HEADLINER";
  const entries = tx.orm.public.LineupEntry.where({ editionId }).include("artist", (artist) =>
    artist.select("name"),
  );
  const existing = await entries
    .where({ billing })
    .orderBy((entry) => entry.position.asc())
    .all();
  const announced = existing.filter(({ status }) => status === "ANNOUNCED");
  const cancelled = existing.filter(({ status }) => status === "CANCELLED");
  const current = announced.map(({ artist }) => artist!.name);
  if (same(current, names)) return null;
  if (expected && !same(current, expected))
    throw new CanonicalReviewConflict("Stale reviewed lineup");
  const other = await entries.where({ billing: otherBilling }).all();
  const otherNames = new Set(other.map(({ artist }) => artist!.name.toLocaleLowerCase()));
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
    tx,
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
  tx: DatabaseReader,
  editionId: string,
  billing: LineupBilling,
  name: string,
  ensureArtist: EnsureArtist,
) {
  const artist = await ensureArtist(name);
  const existing = await tx.orm.public.LineupEntry.where({
    editionId,
    artistId: artist.id,
  }).first();
  if (existing) {
    if (existing.status === "CANCELLED")
      throw new Error("Cancellation requires separate explicit review");
    if (existing.billing !== billing) throw new Error(`Ambiguous billing change for ${name}`);
    return null;
  }
  await appendLineupArtists(tx, editionId, billing, [artist.id]);
  return artist.id;
}

async function appendLineupArtists(
  tx: DatabaseReader,
  editionId: string,
  billing: LineupBilling,
  artistIds: string[],
) {
  if (!artistIds.length) return;
  const { LineupEntry } = tx.orm.public;
  const { last } = await LineupEntry.where({ editionId, billing }).aggregate((entries) => ({
    last: entries.max("position"),
  }));
  const firstPosition = (last ?? -1) + 1;
  await LineupEntry.createAll(
    artistIds.map((artistId, offset) => ({
      editionId,
      artistId,
      billing,
      position: firstPosition + offset,
    })),
  );
}

async function applyFestivalChanges(
  tx: DatabaseReader,
  input: {
    festivalSlug: string;
    expectedYear?: number;
    expectedEditionId?: string;
    changes: CatalogChange[];
    strictBefore: boolean;
    /** The other date or list of the same draft, while it waits for its own approval. */
    waitingHalf?: Record<string, unknown>;
  },
  ensureArtist: EnsureArtist,
) {
  const { Festival, FestivalEdition, LineupEntry } = tx.orm.public;
  const festival = await Festival.where({ slug: input.festivalSlug })
    .include("editions", (editions) => editions.where({ recordState: "CURRENT" }))
    .first();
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

  const storedFestival = Festival.where({ id: festival.id });
  const storedEdition = FestivalEdition.where({ id: edition.id });
  const previousArtistIds = input.changes.some(({ field }) =>
    ["lineup", "headliners"].includes(field),
  )
    ? (await LineupEntry.where({ editionId: edition.id }).select("artistId").all()).map(
        ({ artistId }) => artistId,
      )
    : undefined;
  const dateChanges = input.changes.filter(
    ({ field }) => field === "startDate" || field === "endDate",
  );
  const proposed = new Map(
    dateChanges.map(({ field, after }) => [field, after === "" ? null : after]),
  );
  if (dateChanges.length) {
    if (proposed.size !== dateChanges.length) throw new Error("Duplicate festival date changes");
    const dates = Object.fromEntries(proposed);
    const problem = newDatesProblem(edition, dates);
    const { waitingHalf } = input;
    // The other date must fit the catalogue as it is now, and this one must fit after it.
    if (
      problem &&
      waitingHalf &&
      !newDatesProblem(edition, waitingHalf) &&
      !newDatesProblem(edition, { ...dates, ...waitingHalf })
    )
      throw new AdminRequestError(
        "other_date_first",
        `Approve the ${"startDate" in waitingHalf ? "start" : "end"} date of this draft first`,
      );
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
        if (change.field === "officialUrl")
          await checkAddressChange(tx, edition.id, festival.officialUrl, change.after);
        current = trimFact(festival[change.field]);
        const before = trimFact(change.before);
        const next = requiredText(change.after, change.field);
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
          await storedFestival.updateAll({ [change.field]: next, ...moved });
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
          await storedFestival.updateAll(next ?? { latitude: null, longitude: null });
          changed = true;
        }
        break;
      }
      case "startDate":
      case "endDate": {
        current = edition[change.field];
        const next = proposed.get(change.field);
        const before = change.before === "" ? null : change.before;
        if (input.strictBefore && !same(current, before) && !same(current, next))
          throw new CanonicalReviewConflict(
            `Stale ${change.field} value for ${input.festivalSlug}`,
          );
        changed = !same(current, next);
        break;
      }
      case "ticketsUrl":
      case "setlistUrl": {
        const { field } = change;
        current = optionalLink(field === "ticketsUrl" ? edition.ticketsUrl : festival.setlistUrl);
        const next = optionalLink(change.after);
        if ((next !== null && typeof next !== "string") || !isFestivalLink(field, next))
          throw invalidValues(`Invalid ${field}`);
        if (
          input.strictBefore &&
          !same(current, optionalLink(change.before)) &&
          !same(current, next)
        )
          throw new CanonicalReviewConflict(`Stale ${field} value for ${input.festivalSlug}`);
        if (!same(current, next)) {
          if (field === "ticketsUrl") await storedEdition.updateAll({ ticketsUrl: next });
          else await storedFestival.updateAll({ setlistUrl: next });
          changed = true;
        }
        break;
      }
      case "status": {
        current = edition.status.toLocaleLowerCase();
        const next = festivalStatus(change.after);
        if (input.strictBefore && !same(current, change.before) && !same(current, change.after))
          throw new CanonicalReviewConflict(`Stale status value for ${input.festivalSlug}`);
        if (edition.status !== next) {
          await storedEdition.updateAll({ status: next });
          changed = true;
        }
        break;
      }
      case "ticketStatus": {
        current = edition.ticketStatus.toLocaleLowerCase();
        const next = ticketStatus(change.after);
        if (input.strictBefore && !same(current, change.before) && !same(current, change.after))
          throw new CanonicalReviewConflict(`Stale ticketStatus value for ${input.festivalSlug}`);
        if (edition.ticketStatus !== next) {
          await storedEdition.updateAll({ ticketStatus: next });
          changed = true;
        }
        break;
      }
      case "lineup":
      case "headliners": {
        const billing = change.field === "headliners" ? "HEADLINER" : "LINEUP";
        // Admin replacements arrive as arrays; an ingestion diff adds one
        // artist verbatim, including commas in an official billing name.
        if (Array.isArray(change.after)) {
          const affected = await replaceLineup(
            tx,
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
            tx,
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
    await storedEdition.updateAll(
      Object.fromEntries(newDates.map(([field, date]) => [field, dateOnly(date)])),
    );
  return {
    edition,
    festivalName: festival.name,
    resultingDates: {
      startDate: proposed.has("startDate")
        ? dateOnly(proposed.get("startDate"))
        : edition.startDate,
      endDate: proposed.has("endDate") ? dateOnly(proposed.get("endDate")) : edition.endDate,
    },
    changedFields: [...new Set(changedFields)],
    replacedValues,
    clearedCoordinates,
    affectedArtistIds,
    previousArtistIds,
  };
}

/** Commit a reconciled ingestion publication and its effects in the caller's locked transaction. */
async function commitIngestionPublication(
  tx: DatabaseReader,
  input: {
    candidate: { id: string; evidence: readonly { id: string }[] };
    result: Pick<IngestionResult, "festivalSlug" | "sourceUrl">;
    sourceCommit: string;
    applied: Awaited<ReturnType<typeof applyFestivalChanges>>;
    effects: PublicationEffects;
    reviewedSourceId?: string;
  },
) {
  const { candidate, result, sourceCommit, applied, effects, reviewedSourceId } = input;
  const publication = await createPublication(tx, {
    source: "INGESTION",
    sourceId: reviewedSourceId ?? `ingestion:${candidate.id}`,
    festivalSlug: result.festivalSlug,
    editionId: applied.edition.id,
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
    },
    effects,
  });
  if (!reviewedSourceId)
    await tx.orm.public.IngestionCandidate.where({ id: candidate.id }).updateAll({
      reviewState: publication ? "PUBLISHED" : "SUPERSEDED",
      reviewActor: "automatic-ingestion",
      reviewedAt: new Date(),
      publishedAt: publication ? new Date() : null,
      catalogueVersion: publication?.id ?? null,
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
  tx: DatabaseReader,
  input: IngestionPublicationInput,
) {
  assertAutomaticIngestionResult(input.result);
  return applyPersistedIngestionResult(tx, input);
}

/** Keep the same writer for a positively reviewed, sealed known-date correction. */
export function publishReviewedProgramCandidate(
  tx: DatabaseReader,
  input: IngestionPublicationInput & { reviewedSourceId: string; sourceNote: SourceNote[] },
) {
  if (!requiresProgramCandidateDateDecision(input.result))
    throw new Error("Unproved reviewed ingestion correction");
  return applyPersistedIngestionResult(tx, input);
}

async function readStoredProgramPublication(
  tx: DatabaseReader,
  { attemptId, captureId, editionId, result }: IngestionPublicationInput,
  ticket: boolean,
) {
  const capture = await tx.orm.public.ImporterRecipeCaptureRun.where({ id: captureId })
    .where((run) => and(run.stagedAttempt.some({ id: attemptId }), run.draft.some({ editionId })))
    .select("revision", "sourceId", "recordedBy", "manifest", "manifestSha256")
    .include("pin", (pin) => pin.select("generation"))
    .include("draft", (draft) => draft.select("binding"))
    .first();
  const savedBinding = recipeBinding.safeParse(capture?.draft?.binding);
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
  const selection = await readActiveStoredRecipe(tx, capture.sourceId, "preview");
  const { artistListMode, lineupScope } = result.candidate;
  // A program that returns the whole bill publishes like any other page sequence.
  const announced = artistListMode === "additive" && lineupScope === "announcement";
  const full = announced && !!selection && hasVerifiedFestivalProgram(selection);
  const announcement = full || (!ticket && !!selection && hasVerifiedPageRoster(selection));
  if (!announcement && (!ticket || (sequence && !inventory))) return;
  if (
    !selection ||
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
    !manifest ||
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
  const rows = await tx.orm.public.ImporterRecipeCaptureBody.where({ runId: captureId })
    .select("position", "body")
    .all();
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
  tx: DatabaseReader,
  input: IngestionPublicationInput & { reviewedSourceId?: string; sourceNote?: SourceNote[] },
) {
  const { reviewedSourceId } = input;
  const { CatalogPublication, IngestionCandidate } = tx.orm.public;
  const candidate = await IngestionCandidate.where({ attemptId: input.attemptId })
    .where((row) => row.attempt.some({ recipeCaptureId: input.captureId }))
    .include("diffs")
    .include("evidence")
    .include("attempt", (attempt) =>
      attempt.select("festivalSlug", "requestedUrl", "finalUrl", "httpStatus", "endedAt"),
    )
    .first();
  const attempt = candidate?.attempt;
  if (!attempt || candidate.publishable === Boolean(reviewedSourceId))
    throw new Error("Publishable ingestion candidate was not persisted");
  const observed = input.result.candidate;
  const stored = candidate.normalized as unknown as FestivalCandidate;
  if (
    [candidate.festivalSlug, attempt.festivalSlug, observed.festivalSlug].some(
      (slug) => slug !== input.result.festivalSlug,
    ) ||
    [attempt.requestedUrl, observed.sourceUrl].some((url) => url !== input.result.sourceUrl) ||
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
    candidate.evidence.some(({ observedAt }) => observedAt > attempt.endedAt)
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
      attempt.httpStatus === 200 &&
      observed.observedEditionYears.length === 1 &&
      (candidate.sourceYear === null ||
        candidate.sourceYear === observed.observedEditionYears[0]) &&
      !observed.warnings.length &&
      observed.evidence.some(
        ({ field, sourceUrl, observedAt }) =>
          field === "ticketStatus" &&
          sourceUrl === attempt.finalUrl &&
          observedAt === observed.fetchedAt,
      )
    )
  )
    throw new Error(
      "Free admission publication requires matching persisted official edition evidence",
    );
  const sourceId = reviewedSourceId ?? `ingestion:${candidate.id}`;
  const existing = await CatalogPublication.where({ sourceId })
    .include("playlistRefresh", (refresh) => refresh.select("id"))
    .first();
  // Replay reports the persisted queue relation, never creating a new job.
  if (existing) return { ...existing, playlistRefreshRequested: Boolean(existing.playlistRefresh) };
  if (candidate.reviewState !== "PENDING")
    throw new Error(`Candidate is not pending: ${candidate.reviewState}`);
  const observedAt = new Date(stored.fetchedAt);
  if (!Number.isFinite(observedAt.getTime()) || stored.fetchedAt !== input.result.fetchedAt) {
    throw new Error("Ingestion publication does not match the persisted observation time");
  }
  if (observedAt > attempt.endedAt || observedAt.getTime() > Date.now()) {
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
  const ensureArtist = artistResolver(tx, observedAt);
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
    tx,
    input,
    hasTicketChange || !!observed.ticketSupplement,
  );
  const sealedAnnouncement = typeof publication === "string";
  const storedTicket = sealedAnnouncement ? undefined : publication;
  if (
    sealedAnnouncement &&
    (candidate.sourceYear !== expectedYear ||
      attempt.httpStatus !== 200 ||
      attempt.finalUrl !== publication)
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
  await openHiddenEdition(tx, input.editionId);
  const applied = await applyFestivalChanges(
    tx,
    {
      festivalSlug: input.result.festivalSlug,
      expectedYear,
      expectedEditionId: input.editionId,
      changes: input.result.changes,
      strictBefore: true,
    },
    ensureArtist,
  );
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
  const startsRecord = inventory && observed.status === "partial";
  if (
    applied.affectedArtistIds.length &&
    (await markPartialRecord(
      tx,
      applied.edition.id,
      startsRecord ? ["TBA", "COMPLETE"] : ["COMPLETE"],
    ))
  )
    applied.changedFields.push("completeness");
  return commitIngestionPublication(tx, {
    candidate,
    result: input.result,
    sourceCommit: input.sourceCommit,
    applied,
    effects: {
      sourceNote: input.sourceNote ?? {
        none: "The edition page reads the source from the published candidate",
      },
      sourceClock: observedAt,
      festivalAlert: input.notificationEvents,
      playlist: inventory
        ? {
            none: "Verified reviewed announcement catalog additions do not authorize provider activity",
          }
        : "refresh",
    },
    reviewedSourceId,
  });
}

/** Record the transition that was applied. */
async function appliedAdminChange(
  tx: DatabaseReader,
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
  const artists = await tx.orm.public.Artist.where((row) => row.id.in(applied.affectedArtistIds))
    .select("id", "name")
    .orderBy((row) => row.name.asc())
    .all();
  const names = (listed: boolean) =>
    artists
      .filter(({ id }) => applied.previousArtistIds?.includes(id) === listed)
      .map(({ name }) => name);
  return { field, added: names(false), removed: names(true) };
}

export async function publishAdminFestivalChange(
  tx: DatabaseReader,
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
    /** The editor's mark that this change repairs the catalogue and is no news. */
    correction?: boolean;
  },
) {
  const sourceId = `admin:${input.change.id}`;
  const { AdminParserRun, CatalogPublication } = tx.orm.public;
  const existing = await CatalogPublication.where({ sourceId }).first();
  if (existing) return { ...existing, playlistRefreshRequested: existing.lineupChanged };
  let observedAt = new Date();
  if (input.change.parserRunId) {
    const run = await AdminParserRun.where({ id: input.change.parserRunId }).first();
    if (
      !run?.finishedAt ||
      run.festivalSlug !== input.change.resourceKey ||
      (run.status !== "SUCCEEDED" && run.status !== "PARTIAL") ||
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
    removal?: object;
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
  if (
    input.change.draftId &&
    !scoped?.removal &&
    Array.isArray(afterValue) &&
    removedActs(stringList(input.change.beforeValue, input.change.field), afterValue).length
  )
    throw new CanonicalReviewConflict(
      "This draft removes acts without an official page. Queue the edit again.",
    );
  const other = await readOtherHalf(tx, input.change);
  const applied = await applyFestivalChanges(
    tx,
    {
      festivalSlug: input.change.resourceKey,
      expectedYear: scoped?.editionYear,
      expectedEditionId: scoped?.editionId,
      changes: [{ field: input.change.field, before: input.change.beforeValue, after: afterValue }],
      strictBefore: Boolean(scoped),
      waitingHalf: other?.pending ? { [other.field]: other.afterValue } : undefined,
    },
    artistResolver(tx, observedAt),
  );
  const receipt = {
    festivalSlug: input.change.resourceKey,
    editionYear: applied.edition.year,
    evidence: {
      adminChangeId: input.change.id,
      sourceEvidence: input.change.sourceEvidence,
      ...(input.correction && { correction: true }),
      changes: [await appliedAdminChange(tx, applied, input.change.field, afterValue)],
    },
  };
  return createPublication(tx, {
    source: "ADMIN",
    sourceId,
    festivalSlug: input.change.resourceKey,
    editionId: applied.edition.id,
    editionYear: applied.edition.year,
    actorLabel: input.actorLabel,
    fields: applied.changedFields,
    affectedArtistIds: applied.affectedArtistIds,
    // A correction is no news, and an artist from the other list of the draft is not new.
    previousArtistIds: input.correction
      ? undefined
      : applied.previousArtistIds?.concat(
          listValues(other?.publication?.affectedArtistIds ?? null),
        ),
    evidence: receipt.evidence,
    effects: {
      sourceNote: { none: "The edition page reads the source from this receipt" },
      sourceClock: observedAt,
      festivalAlert: await adminFestivalAlert(tx, receipt, other),
      playlist: "refresh",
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
  /** Without a page for readers there is no `url`, and no source note is stored. */
  lineupSource: { url?: string; observedAt: string };
};

type ReviewedRosterAdditions = ReviewedRosterPublication & ReviewedRosterGroup;
type ReviewedRosterGroups = ReviewedRosterPublication & {
  headliners?: ReviewedRosterGroup;
  lineup?: ReviewedRosterGroup;
};
const reviewedArtistCreation = Symbol("reviewedArtistCreation");

/** Only for an exact, serializable reviewed candidate with verified official name evidence. */
export async function createReviewedLineupArtists(
  tx: DatabaseReader,
  names: readonly string[],
  observedAt: string,
) {
  const ensure = artistResolver(tx, new Date(observedAt));
  const artists = [];
  for (const name of names) {
    const artist = await ensure(name, true);
    artists.push({ ...artist, identityState: "UNRESOLVED" as const });
  }
  return { artists, [reviewedArtistCreation]: tx };
}

type ScopedLineupEffects = {
  created?: Awaited<ReturnType<typeof createReviewedLineupArtists>>;
};

/** Callers own the serializable candidate decision and verify exact catalogue identities. */
export function publishReviewedLineupAdditions(
  tx: DatabaseReader,
  { effects, ...input }: ReviewedRosterAdditions & { effects?: ScopedLineupEffects },
) {
  return publishReviewedRoster(tx, { ...input, lineup: input }, effects);
}

/** Publish one exact, already-reviewed roster delta with its per-field evidence. */
export function publishReviewedRosterAdditions(
  tx: DatabaseReader,
  input: ReviewedRosterGroups,
  { advanceSourceClock = false } = {},
) {
  return publishReviewedRoster(tx, input, undefined, advanceSourceClock);
}

async function scopedLineupPublicationEffects(
  tx: DatabaseReader,
  input: ReviewedRosterPublication,
  { artistIds, lineupSource }: ReviewedRosterGroup,
  { created }: ScopedLineupEffects,
) {
  const { Artist, FestivalEdition } = tx.orm.public;
  const observedAt = new Date(lineupSource.observedAt);
  if (!Number.isFinite(observedAt.getTime()))
    throw new Error("Invalid reviewed lineup observation time");
  await FestivalEdition.where({
    id: input.editionId,
    year: input.editionYear,
    recordState: "CURRENT",
  })
    .where((edition) => edition.festival.some({ slug: input.festivalSlug }))
    .select("id")
    .firstOrThrow();
  const createdNames = new Map(created?.artists.map(({ id, name }) => [id, name]));
  if (
    (created && created[reviewedArtistCreation] !== tx) ||
    [...createdNames.keys()].some((id) => !artistIds.includes(id))
  )
    throw new Error("Reviewed lineup creation belongs to a different publication");
  const artists = await Artist.where((artist) => artist.id.in(artistIds))
    .select("id", "name", "identityState")
    .all();
  if (
    artists.length !== artistIds.length ||
    artists.some(({ id, name, identityState }) =>
      createdNames.has(id)
        ? createdNames.get(id) !== name || identityState !== "UNRESOLVED"
        : identityState !== "LINKED",
    )
  )
    throw new Error("Reviewed lineup addition identity changed");
  return { observedAt };
}

/** The alert that an import of the same acts has. Its keys let each act alert only once. */
async function reviewedRosterAlert(
  tx: DatabaseReader,
  { editionId, editionYear, festivalSlug }: ReviewedRosterPublication,
  groups: readonly { field: "headliners" | "lineup"; group?: ReviewedRosterGroup }[],
): Promise<PublicationEffects["festivalAlert"]> {
  const { Artist, FestivalEdition } = tx.orm.public;
  const { recordState, festival } = await FestivalEdition.where({
    id: editionId,
    year: editionYear,
  })
    .where((edition) => edition.festival.some({ slug: festivalSlug }))
    .select("recordState")
    .include("festival", (row) => row.select("slug", "name"))
    .firstOrThrow();
  if (recordState !== "CURRENT")
    return { none: "Only a current edition alerts the followers of its festival" };
  const added = groups.flatMap(({ group }) => group?.artistIds ?? []);
  const artists = await Artist.where((artist) => artist.id.in(added))
    .select("id", "name")
    .all();
  const names = new Map(artists.map(({ id, name }) => [id, name]));
  return groups.flatMap(({ field, group }) =>
    group
      ? notificationEventsForChanges(
          { ...festival!, editionYear },
          group.artistIds.map((id) => ({
            kind: field === "headliners" ? "headliner_added" : "artist_added",
            field,
            after: names.get(id)!,
            reviewRequired: false,
          })),
          group.lineupSource.observedAt,
        )
      : [],
  );
}

/** An official page that names further acts disproves a complete record. */
async function markPartialRecord(
  tx: DatabaseReader,
  id: string,
  from: EnumValue<"EditionCompleteness">[],
) {
  const changed = await tx.orm.public.FestivalEdition.where({ id })
    .where((edition) => edition.completeness.in(from))
    .updateAndCount({ completeness: "PARTIAL" });
  return changed > 0;
}

async function publishReviewedRoster(
  tx: DatabaseReader,
  input: ReviewedRosterGroups,
  effects?: ScopedLineupEffects,
  advanceSourceClock = false,
) {
  const groups = [
    { field: "headliners", billing: "HEADLINER", group: input.headliners },
    { field: "lineup", billing: "LINEUP", group: input.lineup },
  ] as const;
  const affectedArtistIds = groups.flatMap(({ group }) => group?.artistIds ?? []);
  if (!affectedArtistIds.length) return null;
  if (new Set(affectedArtistIds).size !== affectedArtistIds.length)
    throw new Error("Reviewed roster additions require distinct artist IDs");
  const scopedEffects =
    effects && input.lineup
      ? await scopedLineupPublicationEffects(tx, input, input.lineup, effects)
      : null;
  const { CatalogPublication, FestivalPlaylist, LineupEntry } = tx.orm.public;
  const { editionId, festivalSlug, editionYear } = input;
  const previous = await LineupEntry.where({ editionId }).select("artistId").all();
  // Only the first line-up of an edition starts its playlists. An operator can request a later refresh.
  const firstLineup =
    !previous.length &&
    !(await FestivalPlaylist.where({ editionId }).select("id").first()) &&
    !(await CatalogPublication.where({ festivalSlug, editionYear, lineupChanged: true })
      .select("id")
      .first());
  const fields: string[] = [];
  const observations: number[] = [];
  const sourceNote: SourceNote[] = [];
  for (const { field, billing, group } of groups) {
    if (!group?.artistIds.length) continue;
    await appendLineupArtists(tx, editionId, billing, group.artistIds);
    const { url, observedAt } = group.lineupSource;
    const checkedAt = new Date(observedAt);
    fields.push(field);
    observations.push(checkedAt.getTime());
    if (!url) continue;
    sourceNote.push({
      field,
      url,
      checkedAt,
      note:
        billing === "HEADLINER"
          ? "Reviewed official headliner additions"
          : "Reviewed official lineup additions",
    });
  }
  if (await markPartialRecord(tx, editionId, ["COMPLETE"])) fields.push("completeness");
  const festivalAlert = await reviewedRosterAlert(tx, input, groups);
  return createPublication(tx, {
    source: "INGESTION",
    sourceId: input.sourceId,
    festivalSlug,
    editionId,
    editionYear,
    actorLabel: "administrator",
    fields,
    affectedArtistIds,
    previousArtistIds: previous.map(({ artistId }) => artistId),
    evidence: input.evidence,
    effects: scopedEffects
      ? {
          sourceNote,
          sourceClock: scopedEffects.observedAt,
          festivalAlert,
          playlist: "refresh",
        }
      : {
          sourceNote,
          sourceClock: advanceSourceClock
            ? new Date(Math.max(...observations))
            : { none: "This review records only the additions and their source notes" },
          festivalAlert,
          playlist: firstLineup
            ? "refresh"
            : { none: "Additive recipe review does not generate or refresh playlists" },
        },
  });
}

/** Apply a reviewed interval and its normal date-change effects. The caller holds the locked, completed review. */
export async function publishReviewedDateInterval(
  tx: DatabaseReader,
  input: {
    sourceId: string;
    editionId: string;
    festivalSlug: string;
    editionYear: number;
    changes: ReviewedDateChange[];
    observedAt: string;
    reviewedAt: string;
    evidence: unknown;
  },
) {
  const { changes, editionId, festivalSlug, editionYear } = input;
  if (!changes.length) return { status: "unchanged" as const };
  const reviewedAt = Date.parse(input.reviewedAt);
  const observedAt = Date.parse(input.observedAt);
  const fields = changes.map(({ field }) => field);
  if (
    new Set(fields).size !== fields.length ||
    changes.some(
      ({ field, kind }) =>
        (field !== "startDate" && field !== "endDate") || kind !== "date_changed",
    ) ||
    !Number.isFinite(observedAt) ||
    !Number.isFinite(reviewedAt) ||
    observedAt > reviewedAt
  )
    throw new Error("Invalid reviewed date interval change");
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
    throw new Error("Invalid reviewed date observation");
  const latest = await tx.orm.public.EditionProvenance.where({ editionId })
    .where((note) => note.field.in(fields))
    .groupBy("field")
    .aggregate((notes) => ({ checkedAt: notes.max("checkedAt") }));
  if (
    sourceProof.some(({ field, checkedAt }) =>
      latest.some(
        (entry) => entry.field === field && entry.checkedAt && entry.checkedAt > checkedAt,
      ),
    )
  )
    return { status: "blocked" as const, reason: "dateFreshnessStale" as const };

  const applied = await applyFestivalChanges(
    tx,
    {
      festivalSlug,
      expectedYear: editionYear,
      expectedEditionId: editionId,
      changes,
      strictBefore: true,
    },
    artistResolver(tx, new Date(observedAt)),
  );
  if (applied.changedFields.length !== fields.length)
    throw new Error("Reviewed dates changed since the locked decision");
  const newestField = Math.max(...sourceProof.map(({ checkedAt }) => checkedAt.getTime()));
  const notifications = notificationEventsForChanges(
    {
      slug: festivalSlug,
      name: applied.festivalName,
      editionYear,
      startDate: applied.edition.startDate ?? undefined,
      endDate: applied.edition.endDate ?? undefined,
    },
    changes.map(({ evidence: _evidence, ...change }) => change),
    input.observedAt,
  );
  const publication = await createPublication(tx, {
    source: "INGESTION",
    sourceId: input.sourceId,
    festivalSlug,
    editionId,
    editionYear,
    actorLabel: "administrator",
    fields,
    evidence: input.evidence,
    effects: {
      sourceNote: sourceProof,
      sourceClock: new Date(newestField),
      festivalAlert: notifications,
      playlist: { none: "The roster does not change" },
    },
  });
  if (!publication) throw new Error("Reviewed date publication missing");
  return { status: "published" as const, publicationId: publication.id };
}

/** Store the reviewed facts of one kind. Unchanged facts create no publication and need no reviewer. */
export async function publishAgentEditionFacts(
  tx: DatabaseReader,
  input: { sourceId: string; evidence: unknown; observedAt: string; actorId?: string } & (
    | { kind: "camping"; value: CampingObservation }
    | { kind: "arrival"; value: ArrivalObservation }
    | { kind: "venue"; value: VenueObservation }
    | { kind: "overview"; value: OverviewObservation }
    | { kind: "saleStart"; value: SaleStartObservation }
    | { kind: "ticketCategories"; value: TicketCategoriesObservation }
  ),
) {
  const { kind, value } = input;
  const changed =
    kind === "camping"
      ? await publishCampingObservation(tx, value)
      : kind === "arrival"
        ? await publishArrivalObservation(tx, value)
        : kind === "venue"
          ? await publishVenueObservation(tx, value)
          : kind === "overview"
            ? await publishOverviewObservation(tx, value)
            : kind === "saleStart"
              ? await publishSaleStartObservation(tx, value)
              : await publishTicketCategories(tx, value, input);
  if (!changed) return null;
  return createPublication(tx, {
    source: "INGESTION",
    sourceId: input.sourceId,
    festivalSlug: value.festivalSlug,
    editionId: value.editionId,
    editionYear: value.editionYear,
    actorLabel: "OpenClaw import-conflict agent",
    fields: [kind],
    evidence: input.evidence,
    effects: {
      sourceNote: { none: "Each fact names its source" },
      sourceClock: { none: "Each fact has its own check date" },
      festivalAlert: { none: "Reviewed facts of an edition have no alert" },
      playlist: { none: "The roster does not change" },
    },
  });
}
