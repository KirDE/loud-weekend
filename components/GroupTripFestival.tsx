"use client";

import { formatFestivalDateRange } from "@/lib/festival-dates";
import type { GroupTripFestivalFacts } from "@/lib/group-trip-festivals";
import { ticketPresentation } from "@/lib/tickets";
import Link from "./CatalogLink";
import { useLanguage } from "./LanguageProvider";

export function GroupTripFestival({
  festival,
}: {
  festival: GroupTripFestivalFacts & { slug: string; name: string; year: number };
}) {
  const { t, locale } = useLanguage();
  const item = { ...festival, editionYear: festival.year };
  const tickets = ticketPresentation(item);
  const country = new Intl.DisplayNames([locale], { type: "region" }).of(festival.countryCode);
  return (
    <>
      <h3>
        <Link href={`/festivals/${festival.slug}/${festival.year}/`}>
          {festival.name} {festival.year}
        </Link>
      </h3>
      <p>
        {formatFestivalDateRange(item, locale, t("datesTba"), t("editionHiatus"))} ·{" "}
        {festival.city ? `${festival.city}, ${country}` : country}
      </p>
      <p>
        {t("tickets")}:{" "}
        {tickets.href ? (
          <a href={tickets.href} rel="noreferrer" target="_blank">
            {t(tickets.label)}
          </a>
        ) : (
          t(tickets.label)
        )}
      </p>
    </>
  );
}
