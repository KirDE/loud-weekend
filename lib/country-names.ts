const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const regionCodes = letters.flatMap((first) => letters.map((second) => first + second));
const regionNames = (locale: string) =>
  new Intl.DisplayNames([locale], { type: "region", fallback: "none" });

/** Translate a stored English country name. A city, region or unknown name stays as published. */
export function localizedCountryName(name: string, locale: string) {
  // Georgia is also a US state, so this name alone does not identify the country.
  if (name === "Georgia") return name;
  const english = regionNames("en");
  const code = regionCodes.find((candidate) => english.of(candidate) === name);
  return (code && regionNames(locale).of(code)) || name;
}
