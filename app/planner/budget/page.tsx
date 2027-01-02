import { BudgetPage } from "@/components/TripBudget";
import { getCatalog } from "@/lib/catalog/repository";
import { budgetFestivals } from "@/lib/planner-payload";
import { plannerViews } from "@/lib/planner-views";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
const { path, title } = plannerViews.budget;

export async function generateMetadata() {
  return {
    title: title[await requestLanguage()],
    robots: { index: false },
    alternates: { canonical: path },
  };
}

export default async function Budget({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { edition } = await searchParams;
  const { festivals } = await getCatalog();
  return (
    <BudgetPage
      festivals={budgetFestivals(festivals)}
      edition={typeof edition === "string" ? edition : undefined}
    />
  );
}
