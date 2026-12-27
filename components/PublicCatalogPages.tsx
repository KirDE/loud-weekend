"use client";

import Link from "./CatalogLink";
import { calendarEligible, calendarFile } from "@/lib/planning";
import { editionRecordCompleteness } from "@/lib/edition-status";
import { editionSourceNotes, type FieldChange } from "@/lib/edition-source-notes";
import {
  editionDateInterval,
  festivalDateInterval,
  formatFestivalDateRange,
} from "@/lib/festival-dates";
import { cancelledNames, lineupPresentation } from "@/lib/festival-lineup";
import { festivalPlace } from "@/lib/festival-place";
import { StageTimetable } from "./StageTimetable";
import { CancelledMark, LineupByDay } from "./LineupByDay";
import { FestivalPlaylistActions } from "./FestivalPlaylistActions";
import type { PlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import type { Festival, PlaylistStatus } from "@/lib/domain/festival";
import type { DiscoveryLineups } from "@/lib/discovery-sort";
import type { FestivalEdition } from "@/lib/domain/edition";
import { legacyPlannerYear } from "@/lib/planner-storage";
import type { PublicArrivalFact, PublicCampingFact } from "@/lib/domain/festival";
import { FestivalDirectionLink, useSavedDirectionsOrigin } from "./PlanningTools";
import { FestivalArrival } from "./FestivalArrival";
import { CollapsibleSection } from "./CollapsibleSection";
import { FestivalOverview } from "./FestivalOverview";
import { TicketSaleStart } from "./TicketSaleStart";
import type { PublicSaleStart } from "@/lib/catalog/sale-start";
import type { PublicFestivalOverview } from "@/lib/catalog/festival-overviews";
import type { SharedPlanFestival } from "@/lib/catalog/shared-plan-festivals";
import { FestivalCamping } from "./FestivalCamping";
import { FestivalTicketOffers } from "./FestivalTicketOffers";
import { FestivalExplorer } from "./FestivalExplorer";
import { EditionAttendance, SeasonCalendar } from "./SeasonPlan";
import { FavoriteButton, UnsavedPlanNotice } from "./LocalPlanner";
import { SeasonNavigation } from "./SeasonNavigation";
import { useLanguage } from "./LanguageProvider";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { EditionLifecycleNotice } from "./EditionLifecycleNotice";
import { CorrectionReportForm } from "./CorrectionReportForm";
import { ticketPresentation } from "@/lib/tickets";
import { pluralForm } from "@/lib/festival-count";

const copy = {
  en: {
    editions: "FESTIVAL EDITIONS",
    archiveTitle: "Archived and future records",
    archiveIntro:
      "Archived and tracked editions are listed with explicit source evidence. " +
      "Archived snapshots are immutable; future editions appear only after an official edition-specific announcement.",
    archived: "Archived editions",
    future: "Future tracking",
    futureEmpty: "No officially announced future editions are being tracked yet.",
    datesTba: "No confirmed dates yet",
    archivedArtists: (n: number) =>
      n + pluralForm("en", n, { one: " archived artist", other: " archived artists" }),
    openEdition: "Open edition →",
    editionCalendar: "Download edition calendar (.ics)",
    editionYear: "EDITION YEAR",
    editionHeading: (year: number) => year + " festival editions",
    records: (n: number) =>
      n +
      " provenance-aware " +
      pluralForm("en", n, { one: "record", other: "records" }) +
      ". If a detail is missing, we have not confirmed it yet. " +
      "Check the official festival website for the latest information.",
    artistsRecorded: (n: number) =>
      n + pluralForm("en", n, { one: " artist recorded", other: " artists recorded" }),
    archiveBack: "← Archive and future tracking",
    backEdition: (year: number) => "← " + year + " editions",
    mainPage: "Open main festival page →",
    states: {
      archived: "ARCHIVED EDITION",
      current: "CURRENT EDITION",
      tracking: "TRACKING EDITION",
    },
    completeRecord: "complete record",
    partialRecord: "partial record",
    pendingRecord: "Catalogue record pending",
    lineupStatus: "Lineup status",
    noArtists: "No current acts listed",
    trackingNotice: "This is an explicit tracking state, not an empty confirmed lineup.",
    provenance: "Provenance",
    snapshot: "Immutable snapshot captured",
    officialSource: "Official source ↗",
    checked: "checked",
    earlierNote: "earlier note, newer information is available",
    asOf: (date: string) => ", as of " + date,
    otherField: "source detail",
    fields: {
      edition: "edition",
      dates: "dates",
      status: "festival status",
      headliners: "headliners",
      lineup: "lineup",
      finalLineup: "full lineup",
      ticketStatus: "ticket availability",
      ticketsUrl: "ticket link",
    },
    sharedEyebrow: "PUBLIC FESTIVAL PLAN",
    sharedTitle: "Shared plan",
    updated: "Last updated",
    attendance: "Festival attendance",
    noAttendance: "No attendance selections have been shared yet.",
    attendanceValues: { going: "Going", maybe: "Maybe", "not-going": "Not going" },
    unspecified: "Not specified",
    country: (name: string) => "Festivals in " + name,
    month: (name: string) => "Festivals in " + name,
  },
  de: {
    editions: "FESTIVALAUSGABEN",
    archiveTitle: "Archivierte und künftige Ausgaben",
    archiveIntro:
      "Jede Ausgabe enthält nachvollziehbare Quellenangaben. Archiv" +
      "ierte Stände bleiben unverändert; künftige Ausgaben erschein" +
      "en erst nach einer offiziellen Ankündigung.",
    archived: "Archivierte Ausgaben",
    future: "Künftige Ausgaben",
    futureEmpty: "Derzeit werden keine offiziell angekündigten künftigen Ausgaben verfolgt.",
    datesTba: "Termine offen",
    archivedArtists: (n: number) =>
      n + pluralForm("de", n, { one: " archivierter Künstler", other: " archivierte Künstler" }),
    openEdition: "Ausgabe öffnen →",
    editionCalendar: "Ausgabekalender herunterladen (.ics)",
    editionYear: "AUSGABEJAHR",
    editionHeading: (year: number) => "Festivalausgaben " + year,
    records: (n: number) =>
      n +
      pluralForm("de", n, { one: " Ausgabe", other: " Ausgaben" }) +
      " mit Quellenangaben. Offene Angaben haben wir noch nicht bestätigt; " +
      "den aktuellen Stand nennt die offizielle Festival-Website.",
    artistsRecorded: (n: number) =>
      n + pluralForm("de", n, { one: " erfasster Künstler", other: " erfasste Künstler" }),
    archiveBack: "← Archiv und künftige Ausgaben",
    backEdition: (year: number) => "← Ausgaben " + year,
    mainPage: "Hauptseite des Festivals öffnen →",
    states: {
      archived: "ARCHIVIERTE AUSGABE",
      current: "AKTUELLE AUSGABE",
      tracking: "AUSGABE IN BEOBACHTUNG",
    },
    completeRecord: "vollständiger Datensatz",
    partialRecord: "unvollständiger Datensatz",
    pendingRecord: "Katalogeintrag noch offen",
    lineupStatus: "Line-up-Status",
    noArtists: "Derzeit keine Acts gelistet",
    trackingNotice:
      "Dieser Status bedeutet, dass die Ausgabe beobachtet wird; das Line-up ist nicht als vollständig bestätigt.",
    provenance: "Quellenangaben",
    snapshot: "Unveränderlicher Stand gespeichert am",
    officialSource: "Offizielle Quelle ↗",
    checked: "geprüft",
    earlierNote: "früherer Stand, neuere Angaben liegen vor",
    asOf: (date: string) => ", Stand " + date,
    otherField: "Quellenhinweis",
    fields: {
      edition: "Ausgabe",
      dates: "Termine",
      status: "Festivalstatus",
      headliners: "Headliner",
      lineup: "Line-up",
      finalLineup: "vollständiges Line-up",
      ticketStatus: "Ticketverfügbarkeit",
      ticketsUrl: "Ticketlink",
    },
    sharedEyebrow: "ÖFFENTLICHER FESTIVALPLAN",
    sharedTitle: "Geteilter Plan",
    updated: "Zuletzt aktualisiert",
    attendance: "Festivalteilnahme",
    noAttendance: "Noch keine Teilnahmeangaben geteilt.",
    attendanceValues: { going: "Dabei", maybe: "Vielleicht", "not-going": "Nicht dabei" },
    unspecified: "Nicht angegeben",
    country: (name: string) => "Festivals in " + name,
    month: (name: string) => "Festivals im " + name,
  },
  ru: {
    editions: "ВЫПУСКИ ФЕСТИВАЛЕЙ",
    archiveTitle: "Архивные и будущие выпуски",
    archiveIntro:
      "Для каждого выпуска указаны источники. Архивные снимки не ме" +
      "няются; будущие выпуски появляются только после официального" +
      " объявления конкретного года.",
    archived: "Архивные выпуски",
    future: "Будущие выпуски",
    futureEmpty: "Пока мы не отслеживаем ни одного официально объявленного будущего выпуска.",
    datesTba: "Даты уточняются",
    archivedArtists: (n: number) => "Артистов в архиве: " + n,
    openEdition: "Открыть выпуск →",
    editionCalendar: "Скачать календарь выпуска (.ics)",
    editionYear: "ГОД ВЫПУСКА",
    editionHeading: (year: number) => "Выпуски фестивалей " + year + " года",
    records: (n: number) =>
      "Записей с указанием источников: " +
      n +
      ". Недостающие сведения мы пока не подтвердили; " +
      "актуальная информация — на официальном сайте фестиваля.",
    artistsRecorded: (n: number) => "Артистов в записи: " + n,
    archiveBack: "← Архив и будущие выпуски",
    backEdition: (year: number) => "← Выпуски " + year + " года",
    mainPage: "Открыть основную страницу фестиваля →",
    states: {
      archived: "АРХИВНЫЙ ВЫПУСК",
      current: "ТЕКУЩИЙ ВЫПУСК",
      tracking: "ОТСЛЕЖИВАЕМЫЙ ВЫПУСК",
    },
    completeRecord: "полная запись",
    partialRecord: "частичная запись",
    pendingRecord: "Запись каталога уточняется",
    lineupStatus: "Состояние лайнапа",
    noArtists: "Артисты не указаны",
    trackingNotice: "Выпуск отслеживается; пустой лайнап не означает подтверждённый состав.",
    provenance: "Источники данных",
    snapshot: "Неизменяемый снимок сохранён",
    officialSource: "Официальный источник ↗",
    checked: "проверено",
    earlierNote: "более ранняя запись, есть более новые данные",
    asOf: (date: string) => ", данные на " + date,
    otherField: "сведения источника",
    fields: {
      edition: "выпуск",
      dates: "даты",
      status: "статус фестиваля",
      headliners: "хедлайнеры",
      lineup: "лайнап",
      finalLineup: "полный лайнап",
      ticketStatus: "наличие билетов",
      ticketsUrl: "ссылка на билеты",
    },
    sharedEyebrow: "ОБЩИЙ ПЛАН ФЕСТИВАЛЕЙ",
    sharedTitle: "Общий план",
    updated: "Обновлено",
    attendance: "Посещение фестивалей",
    noAttendance: "Данные о посещении ещё не опубликованы.",
    attendanceValues: { going: "Пойду", maybe: "Возможно", "not-going": "Не пойду" },
    unspecified: "Не указано",
    country: (name: string) => "Фестивали в стране: " + name,
    month: (name: string) => "Фестивали в " + name,
  },
} as const;

function provenanceLabel(t: (typeof copy)[keyof typeof copy], field: string) {
  const key = field === "startDate" || field === "endDate" ? "dates" : field;
  const labels: Readonly<Record<string, string | undefined>> = t.fields;
  return (Object.hasOwn(labels, key) ? labels[key] : undefined) ?? t.otherField;
}

function usePublicCopy() {
  const { language, locale, t: translateLabel } = useLanguage();
  const t = copy[language];
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(value.length === 10 ? value + "T12:00:00Z" : value),
    );
  const dateTime = (value: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
    }).format(new Date(value));
  const range = (item: FestivalEdition) =>
    festivalDateInterval(item) && item.startDate
      ? date(item.startDate) +
        (item.endDate && item.endDate !== item.startDate ? " — " + date(item.endDate) : "")
      : t.datesTba;
  return { t, date, dateTime, range, locale, translateLabel };
}

// Archived snapshots keep their captured facts; only the current edition carries a live notice.
function currentEditionOnHiatus(item: FestivalEdition) {
  return item.recordState === "current" && editionOnHiatus(item);
}

function EditionRow({
  item,
  archive = false,
  planning = false,
}: {
  item: FestivalEdition;
  archive?: boolean;
  planning?: boolean;
}) {
  const { t, range, translateLabel } = usePublicCopy();
  const paused = !archive && currentEditionOnHiatus(item);
  const count = item.headliners.length + item.lineup.length;
  const summary =
    count === 0 ? t.noArtists : archive ? t.archivedArtists(count) : t.artistsRecorded(count);
  return (
    <article className={planning ? "directoryRow seasonEditionRow" : "directoryRow"}>
      <div>
        <strong>
          {item.name} {item.editionYear}
        </strong>
        <br />
        <span>
          {paused ? (
            translateLabel("editionHiatus")
          ) : (
            <>
              {range(item)} · {summary}
              {item.finalLineup && count > 0 ? " · " + translateLabel("finalLineup") : ""}
            </>
          )}
        </span>
      </div>
      <Link className="textLink" href={`/festivals/${item.slug}/${item.editionYear}/`}>
        {t.openEdition}
      </Link>
      {planning && <EditionAttendance item={item} />}
    </article>
  );
}

export function ArchiveContent({
  archived,
  future,
  years,
}: {
  archived: FestivalEdition[];
  future: FestivalEdition[];
  years: readonly number[];
}) {
  const { t } = usePublicCopy();
  return (
    <div className="directoryPage">
      <p className="eyebrow">{t.editions}</p>
      <h1>{t.archiveTitle}</h1>
      <p>{t.archiveIntro}</p>
      <SeasonNavigation years={years} />
      <section>
        <h2>{t.archived}</h2>
        {archived.map((item) => (
          <EditionRow item={item} archive key={item.slug + "-" + item.editionYear} />
        ))}
      </section>
      <section>
        <h2>{t.future}</h2>
        {future.length ? (
          future.map((item) => <EditionRow item={item} key={item.slug + "-" + item.editionYear} />)
        ) : (
          <p>{t.futureEmpty}</p>
        )}
      </section>
    </div>
  );
}

/** Season rows by first day, then name. Rows that show no date come last. */
function seasonOrder(items: readonly FestivalEdition[], locale: string) {
  const firstDay = (item: FestivalEdition) =>
    (!currentEditionOnHiatus(item) && festivalDateInterval(item) && item.startDate) || "9999";
  return [...items].sort(
    (a, b) => firstDay(a).localeCompare(firstDay(b)) || a.name.localeCompare(b.name, locale),
  );
}

export function EditionYearContent({
  year,
  items,
  years,
  hasArchive,
}: {
  year: number;
  items: FestivalEdition[];
  years: readonly number[];
  hasArchive: boolean;
}) {
  const { t, locale } = usePublicCopy();
  const { t: ui } = useLanguage();
  return (
    <div className="directoryPage">
      <p className="eyebrow">{t.editionYear}</p>
      <h1>{t.editionHeading(year)}</h1>
      <p>{t.records(items.length)}</p>
      <SeasonNavigation years={years} selectedYear={year} />
      <SeasonCalendar year={year} items={items} />
      <section>
        {seasonOrder(items, locale).map((item) => (
          <EditionRow
            item={item}
            archive={item.recordState === "archived"}
            planning
            key={item.slug}
          />
        ))}
      </section>
      <Link className="textLink" href={hasArchive ? "/archive/" : "/browse/"}>
        {hasArchive ? t.archiveBack : ui("browseCatalogue")}
      </Link>
    </div>
  );
}

export function FestivalEditionContent({
  item,
  hasCurrentEdition = false,
  artistSlugs = {},
  lineupDayArtistSlugs = [],
  arrivalFacts = [],
  overview,
  saleStart,
  campingFacts = [],
  fieldChanges = [],
  playlist,
  playlistRefreshFailures,
}: {
  item: FestivalEdition;
  /** The main festival page exists only for a festival with a current edition. */
  hasCurrentEdition?: boolean;
  artistSlugs?: Readonly<Record<string, string>>;
  lineupDayArtistSlugs?: readonly string[];
  arrivalFacts?: readonly PublicArrivalFact[];
  overview?: PublicFestivalOverview;
  saleStart?: PublicSaleStart;
  campingFacts?: readonly PublicCampingFact[];
  fieldChanges?: readonly FieldChange[];
  playlist?: PlaylistStatus;
  playlistRefreshFailures?: PlaylistRefreshFailures;
}) {
  const { t, date, dateTime, range, locale, translateLabel } = usePublicCopy();
  const { language } = useLanguage();
  const directionsOrigin = useSavedDirectionsOrigin();
  const paused = currentEditionOnHiatus(item);
  // A notice belongs to the current edition, so an archived one keeps its calendar entry.
  const event = item.recordState === "current" ? item : { ...item, editionLifecycle: undefined };
  const downloadable = !paused && editionDateInterval(item) && calendarEligible(event);
  const tickets =
    item.recordState === "current" && !paused && !item.ticketOffers
      ? ticketPresentation(item)
      : undefined;
  const artists = [...item.headliners, ...item.lineup];
  const cancelled = cancelledNames(item.lineupDays);
  const completeness = editionRecordCompleteness(item);
  const recordLabel = {
    complete: t.completeRecord,
    partial: t.partialRecord,
    tba: t.pendingRecord,
  }[completeness];
  const recordTone = completeness === "complete" ? "confirmed" : completeness;
  const lineup = lineupPresentation(
    item.recordState === "current" ? item : { ...item, editionLifecycle: undefined },
  );
  const sourceNotes = editionSourceNotes(item.provenance, fieldChanges);
  return (
    <div className="detailPage">
      <Link className="back" href={`/editions/${item.editionYear}/`}>
        {t.backEdition(item.editionYear)}
      </Link>
      <section className="detailHero editionDetailHero">
        <div className="editionDetailBody">
          <div className="eyebrow">
            {[t.states[item.recordState], festivalPlace(item, locale), !paused && item.venue?.name]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <h1>
            {item.name} {item.editionYear}
          </h1>
          <p className="detailDate">{paused ? translateLabel("editionHiatus") : range(item)}</p>
          {!paused && <span className={"status " + recordTone}>{recordLabel}</span>}
          {downloadable && (
            <p>
              <a
                className="textLink"
                href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile([event], language))}`}
                download={`${item.slug}-${item.editionYear}.ics`}
              >
                {t.editionCalendar}
              </a>
            </p>
          )}
        </div>
      </section>
      {hasCurrentEdition && (
        <p>
          <Link className="textLink" href={`/festivals/${item.slug}/`}>
            {t.mainPage}
          </Link>
        </p>
      )}
      {item.recordState === "current" && (
        <section className="localActions">
          <FavoriteButton value={item.slug} />
          <EditionAttendance item={item} />
          <Link href="/planner/">{translateLabel("openPlan")}</Link>
          <UnsavedPlanNotice />
        </section>
      )}
      {tickets && (
        <div className="actionGrid">
          {tickets.href ? (
            <a
              href={tickets.href}
              target="_blank"
              rel="noreferrer"
              data-ticket-status={tickets.status}
            >
              <small>{translateLabel("passes")}</small>
              <strong>{translateLabel(tickets.label)}</strong>
            </a>
          ) : (
            <div className="disabled" data-ticket-status={tickets.status}>
              <small>{translateLabel("passes")}</small>
              <strong>{translateLabel(tickets.label)}</strong>
            </div>
          )}
        </div>
      )}
      <TicketSaleStart value={saleStart} />
      {item.recordState === "current" && (
        <FestivalDirectionLink
          item={item}
          origin={directionsOrigin}
          venueAddress={arrivalFacts.find((fact) => fact.kind === "venue")?.description.en}
        />
      )}
      <FestivalOverview overview={overview} />
      {paused ? (
        <EditionLifecycleNotice item={item} />
      ) : (
        <section className="lineupSection">
          <h2>{t.lineupStatus}</h2>
          {artists.length > 0 && <p>{translateLabel(lineup.label)}</p>}
          {artists.length ? (
            <div className="lineupGrid">
              {artists.map((artist) =>
                artistSlugs[artist] ? (
                  <Link key={artist} href={`/artists/${artistSlugs[artist]}/`}>
                    {artist}
                    {cancelled.has(artist) && <CancelledMark />}
                  </Link>
                ) : (
                  <span key={artist}>
                    {artist}
                    {cancelled.has(artist) && <CancelledMark />}
                  </span>
                ),
              )}
            </div>
          ) : (
            <div className="lineupEmpty">
              <strong>{t.noArtists}</strong>
              {item.recordState === "tracking" && <span>{t.trackingNotice}</span>}
            </div>
          )}
          {item.recordState === "current" && item.lineupDays?.length ? (
            <LineupByDay appearances={item.lineupDays} publicArtistSlugs={lineupDayArtistSlugs} />
          ) : null}
        </section>
      )}
      {item.recordState === "current" &&
        !paused &&
        item.ticketOffers?.editionYear === item.editionYear && (
          <FestivalTicketOffers value={item.ticketOffers} locale={language} />
        )}
      {!paused ? (
        <StageTimetable
          entries={item.timetable}
          slug={item.slug}
          year={item.editionYear}
          archived={item.recordState === "archived"}
        />
      ) : null}
      {item.recordState !== "tracking" && !paused && (
        <FestivalPlaylistActions
          item={item}
          playlist={playlist}
          playlistRefreshFailures={playlistRefreshFailures}
          standalone
        />
      )}
      <FestivalArrival facts={arrivalFacts} />
      <FestivalCamping facts={campingFacts} />
      <CollapsibleSection id="edition-provenance" title={t.provenance} className="sourceNote">
        {item.snapshotAt && (
          <p>
            {t.snapshot} {dateTime(item.snapshotAt)} UTC.
          </p>
        )}
        {sourceNotes.map((source) => (
          <p key={source.field + "-" + source.url + "-" + source.checkedAt}>
            <b>
              {provenanceLabel(t, source.field)}
              {source.earlier && t.asOf(date(source.checkedAt))}:
            </b>{" "}
            {source.note}{" "}
            <a href={source.url} target="_blank" rel="noreferrer">
              {t.officialSource}
            </a>{" "}
            <small>
              {source.earlier ? t.earlierNote : t.checked + " " + date(source.checkedAt)}
            </small>
          </p>
        ))}
      </CollapsibleSection>
      <CorrectionReportForm
        identity={{ target: "edition", slug: item.slug, year: item.editionYear }}
      />
    </div>
  );
}

export function SharedPlanContent({
  attendance,
  seasonAttendance,
  festivals,
  updatedAt,
}: {
  attendance: Record<string, string>;
  seasonAttendance: Record<string, string>;
  festivals: readonly SharedPlanFestival[];
  updatedAt: string;
}) {
  const { t, dateTime, locale, translateLabel } = usePublicCopy();
  const status = (value: string) =>
    value === "going" || value === "maybe" || value === "not-going"
      ? t.attendanceValues[value]
      : t.unspecified;
  const choice = ({ slug, editionYear = legacyPlannerYear }: SharedPlanFestival) =>
    editionYear === legacyPlannerYear
      ? attendance[slug]
      : seasonAttendance[`${editionYear}:${slug}`];
  const details = (item: SharedPlanFestival) =>
    [
      status(choice(item)),
      item.editionYear &&
        formatFestivalDateRange(item, locale, t.datesTba, translateLabel("editionHiatus")),
      item.city,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <div className="plannerPage">
      <div className="plannerHero">
        <div>
          <div className="eyebrow">{t.sharedEyebrow}</div>
          <h1>{t.sharedTitle}</h1>
          <p>
            {t.updated} {dateTime(updatedAt)} UTC
          </p>
        </div>
      </div>
      <section className="plannerSection">
        <h2>{t.attendance}</h2>
        {festivals.length ? (
          <ul>
            {festivals.map((item) => (
              <li key={`${item.slug}-${item.editionYear}`}>
                <strong>
                  {item.editionYear ? (
                    <Link
                      className="textLink"
                      href={`/festivals/${item.slug}/${item.editionYear}/`}
                    >{`${item.name} ${item.editionYear}`}</Link>
                  ) : (
                    item.name
                  )}
                </strong>{" "}
                — {details(item)}
              </li>
            ))}
          </ul>
        ) : (
          <p>{t.noAttendance}</p>
        )}
      </section>
    </div>
  );
}

export function CountryContent({
  countryCode,
  country,
  festivals,
  discoveryLineups,
}: {
  countryCode: string;
  country: string;
  festivals: Festival[];
  discoveryLineups?: DiscoveryLineups;
}) {
  const { t, locale } = usePublicCopy();
  const name = new Intl.DisplayNames([locale], { type: "region" }).of(countryCode) || country;
  return (
    <div className="directoryPage">
      <h1>{t.country(name)}</h1>
      <FestivalExplorer festivals={festivals} discoveryLineups={discoveryLineups} />
    </div>
  );
}

export function MonthContent({
  month,
  festivals,
  discoveryLineups,
}: {
  month: string;
  festivals: Festival[];
  discoveryLineups?: DiscoveryLineups;
}) {
  const { t, locale } = usePublicCopy();
  const russianMonths = [
    "январе",
    "феврале",
    "марте",
    "апреле",
    "мае",
    "июне",
    "июле",
    "августе",
    "сентябре",
    "октябре",
    "ноябре",
    "декабре",
  ];
  const name =
    locale === "ru-RU"
      ? russianMonths[Number(month) - 1]
      : new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
          new Date("2027-" + month + "-01T12:00:00Z"),
        );
  return (
    <div className="directoryPage">
      <h1>{t.month(name || month)}</h1>
      <FestivalExplorer festivals={festivals} discoveryLineups={discoveryLineups} />
    </div>
  );
}
