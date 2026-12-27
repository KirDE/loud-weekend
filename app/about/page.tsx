import { SiteInformation } from "@/components/SiteInformation";
import { requestLanguage } from "@/lib/request-language";
import { informationMetadata } from "@/lib/site-information";

export async function generateMetadata() {
  return informationMetadata(await requestLanguage(), "about");
}

export default function Page() {
  return <SiteInformation page="about" />;
}
