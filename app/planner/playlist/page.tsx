import { PlaylistPage } from "@/components/PlaylistBuilder";
import { getCatalog } from "@/lib/catalog/repository";
import { playlistCatalogue } from "@/lib/planner-payload";
import { plannerViews } from "@/lib/planner-views";
import { requestLanguage } from "@/lib/request-language";

export const dynamic = "force-dynamic";
const { path, title } = plannerViews.playlist;

export async function generateMetadata() {
  return {
    title: title[await requestLanguage()],
    robots: { index: false },
    alternates: { canonical: path },
  };
}

export default async function Playlist() {
  return <PlaylistPage catalogue={playlistCatalogue(await getCatalog())} />;
}
