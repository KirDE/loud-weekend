import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { dueWorkerHealth } from "../lib/ingestion/due-health.ts";
import { lineupPageDiagnostics } from "../lib/ingestion/lineup-pages.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "health-" + randomUUID().slice(0, 8);
test("health counts due, active, expired and failing sources and those no recipe can run", async (t) => {
  t.after(async () => {
    // Recipe drafts are immutable, so the fixture stays disabled in the disposable database.
    await db.festivalSource.updateMany({ where: { festivalSlug: slug }, data: { enabled: false } });
    await db.ingestionNotificationOutbox.deleteMany({
      where: { publication: { festivalSlug: slug } },
    });
    await db.$disconnect();
  });
  const now = new Date();
  const later = (ms) => new Date(now.getTime() + ms);
  const before = await dueWorkerHealth(databaseOf(db), now);
  const pagesBefore = await lineupPageDiagnostics(databaseOf(db));
  const { id: festivalId, editions } = await db.festival.create({
    data: {
      slug,
      name: "Health Fixture",
      country: "Test",
      countryCode: "DE",
      officialUrl: "https://example.test/health",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: now,
        },
      },
    },
    include: { editions: true },
  });
  const editionId = editions[0].id;
  const add = async (name, recipe, overrides, binding = {}) => {
    const { id: sourceId } = await db.festivalSource.create({
      data: {
        festivalSlug: slug,
        festivalId,
        editionId,
        url: "https://example.test/" + name,
        strategies: ["manual_review"],
        parserKey: "manual_review",
        refreshPolicy: "daily",
        cadenceSeconds: 86400,
        enabled: true,
        editionYear: 2027,
        configurationBackfilledAt: now,
        nextRunAt: later(-7_200_000),
        ...overrides,
      },
    });
    if (!recipe) return;
    await db.importerRecipeDraft.create({
      data: { sourceId, revision: 1, editionId, binding, recipe: {} },
    });
    const revision = recipe === "selected" ? 1 : null;
    await db.importerRecipeActivation.create({ data: { sourceId, revision, generation: 1 } });
  };
  const leased = (ms) => ({ leaseOwner: randomUUID(), leaseExpiresAt: later(ms) });
  await add("due", "selected", { consecutiveFailures: 1 }, { lineupPage: "excerpt" });
  await add("active", "selected", leased(60_000), { lineupPage: "full" });
  await add("expired", "selected", leased(-60_000));
  await add("scheduled", "selected", { nextRunAt: later(7_200_000) });
  await add("without-recipe", undefined, { parserKey: "private-unexpected-key" });
  await add("deselected", "deselected", {}, { lineupPage: "excerpt" });
  await add("incomplete", "selected", { configurationBackfilledAt: null });
  const publication = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: slug,
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: [],
    },
  });
  const queued = { publicationId: publication.id, event: {} };
  await db.ingestionNotificationOutbox.createMany({
    data: [
      { ...queued, dedupeKey: "new", createdAt: now },
      { ...queued, dedupeKey: "late", createdAt: later(-7_200_000) },
      { ...queued, dedupeKey: "sent", createdAt: later(-7_200_000), deliveredAt: now },
    ],
  });
  const after = await dueWorkerHealth(databaseOf(db), now);
  assert.deepEqual(
    Object.fromEntries(Object.keys(after).map((key) => [key, after[key] - before[key]])),
    {
      due: 2,
      queueLaggedOverHour: 2,
      active: 1,
      expired: 1,
      error: 1,
      outboxPending: 2,
      outboxLaggedOverHour: 1,
      unknownParserKeys: 3,
    },
  );
  assert.doesNotMatch(JSON.stringify(after), /private-unexpected-key/);

  const pages = await lineupPageDiagnostics(databaseOf(db));
  assert.equal(pages.full - pagesBefore.full, 1);
  // A recipe that is not selected states nothing.
  assert.equal(pages.unknown - pagesBefore.unknown, 5);
  assert.deepEqual(
    pages.excerpts.filter(({ festivalSlug }) => festivalSlug === slug).map(({ url }) => url),
    ["https://example.test/due"],
  );
});
