"use client";

import { useLanguage } from "./LanguageProvider";

const labels = { en: "On this page", de: "Auf dieser Seite", ru: "На этой странице" };

/** Links to the sections of a long page. One section alone needs no navigation. */
export function PageSections({ sections }: { sections: { id: string; label: string }[] }) {
  const { language } = useLanguage();
  if (sections.length < 2) return null;
  return (
    <nav className="pageSections" aria-label={labels[language]}>
      {sections.map(({ id, label }) => (
        <a key={id} href={`#${id}`}>
          {label}
        </a>
      ))}
    </nav>
  );
}
