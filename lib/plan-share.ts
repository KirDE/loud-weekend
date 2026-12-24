import { SyncKind } from "@prisma/client";
import { hiddenEditionWhere } from "@/lib/catalog/new-edition";
import { db } from "@/lib/db";
import { storedSeasonAttendance } from "./catalog/season-attendance";
import { activePlanShare, shareableAttendance, sharesEverySeason } from "./plan-share-policy";

export async function readSharedPlan(slug: string, now = new Date()) {
  const link = await db.shareLink.findUnique({
    where: { slug },
    select: {
      slug: true,
      userId: true,
      expiresAt: true,
      document: { select: { userId: true, kind: true, payload: true, updatedAt: true } },
      user: {
        select: {
          documents: {
            where: { kind: SyncKind.SEASON_ATTENDANCE },
            select: { payload: true, updatedAt: true },
          },
        },
      },
    },
  });
  if (
    !link ||
    !activePlanShare(link, now) ||
    link.userId !== link.document.userId ||
    link.document.kind !== SyncKind.FESTIVAL_PLANS
  )
    return null;

  const projected = shareableAttendance(link.document.payload);
  const keys = Object.keys(projected);
  const festivals = keys.length
    ? await db.festival.findMany({
        where: { slug: { in: keys }, editions: { none: hiddenEditionWhere } },
        select: { slug: true },
      })
    : [];
  const [seasons] = sharesEverySeason(link.slug) ? link.user.documents : [];
  const { updatedAt } = link.document;
  return {
    kind: SyncKind.FESTIVAL_PLANS,
    payload: {
      attendance: Object.fromEntries(festivals.map(({ slug }) => [slug, projected[slug]])),
      seasonAttendance: storedSeasonAttendance(seasons?.payload),
    },
    updatedAt: seasons && seasons.updatedAt > updatedAt ? seasons.updatedAt : updatedAt,
  };
}
