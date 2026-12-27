"use client";

import Link from "next/link";
import {
  artistDirectoryPath,
  OTHER_LETTERS,
  type ArtistDirectory as DirectoryData,
} from "@/lib/catalog/browse";
import { countedNoun, festivalNoun } from "@/lib/festival-count";
import { ArtistSearch } from "./CatalogueBrowse";
import { useLanguage } from "./LanguageProvider";

const copy = {
  en: { letters: "First letter", all: "All", pages: "Pages", previous: "Previous", next: "Next" },
  de: {
    letters: "Anfangsbuchstabe",
    all: "Alle",
    pages: "Seiten",
    previous: "Zurück",
    next: "Weiter",
  },
  ru: { letters: "Первая буква", all: "Все", pages: "Страницы", previous: "Назад", next: "Далее" },
};

export function ArtistDirectory({ data }: { data: DirectoryData }) {
  const { language, t } = useLanguage();
  const text = copy[language];
  const { query, letter, page, pages, total } = data;
  const link = (target: number, label: string) => (
    <Link href={artistDirectoryPath({ query, letter, page: target })}>{label}</Link>
  );
  return (
    <div className="directoryPage">
      <h1>{t("browseArtists")}</h1>
      <ArtistSearch query={query} />
      <nav className="letterNavigation" aria-label={text.letters}>
        <Link href="/artists/" aria-current={!query && !letter ? "page" : undefined}>
          {text.all}
        </Link>
        {data.letters.map((value) => (
          <Link
            key={value}
            href={artistDirectoryPath({ letter: value })}
            aria-current={value === letter ? "page" : undefined}
          >
            {value === OTHER_LETTERS ? "0–9 …" : value.toUpperCase()}
          </Link>
        ))}
      </nav>
      <p role="status">
        {total ? `${total} ${countedNoun(language, total, "artist")}` : t("browseNoArtists")}
      </p>
      <ul className="directoryList">
        {data.artists.map(({ name, slug, festivals }) => (
          <li key={slug}>
            <Link href={`/artists/${slug}/`} prefetch={false}>
              {name}
            </Link>
            {festivals > 0 && (
              <small>
                {festivals} {festivalNoun(language, festivals)}
              </small>
            )}
          </li>
        ))}
      </ul>
      {pages > 1 && (
        <nav className="directoryPager" aria-label={text.pages}>
          {page > 1 && link(page - 1, text.previous)}
          <span>
            {page} / {pages}
          </span>
          {page < pages && link(page + 1, text.next)}
        </nav>
      )}
    </div>
  );
}
