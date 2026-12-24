import { NotificationSettings } from "@/components/NotificationSettings";
import { getCatalog } from "@/lib/catalog/repository";
import { alertCatalogue } from "@/lib/saved-alerts";
import { localizedAlternates } from "@/lib/seo";
export const dynamic = "force-dynamic";
export const metadata = {
  title: "Notification settings",
  alternates: { canonical: "/notifications/", languages: localizedAlternates("/notifications/") },
};
export default async function NotificationsPage() {
  return <NotificationSettings catalogue={alertCatalogue(await getCatalog())} />;
}
