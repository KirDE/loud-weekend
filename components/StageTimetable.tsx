"use client";

import { useRef, useState } from "react";
import {
  assessPerformanceSelections,
  orderPerformanceSelections,
  runningOrderCalendar,
} from "@/lib/timetable-plan";
import { useTimetablePlan } from "./useTimetablePlan";
import { RunningOrderAccount } from "./RunningOrderAccount";
import type { TimetableEntry } from "@/lib/domain/festival";
import { useLanguage, type Language } from "./LanguageProvider";
import {
  festivalDay,
  findTimetableConflicts,
  groupTimetable,
  isRepeatedTimetableTime,
  timetableLocalDateTime,
} from "@/lib/timetables";
import { pluralForm } from "@/lib/festival-count";

const copy: Record<
  Language,
  {
    title: string;
    empty: string;
    archivedEmpty: string;
    performances: (count: number) => string;
    checked: string;
    conflict: string;
    cancelled: string;
    timezone: string;
    source: string;
  }
> = {
  en: {
    title: "Stage timetable",
    empty:
      "No verified timetable is published yet. Stages and local tim" +
      "es will appear after an official schedule is checked.",
    archivedEmpty: "No verified timetable is available for this archived edition.",
    performances: (count) =>
      `${count} verified ${pluralForm("en", count, { one: "performance", other: "performances" })}` +
      " · local festival time",
    checked: "Checked",
    conflict:
      "More than one artist is listed for the same stage and start time. Check the official timetable.",
    cancelled: "Cancelled",
    timezone: "Timezone",
    source: "Official timetable source ↗",
  },
  de: {
    title: "Bühnenplan",
    empty:
      "Noch kein bestätigter Zeitplan veröffentlicht. Bühnen und Or" +
      "tszeiten erscheinen nach Prüfung des offiziellen Plans.",
    archivedEmpty: "Für diese archivierte Ausgabe liegt kein bestätigter Zeitplan vor.",
    performances: (count) =>
      `${count} ${pluralForm("de", count, { one: "bestätigter Auftritt", other: "bestätigte Auftritte" })}` +
      " · Ortszeit des Festivals",
    checked: "Geprüft",
    conflict:
      "Mehrere Künstler sind zur selben Startzeit auf derselben Bühne eingetragen. Prüfe den offiziellen Bühnenplan.",
    cancelled: "Abgesagt",
    timezone: "Zeitzone",
    source: "Offizieller Zeitplan ↗",
  },
  ru: {
    title: "Расписание сцен",
    empty:
      "Подтверждённое расписание пока не опубликовано. Сцены и мест" +
      "ное время появятся после проверки официального расписания.",
    archivedEmpty: "Для этого архивного выпуска нет подтверждённого расписания.",
    performances: (count) => `Подтверждённых выступлений: ${count} · местное время фестиваля`,
    checked: "Проверено",
    conflict:
      "На одной сцене на одно время указано несколько артистов. Проверьте официальное расписание.",
    cancelled: "Отменено",
    timezone: "Часовой пояс",
    source: "Официальное расписание ↗",
  },
};

const filters = {
  en: {
    day: "Timetable day",
    stage: "Timetable stage",
    allDays: "All days",
    allStages: "All stages",
    empty: "No published slots match these filters.",
  },
  de: {
    day: "Tag im Bühnenplan",
    stage: "Bühne im Bühnenplan",
    allDays: "Alle Tage",
    allStages: "Alle Bühnen",
    empty: "Keine veröffentlichten Auftritte für diese Filter.",
  },
  ru: {
    day: "День в расписании",
    stage: "Сцена в расписании",
    allDays: "Все дни",
    allStages: "Все сцены",
    empty: "По этим фильтрам нет опубликованных выступлений.",
  },
};

const plannerCopy = {
  en: {
    title: "My running order",
    local: "This is the selection on this device.",
    add: "Save",
    remove: "Remove",
    toggle: "Save to running order",
    clear: "Clear running order",
    conflict: "Verified overlap",
    incomplete:
      "Some saved performances have no verified end time. Overlap could not be checked for those.",
    download: "Download running order (.ics)",
    calendarHint:
      "Calendar files include only scheduled sets with verified times and do not update automatically.",
    removeCancelled: "Remove cancelled performance",
    unavailable: "Some saved performances are no longer listed for this edition.",
    removeUnavailable: "Remove unlisted performances",
    storageFailed: "This browser could not save the running order.",
  },
  de: {
    title: "Mein Bühnenplan",
    local: "Dies ist die Auswahl auf diesem Gerät.",
    add: "Speichern",
    remove: "Entfernen",
    toggle: "Im Bühnenplan speichern",
    clear: "Bühnenplan leeren",
    conflict: "Bestätigte Überschneidung",
    incomplete:
      "Für einige gespeicherte Auftritte fehlt eine bestätigte Endzeit. Für diese ist keine Prüfung möglich.",
    download: "Bühnenplan herunterladen (.ics)",
    calendarHint:
      "Die Kalenderdatei enthält nur Auftritte mit bestätigten Zeiten und wird nicht automatisch aktualisiert.",
    removeCancelled: "Abgesagten Auftritt entfernen",
    unavailable: "Einige gespeicherte Auftritte sind für diese Ausgabe nicht mehr gelistet.",
    removeUnavailable: "Nicht gelistete Auftritte entfernen",
    storageFailed: "Dieser Browser konnte den Bühnenplan nicht speichern.",
  },
  ru: {
    title: "Моё расписание",
    local: "Это выбор на этом устройстве.",
    add: "Сохранить",
    remove: "Убрать",
    toggle: "Сохранить в расписание",
    clear: "Очистить расписание",
    conflict: "Подтверждённое пересечение",
    incomplete:
      "Для выступлений без подтверждённого времени окончания нельзя проверить пересечение.",
    download: "Скачать расписание (.ics)",
    calendarHint:
      "В файл входят только запланированные выступления с подтверждённым временем. Файл не обновляется автоматически.",
    removeCancelled: "Убрать отменённое выступление",
    unavailable: "Некоторые сохранённые выступления больше не указаны в расписании этого выпуска.",
    removeUnavailable: "Убрать выступления не из расписания",
    storageFailed: "Браузер не смог сохранить расписание.",
  },
};

function performanceTimes({ window, timeZone }: TimetableEntry) {
  if (!window) return { start: null, end: null, showOffsets: false };
  const start = timetableLocalDateTime(window.startsAt, timeZone);
  const end = timetableLocalDateTime(window.endsAt, timeZone);
  const showOffsets =
    start.offset !== end.offset ||
    isRepeatedTimetableTime(window.startsAt, timeZone, start) ||
    isRepeatedTimetableTime(window.endsAt, timeZone, end);
  return { start, end, showOffsets };
}

export function StageTimetable({
  entries,
  slug,
  year,
  archived = false,
}: {
  entries?: readonly TimetableEntry[];
  slug?: string;
  year?: number;
  archived?: boolean;
}) {
  const { language, locale } = useLanguage();
  const [selectedDay, setDate] = useState("");
  const [selectedStage, setStage] = useState("");
  const t = copy[language];
  const labels = filters[language];
  const planner = plannerCopy[language];
  const plan = useTimetablePlan(slug, year);
  const timetableHeading = useRef<HTMLHeadingElement>(null);
  const [cleaned, setCleaned] = useState(false);
  const removeSelections = (ids: string[]) => {
    if (!plan.remove(ids)) return;
    setCleaned(true);
    timetableHeading.current?.focus();
  };
  const selected = orderPerformanceSelections(
    (entries ?? []).filter(
      (entry) => entry.sourcePerformanceId && plan.selected.includes(entry.sourcePerformanceId),
    ),
  );
  const listedIds = new Set(selected.map(({ sourcePerformanceId }) => sourcePerformanceId));
  const unlisted = plan.selected.filter((id) => !listedIds.has(id));
  const storageAlert = plan.storageFailed && <p role="alert">{planner.storageFailed}</p>;
  const unlistedRecovery = unlisted.length > 0 && (
    <div>
      <p>{planner.unavailable}</p>
      <button type="button" onClick={() => removeSelections(unlisted)}>
        {planner.removeUnavailable}
      </button>
    </div>
  );
  // The section stays after the last unlisted choice is removed, because it holds the focus.
  if (!entries?.length && !unlisted.length && !cleaned) return null;
  if (!entries?.length)
    return (
      <section
        id="timetable"
        className="timetable timetableEmpty"
        aria-labelledby="stage-timetable-heading"
      >
        <div>
          <h2 id="stage-timetable-heading" ref={timetableHeading} tabIndex={-1}>
            {t.title}
          </h2>
          <span>{archived ? t.archivedEmpty : t.empty}</span>
          {storageAlert}
          {unlistedRecovery && (
            <section className="timetablePlan" aria-label={planner.title}>
              <h3>{planner.title}</h3>
              <p>{planner.local}</p>
              {unlistedRecovery}
            </section>
          )}
        </div>
      </section>
    );
  const { conflicts: overlaps, incomplete } = assessPerformanceSelections(selected);
  const calendar = slug && year ? runningOrderCalendar(selected, slug, year) : null;
  const dates = [...new Set(entries.map(festivalDay))].sort();
  const stages = [...new Set(entries.map(({ stage }) => stage))].sort((a, b) =>
    a.localeCompare(b, locale),
  );
  const dayFilter = dates.includes(selectedDay) ? selectedDay : "";
  const stageFilter = stages.includes(selectedStage) ? selectedStage : "";
  const matches = entries.filter(
    (entry) =>
      (!dayFilter || dayFilter === festivalDay(entry)) &&
      (!stageFilter || stageFilter === entry.stage),
  );
  const days = groupTimetable(matches);
  const dayLabels = (width: "long" | "short") => {
    const formatter = new Intl.DateTimeFormat(locale, {
      weekday: width,
      month: width,
      day: "numeric",
      timeZone: "UTC",
    });
    return (date: string) => formatter.format(new Date(`${date}T12:00:00Z`));
  };
  const dayLabel = dayLabels("long");
  // The time column of a set without an end time is too narrow for a long day name.
  const shortDayLabel = dayLabels("short");
  const conflicts = findTimetableConflicts(entries);
  const newestObservation = entries
    .map(({ observedAt }) => observedAt)
    .sort()
    .at(-1)!;
  return (
    <section
      id="timetable"
      className="timetable timetablePublished"
      aria-labelledby="stage-timetable-heading"
    >
      <div className="timetableHeader">
        <div>
          <h2 id="stage-timetable-heading" ref={timetableHeading} tabIndex={-1}>
            {t.title}
          </h2>
          <span>{t.performances(entries.length)}</span>
        </div>
        <span>
          {t.checked}{" "}
          {new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
            new Date(newestObservation),
          )}
        </span>
      </div>
      {conflicts.length > 0 && (
        <div className="timetableWarning" role="alert">
          {t.conflict}
        </div>
      )}
      <div className="timetableFilters">
        <label>
          {labels.day}
          <select value={dayFilter} onChange={(event) => setDate(event.target.value)}>
            <option value="">{labels.allDays}</option>
            {dates.map((date) => (
              <option key={date} value={date}>
                {dayLabel(date)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {labels.stage}
          <select value={stageFilter} onChange={(event) => setStage(event.target.value)}>
            <option value="">{labels.allStages}</option>
            {stages.map((stage) => (
              <option key={stage} value={stage}>
                {stage}
              </option>
            ))}
          </select>
        </label>
      </div>
      {storageAlert}
      {plan.selected.length > 0 && (
        <section className="timetablePlan" aria-label={planner.title}>
          <h3>{planner.title}</h3>
          <p>{planner.local}</p>
          {selected.length > 0 && (
            <ul>
              {selected.map((entry) => {
                const { start, showOffsets } = performanceTimes(entry);
                return (
                  <li key={entry.sourcePerformanceId}>
                    {entry.artist} · {entry.stage} · {dayLabel(entry.date)}{" "}
                    <time dateTime={entry.window?.startsAt ?? `${entry.date}T${entry.start}`}>
                      {entry.start}
                      {showOffsets && ` ${start?.offset}`}
                    </time>
                    {entry.status === "cancelled" && (
                      <>
                        {` · ${t.cancelled}`}{" "}
                        <button
                          type="button"
                          aria-label={`${planner.removeCancelled}: ${entry.artist}`}
                          onClick={() => removeSelections([entry.sourcePerformanceId!])}
                        >
                          {planner.remove}
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {unlistedRecovery}
          {overlaps.length > 0 && (
            <div role="status">
              {overlaps.map(([left, right]) => (
                <p key={`${left.sourcePerformanceId}|${right.sourcePerformanceId}`}>
                  {planner.conflict}: {left.artist} / {right.artist}
                </p>
              ))}
            </div>
          )}
          {incomplete && <p>{planner.incomplete}</p>}
          {calendar && (
            <>
              <p>
                <a
                  download={`${slug}-${year}-running-order.ics`}
                  href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendar)}`}
                >
                  {planner.download}
                </a>
              </p>
              <p>{planner.calendarHint}</p>
            </>
          )}
          <button type="button" onClick={plan.clear}>
            {planner.clear}
          </button>
        </section>
      )}
      {slug && year && entries.some((entry) => entry.sourcePerformanceId) && (
        <RunningOrderAccount
          key={`${slug}:${year}`}
          slug={slug}
          year={year}
          selected={plan.selected}
          replace={plan.replace}
        />
      )}
      {!matches.length && <p role="status">{labels.empty}</p>}
      {days.map((day) => (
        <section className="timetableDay" key={day.date}>
          <h3>
            <time dateTime={day.date}>{dayLabel(day.date)}</time>
          </h3>
          <div className="timetableStages">
            {day.stages.map((stage) => (
              <div className="timetableStage" key={stage.stage}>
                <h4>{stage.stage}</h4>
                <ol>
                  {stage.entries.map((entry) => {
                    const { start, end, showOffsets } = performanceTimes(entry);
                    const id = slug && year ? entry.sourcePerformanceId : undefined;
                    const saved = id ? plan.selected.includes(id) : false;
                    return (
                      <li
                        className={entry.status === "cancelled" ? "cancelled" : undefined}
                        key={
                          entry.sourcePerformanceId
                            ? `official:${entry.sourcePerformanceId}`
                            : `local:${entry.start}-${entry.artist}`
                        }
                      >
                        <span className="timetableSlotTime">
                          <time dateTime={entry.window?.startsAt ?? `${entry.date}T${entry.start}`}>
                            {entry.start}
                            {showOffsets && ` ${start?.offset}`}
                          </time>
                          {entry.date !== day.date && ` (${shortDayLabel(entry.date)})`}
                          {end && entry.window && (
                            <>
                              –
                              <time dateTime={entry.window.endsAt}>
                                {end.time}
                                {showOffsets && ` ${end.offset}`}
                                {end.date !== entry.date && ` (${dayLabel(end.date)})`}
                              </time>
                            </>
                          )}
                        </span>
                        <span>{entry.artist}</span>
                        {entry.status === "cancelled" && <em>{t.cancelled}</em>}
                        {id && (saved || entry.status === "scheduled") && (
                          <button
                            className="timetablePlanToggle"
                            type="button"
                            aria-pressed={saved}
                            aria-label={`${planner.toggle}: ${entry.artist}`}
                            onClick={() => plan.toggle(id)}
                          >
                            {saved ? planner.remove : planner.add}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </div>
            ))}
          </div>
        </section>
      ))}
      <footer>
        <span>
          {t.timezone}: {entries[0].timeZone}
        </span>
        <a href={entries[0].sourceUrl} target="_blank" rel="noreferrer">
          {t.source}
        </a>
      </footer>
    </section>
  );
}
