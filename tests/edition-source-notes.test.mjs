import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalEditionContent } from "../components/PublicCatalogPages.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { festival } from "./support/catalog.ts";

const noted = "2026-10-10T07:48:06.872Z";
const page = "https://organizer.example/";
const note = (field, text, checkedAt = noted) => ({
  field,
  url: page + "first-announcement/" + field,
  note: text,
  checkedAt,
});
const provenance = [
  note("completeness", "Nine acts currently announced"),
  note("headliners", "One act described as headliner"),
  note("lineup", "Eight additional acts announced"),
  note("startDate", "Official dated weekend ticket"),
  note("ticketStatus", "Weekend tickets still available"),
];
const fieldChanges = [
  { field: "headliners", checkedAt: "2026-10-18T15:30:00.000Z", url: page + "headliners" },
  { field: "lineup", checkedAt: "2026-12-13T11:50:00.000Z", url: page + "lineup" },
];

function sourceRows(language, { notes = provenance, changes = fieldChanges } = {}) {
  const item = {
    ...festival,
    recordState: "current",
    completeness: "partial",
    provenance: notes,
  };
  const html = renderToStaticMarkup(
    h(
      LanguageProvider,
      { initialLanguage: language },
      h(
        LocalPlannerProvider,
        null,
        h(FestivalEditionContent, { item, artistSlugs: {}, fieldChanges: changes }),
      ),
    ),
  );
  return [...html.matchAll(/<p>(<b>(?:(?!<\/p>).)*)<\/p>/gs)]
    .map(([, row]) => [row.match(/href="([^"]+)"/)[1], row.replace(/<[^>]+>/g, "")])
    .filter(([url]) => url.startsWith(page));
}

for (const [language, locale, source, checked, asOf, earlier, labels] of [
  [
    "en",
    "en-US",
    "Official source ↗",
    "checked",
    "as of",
    "earlier note, newer information is available",
    ["headliners", "lineup", "dates", "ticket availability", "source detail"],
  ],
  [
    "de",
    "de-DE",
    "Offizielle Quelle ↗",
    "geprüft",
    "Stand",
    "früherer Stand, neuere Angaben liegen vor",
    ["Headliner", "Line-up", "Termine", "Ticketverfügbarkeit", "Quellenhinweis"],
  ],
  [
    "ru",
    "ru-RU",
    "Официальный источник ↗",
    "проверено",
    "данные на",
    "более ранняя запись, есть более новые данные",
    ["хедлайнеры", "лайнап", "даты", "наличие билетов", "сведения источника"],
  ],
]) {
  test(`published changes turn older source notes into dated history in ${language}`, () => {
    const date = (value) =>
      new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
        new Date(value),
      );
    const [headliners, lineup, dates, tickets, detail] = labels;
    const [completeness, oldHeadliners, oldLineup, startDate, ticketStatus] = provenance;
    const current = (label, { url, checkedAt, note = "" }) => [
      url,
      `${label}: ${note} ${source} ${checked} ${date(checkedAt)}`,
    ];
    const history = (label, { url, checkedAt, note }) => [
      url,
      `${label}, ${asOf} ${date(checkedAt)}: ${note} ${source} ${earlier}`,
    ];
    // Each confirmed field keeps its own observation time; untouched fields keep theirs.
    assert.deepEqual(sourceRows(language), [
      current(headliners, fieldChanges[0]),
      current(lineup, fieldChanges[1]),
      current(dates, startDate),
      current(tickets, ticketStatus),
      history(detail, completeness),
      history(headliners, oldHeadliners),
      history(lineup, oldLineup),
    ]);
  });
}

test("notes stay current until a newer observation covers their own field", () => {
  const unchanged = sourceRows("en", { changes: [] });
  assert.equal(unchanged.length, provenance.length);
  assert.ok(unchanged.every(([, text]) => text.endsWith("checked Oct 10, 2026")));

  const older = [{ field: "lineup", checkedAt: "2026-10-01T00:00:00.000Z", url: page + "old" }];
  assert.deepEqual(sourceRows("en", { changes: older }), unchanged);

  // A reviewed writer can store the same observation as a note and in its receipt.
  const same = [{ field: "lineup", checkedAt: noted, url: page + "same" }];
  assert.deepEqual(sourceRows("en", { changes: same }), unchanged);
});

test("a newer note, a change without a public page and a shared date source", () => {
  const checkedAt = "2026-11-02T10:00:00.000Z";
  const dated = (input) => sourceRows("en", input).filter(([, text]) => text.includes(", as of "));
  const soldOut = note("ticketStatus", "Weekend tickets sold out", checkedAt);
  assert.deepEqual(
    dated({ notes: [...provenance, soldOut], changes: [] }).map(([url]) => url),
    [page + "first-announcement/ticketStatus"],
  );

  const unsourced = { changes: [{ field: "startDate", checkedAt }] };
  assert.deepEqual(
    dated(unsourced).map(([url]) => url),
    [page + "first-announcement/startDate"],
  );
  assert.equal(sourceRows("en", unsourced).length, provenance.length);

  const interval = ["endDate", "startDate"].map((field) => ({ field, checkedAt, url: page }));
  const published = sourceRows("en", { changes: interval }).filter(([url]) => url === page);
  assert.deepEqual(published, [[page, "dates:  Official source ↗ checked Nov 2, 2026"]]);

  // An accepted check stores one note for each confirmed date.
  const confirmed = interval.map((entry) => ({ ...entry, note: "" }));
  assert.deepEqual(sourceRows("en", { notes: confirmed, changes: [] }), published);
  const [end, start] = confirmed;
  const separate = [{ ...end, note: "Sunday added" }, start];
  assert.equal(sourceRows("en", { notes: separate, changes: [] }).length, 2);
});
