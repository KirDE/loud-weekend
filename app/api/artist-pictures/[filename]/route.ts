import { database } from "@/lib/database";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ filename: string }> };

/** Only pictures that an artist page shows. Never expose a generic AssetBlob reader. */
export async function GET(request: Request, { params }: Context) {
  const sha256 = /^([0-9a-f]{64})\.webp$/.exec((await params).filename)?.[1];
  const missing = () =>
    new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (!sha256) return missing();
  const shown = database.orm.public.AssetBlob.where({ sha256 }).where((asset) =>
    asset.artistPictures.some((picture) => picture.artist.some({ mediaWithheldReason: null })),
  );
  const etag = `"${sha256}"`;
  const headers = new Headers({
    "X-Content-Type-Options": "nosniff",
    ETag: etag,
    // The address names the content, but a withdrawn picture must also leave the browsers soon.
    "Cache-Control": "public, max-age=86400",
  });
  if (request.headers.get("if-none-match")?.includes(etag))
    return (await shown.select("sha256").first())
      ? new Response(null, { status: 304, headers })
      : missing();
  const asset = await shown.first();
  if (!asset) return missing();
  headers.set("Content-Type", asset.mimeType);
  headers.set("Content-Length", String(asset.sizeBytes));
  return new Response(request.method === "HEAD" ? null : new Uint8Array(asset.bytes), { headers });
}

export const HEAD = GET;
