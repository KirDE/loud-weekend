const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const regionCodes = letters.flatMap((first) => letters.map((second) => first + second));
const regionNames = (locale: string) =>
  new Intl.DisplayNames([locale], { type: "region", fallback: "none" });
// Unions, test locales and parts of countries that Intl names like a country.
const otherRegions = "AC CP CQ DG EA EU EZ IC QO TA UN XA XB ZZ".split(" ");

/** The countries to choose from. In English these are the stored names, one for each code. */
export function countryList(locale: string) {
  const names = regionNames(locale);
  return (
    regionCodes
      .filter((code) => names.of(code) && !otherRegions.includes(code))
      // A retired code such as DD resolves to its successor.
      .filter((code) => new Intl.Locale(`und-${code}`).region === code)
      .map((code) => ({ code, name: names.of(code)! }))
      .sort((left, right) => left.name.localeCompare(right.name, locale))
  );
}

/**
 * The names of a country in its own languages: those for which Intl has a locale of this country, such as
 * nl-BE and fr-BE. Each name also in capitals, because Greek and Turkish ones change more than the case.
 */
export function ownCountryNames(code: string) {
  return regionCodes.flatMap((letters) => {
    const locale = `${letters.toLowerCase()}-${code}`;
    const names = regionNames(locale);
    const name = names.resolvedOptions().locale === locale && names.of(code);
    return name ? [name, name.toLocaleUpperCase(locale)] : [];
  });
}

/** Translate a stored English country name. A city, region or unknown name stays as published. */
export function localizedCountryName(name: string, locale: string) {
  // Georgia is also a US state, so this name alone does not identify the country.
  if (name === "Georgia") return name;
  const english = regionNames("en");
  const code = regionCodes.find((candidate) => english.of(candidate) === name);
  return (code && regionNames(locale).of(code)) || name;
}
