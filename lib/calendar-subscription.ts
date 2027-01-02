import { createHash, randomBytes } from "node:crypto";
import { and } from "@prisma/orm-postgres/orm-client";
import { storedSeasonAttendance } from "./catalog/season-attendance.ts";
import type { Database } from "./database.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "./ingestion/edition-lifecycle-proposal-store.ts";
import { shareableAttendance } from "./plan-share-policy.ts";
import { legacyPlannerYear, readEditionAttendance } from "./planner-storage.ts";
import { calendarFile, isCalendarAttendance } from "./planning.ts";

export const calendarPrivateHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

const digestKey = (key: string) => createHash("sha256").update(key).digest("hex");

export async function issueCalendarKey(db: Database, userId: string) {
  const key = randomBytes(32).toString("base64url");
  // The feed covers every season. Only earlier releases still read `seasons`, after a rollback.
  const data = { keyDigest: digestKey(key), seasons: [legacyPlannerYear], createdAt: new Date() };
  await db.orm.public.CalendarSubscription.upsert({
    create: { userId, ...data },
    update: data,
    conflictOn: ["userId"],
  });
  return key;
}

export async function readCalendarFeed(db: Database, key: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
  // Read authorization, synced choices, dates and lifecycle evidence from the same snapshot.
  return db.transaction(
    async (tx) => {
      const { CalendarSubscription, FestivalEdition, SyncDocument } = tx.orm.public;
      const subscription = await CalendarSubscription.where({ keyDigest: digestKey(key) })
        .select("userId")
        .first();
      if (!subscription) return null;
      const documents = await SyncDocument.where({ userId: subscription.userId })
        .where((row) => row.kind.in(["FESTIVAL_PLANS", "SEASON_ATTENDANCE"]))
        .select("kind", "payload")
        .all();
      const synced = (kind: (typeof documents)[number]["kind"]) =>
        documents.find((item) => item.kind === kind)?.payload;
      const choices = {
        attendance: shareableAttendance(synced("FESTIVAL_PLANS")),
        seasonAttendance: storedSeasonAttendance(synced("SEASON_ATTENDANCE")),
      };
      const slugs = [
        ...Object.keys(choices.attendance),
        ...Object.keys(choices.seasonAttendance).map((key) => key.slice(5)),
      ];
      if (!slugs.length) return calendarFile([]);

      const editions = await FestivalEdition.where({ recordState: "CURRENT" })
        .where((edition) =>
          and(
            edition.startDate.isNotNull(),
            edition.festival.some((festival) => festival.slug.in(slugs)),
          ),
        )
        .orderBy([(edition) => edition.startDate.asc(), (edition) => edition.id.asc()])
        .select("id", "year", "startDate", "endDate", "updatedAt")
        .include("festival", (festival) =>
          festival.select("slug", "name", "city", "country", "officialUrl", "updatedAt"),
        )
        .all();
      const lifecycles = await readApprovedEditionLifecyclesInSnapshot(
        tx,
        editions.map(({ id }) => id),
      );
      const events: Parameters<typeof calendarFile>[0][number][] = [];
      for (const edition of editions) {
        const festival = edition.festival!;
        if (!isCalendarAttendance(readEditionAttendance(choices, festival.slug, edition.year)))
          continue;
        const updatedAt =
          festival.updatedAt > edition.updatedAt ? festival.updatedAt : edition.updatedAt;
        events.push({
          slug: festival.slug,
          name: festival.name,
          city: festival.city ?? undefined,
          country: festival.country,
          officialUrl: festival.officialUrl,
          editionYear: edition.year,
          startDate: edition.startDate ?? undefined,
          endDate: edition.endDate ?? undefined,
          calendarId: edition.id,
          calendarUpdatedAt: updatedAt.toISOString(),
          editionLifecycle: lifecycles.get(edition.id),
        });
      }
      return calendarFile(events);
    },
    { isolationLevel: "RepeatableRead" },
  );
}
