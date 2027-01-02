"use client";

import { useState } from "react";
import { discoveryArtistChoices } from "@/lib/discovery-suggestions";
import type { Festival, LineupDayAppearance } from "@/lib/domain/festival";
import type { FestivalEdition } from "@/lib/domain/edition";
import { favoriteArtistSlug } from "@/lib/favorite-artists";
import { announcedActs, pluralForm } from "@/lib/festival-count";
import {
  cancelledNames,
  isCancelledAct,
  lineupDayGroups,
  sortFestivalLineup,
  type LineupSort,
} from "@/lib/festival-lineup";
import Link from "./CatalogLink";
import { useLanguage } from "./LanguageProvider";
import { CancelledMark, LineupByDay, LineupDaySelect } from "./LineupByDay";
import { useLocalPlanner } from "./LocalPlanner";

const labels = {
  en: {
    search: "Find an act in this lineup",
    mine: "Your artists here",
    saved: "saved",
    none: "No act found",
    found: { one: "{count} act found", other: "{count} acts found" },
  },
  de: {
    search: "Act in diesem Line-up finden",
    mine: "Deine Künstler hier",
    saved: "gespeichert",
    none: "Kein Act gefunden",
    found: { one: "{count} Act gefunden", other: "{count} Acts gefunden" },
  },
  ru: {
    search: "Найти артиста в этом лайнапе",
    mine: "Ваши артисты здесь",
    saved: "сохранено",
    none: "Артисты не найдены",
    found: { other: "Найдено артистов: {count}" },
  },
};

/** A shorter bill fits on the screen. */
const searchFrom = 25;

/** Different acts can share a name, so an act is known by its slug where there is one. */
type Act = { key: string; name: string; slug?: string; headliner: boolean; cancelled: boolean };

/** The bill of one edition. Names are larger only where the source marks headliners. */
export function FestivalLineup({
  item,
  days: dayList = [],
  artistSlugs,
  lineupDayArtistSlugs = [],
  artistPopularity,
  legacyFavoriteSlugs = {},
}: {
  item: Pick<FestivalEdition, "headliners" | "lineup" | "namesakes" | "timetable" | "finalLineup"> &
    Pick<Festival, "lineupDays" | "editionYear">;
  /** The reviewed day list, if the visitor can choose a day. */
  days?: LineupDayAppearance[];
  artistSlugs: Readonly<Record<string, string>>;
  lineupDayArtistSlugs?: readonly string[];
  artistPopularity?: Readonly<Record<string, number | null>>;
  legacyFavoriteSlugs?: Readonly<Record<string, string>>;
}) {
  const { language, locale, t } = useLanguage();
  const planner = useLocalPlanner();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<LineupSort>("official");
  const [selectedDay, setDay] = useState("");
  const copy = labels[language];

  const names = [...item.headliners, ...sortFestivalLineup(item, sort, locale, artistPopularity)];
  const position = new Map(names.map((name, index) => [name, index]));
  const cancelled = cancelledNames(item.lineupDays);
  const whole = names.map<Act>((name, index) => {
    // Every order of the bill keeps acts of one name in the order of the source.
    const earlier = () => names.slice(0, index).filter((other) => other === name).length;
    const namesake = item.namesakes?.[name]?.[earlier()];
    return {
      key: `${index} ${name}`,
      name,
      slug: namesake ?? artistSlugs[name],
      headliner: index < item.headliners.length,
      cancelled: namesake ? isCancelledAct(item.lineupDays, namesake) : cancelled.has(name),
    };
  });

  const profiles = new Set(lineupDayArtistSlugs);
  const allDays = lineupDayGroups(dayList);
  // Without a bill only the day list is left, with the acts that will not play.
  const days =
    selectedDay === "each" || !whole.length
      ? allDays
      : allDays.filter(({ date }) => date === selectedDay);
  const ofDay = (acts: readonly LineupDayAppearance[]) =>
    acts
      .map<Act>(({ artist, artistSlug, headliner = false, cancelled }) => ({
        key: artistSlug,
        name: artist,
        slug: profiles.has(artistSlug) ? artistSlug : undefined,
        headliner,
        cancelled,
      }))
      .sort(
        (a, b) => (position.get(a.name) ?? names.length) - (position.get(b.name) ?? names.length),
      );

  const shown = days.length
    ? new Set(days.flatMap(({ acts }) => acts.map((act) => act.artist)))
    : position;
  const candidates = [...shown.keys()].map((name) => ({ slug: name, name, aliases: [] }));
  const hits = query.trim()
    ? new Set(discoveryArtistChoices(query, candidates, new Set(), locale).map(({ name }) => name))
    : undefined;
  const visible = (name: string) => !hits || hits.has(name);

  const favorites = new Set(
    planner.favoriteArtists.map((key) => favoriteArtistSlug(key, legacyFavoriteSlugs)),
  );
  const saved = ({ slug }: Act) => slug !== undefined && favorites.has(slug);
  const mine = whole.filter(saved);

  const list = (acts: readonly Act[], className: string, label: string) =>
    acts.length > 0 && (
      <ul className={className} aria-label={label}>
        {acts.map((act) => {
          const name = (
            <>
              {act.name}
              {act.cancelled && <CancelledMark />}
            </>
          );
          return (
            <li key={act.key} className={saved(act) ? "savedAct" : undefined}>
              {act.slug ? <Link href={`/artists/${act.slug}/`}>{name}</Link> : <span>{name}</span>}
              {saved(act) && <span className="srOnly"> ({copy.saved})</span>}
            </li>
          );
        })}
      </ul>
    );
  const bill = (acts: readonly Act[]) => {
    const top = acts.filter(({ name, headliner }) => visible(name) && headliner);
    const others = acts.filter(({ name, headliner }) => visible(name) && !headliner);
    return (
      <>
        {list(top, "headlinerGrid", t("headliners"))}
        {list(others, "lineupGrid", t(item.headliners.length ? "alsoAnnounced" : "announcedActs"))}
      </>
    );
  };

  return (
    <section id="lineup" className="lineupSection" aria-labelledby="lineup-heading">
      <div className="lineupHeading">
        <h2 id="lineup-heading">
          {item.editionYear
            ? t("lineupHeadingForYear", { year: item.editionYear })
            : t("lineupHeading")}
        </h2>
        <span>{announcedActs(language, whole.filter((act) => !act.cancelled).length)}</span>
        {item.finalLineup && <span className="status confirmed">{t("finalLineup")}</span>}
        {mine.length > 0 && (
          <p className="savedActs">
            {copy.mine}:
            {mine.map(({ name, slug }) => (
              <Link key={slug} href={`/artists/${slug}/`}>
                {name}
              </Link>
            ))}
          </p>
        )}
      </div>
      <div className="lineupControls">
        {names.length >= searchFrom && (
          <input
            type="search"
            aria-label={copy.search}
            placeholder={copy.search}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        {allDays.length > 0 && whole.length > 0 && (
          <LineupDaySelect
            days={allDays}
            value={days.length ? selectedDay : ""}
            onChange={setDay}
          />
        )}
        {item.lineup.length > 1 && (
          <select
            aria-label={t("lineupSort")}
            value={sort}
            onChange={(event) => setSort(event.target.value as LineupSort)}
          >
            <option value="official">{t("lineupOfficial")}</option>
            <option value="alphabetical">{t("lineupAlphabetical")}</option>
            <option value="chronological">{t("lineupChronological")}</option>
            <option value="popularity">{t("lineupPopularity")}</option>
          </select>
        )}
      </div>
      <p role="status">
        {hits &&
          (hits.size
            ? pluralForm(language, hits.size, copy.found).replace("{count}", String(hits.size))
            : copy.none)}
      </p>
      {days.length ? (
        <LineupByDay
          days={days.filter(({ acts }) => acts.some(({ artist }) => visible(artist)))}
          bill={(acts) => bill(ofDay(acts))}
        />
      ) : (
        bill(whole)
      )}
    </section>
  );
}
