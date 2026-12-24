import { notFound } from "next/navigation";
import { SharedPlanContent } from "@/components/PublicCatalogPages";
import { readSharedPlanFestivals } from "@/lib/catalog/shared-plan-festivals";
import { db } from "@/lib/db";
import { readSharedPlan } from "@/lib/plan-share";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function SharedPlan({ params }: { params: Promise<{ slug: string }> }) {
  const plan = await readSharedPlan((await params).slug);
  if (!plan) notFound();
  const { attendance } = plan.payload;
  const festivals = await readSharedPlanFestivals(db, Object.keys(attendance));
  return (
    <SharedPlanContent
      attendance={attendance}
      festivals={festivals}
      updatedAt={plan.updatedAt.toISOString()}
    />
  );
}
