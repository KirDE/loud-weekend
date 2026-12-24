import type { Festival } from "./domain/festival.ts";

/** City and country in the reader's language. An unknown part leaves no separator. */
export function festivalPlace(
  item: Pick<Festival, "city" | "country" | "countryCode">,
  locale: string,
) {
  const regions = new Intl.DisplayNames([locale], { type: "region", fallback: "none" });
  const country = item.country?.trim() && (regions.of(item.countryCode) ?? item.country.trim());
  return [item.city?.trim(), country].filter(Boolean).join(", ");
}
