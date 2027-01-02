import { isHiddenEdition } from "@/lib/catalog/new-edition";
import { database } from "@/lib/database";
import { storedSeasonAttendance } from "./catalog/season-attendance";
import { activePlanShare, shareableAttendance, sharesEverySeason } from "./plan-share-policy";

export async function readSharedPlan(slug: string, now = new Date()) {
  const { Festival, ShareLink } = database.orm.public;
  const found = await ShareLink.where({ slug })
    .select("slug", "userId", "expiresAt")
    .include("document", (document) => document.select("userId", "kind", "payload", "updatedAt"))
    .include("user", (user) =>
      user.include("documents", (document) =>
        document.where({ kind: "SEASON_ATTENDANCE" }).select("payload", "updatedAt"),
      ),
    )
    .first();
  const link = found && { ...found, document: found.document! };
  if (
    !link ||
    !activePlanShare(link, now) ||
    link.userId !== link.document.userId ||
    link.document.kind !== "FESTIVAL_PLANS"
  )
    return null;

  const projected = shareableAttendance(link.document.payload);
  const keys = Object.keys(projected);
  const festivals = keys.length
    ? await Festival.where((festival) => festival.slug.in(keys))
        .where((festival) => festival.editions.none(isHiddenEdition))
        .select("slug")
        .all()
    : [];
  const [seasons] = sharesEverySeason(link.slug) ? link.user!.documents : [];
  const { updatedAt } = link.document;
  return {
    kind: "FESTIVAL_PLANS" as const,
    payload: {
      attendance: Object.fromEntries(festivals.map(({ slug }) => [slug, projected[slug]])),
      seasonAttendance: storedSeasonAttendance(seasons?.payload),
    },
    updatedAt: seasons && seasons.updatedAt > updatedAt ? seasons.updatedAt : updatedAt,
  };
}
