"use client";

import { useEffect, useRef, useState } from "react";
import { readCustomOrigin, type CustomOrigin } from "@/lib/discovery-preferences";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    country: "Country (optional)",
    allCountries: "All countries",
    countriesError: "Country choices are unavailable. Global search still works.",
    retryCountries: "Retry countries",
    title: "Find another origin",
    query: "City or postal code",
    search: "Find places",
    empty: "No matches. Try a different spelling or postal code.",
    error: "The place index is unavailable.",
    distance: "Distances are straight-line, not travel distances.",
    searching: "Searching…",
    selected: "Selected origin:",
    regionCode: "Region code",
  },
  de: {
    country: "Land (optional)",
    allCountries: "Alle Länder",
    countriesError:
      "Die Länderauswahl ist nicht verfügbar. Die globale Suche funktioniert weiterhin.",
    retryCountries: "Länder erneut laden",
    title: "Anderen Startort finden",
    query: "Ort oder Postleitzahl",
    search: "Orte suchen",
    empty: "Keine Treffer. Prüfe die Schreibweise oder Postleitzahl.",
    error: "Die Ortssuche ist nicht verfügbar.",
    distance: "Entfernungen werden als Luftlinie angegeben.",
    searching: "Suche läuft…",
    selected: "Ausgewählter Startort:",
    regionCode: "Regionscode",
  },
  ru: {
    country: "Страна (необязательно)",
    allCountries: "Все страны",
    countriesError: "Список стран недоступен. Поиск по всем странам продолжает работать.",
    retryCountries: "Повторить загрузку стран",
    title: "Найти другой пункт отправления",
    query: "Город или почтовый индекс",
    search: "Найти места",
    empty: "Ничего не найдено. Проверьте написание или индекс.",
    error: "Поиск мест сейчас недоступен.",
    distance: "Расстояние указывается по прямой, а не по маршруту.",
    searching: "Поиск…",
    selected: "Выбранный пункт отправления:",
    regionCode: "Код региона",
  },
};

type Place = CustomOrigin & { id: string; postalCode: string | null; region: string | null };

export function OriginSearch({ onPick }: { onPick: (place: CustomOrigin) => void }) {
  const { language, locale } = useLanguage();
  const copy = labels[language];
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingSearch = useRef<AbortController | null>(null);
  const pendingCountries = useRef<AbortController | null>(null);
  const [countryCode, setCountryCode] = useState("");
  const [countries, setCountries] = useState<string[]>([]);
  const [countriesStatus, setCountriesStatus] = useState<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  useEffect(
    () => () => {
      pendingSearch.current?.abort();
      pendingCountries.current?.abort();
    },
    [],
  );
  const [selection, setSelection] = useState<CustomOrigin | null>(null);
  const [query, setQuery] = useState("");
  const [places, setPlaces] = useState<Place[]>([]);
  const [status, setStatus] = useState<"idle" | "searching" | "empty" | "error">("idle");
  const regions = new Intl.DisplayNames([locale], { type: "region" });

  async function loadCountries() {
    if (pendingCountries.current) return;
    const controller = new AbortController();
    pendingCountries.current = controller;
    setCountriesStatus("loading");
    try {
      const response = await fetch("/api/locations/search/", { signal: controller.signal });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (
        !Array.isArray(result.countries) ||
        !result.countries.every(
          (code: unknown) => typeof code === "string" && /^[A-Z]{2}$/.test(code),
        )
      )
        throw new Error();
      setCountries([...new Set<string>(result.countries)]);
      setCountriesStatus("ready");
    } catch {
      if (!controller.signal.aborted) setCountriesStatus("error");
    } finally {
      if (pendingCountries.current === controller) pendingCountries.current = null;
    }
  }

  async function search() {
    if (pendingSearch.current) return;
    const controller = new AbortController();
    pendingSearch.current = controller;
    setSelection(null);
    setStatus("searching");
    setPlaces([]);
    try {
      const response = await fetch("/api/locations/search/", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, countryCode: countryCode || null }),
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (
        result.available !== true ||
        !Array.isArray(result.places) ||
        !result.places.every(
          (place: Place) => readCustomOrigin(place) && typeof place.id === "string",
        )
      )
        throw new Error();
      setPlaces(result.places);
      setStatus(result.places.length ? "idle" : "empty");
    } catch {
      if (!controller.signal.aborted) setStatus("error");
    } finally {
      if (pendingSearch.current === controller) pendingSearch.current = null;
    }
  }

  return (
    <details
      className="originSearch"
      onToggle={(event) => {
        if (event.currentTarget.open && countriesStatus === "idle") void loadCountries();
      }}
    >
      <summary>{copy.title}</summary>
      <p>
        {copy.distance} <a href="https://www.geonames.org/">GeoNames</a>
      </p>
      <form
        className="originSearchForm"
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <label className="originSearchField">
          {copy.query}{" "}
          <input
            ref={inputRef}
            type="search"
            required
            minLength={2}
            maxLength={80}
            value={query}
            onChange={(event) => {
              pendingSearch.current?.abort();
              pendingSearch.current = null;
              setQuery(event.target.value);
              setPlaces([]);
              setStatus("idle");
            }}
          />
        </label>
        <label className="originSearchField">
          {copy.country}{" "}
          <select
            value={countryCode}
            disabled={countriesStatus !== "ready"}
            onChange={(event) => {
              pendingSearch.current?.abort();
              pendingSearch.current = null;
              setCountryCode(event.target.value);
              setPlaces([]);
              setStatus("idle");
            }}
          >
            <option value="">{copy.allCountries}</option>
            {countries
              .map((code) => ({ code, name: regions.of(code) ?? code }))
              .sort((a, b) => a.name.localeCompare(b.name, locale))
              .map(({ code, name }) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
          </select>
        </label>
        {countriesStatus === "error" && (
          <div className="originSearchCountriesError">
            <p role="alert">{copy.countriesError}</p>
            <button type="button" className="outlineButton" onClick={() => void loadCountries()}>
              {copy.retryCountries}
            </button>
          </div>
        )}
        <button type="submit" className="outlineButton" disabled={status === "searching"}>
          {copy.search}
        </button>
      </form>
      <div role="status">
        {status !== "idle" && <p>{copy[status]}</p>}
        {selection && (
          <p>
            {copy.selected} {selection.name}, {regions.of(selection.countryCode)}
          </p>
        )}
      </div>
      {places.length > 0 && (
        <ul className="originSearchResults" role="list">
          {places.map(({ id, countryCode, name, latitude, longitude, region, postalCode }) => (
            <li key={id}>
              <button
                type="button"
                className="outlineButton"
                onClick={() => {
                  const origin = { countryCode, name, latitude, longitude };
                  onPick(origin);
                  setSelection(origin);
                  inputRef.current?.focus();
                  setQuery("");
                  setPlaces([]);
                }}
              >
                <span>{[name, postalCode].filter(Boolean).join(", ")}</span>
                <span className="originSearchPlaceMeta">
                  {[
                    regions.of(countryCode) ?? countryCode,
                    region && (id.startsWith("gn:") ? `${copy.regionCode}: ${region}` : region),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
