import { createHash } from "node:crypto";
import { announcementsFeed } from "@/lib/catalog/announcements-feed";
import { announcementFilters, readPublicAnnouncements } from "@/lib/catalog/public-history";
import { database } from "@/lib/database";

export const dynamic = "force-dynamic";

const FEED_SIZE = 50;

export async function GET(request: Request) {
  const { entries } = await readPublicAnnouncements(database, announcementFilters({}), FEED_SIZE);
  // Atom requires the time of the last change. Without a published change there is none to report.
  if (!entries.length)
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const body = announcementsFeed(entries);
  const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
  const headers = {
    "Content-Type": "application/atom+xml; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    ETag: etag,
  };
  // The quoted digest also matches inside a list and behind a proxy's weak W/ prefix.
  if (request.headers.get("if-none-match")?.includes(etag))
    return new Response(null, { status: 304, headers });
  return new Response(body, { headers });
}
