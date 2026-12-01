export const ANALYTICS_CONSENT_HEADER: "x-lw-analytics-consent";
export function analyticsAllowed(): boolean;
export function setAnalyticsPreference(allowed: boolean): boolean;
export function privacySignalEnabled(
  navigatorLike: Navigator & { globalPrivacyControl?: boolean },
): boolean;
export function pageViewPayload(
  pathname: string,
  documentLike: Document,
): { path: string; locale: "en" | "de" | "ru" };
export function sendPrivacyPageView(input: {
  endpoint: string;
  pathname: string;
  navigator: Navigator & { globalPrivacyControl?: boolean };
  document: Document;
}): boolean;
