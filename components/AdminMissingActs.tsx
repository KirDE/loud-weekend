"use client";

import type { MissingActDiagnostics } from "@/lib/ingestion/missing-acts";
import { useLanguage } from "./LanguageProvider";

export function AdminMissingActs({ editions }: { editions: MissingActDiagnostics }) {
  const { ta } = useLanguage();
  if (!editions.length) return null;
  return (
    <article className="adminPanel">
      <h3>{ta("missingActs")}</h3>
      <p>{ta("missingActsHelp")}</p>
      <ul>
        {editions.map(({ id, slug, year, acts, pages }) => (
          <li key={id}>
            {slug} {year}:{" "}
            {acts
              .map(({ name, spelling }) =>
                spelling ? `${name} (${ta("actSpelledOnPage", { name: spelling })})` : name,
              )
              .join(" · ")}
            <ul>
              {pages.map(({ url, checkedAt }) => (
                <li key={url}>
                  <time dateTime={checkedAt}>{checkedAt.slice(0, 10)}</time>{" "}
                  <a href={url} rel="noreferrer" target="_blank">
                    {url}
                  </a>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </article>
  );
}
