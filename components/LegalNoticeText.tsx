"use client";

import type { Language } from "@/lib/language-preference";
import { legalLabels } from "@/lib/privacy-copy";
import type { LegalPage } from "@/lib/legal-notices";
import { useLanguage } from "./LanguageProvider";

type Section = { heading?: string; paragraphs: string[] };

/** Has all languages: the server cannot see a choice that only the local storage of a browser holds. */
export function LegalNoticeText({
  page,
  notices,
}: {
  page: LegalPage;
  notices: Record<Language, Section[]>;
}) {
  const { language } = useLanguage();
  return (
    <article className="siteInformation" lang={language}>
      <h1>{legalLabels[language][page]}</h1>
      {notices[language].map(({ heading, paragraphs }, index) => (
        <section key={index}>
          {heading && <h2>{heading}</h2>}
          {paragraphs.map((paragraph, position) => (
            <p key={position}>{paragraph}</p>
          ))}
        </section>
      ))}
    </article>
  );
}
