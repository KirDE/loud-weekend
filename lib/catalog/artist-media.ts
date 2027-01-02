import type { Database } from "../database.ts";
import type { ArtistMedia } from "../domain/artist.ts";

/** The picture and the Wikipedia texts of one artist page. */
export async function readArtistMedia(
  slug: string,
  database?: Database,
): Promise<ArtistMedia | undefined> {
  const { orm } = database ?? (await import("../database.ts")).database;
  const artist = await orm.public.Artist.where({ slug })
    // A joined record can hold media from before the complaint about the other record.
    .where((row) => row.mediaWithheldReason.isNull())
    .select("id")
    .include("picture")
    .include("texts")
    .first();
  if (!artist?.picture && !artist?.texts.length) return;
  const { picture, texts } = artist;
  return {
    picture: picture && {
      url: `/api/artist-pictures/${picture.assetHash}.webp`,
      width: picture.width,
      height: picture.height,
      author: picture.author,
      license: picture.license,
      licenseUrl: picture.licenseUrl,
      sourceUrl: picture.sourceUrl,
    },
    texts: Object.fromEntries(
      texts.map(({ language, text, title, revisionId }) => {
        const query = new URLSearchParams({ title, oldid: String(revisionId) });
        const host = `${language}.wikipedia.org`;
        const sourceUrl = `https://${host}/w/index.php?${query}`;
        return [language, { text, title, sourceUrl }];
      }),
    ),
  };
}
