"use client";

import { useId } from "react";
import type { PublicArrivalFact } from "@/lib/domain/festival";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    title: "Venue and arrival",
    venue: "Festival venue",
    station: "Nearest station",
    shuttle: "Shuttles",
    railShuttle: "Shuttles from railway stations",
    parking: "Parking",
    camper: "Arriving at the campsite by vehicle",
    source: "Organizer’s information",
    checked: "Sources checked",
  },
  de: {
    title: "Veranstaltungsort und Anreise",
    venue: "Festivalgelände",
    station: "Nächster Bahnhof",
    shuttle: "Shuttles",
    railShuttle: "Shuttles ab Bahnhöfen",
    parking: "Parkplätze",
    camper: "Anreise zum Campingplatz mit Fahrzeug",
    source: "Informationen des Veranstalters",
    checked: "Quellen geprüft",
  },
  ru: {
    title: "Место проведения и проезд",
    venue: "Площадка фестиваля",
    station: "Ближайшая станция",
    shuttle: "Шаттлы",
    railShuttle: "Шаттлы от вокзалов",
    parking: "Парковка",
    camper: "Въезд в кемпинг на автомобиле",
    source: "Информация организатора",
    checked: "Источники проверены",
  },
} as const;

export function FestivalArrival({
  facts,
  compact = false,
}: {
  facts: readonly PublicArrivalFact[];
  compact?: boolean;
}) {
  const { language, locale } = useLanguage();
  const titleId = useId();
  if (!facts.length) return null;
  const t = labels[language];
  const formatDate = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });

  const content = (
    <dl>
      {facts.map((fact, index) => {
        const labelId = `${titleId}-fact-${index}`;
        const linkId = `${labelId}-source`;
        return (
          <div key={fact.kind}>
            <dt id={labelId}>
              <strong>{t[fact.kind]}</strong>
            </dt>
            <dd>
              {fact.description[language]}{" "}
              <a
                id={linkId}
                href={fact.sourceUrl}
                rel="noreferrer"
                aria-labelledby={`${linkId} ${labelId}`}
              >
                {t.source}
              </a>
              <small>
                {" "}
                · {t.checked}:{" "}
                <time dateTime={fact.checkedOn}>
                  {formatDate.format(new Date(fact.checkedOn + "T00:00:00Z"))}
                </time>
              </small>
            </dd>
          </div>
        );
      })}
    </dl>
  );
  return compact ? (
    content
  ) : (
    <section className="sourceNote" aria-labelledby={titleId}>
      <h2 id={titleId}>{t.title}</h2>
      {content}
    </section>
  );
}
