"use client";

import { useId, useMemo } from "react";
import type { Festival } from "@/lib/domain/festival";
import { countryList } from "@/lib/country-names";
import {
  isFestivalLink,
  type FestivalLinkField,
  isRemovalNotice,
  parseCoordinates,
  removedActs,
} from "@/lib/festival-input";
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
  field: FestivalLinkField;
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
      note={invalid && ta(field === "setlistUrl" ? "invalidSetlistLink" : "invalidLink")}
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

/** Both act lists. An act can leave its list only with a page of the festival that confirms it. */
export function AdminFestivalActs({
  festival,
  draft,
  onEdit,
}: {
  festival: Pick<Festival, "headliners" | "lineup" | "officialUrl">;
  draft: Record<string, string>;
  onEdit: (values: Record<string, string>) => void;
}) {
  const { ta } = useLanguage();
  const fields = ["headliners", "lineup"] as const;
  const acts = fields.flatMap((field) =>
    removedActs(festival[field], draft[field]?.split("\n") ?? festival[field]),
  );
  const notice = draft.removalNotice ?? "";
  return (
    <>
      {fields.map((field) => (
        <label key={field}>
          {ta(field)}
          <textarea
            value={draft[field] ?? festival[field].join("\n")}
            rows={5}
            onChange={(event) => onEdit({ [field]: event.target.value })}
          />
        </label>
      ))}
      {acts.length > 0 && (
        <CheckedField
          label={ta("removalNotice")}
          type="url"
          placeholder="https://…"
          value={notice}
          invalid={!isRemovalNotice(notice, festival.officialUrl)}
          note={`${ta("removedActs", { acts: acts.join(" · ") })} ${ta("removalNoticeHelp")}`}
          onChange={(removalNotice) => onEdit({ removalNotice })}
        />
      )}
    </>
  );
}

export function AdminRemovedActs({ acts, noticeUrl }: { acts: string[]; noticeUrl: string }) {
  const { ta } = useLanguage();
  return (
    <p>
      {ta("removedActs", { acts: acts.join(" · ") })}{" "}
      <a href={noticeUrl} rel="noreferrer" target="_blank">
        {noticeUrl}
      </a>
    </p>
  );
}
