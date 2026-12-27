export const supportedLanguages = ["en", "de", "ru"] as const;
export type Language = (typeof supportedLanguages)[number];
/** The explicit choice in this browser: the name of the local storage entry and of the cookie with the same value. */
export const LANGUAGE_KEY = "loud-weekend-language";
const COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

export function isLanguage(value: unknown): value is Language {
  return supportedLanguages.some((language) => language === value);
}

function acceptedLanguage(header: string) {
  return header
    .split(",")
    .map((entry) => {
      const [tag, ...parameters] = entry.trim().toLowerCase().split(";");
      const weight = parameters.map((item) => /^\s*q=([\d.]+)\s*$/.exec(item)?.[1]).find(Boolean);
      return { language: tag.split("-")[0], weight: Number(weight ?? 1) };
    })
    .filter(({ weight }) => weight > 0)
    .sort((left, right) => right.weight - left.weight)
    .map(({ language }) => language)
    .find(isLanguage);
}

/** The language of a page: account setting, explicit choice in this browser, `Accept-Language`, English. */
export function chooseLanguage(account: unknown, choice: unknown, acceptLanguage: string | null) {
  if (isLanguage(account)) return account;
  if (isLanguage(choice)) return choice;
  return acceptedLanguage(acceptLanguage ?? "") ?? "en";
}

/** Either store can be blocked, so one is enough. The cookie counts first: the server chose the page by it. */
export function savedChoice(): Language | undefined {
  const readers = [
    () => new RegExp(`(?:^|; )${LANGUAGE_KEY}=([^;]*)`).exec(document.cookie)?.[1],
    () => localStorage.getItem(LANGUAGE_KEY),
  ];
  for (const read of readers) {
    try {
      const value = read();
      if (isLanguage(value)) return value;
    } catch {
      /* Blocked. */
    }
  }
}

export function saveChoice(language: Language) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  const writers = [
    () => localStorage.setItem(LANGUAGE_KEY, language),
    () => {
      document.cookie =
        `${LANGUAGE_KEY}=${language}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax` + secure;
    },
  ];
  for (const write of writers) {
    try {
      write();
    } catch {
      /* Blocked. */
    }
  }
}
