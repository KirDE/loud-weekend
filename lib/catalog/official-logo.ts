import type { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { z } from "zod";
import { AdminRequestError, catalogueConflict, invalidValues } from "../admin-request-error.ts";
import { within } from "../transaction-bridge.ts";
import { isOnOfficialSite } from "../official-site.ts";
import {
  MAX_LOGO_BYTES,
  lockFestivalLogo,
  readFestivalLogoHash,
  saveFestivalLogo,
  validateLogo,
} from "./logo-assets.ts";

/** The ground of a logo in the light and in the dark theme, the same as --surface in app/tokens.css. */
export const surfaces = { light: "#ffffff", dark: "#23251f" };
const grounds = ["auto", "none", "light", "dark"] as const;
const httpsUrl = z.url({ protocol: /^https$/ }).max(2048);
export const officialLogoInput = z.strictObject({
  festivalSlug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  /** The file as PNG, JPEG or WebP, in Base64. */
  image: z.base64().max(Math.ceil(MAX_LOGO_BYTES / 3) * 4),
  /** The official page that shows the logo, and the address of the file. */
  pageUrl: httpsUrl,
  imageUrl: httpsUrl,
  /** The hash of the logo that this one replaces. */
  replaces: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .default(null),
  /** The colour behind a transparent logo. */
  ground: z.enum(grounds).default("auto"),
  reason: z.string().trim().min(8).max(500),
});

const box = { width: 512, height: 512 };
/** A phone shows a smaller file blurred on the festival page. */
const smallest = 96;

/** The relative luminance of WCAG for red, green and blue from 0 to 255. */
function luminance(colour: readonly number[]) {
  const [r, g, b] = colour.map((value) => {
    const share = value / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** How much of what a transparent logo shows stands out from a surface, from 0 to 1. */
function legibleShare(pixels: Uint8Array, surface: string) {
  const ground = luminance([1, 3, 5].map((at) => parseInt(surface.slice(at, at + 2), 16)));
  let visible = 0;
  let legible = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3];
    const own = luminance([pixels[index], pixels[index + 1], pixels[index + 2]]);
    const contrast = (Math.max(own, ground) + 0.05) / (Math.min(own, ground) + 0.05);
    visible += alpha;
    if (contrast >= 2) legible += alpha;
  }
  return visible ? legible / visible : 0;
}

/** The surface that a transparent logo needs, or null if it stands out from both. */
function contrast(pixels: Uint8Array) {
  const light = legibleShare(pixels, surfaces.light);
  const dark = legibleShare(pixels, surfaces.dark);
  if (Math.min(light, dark) >= 0.5) return null;
  return light >= dark ? "light" : "dark";
}

/**
 * The stored form of a logo: without an empty border, at most 512 pixels, as PNG. A transparent logo that one of
 * the themes would swallow gets the surface of the other theme as its ground.
 */
export async function prepareOfficialLogo(
  bytes: Uint8Array,
  wanted: (typeof grounds)[number] = "auto",
) {
  const input = sharp(bytes, { limitInputPixels: 50_000_000, failOn: "warning" });
  if (!["png", "jpeg", "webp"].includes((await input.metadata()).format))
    throw invalidValues("Send the logo as PNG, JPEG or WebP");
  const file = await input.autoOrient().png().toBuffer();
  const { isOpaque } = await sharp(file).stats();
  // The border of an opaque logo is a part of it.
  const mark = isOpaque ? sharp(file) : sharp(file).trim();
  const { data, info } = await mark
    .resize({ ...box, fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true });
  if (Math.max(info.width, info.height) < smallest)
    throw invalidValues(`The logo needs at least ${smallest} pixels on its longer side`);
  const pixels = await sharp(data).ensureAlpha().raw().toBuffer();
  const ground =
    isOpaque || wanted === "none" ? null : wanted === "auto" ? contrast(pixels) : wanted;
  if (!ground) return { bytes: data, ground };
  const background = surfaces[ground];
  const border = Math.round(Math.max(info.width, info.height) / 16);
  const grounded = await sharp(data)
    .extend({ top: border, bottom: border, left: border, right: border, background })
    .flatten({ background })
    .png()
    .toBuffer();
  return { bytes: grounded, ground };
}

/** Stores a logo that an administrator has compared with the official site, and writes the audit entry. */
export async function publishOfficialLogo(
  db: PrismaClient,
  {
    festivalSlug,
    image,
    pageUrl,
    imageUrl,
    replaces,
    ground,
    reason,
  }: z.infer<typeof officialLogoInput>,
  actor: { id: string; email: string },
) {
  const festival = await db.festival.findUnique({
    where: { slug: festivalSlug },
    select: { officialUrl: true },
  });
  if (!festival) throw new AdminRequestError("not_found", "The catalogue has no such festival");
  if (!isOnOfficialSite(pageUrl, festival.officialUrl, { httpOfficial: true }))
    throw invalidValues("The page is not on the official site of the festival");
  const prepared = await prepareOfficialLogo(Buffer.from(image, "base64"), ground).catch(
    (cause) => {
      if (cause instanceof AdminRequestError) throw cause;
      throw invalidValues("The file is not a readable PNG, JPEG or WebP image");
    },
  );
  const { sha256 } = validateLogo(prepared.bytes, "image/png");
  const result = { sha256, ground: prepared.ground };
  return db.$transaction(async (tx) => {
    await lockFestivalLogo(tx, festivalSlug);
    const current = await readFestivalLogoHash(await within(tx), festivalSlug);
    if (current === sha256) return { status: "unchanged" as const, ...result };
    if (current !== replaces)
      throw catalogueConflict(
        current
          ? `The festival has another logo. Look at it and name it in "replaces": ${current}`
          : 'The festival has no logo yet. Leave out "replaces"',
      );
    await saveFestivalLogo(tx, festivalSlug, prepared.bytes, "image/png");
    const { id } = await tx.adminAuditEntry.create({
      data: {
        actorId: actor.id,
        actorLabel: actor.email,
        action: "FESTIVAL_LOGO_PUBLISHED",
        resourceKind: "ASSET",
        resourceKey: festivalSlug,
        ...(current && { beforeValue: { logoAssetHash: current } }),
        afterValue: { logoAssetHash: sha256 },
        metadata: { pageUrl, imageUrl, reason, ground: prepared.ground },
      },
    });
    return { status: "published" as const, ...result, auditId: id };
  });
}
