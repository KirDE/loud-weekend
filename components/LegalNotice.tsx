import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isLanguage } from "@/lib/language-preference";
import { legalNotices, type LegalPage } from "@/lib/legal-notices";
import { legalLabels } from "@/lib/privacy-copy";

export type LocalizedPageProps = { params: Promise<{ lang: string }> };

export async function noticeMetadata(
  { params }: LocalizedPageProps,
  page: LegalPage,
): Promise<Metadata> {
  const { lang } = await params;
  if (!isLanguage(lang) || !legalNotices()) notFound();
  return {
    title: legalLabels[lang][page],
    alternates: {
      canonical: `/${lang}/${page}/`,
      languages: Object.fromEntries(
        ["en", "de", "ru", "x-default"].map((key) => [
          key,
          `/${key === "x-default" ? "en" : key}/${page}/`,
        ]),
      ),
    },
  };
}

export async function LegalNotice({ params, page }: LocalizedPageProps & { page: LegalPage }) {
  const { lang } = await params;
  const notices = legalNotices();
  if (!isLanguage(lang) || !notices) notFound();
  const content = notices[lang];
  return (
    <article className="siteInformation" lang={lang}>
      <h1>{legalLabels[lang][page]}</h1>
      {page === "impressum"
        ? content.impressum.map((paragraph, index) => <p key={index}>{paragraph}</p>)
        : content.privacy.map((section, index) => (
            <section key={index}>
              <h2>{section.heading}</h2>
              {section.paragraphs.map((paragraph, position) => (
                <p key={position}>{paragraph}</p>
              ))}
            </section>
          ))}
    </article>
  );
}
