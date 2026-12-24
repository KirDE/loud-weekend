import type { Metadata } from "next";
import { isLanguage } from "@/lib/language-preference";
import { siteInformation } from "@/lib/site-information";

type Props = { children: React.ReactNode; params: Promise<{ lang: string }> };

/** Localized pages without a description of their own must not fall back to the English one. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { lang } = await params;
  return isLanguage(lang) ? { description: siteInformation[lang].aboutDescription } : {};
}

export default function LocalizedLayout({ children }: Props) {
  return children;
}
