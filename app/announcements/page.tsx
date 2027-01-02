import type { Metadata } from "next";
import { AnnouncementsTimeline } from "@/components/AnnouncementsTimeline";
import { database } from "@/lib/database";
import { announcementsFeedUrl } from "@/lib/catalog/announcements-feed";
import { announcementFilters, readPublicAnnouncements } from "@/lib/catalog/public-history";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { requestLanguage } from "@/lib/request-language";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const query = await searchParams;
  const copy = publicHistoryCopy[await requestLanguage()];
  return {
    title: copy.timeline,
    description: copy.intro,
    alternates: {
      canonical: "/announcements/",
      types: { "application/atom+xml": announcementsFeedUrl },
    },
    robots: Object.keys(query).length
      ? { index: false, follow: true }
      : { index: true, follow: true },
  };
}

export default async function AnnouncementsPage({ searchParams }: Props) {
  const filters = announcementFilters(await searchParams);
  const timeline = await readPublicAnnouncements(database, filters);
  return <AnnouncementsTimeline key={JSON.stringify(filters)} filters={filters} {...timeline} />;
}
