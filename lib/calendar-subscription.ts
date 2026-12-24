import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient, SyncKind } from "@prisma/client";
import { storedSeasonAttendance } from "./catalog/season-attendance.ts";
import { readApprovedEditionLifecycleInSnapshot } from "./ingestion/edition-lifecycle-proposal-store.ts";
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

export async function issueCalendarKey(db: PrismaClient, userId: string) {
  const key = randomBytes(32).toString("base64url");
  // The feed covers every season. Only earlier releases still read `seasons`, after a rollback.
  const data = { keyDigest: digestKey(key), seasons: [legacyPlannerYear], createdAt: new Date() };
  await db.calendarSubscription.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  return key;
}

const isoDate = (date: Date | null) => date?.toISOString().slice(0, 10);

export async function readCalendarFeed(db: PrismaClient, key: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
  // Read authorization, synced choices, dates and lifecycle evidence from the same snapshot.
  return db.$transaction(
    async (tx) => {
      const subscription = await tx.calendarSubscription.findUnique({
        where: { keyDigest: digestKey(key) },
        select: { userId: true },
      });
      if (!subscription) return null;
      const documents = await tx.syncDocument.findMany({
        where: {
          userId: subscription.userId,
          kind: { in: ["FESTIVAL_PLANS", "SEASON_ATTENDANCE"] },
        },
        select: { kind: true, payload: true },
      });
      const synced = (kind: SyncKind) => documents.find((item) => item.kind === kind)?.payload;
      const choices = {
        attendance: shareableAttendance(synced("FESTIVAL_PLANS")),
        seasonAttendance: storedSeasonAttendance(synced("SEASON_ATTENDANCE")),
      };
      const slugs = [
        ...Object.keys(choices.attendance),
        ...Object.keys(choices.seasonAttendance).map((key) => key.slice(5)),
      ];
      if (!slugs.length) return calendarFile([]);

      const editions = await tx.festivalEdition.findMany({
        where: {
          recordState: "CURRENT",
          startDate: { not: null },
          festival: { slug: { in: slugs } },
        },
        select: {
          id: true,
          year: true,
          startDate: true,
          endDate: true,
          updatedAt: true,
          _count: { select: { lifecycleProposals: true } },
          festival: {
            select: {
              slug: true,
              name: true,
              city: true,
              country: true,
              officialUrl: true,
              updatedAt: true,
            },
          },
        },
        orderBy: [{ startDate: "asc" }, { id: "asc" }],
      });
      const events: Parameters<typeof calendarFile>[0][number][] = [];
      for (const edition of editions) {
        const { festival } = edition;
        if (!isCalendarAttendance(readEditionAttendance(choices, festival.slug, edition.year)))
          continue;
        const editionLifecycle = edition._count.lifecycleProposals
          ? await readApprovedEditionLifecycleInSnapshot(tx, edition.id)
          : null;
        const updatedAt =
          festival.updatedAt > edition.updatedAt ? festival.updatedAt : edition.updatedAt;
        events.push({
          slug: festival.slug,
          name: festival.name,
          city: festival.city ?? undefined,
          country: festival.country,
          officialUrl: festival.officialUrl,
          editionYear: edition.year,
          startDate: isoDate(edition.startDate),
          endDate: isoDate(edition.endDate),
          calendarId: edition.id,
          calendarUpdatedAt: updatedAt.toISOString(),
          editionLifecycle: editionLifecycle ?? undefined,
        });
      }
      return calendarFile(events);
    },
    { isolationLevel: "RepeatableRead" },
  );
}
