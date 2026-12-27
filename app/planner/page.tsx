import { PlannerPage } from "@/components/PlannerPage";
import { getCatalog } from "@/lib/catalog/repository";
import { publicSeasonEditions, seasonYears } from "@/lib/catalog/seasons";
import { notificationDeliveryReady } from "@/lib/notification-providers";
import { requestLanguage } from "@/lib/request-language";
export const dynamic = "force-dynamic";
const title = {
  en: "My festival plan",
  de: "Mein Festivalplan",
  ru: "Мой фестивальный план",
};
export async function generateMetadata() {
  return { title: title[await requestLanguage()], alternates: { canonical: "/planner/" } };
}
export default async function Planner() {
  const { festivals, editions, artists, discoveryLineups } = await getCatalog();
  return (
    <PlannerPage
      festivals={festivals}
      years={seasonYears(publicSeasonEditions(editions))}
      catalogueArtists={artists.map(({ name, slug }) => ({ name, slug }))}
      lineups={discoveryLineups}
      alertsAvailable={notificationDeliveryReady()}
    />
  );
}
