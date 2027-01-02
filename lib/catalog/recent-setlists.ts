import { z } from "zod";
import { or } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../database.ts";
import type { SelectionArtist } from "../selection-playlist.ts";
import { readStates } from "./operational-state.ts";

const dayMs = 86_400_000;
const uuid = z.string().uuid();
const place = z.string().max(200).default("");
const show = z.strictObject({
  // setlist.fm drops a leading zero, so about one ID in eight has only seven characters.
  id: z.string().regex(/^[a-f0-9]{7,8}$/),
  date: z.iso.date(),
  url: z
    .string()
    .max(1000)
    .regex(/^https:\/\/www\.setlist\.fm\/setlist\/[a-zA-Z0-9/_-]+\.html$/),
  venue: place,
  city: place,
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
  return recentShows(evidence, now).map((s) => s.songs);
}

export function recentShows(evidence: RecentSetlistEvidence, now: Date) {
  const today = Date.parse(now.toISOString().slice(0, 10));
  return evidence.shows.filter((s) => {
    const date = Date.parse(s.date);
    return (
      Number.isFinite(date) &&
      new Date(date).toISOString().slice(0, 10) === s.date &&
      date <= today &&
      date >= today - 365 * dayMs &&
      s.url.endsWith("-" + s.id + ".html")
    );
  });
}

export class RecentSetlistRateLimit extends Error {}
export class RecentSetlistUnavailable extends Error {}
/** The answer for one artist is unusable; other artists can still be read. */
export class InvalidRecentSetlists extends Error {}
export class NoRecentSetlistTracks extends Error {}

type Cache = Pick<DatabaseReader, "orm">;
// This provider budget is independent from Spotify's request/artist limits.
// Atomic reservation coordinates web processes; a busy slot is not loop-polled.
export async function reserveRecentSetlistRead({ orm }: Cache, now: Date) {
  const { OperationalState } = orm.public;
  await OperationalState.createAndCount([{ key: quotaKey, payload: {} }], { onConflict: "skip" });
  const slot = OperationalState.where({ key: quotaKey });
  const reserved = await slot
    .where(({ leaseExpiresAt }) => or(leaseExpiresAt.isNull(), leaseExpiresAt.lte(now)))
    .updateAndCount({
      leaseOwner: "recent-setlists-window",
      leaseExpiresAt: new Date(now.getTime() + paceMs),
    });
  if (reserved === 1) return true;
  const current = await slot.first();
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

type SetlistArtist = Pick<SelectionArtist, "catalogueId" | "setlistMbid">;
function providerEvidence(raw: unknown, artist: SetlistArtist, now: Date): RecentSetlistEvidence {
  const song = z.object({
    name: z.string().trim().max(200),
    tape: z.boolean().optional(),
    cover: z.unknown().optional(),
  });
  const subset = z.object({ song: z.array(song).max(100).optional() });
  // An unusable place never costs a show its songs.
  const name = z.string().trim().max(200).catch("");
  const city = z.object({ name }).catch({ name: "" });
  const data = z
    .object({
      setlist: z
        .array(
          z.object({
            id: z.string(),
            url: z.string(),
            eventDate: z.string().default(""),
            artist: z.object({ mbid: uuid }),
            venue: z.object({ name, city }).catch({ name: "", city: { name: "" } }),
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
    const { name: venue, city } = row.venue;
    shows.push({ id: row.id, url: row.url, date, venue, city: city.name, songs });
    if (shows.length === 8) break;
  }
  return recentEvidenceSchema.parse({
    artistId: artist.catalogueId,
    mbid: artist.setlistMbid,
    checkedAt: now.toISOString(),
    shows,
  });
}

/** One provider read. The caller takes the shared slot first and stores the result. */
export async function fetchRecentSetlists(
  { orm }: Cache,
  artist: SetlistArtist,
  { request, apiKey, now }: { request: typeof fetch; apiKey: string; now: () => Date },
): Promise<RecentSetlistEvidence> {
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
    throw new RecentSetlistUnavailable("Setlist provider unavailable");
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
    await orm.public.OperationalState.where({ key: quotaKey })
      .where(({ leaseExpiresAt }) => or(leaseExpiresAt.isNull(), leaseExpiresAt.lt(retryAt)))
      .updateAll({ leaseOwner: "recent-setlists-backoff", leaseExpiresAt: retryAt });
    throw new RecentSetlistRateLimit("Setlist provider request limit");
  }
  if (
    (!response.ok && response.status !== 404) ||
    response.redirected ||
    (response.url && response.url !== url)
  ) {
    await response.body?.cancel();
    throw new RecentSetlistUnavailable("Setlist provider unavailable");
  }
  try {
    let raw: unknown;
    if (response.status === 404) {
      await response.body?.cancel();
      raw = { setlist: [] };
    } else raw = await boundedJson(response);
    return providerEvidence(raw, artist, now());
  } catch {
    throw new InvalidRecentSetlists("Invalid setlist evidence");
  }
}

/** Authenticated request only: bounded reads/cache, never catalogue or provider writes. */
export async function withRecentSetlists(
  cache: Cache,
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
  const rows = keys.length ? await readStates(cache, keys) : [];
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
    if (!(await reserveRecentSetlistRead(cache, now()))) {
      blocked = true;
      continue;
    }
    reads++;
    const evidence = await fetchRecentSetlists(cache, artist, { request, apiKey, now });
    await cache.orm.public.OperationalState.upsert({
      create: { key, payload: evidence },
      update: { payload: evidence },
      conflictOn: ["key"],
    });
    result.set(key, evidence);
  }
  return artists.map((artist) => ({ ...artist, recentEvidence: result.get(cacheKey(artist)) }));
}
