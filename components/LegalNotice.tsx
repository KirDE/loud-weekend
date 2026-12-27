import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { Language } from "@/lib/language-preference";
import { legalNotices, type LegalPage } from "@/lib/legal-notices";
import { legalLabels } from "@/lib/privacy-copy";
import { requestLanguage } from "@/lib/request-language";
import { LegalNoticeText } from "./LegalNoticeText";

export async function noticeMetadata(page: LegalPage): Promise<Metadata> {
  if (!legalNotices()) notFound();
  return {
    title: legalLabels[await requestLanguage()][page],
    alternates: { canonical: `/${page}/` },
  };
}

export function LegalNotice({ page }: { page: LegalPage }) {
  const notices = legalNotices();
  if (!notices) notFound();
  const sections = (language: Language) =>
    page === "privacy" ? notices[language].privacy : [{ paragraphs: notices[language].impressum }];
  return (
    <LegalNoticeText
      page={page}
      notices={{ en: sections("en"), de: sections("de"), ru: sections("ru") }}
    />
  );
}
