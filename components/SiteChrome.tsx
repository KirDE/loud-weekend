"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { festivalGuides, guideTopics } from "@/lib/festival-guides";
import { useLanguage, type Language } from "./LanguageProvider";
import { useTheme } from "./ThemeProvider";
import { projectRepository } from "@/lib/site-information";
import { AnalyticsPreference } from "./AnalyticsPreference";
import { AccountMenu } from "./AccountMenu";
import { followEarlyClick } from "./followEarlyClick";
import { legalLabels } from "@/lib/privacy-copy";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";

export function SiteHeader() {
  const { language, t } = useLanguage();
  const pathname = usePathname() ?? "";
  const browseSection =
    /^\/(?:en\/|de\/|ru\/)?(?:countries|months|editions|archive|artists)(?:\/|$)/.test(pathname);
  const browseCurrent = /^\/browse\/?$/.test(pathname)
    ? "page"
    : browseSection
      ? "location"
      : undefined;
  return (
    <header className="siteHeader" onClickCapture={followEarlyClick}>
      <Link className="brand" href="/">
        <span className="brandMark">LW</span>
        <span>Loud Weekend</span>
      </Link>
      <nav>
        <Link href="/">{t("festivals")}</Link>
        <Link href="/planner/">{t("myPlan")}</Link>
        <Link href="/notifications/">{t("notifications")}</Link>
        <Link href="/browse/" aria-current={browseCurrent}>
          {t("browseCatalogue")}
        </Link>
        <Link href={`/${language}/about/`}>{t("aboutData")}</Link>
      </nav>
      <AccountMenu />
    </header>
  );
}

export function SiteFooter({ showLegalLinks }: { showLegalLinks: boolean }) {
  const { language, setLanguage, t } = useLanguage();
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
            <Link href={`/${language}/impressum/`}>{legalLabels[language].impressum}</Link>
            <Link href={`/${language}/privacy/`}>{legalLabels[language].privacy}</Link>
          </>
        )}
        <Link href={`/${language}/announcements/`}>{publicHistoryCopy[language].timeline}</Link>
        <Link href="/submit/">{t("submitFestival")}</Link>
        <Link href={`/${language}/about/`}>{t("aboutData")}</Link>
        <Link href={`/${language}/faq/`}>{t("siteFaq")}</Link>
        <a href={projectRepository}>{t("sourceCode")}</a>
      </div>
      <div className="footerPreferences">
        <label className="languagePicker">
          <span>{t("language")}</span>
          <select
            value={language}
            onChange={(event) => setLanguage(event.target.value as Language)}
            aria-label={t("language")}
          >
            <option value="en">English</option>
            <option value="de">Deutsch</option>
            <option value="ru">Русский</option>
          </select>
        </label>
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
          <Link key={topic} href={`/${language}/guides/${topic}/`}>
            {festivalGuides[topic][language].title}
          </Link>
        ))}
      </nav>
    </footer>
  );
}
