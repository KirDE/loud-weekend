"use client";

import { useId, useMemo } from "react";
import type { Festival } from "@/lib/domain/festival";
import { countryList } from "@/lib/country-names";
import { isFestivalLink, parseCoordinates } from "@/lib/festival-input";
import { useLanguage } from "./LanguageProvider";

function CheckedField({
  label,
  note,
  invalid,
  value,
  onChange,
  ...input
}: {
  label: string;
  note: string | false;
  invalid: boolean;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <>
      <label>
        {label}
        <input
          {...input}
          value={value}
          aria-invalid={invalid || undefined}
          aria-describedby={note ? id : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {note && (
        <p className="risk" id={id}>
          {note}
        </p>
      )}
    </>
  );
}

export function AdminFestivalLink({
  field,
  value,
  onChange,
}: {
  field: "officialUrl" | "ticketsUrl";
  value: string;
  onChange: (value: string) => void;
}) {
  const { ta } = useLanguage();
  const invalid = !isFestivalLink(field, value);
  return (
    <CheckedField
      label={ta(field)}
      type="url"
      placeholder="https://…"
      value={value}
      invalid={invalid}
      note={invalid && ta("invalidLink")}
      onChange={onChange}
    />
  );
}

/** City, country and coordinates. A new city or country clears the stored coordinates on approval. */
export function AdminFestivalPlace({
  festival,
  draft,
  onEdit,
}: {
  festival: Pick<Festival, "city" | "countryCode" | "coordinates">;
  draft: Record<string, string>;
  onEdit: (values: Record<string, string>) => void;
}) {
  const { language, ta } = useLanguage();
  const countries = useMemo(() => countryList(language), [language]);
  const { city = "", countryCode, coordinates } = festival;
  const stored = coordinates ? `${coordinates.latitude}, ${coordinates.longitude}` : "";
  const place = { city, country: countryCode, ...draft };
  const moved = place.city.trim() !== city.trim() || place.country !== countryCode;
  const value = draft.coordinates ?? (moved ? "" : stored);
  const point = parseCoordinates(value);
  const invalid = point === undefined;
  return (
    <>
      <div className="fieldPair">
        <label>
          {ta("city")}
          <input value={place.city} onChange={(event) => onEdit({ city: event.target.value })} />
        </label>
        <label>
          {ta("country")}
          <select
            value={place.country}
            onChange={(event) => onEdit({ country: event.target.value })}
          >
            {countries.map(({ code, name }) => (
              <option value={code} key={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <CheckedField
        label={ta("coordinates")}
        value={value}
        invalid={invalid}
        note={
          invalid
            ? ta("invalidCoordinates")
            : !point && stored && ta("coordinatesCleared", { coordinates: stored })
        }
        onChange={(coordinates) => onEdit({ coordinates })}
      />
    </>
  );
}
