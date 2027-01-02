import { database } from "@/lib/database";
import { requireUser } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const changeTimes = ["activatedAt", "createdAt", "updatedAt"] as const;

export async function POST(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) {
    denied.headers.set("Cache-Control", headers["Cache-Control"]);
    return denied;
  }

  const user = await requireUser();
  if (!user) return Response.json({ error: "Authentication required." }, { status: 401, headers });

  // Allowlist product data. Never load credential material, bearer links,
  // push secrets, delivery diagnostics or unrelated editorial records.
  // tests/support/account-export-exclusions.ts gives the reason for each omitted relation.
  const data = await database.orm.public.User.where({ id: user.id })
    .select("id", "email", "emailVerifiedAt", "language", "createdAt", "updatedAt")
    .include("documents", (document) =>
      document
        .orderBy((row) => row.kind.asc())
        .select("kind", "payload", "revision", "createdAt", "updatedAt"),
    )
    .include("runningOrders", (order) =>
      order
        .select("revision", "performanceIds")
        .include("edition", (edition) =>
          edition.select("year").include("festival", (festival) => festival.select("slug")),
        ),
    )
    .include("passkeys", (passkey) =>
      passkey
        .orderBy((row) => row.createdAt.asc())
        .select("deviceType", "backedUp", "createdAt", "lastUsedAt"),
    )
    .include("shareLinks", (link) =>
      link
        .where((row) => row.document.some({ userId: user.id }))
        .orderBy((row) => row.createdAt.asc())
        .select("createdAt", "expiresAt")
        .include("document", (document) => document.select("kind")),
    )
    .include("spotify", (connection) =>
      connection.select("spotifyUserId", "lastSyncedAt", "createdAt", "updatedAt"),
    )
    .include("googleIdentity", (identity) => identity.select("subject", "createdAt"))
    .include("calendarSubscription", (calendar) => calendar.select("seasons", "createdAt"))
    .include("artistWatches", (watch) =>
      watch
        .orderBy((row) => row.createdAt.asc())
        .select("artistId", "channel", "frequency", "enabled", ...changeTimes),
    )
    .include("notificationPreferences", (preference) =>
      preference
        .orderBy((row) => row.createdAt.asc())
        .select("festivalId", "eventType", "channel", "frequency", "enabled", ...changeTimes),
    )
    .include("notificationSubscriptions", (subscription) =>
      subscription
        .orderBy((row) => row.createdAt.asc())
        .select("channel", "enabled", "createdAt", "updatedAt"),
    )
    .include("notificationDeliveries", (delivery) =>
      delivery
        .orderBy((row) => row.createdAt.asc())
        .select("channel", "frequency", "status", "createdAt", "sentAt")
        .include("event", (event) => event.select("festivalId", "type", "occurredAt")),
    )
    .first();
  if (!data) return Response.json({ error: "Authentication required." }, { status: 401, headers });

  const runningOrders = data.runningOrders.toSorted(
    ({ edition: a }, { edition: b }) =>
      compare(a!.festival!.slug, b!.festival!.slug) || a!.year - b!.year,
  );
  return Response.json(
    {
      version: 1,
      exportedAt: new Date().toISOString(),
      account: { ...data, runningOrders },
    },
    {
      headers: {
        ...headers,
        "Content-Disposition": 'attachment; filename="loud-weekend-account-data.json"',
      },
    },
  );
}
