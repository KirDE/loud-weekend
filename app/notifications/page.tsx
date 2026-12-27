import { NotificationSettings } from "@/components/NotificationSettings";
import { getCatalog } from "@/lib/catalog/repository";
import { requestLanguage } from "@/lib/request-language";
import { alertCatalogue } from "@/lib/saved-alerts";
export const dynamic = "force-dynamic";
const title = {
  en: "Notification settings",
  de: "Benachrichtigungen",
  ru: "Настройки уведомлений",
};
export async function generateMetadata() {
  return { title: title[await requestLanguage()], alternates: { canonical: "/notifications/" } };
}
export default async function NotificationsPage() {
  return <NotificationSettings catalogue={alertCatalogue(await getCatalog())} />;
}
