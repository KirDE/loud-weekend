type LineupQuality = {
  names: string[];
  warnings: string[];
};

const navigationLabel = new RegExp(
  "^(?:artists?|artistas?|artistes?|artyst(?:a|i)|artyści|line[" +
    " -]?up(?:\\s+\\d+)?|performers?|program(?:me|a)?|bands?|more|m" +
    "enu|home|news|tickets?)\\s*[,.:;!\\-]*$",
  "iu",
);
// Accents are optional: capitals are often written without them.
const weekday =
  "(?:mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday" +
  "|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonnabend|sonntag" +
  "|lun|mar|mer|jeu|ven|sam|dim|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche" +
  "|mi[ée]|jue|vie|s[áa]b|dom|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo)";
const month =
  "(?:january|february|march|april|may|june|july|august|september|october|november|december" +
  "|januar|februar|m[äa]rz|mai|juni|juli|oktober|dezember" +
  "|janvier|f[ée]vrier|mars|avril|juin|juillet|ao[ûu]t|septembre|octobre|novembre|d[ée]cembre" +
  "|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)";
const monthStem =
  "(?:janv?|ene|feb|f[ée]vr?|m[aä]r|apr|avr|abr|may|mai|jun|juil?|jul|aug|ao[ûu]|ago|sept?|o[ck]t|nov|d[eé]c|dez|dic)";
const ordinal = "(?:st|nd|rd|th|er|\\.?º)";
// A weekday with an optional day number: "Friday", "Sat.", "Fri 18", "Friday, 18.", "Friday the 18th".
const dayNumber = `\\d{1,2}(?:${ordinal}|\\.)?`;
const day = `${weekday}(?:[.,]*\\s+(?:the\\s+)?${dayNumber}|\\.)?`;
const monthDay = `${month}\\s+${dayNumber}`;
const year = "\\s+(?:de\\s+)?20\\d{2}";
// Words that lead to a date or join two dates: "on Friday 2", "desde el viernes 2 hasta el domingo 4".
const dateWord =
  "(?:on|by|this|from|to|till|until|through|thru|and|or|between" +
  "|am|ab|den|dem|diese[mnr]|von|vom|bis|zum|und|oder|zwischen" +
  "|ce|le|les|du|au|à|et|ou|d[èe]s|jusqu['’]au|entre|este|el|los|del|al|y|desde|hasta)";
// An accented letter ends no word for \b, so "Mié" needs this end instead.
const wordEnd = "(?![\\p{L}\\d])";
// \W would take an "à" as well, and a long label full of them would then block for seconds.
const gap = "[^\\p{L}\\d]+";
const timeUnit = "(?:days?|hours?|minutes?|seconds?|tage|stunden|minuten|sekunden)";
// Bands use the same words (Three Days Grace, Sam Fender, Stage Dolls), so match label shapes, not words.
const dateOrSchedule = new RegExp(
  [
    "\\b\\d{1,2}[.:]\\d{2}\\b",
    `\\b${dayNumber}\\s+(?:(?:de|of)\\s+)?(?:${month}\\b|${monthStem}\\.?(?:${year}|[)\\]]?$))`,
    `(?!^${monthDay}$)\\b${month}\\s+\\d+${ordinal}?${wordEnd}`,
    `\\b${weekday}\\W+(?:the\\s+)?${dayNumber}(?:\\s*[-–/.]\\s*\\d|,?\\s+(?:(?:de|of)\\s+)?${monthStem})`,
    `\\b${weekday}\\W+${monthStem}\\p{L}*\\.?\\s+\\d`,
    `\\b${weekday}[.,]?\\s+(?:at\\s+)?\\d{1,2}\\s*(?:[ap]\\.?m|h(?:\\d{2})?|uhr)\\b`,
    `\\b(?!mar a mar\\b)${day}${gap}(?:${dateWord}${gap}|[ao]\\s+){0,2}${weekday}${wordEnd}`,
    `^[([]?${day}(?:\\s*[:|,)\\]]|\\s+[-–—/]\\s)`,
    `(?:[|:/,([]\\s*|\\s[-–—]\\s+)${day}[)\\]]?$`,
    `\\b(?:${weekday}\\s+line[ -]?up|line[ -]?up\\s+${weekday})${wordEnd}`,
    "(?<!^)\\bstage\\b|^stage\\b(?!\\s+\\p{L}{2})|\\b(?:scène|bühne|escenario)\\b",
    "(?<![\\p{L}\\d])(?:days?|tag|jour|d[ií]a)\\s+\\d",
    `\\b${timeUnit}\\s+(?:left|remaining|to\\s+go)\\b`,
    `\\d\\s+${timeUnit}\\s+(?:until|bis)\\b`,
    `^(?:noch\\s+|countdown\\W+)?(?:\\d+\\s+)?${timeUnit}(?:[\\s,:]+\\d+\\s+${timeUnit})*$`,
  ].join("|"),
  "iu",
);
// "Thursday", "Wednesday 13" and "October 31" are bands. Two or more such labels in one list are its day headings.
const dayLabel = new RegExp(`^(?:${day}|${monthDay})$`, "iu");
// Text before the weekday of a date that is no complete name. The date then stays, and the entry is refused.
// "de", "o" and "a" are no general date words, because names use them too (Mar de Grises, Karen O, Mar a Mar).
// "la" and "the" keep "C'est la Vie 4 July" and "Empire of the Sun 4 July" from losing their last word.
const openText = [
  `(?:^|\\s)(?:${dateWord}|de|la|the)\\s`,
  `(?:\\b${weekday}|\\d)[.,]?\\s[ao]\\s`,
  "[&/:·•@]\\s*",
  // Nothing but days: "Friday 2 - Saturday 3 July". "Ruby Tuesday - Friday 4 July" is a band with its day.
  // "Del Mar" is a name, but "del mar 2" is a day.
  `^[^\\p{L}\\d]*(?:(?:(?:(?:${dateWord}|de)\\s)+(?!mar[.,]?\\s\\D))?` +
    `(?:${weekday}|(?:(?:the|${month})\\s)?\\d{1,2}${ordinal}?)${gap})+`,
].join("|");
const fullDate = `${weekday}[.,]?\\s+${dayNumber}\\s+(?:de\\s+)?${month}(?:${year})?\\s*$`;
// A comma after the weekday needs a separator before it: "Empire of the Sun, 4 July 2027" is not "Empire of the".
const trailingDate = new RegExp(
  `\\s*(?:[-–—|,]\\s*|(?<![\\p{L}\\p{M}\\d])(?!${weekday},))(?=${fullDate})(?<!${openText}).*`,
  "iu",
);

function normalize(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .replace(trailingDate, "")
    .replace(/\s*[-–—|,]\s*$/, "")
    .trim();
}

export function validateGenericLineup(values: string[]): LineupQuality {
  const names: string[] = [];
  const warnings = new Set<string>();
  const exactSpellings = new Set<string>();
  const hasDayHeadings =
    values.filter((raw) => dayLabel.test(normalize(raw).normalize("NFC"))).length > 1;
  for (const raw of values) {
    const name = normalize(raw);
    if (!name || navigationLabel.test(name)) {
      warnings.add(`Rejected lineup navigation label: ${raw.trim() || "(empty)"}`);
      continue;
    }
    const text = name.normalize("NFC");
    if (dateOrSchedule.test(text) || (hasDayHeadings && dayLabel.test(text))) {
      warnings.add(`Rejected lineup schedule/date/stage text: ${raw.trim()}`);
      continue;
    }
    if (name.length > 100) {
      warnings.add(`Ambiguous long lineup container requires review: ${name.slice(0, 120)}`);
      continue;
    }
    const spelling = text.toLocaleLowerCase();
    if (exactSpellings.has(spelling)) continue;

    // Case and encoding variants are duplicates; a looser match is not identity proof.
    const competingName = names.find(
      (existing) => existing.localeCompare(name, undefined, { sensitivity: "base" }) === 0,
    );
    if (competingName) warnings.add(`Ambiguous lineup spellings: ${competingName} / ${name}`);
    exactSpellings.add(spelling);
    names.push(name);
  }
  return { names, warnings: [...warnings] };
}
