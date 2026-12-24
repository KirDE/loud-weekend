import type { Metadata, Viewport } from "next";
import { ThemeProvider } from "@/components/ThemeProvider";
import { cookies } from "next/headers";
import { headers } from "next/headers";
import type { Language } from "@/components/LanguageProvider";
import { LanguageProvider } from "@/components/LanguageProvider";
import { LocalPlannerProvider } from "@/components/LocalPlanner";
import { TodayProvider } from "@/components/Today";
import { ServiceWorkerRegistration } from "@/components/ServiceWorkerRegistration";
import { PrivacyAnalytics } from "@/components/PrivacyAnalytics";
import { AppShell } from "@/components/AppShell";
import { legalNotices } from "@/lib/legal-notices";
import { fontVariables } from "./fonts";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://loudweekend.eu"),
  title: { default: "Loud Weekend", template: "%s · Loud Weekend" },
  description:
    "Europe's rock and metal festivals: dates, lineups, tickets, playlists and setlists.",
  manifest: "/manifest.webmanifest",
  robots: { index: true, follow: true },
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml", sizes: "any" }],
    apple: [{ url: "/apple-icon.png", type: "image/png", sizes: "180x180" }],
  },
  // A title or description here would replace every page's own text in link previews.
  openGraph: { type: "website" },
};

export const viewport: Viewport = { themeColor: "#171712" };

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const theme = (await cookies()).get("lw_theme")?.value === "dark" ? "dark" : "light";
  const requested = (await headers()).get("x-festival-locale");
  const language: Language = requested === "de" || requested === "ru" ? requested : "en";

  return (
    <html
      lang={language}
      data-theme={theme}
      data-scroll-behavior="smooth"
      className={fontVariables}
    >
      <body>
        <ThemeProvider initialTheme={theme}>
          <LanguageProvider initialLanguage={language}>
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
