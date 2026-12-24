"use client";

import Link from "next/link";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import type { EditionHistoryEntry } from "@/lib/catalog/public-history";
import { CollapsibleSection } from "./CollapsibleSection";
import { useLanguage } from "./LanguageProvider";
import { PublishedChanges } from "./PublishedChanges";

export function EditionHistory({
  entries,
  officialUrl,
}: {
  entries: EditionHistoryEntry[];
  officialUrl: string;
}) {
  const { language, locale } = useLanguage();
  const copy = publicHistoryCopy[language];
  const format = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "UTC",
  });
  return (
    <CollapsibleSection
      id="edition-history"
      title={copy.title}
      className="detailPage editionHistory"
    >
      {entries.length ? (
        <>
          <ol>
            {entries.map((entry, index) => (
              <li key={`${entry.publishedAt}:${index}`}>
                <time dateTime={entry.publishedAt}>
                  {format.format(new Date(entry.publishedAt))} UTC
                </time>
                <PublishedChanges {...entry} />
                {entry.sourceUrl && (
                  <p>
                    <a href={entry.sourceUrl} rel="noreferrer">
                      {copy.changeSource}
                    </a>
                  </p>
                )}
              </li>
            ))}
          </ol>
          <a href={officialUrl} rel="noreferrer">
            {copy.official}
          </a>
        </>
      ) : (
        <p>{copy.empty}</p>
      )}
      <p>
        <Link href={`/${language}/announcements/`}>{copy.timeline}</Link>
      </p>
    </CollapsibleSection>
  );
}
