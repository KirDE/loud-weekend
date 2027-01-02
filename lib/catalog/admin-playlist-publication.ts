import { CanonicalReviewConflict, catalogueConflict, invalidValues } from "../admin-request-error";
import type { DatabaseReader, Row } from "../database";
import { YOUTUBE_URL } from "./youtube-playlist-queue";

const spotifyUrl = /^https:\/\/open\.spotify\.com\/playlist\/[A-Za-z0-9]{22}$/;

function playlistValue(value: unknown, provider: string) {
  // An explicit removal restores the provider-managed link, if one exists.
  if (value === null) return null;
  const pattern = provider === "spotify" ? spotifyUrl : YOUTUBE_URL;
  if (typeof value !== "string" || value !== value.trim() || !pattern.test(value))
    throw invalidValues("Enter a canonical HTTPS playlist URL for the selected provider");
  return value;
}

async function readScope(tx: DatabaseReader, key: string) {
  const [slug, year, provider, extra] = key.split(":");
  if (
    !slug ||
    !/^\d{4}$/.test(year) ||
    extra !== undefined ||
    (provider !== "spotify" && provider !== "youtube_music")
  )
    throw invalidValues("Select a festival edition and playlist provider");
  const { FestivalEdition, FestivalPlaylistLink } = tx.orm.public;
  const edition = await FestivalEdition.where({ year: Number(year), recordState: "CURRENT" })
    .where((row) => row.festival.some({ slug }))
    .select("id")
    .first();
  if (!edition) return null;
  const scope = { editionId: edition.id, provider };
  const existing = await FestivalPlaylistLink.where(scope).select("url").first();
  return { scope, url: existing?.url ?? null };
}

export async function preparePlaylistDraft(
  tx: DatabaseReader,
  key: string,
  values: Record<string, unknown>,
) {
  if (Object.keys(values).length !== 1 || !Object.hasOwn(values, "url"))
    throw invalidValues("Review one public playlist link or removal at a time");
  const current = await readScope(tx, key);
  if (!current) throw catalogueConflict("The reviewed playlist edition is no longer current");
  const { scope, url } = current;
  return {
    editionId: scope.editionId,
    changes: [
      { field: "url", beforeValue: url, afterValue: playlistValue(values.url, scope.provider) },
    ],
  };
}

export async function publishAdminPlaylistChange(tx: DatabaseReader, change: Row<"AdminChange">) {
  const evidence = change.sourceEvidence as { kind?: string; editionId?: string } | null;
  if (change.field !== "url" || evidence?.kind !== "playlist-draft" || !evidence.editionId)
    throw catalogueConflict("Resubmit this playlist edit for a specific edition and provider");
  const current = await readScope(tx, change.resourceKey);
  if (current?.scope.editionId !== evidence.editionId)
    throw new CanonicalReviewConflict("The reviewed playlist edition has changed");
  const { scope, url } = current;
  const next = playlistValue(change.afterValue, scope.provider);
  if (url === next) return "unchanged";
  if (url !== change.beforeValue)
    throw new CanonicalReviewConflict("The public playlist link changed after review was queued");

  const links = tx.orm.public.FestivalPlaylistLink;
  if (next === null) {
    await links.where(scope).deleteAll();
    return "removed";
  }
  await links.upsert({
    create: { ...scope, url: next },
    update: { url: next },
    conflictOn: ["editionId", "provider"],
  });
  return "published";
}
