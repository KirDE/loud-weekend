"use client";

import Form from "next/form";
import Link from "next/link";
import type { CatalogueBrowse as BrowseData } from "@/lib/catalog/browse";
import { festivalNoun } from "@/lib/festival-count";
import { useLanguage } from "./LanguageProvider";

function FestivalCount({ count }: { count: number }) {
  const { language } = useLanguage();
  return (
    <small>
      {count} {festivalNoun(language, count)}
    </small>
  );
}

export function CountryList({ countries }: Pick<BrowseData, "countries">) {
  const { locale } = useLanguage();
  const regions = new Intl.DisplayNames([locale], { type: "region" });
  const { compare } = new Intl.Collator(locale, { sensitivity: "base" });
  return (
    <ul className="directoryList">
      {countries
        .map((country) => ({ ...country, name: regions.of(country.code) ?? country.code }))
        .sort((a, b) => compare(a.name, b.name) || a.code.localeCompare(b.code, "en"))
        .map(({ code, name, count }) => (
          <li key={code}>
            <Link href={`/countries/${code.toLowerCase()}/`}>{name}</Link>
            <FestivalCount count={count} />
          </li>
        ))}
    </ul>
  );
}

export function MonthList({ months }: Pick<BrowseData, "months">) {
  const { locale } = useLanguage();
  const names = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" });
  return (
    <ul className="directoryList">
      {months.map(({ month, count }) => (
        <li key={month}>
          <Link href={`/months/${String(month).padStart(2, "0")}/`}>
            {names.format(new Date(Date.UTC(2000, month - 1, 1)))}
          </Link>
          <FestivalCount count={count} />
        </li>
      ))}
    </ul>
  );
}

export function ArtistSearch({ query = "" }: { query?: string }) {
  const { t } = useLanguage();
  return (
    <Form action="/artists/" role="search" className="artistSearch">
      <label className="browseArtistSearch">
        {t("browseArtistSearch")}
        <input key={query} type="search" name="q" defaultValue={query} maxLength={80} required />
      </label>
      <button type="submit" className="outlineButton">
        {t("browseSearch")}
      </button>
    </Form>
  );
}

export function CountriesContent({ countries }: Pick<BrowseData, "countries">) {
  const { t } = useLanguage();
  return (
    <div className="directoryPage">
      <h1>{t("browseCountries")}</h1>
      <CountryList countries={countries} />
    </div>
  );
}

export function MonthsContent({ months }: Pick<BrowseData, "months">) {
  const { t } = useLanguage();
  return (
    <div className="directoryPage">
      <h1>{t("browseMonths")}</h1>
      <MonthList months={months} />
    </div>
  );
}

export function CatalogueBrowse({ data }: { data: BrowseData }) {
  const { t } = useLanguage();
  return (
    <div className="directoryPage catalogueBrowse">
      <h1>{t("browseCatalogue")}</h1>
      <section>
        <h2>
          <Link href="/artists/">{t("browseArtists")}</Link>
        </h2>
        <ArtistSearch />
      </section>
      {data.countries.length > 0 && (
        <section>
          <h2>
            <Link href="/countries/">{t("browseCountries")}</Link>
          </h2>
          <CountryList countries={data.countries} />
        </section>
      )}
      {data.months.length > 0 && (
        <section>
          <h2>
            <Link href="/months/">{t("browseMonths")}</Link>
          </h2>
          <MonthList months={data.months} />
        </section>
      )}
      {data.years.length > 0 && (
        <section>
          <h2>{t("browseSeasons")}</h2>
          <ul className="directoryList">
            {data.years.map((year) => (
              <li key={year}>
                <Link href={`/editions/${year}/`}>{year}</Link>
              </li>
            ))}
            {data.hasArchive && (
              <li>
                <Link href="/archive/">{t("browseArchive")}</Link>
              </li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}
