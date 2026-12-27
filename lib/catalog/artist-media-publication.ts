import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Language } from "../language-preference.ts";
import { linkIdentity } from "./artist-link-publication.ts";
import type { LinkIdentity } from "./artist-link-sources.ts";
import type { CommonsPicture } from "./artist-media-sources.ts";

export type PictureCopy = { bytes: Uint8Array; width: number; height: number };
type Text = { text: string; title: string; revisionId: number };
export type ArtistMedia = {
  /** `copy` is missing when the stored copy shows the same file. */
  picture: (Omit<CommonsPicture, "downloadUrl"> & { copy?: PictureCopy }) | null;
  /** A missing language keeps its text: there was no settled revision to read. */
  texts: Partial<Record<Language, Text | null>>;
};

/** Deletes a stored copy that nothing uses any more. */
export async function deleteUnusedPicture(tx: Prisma.TransactionClient, sha256?: string) {
  await tx.assetBlob.deleteMany({
    where: { sha256, logos: { none: {} }, artistPictures: { none: {} } },
  });
}

const stored = {
  identities: true,
  links: true,
  picture: { omit: { artistId: true } },
  texts: { omit: { artistId: true }, orderBy: { language: "asc" } },
} satisfies Prisma.ArtistInclude;

/** What the audit entry names. The texts are in the article histories. */
const auditValue = ({ picture, texts }: Prisma.ArtistGetPayload<{ include: typeof stored }>) => ({
  picture,
  texts: texts.map(({ language, title, revisionId }) => ({
    language,
    title,
    revisionId: Number(revisionId),
  })),
});

/** Replaces the picture and the texts of an artist with the result of one check. */
export async function publishArtistMedia(
  db: PrismaClient,
  lease: { key: string; owner: string },
  check: {
    artistId: string;
    identity: LinkIdentity | null;
    wikidataItem: string | null;
    media: ArtistMedia;
    checkedAt: Date;
  },
) {
  const { artistId, identity, wikidataItem, media, checkedAt } = check;
  return db.$transaction(
    async (tx) => {
      const held = await tx.$queryRaw<{ key: string }[]>`
        SELECT key FROM "OperationalState" WHERE key = ${lease.key} AND "leaseOwner" = ${lease.owner}
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`;
      if (held.length !== 1) throw new Error("Operational state lease lost");
      const where = { id: artistId };
      const before = await tx.artist.findUnique({ where, include: stored });
      // The identity or the decision to show media changed after the sources were read.
      if (
        !before ||
        before.mediaWithheldReason ||
        !isDeepStrictEqual(linkIdentity(before), identity)
      )
        return false;
      await storePicture(tx, before.picture, artistId, media.picture);
      for (const [language, text] of Object.entries(media.texts)) {
        await tx.artistText.deleteMany({ where: { artistId, language } });
        if (text) await tx.artistText.create({ data: { artistId, language, ...text } });
      }
      const after = await tx.artist.update({
        where,
        data: { mediaCheckedAt: checkedAt },
        include: stored,
      });
      const [beforeValue, afterValue] = [before, after].map(auditValue);
      if (isDeepStrictEqual(beforeValue, afterValue)) return false;
      await tx.adminAuditEntry.create({
        data: {
          actorLabel: "automatic-artist-media",
          action: "ARTIST_MEDIA_PUBLICATION",
          resourceKind: "ARTIST",
          resourceKey: before.slug,
          beforeValue,
          afterValue,
          evidence: { ...identity, wikidataItem },
        },
      });
      return true;
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}

async function storePicture(
  tx: Prisma.TransactionClient,
  before: { assetHash: string; fileSha1: string } | null,
  artistId: string,
  picture: ArtistMedia["picture"],
) {
  const where = { artistId };
  if (!picture) {
    await tx.artistPicture.deleteMany({ where });
  } else {
    const { copy, sha1, author, license, licenseUrl, sourceUrl } = picture;
    const names = { fileSha1: sha1, author, license, licenseUrl, sourceUrl };
    if (copy) {
      const { width, height } = copy;
      const bytes = Buffer.from(copy.bytes);
      const assetHash = createHash("sha256").update(bytes).digest("hex");
      await tx.assetBlob.createMany({
        data: { sha256: assetHash, mimeType: "image/webp", sizeBytes: bytes.length, bytes },
        skipDuplicates: true,
      });
      const data = { ...names, assetHash, width, height };
      await tx.artistPicture.upsert({ where, create: { artistId, ...data }, update: data });
    } else {
      if (before?.fileSha1 !== sha1) throw new Error("Artist picture without a copy");
      await tx.artistPicture.update({ where, data: names });
    }
  }
  if (before) await deleteUnusedPicture(tx, before.assetHash);
}

/**
 * Takes the picture and the texts of an artist off the site after a complaint and keeps the job from
 * publishing them again. Without a reason the next run may publish them again.
 */
export async function withholdArtistMedia(
  db: PrismaClient,
  { slug, reason, actorLabel }: { slug: string; reason: string | null; actorLabel: string },
) {
  return db.$transaction(
    async (tx) => {
      const before = await tx.artist.findUniqueOrThrow({ where: { slug }, include: stored });
      const { id: artistId, picture, mediaWithheldReason } = before;
      if (mediaWithheldReason === reason) return { status: "unchanged" as const };
      if (reason) {
        await tx.artistText.deleteMany({ where: { artistId } });
        await storePicture(tx, picture, artistId, null);
      }
      await tx.artist.update({
        where: { slug },
        data: { mediaWithheldReason: reason, mediaCheckedAt: null },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorLabel,
          action: "ARTIST_MEDIA_WITHHELD",
          resourceKind: "ARTIST",
          resourceKey: slug,
          beforeValue: { ...auditValue(before), mediaWithheldReason },
          afterValue: { mediaWithheldReason: reason },
        },
      });
      return { status: reason ? ("withheld" as const) : ("allowed" as const) };
    },
    { isolationLevel: "Serializable" },
  );
}
