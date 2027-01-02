import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database, DatabaseReader } from "../database.ts";
import type { Language } from "../language-preference.ts";
import { linkIdentity } from "./artist-link-publication.ts";
import type { LinkIdentity } from "./artist-link-sources.ts";
import type { CommonsPicture } from "./artist-media-sources.ts";
import { type Lease, requireLease } from "./operational-state.ts";

export type PictureCopy = { bytes: Uint8Array; width: number; height: number };
type Text = { text: string; title: string; revisionId: number };
export type ArtistMedia = {
  /** `copy` is missing when the stored copy shows the same file. */
  picture: (Omit<CommonsPicture, "downloadUrl"> & { copy?: PictureCopy }) | null;
  /** A missing language keeps its text: there was no settled revision to read. */
  texts: Partial<Record<Language, Text | null>>;
};

/** Deletes a stored copy that nothing uses any more. */
export async function deleteUnusedPicture({ orm }: DatabaseReader, sha256: string) {
  await orm.public.AssetBlob.where({ sha256 })
    .where((blob) => blob.logos.none())
    .where((blob) => blob.artistPictures.none())
    .deleteAndCount();
}

const readArtist = ({ orm }: DatabaseReader, slugOrId: { slug: string } | { id: string }) =>
  orm.public.Artist.where(slugOrId)
    .include("identities")
    .include("links")
    .include("picture", (picture) =>
      picture.select(
        "assetHash",
        "width",
        "height",
        "author",
        "license",
        "licenseUrl",
        "sourceUrl",
        "fileSha1",
      ),
    )
    .include("texts", (texts) => texts.orderBy((text) => text.language.asc()))
    .first();
type StoredArtist = NonNullable<Awaited<ReturnType<typeof readArtist>>>;

/** What the audit entry names. The texts are in the article histories. */
const auditValue = ({ picture, texts }: StoredArtist) => ({
  picture,
  texts: texts.map(({ language, title, revisionId }) => ({
    language,
    title,
    revisionId: Number(revisionId),
  })),
});

/** Replaces the picture and the texts of an artist with the result of one check. */
export async function publishArtistMedia(
  database: Database,
  lease: Lease,
  check: {
    artistId: string;
    identity: LinkIdentity | null;
    wikidataItem: string | null;
    media: ArtistMedia;
    checkedAt: Date;
  },
) {
  const { artistId, identity, wikidataItem, media, checkedAt } = check;
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, Artist, ArtistText } = tx.orm.public;
      await requireLease(tx, lease);
      const before = await readArtist(tx, { id: artistId });
      // The identity or the decision to show media changed after the sources were read.
      if (
        !before ||
        before.mediaWithheldReason ||
        !isDeepStrictEqual(linkIdentity(before), identity)
      )
        return false;
      await storePicture(tx, before.picture, artistId, media.picture);
      for (const [language, text] of Object.entries(media.texts)) {
        await ArtistText.where({ artistId, language }).deleteAll();
        if (text)
          await ArtistText.create({
            artistId,
            language,
            ...text,
            revisionId: BigInt(text.revisionId),
          });
      }
      await Artist.where({ id: artistId }).updateAll({ mediaCheckedAt: checkedAt });
      const after = await readArtist(tx, { id: artistId });
      const [beforeValue, afterValue] = [before, after!].map(auditValue);
      if (isDeepStrictEqual(beforeValue, afterValue)) return false;
      await AdminAuditEntry.create({
        actorLabel: "automatic-artist-media",
        action: "ARTIST_MEDIA_PUBLICATION",
        resourceKind: "ARTIST",
        resourceKey: before.slug,
        beforeValue,
        afterValue,
        evidence: { ...identity, wikidataItem },
      });
      return true;
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}

async function storePicture(
  tx: DatabaseReader,
  before: { assetHash: string; fileSha1: string } | null,
  artistId: string,
  picture: ArtistMedia["picture"],
) {
  const { ArtistPicture, AssetBlob } = tx.orm.public;
  if (!picture) {
    await ArtistPicture.where({ artistId }).deleteAll();
  } else {
    const { copy, sha1, author, license, licenseUrl, sourceUrl } = picture;
    const names = { fileSha1: sha1, author, license, licenseUrl, sourceUrl };
    if (copy) {
      const { width, height } = copy;
      const bytes = Buffer.from(copy.bytes);
      const assetHash = createHash("sha256").update(bytes).digest("hex");
      const blob = { sha256: assetHash, mimeType: "image/webp", sizeBytes: bytes.length, bytes };
      await AssetBlob.createAndCount([blob], { onConflict: "skip" });
      const data = { ...names, assetHash, width, height };
      await ArtistPicture.upsert({
        create: { artistId, ...data },
        update: data,
        conflictOn: ["artistId"],
      });
    } else {
      if (before?.fileSha1 !== sha1) throw new Error("Artist picture without a copy");
      await ArtistPicture.where({ artistId }).updateAll(names);
    }
  }
  if (before) await deleteUnusedPicture(tx, before.assetHash);
}

/**
 * Takes the picture and the texts of an artist off the site after a complaint and keeps the job from
 * publishing them again. Without a reason the next run may publish them again.
 */
export async function withholdArtistMedia(
  database: Database,
  { slug, reason, actorLabel }: { slug: string; reason: string | null; actorLabel: string },
) {
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, Artist, ArtistText } = tx.orm.public;
      const before = await readArtist(tx, { slug });
      if (!before) throw new Error(`Unknown artist slug: ${slug}`);
      const { id: artistId, picture, mediaWithheldReason } = before;
      if (mediaWithheldReason === reason) return { status: "unchanged" as const };
      if (reason) {
        await ArtistText.where({ artistId }).deleteAll();
        await storePicture(tx, picture, artistId, null);
      }
      await Artist.where({ slug }).updateAll({ mediaWithheldReason: reason, mediaCheckedAt: null });
      await AdminAuditEntry.create({
        actorLabel,
        action: "ARTIST_MEDIA_WITHHELD",
        resourceKind: "ARTIST",
        resourceKey: slug,
        beforeValue: { ...auditValue(before), mediaWithheldReason },
        afterValue: { mediaWithheldReason: reason },
      });
      return { status: reason ? ("withheld" as const) : ("allowed" as const) };
    },
    { isolationLevel: "Serializable" },
  );
}
