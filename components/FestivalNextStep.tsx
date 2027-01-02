"use client";

import type { Festival } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { festivalDateInterval } from "@/lib/festival-dates";
import { hasAnnouncedLineup } from "@/lib/festival-lineup";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    dates: "The dates are not confirmed yet.",
    acts: "No acts are listed yet.",
    datesAndActs: "Dates and acts are not confirmed yet.",
    alerts: {
      dates: "Save the festival and turn on alerts to hear when they are.",
      acts: "Save the festival and turn on alerts to hear about the first names.",
      datesAndActs: "Save the festival and turn on alerts to hear about them.",
    },
    save: "Save the festival to find it again in your plan.",
  },
  de: {
    dates: "Die Termine sind noch nicht bestätigt.",
    acts: "Noch sind keine Acts gelistet.",
    datesAndActs: "Termine und Acts sind noch nicht bestätigt.",
    alerts: {
      dates: "Speichere das Festival und schalte Benachrichtigungen ein, um davon zu erfahren.",
      acts:
        "Speichere das Festival und schalte Benachrichtigungen ein, " +
        "um von den ersten Namen zu erfahren.",
      datesAndActs:
        "Speichere das Festival und schalte Benachrichtigungen ein, um davon zu erfahren.",
    },
    save: "Speichere das Festival, um es in deinem Plan wiederzufinden.",
  },
  ru: {
    dates: "Даты пока не подтверждены.",
    acts: "Артисты пока не указаны.",
    datesAndActs: "Даты и артисты пока не подтверждены.",
    alerts: {
      dates: "Сохраните фестиваль и включите уведомления, чтобы узнать о них.",
      acts: "Сохраните фестиваль и включите уведомления, чтобы узнать о первых именах.",
      datesAndActs: "Сохраните фестиваль и включите уведомления, чтобы узнать о них.",
    },
    save: "Сохраните фестиваль, чтобы найти его в своём плане.",
  },
};

type Facts = Pick<Festival, "slug" | "officialUrl"> &
  Partial<Pick<Festival, "editionYear" | "editionLifecycle" | "startDate" | "endDate">> & {
    headliners: readonly string[];
    lineup: readonly string[];
  };

/** What an open edition lacks. Alerts report both facts, but no alert reports the end of a pause. */
export function missingFacts(item: Facts) {
  if (editionOnHiatus(item)) return undefined;
  const acts = !hasAnnouncedLineup(item);
  if (!festivalDateInterval(item)) return acts ? "datesAndActs" : "dates";
  return acts ? "acts" : undefined;
}

export function FestivalNextStep({
  item,
  alertsAvailable,
}: {
  item: Facts;
  alertsAvailable: boolean;
}) {
  const { language } = useLanguage();
  const t = labels[language];
  const missing = missingFacts(item);
  if (!missing) return editionOnHiatus(item) ? <p>{t.save}</p> : null;
  return (
    <p>
      {t[missing]} {alertsAvailable ? t.alerts[missing] : t.save}
    </p>
  );
}
