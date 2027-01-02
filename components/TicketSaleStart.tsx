"use client";

import type { PublicSaleStart } from "@/lib/catalog/sale-start";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    opens: "Ticket sale starts on",
    local: "local time",
    source: "Official source",
    checked: "checked on",
  },
  de: {
    opens: "Der Vorverkauf startet am",
    local: "Ortszeit",
    source: "Offizielle Quelle",
    checked: "geprüft am",
  },
  ru: {
    opens: "Начало продажи билетов:",
    local: "местное время",
    source: "Официальный источник",
    checked: "проверено",
  },
};

export function TicketSaleStart({ value }: { value?: PublicSaleStart }) {
  const { language, locale } = useLanguage();
  if (!value) return null;
  const copy = labels[language];
  const { opensOn, opensAt, sourceUrl, checkedOn } = value;
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" });
  const day = (date: string) => format.format(new Date(`${date}T00:00:00Z`));
  return (
    <p className="ticketSaleStart">
      <strong>
        {copy.opens}{" "}
        <time dateTime={opensAt ? `${opensOn}T${opensAt}` : opensOn}>
          {day(opensOn)}
          {opensAt && `, ${opensAt}`}
        </time>
        {opensAt && ` (${copy.local})`}
      </strong>{" "}
      <a href={sourceUrl} target="_blank" rel="noreferrer">
        {copy.source}
      </a>
      , {copy.checked} <time dateTime={checkedOn}>{day(checkedOn)}</time>
    </p>
  );
}
