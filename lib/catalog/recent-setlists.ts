import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { SelectionArtist } from "../selection-playlist.ts";

const dayMs = 86_400_000;
const uuid = z.string().uuid();
const show = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{8}$/),
  date: z.iso.date(),
  url: z
    .string()
    .max(1000)
    .regex(/^https:\/\/www\.setlist\.fm\/setlist\/[a-zA-Z0-9/_-]+\.html$/),
  songs: z.array(z.string().trim().min(1).max(200)).max(100),
});
export const recentEvidenceSchema = z.strictObject({
  artistId: z.string().min(1).max(100),
  mbid: uuid,
  checkedAt: z.iso.datetime(),
  shows: z
    .array(show)
    .max(8)
    .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length),
});
export type RecentSetlistEvidence = z.infer<typeof recentEvidenceSchema>;
const prefix = "recent-setlists:v1:";
const quotaKey = "recent-setlists-api-v1";
const paceMs = 1050;
const cacheKey = (artist: SelectionArtist) =>
  prefix + artist.catalogueId + ":" + artist.setlistMbid;
const fresh = (checkedAt: string, now: Date) => {
  const age = now.getTime() - Date.parse(checkedAt);
  return age >= 0 && age < dayMs;
};

/** The provider endpoint uses the reviewed MusicBrainz ID; any extra setlist pin must agree. */
export function verifiedSetlistMbid(artist: {
  identityState: string;
  identities: { provider: string; externalId: string }[];
}) {
  if (artist.identityState !== "LINKED") return null;
  const mb = artist.identities.filter((i) => i.provider === "musicbrainz");
  const sl = artist.identities.filter((i) => i.provider === "setlistFm");
  return mb.length === 1 &&
    sl.length <= 1 &&
    uuid.safeParse(mb[0].externalId).success &&
    (sl.length === 0 || mb[0].externalId === sl[0].externalId)
    ? mb[0].externalId
    : null;
}

export function recentSongShows(artist: SelectionArtist, now = new Date()): string[][] {
  const parsed = recentEvidenceSchema.safeParse(artist.recentEvidence);
  if (!parsed.success || !artist.catalogueId || !artist.setlistMbid) return [];
  const evidence = parsed.data;
  if (
    evidence.artistId !== artist.catalogueId ||
    evidence.mbid !== artist.setlistMbid ||
    !fresh(evidence.checkedAt, now)
  )
    return [];
  const today = Date.parse(now.toISOString().slice(0, 10));
  return evidence.shows
    .filter((s) => {
      const date = Date.parse(s.date);
      return (
        Number.isFinite(date) &&
        new Date(date).toISOString().slice(0, 10) === s.date &&
        date <= today &&
        date >= today - 365 * dayMs &&
        s.url.endsWith("-" + s.id + ".html")
      );
    })
    .map((s) => s.songs);
}

export class RecentSetlistRateLimit extends Error {}
export class NoRecentSetlistTracks extends Error {}

type CacheDb = Pick<PrismaClient, "operationalState">;
// This provider budget is independent from Spotify's request/artist limits.
// Atomic reservation coordinates web processes; a busy slot is not loop-polled.
export async function reserveRecentSetlistRead(db: CacheDb, now: Date) {
  await db.operationalState.createMany({
    data: [{ key: quotaKey, payload: {} }],
    skipDuplicates: true,
  });
  const result = await db.operationalState.updateMany({
    where: { key: quotaKey, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
    data: {
      leaseOwner: "recent-setlists-window",
      leaseExpiresAt: new Date(now.getTime() + paceMs),
    },
  });
  if (result.count === 1) return true;
  const current = await db.operationalState.findUnique({ where: { key: quotaKey } });
  if (
    current?.leaseOwner === "recent-setlists-backoff" &&
    current.leaseExpiresAt &&
    current.leaseExpiresAt > now
  )
    throw new RecentSetlistRateLimit("Setlist provider request limit");
  return false;
}

async function boundedJson(response: Response) {
  if (
    !response.body ||
    !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")
  )
    throw new Error("Invalid setlist response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1_000_000) throw new Error("Setlist response exceeds bound");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    await reader.cancel();
  }
}

function providerEvidence(raw: unknown, artist: SelectionArtist, now: Date): RecentSetlistEvidence {
  const song = z.object({
    name: z.string().trim().max(200),
    tape: z.boolean().optional(),
    cover: z.unknown().optional(),
  });
  const subset = z.object({ song: z.array(song).max(100).optional() });
  const data = z
    .object({
      setlist: z
        .array(
          z.object({
            id: z.string(),
            url: z.string(),
            eventDate: z.string().default(""),
            artist: z.object({ mbid: uuid }),
            sets: z.object({ set: z.array(subset).max(20).optional() }).optional(),
          }),
        )
        .max(100),
    })
    .parse(raw);
  if (data.setlist.some((row) => row.artist.mbid !== artist.setlistMbid))
    throw new Error("Mismatched setlist identity");
  const shows: RecentSetlistEvidence["shows"] = [];
  for (const row of data.setlist) {
    const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(row.eventDate);
    if (!match) continue;
    const date = `${match[3]}-${match[2]}-${match[1]}`;
    const stamp = Date.parse(date),
      today = Date.parse(now.toISOString().slice(0, 10));
    if (
      !Number.isFinite(stamp) ||
      new Date(stamp).toISOString().slice(0, 10) !== date ||
      stamp > today ||
      stamp < today - 365 * dayMs
    )
      continue;
    const songs = [
      ...new Set(
        (row.sets?.set ?? [])
          .flatMap((s) => s.song ?? [])
          .filter((s) => s.name && !s.tape && !s.cover)
          .map((s) => s.name),
      ),
    ];
    shows.push({ id: row.id, url: row.url, date, songs });
    if (shows.length === 8) break;
  }
  return recentEvidenceSchema.parse({
    artistId: artist.catalogueId,
    mbid: artist.setlistMbid,
    checkedAt: now.toISOString(),
    shows,
  });
}

/** Authenticated request only: bounded reads/cache, never catalogue or provider writes. */
export async function withRecentSetlists(
  db: CacheDb,
  artists: SelectionArtist[],
  options: {
    request?: typeof fetch;
    apiKey?: string;
    now?: () => Date;
    wait?: () => Promise<void>;
  } = {},
) {
  if (artists.length > 250) throw new Error("Recent artist bound exceeded");
  const now = options.now ?? (() => new Date());
  const eligible = artists.filter(
    (a) =>
      a.catalogueId &&
      uuid.safeParse(a.setlistMbid).success &&
      !a.trackPolicy?.excluded &&
      (a.spotifyId || a.repertoire),
  );
  const keys = [...new Set(eligible.map(cacheKey))];
  const rows = keys.length
    ? await db.operationalState.findMany({ where: { key: { in: keys } } })
    : [];
  const cached = new Map(rows.map((r) => [r.key, r.payload]));
  const result = new Map<string, RecentSetlistEvidence>();
  const apiKey = options.apiKey ?? process.env.SETLIST_API_KEY;
  const request = options.request ?? fetch;
  const started = now().getTime();
  let reads = 0;
  let blocked = false;
  for (const artist of eligible) {
    const key = cacheKey(artist);
    if (result.has(key)) continue;
    const saved = recentEvidenceSchema.safeParse(cached.get(key));
    if (
      saved.success &&
      saved.data.artistId === artist.catalogueId &&
      saved.data.mbid === artist.setlistMbid &&
      fresh(saved.data.checkedAt, now())
    ) {
      result.set(key, saved.data);
      continue;
    }
    if (!apiKey || blocked || reads >= 8 || now().getTime() - started >= 15_000) continue;
    if (reads)
      await (options.wait ?? (() => new Promise((resolve) => setTimeout(resolve, paceMs))))();
    if (now().getTime() - started >= 15_000) continue;
    if (!(await reserveRecentSetlistRead(db, now()))) {
      blocked = true;
      continue;
    }
    reads++;
    const url = `https://api.setlist.fm/rest/1.0/artist/${artist.setlistMbid}/setlists?p=1`;
    let response: Response;
    try {
      response = await request(url, {
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
        headers: { Accept: "application/json", "x-api-key": apiKey },
      });
    } catch {
      throw new Error("Setlist provider unavailable");
    }
    if (response.status === 429) {
      const header = response.headers.get("retry-after");
      const seconds = Number(header);
      const parsed = header && !Number.isFinite(seconds) ? Date.parse(header) : NaN;
      const requestedRetry = Number.isFinite(parsed)
        ? parsed
        : now().getTime() + (Number.isFinite(seconds) ? seconds * 1000 : 0);
      const safeRetry =
        Number.isFinite(requestedRetry) && requestedRetry <= 8_640_000_000_000_000
          ? requestedRetry
          : now().getTime() + dayMs;
      const retryAt = new Date(Math.max(now().getTime() + 60_000, safeRetry));
      await response.body?.cancel();
      await db.operationalState.updateMany({
        where: {
          key: quotaKey,
          OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: retryAt } }],
        },
        data: { leaseOwner: "recent-setlists-backoff", leaseExpiresAt: retryAt },
      });
      throw new RecentSetlistRateLimit("Setlist provider request limit");
    }
    if (
      (!response.ok && response.status !== 404) ||
      response.redirected ||
      (response.url && response.url !== url)
    ) {
      await response.body?.cancel();
      throw new Error("Setlist provider unavailable");
    }
    let evidence: RecentSetlistEvidence;
    try {
      let raw: unknown;
      if (response.status === 404) {
        await response.body?.cancel();
        raw = { setlist: [] };
      } else raw = await boundedJson(response);
      evidence = providerEvidence(raw, artist, now());
    } catch {
      throw new Error("Invalid setlist evidence");
    }
    await db.operationalState.upsert({
      where: { key },
      create: { key, payload: evidence },
      update: { payload: evidence },
    });
    result.set(key, evidence);
  }
  return artists.map((artist) => ({ ...artist, recentEvidence: result.get(cacheKey(artist)) }));
}
