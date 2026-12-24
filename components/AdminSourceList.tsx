"use client";

import Link from "next/link";
import { useEffect } from "react";
import type { SourceHealth } from "@/lib/ingestion/source-detail";
import { useLanguage } from "./LanguageProvider";
import { codeText, sourceCopy } from "./sourceCopy";

const quiet = ({ state }: SourceHealth) => ["working", "waiting", "paused"].includes(state);

export function AdminSourceList({ sources }: { sources: SourceHealth[] }) {
  const { language, locale, ta } = useLanguage();
  const t = sourceCopy[language];
  // The page of a source links back to its entry here. Opening the section later keeps the focus.
  useEffect(() => {
    const entry = document.getElementById(window.location.hash.slice(1));
    const group = entry?.closest("details");
    if (group) group.open = true;
    if (document.activeElement === document.body) entry?.focus();
  }, []);
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const time = (value: Date | null) => (value ? `${date.format(value)} UTC` : "—");
  const list = (entries: SourceHealth[]) => (
    <ul>
      {entries.map((source) => (
        <li key={source.id}>
          <Link
            id={`source-${source.id}`}
            className="correctionQueueLink"
            href={`/admin/sources/${source.id}/`}
          >
            {source.festivalSlug} {source.editionYear} · {source.url.replace(/^https?:\/\//, "")}
          </Link>
          <p>
            <strong>{t.states[source.state]}</strong>
            {source.lastError && ` · ${codeText(t.kinds, source.lastError)}`}
            {source.consecutiveFailures > 0 &&
              ` · ${ta("failures")}: ${source.consecutiveFailures}` +
                ` · ${ta("since")}: ${time(source.failureStartedAt)}`}
            {source.state !== "notChecked" && ` · ${ta("nextCheck")}: ${time(source.nextRunAt)}`}
          </p>
        </li>
      ))}
    </ul>
  );
  const others = sources.filter(quiet);
  return (
    <article className="adminPanel" style={{ gridColumn: "1 / -1" }}>
      <h3>{t.sources}</h3>
      {list(sources.filter((source) => !quiet(source)))}
      {others.length > 0 && (
        <details>
          <summary>
            {t.others}: {others.length}
          </summary>
          {list(others)}
        </details>
      )}
    </article>
  );
}
