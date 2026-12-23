import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db } from "../lib/db.ts";
import { publishLockedProgramCandidate } from "../lib/catalog/publication.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { catalogSeed } from "./support/catalog.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const sourceCommit = "initial-playlist-test";
test.before(() => seedCatalog(db, catalogSeed));
test.after(() => db.$disconnect());

async function shell() {
  const slug = `first-lineup-${randomUUID()}`;
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Initial roster test",
      country: "Poland",
      countryCode: "PL",
      city: "Warsaw",
      officialUrl: `https://${slug}.example.test/`,
      genres: [],
    },
  });
  return db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      status: "TBA",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "TBA",
      sourceUpdatedAt: new Date(),
    },
    include: { festival: true },
  });
}

async function observe(edition: Awaited<ReturnType<typeof shell>>, lineup: string[]) {
  const { slug, officialUrl: url } = edition.festival;
  const candidate = proposedCandidate(
    { festivalSlug: slug, url, editionYear: 2027 },
    new Date().toISOString(),
    { lineup, status: "partial", artistListMode: "additive" },
  );
  const { festivals } = await readCatalog({ database: db });
  const result = evaluateCandidate(
    festivals.find((item) => item.slug === slug)!,
    candidate,
  );
  const attempt = await stageCandidate(db, result, { sourceCommit });
  return { attemptId: attempt.id, result, sourceCommit };
}

test("the first lineup of a new edition queues one playlist refresh, also after a replay", async () => {
  const edition = await shell();
  const first = await observe(edition, ["First Roster Artist"]);
  const publication = await publishStaged(db, first);
  assert.equal(publication?.playlistRefreshRequested, true);
  assert.equal((await publishStaged(db, first))?.id, publication?.id);
  const jobs = await db.catalogPlaylistRefresh.findMany({
    where: { festivalSlug: edition.festival.slug },
  });
  assert.deepEqual(
    jobs.map(({ publicationId, status, attempts }) => ({ publicationId, status, attempts })),
    [{ publicationId: publication!.id, status: "PENDING", attempts: 0 }],
  );
  const unchanged = await observe(edition, ["First Roster Artist"]);
  assert.deepEqual(unchanged.result.changes, []);
});

test("a queue insertion failure rolls back roster, provenance and publication", async () => {
  const edition = await shell();
  const first = await observe(edition, [`Rolled Back ${randomUUID()}`]);
  const { recipeCapture } = await db.ingestionAttempt.findUniqueOrThrow({
    where: { id: first.attemptId },
    include: { recipeCapture: true },
  });
  await assert.rejects(
    db.$transaction(async (tx) => {
      const failing = Object.create(tx);
      Object.defineProperty(failing, "catalogPlaylistRefresh", {
        value: {
          create: async () => {
            throw new Error("injected queue failure");
          },
        },
      });
      return publishLockedProgramCandidate(failing, {
        ...first,
        captureId: recipeCapture!.id,
        editionId: edition.id,
        notificationEvents: [],
      });
    }),
    /injected queue failure/,
  );
  const where = { editionId: edition.id };
  assert.equal(await db.lineupEntry.count({ where }), 0);
  assert.equal(await db.editionProvenance.count({ where }), 0);
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: edition.festival.slug } }),
    0,
  );
  const { status } = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  assert.equal(status, "TBA");
});
