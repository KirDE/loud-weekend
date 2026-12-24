"use client";

import type { EditionHistoryEntry } from "@/lib/catalog/public-history";
import type { PublishedChange } from "@/lib/catalog/public-history-changes";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { useLanguage } from "./LanguageProvider";

export function PublishedChanges({ categories, changes }: EditionHistoryEntry) {
  const { language, locale, t } = useLanguage();
  const copy = publicHistoryCopy[language];
  const statuses = copy.editionStatuses;
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" });
  const date = (value: string | null) =>
    value ? dateFormat.format(new Date(value)) : copy.unknownDate;
  const tickets = {
    available: copy.ticketsAvailable,
    low: t("ticketsLow"),
    not_on_sale: t("ticketsNotOnSale"),
    sold_out: t("ticketsSoldOut"),
    day_tickets_only: t("ticketsDayOnly"),
    sales_ended: t("ticketsSalesEnded"),
    free: t("ticketsFree"),
    unavailable: t("ticketsUnavailable"),
    unknown: t("ticketsUnknown"),
  };
  const describe = (change: PublishedChange) => {
    switch (change.field) {
      case "startDate":
      case "endDate":
        return `${copy[change.field]}: ${date(change.before)} → ${date(change.after)}`;
      case "ticketStatus":
        return `${copy.ticketStatus}: ${tickets[change.before]} → ${tickets[change.after]}`;
      case "status":
        return `${copy.editionStatus}: ${statuses[change.before]} → ${statuses[change.after]}`;
      case "ticketsUrl":
        return copy.ticketsUrl;
      default:
        return `${copy[change.field]}: ${change.acts.join(" · ")}`;
    }
  };
  return categories
    .flatMap((category) => changes?.[category]?.map(describe) ?? copy[category])
    .map((text) => <p key={text}>{text}</p>);
}
