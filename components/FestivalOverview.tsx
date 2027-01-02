"use client";

import { Fragment } from "react";
import type { PublicFestivalOverview } from "@/lib/catalog/festival-overviews";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: { title: "About this festival", source: "Official source", checked: "Sources reviewed" },
  de: { title: "Über dieses Festival", source: "Offizielle Quelle", checked: "Quellen geprüft" },
  ru: { title: "О фестивале", source: "Официальный источник", checked: "Источники проверены" },
};

export function FestivalOverview({ overview }: { overview?: PublicFestivalOverview }) {
  const { language, locale } = useLanguage();
  if (!overview) return null;
  const copy = labels[language];
  const date = new Date(`${overview.checkedOn}T00:00:00Z`);
  return (
    <section className="sourceNote" aria-labelledby="festival-overview-title">
      <h2 id="festival-overview-title">{copy.title}</h2>
      <p>{overview.summary[language]}</p>
      <p>
        <small>
          {copy.checked}:{" "}
          <time dateTime={overview.checkedOn}>
            {new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(date)}
          </time>
          {overview.sources.map((source) => (
            <Fragment key={source}>
              {" "}
              ·{" "}
              <a href={source} rel="noreferrer">
                {copy.source}: {new URL(source).hostname}
              </a>
            </Fragment>
          ))}
        </small>
      </p>
    </section>
  );
}
