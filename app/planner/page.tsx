import { PlannerPage } from "@/components/PlannerPage";
import { PlaylistReturn } from "@/components/PlaylistReturn";
import { getCatalog } from "@/lib/catalog/repository";
import { publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { notificationDeliveryReady } from "@/lib/notification-providers";
import { planFestivals } from "@/lib/planner-payload";
import { plannerViews } from "@/lib/planner-views";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
const { path, title } = plannerViews.plan;

export async function generateMetadata() {
  return { title: title[await requestLanguage()], alternates: { canonical: path } };
}

export default async function Planner({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { google } = await searchParams;
  const { festivals, editions } = await getCatalog();
  return (
    <>
      {typeof google === "string" && <PlaylistReturn google={google} />}
      <PlannerPage
        festivals={planFestivals(festivals)}
        years={seasonYears(publicSeasonEditions(editions))}
        alertsAvailable={notificationDeliveryReady()}
      />
    </>
  );
}
