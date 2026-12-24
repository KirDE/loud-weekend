import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";
import { discoveryArtistChoices } from "@/lib/discovery-suggestions";

export async function GET(request: Request) {
  if (!(await requireUser())) return error("Authentication required.", 401);
  const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  if (query.length < 2 || query.length > 100)
    return Response.json({ artists: [] }, { headers: { "Cache-Control": "private, no-store" } });
  const linked = await db.artist.findMany({
    where: { identityState: "LINKED" },
    select: { id: true, name: true, slug: true, aliases: true, origin: true },
  });
  const artists = discoveryArtistChoices(query, linked, new Set(), "en")
    .slice(0, 20)
    .map(({ id, name, slug, origin }) => ({ id, name, slug, origin }));
  return Response.json({ artists }, { headers: { "Cache-Control": "private, no-store" } });
}
