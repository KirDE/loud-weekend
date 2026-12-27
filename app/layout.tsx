import type { Metadata, Viewport } from "next";
import { ThemeProvider } from "@/components/ThemeProvider";
import { cookies } from "next/headers";
import { LanguageProvider } from "@/components/LanguageProvider";
import { LocalPlannerProvider } from "@/components/LocalPlanner";
import { TodayProvider } from "@/components/Today";
import { ServiceWorkerRegistration } from "@/components/ServiceWorkerRegistration";
import { PrivacyAnalytics } from "@/components/PrivacyAnalytics";
import { AppShell } from "@/components/AppShell";
import { legalNotices } from "@/lib/legal-notices";
import { accountLanguage, requestLanguage } from "@/lib/request-language";
import { siteInformation } from "@/lib/site-information";
import { fontVariables } from "./fonts";
import "./globals.css";

const siteMetadata: Metadata = {
  metadataBase: new URL("https://loudweekend.eu"),
  title: { default: "Loud Weekend", template: "%s · Loud Weekend" },
  manifest: "/manifest.webmanifest",
  robots: { index: true, follow: true },
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml", sizes: "any" }],
    apple: [{ url: "/apple-icon.png", type: "image/png", sizes: "180x180" }],
  },
  // A title or description here would replace every page's own text in link previews.
  openGraph: { type: "website" },
};

/** Pages without a description of their own use the one of the site. */
export async function generateMetadata(): Promise<Metadata> {
  return {
    ...siteMetadata,
    description: siteInformation[await requestLanguage()].aboutDescription,
  };
}

export const viewport: Viewport = { themeColor: "#171712" };

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const [language, account, jar] = await Promise.all([
    requestLanguage(),
    accountLanguage(),
    cookies(),
  ]);
  const theme = jar.get("lw_theme")?.value === "dark" ? "dark" : "light";

  return (
    <html
      lang={language}
      data-theme={theme}
      data-scroll-behavior="smooth"
      className={fontVariables}
    >
      <body>
        <ThemeProvider initialTheme={theme}>
          <LanguageProvider initialLanguage={language} account={account}>
            <LocalPlannerProvider>
              <AppShell showLegalLinks={Boolean(legalNotices())}>
                <TodayProvider today={new Date().toISOString().slice(0, 10)}>
                  {children}
                </TodayProvider>
              </AppShell>
              <ServiceWorkerRegistration />
              <PrivacyAnalytics />
            </LocalPlannerProvider>
          </LanguageProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
