"use client";
import Link from "./CatalogLink";
import { useMemo, useState } from "react";
import {
  festivalEnded,
  festivalOverlapsMonth,
  formatFestivalDateRange,
  monthIndex,
  parseFestivalDate,
} from "@/lib/festival-dates";
import { chosenFestival } from "@/lib/personal-calendar";
import type { CalendarFestival } from "@/lib/planner-payload";
import { calendarEligible, calendarFile } from "@/lib/planning";
import { FestivalLocationMap } from "./FestivalLocationMap";
import { useLanguage } from "./LanguageProvider";
import { useLocalPlanner } from "./LocalPlanner";
import { PlannerHeading } from "./PlannerHeading";
import { useToday } from "./Today";

const labels = {
  en: {
    months: [
      "January",
      "February",
      "March",
      "April",
      "May",
      "June",
      "July",
      "August",
      "September",
      "October",
      "November",
      "December",
    ],
    calendar: "Festival calendar",
    previous: "Previous month",
    next: "Next month",
    until: "Until",
    noDates: "No confirmed dates in this month yet.",
    noCalendarDates: "No confirmed festival dates yet.",
    download: "Download full festival calendar",
    map: "Festival map",
    mapHelp: "Open a marker to see festivals at that location.",
  },
  de: {
    months: [
      "Januar",
      "Februar",
      "März",
      "April",
      "Mai",
      "Juni",
      "Juli",
      "August",
      "September",
      "Oktober",
      "November",
      "Dezember",
    ],
    calendar: "Festivalkalender",
    previous: "Vorheriger Monat",
    next: "Nächster Monat",
    until: "Bis",
    noDates: "Für diesen Monat gibt es noch keine bestätigten Termine.",
    noCalendarDates: "Es gibt noch keine bestätigten Festivaltermine.",
    download: "Vollständigen Festivalkalender herunterladen",
    map: "Festivalkarte",
    mapHelp: "Öffne eine Markierung, um die Festivals an diesem Standort zu sehen.",
  },
  ru: {
    months: [
      "Январь",
      "Февраль",
      "Март",
      "Апрель",
      "Май",
      "Июнь",
      "Июль",
      "Август",
      "Сентябрь",
      "Октябрь",
      "Ноябрь",
      "Декабрь",
    ],
    calendar: "Календарь фестивалей",
    previous: "Предыдущий месяц",
    next: "Следующий месяц",
    until: "До",
    noDates: "На этот месяц пока нет подтверждённых дат.",
    noCalendarDates: "Подтверждённых дат фестивалей пока нет.",
    download: "Скачать полный календарь фестивалей",
    map: "Карта фестивалей",
    mapHelp: "Откройте метку, чтобы увидеть фестивали в этом месте.",
  },
};

/** The calendar and the map of all festivals. */
export function FestivalViews({ festivals }: { festivals: CalendarFestival[] }) {
  const { language, locale, t: translate } = useLanguage();
  const today = useToday();
  const planner = useLocalPlanner();
  const t = labels[language];
  const dated = useMemo(
    () =>
      festivals.filter(calendarEligible).sort((a, b) => a.startDate!.localeCompare(b.startDate!)),
    [festivals],
  );
  const [selectedMonth, setSelectedMonth] = useState<number | null>(null);
  // An ongoing festival opens the current month, not the past month in which it began.
  const next = dated.find((item) => !festivalEnded(item, today));
  const firstDate = parseFestivalDate(
    next && next.startDate! < today ? today : (next ?? dated.at(-1))?.startDate,
  );
  const firstMonth = firstDate ? monthIndex(firstDate) : 0;
  const activeMonth = selectedMonth ?? firstMonth;
  const year = Math.floor(activeMonth / 12);
  const month = activeMonth - year * 12;
  const monthStart = `${year}-${String(month + 1).padStart(2, "0")}-01`;
  const visible = dated.filter((f) => festivalOverlapsMonth(f, month + 1, year));
  return (
    <div className="plannerPage">
      <PlannerHeading view="calendar" />
      <section className="plannerView" aria-labelledby="festival-calendar-title">
        <div className="viewHeading">
          <h2 id="festival-calendar-title">{t.calendar}</h2>
          {firstDate && (
            <div className="monthNav">
              <button
                type="button"
                onClick={() => setSelectedMonth(activeMonth - 1)}
                aria-label={t.previous}
              >
                ←
              </button>
              <strong role="status" aria-live="polite" aria-atomic="true">
                {t.months[month]} {year}
              </strong>
              <button
                type="button"
                onClick={() => setSelectedMonth(activeMonth + 1)}
                aria-label={t.next}
              >
                →
              </button>
            </div>
          )}
        </div>
        {!visible.length && <p>{firstDate ? t.noDates : t.noCalendarDates}</p>}
        {!!visible.length && (
          <ul className="calendarGrid" role="list">
            {visible.map((f) => {
              const firstVisibleDate = f.startDate! < monthStart ? monthStart : f.startDate!;
              const own = chosenFestival(planner, f.slug, f.editionYear);
              const href = f.editionYear
                ? `/festivals/${f.slug}/${f.editionYear}/`
                : `/festivals/${f.slug}/`;
              return (
                <li key={href}>
                  <Link href={href}>
                    <time className={own ? "own" : undefined} dateTime={firstVisibleDate}>
                      {Number(firstVisibleDate.slice(8, 10))}
                    </time>
                    <span>
                      <strong>{f.name}</strong>
                      <small>
                        {formatFestivalDateRange(f, locale, t.noDates)} · {f.city || f.country}
                        {own && ` · ${translate("saved").replace(" ", "\u00a0")}`}
                      </small>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {!!dated.length && (
          <a
            className="outlineButton"
            href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(dated, language))}`}
            download="loud-weekend-festivals.ics"
          >
            {t.download}
          </a>
        )}
      </section>
      <section className="plannerView" aria-labelledby="festival-map-title">
        <h2 id="festival-map-title">{t.map}</h2>
        <p>{t.mapHelp}</p>
        <FestivalLocationMap festivals={festivals} optIn />
      </section>
    </div>
  );
}
