import { database } from "@/lib/database";
import { listValues } from "@/lib/database-values";
import { error, requireUser } from "@/lib/api";
import { discoveryArtistChoices } from "@/lib/discovery-suggestions";

export async function GET(request: Request) {
  if (!(await requireUser())) return error("Authentication required.", 401);
  const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  if (query.length < 2 || query.length > 100)
    return Response.json({ artists: [] }, { headers: { "Cache-Control": "private, no-store" } });
  const rows = await database.orm.public.Artist.where({ identityState: "LINKED" })
    .select("id", "name", "slug", "aliases", "origin")
    .all();
  const linked = rows.map((artist) => ({ ...artist, aliases: listValues(artist.aliases) }));
  const artists = discoveryArtistChoices(query, linked, new Set(), "en")
    .slice(0, 20)
    .map(({ id, name, slug, origin }) => ({ id, name, slug, origin }));
  return Response.json({ artists }, { headers: { "Cache-Control": "private, no-store" } });
}
