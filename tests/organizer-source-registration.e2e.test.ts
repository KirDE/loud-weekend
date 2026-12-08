import type { Prisma } from "@prisma/client";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { ROCK_WERCHTER_TERMS } from "../lib/ingestion/adapters/edition-organizer.ts";
import { registeredEditionOrganizerSource } from "../lib/ingestion/edition-organizer-collector.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { registerOrganizerGuidance } from "../lib/sources/register-organizer-guidance.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const commit = "a".repeat(40);
process.env.DEPLOYED_COMMIT = commit;

test("native registration CLI preflights, atomically creates, replays and refuses conflicting recovery", async () => {
  const festival = await db.festival.create({
    data: {
      slug: "alcatraz",
      name: "Synthetic registration fixture",
      city: "Kortrijk",
      country: "Fixture Belgium",
      countryCode: "BE",
      officialUrl: "https://alcatraz.be/",
      genres: [],
      catalogOrder: 9000,
      editions: {
        create: {
          year: 2027,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  const input = {
    kind: "camping",
    festivalSlug: festival.slug,
    editionId: festival.editions[0].id,
    editionYear: 2027,
    sourceUrl: "https://alcatraz.be/en/camping",
    commit,
  };
  const args = [
    "scripts/register-organizer-guidance.mjs",
    "--kind=camping",
    "--slug=alcatraz",
    `--edition=${input.editionId}`,
    "--year=2027",
    `--source=${input.sourceUrl}`,
    `--commit=${commit}`,
  ];
  const cli = (apply?: string) =>
    JSON.parse(
      execFileSync(process.execPath, [...args, ...(apply ? [`--apply=${apply}`] : [])], {
        encoding: "utf8",
      }),
    );
  const unrelatedSourceId = `registration-unrelated-${festival.id}`;
  try {
    await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: unrelatedSourceId,
        festivalSlug: "synthetic-unrelated-registration",
        editionYear: 2027,
        actorLabel: "Owned registration test",
        fields: [],
      },
    });
    const publicationsBefore = await db.catalogPublication.count();
    const plan = cli();
    assert.equal(plan.applied, false);
    assert.equal(plan.alreadyConfigured, false);
    assert.equal(await db.festivalSource.count({ where: { festivalId: festival.id } }), 0);
    await assert.rejects(registerOrganizerGuidance(db, input, "b".repeat(64)), /plan changed/);
    await db.festival.update({ where: { id: festival.id }, data: { city: "Other city" } });
    await assert.rejects(registerOrganizerGuidance(db, input, plan.fingerprint), /exact edition/);
    await db.festival.update({ where: { id: festival.id }, data: { city: "Kortrijk" } });
    await assert.rejects(
      registerOrganizerGuidance(db, { ...input, commit: "b".repeat(40) }),
      /deployed commit/,
    );
    const rollback = new Error("Abort owned registration transaction");
    const rollbackDb = {
      $transaction: (
        operation: (tx: Prisma.TransactionClient) => Promise<{ applied: boolean }>,
        options: { isolationLevel: Prisma.TransactionIsolationLevel; timeout: number },
      ) =>
        db.$transaction(async (tx) => {
          const result = await operation(tx);
          assert.equal(result.applied, true);
          await assert.rejects(
            db.$transaction(async (concurrent) => {
              await concurrent.$executeRawUnsafe("SET LOCAL lock_timeout = '150ms'");
              await concurrent.festival.update({
                where: { id: festival.id },
                data: { city: "Concurrent identity change" },
              });
            }),
            /lock timeout/,
          );
          throw rollback;
        }, options),
    };
    await assert.rejects(
      registerOrganizerGuidance(rollbackDb as never, input, plan.fingerprint),
      rollback,
    );
    assert.equal(await db.festivalSource.count({ where: { festivalId: festival.id } }), 0);
    const parallel = await Promise.allSettled([
      registerOrganizerGuidance(db, input, plan.fingerprint),
      registerOrganizerGuidance(db, input, plan.fingerprint),
    ]);
    assert.equal(
      parallel.filter((attempt) => attempt.status === "fulfilled" && attempt.value.applied).length,
      1,
    );
    assert.equal(await db.festivalSource.count({ where: { festivalId: festival.id } }), 1);
    const result = cli(plan.fingerprint);
    assert.equal(result.applied, false);
    const row = await db.festivalSource.findUniqueOrThrow({ where: { id: result.sourceId } });
    assert.equal(row.editionId, input.editionId);
    assert.equal(row.parserKey, "manual_review");
    assert.equal(row.enabled, true);
    assert.equal(row.cadenceSeconds, 604800);
    assert.ok(row.configurationBackfilledAt && row.nextRunAt);
    const auditWhere = {
      action: "ingestion.organizer_source.registered",
      resourceKey: festival.slug,
      metadata: { path: ["input", "editionId"], equals: input.editionId },
    };
    assert.equal(await db.adminAuditEntry.count({ where: auditWhere }), 1);
    const again = cli(plan.fingerprint);
    assert.equal(again.sourceId, row.id);
    assert.equal(again.applied, false);
    assert.deepEqual(await db.festivalSource.findUnique({ where: { id: row.id } }), row);
    assert.equal(await db.adminAuditEntry.count({ where: auditWhere }), 1);
    assert.equal(await db.catalogPublication.count(), publicationsBefore);
    assert.equal(
      await db.catalogPublication.count({
        where: { festivalSlug: festival.slug, editionYear: input.editionYear },
      }),
      0,
    );
    for (const data of [
      { enabled: false },
      { cadenceSeconds: 86400 },
      { consecutiveFailures: 1, lastError: "owned-fixture-error" },
      { leaseOwner: "owned-fixture", leaseExpiresAt: new Date(Date.now() + 60000) },
    ]) {
      await db.festivalSource.update({ where: { id: row.id }, data });
      const before = await db.festivalSource.findUnique({ where: { id: row.id } });
      const failed = spawnSync(process.execPath, [...args, `--apply=${plan.fingerprint}`], {
        encoding: "utf8",
      });
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /registration failed/);
      assert.ok(!failed.stderr.includes(process.env.DATABASE_URL!));
      assert.deepEqual(await db.festivalSource.findUnique({ where: { id: row.id } }), before);
      await db.festivalSource.update({
        where: { id: row.id },
        data: {
          enabled: true,
          cadenceSeconds: 604800,
          consecutiveFailures: 0,
          lastError: null,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      });
    }
    await db.festivalEdition.update({
      where: { id: input.editionId },
      data: { recordState: "ARCHIVED" },
    });
    await assert.rejects(registerOrganizerGuidance(db, input, plan.fingerprint), /exact edition/);
    assert.equal(await db.adminAuditEntry.count({ where: auditWhere }), 1);
  } finally {
    // The owned append-only publication is removed with the disposable database.
    await db.festivalSource.deleteMany({ where: { festivalId: festival.id } });
    await db.festival.delete({ where: { id: festival.id } });
  }
});
async function assertIndependentRegistration(fixture: {
  kind: "admission" | "rail-shuttle" | "organizer-terms";
  slug: string;
  countryCode: string;
  officialUrl: string;
  existingUrl: string;
  sourceUrl: string;
  strategy: "html_fallback" | "manual_review";
}) {
  const festival = await db.festival.create({
    data: {
      slug: fixture.slug,
      name: "Synthetic registration fixture",
      city: "Fixture city",
      country: "Fixture country",
      countryCode: fixture.countryCode,
      officialUrl: fixture.officialUrl,
      genres: [],
      catalogOrder: 9000,
      editions: {
        create: {
          year: 2027,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  const [edition] = festival.editions;
  const input = {
    kind: fixture.kind,
    festivalSlug: festival.slug,
    editionId: edition.id,
    editionYear: edition.year,
    sourceUrl: fixture.sourceUrl,
    commit,
  };
  const where = { festivalId: festival.id };
  const cli = (apply?: string) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "scripts/register-organizer-guidance.mjs",
          `--kind=${input.kind}`,
          `--slug=${input.festivalSlug}`,
          `--edition=${input.editionId}`,
          `--year=${input.editionYear}`,
          `--source=${input.sourceUrl}`,
          `--commit=${input.commit}`,
          ...(apply ? [`--apply=${apply}`] : []),
        ],
        { encoding: "utf8" },
      ),
    );
  try {
    const roster = await db.festivalSource.create({
      data: {
        ...where,
        festivalSlug: festival.slug,
        editionId: edition.id,
        editionYear: edition.year,
        url: fixture.existingUrl,
        enabled: true,
        strategies: ["html_fallback"],
        parserKey: "html_fallback",
        refreshPolicy: "daily",
        cadenceSeconds: 86400,
        configurationBackfilledAt: new Date(),
        nextRunAt: new Date(Date.now() + 86400000),
      },
    });
    const plan = cli();
    assert.equal(plan.applied, false);
    assert.equal(plan.sourceId, null);
    assert.deepEqual(await db.festivalSource.findMany({ where }), [roster]);
    await assert.rejects(
      registerOrganizerGuidance(db, { ...input, editionYear: edition.year + 1 }),
      /exact edition/,
    );
    await assert.rejects(registerOrganizerGuidance(db, input, "b".repeat(64)), /plan changed/);
    await db.festival.update({
      where: { id: festival.id },
      data: { officialUrl: "https://unrelated.example/" },
    });
    await assert.rejects(registerOrganizerGuidance(db, input, plan.fingerprint), /exact edition/);
    await db.festival.update({
      where: { id: festival.id },
      data: { officialUrl: festival.officialUrl },
    });
    const applied = cli(plan.fingerprint);
    assert.equal(applied.applied, true);
    assert.ok(applied.sourceId);
    const source = await db.festivalSource.findUniqueOrThrow({ where: { id: applied.sourceId } });
    assert.equal(source.url, input.sourceUrl);
    assert.equal(source.editionId, edition.id);
    assert.equal(source.editionYear, edition.year);
    assert.equal(source.enabled, true);
    assert.equal(source.parserKey, fixture.strategy);
    assert.deepEqual(source.strategies, [fixture.strategy]);
    if (fixture.strategy === "manual_review")
      assert.match(source.manualReviewReason ?? "", /protected importer/);
    else assert.equal(source.manualReviewReason, null);
    assert.equal(source.cadenceSeconds, 604800);
    assert.ok(source.nextRunAt && source.nextRunAt.getTime() <= Date.now());
    for (const field of ["fetchUrl", "followLinkPattern", "requestHeaders"] as const) {
      assert.equal(source[field], null);
    }
    if (fixture.kind === "organizer-terms") assert.ok(registeredEditionOrganizerSource(source));
    const scheduled = await db.festivalSource.update({
      where: { id: source.id },
      data: { nextRunAt: new Date(Date.now() + 86400000), lastAttemptAt: new Date() },
    });
    const replay = cli(plan.fingerprint);
    assert.equal(replay.applied, false);
    assert.equal(replay.alreadyConfigured, true);
    assert.equal(replay.sourceId, source.id);
    assert.equal(await db.festivalSource.count({ where }), 2);
    assert.deepEqual(await db.festivalSource.findUnique({ where: { id: roster.id } }), roster);
    assert.deepEqual(await db.festivalSource.findUnique({ where: { id: source.id } }), scheduled);
    assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: edition.id } }), edition);
    const conflicting = await db.festivalSource.update({
      where: { id: source.id },
      data: { fetchUrl: fixture.existingUrl },
    });
    await assert.rejects(registerOrganizerGuidance(db, input, plan.fingerprint), /not replaced/);
    assert.deepEqual(await db.festivalSource.findUnique({ where: { id: source.id } }), conflicting);
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { recordState: "ARCHIVED" },
    });
    await assert.rejects(registerOrganizerGuidance(db, input, plan.fingerprint), /exact edition/);
    assert.deepEqual(
      await db.adminAuditEntry.findMany({
        where: {
          action: "ingestion.organizer_source.registered",
          resourceKey: festival.slug,
        },
        select: { metadata: true },
      }),
      [{ metadata: { ...applied, published: false, providerJobs: 0 } }],
    );
    assert.equal(await db.catalogPublication.count({ where: { festivalSlug: festival.slug } }), 0);
    assert.equal(await db.editionOrganizer.count({ where: { editionId: edition.id } }), 0);
    assert.equal(await db.ingestionAttempt.count({ where: { festivalSlug: festival.slug } }), 0);
    assert.equal(
      await db.catalogPlaylistRefresh.count({ where: { festivalSlug: festival.slug } }),
      0,
    );
  } finally {
    await db.festivalSource.deleteMany({ where });
    await db.festival.delete({ where: { id: festival.id } });
  }
}

for (const fixture of [
  {
    kind: "admission",
    slug: "polandrock",
    countryCode: "PL",
    officialUrl: "https://polandrockfestival.pl/",
    existingUrl: "https://polandrockfestival.pl/",
    sourceUrl: "https://newsroom.polandrockfestival.pl/",
    strategy: "html_fallback",
  },
  {
    kind: "rail-shuttle",
    slug: "graspop",
    countryCode: "BE",
    officialUrl: "https://www.graspop.be/",
    existingUrl: "https://www.graspop.be/en/info/festival-essentials",
    sourceUrl: "https://www.graspop.be/en/info/shuttles",
    strategy: "manual_review",
  },
  {
    kind: "organizer-terms",
    slug: "rock-werchter",
    countryCode: "BE",
    officialUrl: "https://rockwerchter.be/",
    existingUrl: "https://www.rockwerchter.be/en/",
    sourceUrl: ROCK_WERCHTER_TERMS,
    strategy: "manual_review",
  },
] as const) {
  test(`${fixture.kind} registration adds a due source without changing existing source or edition`, () =>
    assertIndependentRegistration(fixture));
}
test.after(() => db.$disconnect());
