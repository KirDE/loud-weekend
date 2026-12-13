import { NUMMIROCK_SLUG } from "../ingestion/adapters/nummirock.ts";
import { lockLegacySourceExecution } from "../sources/repository.ts";
import { RELOAD_SLUG } from "../ingestion/adapters/reload.ts";
import { recordArtistLineupAdditions } from "./artist-notifications.ts";
import { stockProofSources } from "../ingestion/adapters/stock-proof-sources.ts";
import { publishCampingObservation, type CampingObservation } from "./camping-import.ts";
import {
  publishOverviewObservation,
  type OverviewObservation,
} from "./festival-overview-import.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { admissionSources } from "../ingestion/adapters/admission-sources.ts";
import { rosterFingerprint } from "./lineup-proof.ts";
import { editionDateProblem, isCalendarDate } from "../domain/edition-dates.ts";
import type { OrganizerObservation } from "../ingestion/edition-organizer-collector.ts";
import { publishArrivalObservation, type ArrivalObservation } from "./arrival-import.ts";
import {
  ticketSupplementUrl,
  ticketSupplementPurchaseUrl,
  ticketSupplementScope,
  ticketPublicationPolicy,
} from "../ingestion/ticket-supplements.ts";
import { assertAdminArtistReviewAllowed } from "./admin-artist-review.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { artistOrthographyKey } from "./artist-orthography.ts";
import { isDownloadAnnouncement } from "../ingestion/adapters/download.ts";
import {
  AdminRunStatus,
  ArtistIdentityState,
  CatalogPublicationSource,
  FestivalStatus,
  LineupBilling,
  Prisma,
  TicketStatus,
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
import type { AgentDecision } from "../ingestion/agent-contract.ts";
import type { ReviewedDateChange } from "../ingestion/recipes/review-date-changes.ts";
import { readActiveStoredRecipe } from "../ingestion/recipes/activation.ts";
import { MAX_EVIDENCE_EXCERPT } from "../ingestion/repository.ts";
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
import { isIdaysAnnouncement } from "../ingestion/adapters/idays.ts";
import { isGraspopAnnouncement, GRASPOP_FAQ } from "../ingestion/adapters/graspop.ts";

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

function dateOnly(value: unknown) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isFinite(date.getTime()) && isoDate(date) === value) return date;
  }
  throw new Error("Invalid catalogue date");
}

function artistSlug(name: string) {
  return encodeURIComponent(
    name
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, ""),
  );
}

export function canCreateReviewedLineupNames(
  names: readonly string[],
  artists: Parameters<typeof artistAliasIndex>[0],
) {
  const lookup = artistAliasIndex(artists, { orthography: true });
  const slugs = new Set(artists.map(({ slug }) => slug));
  const approvedNames = new Set<string>();
  return names.every((name) => {
    const slug = artistSlug(name);
    const key = artistOrthographyKey(name.normalize("NFC"));
    if (!slug || slugs.has(slug) || approvedNames.has(key) || lookup(name).length) return false;
    slugs.add(slug);
    approvedNames.add(key);
    return true;
  });
}

function stringList(value: unknown, field: string) {
  // A structured roster is a full replacement, so dropping an invalid slot
  // could silently remove existing artists. Only text accepts blank separators.
  if (Array.isArray(value) && value.some((item) => typeof item !== "string" || !item.trim()))
    throw new Error(`Invalid ${field} list`);
  const values: string[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/\r?\n|,/)
      : [];
  const cleaned = values.map((item) => item.trim()).filter(Boolean);
  if (!cleaned.length && value !== "" && (!Array.isArray(value) || value.length))
    throw new Error(`Invalid ${field} list`);
  const keys = cleaned.map((item) => item.toLocaleLowerCase());
  if (new Set(keys).size !== keys.length) throw new Error(`Ambiguous duplicate ${field} artist`);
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
      bySlug: new Map(all.map((a) => [a.slug, a])),
    };
  };
  let snapshot: ReturnType<typeof load> | undefined;
  const index = () => (snapshot ??= load());
  const ensure = async (name: string, requireNew = false) => {
    const { lookup, bySlug } = await index();
    const slug = artistSlug(name);
    const matches = lookup(name);
    if (matches.length > 1) throw new Error(`Ambiguous artist identity for ${name}`);
    const matched = matches[0];
    if (matched) {
      if (requireNew) throw new Error("Reviewed lineup artist already has a canonical owner");
      return matched;
    }
    const collision = bySlug.get(slug);
    if (collision) throw new Error(`Artist slug collision: ${slug} (${collision.name} / ${name})`);
    if (!slug) throw new Error(`Cannot derive artist slug for ${name}`);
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
  if (expected && !same(current, expected)) throw new Error("Stale reviewed lineup");
  const other = await db.lineupEntry.findMany({
    where: { editionId, billing: otherBilling },
    include: { artist: true },
  });
  const otherNames = new Set(other.map(({ artist }) => artist.name.toLocaleLowerCase()));
  if (names.some((name) => otherNames.has(name.toLocaleLowerCase())))
    throw new Error("Artist cannot have ambiguous lineup billing");
  const artists = [];
  for (const name of names) artists.push(await ensureArtist(name));
  if (
    new Set(artists.map((a) => a.id)).size !== artists.length ||
    artists.some((a) => other.some((entry) => entry.artistId === a.id))
  )
    throw new Error("Artist cannot have ambiguous lineup billing or duplicate alias identities");
  if (artists.some((artist) => cancelled.some((entry) => entry.artistId === artist.id)))
    throw new Error("Cancellation requires separate explicit review");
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
  if (!festival) throw new Error(`Unknown catalogue festival: ${input.festivalSlug}`);
  if (festival.editions.length !== 1)
    throw new Error(`Ambiguous current edition for ${input.festivalSlug}`);
  const edition = festival.editions[0];
  if (input.expectedEditionId !== undefined && edition.id !== input.expectedEditionId)
    throw new Error("Reviewed edition is no longer current");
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
    if (problem) throw new Error(problem);
  }

  const changedFields: string[] = [];
  const affectedArtistIds: string[] = [];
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
        if (typeof next !== "string" || !next) throw new Error(`Invalid ${change.field}`);
        if (input.strictBefore && !same(current, before) && !same(current, next))
          throw new Error(`Stale ${change.field} value for ${input.festivalSlug}`);
        if (!same(current, next)) {
          await db.festival.update({ where: { id: festival.id }, data: { [change.field]: next } });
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
          throw new Error(`Stale ${change.field} value for ${input.festivalSlug}`);
        if (!same(current, next)) {
          await db.festivalEdition.update({
            where: { id: edition.id },
            data: { [change.field]: dateOnly(next) },
          });
          changed = true;
        }
        break;
      }
      case "ticketsUrl": {
        current = normalizeTicketLink(edition.ticketsUrl);
        const next = normalizeTicketLink(change.after);
        if (next !== null && typeof next !== "string") throw new Error("Invalid ticketsUrl");
        if (
          input.strictBefore &&
          !same(current, normalizeTicketLink(change.before)) &&
          !same(current, next)
        )
          throw new Error(`Stale ticketsUrl value for ${input.festivalSlug}`);
        if (!same(current, next)) {
          await db.festivalEdition.update({
            where: { id: edition.id },
            data: { ticketsUrl: next },
          });
          changed = true;
        }
        break;
      }
      case "completeness": {
        current = edition.completeness.toLocaleLowerCase();
        if (
          input.festivalSlug !== "download" ||
          change.before !== "tba" ||
          change.after !== "partial"
        )
          throw new Error("Invalid completeness promotion");
        if (input.strictBefore && current !== change.before && current !== change.after)
          throw new Error("Stale completeness");
        if (current !== change.after) {
          await db.festivalEdition.update({
            where: { id: edition.id },
            data: { completeness: "PARTIAL" },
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
        if (!next) throw new Error(`Invalid festival status: ${String(change.after)}`);
        if (input.strictBefore && !same(current, change.before) && !same(current, change.after))
          throw new Error(`Stale status value for ${input.festivalSlug}`);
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
        if (!next) throw new Error(`Invalid ticket status: ${String(change.after)}`);
        if (input.strictBefore && !same(current, change.before) && !same(current, change.after))
          throw new Error(`Stale ticketStatus value for ${input.festivalSlug}`);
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
    if (changed) changedFields.push(change.field);
  }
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
  const playlistRefreshRequested =
    lineupChanged && !input.playlistRefreshDeferral && input.festivalSlug !== "full-rewind";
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
  result: IngestionResult;
  sourceCommit: string;
  notificationEvents?: PublishedNotificationEvent[];
};

function assertAutomaticIngestionResult(result: IngestionResult) {
  if (
    !result.publishable ||
    result.reviewReasons.length ||
    result.changes.some(({ reviewRequired }) => reviewRequired)
  )
    throw new Error(`Refusing ambiguous ingestion publication for ${result.festivalSlug}`);
}

export async function publishIngestionResult(
  client: PrismaClient,
  input: IngestionPublicationInput & {
    sourceLease?: { id: string; owner: string; updatedAt: Date };
    legacySource?: Parameters<typeof lockLegacySourceExecution>[1];
  },
) {
  assertAutomaticIngestionResult(input.result);
  if (input.sourceLease && !input.notificationEvents)
    throw new Error("Leased publication requires staged notification events");
  if (!input.sourceLease && input.notificationEvents)
    throw new Error("Only leased due publications can stage notification events");
  return client.$transaction(
    async (db) => {
      if (input.legacySource) {
        if (
          input.sourceLease ||
          input.legacySource.festivalSlug !== input.result.festivalSlug ||
          input.legacySource.url !== input.result.sourceUrl
        )
          throw new Error("Legacy ingestion source does not match the publication");
        await lockLegacySourceExecution(db, input.legacySource);
      }
      if (input.sourceLease) {
        // Hold the same source row lock that a reclaiming worker needs. A stale
        // worker cannot publish even if its candidate was persisted earlier.
        const held = await db.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "FestivalSource"
        WHERE id = ${input.sourceLease.id} AND "festivalSlug" = ${input.result.festivalSlug}
          AND url = ${input.result.sourceUrl} AND "leaseOwner" = ${input.sourceLease.owner}
          AND enabled = true AND "configurationBackfilledAt" IS NOT NULL
          AND "leaseRecipeRevision" IS NULL
          -- Bind ISO UTC text explicitly; pg adapter Dates are timezone-naive.
          AND "updatedAt" = (${input.sourceLease.updatedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        FOR UPDATE
      `;
        if (held.length !== 1) throw new Error("Ingestion source lease is no longer active");
      }
      return applyPersistedIngestionResult(db, input);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 },
  );
}

/** Apply a native result within the transaction that locked its sealed capture and active source lease. */
export function publishLockedProgramCandidate(
  tx: Prisma.TransactionClient,
  input: IngestionPublicationInput & {
    captureId: string;
    editionId: string;
    notificationEvents: PublishedNotificationEvent[];
  },
) {
  assertAutomaticIngestionResult(input.result);
  return applyPersistedIngestionResult(tx, input, input);
}

/** Keep the same writer for a positively reviewed, sealed known-date correction. */
export function publishReviewedProgramCandidate(
  tx: Prisma.TransactionClient,
  input: IngestionPublicationInput & {
    captureId: string;
    editionId: string;
    reviewedSourceId: string;
    notificationEvents: PublishedNotificationEvent[];
  },
) {
  if (!requiresProgramCandidateDateDecision(input.result))
    throw new Error("Unproved reviewed ingestion correction");
  return applyPersistedIngestionResult(tx, input, input);
}

async function readStoredProgramPublication(
  db: Prisma.TransactionClient,
  { captureId, editionId }: { captureId: string; editionId: string },
  { attemptId, result }: IngestionPublicationInput,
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

async function applyPersistedIngestionResult(
  db: Prisma.TransactionClient,
  input: IngestionPublicationInput,
  recipe?: { captureId: string; editionId: string; reviewedSourceId?: string },
) {
  const reviewedSourceId = recipe?.reviewedSourceId;
  const candidate = await db.ingestionCandidate.findUnique({
    where: { attemptId: input.attemptId, attempt: { recipeCaptureId: recipe?.captureId ?? null } },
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
    !stored ||
    [
      candidate.festivalSlug,
      candidate.attempt.festivalSlug,
      observed.festivalSlug,
      stored.festivalSlug,
    ].some((slug) => slug !== input.result.festivalSlug) ||
    [candidate.attempt.requestedUrl, observed.sourceUrl, stored.sourceUrl].some(
      (url) => url !== input.result.sourceUrl,
    ) ||
    !Array.isArray(stored.observedEditionYears) ||
    !same(stored.observedEditionYears, observed.observedEditionYears) ||
    stored.observedEditionYears.length > 1
  ) {
    throw new Error(
      "Ingestion publication scope does not match the persisted festival, source and edition",
    );
  }
  // Either a reviewed admission endpoint or a free-admission claim invokes
  // the same proof contract, even if the caller strips its source identity.
  const admissionRoutes = [input.result.sourceUrl, candidate.attempt.finalUrl];
  const admissionSource = admissionSources.find(({ url }) => admissionRoutes.includes(url));
  if (
    admissionSource ||
    observed.ticketStatus === "free" ||
    stored.ticketStatus === "free" ||
    input.result.changes.some(({ field, after }) => field === "ticketStatus" && after === "free")
  ) {
    const { sourceUrl, fetchedAt, festivalSlug } = input.result;
    const at = Date.parse(fetchedAt);
    const fields = admissionSource?.fields ?? (["ticketStatus"] as const);
    const year = observed.observedEditionYears[0];
    const valid =
      candidate.attempt.finalUrl === sourceUrl &&
      candidate.attempt.httpStatus === 200 &&
      Number.isFinite(at) &&
      year !== undefined &&
      (candidate.sourceYear === null || year === candidate.sourceYear) &&
      observed.ticketStatus === "free" &&
      isDeepStrictEqual(stored, observed) &&
      observed.fetchedAt === fetchedAt &&
      observed.warnings.length === 0 &&
      (!admissionSource ||
        (admissionSource.url === sourceUrl &&
          admissionSource.festivalSlug === festivalSlug &&
          isCalendarDate(observed.startDate) &&
          isCalendarDate(observed.endDate) &&
          !editionDateProblem(year, observed.startDate, observed.endDate) &&
          Object.keys(observed).every((key) =>
            [
              "schemaVersion",
              "festivalSlug",
              "sourceUrl",
              "fetchedAt",
              "observedEditionYears",
              "warnings",
              "evidence",
              ...fields,
            ].includes(key),
          ))) &&
      input.result.changes.every(({ field, after }) => {
        const proofField = fields.find((key) => key === field);
        return proofField ? same(after, observed[proofField]) : !admissionSource;
      }) &&
      fields.every((field) =>
        observed.evidence.some(
          (e) =>
            e.field === field &&
            e.sourceUrl === sourceUrl &&
            Date.parse(e.observedAt) === at &&
            e.excerpt?.trim() &&
            candidate.evidence.some(
              (saved) =>
                saved.field === field &&
                saved.sourceUrl === e.sourceUrl &&
                saved.observedAt.getTime() === at &&
                saved.excerpt === e.excerpt &&
                saved.contentHash === createHash("sha256").update(e.excerpt!).digest("hex") &&
                same(saved.observedValue, observed[field]),
            ),
        ),
      );
    if (!valid)
      throw new Error(
        "Free admission publication requires matching persisted official edition evidence",
      );
  }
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
  if (
    !Number.isFinite(observedAt.getTime()) ||
    stored.fetchedAt !== observed.fetchedAt ||
    stored.fetchedAt !== input.result.fetchedAt
  ) {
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
    if (
      !(await ensureArtist.observedIn(after, stored[billing])) ||
      !(await ensureArtist.observedIn(after, observed[billing]))
    )
      throw new Error("Lineup addition is missing from the observed billing");
  }
  // Secondary ticket observations are publishable only with the same exact
  // source, edition, value and durable evidence that passed the producer.
  // Do not extend the separate Impericon/I-Days publication paths here (#497).
  // Scope this stock-only guard to the product route, never the festival
  // slug: the primary homepage still publishes its independent date fields.
  // Durable route identities keep caller slug/source stripping fail-closed.
  const stockRoutes = [
    input.result.sourceUrl,
    candidate.attempt.requestedUrl,
    candidate.attempt.finalUrl,
    observed.sourceUrl,
    stored.sourceUrl,
  ];
  const stockSource = stockProofSources.find(({ url }) => stockRoutes.includes(url));
  if (stockSource) {
    const time = Date.parse(observed.fetchedAt);
    const allowed = new Set([
      "schemaVersion",
      "festivalSlug",
      "sourceUrl",
      "fetchedAt",
      "observedEditionYears",
      "warnings",
      "ticketStatus",
      "ticketsUrl",
      "evidence",
    ]);
    const valid =
      [input.result.festivalSlug, candidate.festivalSlug, observed.festivalSlug].every((slug) =>
        stockSource.matchesEdition(slug, observed.observedEditionYears),
      ) &&
      [
        input.result.sourceUrl,
        observed.sourceUrl,
        candidate.attempt.requestedUrl,
        candidate.attempt.finalUrl,
        observed.ticketsUrl,
      ].every((url) => url === stockSource.url) &&
      candidate.attempt.httpStatus === 200 &&
      isDeepStrictEqual(stored, observed) &&
      Object.keys(observed).every((key) => allowed.has(key)) &&
      observed.schemaVersion === 1 &&
      observed.warnings.length === 0 &&
      observed.ticketStatus === "available" &&
      Number.isFinite(time) &&
      time <= Date.now() + 60_000 &&
      time >= Date.now() - 86_400_000 &&
      input.result.fetchedAt === observed.fetchedAt &&
      Math.abs(candidate.attempt.endedAt.getTime() - time) <= 60_000 &&
      input.result.changes.every(
        (change) =>
          ["ticketStatus", "ticketsUrl"].includes(change.field) &&
          same(change.after, observed[change.field as "ticketStatus" | "ticketsUrl"]),
      ) &&
      observed.evidence.length === 2 &&
      candidate.evidence.length === 2 &&
      ["ticketStatus", "ticketsUrl"].every((field) => {
        const proof = observed.evidence.filter((e) => e.field === field);
        return (
          proof.length === 1 &&
          proof[0].sourceUrl === stockSource.url &&
          proof[0].observedAt === observed.fetchedAt &&
          typeof proof[0].excerpt === "string" &&
          proof[0].excerpt.length > 0 &&
          proof[0].excerpt.length <= 1800 &&
          candidate.evidence.some(
            (saved) =>
              saved.field === field &&
              saved.sourceUrl === stockSource.url &&
              saved.excerpt === proof[0].excerpt &&
              saved.observedAt.getTime() === time &&
              saved.contentHash === createHash("sha256").update(proof[0].excerpt!).digest("hex") &&
              same(saved.observedValue, observed[field as "ticketStatus" | "ticketsUrl"]),
          )
        );
      });
    if (!valid) throw new Error("Stock publication requires matching persisted ticket-only proof");
  }
  // Required ticket fields cannot bypass durable proof by omitting both markers.
  const ticketPolicy = ticketPublicationPolicy(input.result.festivalSlug);
  const hasTicketChange = input.result.changes.some(
    ({ field }) => field === "ticketStatus" || field === "ticketsUrl",
  );
  const ticket = hasTicketChange || observed.ticketSupplement || stored.ticketSupplement;
  const publication = recipe && (await readStoredProgramPublication(db, recipe, input, !!ticket));
  const sealedAnnouncement = typeof publication === "string";
  const storedTicket = sealedAnnouncement ? undefined : publication;
  if (
    sealedAnnouncement &&
    (candidate.sourceYear !== expectedYear ||
      candidate.attempt.httpStatus !== 200 ||
      candidate.attempt.finalUrl !== publication ||
      !isDeepStrictEqual(stored, observed) ||
      candidate.evidence.length !== observed.evidence.length ||
      !observed.evidence.every((e) =>
        candidate.evidence.some(
          (saved) =>
            saved.field === e.field &&
            saved.sourceUrl === e.sourceUrl &&
            saved.adapter === e.adapter &&
            saved.contentHash === e.contentHash &&
            saved.excerpt === e.excerpt?.slice(0, MAX_EVIDENCE_EXCERPT) &&
            saved.observedAt.toISOString() === e.observedAt &&
            saved.observedAt <= candidate.attempt.endedAt &&
            same(saved.observedValue, observed[e.field]),
        ),
      ))
  )
    throw new Error("Roster publication does not match persisted announcement evidence");
  if (
    storedTicket ||
    observed.ticketSupplement ||
    stored.ticketSupplement ||
    input.result.changes.some(({ field }) => ticketPolicy?.requiredFields.includes(field))
  ) {
    const registeredSource = {
      festivalSlug: input.result.festivalSlug,
      url: input.result.sourceUrl,
      editionYear: expectedYear ?? 0,
      strategies: ["html_fallback", "official_markup"] as ("html_fallback" | "official_markup")[],
      refreshPolicy: "daily" as const,
      enabled: true,
    };
    const requiredHtml = storedTicket?.document;
    const ticketUrl = requiredHtml?.url ?? ticketSupplementUrl(registeredSource);
    const purchaseUrl = storedTicket?.purchaseUrl ?? ticketSupplementPurchaseUrl(registeredSource);
    const scope = requiredHtml
      ? storedTicket?.inventory?.scope
      : ticketSupplementScope(registeredSource);
    const provenance = {
      sourceUrl: input.result.sourceUrl,
      ticketUrl,
      editionYear: expectedYear,
      ...(scope ? { scope } : {}),
    };
    const valid =
      ticketUrl &&
      isDeepStrictEqual(observed.ticketSupplement, provenance) &&
      isDeepStrictEqual(stored.ticketSupplement, provenance) &&
      candidate.festivalSlug === input.result.festivalSlug &&
      candidate.attempt.requestedUrl === input.result.sourceUrl &&
      observed.sourceUrl === input.result.sourceUrl &&
      stored.sourceUrl === observed.sourceUrl &&
      stored.festivalSlug === observed.festivalSlug &&
      observed.festivalSlug === candidate.festivalSlug &&
      same(observed.observedEditionYears, [expectedYear]) &&
      same(stored.observedEditionYears, [expectedYear]) &&
      observed.ticketsUrl === purchaseUrl &&
      stored.ticketsUrl === purchaseUrl &&
      (!storedTicket?.complete ||
        (Date.parse(storedTicket.document.observedAt) <= candidate.attempt.endedAt.getTime() &&
          isDeepStrictEqual(stored.evidence, observed.evidence))) &&
      same(stored.ticketStatus, observed.ticketStatus) &&
      ["ticketStatus", "ticketsUrl"].every((field) => {
        const value = observed[field as "ticketStatus" | "ticketsUrl"];
        return observed.evidence.some(
          (e) =>
            e.field === field &&
            e.sourceUrl === ticketUrl &&
            e.excerpt?.trim() &&
            (!requiredHtml ||
              (e.adapter === "recipe-program" &&
                e.contentHash === requiredHtml.sha256 &&
                e.observedAt === requiredHtml.observedAt)) &&
            candidate.evidence.some(
              (saved) =>
                saved.field === field &&
                saved.sourceUrl === ticketUrl &&
                same(saved.observedValue, value) &&
                saved.excerpt === e.excerpt &&
                (!requiredHtml ||
                  (saved.adapter === "recipe-program" &&
                    saved.contentHash === requiredHtml.sha256)) &&
                saved.observedAt.toISOString() === new Date(e.observedAt).toISOString(),
            ),
        );
      }) &&
      input.result.changes
        .filter((c) => ["ticketStatus", "ticketsUrl"].includes(c.field))
        .every((c) => same(c.after, observed[c.field as "ticketStatus" | "ticketsUrl"]));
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
      expectedEditionId: recipe?.editionId,
      changes: input.result.changes,
      strictBefore: true,
    },
    ensureArtist,
  );
  if (applied.changedFields.length)
    await advanceEditionSourceClock(db, applied.edition.id, observedAt);
  // Rockharz 2027 publications retain exact edition/source/field and persisted
  // evidence guards. Verified lineup changes use the normal provider queue.
  const sourceField =
    input.result.sourceUrl === "https://www.rockharz-festival.com/bands"
      ? "lineup"
      : input.result.sourceUrl === "https://www.rockharz-festival.com/headliner-alarm"
        ? "headliners"
        : undefined;
  const rockharzPublication =
    input.result.festivalSlug === "rockharz" &&
    applied.edition.year === 2027 &&
    input.result.changes.some(
      ({ field }) => field === "lineup" || field === "headliners" || field === "status",
    );
  const verifiedSource =
    sourceField !== undefined &&
    candidate.festivalSlug === "rockharz" &&
    input.result.candidate.observedEditionYears.length === 1 &&
    input.result.candidate.observedEditionYears[0] === 2027 &&
    candidate.attempt.requestedUrl === input.result.sourceUrl &&
    input.result.candidate.sourceUrl === input.result.sourceUrl &&
    input.result.candidate.festivalSlug === "rockharz" &&
    input.result.changes.every(
      ({ field, after }) =>
        (field === sourceField ||
          (sourceField === "headliners" &&
            field === "status" &&
            after === "partial" &&
            input.result.candidate.status === "partial")) &&
        input.result.candidate.evidence.some(
          (e) => e.field === field && e.sourceUrl === input.result.sourceUrl,
        ) &&
        candidate.evidence.some((e) => e.field === field && e.sourceUrl === input.result.sourceUrl),
    ) &&
    input.result.candidate.evidence.some(
      (e) => e.field === sourceField && e.sourceUrl === input.result.sourceUrl,
    ) &&
    candidate.evidence.some(
      (e) => e.field === sourceField && e.sourceUrl === input.result.sourceUrl,
    );
  if (rockharzPublication && !verifiedSource)
    throw new Error("Rockharz publication requires matching verified source evidence");
  // A reviewed secondary ticket page may prove inventory, but never
  // substitute for primary announcement or artist evidence.
  const verifiedSupplementTicketChange = (change: IngestionResult["changes"][number]) => {
    if (!["ticketStatus", "ticketsUrl"].includes(change.field)) return false;
    const observed = input.result.candidate,
      stored = candidate.normalized as unknown as FestivalCandidate;
    if (
      !stored ||
      observed.festivalSlug !== input.result.festivalSlug ||
      stored.festivalSlug !== observed.festivalSlug ||
      observed.sourceUrl !== input.result.sourceUrl ||
      stored.sourceUrl !== observed.sourceUrl ||
      candidate.attempt.requestedUrl !== observed.sourceUrl ||
      observed.ticketStatus !== "available" ||
      stored.ticketStatus !== "available" ||
      observed.observedEditionYears.length !== 1 ||
      observed.observedEditionYears[0] !== applied.edition.year ||
      !Array.isArray(stored.observedEditionYears) ||
      stored.observedEditionYears.length !== 1 ||
      stored.observedEditionYears[0] !== applied.edition.year
    )
      return false;
    let proofUrl: string | undefined;
    if (
      observed.festivalSlug === "idays" &&
      [
        "https://www.idays.it/",
        "https://www.idays.it/line-up",
        "https://www.idays.it/tickets",
      ].includes(observed.sourceUrl) &&
      observed.ticketsUrl === "https://www.idays.it/tickets"
    )
      proofUrl = observed.ticketsUrl;
    if (
      observed.festivalSlug === "impericon" &&
      observed.sourceUrl === "https://www.impericon.com/pages/festival"
    ) {
      try {
        const url = new URL(observed.ticketsUrl ?? "");
        const product = url.pathname.match(
          /^\/products\/(\d{1,2})-(\d{1,2})-(\d{2})-(20\d{2})-\d{1,2}-preisstufe-weekend-ticket$/,
        );
        if (
          url.origin === "https://www.impericon.com" &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          product &&
          Number(product[4]) === applied.edition.year &&
          same(stored.startDate, observed.startDate) &&
          same(stored.endDate, observed.endDate) &&
          observed.startDate ===
            product[4] + "-" + product[3] + "-" + product[1].padStart(2, "0") &&
          observed.endDate === product[4] + "-" + product[3] + "-" + product[2].padStart(2, "0")
        )
          proofUrl = url.href + ".js";
      } catch {
        /* Only a reviewed dated weekend product can supply stock. */
      }
    }
    if (!proofUrl) return false;
    const field = change.field as "ticketStatus" | "ticketsUrl",
      value = observed[field],
      at = Date.parse(
        storedTicket?.complete ? storedTicket.document.observedAt : observed.fetchedAt,
      );
    return (
      value !== undefined &&
      same(value, change.after) &&
      same(stored[field], value) &&
      same(stored.ticketsUrl, observed.ticketsUrl) &&
      Number.isFinite(at) &&
      observed.fetchedAt === input.result.fetchedAt &&
      stored.fetchedAt === observed.fetchedAt &&
      observed.evidence.some(
        (e) => e.field === field && e.sourceUrl === proofUrl && Date.parse(e.observedAt) === at,
      ) &&
      candidate.evidence.some(
        (e) =>
          e.field === field &&
          e.sourceUrl === proofUrl &&
          same(e.observedValue, value) &&
          e.observedAt.getTime() === at,
      )
    );
  };
  const impericonPublication =
    input.result.festivalSlug === "impericon" &&
    input.result.sourceUrl === "https://www.impericon.com/pages/festival";
  if (
    impericonPublication &&
    !(
      candidate.festivalSlug === "impericon" &&
      applied.edition.year === expectedYear &&
      input.result.candidate.observedEditionYears.length === 1 &&
      input.result.candidate.observedEditionYears[0] === expectedYear &&
      candidate.attempt.requestedUrl === input.result.sourceUrl &&
      input.result.candidate.sourceUrl === input.result.sourceUrl &&
      input.result.candidate.artistListMode === "additive" &&
      input.result.candidate.lineupScope === "announcement" &&
      input.result.changes.every(
        (change) =>
          verifiedSupplementTicketChange(change) ||
          sealedAnnouncement ||
          (["startDate", "endDate", "headliners", "lineup", "status"].includes(change.field) &&
            candidate.evidence.some(
              (e) => e.field === change.field && e.sourceUrl === input.result.sourceUrl,
            ) &&
            input.result.candidate.evidence.some(
              (e) => e.field === change.field && e.sourceUrl === input.result.sourceUrl,
            )),
      )
    )
  )
    throw new Error(
      "Impericon publication requires matching persisted official announcement evidence",
    );
  // Inventory-only updates must carry the same persisted field/value/time
  // proof as combined artist updates; no lineup diff is needed to hit this gate.
  if (
    input.result.festivalSlug === "idays" &&
    input.result.changes.some((change) => ["ticketStatus", "ticketsUrl"].includes(change.field)) &&
    !input.result.changes
      .filter((change) => ["ticketStatus", "ticketsUrl"].includes(change.field))
      .every(verifiedSupplementTicketChange)
  )
    throw new Error(
      "I-Days ticket publication requires matching persisted official inventory evidence",
    );
  const idaysLineup =
    input.result.festivalSlug === "idays" &&
    input.result.changes.some(({ field }) => field === "lineup" || field === "headliners");
  if (
    idaysLineup &&
    !(
      isIdaysAnnouncement(input.result.candidate, applied.edition.year) &&
      candidate.festivalSlug === "idays" &&
      candidate.attempt.requestedUrl === input.result.sourceUrl &&
      input.result.candidate.sourceUrl === input.result.sourceUrl &&
      input.result.changes.every(
        (change) =>
          verifiedSupplementTicketChange(change) ||
          (change.field !== "ticketStatus" &&
            (change.field !== "ticketsUrl" || change.after === "https://www.idays.it/tickets") &&
            (!["lineup", "headliners"].includes(change.field) ||
              ["artist_added", "headliner_added"].includes(change.kind)) &&
            candidate.evidence.some(
              (e) => e.field === change.field && e.sourceUrl === input.result.sourceUrl,
            ) &&
            input.result.candidate.evidence.some(
              (e) => e.field === change.field && e.sourceUrl === input.result.sourceUrl,
            )),
      )
    )
  )
    throw new Error("I-Days publication requires matching persisted official addition evidence");
  const graspopLineup =
    input.result.festivalSlug === "graspop" &&
    input.result.changes.some(({ field }) => ["lineup", "headliners"].includes(field));
  if (
    graspopLineup &&
    !(
      isGraspopAnnouncement(input.result.candidate, applied.edition.year) &&
      isGraspopAnnouncement(
        candidate.normalized as unknown as FestivalCandidate,
        applied.edition.year,
      ) &&
      candidate.festivalSlug === "graspop" &&
      candidate.attempt.requestedUrl === GRASPOP_FAQ &&
      input.result.sourceUrl === GRASPOP_FAQ &&
      input.result.changes.every(
        ({ field, kind }) =>
          ["startDate", "endDate", "headliners", "lineup", "status"].includes(field) &&
          (field !== "headliners" || kind === "headliner_added") &&
          (field !== "lineup" || kind === "artist_added") &&
          candidate.evidence.some(
            (e) =>
              e.field === field &&
              e.sourceUrl === GRASPOP_FAQ &&
              same(
                e.observedValue,
                (input.result.candidate as unknown as Record<string, unknown>)[field],
              ),
          ),
      )
    )
  )
    throw new Error("Graspop publication requires matching persisted official addition evidence");
  const downloadLineup =
    input.result.festivalSlug === "download" &&
    input.result.changes.some(({ field }) => ["lineup", "headliners"].includes(field));
  const verifiedDownloadAnnouncement =
    candidate.festivalSlug === "download" &&
    candidate.attempt.requestedUrl === input.result.sourceUrl &&
    input.result.sourceUrl === "https://downloadfestival.co.uk/" &&
    isDownloadAnnouncement(input.result.candidate, applied.edition.year) &&
    isDownloadAnnouncement(
      candidate.normalized as unknown as FestivalCandidate,
      applied.edition.year,
    );
  if (
    (downloadLineup || input.result.changes.some((c) => c.field === "completeness")) &&
    !verifiedDownloadAnnouncement
  )
    throw new Error("Download publication requires verified official announcement evidence");
  const inventory = storedTicket?.inventory;
  if (
    inventory &&
    (!inventory.interval ||
      !isDeepStrictEqual(inventory.interval, applied.resultingDates) ||
      !isDeepStrictEqual(stored, observed) ||
      !["startDate", "endDate"].every((field) =>
        candidate.evidence.some(
          (item) =>
            item.field === field &&
            item.sourceUrl === input.result.sourceUrl &&
            same(item.observedValue, observed[field as "startDate" | "endDate"]),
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
  const ticketPrimaryProof = inventory
    ? {
        markPartial:
          observed.status === "partial" &&
          input.result.changes.some((change) => change.kind === "artist_added"),
        deferPlaylistRefreshFor: "reviewed announcement",
      }
    : (storedTicket?.chained ? undefined : ticketPolicy)?.validatePrimary?.({
        result: input.result,
        requestedUrl: candidate.attempt.requestedUrl,
        candidateSlug: candidate.festivalSlug,
        stored,
        evidence: candidate.evidence,
        edition: {
          year: applied.edition.year,
          ...applied.resultingDates,
        },
      });
  if (
    (graspopLineup || verifiedDownloadAnnouncement || ticketPrimaryProof?.markPartial) &&
    applied.edition.completeness === "TBA"
  ) {
    await db.festivalEdition.update({
      where: { id: applied.edition.id },
      data: { completeness: "PARTIAL" },
    });
    if (!applied.changedFields.includes("completeness")) applied.changedFields.push("completeness");
  }
  const playlistRefreshDeferral =
    ticketPrimaryProof?.deferPlaylistRefreshFor ||
    idaysLineup ||
    graspopLineup ||
    (downloadLineup && verifiedDownloadAnnouncement)
      ? {
          policy: "explicit-refresh-only",
          reason:
            "Verified " +
            (ticketPrimaryProof?.deferPlaylistRefreshFor ??
              (downloadLineup ? "Download" : graspopLineup ? "Graspop" : "I-Days")) +
            " catalog additions do not authorize provider activity",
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
    };
    actorLabel: string;
  },
) {
  assertAdminArtistReviewAllowed(input.change.resourceKey, [input.change.field]);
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
      throw new Error("Admin change has no completed source check for this festival");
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
  const scoped = input.change.parserRunId ? evidence : null;
  // Older parser runs recorded field evidence but not the edition that was read.
  // Never recover that binding from today's source configuration or current edition.
  if (
    input.change.parserRunId &&
    (scoped?.kind !== "scoped-refresh" ||
      typeof scoped.editionId !== "string" ||
      !scoped.editionId.trim() ||
      !Number.isInteger(scoped.editionYear))
  ) {
    throw new Error(
      "Refresh proposal is missing its edition binding. Run an edition-scoped refresh and review the new proposal.",
    );
  }
  const applied = await applyFestivalChanges(
    db,
    {
      festivalSlug: input.change.resourceKey,
      expectedYear: scoped?.editionYear,
      expectedEditionId: scoped?.editionId,
      changes: [{ field: input.change.field, before: input.change.beforeValue, after: afterValue }],
      strictBefore: Boolean(input.change.parserRunId),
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
    evidence: { adminChangeId: input.change.id, sourceEvidence: input.change.sourceEvidence },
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

/** Inner operation only; an explicit, fenced headliner decision must precede it. */
export function publishReviewedHeadlinerAdditions(
  db: Prisma.TransactionClient,
  input: ReviewedRosterAdditions,
) {
  return publishReviewedRosterAdditions(db, { ...input, headliners: input });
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
    select: { ticketStatus: true, festival: { select: { slug: true, name: true } } },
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
      {
        ...edition.festival,
        editionYear: input.editionYear,
        ticketStatus: edition.ticketStatus.toLowerCase() as Lowercase<TicketStatus>,
      },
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
    playlistRefreshDeferral: scopedEffects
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

/** Caller owns the locked, serializable candidate decision and its receipt. */
export async function publishReviewedTicketStatus(
  db: Prisma.TransactionClient,
  input: {
    sourceId: string;
    editionId: string;
    festivalSlug: string;
    editionYear: number;
    before: TicketStatus;
    after: "AVAILABLE" | "SOLD_OUT";
    document: { url: string; observedAt: string };
    excerpt: string;
    reviewedAt: string;
    evidence: unknown;
  },
) {
  const observedAt = new Date(input.document.observedAt);
  const reviewedAt = new Date(input.reviewedAt);
  if (
    !Number.isFinite(observedAt.getTime()) ||
    !Number.isFinite(reviewedAt.getTime()) ||
    observedAt > reviewedAt
  )
    throw new Error("Invalid reviewed ticket observation time");
  if (input.before === input.after) throw new Error("Ticket publication requires a status change");
  const edition = await db.festivalEdition.updateMany({
    where: {
      id: input.editionId,
      festival: { slug: input.festivalSlug },
      year: input.editionYear,
      recordState: "CURRENT",
      ticketStatus: input.before,
    },
    data: { ticketStatus: input.after },
  });
  if (edition.count !== 1) throw new Error("Reviewed ticket edition or status changed");
  await db.editionProvenance.create({
    data: {
      editionId: input.editionId,
      field: "ticketStatus",
      url: input.document.url,
      checkedAt: observedAt,
      note: input.excerpt,
    },
  });
  await advanceEditionSourceClock(db, input.editionId, observedAt);
  return createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: input.sourceId,
    festivalSlug: input.festivalSlug,
    editionYear: input.editionYear,
    actorLabel: "administrator",
    fields: ["ticketStatus"],
    evidence: input.evidence,
  });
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
  observedStock: "available" | "soldOut" | "unknown" | undefined;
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
  input: Omit<ReviewedSourceFields, "observedStock" | "changes"> & {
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
  return applyReviewedSourceFields(db, { ...input, observedStock: undefined });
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
        ticketStatus: applied.edition.ticketStatus.toLowerCase() as Lowercase<TicketStatus>,
      },
      changes,
      input.observedAt,
      input.observedStock,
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

export async function publishAgentCampingResolution(
  db: Prisma.TransactionClient,
  input: { sourceId: string; camping: CampingObservation; evidence: unknown },
) {
  if (!(await publishCampingObservation(db, input.camping))) return null;
  return createPublication(db, {
    source: CatalogPublicationSource.INGESTION,
    sourceId: input.sourceId,
    festivalSlug: input.camping.festivalSlug,
    editionYear: input.camping.editionYear,
    actorLabel: "OpenClaw import-conflict agent",
    fields: ["camping"],
    evidence: input.evidence,
  });
}

export async function publishAgentOrganizerResolution(
  db: Prisma.TransactionClient,
  input: {
    sourceId: string;
    arrival?: ArrivalObservation;
    overview?: OverviewObservation;
    evidence: unknown;
  },
) {
  const { arrival, overview } = input;
  const observation = arrival ?? overview;
  if (!observation) return { publication: null, arrivalPublished: false, overviewPublished: false };
  const arrivalPublished = arrival ? await publishArrivalObservation(db, arrival) : false;
  const overviewPublished = overview ? await publishOverviewObservation(db, overview) : false;
  const fields = [
    ...(arrivalPublished ? ["arrival"] : []),
    ...(overviewPublished ? ["overview"] : []),
  ];
  const publication = fields.length
    ? await createPublication(db, {
        source: CatalogPublicationSource.INGESTION,
        sourceId: input.sourceId,
        festivalSlug: observation.festivalSlug,
        editionYear: observation.editionYear,
        actorLabel: "OpenClaw import-conflict agent",
        fields,
        evidence: input.evidence,
      })
    : null;
  return { publication, arrivalPublished, overviewPublished };
}

/** Authenticated agent review: caller holds the issue/source lease and has
 * compared the exact current snapshot. No weakening of the automatic parser
 * policy, and no provider activity is implied by resolving an import conflict. */
export async function publishAgentFestivalResolution(
  db: Prisma.TransactionClient,
  input: {
    editionId: string;
    festivalSlug: string;
    sourceId: string;
    reason: string;
    facts: NonNullable<AgentDecision["facts"]>;
    evidence: AgentDecision["evidence"];
    reviewedAt: Date;
  },
) {
  const replay = await db.catalogPublication.findUnique({
    where: { sourceId: input.sourceId },
  });
  if (replay) return { ...replay, playlistRefreshRequested: false };
  const edition = await db.festivalEdition.findUniqueOrThrow({
    where: { id: input.editionId },
    include: {
      festival: true,
      lineup: { include: { artist: true }, orderBy: { position: "asc" } },
    },
  });
  if (edition.festival.slug !== input.festivalSlug || edition.recordState !== "CURRENT")
    throw new Error("Reviewed edition mismatch");
  const finalLineup = input.facts.finalLineup;
  if (finalLineup && finalLineup.year !== edition.year)
    throw new Error("Reviewed lineup edition mismatch");
  const dateProblem = editionDateProblem(
    edition.year,
    input.facts.startDate ?? isoDate(edition.startDate),
    input.facts.endDate ?? isoDate(edition.endDate),
  );
  if (dateProblem) throw new Error(`Reviewed dates mismatch: ${dateProblem}`);
  // Only a genuinely new edition's first reviewed roster enters the native
  // provider queue. Existing/cancelled rosters and prior generations stay gated.
  const initialPlaylistGeneration =
    edition.lineup.length === 0 &&
    (input.facts.headliners?.length ?? 0) + (input.facts.lineup?.length ?? 0) > 0 &&
    (input.facts.status ? input.facts.status !== "tba" : edition.status !== "TBA") &&
    !["full-rewind", "area53", RELOAD_SLUG, NUMMIROCK_SLUG].includes(input.festivalSlug) &&
    (await db.festivalPlaylist.count({ where: { editionId: edition.id } })) === 0 &&
    (await db.catalogPublication.count({
      where: {
        festivalSlug: input.festivalSlug,
        editionYear: edition.year,
        lineupChanged: true,
      },
    })) === 0;
  const ensureArtist = artistResolver(db, input.reviewedAt);
  const changedFields: string[] = [];
  const affectedArtistIds: string[] = [];
  if (input.facts.headliners !== undefined && input.facts.lineup !== undefined) {
    const headliners = stringList(input.facts.headliners, "headliners"),
      lineup = stringList(input.facts.lineup, "lineup");
    if (
      new Set([...headliners, ...lineup].map((n) => n.toLocaleLowerCase())).size !==
      headliners.length + lineup.length
    )
      throw new Error("Ambiguous reviewed billing");
    const announced = edition.lineup.filter((entry) => entry.status === "ANNOUNCED");
    const oldHeadliners = announced.filter((entry) => entry.billing === "HEADLINER");
    const oldLineup = announced.filter((entry) => entry.billing === "LINEUP");
    const rosterNamesChanged =
      !same(
        oldHeadliners.map((entry) => entry.artist.name),
        headliners,
      ) ||
      !same(
        oldLineup.map((entry) => entry.artist.name),
        lineup,
      );
    if (rosterNamesChanged) {
      const artistIds: string[] = [];
      for (const name of [...headliners, ...lineup]) artistIds.push((await ensureArtist(name)).id);
      if (new Set(artistIds).size !== artistIds.length)
        throw new Error("Ambiguous reviewed billing or duplicate alias identities");

      // Compare canonical IDs per billing group so that alias spellings and
      // unchanged corroborating evidence do not change the published facts.
      const headlinerIds = artistIds.slice(0, headliners.length);
      const lineupIds = artistIds.slice(headliners.length);
      const headlinersChanged = !same(
        oldHeadliners.map(({ artistId }) => artistId),
        headlinerIds,
      );
      const lineupChanged = !same(
        oldLineup.map(({ artistId }) => artistId),
        lineupIds,
      );
      if (headlinersChanged || lineupChanged) {
        const cancelled = edition.lineup.filter((entry) => entry.status === "CANCELLED");
        if (artistIds.some((id) => cancelled.some((entry) => entry.artistId === id)))
          throw new Error("Cancellation requires separate explicit review");
        const affected = await updateAnnouncedRoster(db, edition.id, announced, cancelled, [
          ...(headlinersChanged
            ? rosterPositions("HEADLINER", headlinerIds, cancelled)
            : oldHeadliners),
          ...(lineupChanged ? rosterPositions("LINEUP", lineupIds, cancelled) : oldLineup),
        ]);
        affectedArtistIds.push(...affected);
        if (headlinersChanged) changedFields.push("headliners");
        if (lineupChanged) changedFields.push("lineup");
      }
    }
  }
  // A reviewed edition status is not evidence about catalogue completeness.
  const scalar = Object.entries(input.facts)
    .filter(([field]) => field !== "headliners" && field !== "lineup" && field !== "finalLineup")
    .map(([field, after]) => ({ field, after }));
  if (scalar.length) {
    const applied = await applyFestivalChanges(
      db,
      {
        festivalSlug: input.festivalSlug,
        expectedYear: edition.year,
        changes: scalar,
        strictBefore: false,
      },
      ensureArtist,
    );
    changedFields.push(...applied.changedFields);
  }
  if (finalLineup) {
    const entries = finalLineup.complete
      ? await db.lineupEntry.findMany({
          where: { editionId: edition.id },
          select: { artistId: true, billing: true, status: true },
        })
      : [];
    if (finalLineup.complete && !entries.some((entry) => entry.status === "ANNOUNCED"))
      throw new Error("A final lineup requires announced artists");
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: {
        finalLineupFingerprint: finalLineup.complete
          ? rosterFingerprint(edition.id, entries)
          : null,
      },
    });
    changedFields.push("finalLineup");
  }
  let latestObservation = -Infinity;
  for (const field of new Set(changedFields)) {
    const evidence = input.evidence.find((e) => e.field === field);
    if (!evidence) throw new Error("Reviewed field has no official evidence");
    const checkedAt = new Date(evidence.checkedAt);
    if (field !== "finalLineup")
      latestObservation = Math.max(latestObservation, checkedAt.getTime());
    await db.editionProvenance.create({
      data: {
        editionId: edition.id,
        field,
        url: evidence.url,
        checkedAt,
        note: evidence.excerpt,
      },
    });
  }
  // Keep the existing clock-skew allowance for review evidence without
  // displaying future freshness or counting unchanged facts as new data.
  if (Number.isFinite(latestObservation))
    await advanceEditionSourceClock(
      db,
      edition.id,
      new Date(Math.min(latestObservation, input.reviewedAt.getTime())),
    );
  return createPublication(db, {
    source: CatalogPublicationSource.ADMIN,
    sourceId: input.sourceId,
    festivalSlug: input.festivalSlug,
    editionYear: edition.year,
    actorLabel: "openclaw-import-agent",
    previousArtistIds: edition.lineup.map(({ artistId }) => artistId),
    fields: [...new Set(changedFields)],
    affectedArtistIds,
    evidence: {
      reason: input.reason,
      officialEvidence: input.evidence,
      reviewPolicy: "openclaw-import-conflicts-v1",
      providerPolicy: initialPlaylistGeneration
        ? "initial-lineup-generation"
        : "explicit-refresh-only",
    },
    playlistRefreshDeferral: initialPlaylistGeneration
      ? undefined
      : {
          policy: "explicit-refresh-only",
          reason:
            "Import conflict resolution is not a request to refresh existing provider playlists",
        },
  });
}
