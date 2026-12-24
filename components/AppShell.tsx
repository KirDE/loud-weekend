"use client";

import { usePathname } from "next/navigation";
import { SiteFooter, SiteHeader } from "./SiteChrome";
import { useLanguage } from "./LanguageProvider";
import { followEarlyClick } from "./followEarlyClick";

export function AppShell({
  children,
  showLegalLinks,
}: {
  children: React.ReactNode;
  showLegalLinks: boolean;
}) {
  const pathname = usePathname();
  const { t, ta } = useLanguage();
  const admin = pathname?.startsWith("/admin") ?? false;

  return (
    <>
      <a className="skipLink" href="#main-content">
        {admin ? ta("skip") : t("skip")}
      </a>
      {!admin && <SiteHeader />}
      <main
        id="main-content"
        className={admin ? "adminPage" : undefined}
        onClickCapture={followEarlyClick}
      >
        {children}
      </main>
      {!admin && <SiteFooter showLegalLinks={showLegalLinks} />}
    </>
  );
}
