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
const weekday =
  "(?:mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday" +
  "|lun|mar|mer|jeu|ven|sam|dim|lunes|martes|miércoles|jueves|viernes|sábado|domingo)";
const month = "(?:juni|june|july|juillet|julio|august|août|agosto)";
const monthStem =
  "(?:jan|ene|feb|fév|mar|apr|avr|abr|may|mai|jun|jui|jul|aug|aoû|ago|sep|oct|okt|nov|dec|déc|dic)";
// A weekday with an optional day number: "Friday", "Sat.", "Fri 18", "Friday, 18.", "Friday the 18th".
const dayNumber = "\\d{1,2}(?:st|nd|rd|th|er|\\.)?";
const day = `${weekday}(?:[.,]*\\s+(?:the\\s+)?${dayNumber}|\\.)?`;
const timeUnit = "(?:days?|hours?|minutes?|seconds?|tage|stunden|minuten|sekunden)";
// Bands use the same words (Three Days Grace, Sam Fender, Stage Dolls), so match label shapes, not words.
const dateOrSchedule = new RegExp(
  [
    "\\b\\d{1,2}[.:]\\d{2}\\b",
    `\\b${dayNumber}\\s+(?:(?:de|of)\\s+)?${month}\\b`,
    `\\b${month}\\s+\\d`,
    `\\b${weekday}\\W+(?:the\\s+)?${dayNumber}(?:\\s*[-–/.]\\s*\\d|,?\\s+(?:(?:de|of)\\s+)?${monthStem})`,
    `\\b${weekday}\\W+${monthStem}\\p{L}*\\.?\\s+\\d`,
    `\\b${weekday}[.,]?\\s+(?:at\\s+)?\\d{1,2}\\s*(?:[ap]\\.?m|h(?:\\d{2})?|uhr)\\b`,
    `\\b${day}\\W+(?:(?:and|und|et|y|to|bis)\\W+)?${weekday}\\b`,
    `^[([]?${day}(?:\\s*[:|,)\\]]|\\s+[-–—/]\\s)`,
    `(?:[|:/,([]\\s*|\\s[-–—]\\s+)${day}[)\\]]?$`,
    `\\b(?:${weekday}\\s+line[ -]?up|line[ -]?up\\s+${weekday})\\b`,
    "(?<!^)\\bstage\\b|^stage\\b(?!\\s+\\p{L}{2})|\\b(?:scène|bühne|escenario)\\b",
    "\\bdays?\\s+\\d",
    `\\b${timeUnit}\\s+(?:left|remaining|to\\s+go)\\b`,
    `\\d\\s+${timeUnit}\\s+(?:until|bis)\\b`,
    `^(?:noch\\s+|countdown\\W+)?(?:\\d+\\s+)?${timeUnit}(?:[\\s,:]+\\d+\\s+${timeUnit})*$`,
  ].join("|"),
  "iu",
);
// "Thursday" and "Wednesday 13" are bands. Two or more such labels in one list are its day headings.
const dayLabel = new RegExp(`^${day}$`, "iu");
const trailingDate = new RegExp(
  "\\s*(?:[-–—|,]\\s*)?(?:(?:mon|tue|wed|thu|fri|sat|sun)(?:day)?" +
    "|(?:lun|mar|mer|jeu|ven|sam|dim)(?:di)?|lundi|mardi|mercredi" +
    "|jeudi|vendredi|samedi|dimanche)\\s+\\d{1,2}(?:st|nd|rd|th)?\\s" +
    "+(?:january|february|march|april|may|june|july|august|septem" +
    "ber|october|november|december|janvier|février|mars|avril|mai" +
    "|juin|juillet|août|septembre|octobre|novembre|décembre|enero" +
    "|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octu" +
    "bre|noviembre|diciembre)(?:\\s+20\\d{2})?\\s*$",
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
  const hasDayHeadings = values.filter((raw) => dayLabel.test(normalize(raw))).length > 1;
  for (const raw of values) {
    const name = normalize(raw);
    if (!name || navigationLabel.test(name)) {
      warnings.add(`Rejected lineup navigation label: ${raw.trim() || "(empty)"}`);
      continue;
    }
    if (dateOrSchedule.test(name) || (hasDayHeadings && dayLabel.test(name))) {
      warnings.add(`Rejected lineup schedule/date/stage text: ${raw.trim()}`);
      continue;
    }
    if (name.length > 100) {
      warnings.add(`Ambiguous long lineup container requires review: ${name.slice(0, 120)}`);
      continue;
    }
    const spelling = name.normalize("NFC").toLocaleLowerCase();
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
