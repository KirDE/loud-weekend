export const hiddenHtmlEvidence = (attrs: Record<string, string>) =>
  Object.hasOwn(attrs, "hidden") ||
  Object.hasOwn(attrs, "inert") ||
  attrs["aria-hidden"]?.trim().toLowerCase() === "true" ||
  /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:[;\s!]|$))/i.test(
    attrs.style ?? "",
  );

export function normalizeRecipeText(value: string) {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}
