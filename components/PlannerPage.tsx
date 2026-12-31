"use client";

import Link from "./CatalogLink";
import { useRef, useState } from "react";
import { useLocalPlanner, type Attendance } from "./LocalPlanner";
import { PlannerHeading } from "./PlannerHeading";
import { PlannerReset } from "./PlannerReset";
import { AccountSyncPanel } from "./AccountSyncPanel";
import { SeasonNavigation } from "./SeasonNavigation";
import { calendarEligible, calendarFile } from "@/lib/planning";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { festivalDateInterval } from "@/lib/festival-dates";
import { festivalPlace } from "@/lib/festival-place";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { countedNoun } from "@/lib/festival-count";
import { personalCalendar } from "@/lib/personal-calendar";
import type { PlanFestival } from "@/lib/planner-payload";
import { plannerViews } from "@/lib/planner-views";
import { budgetKey, formatBudgetTotal } from "@/lib/trip-budget";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    empty: "Save festivals to see their dates, overlaps and costs here.",
    find: "Find festivals",
    noEdition: "No current edition",
    datesTba: "No confirmed dates yet",
    overlaps: "Overlaps with",
    budget: "Budget",
    attendance: "Attendance for",
    noStatus: "No status",
    going: "Going",
    maybe: "Maybe",
    notGoing: "Not going",
    remove: "Remove",
    add: "Add a festival",
    share: "Share plan",
    download: "Download calendar (.ics)",
    markHint:
      "Mark a festival Going or Maybe to check for overlaps and to download a calendar file.",
    undatedHint: "The calendar file leaves out festivals without confirmed dates.",
    season: "Plan a whole season",
    trips: "Group trips",
    alerts: "Alerts for my saved festivals",
  },
  de: {
    empty: "Speichere Festivals, um hier Termine, Überschneidungen und Kosten zu sehen.",
    find: "Festivals finden",
    noEdition: "Keine aktuelle Ausgabe",
    datesTba: "Termine offen",
    overlaps: "Überschneidet sich mit",
    budget: "Budget",
    attendance: "Teilnahme an",
    noStatus: "Kein Status",
    going: "Dabei",
    maybe: "Vielleicht",
    notGoing: "Nicht dabei",
    remove: "Entfernen",
    add: "Festival hinzufügen",
    share: "Plan teilen",
    download: "Kalender herunterladen (.ics)",
    markHint:
      "Wähle bei einem Festival „Dabei“ oder „Vielleicht“, um Überschneidungen zu sehen " +
      "und eine Kalenderdatei herunterzuladen.",
    undatedHint: "In der Kalenderdatei fehlen Festivals ohne bestätigte Termine.",
    season: "Eine ganze Saison planen",
    trips: "Gruppenreisen",
    alerts: "Benachrichtigungen zu meinen gespeicherten Festivals",
  },
  ru: {
    empty: "Сохраняйте фестивали, чтобы видеть здесь даты, пересечения и расходы.",
    find: "Найти фестивали",
    noEdition: "Нет текущего выпуска",
    datesTba: "Даты уточняются",
    overlaps: "Пересекается с",
    budget: "Бюджет",
    attendance: "Посещение",
    noStatus: "Без статуса",
    going: "Пойду",
    maybe: "Возможно",
    notGoing: "Не пойду",
    remove: "Удалить",
    add: "Добавить фестиваль",
    share: "Поделиться планом",
    download: "Скачать календарь (.ics)",
    markHint:
      "Выберите «Пойду» или «Возможно» у фестиваля, чтобы увидеть пересечения и скачать файл календаря.",
    undatedHint: "В файл календаря не входят фестивали без подтверждённых дат.",
    season: "Спланировать весь сезон",
    trips: "Групповые поездки",
    alerts: "Уведомления о моих сохранённых фестивалях",
  },
};

export function PlannerPage({
  festivals,
  years,
  alertsAvailable = false,
}: {
  festivals: PlanFestival[];
  years: readonly number[];
  alertsAvailable?: boolean;
}) {
  const { language, locale, t: translate } = useLanguage();
  const t = labels[language];
  const p = useLocalPlanner();
  const [syncBusy, setSyncBusy] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const plan = useRef<HTMLElement>(null);
  // By first day, then name. Rows that show no date come last.
  const firstDay = (f: PlanFestival) => (!editionOnHiatus(f) && f.startDate) || "9999";
  const planned = festivals
    .filter(
      (f) => p.favoriteFestivals.includes(f.slug) || p.editionAttendance(f.slug, f.editionYear),
    )
    .sort(
      (a, b) => firstDay(a).localeCompare(firstDay(b)) || a.name.localeCompare(b.name, language),
    );
  const seasons = [...new Set(planned.map((f) => f.editionYear))].sort(
    (a, b) => (a ?? Infinity) - (b ?? Infinity),
  );
  const { dated, undated, conflicts } = personalCalendar(planned, p.editionAttendance);
  const calendarYear = dated[0]?.editionYear;
  const calendarFilename =
    calendarYear && dated.every((festival) => festival.editionYear === calendarYear)
      ? `loud-weekend-${calendarYear}.ics`
      : "loud-weekend.ics";

  const days = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" });
  const weekdays = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });

  function dates(f: PlanFestival) {
    if (editionOnHiatus(f)) return <span className="status">{translate("editionHiatus")}</span>;
    const interval = calendarEligible(f) && festivalDateInterval(f);
    if (!interval) return t.datesTba;
    return (
      <>
        <strong>{days.formatRange(interval.start, interval.end)}</strong>{" "}
        {weekdays.formatRange(interval.start, interval.end)}
      </>
    );
  }

  function budgetLink({ slug, name, editionYear }: PlanFestival) {
    if (editionYear === undefined) return null;
    const key = budgetKey(slug, editionYear);
    const budget = p.tripBudgets[key];
    const total = budget && formatBudgetTotal(locale, budget);
    const label = total ? `${t.budget}: ${total}` : t.budget;
    return (
      <Link
        className="textLink"
        href={`${plannerViews.budget.path}?${new URLSearchParams({ edition: key })}`}
        aria-label={`${label}, ${name}`}
      >
        {label}
      </Link>
    );
  }

  function remove({ slug, editionYear }: PlanFestival) {
    // The row and its button disappear.
    plan.current?.focus({ preventScroll: true });
    if (p.favoriteFestivals.includes(slug)) p.toggleFestival(slug);
    if (p.editionAttendance(slug, editionYear))
      p.setEditionAttendance(slug, editionYear, undefined);
  }

  return (
    <div className="plannerPage">
      <PlannerHeading view="plan" />
      {p.ready && (
        <>
          <section
            ref={plan}
            className="planList"
            aria-label={plannerViews.plan.label[language]}
            tabIndex={-1}
          >
            {!planned.length && (
              <div className="lineupEmpty">
                <span>{t.empty}</span>
                <Link className="primaryButton" href="/">
                  {t.find}
                </Link>
              </div>
            )}
            {seasons.map((year) => {
              const items = planned.filter((f) => f.editionYear === year);
              return (
                <div key={year ?? ""}>
                  <h2>
                    {year ?? t.noEdition}{" "}
                    <small>
                      {items.length} {countedNoun(language, items.length, "savedFestival")}
                    </small>
                  </h2>
                  {items.map((f) => (
                    <article key={f.slug}>
                      <p className="planDates">{dates(f)}</p>
                      <div>
                        <h3>
                          <Link
                            href={
                              f.editionYear
                                ? `/festivals/${f.slug}/${f.editionYear}/`
                                : `/festivals/${f.slug}/`
                            }
                          >
                            {f.name}
                          </Link>
                        </h3>
                        <div aria-live="polite">
                          {conflicts.map(
                            ({ first, second, range }) =>
                              second === f && (
                                <p key={first.slug} className="risk">
                                  {t.overlaps} {first.name}:{" "}
                                  {days.formatRange(
                                    new Date(range.startDate),
                                    new Date(range.endDate),
                                  )}
                                </p>
                              ),
                          )}
                        </div>
                      </div>
                      <p className="planPlace">
                        <span>{festivalPlace(f, locale)}</span> {budgetLink(f)}
                      </p>
                      <div className="planActions">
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
                        <button
                          type="button"
                          aria-label={`${t.remove}: ${f.name}`}
                          onClick={() => remove(f)}
                        >
                          {t.remove}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              );
            })}
          </section>
          {!!planned.length && (
            <>
              <div className="choices">
                <Link className="primaryButton" href="/">
                  {t.add}
                </Link>
                <a className="outlineButton" href="#account-sync">
                  {t.share}
                </a>
                {!!dated.length && (
                  <a
                    className="outlineButton"
                    href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(dated, language))}`}
                    download={calendarFilename}
                  >
                    {t.download}
                  </a>
                )}
              </div>
              {!dated.length && !undated.length && <p>{t.markHint}</p>}
              {!!undated.length && <p>{t.undatedHint}</p>}
            </>
          )}
          <AccountSyncPanel disabled={resetOpen} onBusyChange={setSyncBusy} />
        </>
      )}
      <div className="planMore">
        <div>
          <Link className="textLink" href="/group-trips/">
            {t.trips}
          </Link>
          <Link className="textLink" href="/announcements/">
            {publicHistoryCopy[language].timeline}
          </Link>
          {alertsAvailable && (
            <Link className="textLink" href="/notifications/">
              {t.alerts}
            </Link>
          )}
        </div>
        {!!years.length && (
          <div>
            {t.season}: <SeasonNavigation years={years} />
          </div>
        )}
        <PlannerReset disabled={syncBusy} onOpenChange={setResetOpen} />
      </div>
    </div>
  );
}
