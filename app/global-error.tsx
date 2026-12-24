"use client";

import { usePathname } from "next/navigation";
import { ErrorPage } from "@/components/ErrorPage";
import { LanguageProvider } from "@/components/LanguageProvider";
import { isLanguage } from "@/lib/language-preference";
import { fontVariables } from "./fonts";
import "./globals.css";

/** Replaces the root layout when the layout itself fails, so it uses as little of it as possible. */
export default function GlobalError({ error }: { error: unknown }) {
  // The language that proxy.ts gives this address. A saved choice still wins in the provider.
  const prefix = usePathname()?.split("/")[1];
  const language = isLanguage(prefix) ? prefix : "en";
  // Browser errors lead here, but a build may also render this file without a document.
  const cookies = typeof document === "undefined" ? "" : document.cookie;
  const theme = /(?:^|; )lw_theme=dark/.test(cookies) ? "dark" : "light";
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
