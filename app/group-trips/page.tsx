import { GroupTrips } from "@/components/GroupTrips";
import { groupTripsTitle } from "@/lib/plan-page-titles";
import { requestLanguage } from "@/lib/request-language";

export async function generateMetadata() {
  return {
    title: groupTripsTitle[await requestLanguage()],
    robots: { index: false, follow: false },
  };
}

export default function GroupTripPage() {
  return <GroupTrips />;
}
