import type { EnumValue } from "./database.ts";

// Fact kinds, not assertions that an amenity exists. Missing rows remain unknown.
export const campingDescriptionFields = [
  "camping",
  "accessibility",
  "facilities",
  "motorhomes",
  "viewing",
  "electricity",
  "showers",
  "toilets",
  "lockers",
  "water",
  "cashless",
  "reentry",
  "ageRules",
  "schedule",
  "caveats",
] as const satisfies readonly Exclude<EnumValue<"EditionCampingField">, "arrival">[];
