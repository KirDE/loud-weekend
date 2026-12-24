"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import type { AddressMatch } from "@/lib/catalog/address-matches";
import { errorPageCopy } from "@/lib/error-page-copy";
import Link from "./CatalogLink";
import { useLanguage } from "./LanguageProvider";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

/** The page asks for the matches itself, because Next renders not-found.tsx along with every page. */
function AddressMatches({ pathname }: { pathname: string }) {
  const title = errorPageCopy[useLanguage().language].matches;
  const [matches, setMatches] = useState<AddressMatch[]>([]);
  useEffect(() => {
    const [, kind, slug] =
      /^\/(?:en\/|de\/|ru\/)?(artists|festivals)\/([^/]+)/.exec(pathname) ?? [];
    if (!slug) return;
    const request = new AbortController();
    // The path is already percent-encoded, except for the character that separates parameters.
    const query = `kind=${kind}&slug=${slug.replaceAll("&", "%26")}`;
    fetch(`${basePath}/api/catalog/address-matches/?${query}`, { signal: request.signal })
      .then((response) => (response.ok ? response.json() : { matches: [] }))
      .then((body) => setMatches(body.matches))
      .catch(() => undefined);
    return () => request.abort();
  }, [pathname]);
  return (
    <div className="catalogueGroups" aria-live="polite">
      {matches.length > 0 && (
        <section>
          <h2>{title}</h2>
          <ul>
            {matches.map(({ name, href }) => (
              <li key={href}>
                <Link href={href}>{name}</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/**
 * The body of the not-found page and, with `failure`, of the error pages. It works without the database.
 * The link to the festivals is a plain one: a new document also leaves a broken page state behind.
 */
export function ErrorPage({ failure }: { failure?: { error: unknown; onRetry: () => void } }) {
  const { language, t } = useLanguage();
  const pathname = usePathname() ?? "";
  const copy = errorPageCopy[language];
  // Never show the message. The digest is the hash that the server logs together with the error.
  const digest = (failure?.error as { digest?: string } | null | undefined)?.digest;
  const title = failure ? copy.failedTitle : copy.missingTitle;
  return (
    <div className="directoryPage errorPage">
      {/* Otherwise the tab keeps the title of the page that failed or called notFound(). */}
      <title>{`${title} · Loud Weekend`}</title>
      <h1>{title}</h1>
      <p role={failure && "alert"}>{failure ? copy.failedText : copy.missingText}</p>
      {failure && (
        <button type="button" className="primaryButton" onClick={failure.onRetry}>
          {copy.retry}
        </button>
      )}
      {digest && (
        <p>
          {copy.reference}: {digest}
        </p>
      )}
      {/* The home page reads these fields as a shared search, see lib/discovery-share.ts. */}
      <form role="search" action={`${basePath}/`}>
        <input type="hidden" name="filters" value="1" />
        <label className="browseArtistSearch">
          {t("filterSearch")}
          <input type="search" name="q" maxLength={120} />
        </label>
        <button type="submit" className="outlineButton">
          {copy.search}
        </button>
        <a className="outlineButton" href={`${basePath}/`}>
          {t("allFestivals")}
        </a>
      </form>
      {!failure && <AddressMatches key={pathname} pathname={pathname} />}
    </div>
  );
}
