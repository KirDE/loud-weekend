"use client";

import Link from "next/link";
import { useMemo } from "react";
import type { Festival } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { leadingNames } from "@/lib/festival-count";
import { festivalEnded, shortFestivalDates } from "@/lib/festival-dates";
import { announcedArtists, lineupPresentation } from "@/lib/festival-lineup";
import { festivalPlace } from "@/lib/festival-place";
import { ticketStateLabel } from "@/lib/tickets";
import { FestivalLogo } from "./FestivalLogo";
import { useLanguage } from "./LanguageProvider";
import { FavoriteButton } from "./LocalPlanner";
import { useToday } from "./Today";

// Only a state that needs attention stands out.
const ticketTones: Partial<Record<NonNullable<ReturnType<typeof ticketStateLabel>>, string>> = {
  ticketsLow: "status partial",
  ticketsSoldOut: "status soldOut",
  ticketsDayOnly: "status soldOut",
  ticketsNotConfirmed: "unconfirmed",
};

/** Answers when, where, who plays and whether there are tickets. A badge marks only an unusual state. */
export function FestivalCard({
  item,
  distance,
  matchedArtists,
  compared,
  compareDisabled,
  onCompare,
}: {
  item: Festival;
  distance?: string;
  /** The chosen artists who play here, while the list is filtered by artists. */
  matchedArtists?: string[];
  compared: boolean;
  compareDisabled: boolean;
  onCompare: () => void;
}) {
  const { language, locale, t } = useLanguage();
  const today = useToday();
  const { dates, place } = useMemo(
    () => ({ dates: shortFestivalDates(item, locale), place: festivalPlace(item, locale) }),
    [item, locale],
  );
  const hiatus = editionOnHiatus(item);
  const ended = festivalEnded(item, today);
  const acts = announcedArtists(item);
  const lineup = lineupPresentation(item);
  const tickets = ended ? undefined : ticketStateLabel(item);
  return (
    <article className="festivalCard">
      <Link href={`/festivals/${item.slug}/`}>
        {item.hasLogo && (
          <FestivalLogo slug={item.slug} name={item.name} hasLogo language={language} />
        )}
        <div className="date">
          {dates ? (
            <>
              {dates.days} <small>{dates.details}</small>
            </>
          ) : (
            !hiatus && <small>{t("datesTba")}</small>
          )}
          {hiatus && <span className="status">{t("editionHiatus")}</span>}
          {ended && <span className="status">{t("editionEnded")}</span>}
          {item.sourceDeprecated && <span className="status">{t("sourceDeprecated")}</span>}
        </div>
        <h2>{item.name}</h2>
        <div className="location">
          {place}
          {distance && <div>{distance}</div>}
        </div>
        {matchedArtists && (
          <p className="artistMatchSummary">
            {t("artistMatchSummary", { count: matchedArtists.length })}: {matchedArtists.join(", ")}
          </p>
        )}
        {!hiatus && (
          <p className={acts.length ? "artists" : "artists unconfirmed"}>
            {acts.length ? leadingNames(language, acts) : t(lineup.label)}
            {!ended && lineup.tone === "confirmed" && (
              <>
                {" "}
                <span className="status confirmed">{t(lineup.label)}</span>
              </>
            )}
          </p>
        )}
      </Link>
      <div className="cardFoot">
        {tickets && <b className={ticketTones[tickets]}>{t(tickets)}</b>}
        <div className="cardActions">
          <button
            type="button"
            className="compareButton"
            aria-pressed={compared}
            aria-label={t("compareFestival", { festival: item.name })}
            onClick={onCompare}
            disabled={compareDisabled}
          >
            {compared && <span aria-hidden="true">✓ </span>}
            {t("compare")}
          </button>
          <FavoriteButton value={item.slug} name={item.name} />
        </div>
      </div>
    </article>
  );
}
