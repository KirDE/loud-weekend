"use client";

import type { CSSProperties, ReactNode } from "react";
import type { FestivalEdition } from "@/lib/domain/edition";
import type { Festival, PlaylistStatus } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { festivalDateInterval, formatFestivalDays } from "@/lib/festival-dates";
import { festivalPlace } from "@/lib/festival-place";
import { formatFreshnessDate } from "@/lib/freshness-date";
import { sendProductEvent } from "@/lib/product-events";
import { ticketPresentation, ticketsOnSale } from "@/lib/tickets";
import Link from "./CatalogLink";
import { FestivalLogo } from "./FestivalLogo";
import { FestivalNextStep, missingFacts } from "./FestivalNextStep";
import { festivalPlaylists } from "./FestivalPlaylistActions";
import { useLanguage } from "./LanguageProvider";
import {
  FavoriteButton,
  UnsavedPlanNotice,
  useLocalPlanner,
  type Attendance,
} from "./LocalPlanner";
import { SharePage } from "./SharePage";

const labels = {
  en: {
    categories: "Prices and availability by category",
    checked: "Ticket information checked",
    alerts: "Turn on alerts",
  },
  de: {
    categories: "Preise und Verfügbarkeit nach Kategorie",
    checked: "Ticketangaben geprüft am",
    alerts: "Benachrichtigungen einschalten",
  },
  ru: {
    categories: "Цены и наличие по категориям",
    checked: "Сведения о билетах проверены",
    alerts: "Включить уведомления",
  },
};

/** The characters that one line has to hold: the longest word, or a third of a long name. */
function lineLength(title: string) {
  const words = title.split(/\s|(?<=-)/).map((word) => word.length);
  return Math.max(Math.ceil(title.length / 3), ...words);
}

function AttendanceSelect({
  item,
  title,
}: {
  item: Parameters<typeof editionOnHiatus>[0] & Pick<Festival, "slug">;
  title: string;
}) {
  const { t } = useLanguage();
  const planner = useLocalPlanner();
  const { slug, editionYear } = item;
  const paused = editionOnHiatus(item);
  return (
    <select
      aria-label={t("attendanceFor", { festival: title })}
      disabled={!planner.ready || editionYear === undefined}
      value={planner.editionAttendance(slug, editionYear) ?? ""}
      onChange={({ target }) =>
        planner.setEditionAttendance(
          slug,
          editionYear,
          (target.value || undefined) as Attendance | undefined,
        )
      }
    >
      <option value="">{t("setAttendance")}</option>
      <option value="going" disabled={paused}>
        {t("going")}
      </option>
      <option value="maybe" disabled={paused}>
        {t("maybe")}
      </option>
      <option value="not-going" disabled={paused}>
        {t("notGoing")}
      </option>
    </select>
  );
}

/** Name, dates, place, ticket state and the main actions. Both pages of a festival start with it. */
export function FestivalHeader({
  item,
  title,
  path,
  back,
  badge,
  playlist,
  ticketsChecked,
  alertsAvailable = false,
  links,
  children,
}: {
  item: Pick<Festival, "name" | "hasLogo" | "setlistUrl" | "sourceDeprecated" | "venue"> &
    Parameters<typeof ticketPresentation>[0] &
    Parameters<typeof festivalPlace>[0] &
    Parameters<typeof festivalPlaylists>[0] &
    Pick<FestivalEdition, "headliners" | "lineup" | "startDate" | "endDate"> & {
      recordState?: FestivalEdition["recordState"];
    };
  title: string;
  path: string;
  back: ReactNode;
  badge?: string;
  playlist?: PlaylistStatus;
  ticketsChecked?: string;
  alertsAvailable?: boolean;
  links?: ReactNode;
  children?: ReactNode;
}) {
  const { language, locale, t } = useLanguage();
  const copy = labels[language];
  const paused = editionOnHiatus(item);
  const current = (item.recordState ?? "current") === "current";
  const tickets = current && !paused ? ticketPresentation(item) : undefined;
  const onSale = tickets !== undefined && ticketsOnSale(tickets);
  const websiteButton = tickets?.status !== "available" && tickets?.href === item.officialUrl;
  const missing = current ? missingFacts(item) : undefined;
  const interval = festivalDateInterval(item);
  // The next step below says that the dates are open, so the edition is enough here.
  const when = paused
    ? t("editionHiatus")
    : interval
      ? formatFestivalDays(interval, locale)
      : missing
        ? title === item.name && item.editionYear
        : t("datesTba");
  const place = [!paused && item.venue?.name, festivalPlace(item, locale)].filter(Boolean);
  const alerts = missing && alertsAvailable && (
    <Link className={onSale ? "outlineButton" : "primaryButton"} href="/notifications/">
      {copy.alerts}
    </Link>
  );
  return (
    <header className="festivalHeader">
      {back}
      {item.hasLogo && (
        <FestivalLogo slug={item.slug} name={item.name} hasLogo language={language} large />
      )}
      <div className="festivalName" style={{ "--line-length": lineLength(title) } as CSSProperties}>
        <h1>{title}</h1>
      </div>
      <div className="festivalFacts">
        {when && <p className="detailDate">{when}</p>}
        {place.length > 0 && <p>{place.join(", ")}</p>}
        {badge && <span className="status">{badge}</span>}
        {item.sourceDeprecated && (
          <span className="status deprecated">{t("sourceDeprecated")}</span>
        )}
      </div>
      <div className="pageActions">
        {!onSale && alerts}
        {tickets?.href && (
          <a
            href={tickets.href}
            target="_blank"
            rel="noreferrer"
            className={onSale ? "primaryButton" : "outlineButton"}
            data-ticket-status={tickets.status}
            onClick={() => sendProductEvent("TICKET_OUTBOUND", language)}
          >
            {t(
              tickets.status === "available"
                ? "officialTickets"
                : websiteButton
                  ? "festivalWebsite"
                  : "ticketsInfo",
            )}
          </a>
        )}
        {onSale && alerts}
        {current && (
          <>
            <FavoriteButton value={item.slug} />
            <AttendanceSelect item={item} title={title} />
          </>
        )}
        {festivalPlaylists(item, playlist).map(({ key, name, href }) => (
          <a key={key} className="outlineButton" href={href} target="_blank" rel="noreferrer">
            <span className="srOnly">{t("listen")}: </span>
            <span aria-hidden="true">{"▶\uFE0E "}</span>
            {name}
          </a>
        ))}
        <SharePage title={title} path={path} />
        {current && <UnsavedPlanNotice />}
      </div>
      {tickets && (
        <p data-ticket-status={tickets.status}>
          {tickets.label === "ticketsInfo" ? (
            <a href="#tickets">{copy.categories}</a>
          ) : tickets.status === "unknown" ? (
            `${t("tickets")}: ${t(tickets.label)}`
          ) : (
            <strong>
              {tickets.status === "available" ? t("ticketsOnSale") : t(tickets.label)}
            </strong>
          )}
          {ticketsChecked && (
            <>
              {" "}
              · {copy.checked}{" "}
              <time dateTime={ticketsChecked}>{formatFreshnessDate(ticketsChecked, locale)}</time>
            </>
          )}
        </p>
      )}
      {current && <FestivalNextStep item={item} alertsAvailable={alertsAvailable} />}
      {children}
      <p className="festivalLinks">
        {!websiteButton && (
          <a href={item.officialUrl} target="_blank" rel="noreferrer">
            {t("festivalWebsite")}
          </a>
        )}
        {item.setlistUrl && (
          <a href={item.setlistUrl} target="_blank" rel="noreferrer">
            setlist.fm ↗
          </a>
        )}
        {current && <Link href="/planner/">{t("openPlan")}</Link>}
        {links}
      </p>
    </header>
  );
}
