import { currentAdmin } from "@/lib/admin-access";
import { adminFailure } from "@/lib/admin-responses";
import { error } from "@/lib/api";
import { requestPlaylistRefresh } from "@/lib/catalog/playlist-refresh-request";
import { database } from "@/lib/database";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

/** Queue playlists for a published line-up. The provider timers do the work. */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin(["ADMIN"]);
  if (!admin) return error("Forbidden", 403);
  const year = new URL(request.url).searchParams.get("year");
  if (!year || !/^(?:20[0-9]{2}|2100)$/.test(year)) return error("Invalid edition year.", 400);
  try {
    const result = await requestPlaylistRefresh(database, {
      festivalSlug: (await params).slug,
      editionYear: Number(year),
      actor: admin,
    });
    return Response.json(result, { status: result.status === "queued" ? 201 : 200 });
  } catch (cause) {
    return adminFailure(cause, "playlist.request");
  }
}
