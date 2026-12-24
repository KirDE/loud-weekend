"use client";

import type { MissingFactDiagnostics } from "@/lib/ingestion/missing-facts";
import { useLanguage } from "./LanguageProvider";

export function AdminMissingFacts({ editions }: { editions: MissingFactDiagnostics }) {
  const { ta } = useLanguage();
  if (!editions.length) return null;
  return (
    <article className="adminPanel">
      <h3>{ta("missingFacts")}</h3>
      <ul>
        {editions.map(({ id, slug, year, datesMissing, lineupMissing, sources }) => (
          <li key={id}>
            {slug} {year}:{" "}
            {[datesMissing && ta("datesMissing"), lineupMissing && ta("lineupMissing")]
              .filter(Boolean)
              .join(", ")}
            <ul>
              {!sources.length && <li>{ta("sourceMissing")}</li>}
              {sources.map((source) => (
                <li key={source.id}>
                  {ta(source.reason)}:{" "}
                  <a href={source.url} rel="noreferrer" target="_blank">
                    {source.url}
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
