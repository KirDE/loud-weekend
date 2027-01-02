import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { DatabaseReader } from "../database.ts";

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export type LogoMimeType = "image/png" | "image/jpeg" | "image/webp";

// Only locally supplied, reviewed images should enter this store. Never fetch arbitrary URLs here.
// Signatures are not full decoding; official-logo.ts decodes a file before it is stored.
export function validateLogo(bytes: Uint8Array, mimeType: LogoMimeType) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_LOGO_BYTES
  ) {
    throw new Error("Logo must contain 1–2097152 bytes");
  }
  const image = Buffer.from(bytes);
  const png =
    image.length >= 33 &&
    image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
    image.readUInt32BE(8) === 13 &&
    image.toString("ascii", 12, 16) === "IHDR" &&
    image.readUInt32BE(16) > 0 &&
    image.readUInt32BE(20) > 0 &&
    image.subarray(-8, -4).toString("ascii") === "IEND";
  const jpeg =
    image.length >= 4 &&
    image[0] === 0xff &&
    image[1] === 0xd8 &&
    image[2] === 0xff &&
    image[image.length - 2] === 0xff &&
    image[image.length - 1] === 0xd9;
  const webp =
    image.length >= 20 &&
    image.toString("ascii", 0, 4) === "RIFF" &&
    image.readUInt32LE(4) === image.length - 8 &&
    image.toString("ascii", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(image.toString("ascii", 12, 16));
  if (
    !({ "image/png": png, "image/jpeg": jpeg, "image/webp": webp } as Record<string, boolean>)[
      mimeType
    ]
  ) {
    throw new Error("Unsupported or mismatched logo MIME/signature");
  }
  return {
    sha256: createHash("sha256").update(image).digest("hex"),
    sizeBytes: image.length,
    image,
  };
}

/** Content-addressed storage for reviewed database-served logos. Call it in the transaction of the audit entry. */
export async function saveFestivalLogo(
  tx: Prisma.TransactionClient,
  slug: string,
  bytes: Uint8Array,
  mimeType: LogoMimeType,
) {
  const { sha256, sizeBytes, image } = validateLogo(bytes, mimeType);
  const festival = await tx.festival.findUniqueOrThrow({ where: { slug }, select: { id: true } });
  // An empty-update Prisma upsert can race on the primary key across clients.
  // PostgreSQL waits for a competing insert before resolving this conflict.
  await tx.$executeRaw`INSERT INTO "AssetBlob" ("sha256", "mimeType", "sizeBytes", "bytes")
      VALUES (${sha256}, ${mimeType}, ${sizeBytes}, ${image}) ON CONFLICT ("sha256") DO NOTHING`;
  const stored = await tx.assetBlob.findUniqueOrThrow({ where: { sha256 } });
  if (
    stored.mimeType !== mimeType ||
    stored.sizeBytes !== sizeBytes ||
    !Buffer.from(stored.bytes).equals(image)
  ) {
    throw new Error("Stored logo hash collision or corrupted asset");
  }
  await tx.festivalLogo.upsert({
    where: { festivalId: festival.id },
    create: { festivalId: festival.id, assetHash: sha256 },
    update: { assetHash: sha256 },
  });
  return { sha256, etag: '"' + sha256 + '"', mimeType, sizeBytes };
}

/** Every publisher takes this lock before it compares the current logo and replaces it. */
export const lockFestivalLogo = (tx: Prisma.TransactionClient, slug: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`festival-logo:${slug}`}, 0))`;

/** The hash of the current logo, without its image bytes. */
export async function readFestivalLogoHash({ orm }: DatabaseReader, slug: string) {
  const logo = await orm.public.FestivalLogo.where((row) => row.festival.some({ slug }))
    .select("assetHash")
    .first();
  return logo?.assetHash ?? null;
}

export async function readFestivalLogo({ orm }: DatabaseReader, slug: string) {
  const logo = await orm.public.FestivalLogo.where((row) => row.festival.some({ slug }))
    .include("asset")
    .first();
  if (!logo) return null;
  return {
    bytes: logo.asset.bytes,
    mimeType: logo.asset.mimeType,
    sha256: logo.assetHash,
    etag: '"' + logo.assetHash + '"',
  };
}
