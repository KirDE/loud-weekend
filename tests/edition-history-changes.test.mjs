import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readEditionHistory } from "../lib/catalog/public-history.ts";
import { EditionHistory } from "../components/EditionHistory.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";

const officialUrl = "https://festival.example.test/";
const artists = [
  { id: "artist-a", name: "Act, With Comma", formerArtists: [] },
  { id: "artist-b", name: "Second Act", formerArtists: [{ id: "artist-b-former" }] },
];
const diff = (candidateId, field, beforeValue, afterValue) => ({
  candidateId,
  field,
  beforeValue,
  afterValue,
});

function publication(fields, evidence, overrides = {}) {
  return {
    source: "ADMIN",
    sourceId: "admin:fixture",
    createdAt: new Date("2026-10-01T10:00:00Z"),
    affectedArtistIds: [],
    fields,
    evidence,
    ...overrides,
  };
}

function readHistory(publications, diffs = []) {
  const database = {
    catalogPublication: { findMany: async () => publications },
    ingestionDiff: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.candidate, { festivalSlug: "fixture", reviewState: "PUBLISHED" });
        return diffs.filter(({ candidateId }) => where.candidateId.in.includes(candidateId));
      },
    },
    artist: {
      findMany: async ({ where }) => {
        const [{ id: direct }, joined] = where.OR;
        const former = joined.formerArtists.some.id.in;
        return artists.filter(
          ({ id, formerArtists }) =>
            direct.in.includes(id) || formerArtists.some((artist) => former.includes(artist.id)),
        );
      },
    },
  };
  return readEditionHistory(database, "fixture", 2027, officialUrl);
}

function renderLines(entries, language) {
  const html = renderToStaticMarkup(
    createElement(
      LanguageProvider,
      { initialLanguage: language },
      createElement(EditionHistory, { entries, officialUrl }),
    ),
  );
  return [...html.matchAll(/<li>(.*?)<\/li>/g)].map(([, row]) =>
    [...row.matchAll(/<p>(.*?)<\/p>/g)].map(([, line]) => line),
  );
}

test("each publication describes its own recorded changes once in every language", async () => {
  const entries = await readHistory(
    [
      publication(
        ["startDate", "endDate", "lineup", "headliners", "ticketsUrl", "ticketStatus", "city"],
        { candidateId: "candidate", sourceCommit: "fixture" },
        { source: "INGESTION", affectedArtistIds: ["artist-a", "artist-b"] },
      ),
      publication(["lineup"], {
        changes: [{ field: "lineup", added: ["New Act"], removed: ["Old Act", "Older Act"] }],
      }),
      publication(["status"], {
        changes: [{ field: "status", before: "partial", after: "CONFIRMED" }],
      }),
      publication(["status"], { changes: [{ field: "status", before: "tba", after: "partial" }] }),
      publication(["startDate"], {
        changes: [{ field: "startDate", before: "2027-06-10", after: null }],
      }),
      // Reviewed source dates omit "before" when the date was unset.
      publication(
        ["endDate"],
        { changes: [{ field: "endDate", after: "2027-06-12" }] },
        { source: "INGESTION" },
      ),
      // This record was joined into Second Act later.
      publication(["lineupDays"], {}, { affectedArtistIds: ["artist-b-former"] }),
      publication(["lineup", "status"], { sourceCommit: "old" }, { source: "INGESTION" }),
    ],
    [
      diff("candidate", "startDate", null, "2027-06-10"),
      diff("candidate", "endDate", "2027-06-11", "2027-06-12"),
      diff("candidate", "ticketStatus", "available", "sold_out"),
    ],
  );

  assert.deepEqual(renderLines(entries, "en"), [
    [
      "Start date: unknown → June 10, 2027",
      "End date: June 11, 2027 → June 12, 2027",
      "Added to the lineup: Act, With Comma · Second Act",
      "Ticket link updated",
      "Ticket availability: Tickets available → Festival pass sold out",
    ],
    ["Added to the lineup: New Act", "Removed from the lineup: Old Act · Older Act"],
    ["Edition status: Partially confirmed → Confirmed"],
    ["Edition status: To be announced → Partially confirmed"],
    ["Start date: June 10, 2027 → unknown"],
    ["End date: unknown → June 12, 2027"],
    ["Performance days updated: Second Act"],
    ["Lineup updated", "Edition status updated"],
  ]);
  assert.deepEqual(renderLines(entries, "de"), [
    [
      "Beginn: unbekannt → 10. Juni 2027",
      "Ende: 11. Juni 2027 → 12. Juni 2027",
      "Neu im Line-up: Act, With Comma · Second Act",
      "Ticketlink aktualisiert",
      "Ticketverfügbarkeit: Tickets verfügbar → Festivalpass ausverkauft",
    ],
    ["Neu im Line-up: New Act", "Nicht mehr im Line-up: Old Act · Older Act"],
    ["Status der Ausgabe: Teilweise bestätigt → Bestätigt"],
    ["Status der Ausgabe: Noch nicht angekündigt → Teilweise bestätigt"],
    ["Beginn: 10. Juni 2027 → unbekannt"],
    ["Ende: unbekannt → 12. Juni 2027"],
    ["Auftrittstage aktualisiert: Second Act"],
    ["Line-up aktualisiert", "Status der Ausgabe aktualisiert"],
  ]);
  assert.deepEqual(renderLines(entries, "ru"), [
    [
      "Дата начала: неизвестна → 10 июня 2027 г.",
      "Дата окончания: 11 июня 2027 г. → 12 июня 2027 г.",
      "Добавлено в лайнап: Act, With Comma · Second Act",
      "Ссылка на билеты обновлена",
      "Наличие билетов: Билеты в продаже → Абонементы на фестиваль распроданы",
    ],
    ["Добавлено в лайнап: New Act", "Убрано из лайнапа: Old Act · Older Act"],
    ["Статус выпуска: Частично подтверждено → Подтверждено"],
    ["Статус выпуска: Будет объявлено → Частично подтверждено"],
    ["Дата начала: 10 июня 2027 г. → неизвестна"],
    ["Дата окончания: неизвестна → 12 июня 2027 г."],
    ["Дни выступлений обновлены: Second Act"],
    ["Лайнап обновлён", "Статус выпуска обновлён"],
  ]);
});

test("incomplete or malformed details keep the category description", async () => {
  const start = { field: "startDate", before: "2027-06-10", after: "2027-06-11" };
  const rows = [
    // Older reviewed edits name the affected acts but not whether they joined or left.
    publication(["lineup"], { adminChangeId: "old" }, { affectedArtistIds: ["artist-a"] }),
    publication(["lineup"], { changes: [{ field: "lineup", added: [], removed: [] }] }),
    publication(["lineup"], { changes: [{ field: "lineup", added: ["Act", 7], removed: [] }] }),
    publication(["lineup"], {}, { source: "INGESTION", affectedArtistIds: ["artist-a", "gone"] }),
    publication(["startDate"], { changes: [{ ...start, after: "2027-02-30" }] }),
    publication(["startDate"], { changes: [{ ...start, after: start.before }] }),
    publication(["startDate"], { changes: [start, start] }),
    publication(["startDate", "endDate"], { changes: [start] }),
    publication(["ticketStatus"], {
      changes: [{ field: "ticketStatus", before: "Private note", after: "sold_out" }],
    }),
    publication(["ticketStatus"], { changes: "Private note" }),
    publication(["ticketStatus"], { candidateId: "without-diffs" }, { source: "INGESTION" }),
    publication(["timetable"], { changes: [{ field: "timetable", after: "Private note" }] }),
    publication(["status"], null),
  ];
  const entries = await readHistory(rows, [
    diff("another-candidate", "ticketStatus", "available", "sold_out"),
  ]);
  assert.deepEqual(
    entries.map(({ categories, changes }) => [...categories, changes]),
    [
      ...Array(4).fill(["lineup", undefined]),
      ...Array(4).fill(["dates", undefined]),
      ...Array(3).fill(["tickets", undefined]),
      ["timetable", undefined],
      ["status", undefined],
    ],
  );
});
