import type { Language } from "./language-preference";

type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

const festivalForms: Record<Language, PluralForms> = {
  en: { one: "festival", other: "festivals" },
  de: { one: "Festival", other: "Festivals" },
  ru: { one: "фестиваль", few: "фестиваля", many: "фестивалей", other: "фестиваля" },
};

/** The noun that follows a festival count; the standalone navigation label stays in the dictionary. */
export function festivalNoun(language: Language, count: number) {
  const forms = festivalForms[language];
  return forms[new Intl.PluralRules(language).select(count)] ?? forms.other;
}
