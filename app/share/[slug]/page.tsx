import { notFound } from "next/navigation";
import { SharedPlanContent } from "@/components/PublicCatalogPages";
import { readSharedPlan } from "@/lib/plan-share";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function SharedPlan({ params }: { params: Promise<{ slug: string }> }) {
  const plan = await readSharedPlan((await params).slug);
  if (!plan) notFound();
  return (
    <SharedPlanContent
      attendance={plan.payload.attendance}
      updatedAt={plan.updatedAt.toISOString()}
    />
  );
}
