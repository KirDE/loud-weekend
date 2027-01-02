import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import type { Prisma } from "@prisma/client";
import { summarizeDataQuality } from "../lib/catalog/data-quality.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import type { IngestionResult } from "../lib/ingestion/types.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { catalogSeed, festival } from "./support/catalog.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { stageCandidate } from "./support/staged-candidate.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
after(() => db.$disconnect());

const url = festival.officialUrl;
const year = festival.editionYear!;
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000);

async function fixture() {
  const slug = `recipe-freshness-${randomUUID()}`;
  await seedCatalog(db, {
    ...catalogSeed,
    festivals: [{ ...festival, slug }],
    editions: catalogSeed.editions.map((edition) => ({ ...edition, slug })),
  });
  /** One completed recipe run of the daily source. */
  const run = (hours: number, { years = [year], review = false, evidence = true } = {}) => {
    const fetchedAt = ago(hours).toISOString();
    const result: IngestionResult = {
      schemaVersion: 1,
      festivalSlug: slug,
      sourceUrl: url,
      fetchedAt,
      changes: [],
      publishable: false,
      reviewReasons: review ? ["Ambiguous"] : [],
      candidate: {
        schemaVersion: 1,
        festivalSlug: slug,
        sourceUrl: url,
        fetchedAt,
        observedEditionYears: years,
        startDate: festival.startDate,
        warnings: [],
        evidence: evidence ? [{ field: "startDate", sourceUrl: url, observedAt: fetchedAt }] : [],
      },
    };
    return stageCandidate(db, result);
  };
  /** One completed run that waited for a review and got this decision now. */
  const review = async (hours: number, decision: Prisma.IngestionCandidateUpdateInput) => {
    const { id } = await run(hours, { review: true });
    await db.ingestionCandidate.update({
      where: { attemptId: id },
      data: { reviewedAt: new Date(), ...decision },
    });
    return { id };
  };
  /** A date recipe without a change stores an acknowledgement instead of a candidate. */
  const acknowledgeDates = async (hours: number, expectedYear: number) => {
    const { id, endedAt } = await run(hours);
    await db.ingestionCandidate.delete({ where: { attemptId: id } });
    await db.adminAuditEntry.create({
      data: {
        actorLabel: "test",
        action: "ingestion.recipe.acknowledge-dates",
        target: id,
        createdAt: endedAt,
        metadata: { expectedYear },
      },
    });
  };
  const read = async () => {
    const catalog = await readCatalog({ database: databaseOf(db), includeFreshness: true });
    const festivals = catalog.festivals.filter((item) => item.slug === slug);
    const { checked, stale, notChecked } = summarizeDataQuality({ ...catalog, festivals });
    return {
      checkedAt: festivals[0].freshness?.lastSuccessfulSourceCheckAt,
      checked,
      stale,
      notChecked,
    };
  };
  const source = { festivalSlug_url: { festivalSlug: slug, url } };
  return { slug, source, run, review, acknowledgeDates, read };
}

const fresh = (hours: number) => ({
  checkedAt: ago(hours).toISOString(),
  checked: 1,
  stale: 0,
  notChecked: 0,
});
const overdue = (hours: number) => ({ ...fresh(hours), checked: 0, stale: 1 });
const never = { checkedAt: undefined, checked: 0, stale: 0, notChecked: 1 };

test("a recipe run without a change or with an accepted review is a check at its own end time", async () => {
  const f = await fixture();
  // Attempts from before stored recipes have no capture.
  const { id } = await f.run(48);
  await db.ingestionAttempt.update({ where: { id }, data: { recipeCaptureId: null } });
  assert.deepEqual(await f.read(), overdue(48));
  await f.run(14, { review: true });
  assert.deepEqual(await f.read(), overdue(48), "a waiting review does not hide the overdue check");

  await f.run(12);
  assert.deepEqual(await f.read(), fresh(12));
  await f.acknowledgeDates(10, year);
  assert.deepEqual(await f.read(), fresh(10));

  await f.run(9, { review: true });
  assert.deepEqual(await f.read(), fresh(10), "a waiting review keeps the earlier check");
  await f.review(8, { reviewState: "PUBLISHED" });
  assert.deepEqual(await f.read(), fresh(8));
  await f.review(6, { reviewState: "APPROVED" });
  assert.deepEqual(await f.read(), fresh(6));

  await db.festivalSource.update({ where: f.source, data: { consecutiveFailures: 1 } });
  assert.deepEqual(await f.read(), overdue(6), "a later failure keeps the time but not the status");
});

test("recipe runs without accepted proof for this source and edition are no checks", async () => {
  const f = await fixture();
  await f.run(1, { review: true });
  await f.run(1, { years: [year - 1] });
  await f.run(1, { years: [year - 1, year] });
  await f.run(1, { evidence: false });
  await f.acknowledgeDates(1, year - 1);
  await f.review(1, { reviewState: "REJECTED" });
  await f.review(1, { reviewState: "SUPERSEDED" });
  await f.review(1, { reviewState: "PUBLISHED", sourceYear: year - 1 });
  // An accepted review does not refresh the source when an optional step of its run failed.
  const partial = await f.review(1, { reviewState: "PUBLISHED" });
  await db.ingestionAttempt.update({ where: partial, data: { error: "fetch_error" } });
  // Reviews of the retired importer never counted.
  const retired = await f.review(1, { reviewState: "PUBLISHED" });
  await db.ingestionAttempt.update({ where: retired, data: { recipeCaptureId: null } });
  assert.deepEqual(await f.read(), never);

  // The checked source moved to another page. A new source at the old page has no check yet.
  await f.run(1);
  assert.deepEqual(await f.read(), fresh(1));
  const { id, ...moved } = await db.festivalSource.findUniqueOrThrow({
    where: f.source,
    select: {
      id: true,
      festivalId: true,
      editionId: true,
      editionYear: true,
      strategies: true,
      refreshPolicy: true,
      cadenceSeconds: true,
    },
  });
  await db.festivalSource.update({ where: { id }, data: { url: new URL("next", url).href } });
  assert.deepEqual(await f.read(), never);
  await db.festivalSource.create({ data: { ...moved, festivalSlug: f.slug, url } });
  assert.deepEqual(await f.read(), never);
});
