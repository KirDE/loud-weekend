import { z } from "zod";

export type LegalPage = "impressum" | "privacy";

const text = z.string().trim().min(1);
const notice = z.object({
  impressum: z.array(text).min(1),
  privacy: z.array(z.object({ heading: text, paragraphs: z.array(text).min(1) })).min(1),
});
const notices = z.object({ en: notice, de: notice, ru: notice });

export function legalNotices(raw = process.env.LEGAL_NOTICES_JSON) {
  if (!raw) return null;
  try {
    const result = notices.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
