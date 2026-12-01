const PREFERENCE_KEY = "lw-analytics-consent-v1";
export const ANALYTICS_CONSENT_HEADER = "x-lw-analytics-consent";
// An unsuccessful write must not revive stale consent within this tab.
let preferenceWriteFailed = false;

export function analyticsAllowed() {
  try {
    return !preferenceWriteFailed && globalThis.localStorage.getItem(PREFERENCE_KEY) === "yes";
  } catch {
    return false;
  }
}

export function setAnalyticsPreference(allowed) {
  try {
    if (allowed) globalThis.localStorage.setItem(PREFERENCE_KEY, "yes");
    else globalThis.localStorage.removeItem(PREFERENCE_KEY);
    preferenceWriteFailed = false;
    return true;
  } catch {
    preferenceWriteFailed = true;
    return false;
  }
}

const LOCALES = new Set(["en", "de", "ru"]);

export function privacySignalEnabled(navigatorLike) {
  return navigatorLike.doNotTrack === "1" || navigatorLike.globalPrivacyControl === true;
}

export function pageViewPayload(pathname, documentLike) {
  const path = pathname.startsWith("/") ? pathname.split(/[?#]/, 1)[0] : "/";
  const firstSegment = path.split("/")[1]?.toLowerCase();
  const documentLocale = documentLike.documentElement?.lang?.split("-")[0]?.toLowerCase();
  const locale = LOCALES.has(firstSegment)
    ? firstSegment
    : LOCALES.has(documentLocale)
      ? documentLocale
      : "en";
  return { path, locale };
}

export function sendPrivacyPageView({ endpoint, pathname, navigator, document }) {
  const path = pathname.replace(/[?#].*$/, "");
  if (
    !endpoint ||
    !analyticsAllowed() ||
    privacySignalEnabled(navigator) ||
    /(?:^|\/)share(?:\/|$)/.test(path)
  )
    return false;
  const body = JSON.stringify(pageViewPayload(pathname, document));
  void fetch(endpoint, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", [ANALYTICS_CONSENT_HEADER]: "1" },
    mode: "same-origin",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    keepalive: true,
  }).catch(() => {});
  return true;
}
