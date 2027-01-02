import { notFound } from "next/navigation";
import { SharedPlanContent } from "@/components/PublicCatalogPages";
import { readSharedPlanFestivals } from "@/lib/catalog/shared-plan-festivals";
import { database } from "@/lib/database";
import { sharedPlanTitle } from "@/lib/plan-page-titles";
import { readSharedPlan } from "@/lib/plan-share";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
export async function generateMetadata() {
  return {
    title: sharedPlanTitle[await requestLanguage()],
    robots: { index: false, follow: false },
    referrer: "same-origin",
  };
}

export default async function SharedPlan({ params }: { params: Promise<{ slug: string }> }) {
  const plan = await readSharedPlan((await params).slug);
  if (!plan) notFound();
  const { attendance, seasonAttendance } = plan.payload;
  const festivals = await readSharedPlanFestivals(
    database,
    Object.keys(attendance),
    Object.keys(seasonAttendance),
  );
  return (
    <SharedPlanContent
      attendance={attendance}
      seasonAttendance={seasonAttendance}
      festivals={festivals}
      updatedAt={plan.updatedAt.toISOString()}
    />
  );
}
