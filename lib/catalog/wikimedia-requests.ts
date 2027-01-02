import sharp from "sharp";
import type { Language } from "../language-preference.ts";
import type { MediaSources } from "./artist-media-job.ts";

const pictureWidth = 640;
const smallestWidth = 240;
const maxDownloadBytes = 20 * 1024 * 1024;

/** Scales a downloaded picture for the artist page. Metadata such as the place of the photo is left out. */
export async function scalePicture(bytes: Uint8Array) {
  const { data, info } = await sharp(bytes)
    .rotate()
    .resize({ width: pictureWidth, height: pictureWidth, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  return width < smallestWidth ? null : { bytes: data, width, height };
}

/** The requests to the public interfaces of Wikimedia. `send` repeats a request after an outage. */
export function wikimediaRequests(
  send: (url: string) => Promise<Response>,
): Omit<MediaSources, "fetchMusicBrainz" | "fetchWikidata"> {
  const ask = async (host: string, parameters: Record<string, string>) => {
    const query = new URLSearchParams({ ...parameters, format: "json", formatversion: "2" });
    return (await send(`https://${host}/w/api.php?${query}`)).json();
  };
  const wikipedia = (language: Language) => `${language}.wikipedia.org`;
  return {
    fetchCommonsFile: (name) =>
      ask("commons.wikimedia.org", {
        action: "query",
        titles: `File:${name}`,
        redirects: "1",
        prop: "imageinfo",
        iiprop: "url|mime|sha1|timestamp|extmetadata",
        // A width that Wikimedia keeps ready.
        iiurlwidth: "960",
        iiextmetadatalanguage: "en",
      }),
    copyPicture: async (url) => {
      const response = await send(url);
      if (Number(response.headers.get("content-length")) > maxDownloadBytes) {
        await response.body?.cancel();
        return null;
      }
      return scalePicture(await response.bytes());
    },
    fetchArticle: (language, title) =>
      ask(wikipedia(language), {
        action: "query",
        titles: title,
        redirects: "1",
        prop: "revisions|pageprops|flagged",
        rvprop: "ids|timestamp|tags|flagged",
        rvlimit: "30",
        ppprop: "wikibase_item|disambiguation",
      }),
    fetchIntroduction: (language, revision) =>
      ask(wikipedia(language), {
        action: "parse",
        oldid: String(revision),
        prop: "text",
        section: "0",
        disableeditsection: "1",
        disablelimitreport: "1",
      }),
  };
}
