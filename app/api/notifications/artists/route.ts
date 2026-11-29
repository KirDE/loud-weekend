import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";

export async function GET(request: Request) {
  if (!(await requireUser())) return error("Authentication required.", 401);
  const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  if (query.length < 2 || query.length > 100)
    return Response.json({ artists: [] }, { headers: { "Cache-Control": "private, no-store" } });
  const artists = await db.artist.findMany({
    where: {
      identityState: "LINKED",
      OR: [{ name: { contains: query, mode: "insensitive" } }, { aliases: { has: query } }],
    },
    select: { id: true, name: true, slug: true, origin: true },
    orderBy: [{ name: "asc" }, { slug: "asc" }],
    take: 20,
  });
  return Response.json({ artists }, { headers: { "Cache-Control": "private, no-store" } });
}
