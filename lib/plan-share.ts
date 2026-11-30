import { SyncKind } from "@prisma/client";
import { db } from "@/lib/db";
import { activePlanShare, shareableAttendance } from "./plan-share-policy";

export async function readSharedPlan(slug: string, now = new Date()) {
  const link = await db.shareLink.findUnique({
    where: { slug },
    select: {
      slug: true,
      userId: true,
      expiresAt: true,
      document: { select: { userId: true, kind: true, payload: true, updatedAt: true } },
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
  const keys = Object.keys(projected).slice(0, 1000);
  const festivals = keys.length
    ? await db.festival.findMany({ where: { slug: { in: keys } }, select: { slug: true } })
    : [];
  return {
    kind: SyncKind.FESTIVAL_PLANS,
    payload: {
      attendance: Object.fromEntries(festivals.map(({ slug }) => [slug, projected[slug]])),
    },
    updatedAt: link.document.updatedAt,
  };
}
