import type { Language } from "./language-preference";

type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

const nounForms = {
  festival: {
    en: { one: "festival", other: "festivals" },
    de: { one: "Festival", other: "Festivals" },
    ru: { one: "фестиваль", few: "фестиваля", many: "фестивалей", other: "фестиваля" },
  },
  savedFestival: {
    en: { one: "saved festival", other: "saved festivals" },
    de: { one: "gespeichertes Festival", other: "gespeicherte Festivals" },
    ru: {
      one: "сохранённый фестиваль",
      few: "сохранённых фестиваля",
      many: "сохранённых фестивалей",
      other: "сохранённых фестиваля",
    },
  },
  artist: {
    en: { one: "artist", other: "artists" },
    de: { other: "Künstler" },
    ru: { one: "артист", few: "артиста", many: "артистов", other: "артиста" },
  },
  // After "73/74", which reads "73 of 74".
  artistOfTotal: {
    en: { one: "artist", other: "artists" },
    de: { other: "Künstler" },
    ru: { one: "артиста", other: "артистов" },
  },
  track: {
    en: { one: "track", other: "tracks" },
    de: { other: "Titel" },
    ru: { one: "трек", few: "трека", many: "треков", other: "трека" },
  },
  country: {
    en: { one: "country", other: "countries" },
    de: { one: "Land", other: "Länder" },
    ru: { one: "страна", few: "страны", many: "стран", other: "страны" },
  },
} satisfies Record<string, Record<Language, PluralForms>>;

// Russian puts the verb before the number and inflects it too, so these forms include the count.
const announcedActsForms: Record<Language, PluralForms> = {
  en: { one: "{count} announced act", other: "{count} announced acts" },
  de: { one: "{count} angekündigter Act", other: "{count} angekündigte Acts" },
  ru: {
    one: "объявлен {count} участник",
    few: "объявлено {count} участника",
    many: "объявлено {count} участников",
    other: "объявлено {count} участника",
  },
};

const moreForms: Record<Language, PluralForms> = {
  en: { other: "{count} more" },
  de: { one: "{count} weiterer", other: "{count} weitere" },
  ru: { other: "ещё {count}" },
};

/** The form that a count needs. Phrases that do not inflect in every language pass their own forms. */
export function pluralForm(language: Language, count: number, forms: PluralForms) {
  return forms[new Intl.PluralRules(language).select(count)] ?? forms.other;
}

/** The noun that follows a count; labels without a number stay in the dictionary. */
export function countedNoun(language: Language, count: number, noun: keyof typeof nounForms) {
  return pluralForm(language, count, nounForms[noun][language]);
}

export function festivalNoun(language: Language, count: number) {
  return countedNoun(language, count, "festival");
}

export function announcedActs(language: Language, count: number) {
  return pluralForm(language, count, announcedActsForms[language]).replace(
    "{count}",
    String(count),
  );
}

/** The first three acts or festivals. A longer list ends with the number of the others. */
export function leadingNames(language: Language, names: readonly string[]) {
  const rest = names.length - 3;
  const more = pluralForm(language, rest, moreForms[language]).replace("{count}", String(rest));
  return new Intl.ListFormat(language).format([...names.slice(0, 3), ...(rest > 0 ? [more] : [])]);
}
