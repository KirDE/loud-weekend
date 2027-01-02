"use client";

import { Fragment, type ReactNode } from "react";
import type { LineupDayAppearance } from "@/lib/domain/festival";
import type { lineupDayGroups } from "@/lib/festival-lineup";
import { useLanguage } from "./LanguageProvider";

type LineupDays = ReturnType<typeof lineupDayGroups>;

/** Follows the name of an act that will not play. */
export function CancelledMark() {
  const { t } = useLanguage();
  return <> — {t("lineupDayCancelled")}</>;
}

function useDayLabel() {
  const { locale, t } = useLanguage();
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: "UTC" });
  return (date: string) =>
    date === "unassigned" ? t("lineupDayUnassigned") : format.format(new Date(`${date}T00:00:00Z`));
}

/** The whole bill (""), every day under its own date ("each"), or one day. A single day is already every day. */
export function LineupDaySelect({
  days,
  value,
  onChange,
}: {
  days: LineupDays;
  value: string;
  onChange: (day: string) => void;
}) {
  const { t } = useLanguage();
  const label = useDayLabel();
  return (
    <select
      aria-label={t("lineupDayFilter")}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{t("lineupDayAll")}</option>
      {days.length > 1 && <option value="each">{t("lineupByDay")}</option>}
      {days.map(({ date }) => (
        <option value={date} key={date}>
          {label(date)}
        </option>
      ))}
    </select>
  );
}

export function LineupByDay({
  days,
  bill,
}: {
  days: LineupDays;
  bill: (acts: readonly LineupDayAppearance[]) => ReactNode;
}) {
  const { t } = useLanguage();
  const label = useDayLabel();
  const sources = new Set(days.flatMap(({ acts }) => acts.flatMap((act) => act.sourceUrl ?? [])));
  return (
    <section aria-label={t("lineupByDay")}>
      <p className="lineupSource">
        {t("lineupDayHelp")}
        {[...sources].map((source) => (
          <Fragment key={source}>
            {" "}
            <a href={source}>{t("primarySource")}</a>
          </Fragment>
        ))}
      </p>
      {days.map(({ date, acts }) => (
        <section key={date}>
          <h3>{label(date)}</h3>
          {bill(acts)}
        </section>
      ))}
    </section>
  );
}
