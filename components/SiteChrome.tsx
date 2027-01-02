"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { festivalGuides, guideTopics } from "@/lib/festival-guides";
import { LanguagePicker } from "./LanguagePicker";
import { useLanguage } from "./LanguageProvider";
import { useTheme } from "./ThemeProvider";
import { projectRepository } from "@/lib/site-information";
import { AnalyticsPreference } from "./AnalyticsPreference";
import { AccountMenu } from "./AccountMenu";
import { followEarlyClick } from "./followEarlyClick";
import { legalLabels } from "@/lib/privacy-copy";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";

/** Each link with the pages of its section. */
const headerLinks = [
  ["/", "festivals", /^\/festivals\//],
  ["/planner/", "myPlan", /^\/planner\//],
  ["/notifications/", "notifications", /^\/notifications\//],
  ["/browse/", "browseCatalogue", /^\/(?:countries|months|editions|archive|artists)\//],
  ["/about/", "aboutData", /^\/about\//],
] as const;

export function SiteHeader() {
  const { t } = useLanguage();
  const pathname = `${usePathname() ?? ""}/`.replace("//", "/");
  return (
    <header className="siteHeader" onClickCapture={followEarlyClick}>
      <Link className="brand" href="/">
        <span className="brandMark">LW</span>
        <span>Loud Weekend</span>
      </Link>
      <nav>
        {headerLinks.map(([href, label, section]) => (
          <Link
            key={href}
            href={href}
            aria-current={
              pathname === href ? "page" : section.test(pathname) ? "location" : undefined
            }
          >
            {/* Phones show this instead of the longest name, so that all links fit in one row. */}
            {label === "notifications" && (
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 1a6 6 0 0 0-6 6v5l-2 3h16l-2-3V7a6 6 0 0 0-6-6M7 16a3 3 0 0 0 6 0z" />
              </svg>
            )}
            <span>{t(label)}</span>
          </Link>
        ))}
      </nav>
      <AccountMenu />
    </header>
  );
}

export function SiteFooter({ showLegalLinks }: { showLegalLinks: boolean }) {
  const { language, t } = useLanguage();
  const { theme, toggleTheme } = useTheme();
  const themeLabel = { en: "Dark mode", de: "Dunkelmodus", ru: "Тёмная тема" }[language];
  const guidesLabel = { en: "Festival guides", de: "Festival-Ratgeber", ru: "Гиды по фестивалям" }[
    language
  ];
  return (
    <footer className="siteFooter" onClickCapture={followEarlyClick}>
      <span>Loud Weekend · {t("region")}</span>
      <span>{t("footerNote")}</span>
      <div className="siteFooterLinks">
        {showLegalLinks && (
          <>
            <Link href="/impressum/">{legalLabels[language].impressum}</Link>
            <Link href="/privacy/">{legalLabels[language].privacy}</Link>
          </>
        )}
        <Link href="/announcements/">{publicHistoryCopy[language].timeline}</Link>
        <Link href="/submit/">{t("submitFestival")}</Link>
        <Link href="/about/">{t("aboutData")}</Link>
        <Link href="/faq/">{t("siteFaq")}</Link>
        <a href={projectRepository}>{t("sourceCode")}</a>
      </div>
      <div className="footerPreferences">
        <LanguagePicker className="languagePicker" />
        <button
          type="button"
          className="themeToggle"
          role="switch"
          aria-checked={theme === "dark"}
          onClick={toggleTheme}
        >
          <span aria-hidden="true">{theme === "dark" ? "☾" : "☀"}</span> {themeLabel}
        </button>
      </div>
      <AnalyticsPreference />
      <nav className="footerGuides" aria-label={guidesLabel}>
        {guideTopics.map((topic) => (
          <Link key={topic} href={`/guides/${topic}/`}>
            {festivalGuides[topic][language].title}
          </Link>
        ))}
      </nav>
    </footer>
  );
}
