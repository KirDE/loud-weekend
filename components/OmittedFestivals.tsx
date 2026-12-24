"use client";

import Link from "next/link";
import type { Festival } from "@/lib/domain/festival";
import { useLanguage } from "./LanguageProvider";

/** Names the festivals that a filter leaves out because the fact it needs is unknown. */
export function OmittedFestivals({
  reason,
  festivals,
}: {
  reason: "genreUnknown" | "distanceUnknown";
  festivals: Festival[];
}) {
  const { t } = useLanguage();
  if (!festivals.length) return null;
  return (
    <details className="mapTextList">
      <summary>{t(reason, { count: festivals.length })}</summary>
      <ul>
        {festivals.map((item) => (
          <li key={item.slug}>
            <Link href={`/festivals/${item.slug}/`}>{item.name}</Link>
            {item.city && ` · ${item.city}`}
          </li>
        ))}
      </ul>
    </details>
  );
}
