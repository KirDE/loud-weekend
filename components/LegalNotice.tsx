import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { legalNotices, type LegalPage } from "@/lib/legal-notices";
import { legalLabels } from "@/lib/privacy-copy";
import { requestLanguage } from "@/lib/request-language";

export async function noticeMetadata(page: LegalPage): Promise<Metadata> {
  if (!legalNotices()) notFound();
  return {
    title: legalLabels[await requestLanguage()][page],
    alternates: { canonical: `/${page}/` },
  };
}

export async function LegalNotice({ page }: { page: LegalPage }) {
  const notices = legalNotices();
  if (!notices) notFound();
  const language = await requestLanguage();
  const content = notices[language];
  return (
    <article className="siteInformation" lang={language}>
      <h1>{legalLabels[language][page]}</h1>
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
