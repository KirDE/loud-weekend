import { isDeepStrictEqual } from "node:util";
import { type ArtistIdentityState, Prisma, type PrismaClient } from "@prisma/client";
import { within } from "../transaction-bridge.ts";
import { artistAliasIndex } from "./artist-aliases.ts";
import { setlistKeyPrefix } from "./artist-setlists.ts";
import { deleteUnusedPicture } from "./artist-media-publication.ts";
import { linkKind } from "./artist-link-publication.ts";
import { rosterFingerprint } from "./lineup-proof.ts";
import {
  repertoireBindingKey,
  spotifyRepertoiresForArtists,
  trackPolicyKey,
} from "./spotify-repertoire.ts";

const records = {
  identities: { orderBy: { position: "asc" } },
  links: { orderBy: { position: "asc" } },
  provenance: { orderBy: { position: "asc" } },
  repertoires: true,
  picture: { select: { assetHash: true } },
  formerArtists: true,
  lineupDays: {
    include: {
      edition: {
        select: {
          startDate: true,
          endDate: true,
          year: true,
          festival: { select: { slug: true } },
        },
      },
    },
  },
  artistWatches: true,
  appearances: {
    include: {
      edition: {
        include: {
          festival: { select: { slug: true } },
          lineup: { select: { artistId: true, billing: true, status: true } },
        },
      },
    },
  },
} satisfies Prisma.ArtistInclude;
type StoredArtist = Prisma.ArtistGetPayload<{ include: typeof records }>;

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
  ) as Prisma.InputJsonObject;
}

/** Fields that belong together move together, with their provenance, and only into an empty place. */
function profileOf(from: StoredArtist, into: StoredArtist) {
  const data: Prisma.ArtistUpdateInput = {};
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

async function moveAppearances(
  tx: Prisma.TransactionClient,
  from: StoredArtist,
  into: StoredArtist,
) {
  const present = keyed(into.appearances, ({ editionId }) => editionId);
  for (const entry of from.appearances) {
    const { edition, editionId } = entry;
    const other = present.get(editionId);
    const kept = other ? better(other, entry) : entry;
    if (other) await tx.lineupEntry.delete({ where: { id: kept === other ? entry.id : other.id } });
    await tx.lineupEntry.update({ where: { id: kept.id }, data: { artistId: into.id } });
    // The final mark is bound to the artist IDs. The bill is the same, so the mark stays.
    if (edition.finalLineupFingerprint !== rosterFingerprint(editionId, edition.lineup)) continue;
    const lineup = await tx.lineupEntry.findMany({ where: { editionId } });
    await tx.festivalEdition.update({
      where: { id: editionId },
      data: { finalLineupFingerprint: rosterFingerprint(editionId, lineup) },
    });
  }
}

/** Reviewed song rules are stored under the address of the artist. A rule for one edition outlives the bill. */
async function moveSongRules(tx: Prisma.TransactionClient, from: StoredArtist, into: StoredArtist) {
  const editions = await tx.festivalEdition.findMany({
    select: { year: true, festival: { select: { slug: true } } },
  });
  const scopes = [
    undefined,
    ...editions.map(({ year, festival }) => ({ festivalSlug: festival.slug, editionYear: year })),
  ];
  const places = scopes.flatMap((scope) =>
    [repertoireBindingKey, trackPolicyKey].map((keyOf) => ({
      old: keyOf(from.slug, scope),
      key: keyOf(into.slug, scope),
      scope,
    })),
  );
  const rows = await tx.operationalState.findMany({
    where: { key: { in: places.flatMap(({ old, key }) => [old, key]) } },
  });
  const stored = keyed(rows, ({ key }) => key);
  const usable = new Set([from.id, into.id]);
  for (const { old, key, scope } of places) {
    const [rule, other] = [stored.get(old), stored.get(key)];
    if (rule && !other) {
      const { updatedAt } = rule;
      await tx.operationalState.update({ where: { key: old }, data: { key, updatedAt } });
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
  tx: Prisma.TransactionClient,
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
    const where = { artistId_provider: { artistId, provider } };
    if (kept.get(provider) !== list) await tx.artistRepertoire.delete({ where });
    else if (artistId === from.id)
      await tx.artistRepertoire.update({ where, data: { artistId: into.id } });
  }
}

async function moveFollows(tx: Prisma.TransactionClient, from: StoredArtist, into: StoredArtist) {
  const follow = (row: { userId: string; channel: string }) => `${row.userId} ${row.channel}`;
  const present = keyed(into.artistWatches, follow);
  for (const watch of from.artistWatches) {
    const other = present.get(follow(watch));
    // Someone who follows either spelling still follows the act, since the earlier of the two dates:
    // an alert that waits for its digest is only sent to those who followed before it.
    const earlier = !other?.enabled || watch.activatedAt < other.activatedAt;
    if (other && !(watch.enabled && earlier)) continue;
    if (other) await tx.artistWatch.delete({ where: { id: other.id } });
    const frequency = other?.enabled ? other.frequency : watch.frequency;
    await tx.artistWatch.update({
      where: { id: watch.id },
      data: { artistId: into.id, frequency },
    });
  }
}

type StoredDay = StoredArtist["lineupDays"][number];
/** The catalogue shows a day only while the edition still has the dates that it was read for. */
const currentDay = ({ startDate, endDate, edition }: StoredDay) =>
  isDeepStrictEqual([startDate, endDate], [edition.startDate, edition.endDate]);

async function moveDays(tx: Prisma.TransactionClient, from: StoredArtist, into: StoredArtist) {
  const present = keyed(into.lineupDays, ({ editionId }) => editionId);
  const at = (day: StoredDay) => ({
    editionId_artistId: { editionId: day.editionId, artistId: day.artistId },
  });
  for (const day of from.lineupDays) {
    const other = present.get(day.editionId);
    if (other && !currentDay(day)) continue;
    if (other && currentDay(other)) {
      if (isDeepStrictEqual([day.dates, day.status], [other.dates, other.status])) continue;
      const { festival, year } = day.edition;
      throw new Error(`Both artists have different days at ${festival.slug} ${year}`);
    }
    if (other) await tx.editionLineupDayAllocation.delete({ where: at(other) });
    await tx.editionLineupDayAllocation.update({
      where: at(day),
      data: { artistId: into.id },
    });
  }
}

/** The key of recent set lists has the artist and the MusicBrainz ID, which moves with them. */
async function moveSetlists(tx: Prisma.TransactionClient, from: StoredArtist, into: StoredArtist) {
  const prefix = `${setlistKeyPrefix}${from.id}:`;
  const rows = await tx.operationalState.findMany({ where: { key: { startsWith: prefix } } });
  for (const { key: old, updatedAt } of rows) {
    const key = `${setlistKeyPrefix}${into.id}:${old.slice(prefix.length)}`;
    if (await tx.operationalState.findUnique({ where: { key } })) continue;
    // The time of the check stays: it decides when the copy has to go.
    await tx.operationalState.update({ where: { key: old }, data: { key, updatedAt } });
  }
}

/**
 * The public page shows a verified link until its address is withdrawn. Of two links that are both shown or both
 * withdrawn, the one that an editor has confirmed counts before an automatic one.
 */
const linkRank = ({ verified, automatic, withdrawnReason }: StoredArtist["links"][number]) =>
  verified ? (withdrawnReason ? 1 : 3) + (automatic ? 0 : 1) : 0;

/** What stays with `from` goes with its record: the other one already has a value there. */
async function moveDetails(tx: Prisma.TransactionClient, from: StoredArtist, into: StoredArtist) {
  const data = { artistId: into.id };
  const providers = new Set(into.identities.map(({ provider }) => provider));
  const identities = from.identities.filter(({ provider }) => !providers.has(provider));
  for (const [index, { id }] of identities.entries())
    await tx.artistIdentity.update({
      where: { id },
      data: { ...data, position: nextPosition(into.identities) + index },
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
  await tx.artistLink.deleteMany({ where: { id: { in: [...replaced] } } });
  for (const [index, { id }] of links.entries())
    await tx.artistLink.update({
      where: { id },
      data: { ...data, position: nextPosition(into.links) + index },
    });
  const profile = profileOf(from, into);
  const moved = [
    ...profile.fields,
    ...(identities.some(({ provider }) => provider === "musicbrainz") ? ["identity"] : []),
    ...(identities.some(({ provider }) => provider === "spotify") ? ["spotifyIdentity"] : []),
  ];
  const provenance = from.provenance.filter(({ field }) => moved.includes(field));
  for (const [index, { id }] of provenance.entries())
    await tx.artistProvenance.update({
      where: { id },
      data: { ...data, position: nextPosition(into.provenance) + index },
    });
  await tx.timetablePerformance.updateMany({ where: { artistId: from.id }, data });
  await tx.notificationEvent.updateMany({ where: { artistId: from.id }, data });
  await tx.correctionReport.updateMany({ where: { artistId: from.id }, data });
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
export async function joinArtists(db: PrismaClient, input: JoinInput, apply = false) {
  if (!input.actorLabel.trim() || !input.evidence.trim())
    throw new Error("Join actor and verification evidence required");
  if (input.from === input.into) throw new Error("Two different artists required");
  const join = db.$transaction(
    async (tx) => {
      // No line-up, follow or link can be added to either record until this commits.
      await tx.$queryRaw`SELECT id FROM "Artist" WHERE slug IN (${input.from}, ${input.into})
        ORDER BY id FOR UPDATE`;
      const read = (slug: string) => tx.artist.findUnique({ where: { slug }, include: records });
      const [from, into] = [await read(input.from), await read(input.into)];
      if (!into) throw new Error(`Unknown artist slug: ${input.into}`);
      if (!from) {
        if (into.formerArtists.some(({ slug }) => slug === input.from))
          return { status: "finished" as const, slug: into.slug, name: into.name };
        throw new Error(`Unknown artist slug: ${input.from}`);
      }
      const identities = keyed(into.identities, ({ provider }) => provider);
      for (const { provider } of from.identities)
        if (identities.has(provider)) throw new Error(`Both artists have an own ${provider} ID`);
      const open = await tx.adminChange.findMany({
        where: {
          resourceKind: "ARTIST",
          resourceKey: { in: [from.slug, into.slug] },
          status: { in: ["PENDING", "CONFLICT"] },
        },
        select: { resourceKey: true, field: true },
      });
      if (open.length)
        throw new Error(
          `Open changes: ${open.map((row) => `${row.resourceKey} ${row.field}`).join(", ")}`,
        );
      const lookup = artistAliasIndex(
        await tx.artist.findMany({ select: { id: true, slug: true, name: true, aliases: true } }),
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
      const states: ArtistIdentityState[] = [from.identityState, into.identityState];
      await tx.artist.update({
        where: { id: into.id },
        data: {
          ...details.data,
          aliases,
          identityState: states.includes("LINKED") ? "LINKED" : into.identityState,
          // The jobs look at the joined record in their next run.
          enrichmentCheckedAt: null,
          enrichmentReason: null,
          linksCheckedAt: null,
          mediaCheckedAt: null,
        },
      });
      await tx.formerArtist.updateMany({
        where: { artistId: from.id },
        data: { artistId: into.id },
      });
      await tx.artist.delete({ where: { id: from.id } });
      if (from.picture) await deleteUnusedPicture(await within(tx), from.picture.assetHash);
      await tx.formerArtist.create({ data: { id: from.id, slug: from.slug, artistId: into.id } });
      const plan: JoinPlan = {
        slug: into.slug,
        name: into.name,
        aliases,
        editions: [...new Set([...editionsOf(from), ...editionsOf(into)])].sort(),
        onOneBill: editionsOf(from).filter((edition) => editionsOf(into).includes(edition)),
        movedFields: details.moved,
      };
      await tx.adminAuditEntry.create({
        data: {
          actorLabel: input.actorLabel,
          action: "artist.join",
          resourceKind: "ARTIST",
          resourceKey: into.slug,
          beforeValue: before,
          afterValue: plan,
          evidence: { verification: input.evidence },
        },
      });
      if (!apply) throw new Preview(plan);
      return { status: "joined" as const, ...plan };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000 },
  );
  return join.catch((error: unknown) => {
    if (error instanceof Preview) return { status: "preview" as const, ...error.plan };
    throw error;
  });
}
