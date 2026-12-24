"use client";

import { editionOnHiatus } from "@/lib/edition-lifecycle";
import type { FestivalEdition } from "@/lib/domain/edition";
import { editionDateInterval } from "@/lib/festival-dates";
import { calendarEligible, calendarFile, isCalendarAttendance } from "@/lib/planning";
import { useLanguage } from "./LanguageProvider";
import { useLocalPlanner, type Attendance } from "./LocalPlanner";

const labels = {
  en: {
    local:
      "Saved in this browser. Exports include only Going or Maybe selections with published dates.",
    leftOut: "Left out of the season calendar:",
    attendance: "Attendance",
    none: "Not set",
    going: "Going",
    maybe: "Maybe",
    "not-going": "Not going",
    export: "Download season calendar (.ics)",
  },
  de: {
    local:
      "Lokal gespeichert. Der Export enthält nur „Dabei“ oder „Vielleicht“ mit veröffentlichten Terminen.",
    leftOut: "Nicht im Saisonkalender enthalten:",
    attendance: "Teilnahme",
    none: "Nicht ausgewählt",
    going: "Dabei",
    maybe: "Vielleicht",
    "not-going": "Nicht dabei",
    export: "Saisonkalender herunterladen (.ics)",
  },
  ru: {
    local:
      "План хранится в браузере. В экспорт входят «Пойду» и «Возможно» с опубликованными датами.",
    leftOut: "Не вошли в календарь сезона:",
    attendance: "Посещение",
    none: "Не выбрано",
    going: "Пойду",
    maybe: "Возможно",
    "not-going": "Не пойду",
    export: "Скачать календарь сезона (.ics)",
  },
} as const;

export function EditionAttendance({ item }: { item: FestivalEdition }) {
  const { language } = useLanguage();
  const t = labels[language];
  const planner = useLocalPlanner();
  const hiatus = editionOnHiatus(item);
  return (
    <label className="seasonAttendance">
      {t.attendance}
      <select
        aria-label={`${t.attendance}: ${item.name} ${item.editionYear}`}
        disabled={!planner.ready}
        value={planner.editionAttendance(item.slug, item.editionYear) ?? ""}
        onChange={({ target }) =>
          planner.setEditionAttendance(
            item.slug,
            item.editionYear,
            (target.value || undefined) as Attendance | undefined,
          )
        }
      >
        <option value="">{t.none}</option>
        <option value="going" disabled={hiatus}>
          {t.going}
        </option>
        <option value="maybe" disabled={hiatus}>
          {t.maybe}
        </option>
        <option value="not-going" disabled={hiatus}>
          {t["not-going"]}
        </option>
      </select>
    </label>
  );
}

export function SeasonCalendar({
  year,
  items,
}: {
  year: number;
  items: readonly FestivalEdition[];
}) {
  const { language, t: translate } = useLanguage();
  const t = labels[language];
  const planner = useLocalPlanner();
  const marked = items.filter(
    ({ slug }) => planner.ready && isCalendarAttendance(planner.editionAttendance(slug, year)),
  );
  const dated = marked.filter((item) => editionDateInterval(item) && calendarEligible(item));
  const leftOut = marked.filter((item) => !dated.includes(item));
  return (
    <div className="seasonCalendar">
      <p>{t.local}</p>
      {dated.length > 0 && (
        <a
          className="outlineButton"
          href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(dated, language))}`}
          download={`loud-weekend-${year}-plan.ics`}
        >
          {t.export}
        </a>
      )}
      {leftOut.length > 0 && (
        <>
          <p>{t.leftOut}</p>
          <ul>
            {leftOut.map((item) => (
              <li key={item.slug}>
                {item.name} — {translate(editionOnHiatus(item) ? "editionHiatus" : "datesTba")}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
