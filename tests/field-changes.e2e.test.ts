import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFieldChanges } from "../lib/catalog/field-changes.ts";
import { publishAdminFestivalChange } from "../lib/catalog/publication.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import type { IngestionResult } from "../lib/ingestion/types.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = `synthetic-field-changes-${randomUUID()}`;
const sourceUrl = "https://festival.example.test/2027/";
const artistNames = ["Headliner", "Addition", "Unpublished"].map((name) => `${name} ${slug}`);

test.before(async () => {
  const edition = {
    status: "PARTIAL",
    ticketStatus: "UNKNOWN",
    completeness: "PARTIAL",
    sourceUpdatedAt: new Date("2026-01-01T00:00:00Z"),
  } as const;
  await db.festival.create({
    data: {
      slug,
      name: "Synthetic Field Changes",
      officialUrl: "https://festival.example.test/",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      catalogOrder: 9998,
      editions: {
        create: [
          { ...edition, year: 2026, recordState: "ARCHIVED" },
          { ...edition, year: 2027, recordState: "CURRENT" },
        ],
      },
    },
  });
});
test.after(async () => {
  // Captures and publications are append-only. Leave no work or artists for later suites.
  await db.catalogPlaylistRefresh.deleteMany({ where: { festivalSlug: slug } });
  await db.festivalSource.updateMany({ where: { festivalSlug: slug }, data: { enabled: false } });
  await db.lineupEntry.deleteMany({ where: { edition: { festival: { slug } } } });
  await db.artist.deleteMany({ where: { name: { in: artistNames } } });
  await db.$disconnect();
});

function observation(
  observedAt: string,
  field: "headliners" | "lineup",
  artist: string,
  pageUrl = sourceUrl,
): IngestionResult {
  const proof = (name: "headliners" | "lineup" | "startDate", url = sourceUrl) => ({
    field: name,
    sourceUrl: url,
    observedAt,
    excerpt: `private excerpt ${artist}`,
  });
  return {
    schemaVersion: 1,
    festivalSlug: slug,
    sourceUrl,
    fetchedAt: observedAt,
    changes: [
      {
        kind: field === "headliners" ? "headliner_added" : "artist_added",
        field,
        after: artist,
        reviewRequired: false,
      },
    ],
    candidate: {
      schemaVersion: 1,
      festivalSlug: slug,
      sourceUrl,
      fetchedAt: observedAt,
      startDate: "2027-06-10",
      [field]: [artist],
      evidence: [proof(field, pageUrl), proof("startDate")],
      warnings: [],
      observedEditionYears: [2027],
    },
    publishable: true,
    reviewReasons: [],
  };
}

async function publish(result: IngestionResult) {
  const { id: attemptId } = await stageCandidate(db, result);
  assert.ok(await publishStaged(db, { attemptId, result, sourceCommit: "test" }));
}

test("only published changes of the exact edition date a field", async () => {
  const changes = (year = 2027) => readFieldChanges(databaseOf(db), slug, year);
  const [headliner, addition, unpublished] = artistNames;
  assert.deepEqual(await changes(), []);

  await publish(observation("2026-02-01T08:00:00.000Z", "headliners", headliner));
  const headliners = {
    field: "headliners",
    checkedAt: "2026-02-01T08:00:00.000Z",
    url: sourceUrl,
  };
  assert.deepEqual(await changes(), [headliners], "an observed but unchanged date gets no time");

  // The request address of a data endpoint is a capture detail; name the registered page.
  const endpoint = "https://festival.example.test/feed.json?token=private";
  await publish(observation("2026-03-01T08:00:00.000Z", "lineup", addition, endpoint));
  const published = [
    headliners,
    { field: "lineup", checkedAt: "2026-03-01T08:00:00.000Z", url: sourceUrl },
  ];
  assert.deepEqual(await changes(), published);

  const unchanged = observation("2026-04-01T08:00:00.000Z", "lineup", addition);
  await stageCandidate(db, { ...unchanged, changes: [], publishable: false });
  const pending = observation("2026-05-01T08:00:00.000Z", "lineup", unpublished);
  await stageCandidate(db, { ...pending, publishable: false, reviewReasons: ["Review"] });
  assert.deepEqual(await changes(), published);
  assert.deepEqual(await changes(2026), []);
});

test("administrator changes keep refresh evidence and never expose drafts", async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug }, year: 2027 },
  });
  const run = await db.adminParserRun.create({
    data: {
      festivalSlug: slug,
      sourceId: sourceUrl,
      adapter: "fixture",
      status: "SUCCEEDED",
      startedAt: new Date("2026-06-01T08:00:00Z"),
      finishedAt: new Date("2026-06-01T08:01:00Z"),
      log: [],
    },
  });
  const approve = (
    field: string,
    afterValue: string,
    sourceEvidence: object,
    parserRunId?: string,
  ) =>
    databaseOf(db).transaction((tx) =>
      publishAdminFestivalChange(tx, {
        change: {
          id: randomUUID(),
          resourceKey: slug,
          field,
          beforeValue: null,
          afterValue,
          sourceEvidence,
          parserRunId: parserRunId ?? null,
        },
        actorLabel: "private editor",
      }),
    );
  const observedAt = "2026-06-01T08:00:30.000Z";
  await approve(
    "ticketsUrl",
    "https://tickets.example.test/2027",
    {
      kind: "scoped-refresh",
      editionId: edition.id,
      editionYear: 2027,
      evidence: [{ field: "ticketsUrl", sourceUrl, observedAt, excerpt: "private excerpt" }],
    },
    run.id,
  );
  const draft = await approve("ticketStatus", "available", {
    kind: "operator-draft",
    draftId: "private-draft",
  });
  const changes = await readFieldChanges(databaseOf(db), slug, 2027);
  assert.deepEqual(changes.slice(-2), [
    { field: "ticketStatus", checkedAt: draft!.createdAt.toISOString(), publishedOnly: true },
    { field: "ticketsUrl", checkedAt: observedAt, url: sourceUrl },
  ]);
  assert.doesNotMatch(JSON.stringify(changes), /private/);
});
