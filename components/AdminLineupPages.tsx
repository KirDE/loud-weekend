"use client";

import type { LineupPageDiagnostics } from "@/lib/ingestion/lineup-pages";
import { useLanguage } from "./LanguageProvider";

export function AdminLineupPages({ full, unknown, excerpts }: LineupPageDiagnostics) {
  const { ta } = useLanguage();
  return (
    <article className="adminPanel">
      <h3>{ta("lineupPages")}</h3>
      <dl>
        <div>
          <dt>{ta("lineupPageExcerpt")}</dt>
          <dd>{excerpts.length}</dd>
        </div>
        <div>
          <dt>{ta("lineupPageFull")}</dt>
          <dd>{full}</dd>
        </div>
        <div>
          <dt>{ta("lineupPageUnknown")}</dt>
          <dd>{unknown}</dd>
        </div>
      </dl>
      {excerpts.length > 0 && (
        <>
          <p>{ta("lineupExcerptHelp")}</p>
          <ul>
            {excerpts.map(({ id, festivalSlug, editionYear, url }) => (
              <li key={id}>
                {festivalSlug} {editionYear}:{" "}
                <a href={url} rel="noreferrer" target="_blank">
                  {url}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </article>
  );
}
