"use client";

import type { ArtistMedia } from "@/lib/domain/artist";
import type { Language } from "@/lib/language-preference";
import { useLanguage } from "./LanguageProvider";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
const textLicense = "https://creativecommons.org/licenses/by-sa/4.0/";
const copy = {
  en: {
    photo: (artist: string) => `Photo: ${artist}`,
    by: "Photo:",
    resized: "resized",
    from: "From the Wikipedia article",
    shortened: "shortened",
    english: "Text in English.",
  },
  de: {
    photo: (artist: string) => `Foto: ${artist}`,
    by: "Foto:",
    resized: "verkleinert",
    from: "Aus dem Wikipedia-Artikel",
    shortened: "gekürzt",
    english: "Text auf Englisch.",
  },
  ru: {
    photo: (artist: string) => `Фото: ${artist}`,
    by: "Фото:",
    resized: "уменьшено",
    from: "Из статьи Википедии",
    shortened: "сокращено",
    english: "Текст на английском.",
  },
};

function SourceLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** The picture with everything that its licence asks us to name. */
export function ArtistPicture({
  picture,
  artist,
}: {
  picture: NonNullable<ArtistMedia["picture"]>;
  artist: string;
}) {
  const t = copy[useLanguage().language];
  const { url, width, height, author, license, licenseUrl, sourceUrl } = picture;
  return (
    <figure className="artistPicture">
      <img src={basePath + url} alt={t.photo(artist)} width={width} height={height} />
      <figcaption>
        {t.by} {author && `${author}, `}
        {licenseUrl ? <SourceLink href={licenseUrl}>{license}</SourceLink> : license},{" "}
        <SourceLink href={sourceUrl}>Wikimedia Commons</SourceLink>, {t.resized}
      </figcaption>
    </figure>
  );
}

/** Wikipedia in the page language, else the text of the editors, else the English Wikipedia. */
export function ArtistText({
  texts = {},
  biography,
}: {
  texts?: ArtistMedia["texts"];
  biography?: string;
}) {
  const { language } = useLanguage();
  const t = copy[language];
  const shown: Language = texts[language] || biography ? language : "en";
  const article = texts[shown];
  if (!article) return biography ? <p>{biography}</p> : null;
  return (
    <>
      <p lang={shown}>{article.text}</p>
      <p className="artistTextSource">
        <small>
          {shown !== language && `${t.english} `}
          {t.from} <SourceLink href={article.sourceUrl}>{article.title}</SourceLink>,{" "}
          <SourceLink href={textLicense}>CC BY-SA 4.0</SourceLink>, {t.shortened}
        </small>
      </p>
    </>
  );
}
