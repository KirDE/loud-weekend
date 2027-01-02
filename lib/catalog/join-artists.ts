import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { Database, DatabaseReader, Row } from "../database.ts";
import { listValues } from "../database-values.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { setlistKeyPrefix } from "./artist-setlists.ts";
import { deleteUnusedPicture } from "./artist-media-publication.ts";
import { linkKind } from "./artist-link-publication.ts";
import { rosterFingerprint } from "./lineup-proof.ts";
import { readStates } from "./operational-state.ts";
import {
  repertoireBindingKey,
  spotifyRepertoiresForArtists,
  trackPolicyKey,
} from "./spotify-repertoire.ts";

/** A record with everything that refers to it. */
async function readArtist({ orm }: DatabaseReader, slug: string) {
  const artist = await orm.public.Artist.where({ slug })
    .include("identities", (rows) => rows.orderBy((row) => row.position.asc()))
    .include("links", (rows) => rows.orderBy((row) => row.position.asc()))
    .include("provenance", (rows) => rows.orderBy((row) => row.position.asc()))
    .include("repertoires")
    .include("picture", (picture) => picture.select("assetHash"))
    .include("formerArtists")
    .include("lineupDays", (day) =>
      day.include("edition", (edition) =>
        edition
          .select("startDate", "endDate", "year")
          .include("festival", (festival) => festival.select("slug")),
      ),
    )
    .include("artistWatches")
    .include("appearances", (entry) =>
      entry.include("edition", (edition) =>
        edition
          .include("festival", (festival) => festival.select("slug"))
          .include("lineup", (other) => other.select("artistId", "billing", "status")),
      ),
    )
    .first();
  if (!artist) return null;
  // Every entry has its edition, and every edition its festival. The types of Prisma 8 do not say so.
  const bound = <Edition extends { festival: { slug: string } | null }>(
    edition: Edition | null,
  ) => ({
    ...edition!,
    festival: edition!.festival!,
  });
  return {
    ...artist,
    aliases: listValues(artist.aliases),
    genres: listValues(artist.genres),
    lineupDays: artist.lineupDays.map((day) => ({ ...day, edition: bound(day.edition) })),
    appearances: artist.appearances.map((entry) => ({ ...entry, edition: bound(entry.edition) })),
  };
}
type StoredArtist = NonNullable<Awaited<ReturnType<typeof readArtist>>>;

const nextPosition = (rows: { position: number }[]) =>
  rows.reduce((next, { position }) => Math.max(next, position + 1), 0);
const keyed = <T>(rows: T[], key: (row: T) => string) =>
  new Map(rows.map((row) => [key(row), row]));

/** The record as the audit entry keeps it. */
function auditValue(artist: StoredArtist) {
  const appearances = artist.appearances.map(({ edition, ...entry }) => ({
    ...entry,
    edition: `${edition.festival.slug} ${edition.year}`,
  }));
  // Who follows an artist is private. The audit only needs the number.
  const value = { ...artist, appearances, artistWatches: artist.artistWatches.length };
  return JSON.parse(
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item)),
  ) as JsonValue;
}

/** Fields that belong together move together, with their provenance, and only into an empty place. */
function profileOf(from: StoredArtist, into: StoredArtist) {
  const data: Partial<Row<"Artist">> = {};
  const fields: string[] = [];
  if (into.origin === null && from.origin !== null) {
    data.origin = from.origin;
    fields.push("origin");
  }
  if (!into.genres.length && from.genres.length) {
    data.genres = from.genres;
    fields.push("genres");
  }
  if (into.biography === null && from.biography !== null) {
    data.biography = from.biography;
    fields.push("biography");
  }
  // A complaint about the pictures of one record also counts for the other.
  if (into.mediaWithheldReason === null) data.mediaWithheldReason = from.mediaWithheldReason;
  if (into.spotifyStatsArtistId === null && from.spotifyStatsArtistId !== null)
    Object.assign(data, {
      spotifyPopularity: from.spotifyPopularity,
      spotifyFollowers: from.spotifyFollowers,
      spotifyStatsCheckedAt: from.spotifyStatsCheckedAt,
      spotifyStatsArtistId: from.spotifyStatsArtistId,
      spotifyStatsSourceUrl: from.spotifyStatsSourceUrl,
    });
  return { data, fields };
}

/** Of two entries on one bill, an announced one counts before a cancelled one, then the better billing. */
function better(a: StoredArtist["appearances"][number], b: typeof a) {
  if (a.status !== b.status) return a.status === "ANNOUNCED" ? a : b;
  if (a.billing !== b.billing) return a.billing === "HEADLINER" ? a : b;
  return a.position <= b.position ? a : b;
}

async function moveAppearances(tx: DatabaseReader, from: StoredArtist, into: StoredArtist) {
  const { FestivalEdition, LineupEntry } = tx.orm.public;
  const present = keyed(into.appearances, ({ editionId }) => editionId);
  for (const entry of from.appearances) {
    const { edition, editionId } = entry;
    const other = present.get(editionId);
    const kept = other ? better(other, entry) : entry;
    if (other) await LineupEntry.where({ id: kept === other ? entry.id : other.id }).deleteAll();
    await LineupEntry.where({ id: kept.id }).updateAll({ artistId: into.id });
    // The final mark is bound to the artist IDs. The bill is the same, so the mark stays.
    if (edition.finalLineupFingerprint !== rosterFingerprint(editionId, edition.lineup)) continue;
    const lineup = await LineupEntry.where({ editionId }).all();
    await FestivalEdition.where({ id: editionId }).updateAll({
      finalLineupFingerprint: rosterFingerprint(editionId, lineup),
    });
  }
}

/** Reviewed song rules are stored under the address of the artist. A rule for one edition outlives the bill. */
async function moveSongRules(tx: DatabaseReader, from: StoredArtist, into: StoredArtist) {
  const { FestivalEdition, OperationalState } = tx.orm.public;
  const editions = await FestivalEdition.select("year")
    .include("festival", (festival) => festival.select("slug"))
    .all();
  const scopes = [
    undefined,
    ...editions.map(({ year, festival }) => ({ festivalSlug: festival!.slug, editionYear: year })),
  ];
  const places = scopes.flatMap((scope) =>
    [repertoireBindingKey, trackPolicyKey].map((keyOf) => ({
      old: keyOf(from.slug, scope),
      key: keyOf(into.slug, scope),
      scope,
    })),
  );
  const rows = await readStates(
    tx,
    places.flatMap(({ old, key }) => [old, key]),
  );
  const stored = keyed(rows, ({ key }) => key);
  const usable = new Set([from.id, into.id]);
  for (const { old, key, scope } of places) {
    const [rule, other] = [stored.get(old), stored.get(key)];
    if (rule && !other) {
      const { updatedAt } = rule;
      await OperationalState.where({ key: old }).updateAll({ key, updatedAt });
      // A reviewed profile names its artists. It refuses a binding of any other artist.
      await spotifyRepertoiresForArtists(tx, [into], scope);
      usable.delete(into.id);
    } else if (rule && !isDeepStrictEqual(other!.payload, rule.payload))
      throw new Error(`Both artists have a different reviewed song rule: ${key}`);
    else if (other && !rule) usable.delete(from.id);
  }
  const policy = stored.get(trackPolicyKey(from.slug)) ?? stored.get(trackPolicyKey(into.slug));
  const excluded = policy && (policy.payload as { excluded?: boolean } | null)?.excluded !== false;
  const reviewedAt = Math.max(0, ...rows.map(({ updatedAt }) => updatedAt.getTime()));
  /** A song list stays only if it was made under every rule that the joined record has now. */
  return ({ artistId, checkedAt }: { artistId: string; checkedAt: Date }) =>
    !excluded && usable.has(artistId) && checkedAt.getTime() >= reviewedAt;
}

/** The last usable list wins, as in every publication of a song list. */
async function moveSongLists(
  tx: DatabaseReader,
  from: StoredArtist,
  into: StoredArtist,
  usable: Awaited<ReturnType<typeof moveSongRules>>,
) {
  const kept = new Map<string, StoredArtist["repertoires"][number]>();
  for (const list of [...into.repertoires, ...from.repertoires]) {
    const other = kept.get(list.provider);
    if (usable(list) && !(other && other.checkedAt >= list.checkedAt))
      kept.set(list.provider, list);
  }
  for (const list of [...into.repertoires, ...from.repertoires]) {
    const { artistId, provider } = list;
    const stored = tx.orm.public.ArtistRepertoire.where({ artistId, provider });
    if (kept.get(provider) !== list) await stored.deleteAll();
    else if (artistId === from.id) await stored.updateAll({ artistId: into.id });
  }
}

async function moveFollows(tx: DatabaseReader, from: StoredArtist, into: StoredArtist) {
  const { ArtistWatch } = tx.orm.public;
  const follow = (row: { userId: string; channel: string }) => `${row.userId} ${row.channel}`;
  const present = keyed(into.artistWatches, follow);
  for (const watch of from.artistWatches) {
    const other = present.get(follow(watch));
    // Someone who follows either spelling still follows the act, since the earlier of the two dates:
    // an alert that waits for its digest is only sent to those who followed before it.
    const earlier = !other?.enabled || watch.activatedAt < other.activatedAt;
    if (other && !(watch.enabled && earlier)) continue;
    if (other) await ArtistWatch.where({ id: other.id }).deleteAll();
    const frequency = other?.enabled ? other.frequency : watch.frequency;
    await ArtistWatch.where({ id: watch.id }).updateAll({ artistId: into.id, frequency });
  }
}

type StoredDay = StoredArtist["lineupDays"][number];
/** The catalogue shows a day only while the edition still has the dates that it was read for. */
const currentDay = ({ startDate, endDate, edition }: StoredDay) =>
  isDeepStrictEqual([startDate, endDate], [edition.startDate, edition.endDate]);

async function moveDays(tx: DatabaseReader, from: StoredArtist, into: StoredArtist) {
  const present = keyed(into.lineupDays, ({ editionId }) => editionId);
  const stored = ({ editionId, artistId }: StoredDay) =>
    tx.orm.public.EditionLineupDayAllocation.where({ editionId, artistId });
  for (const day of from.lineupDays) {
    const other = present.get(day.editionId);
    if (other && !currentDay(day)) continue;
    if (other && currentDay(other)) {
      if (isDeepStrictEqual([day.dates, day.status], [other.dates, other.status])) continue;
      const { festival, year } = day.edition;
      throw new Error(`Both artists have different days at ${festival.slug} ${year}`);
    }
    if (other) await stored(other).deleteAll();
    await stored(day).updateAll({ artistId: into.id });
  }
}

/** The key of recent set lists has the artist and the MusicBrainz ID, which moves with them. */
async function moveSetlists(tx: DatabaseReader, from: StoredArtist, into: StoredArtist) {
  const prefix = `${setlistKeyPrefix}${from.id}:`;
  const { OperationalState } = tx.orm.public;
  const rows = await OperationalState.where((state) => state.key.like(`${prefix}%`)).all();
  for (const { key: old, updatedAt } of rows) {
    const key = `${setlistKeyPrefix}${into.id}:${old.slice(prefix.length)}`;
    if (await OperationalState.where({ key }).first()) continue;
    // The time of the check stays: it decides when the copy has to go.
    await OperationalState.where({ key: old }).updateAll({ key, updatedAt });
  }
}

/**
 * The public page shows a verified link until its address is withdrawn. Of two links that are both shown or both
 * withdrawn, the one that an editor has confirmed counts before an automatic one.
 */
const linkRank = ({ verified, automatic, withdrawnReason }: StoredArtist["links"][number]) =>
  verified ? (withdrawnReason ? 1 : 3) + (automatic ? 0 : 1) : 0;

/** What stays with `from` goes with its record: the other one already has a value there. */
async function moveDetails(tx: DatabaseReader, from: StoredArtist, into: StoredArtist) {
  const {
    ArtistIdentity,
    ArtistLink,
    ArtistProvenance,
    CorrectionReport,
    NotificationEvent,
    TimetablePerformance,
  } = tx.orm.public;
  const data = { artistId: into.id };
  const providers = new Set(into.identities.map(({ provider }) => provider));
  const identities = from.identities.filter(({ provider }) => !providers.has(provider));
  for (const [index, { id }] of identities.entries())
    await ArtistIdentity.where({ id }).updateAll({
      ...data,
      position: nextPosition(into.identities) + index,
    });
  const replaced = new Set<string>();
  const links = from.links.filter((link) => {
    const kind = linkKind(link);
    const rivals = into.links.filter(
      (other) =>
        other.url === link.url ||
        (kind && link.verified && other.verified && linkKind(other) === kind),
    );
    if (rivals.some((other) => linkRank(other) >= linkRank(link))) return false;
    for (const { id } of rivals) replaced.add(id);
    return true;
  });
  await ArtistLink.where((link) => link.id.in([...replaced])).deleteAll();
  for (const [index, { id }] of links.entries())
    await ArtistLink.where({ id }).updateAll({
      ...data,
      position: nextPosition(into.links) + index,
    });
  const profile = profileOf(from, into);
  const moved = [
    ...profile.fields,
    ...(identities.some(({ provider }) => provider === "musicbrainz") ? ["identity"] : []),
    ...(identities.some(({ provider }) => provider === "spotify") ? ["spotifyIdentity"] : []),
  ];
  const provenance = from.provenance.filter(({ field }) => moved.includes(field));
  for (const [index, { id }] of provenance.entries())
    await ArtistProvenance.where({ id }).updateAll({
      ...data,
      position: nextPosition(into.provenance) + index,
    });
  await TimetablePerformance.where({ artistId: from.id }).updateAll(data);
  await NotificationEvent.where({ artistId: from.id }).updateAll(data);
  await CorrectionReport.where({ artistId: from.id }).updateAll(data);
  return { data: profile.data, moved };
}

type JoinPlan = {
  slug: string;
  name: string;
  aliases: string[];
  editions: string[];
  /** Editions that named the act twice. */
  onOneBill: string[];
  movedFields: string[];
};
type JoinInput = { from: string; into: string; actorLabel: string; evidence: string };

/** Rolls the transaction back: a preview runs every step and refuses what the join would refuse. */
class Preview extends Error {
  readonly plan: JoinPlan;
  constructor(plan: JoinPlan) {
    super("preview");
    this.plan = plan;
  }
}

/**
 * Join two records that a reviewer has found to be one act. `from` goes, `into` stays with its name and
 * address. Nothing here proves the identity: names never do, so the evidence comes from the caller.
 */
export async function joinArtists(database: Database, input: JoinInput, apply = false) {
  if (!input.actorLabel.trim() || !input.evidence.trim())
    throw new Error("Join actor and verification evidence required");
  if (input.from === input.into) throw new Error("Two different artists required");
  const join = database.transaction(
    async (tx) => {
      // No line-up, follow or link can be added to either record until this commits.
      const { AdminAuditEntry, AdminChange, Artist, FormerArtist } = tx.orm.public;
      await Artist.where((artist) => artist.slug.in([input.from, input.into]))
        .orderBy((artist) => artist.id.asc())
        .select("id")
        .forUpdate()
        .all();
      const [from, into] = [await readArtist(tx, input.from), await readArtist(tx, input.into)];
      if (!into) throw new Error(`Unknown artist slug: ${input.into}`);
      if (!from) {
        if (into.formerArtists.some(({ slug }) => slug === input.from))
          return { status: "finished" as const, slug: into.slug, name: into.name };
        throw new Error(`Unknown artist slug: ${input.from}`);
      }
      const identities = keyed(into.identities, ({ provider }) => provider);
      for (const { provider } of from.identities)
        if (identities.has(provider)) throw new Error(`Both artists have an own ${provider} ID`);
      const open = await AdminChange.where({ resourceKind: "ARTIST" })
        .where((change) => change.resourceKey.in([from.slug, into.slug]))
        .where((change) => change.status.in(["PENDING", "CONFLICT"]))
        .select("resourceKey", "field")
        .all();
      if (open.length)
        throw new Error(
          `Open changes: ${open.map((row) => `${row.resourceKey} ${row.field}`).join(", ")}`,
        );
      const named = await Artist.select("id", "slug", "name", "aliases").all();
      const lookup = artistAliasIndex(
        named.map((artist) => ({ ...artist, aliases: listValues(artist.aliases) })),
        { orthography: true },
      );
      for (const name of [from.name, ...from.aliases])
        for (const { id, slug } of lookup(name))
          if (id !== from.id && id !== into.id)
            throw new Error(`The name "${name}" also belongs to ${slug}`);

      const aliases = [...new Set([...into.aliases, from.name, ...from.aliases])].filter(
        (name) => name !== into.name,
      );
      const editionsOf = (artist: StoredArtist) =>
        artist.appearances.map(({ edition }) => `${edition.festival.slug} ${edition.year}`).sort();
      const before = { from: auditValue(from), into: auditValue(into) };
      await moveAppearances(tx, from, into);
      await moveSongLists(tx, from, into, await moveSongRules(tx, from, into));
      await moveFollows(tx, from, into);
      await moveDays(tx, from, into);
      await moveSetlists(tx, from, into);
      const details = await moveDetails(tx, from, into);
      const states = [from.identityState, into.identityState];
      await Artist.where({ id: into.id }).updateAll({
        ...details.data,
        aliases,
        identityState: states.includes("LINKED") ? "LINKED" : into.identityState,
        // The jobs look at the joined record in their next run.
        enrichmentCheckedAt: null,
        enrichmentReason: null,
        linksCheckedAt: null,
        mediaCheckedAt: null,
      });
      await FormerArtist.where({ artistId: from.id }).updateAll({ artistId: into.id });
      await Artist.where({ id: from.id }).deleteAll();
      if (from.picture) await deleteUnusedPicture(tx, from.picture.assetHash);
      await FormerArtist.create({ id: from.id, slug: from.slug, artistId: into.id });
      const plan: JoinPlan = {
        slug: into.slug,
        name: into.name,
        aliases,
        editions: [...new Set([...editionsOf(from), ...editionsOf(into)])].sort(),
        onOneBill: editionsOf(from).filter((edition) => editionsOf(into).includes(edition)),
        movedFields: details.moved,
      };
      await AdminAuditEntry.create({
        actorLabel: input.actorLabel,
        action: "artist.join",
        resourceKind: "ARTIST",
        resourceKey: into.slug,
        beforeValue: before,
        afterValue: plan,
        evidence: { verification: input.evidence },
      });
      if (!apply) throw new Preview(plan);
      return { status: "joined" as const, ...plan };
    },
    { isolationLevel: "ReadCommitted", timeout: 30_000 },
  );
  return join.catch((error: unknown) => {
    if (error instanceof Preview) return { status: "preview" as const, ...error.plan };
    throw error;
  });
}
