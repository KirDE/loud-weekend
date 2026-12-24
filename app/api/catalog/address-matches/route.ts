import { addressMatches } from "@/lib/catalog/address-matches";
import { getCatalog } from "@/lib/catalog/repository";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const kind = query.get("kind");
  const slug = query.get("slug");
  if ((kind !== "artists" && kind !== "festivals") || !slug || slug.length > 120)
    return Response.json({ error: "Invalid address" }, { status: 400, headers });
  try {
    return Response.json({ matches: addressMatches(kind, slug, await getCatalog()) }, { headers });
  } catch {
    return Response.json({ matches: [] }, { status: 503, headers });
  }
}
