import { FestivalGuide, festivalGuideMetadata } from "@/lib/festival-guide-page";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ topic: string }> };
export async function generateMetadata({ params }: Props) {
  return festivalGuideMetadata((await params).topic, await requestLanguage());
}
export default async function GuidePage({ params }: Props) {
  return <FestivalGuide topic={(await params).topic} />;
}
