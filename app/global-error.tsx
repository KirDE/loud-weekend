"use client";

import { ErrorPage } from "@/components/ErrorPage";
import { LanguageProvider } from "@/components/LanguageProvider";
import { chooseLanguage, isLanguage, savedChoice } from "@/lib/language-preference";
import { fontVariables } from "./fonts";
import "./globals.css";

/** Replaces the root layout when the layout itself fails, so it uses as little of it as possible. */
export default function GlobalError({ error }: { error: unknown }) {
  // Browser errors lead here, but a build may also render this file without a document.
  const page = typeof document === "undefined" ? undefined : document;
  const shown = page?.documentElement.lang;
  const language = isLanguage(shown)
    ? shown
    : chooseLanguage(null, savedChoice(), page ? navigator.languages.join() : null);
  const theme = /(?:^|; )lw_theme=dark/.test(page?.cookie ?? "") ? "dark" : "light";
  return (
    <html lang={language} data-theme={theme} className={fontVariables}>
      <body>
        <LanguageProvider initialLanguage={language}>
          <header className="siteHeader">
            <a className="brand" href={`${process.env.NEXT_PUBLIC_BASE_PATH || ""}/`}>
              <span className="brandMark">LW</span>
              <span>Loud Weekend</span>
            </a>
          </header>
          <main>
            <ErrorPage failure={{ error, onRetry: () => window.location.reload() }} />
          </main>
        </LanguageProvider>
      </body>
    </html>
  );
}
