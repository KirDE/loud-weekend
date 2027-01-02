import type { DatabaseReader } from "../database.ts";
import {
  readFestivalLogo,
  readFestivalLogoHash,
  validateLogo,
  type LogoMimeType,
} from "./logo-assets.ts";

type LogoReader = {
  hash: (slug: string) => Promise<string | null>;
  logo: (
    slug: string,
  ) => Promise<{ bytes: Uint8Array; mimeType: string; sha256: string; etag: string } | null>;
};

function unavailable(status: number) {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

function cacheHeaders(etag: string) {
  return new Headers({
    "X-Content-Type-Options": "nosniff",
    ETag: etag,
    // Filename URLs are mutable bindings, so every reuse must revalidate.
    "Cache-Control": "public, max-age=0, must-revalidate",
  });
}

/** Public, reviewed festival logos only; never expose a generic AssetBlob reader. */
export async function serveFestivalLogo(request: Request, filename: string, reader: LogoReader) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.png$/.test(filename)) return unavailable(404);
  const slug = filename.slice(0, -4);
  const heldTags = request.headers
    .get("if-none-match")
    ?.split(",")
    .map((tag) => tag.trim());
  try {
    if (heldTags) {
      // The database verifies each hash and never changes a stored image, so a browser that
      // names the current hash holds the current image. Do not read it again to say so.
      const hash = await reader.hash(slug);
      if (hash && (heldTags.includes(`"${hash}"`) || heldTags.includes(`W/"${hash}"`)))
        return new Response(null, { status: 304, headers: cacheHeaders(`"${hash}"`) });
    }
    const logo = await reader.logo(slug);
    if (!logo) return unavailable(404);
    // DB binding is authoritative; a valid imported replacement needs no deploy.
    if (
      validateLogo(logo.bytes, logo.mimeType as LogoMimeType).sha256 !== logo.sha256 ||
      logo.etag !== '"' + logo.sha256 + '"'
    )
      return unavailable(503);
    const headers = cacheHeaders(logo.etag);
    if (heldTags?.includes("*")) return new Response(null, { status: 304, headers });
    headers.set("Content-Type", logo.mimeType);
    headers.set("Content-Length", String(logo.bytes.byteLength));
    return new Response(request.method === "HEAD" ? null : new Uint8Array(logo.bytes), { headers });
  } catch {
    // Never send database errors/connection details to a public client or cache them.
    return unavailable(503);
  }
}

export function databaseLogoReader(database: DatabaseReader): LogoReader {
  return {
    hash: (slug) => readFestivalLogoHash(database, slug),
    logo: (slug) => readFestivalLogo(database, slug),
  };
}
