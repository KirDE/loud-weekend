import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";

export async function GET(request: Request) {
  if (!(await requireUser())) return error("Authentication required.", 401);
  const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  if (query.length < 2 || query.length > 100)
    return Response.json({ artists: [] }, { headers: { "Cache-Control": "private, no-store" } });
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const artists = await db.$queryRaw<
    {
      id: string;
      name: string;
      slug: string;
      origin: string | null;
    }[]
  >`
    SELECT id, name, slug, origin FROM "Artist"
    WHERE "identityState" = 'LINKED'
      AND (name ILIKE ${pattern} OR EXISTS (
        SELECT 1 FROM unnest(aliases) AS artist_alias(value) WHERE value ILIKE ${pattern}
      ))
    ORDER BY name, slug LIMIT 20
  `;
  return Response.json({ artists }, { headers: { "Cache-Control": "private, no-store" } });
}
