import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { ArtistDetail } from "@/components/ArtistDetail";
import { StructuredData } from "@/components/StructuredData";
import { artistMetadata, joinedArtistPath, readArtistPage } from "@/lib/artist-page";
import { requestLanguage } from "@/lib/request-language";
import { artistMusicGroup } from "@/lib/seo";

export const dynamic = "force-dynamic";
export const dynamicParams = true;

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const [language, data] = await Promise.all([requestLanguage(), readArtistPage(slug)]);
  return data ? artistMetadata(data.artist, data.appearances, language) : {};
}

export default async function ArtistPage({ params }: Props) {
  const { slug } = await params;
  const data = await readArtistPage(slug);
  if (!data) {
    const path = await joinedArtistPath(slug);
    if (path) permanentRedirect(path);
    notFound();
  }
  return (
    <>
      <StructuredData data={artistMusicGroup(data.artist, data.appearances)} />
      <ArtistDetail
        artist={data.artist}
        appearances={data.appearances}
        pastAppearances={data.pastAppearances}
        legacySlugs={data.legacySlugs}
      />
    </>
  );
}
