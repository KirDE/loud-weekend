import { cookies, headers } from "next/headers";
import { cache } from "react";
import { currentSession } from "@/lib/auth";
import { chooseLanguage, isLanguage, LANGUAGE_KEY } from "@/lib/language-preference";

/** The signed-in account and its language setting. Pages must also open while the database is unavailable. */
export const accountLanguage = cache(async () => {
  // Outside the try block: Next.js reports a page that it must not render in advance with an exception.
  await cookies();
  try {
    const session = await currentSession();
    if (!session) return null;
    const { language } = session.user;
    return { id: session.userId, language: isLanguage(language) ? language : null };
  } catch (error) {
    console.error("account_language_failed", error instanceof Error ? error.name : "unknown");
    return null;
  }
});

export const requestLanguage = cache(async () => {
  const [account, jar, list] = await Promise.all([accountLanguage(), cookies(), headers()]);
  return chooseLanguage(
    account?.language,
    jar.get(LANGUAGE_KEY)?.value,
    list.get("accept-language"),
  );
});
