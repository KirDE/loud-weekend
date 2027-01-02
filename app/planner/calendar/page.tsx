import { FestivalViews } from "@/components/FestivalViews";
import { getCatalog } from "@/lib/catalog/repository";
import { calendarFestivals } from "@/lib/planner-payload";
import { plannerViews } from "@/lib/planner-views";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
const { path, title } = plannerViews.calendar;

export async function generateMetadata() {
  return {
    title: title[await requestLanguage()],
    robots: { index: false },
    alternates: { canonical: path },
  };
}

export default async function Calendar() {
  const { festivals } = await getCatalog();
  return <FestivalViews festivals={calendarFestivals(festivals)} />;
}
