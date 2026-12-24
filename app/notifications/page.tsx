import { NotificationSettings } from "@/components/NotificationSettings";
import { getCatalog } from "@/lib/catalog/repository";
import { localizedAlternates } from "@/lib/seo";
export const dynamic = "force-dynamic";
export const metadata = {
  title: "Notification settings",
  alternates: { canonical: "/notifications/", languages: localizedAlternates("/notifications/") },
};
export default async function NotificationsPage() {
  const { festivals } = await getCatalog();
  return (
    <NotificationSettings festivals={festivals.map(({ slug, name }) => ({ id: slug, name }))} />
  );
}
