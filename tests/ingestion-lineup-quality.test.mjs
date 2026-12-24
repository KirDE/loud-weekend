import assert from "node:assert/strict";
import { test } from "node:test";
import { validateGenericLineup } from "../lib/ingestion/lineup-quality.ts";

test("navigation, dates, stages and countdowns are never artist names", () => {
  for (const label of ["Artists,", "Artyści", ""])
    assert.match(validateGenericLineup([label]).warnings[0], /navigation label/);
  for (const text of [
    "LINEUP 1 - 4 JULIO 2026",
    "Mer 26 Août 22:00 / Grande Scène",
    "12 DAYS LEFT",
    "12 Days 4 Hours",
    "Countdown 12 days",
    "12 days until the festival",
    "Day 2",
    "4 July",
    "Agosto 2027",
    "Fri 18 Sep",
    "Fri 18-20 Sep",
    "Friday 18th of July",
    "Friday the 18th of September",
    "Friday, September 18",
    "Sat, Jul 4",
    "Friday, 18.",
    "Fri, 18",
    "Friday, the 18th",
    "1 - 4 AOUT 2027",
    "1 Decembre 2027",
    "1 - 4 fe\u0301vrier 2027",
    "1º de mayo de 2027",
    "Tora Vale (4 JUL)",
    "Sam 2 FEV",
    "Friday 6pm",
    "Sat 22h",
    "Friday: Tora Vale",
    "Friday 18: Tora Vale",
    "Friday 18, Tora Vale",
    "[Sat] Tora Vale",
    "Tora Vale (Sat)",
    "Tora Vale (Sat.)",
    "Tora Vale (Fri 18)",
    "Tora Vale - Sunday",
    "Tora Vale - Fri 18",
    "Friday & Saturday",
    "Friday 18 & Saturday 19",
    "du vendredi au dimanche",
    "viernes al domingo",
    "de viernes a domingo",
    "Vie 2 a Dom 4",
    "Mar a Jue",
    "viernes o sábado",
    "VENDREDI A DIMANCHE",
    "VENDREDI 2 A DIMANCHE 4",
    "desde el viernes hasta el domingo",
    "Freitag bis zum Sonntag",
    "vendredi 2 à dimanche 4 juillet 2027",
    "del 2 a domingo 4 de julio de 2027",
    "del vie 2 - dom 4 de julio de 2027",
    "from Fri - Sun 4 July 2027",
    "Tag 1 - Freitag 2. Juli 2027",
    "Jour 1 - vendredi 2 juillet 2027",
    "Día 1 - viernes 2 de julio de 2027",
    "Empire of the Sun 4 July 2027",
    "C'est la Vie 4 July 2027",
    "1 - Saturday 2 January 2027",
    "from Friday - Saturday 3 July 2027",
    "from the 2nd - Sunday 4 July 2027",
    "Fri - Sat - Sunday 4 July 2027",
    " Friday 2 - Saturday 3 July 2027",
    "Tora Vale / Saturday 3 July 2027",
    "Tora Vale: Friday 2 July 2027",
    "Friday Line-up",
    "Line-up Mié",
    "Lun y Mié",
    "Lun 5 y Mié 7",
    "del Lun al Mié",
    "Main Stage",
    "Stage 2",
  ])
    assert.match(validateGenericLineup([text]).warnings[0], /schedule\/date\/stage/);
  const long = validateGenericLineup(["Band ".repeat(30)]);
  assert.deepEqual(long.names, []);
  assert.match(long.warnings[0], /Ambiguous long lineup/);
});

test("band names that contain day, month, time or stage words are kept", () => {
  const names = [
    "Three Days Grace",
    "A Day to Remember",
    "Any Given Day",
    "Days of the New",
    "Seven Hours After Violet",
    "30 Seconds to Mars",
    "5 Seconds of Summer",
    "Sam Fender",
    "Mar de Grises",
    "Mar a Mar",
    "Mar de Mar",
    "Média 3",
    "Dom Dolla",
    "C'est la Vie",
    "Empire of the Sun",
    "Sun-El Musician",
    "Friday Pilots Club",
    "John 5 & The Creatures feat. Wednesday 13",
    "July Talk",
    "August Burns Red",
    "April Wine",
    "The March Violets",
    "May Blitz",
    "Juli",
    "Julio Iglesias",
    "Mai Lan",
    "Blue October",
    "Novembre",
    "Décembre Noir",
    "The Mars Volta",
    "Bruno Mars 24K Magic",
    "Mars Red Sky",
    "Mardi Gras.bb",
    "Happy Mondays",
    "Ruby Tuesday",
    "Taking Back Sunday",
    "Vendredi sur Mer",
    "Stage Dolls",
    "Stagecoach",
  ];
  assert.deepEqual(validateGenericLineup(names), { names, warnings: [] });
});

test("one bare day label is a band while several are day headings", () => {
  for (const name of ["Thursday", "Sun", "Wednesday 13", "October 31", "August 08"])
    assert.deepEqual(validateGenericLineup(["Tora Vale", name]), {
      names: ["Tora Vale", name],
      warnings: [],
    });
  for (const headings of [
    ["Friday", "Saturday"],
    ["Fri. 18", "Sat. 19"],
    ["Samedi", "Dimanche"],
    ["Freitag, 18.", "Samstag, 19."],
    ["July 4", "July 5"],
    ["October 31", "November 1st"],
  ]) {
    const result = validateGenericLineup([headings[0], "Tora Vale", headings[1]]);
    assert.deepEqual(result.names, ["Tora Vale"]);
    assert.equal(result.warnings.length, 2);
    for (const warning of result.warnings) assert.match(warning, /schedule\/date\/stage/);
  }
});

test("a trailing performance day is removed from the artist name", () => {
  assert.deepEqual(
    validateGenericLineup([
      "Queens of the Stone Age — Vendredi 4 Juillet 2027",
      "Ben Harper & The Innocent Criminals dimanche 5 juillet",
    ]),
    { names: ["Queens of the Stone Age", "Ben Harper & The Innocent Criminals"], warnings: [] },
  );
});

test("every weekday and month is read as a date in English, German, French and Spanish", () => {
  // Seven days of each month are every weekday with every month.
  const days = Array.from(
    { length: 84 },
    (_, index) => new Date(Date.UTC(2027, Math.floor(index / 7), (index % 7) + 1)),
  );
  for (const [language, from, to, ...leads] of [
    ["en-GB", "from", "to", "on", "this", "until", "1 to", "Friday 1 or"],
    ["de", "vom", "bis", "am", "ab", "diesen", "vom 1. bis", "Freitag 1. oder"],
    ["fr", "du", "au", "le", "ce", "jusqu'au", "du 1 au", "vendredi 1 ou"],
    ["es", "del", "al", "el", "este", "hasta el", "del 1 al", "vie 1 o", "desde el vie 1 hasta el"],
  ]) {
    const format = (day, options) =>
      day.toLocaleDateString(language, { ...options, day: "numeric", timeZone: "UTC" });
    const labels = days.flatMap((day) => [
      format(day, { weekday: "long", month: "long", year: "numeric" }),
      format(day, { weekday: "long", month: "long" }).replace(",", "").toUpperCase(),
    ]);
    for (const label of labels) {
      assert.deepEqual(
        validateGenericLineup([`Tora Vale - ${label}`]),
        { names: ["Tora Vale"], warnings: [] },
        label,
      );
      // A date word before the weekday, alone and behind a name.
      for (const lead of [from, to, ...leads])
        for (const text of [`${lead} ${label}`, `Tora Vale ${lead} ${label}`]) {
          const result = validateGenericLineup([text]);
          assert.deepEqual(result.names, [], text);
          assert.match(result.warnings[0], /schedule\/date\/stage/);
        }
    }
    // From one day to one of the next two, with and without the number of the first day.
    for (const [index, day] of days.entries())
      for (const last of [labels[2 * index + 2], labels[2 * index + 5]].filter(Boolean))
        for (const first of [
          format(day, { weekday: "long" }),
          format(day, { weekday: "long" }).split(/[ ,]/)[0],
        ])
          for (const range of [
            `${first} - ${last}`,
            `${first} & ${last}`,
            `${first} ${to} ${last}`,
            `${from} ${first} ${to} ${last}`,
          ]) {
            const result = validateGenericLineup([range]);
            assert.deepEqual(result.names, [], range);
            assert.match(result.warnings[0], /schedule\/date\/stage/);
          }
    // 1 to 4 of each month, day first and month first, and the short month behind the day.
    for (const day of days.filter((day) => day.getUTCDate() === 4)) {
      const [month, short] = ["long", "short"].map((form) =>
        day.toLocaleDateString(language, { month: form, timeZone: "UTC" }),
      );
      for (const range of [
        `1 - 4 ${month.toUpperCase()} 2027`,
        `1.–4. ${month}`,
        `1 - 4 de ${month} de 2027`,
        `${month} 1 - 4, 2027`,
        `${month} 2027`,
        `1 - 4 ${short} 2027`,
        `1-4 ${short.toUpperCase()}`,
      ]) {
        const result = validateGenericLineup([range]);
        assert.deepEqual(result.names, [], range);
        assert.match(result.warnings[0], /schedule\/date\/stage/);
      }
    }
  }
});

test("a short weekday behind a name is a date and the end of a word is not", () => {
  for (const day of [
    "Mon",
    "Tue",
    "Wed",
    "Thu",
    "Fri",
    "Sat.",
    "Sun",
    "Mer",
    "Sam.",
    "Vie",
    "Sáb.",
  ])
    assert.deepEqual(validateGenericLineup([`Tora Vale ${day} 4 July 2027`]).names, ["Tora Vale"]);
  for (const text of [
    "Omar 4 July 2027",
    "Ömer 4 July 2027",
    "O\u0301mar 4 July 2027",
    "Freedom 4 July 2027",
    "Vie 2 - Lun 5 de julio de 2027",
  ])
    assert.deepEqual(validateGenericLineup([text]).names, []);
});

test("a band name that ends with a day label is never shortened by a separate date", () => {
  for (const name of [
    "Ruby Tuesday",
    "Taking Back Sunday",
    "Empire of the Sun",
    "Blue Monday",
    "Joe Friday",
    "Bis",
    "Carry On",
    "Del Mar",
    "C'est la Vie",
    "The The",
    "!!!",
    "John 5 & The Creatures feat. Wednesday 13",
  ]) {
    for (const label of [
      " - Friday 2 July 2027",
      ", Saturday 3 July 2027",
      " | Freitag, 2. Juli 2027",
    ])
      assert.deepEqual(validateGenericLineup([name + label]), { names: [name], warnings: [] });
    for (const label of [", 4 July 2027", " - 4 July 2027"]) {
      const result = validateGenericLineup([name + label]);
      assert.deepEqual(result.names, []);
      assert.match(result.warnings[0], /schedule\/date\/stage/);
    }
  }
});

test("a long label is read without delay", () => {
  const started = performance.now();
  validateGenericLineup([`sun ${"à ".repeat(2000)}`]);
  assert.ok(performance.now() - started < 1000);
});

test("competing spellings stay for review while case and encoding variants are one name", () => {
  for (const names of [
    ["Tora Vale", "Tóra Vale"],
    ["Tóra Vale", "Tora Vale"],
  ]) {
    const result = validateGenericLineup(names);
    assert.deepEqual(result.names, names);
    assert.match(result.warnings[0], /Ambiguous lineup spellings/);
  }
  assert.deepEqual(validateGenericLineup(["Tóra Vale", "TÓRA VALE", "To\u0301ra Vale"]), {
    names: ["Tóra Vale"],
    warnings: [],
  });
});
