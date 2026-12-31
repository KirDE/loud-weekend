"use client";

import Link from "./CatalogLink";
import { useState } from "react";
import type { Festival } from "@/lib/domain/festival";
import { useLocalPlanner, type Attendance } from "./LocalPlanner";
import { PlannerHeading } from "./PlannerHeading";
import { PlannerReset } from "./PlannerReset";
import { AccountSyncPanel } from "./AccountSyncPanel";
import { TripBudget } from "./TripBudget";
import { PersonalCalendar } from "./PersonalCalendar";
import { FestivalViews } from "./FestivalViews";
import { SeasonNavigation } from "./SeasonNavigation";
import { calendarEligible, calendarFile, isCalendarAttendance } from "@/lib/planning";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { countedNoun } from "@/lib/festival-count";
import { useLanguage, translate } from "./LanguageProvider";

const plannerLabels = {
  en: {
    eyebrow: "LOCAL TRIP PLANNER",
    intro:
      "Saved in this browser by default. Sign in below only if you want explicit cross-device sync.",
    alerts: "Alerts for my saved festivals",
    calendar: "PERSONAL CALENDAR",
    empty: "No festivals saved yet.",
    emptyHelp: "Open a festival and choose Save, Going, or Maybe.",
    datesTba: "No confirmed dates yet",
    noStatus: "No status",
    going: "Going",
    maybe: "Maybe",
    notGoing: "Not going",
    download: "Download calendar (.ics)",
    attendance: "Attendance for",
  },
  de: {
    eyebrow: "LOKALER REISEPLANER",
    intro:
      "Standardmäßig in diesem Browser gespeichert. Melde dich nur für eine geräteübergreifende Synchronisierung an.",
    alerts: "Benachrichtigungen zu meinen gespeicherten Festivals",
    calendar: "PERSÖNLICHER KALENDER",
    empty: "Noch keine Festivals gespeichert.",
    emptyHelp: "Öffne ein Festival und wähle Speichern, Dabei oder Vielleicht.",
    datesTba: "Termine offen",
    noStatus: "Kein Status",
    going: "Dabei",
    maybe: "Vielleicht",
    notGoing: "Nicht dabei",
    download: "Kalender herunterladen (.ics)",
    attendance: "Teilnahme an",
  },
  ru: {
    eyebrow: "ЛОКАЛЬНЫЙ ПЛАН ПОЕЗДКИ",
    intro:
      "По умолчанию данные сохраняются в этом браузере. Войдите только для синхронизации между устройствами.",
    alerts: "Уведомления о моих сохранённых фестивалях",
    calendar: "ЛИЧНЫЙ КАЛЕНДАРЬ",
    empty: "Фестивали ещё не сохранены.",
    emptyHelp: "Откройте фестиваль и выберите «Сохранить», «Пойду» или «Возможно».",
    datesTba: "Даты уточняются",
    noStatus: "Без статуса",
    going: "Пойду",
    maybe: "Возможно",
    notGoing: "Не пойду",
    download: "Скачать календарь (.ics)",
    attendance: "Посещение",
  },
};

export function PlannerPage({
  festivals,
  years,
  alertsAvailable = false,
}: {
  festivals: Festival[];
  years: readonly number[];
  alertsAvailable?: boolean;
}) {
  const { language } = useLanguage();
  const t = plannerLabels[language];
  const p = useLocalPlanner();
  const [syncBusy, setSyncBusy] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  // By first day, then name. Rows that show no date come last.
  const firstDay = (f: Festival) => (!editionOnHiatus(f) && f.startDate) || "9999";
  const planned = festivals
    .filter(
      (f) => p.favoriteFestivals.includes(f.slug) || p.editionAttendance(f.slug, f.editionYear),
    )
    .sort(
      (a, b) => firstDay(a).localeCompare(firstDay(b)) || a.name.localeCompare(b.name, language),
    );
  const dated = planned.filter(
    (festival) =>
      isCalendarAttendance(p.editionAttendance(festival.slug, festival.editionYear)) &&
      calendarEligible(festival),
  );
  const calendarYear = dated[0]?.editionYear;
  const calendarFilename =
    calendarYear && dated.every((festival) => festival.editionYear === calendarYear)
      ? `loud-weekend-${calendarYear}.ics`
      : "loud-weekend.ics";
  return (
    <div className="plannerPage">
      <FestivalViews festivals={festivals} />
      <div className="plannerHero">
        <div>
          <div className="eyebrow">{t.eyebrow}</div>
          <PlannerHeading view="plan" />
          <p>{t.intro}</p>
          <SeasonNavigation years={years} />
          <Link className="textLink" href="/group-trips/">
            {{ en: "Group trips", de: "Gruppenreisen", ru: "Групповые поездки" }[language]}
          </Link>
          {" · "}
          <Link className="textLink" href="/announcements/">
            {publicHistoryCopy[language].timeline}
          </Link>
          {alertsAvailable && (
            <>
              {" · "}
              <Link className="textLink" href="/notifications/">
                {t.alerts}
              </Link>
            </>
          )}
        </div>
        <PlannerReset disabled={syncBusy} onOpenChange={setResetOpen} />
      </div>
      {p.ready && (
        <>
          <AccountSyncPanel disabled={resetOpen} onBusyChange={setSyncBusy} />
          <TripBudget festivals={festivals} />
          <section className="plannerSection">
            <div className="sectionHeading">
              <div>
                <div className="eyebrow">{t.calendar}</div>
                <h2>
                  {planned.length} {countedNoun(language, planned.length, "savedFestival")}
                </h2>
              </div>
            </div>
            {!planned.length && (
              <div className="lineupEmpty">
                <strong>{t.empty}</strong>
                <span>{t.emptyHelp}</span>
              </div>
            )}
            <div className="planList">
              {planned.map((f) => (
                <article key={f.slug}>
                  <div>
                    <small>
                      {editionOnHiatus(f)
                        ? translate(language, "editionHiatus")
                        : f.startDate || t.datesTba}
                    </small>
                    <Link
                      href={
                        f.editionYear
                          ? `/festivals/${f.slug}/${f.editionYear}/`
                          : `/festivals/${f.slug}/`
                      }
                    >
                      <strong>{f.name}</strong>
                    </Link>
                    <span>
                      {f.city} · {f.countryCode}
                    </span>
                  </div>
                  <select
                    disabled={f.editionYear === undefined}
                    value={p.editionAttendance(f.slug, f.editionYear) ?? ""}
                    aria-label={`${t.attendance} ${f.name}`}
                    onChange={(e) =>
                      p.setEditionAttendance(
                        f.slug,
                        f.editionYear,
                        (e.target.value || undefined) as Attendance | undefined,
                      )
                    }
                  >
                    <option value="">{t.noStatus}</option>
                    <option value="going" disabled={editionOnHiatus(f)}>
                      {t.going}
                    </option>
                    <option value="maybe" disabled={editionOnHiatus(f)}>
                      {t.maybe}
                    </option>
                    <option value="not-going" disabled={editionOnHiatus(f)}>
                      {t.notGoing}
                    </option>
                  </select>
                </article>
              ))}
            </div>
            {!!dated.length && (
              <a
                className="outlineButton"
                href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(dated, language))}`}
                download={calendarFilename}
              >
                {t.download}
              </a>
            )}
          </section>
          <PersonalCalendar festivals={festivals} />
        </>
      )}
    </div>
  );
}
