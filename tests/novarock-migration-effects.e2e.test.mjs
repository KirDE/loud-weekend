import assert from "node:assert/strict";
import { test } from "node:test";
import {
  publishAgentFestivalResolution,
  publishIngestionResult,
  publishReviewedLineupAdditions,
  publishReviewedEditionTickets,
} from "../lib/catalog/publication.ts";
import { buildNovarockDiagnosticLedger } from "../lib/ingestion/recipe-migration-ledger.ts";
import { reportNovarockMigrationCase } from "../lib/ingestion/recipe-migration-novarock-report.ts";
import { replayNovarockMigrationCase } from "../lib/ingestion/recipe-migration-novarock.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { decisionFixture, tickets } from "./support/novarock-migration-fixture.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test.after(() => db.$disconnect());

const rollback = new Error("Discard the Nova Rock fixture");
async function isolatedPublication(work) {
  let result;
  await assert.rejects(
    db.$transaction(
      async (tx) => {
        result = await work(tx);
        throw rollback;
      },
      { timeout: 15_000 },
    ),
    (error) => error === rollback,
  );
  return result;
}

async function setup(tx, fixture) {
  const { slug, editionYear } = fixture.baseline;
  const festival = await tx.festival.create({
    data: {
      slug,
      name: "Nova Rock migration fixture",
      country: "Austria",
      countryCode: "AT",
      officialUrl: fixture.binding.origin,
      genres: [],
    },
  });
  const edition = await tx.festivalEdition.create({
    data: {
      festivalId: festival.id,
      id: fixture.editionId,
      year: editionYear,
      status: "CONFIRMED",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      startDate: new Date("2027-06-09"),
      endDate: new Date("2027-06-12"),
      sourceUpdatedAt: new Date("2026-01-01"),
    },
  });
  await tx.artist.createMany({
    data: fixture.artists.map((artist) => ({
      ...artist,
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    })),
  });
  await tx.lineupEntry.createMany({
    data: fixture.reviewedLineup.lineup.map(({ artist: _artist, ...row }) => ({
      ...row,
      editionId: edition.id,
    })),
  });

  async function snapshot() {
    const where = { editionId: edition.id };
    const catalogue = await tx.festivalEdition.findUniqueOrThrow({
      where: { id: edition.id },
      select: { ticketStatus: true, ticketsUrl: true, completeness: true, sourceUpdatedAt: true },
    });
    const roster = await tx.lineupEntry.findMany({
      where,
      orderBy: [{ billing: "asc" }, { position: "asc" }],
      select: { artistId: true, billing: true, position: true, status: true },
    });
    const publications = await tx.catalogPublication.findMany({
      where: { festivalSlug: slug, editionYear },
      select: { fields: true, source: true, affectedArtistIds: true },
    });
    const provenance = await tx.editionProvenance.findMany({
      where,
      select: { field: true, url: true, checkedAt: true },
      orderBy: { field: "asc" },
    });
    const events = await tx.notificationEvent.findMany({
      where: { festivalId: `${slug}:${editionYear}` },
      select: { type: true, artistId: true },
    });
    return {
      catalogue,
      roster,
      publications,
      provenance,
      events,
      auditCount: await tx.adminAuditEntry.count(),
      outboxCount: await tx.ingestionNotificationOutbox.count(),
      refreshCount: await tx.catalogPlaylistRefresh.count(),
      playlists: await tx.festivalPlaylist.findMany({ where }),
    };
  }
  return { edition, snapshot };
}

test("Nova Rock writers preserve lineup provenance and events but differ on ticket effects", async () => {
  const fixture = decisionFixture();
  const report = await replayNovarockMigrationCase(fixture);
  const legacyDecision = report.legacy.decision;
  const plan = report.billingComparison.lineupPlan;
  assert.equal(legacyDecision.publishable, false);
  assert.match(legacyDecision.reviewReasons.join(" "), /Agent review required/);
  assert.equal(plan.status, "additions");
  assert.equal(report.billingComparison.matchingLineupAdditions, true);
  assert.equal(report.ticketComparison.outcome, "matchingStockDecision");

  // Test actual preconditions before touching either publication writer.
  await assert.rejects(
    publishIngestionResult(db, {
      attemptId: "no-automatic-attempt",
      result: legacyDecision,
      sourceCommit: "a".repeat(40),
    }),
    /Refusing ambiguous ingestion publication/,
  );
  await assert.rejects(
    registerRecipeDraft(
      db,
      { ...fixture, actorId: "test-reviewer" },
      fixture.binding,
      fixture.recipe,
    ),
    /Extended HTML evidence is available for offline parity only/,
  );

  const legacy = await isolatedPublication(async (tx) => {
    const { edition, snapshot } = await setup(tx, fixture);
    const before = await snapshot();
    const candidate = report.legacy.extraction;
    // Explicit fixture-only review intent, not an automatic approval or a reconstructed review.
    const request = {
      editionId: edition.id,
      festivalSlug: fixture.baseline.slug,
      sourceId: "fixture-legacy-nova-reviewed",
      reason: "Synthetic reviewed additive fixture",
      facts: {
        headliners: fixture.baseline.headliners,
        lineup: [...fixture.baseline.lineup, ...candidate.lineup],
        ticketsUrl: candidate.ticketsUrl,
        ticketStatus: candidate.ticketStatus,
      },
      evidence: ["lineup", "ticketsUrl", "ticketStatus"].map((field) => {
        const { sourceUrl, observedAt, excerpt } = candidate.evidence.find(
          (item) => item.field === field,
        );
        return { field, url: sourceUrl, checkedAt: observedAt, excerpt };
      }),
      reviewedAt: new Date(fixture.replayAt),
    };
    const publication = await publishAgentFestivalResolution(tx, request);
    assert(publication);
    assert.equal(publication.playlistRefreshRequested, false);
    const after = await snapshot();
    assert.equal((await publishAgentFestivalResolution(tx, request)).id, publication.id);
    assert.deepEqual(await snapshot(), after);
    return { before, after };
  });

  const recipe = await isolatedPublication(async (tx) => {
    const { edition, snapshot } = await setup(tx, fixture);
    const before = await snapshot();
    // Only the inner reviewed writer is exercised: operational draft registration was refused.
    const request = {
      editionId: edition.id,
      editionYear: edition.year,
      festivalSlug: fixture.baseline.slug,
      sourceId: "fixture-recipe-nova-reviewed",
      artistIds: plan.additions,
      lineupSource: report.recipe.preview.observations.lineup.evidence,
      evidence: { manifest: report.recipe.manifest, claims: plan.artistClaims },
    };
    const publication = await publishReviewedLineupAdditions(tx, request);
    assert(publication);
    assert.equal(publication.playlistRefreshRequested, false);
    const after = await snapshot();
    const replay = await replayNovarockMigrationCase(decisionFixture({ added: true }));
    assert.equal(replay.billingComparison.lineupPlan.status, "noChanges");
    assert.equal(
      await publishReviewedLineupAdditions(tx, {
        ...request,
        artistIds: replay.billingComparison.lineupPlan.additions,
      }),
      null,
    );
    assert.deepEqual(await snapshot(), after);
    return { before, after };
  });

  assert.deepEqual(legacy.before, recipe.before);
  for (const { before, after } of [legacy, recipe]) {
    const oldRoles = before.roster.map(({ position: _position, ...row }) => row);
    assert.deepEqual(
      after.roster
        .filter(({ artistId }) => artistId !== "test-4")
        .map(({ position: _position, ...row }) => row),
      oldRoles,
    );
    assert.equal(after.roster.length, before.roster.length + 1);
    assert.deepEqual(
      after.publications.map(({ affectedArtistIds }) => affectedArtistIds),
      [["test-4"]],
    );
    for (const key of ["auditCount", "outboxCount", "refreshCount", "playlists"])
      assert.deepEqual(after[key], before[key]);
  }
  assert.deepEqual(
    recipe.after.roster.filter(({ artistId }) => artistId !== "test-4"),
    recipe.before.roster,
  );
  assert.equal(legacy.after.catalogue.ticketStatus, "AVAILABLE");
  assert.equal(legacy.after.catalogue.ticketsUrl, tickets);
  assert.deepEqual(recipe.after.catalogue, recipe.before.catalogue);
  assert.deepEqual(
    legacy.after.provenance.map(({ field }) => field),
    ["lineup", "ticketStatus", "ticketsUrl"],
  );
  assert.deepEqual(
    recipe.after.provenance,
    legacy.after.provenance.filter(({ field }) => field === "lineup"),
  );
  assert.deepEqual(legacy.after.events, [{ type: "ARTIST_ADDED", artistId: "test-4" }]);
  assert.deepEqual(recipe.after.events, legacy.after.events);
  assert.deepEqual(legacy.after.publications[0].fields.sort(), [
    "lineup",
    "ticketStatus",
    "ticketsUrl",
  ]);
  assert.deepEqual(recipe.after.publications[0].fields, ["lineup"]);

  // Supply measured values, not the effects guessed by either offline decision.
  const measure = ({ before, after }) => ({
    roster: after.roster,
    tickets: { status: after.catalogue.ticketStatus, url: after.catalogue.ticketsUrl },
    provenance: after.provenance,
    publications: after.publications,
    notifications: after.events,
    outbox: after.outboxCount - before.outboxCount,
    audits: after.auditCount - before.auditCount,
    providerWork: after.refreshCount - before.refreshCount,
  });
  const revisions = { legacy: "a".repeat(40), recipe: "b".repeat(40) };
  const { comparison, scopeSha256 } = await reportNovarockMigrationCase(fixture, revisions);
  const { sourceId, editionId, inputDigest, baselineDigest } = comparison.context.legacy;
  const ledger = await buildNovarockDiagnosticLedger(
    { sourceId, editionId, lane: "novarockTwoDocument" },
    revisions,
    {
      changed: {
        input: fixture,
        inputDigest,
        baselineDigest,
        effects: { scopeSha256, legacy: measure(legacy), recipe: measure(recipe) },
      },
    },
  );
  const measured = ledger.cases[1];
  assert.equal(measured.blocker, "unresolvedDifference");
  assert.equal(measured.report.effects.boundary, "innerCatalogueWriters");
  assert.equal(measured.report.decisions.ticket.outcome, "matchingStockDecision");
  const keys = measured.report.comparison.differences
    .filter(({ section }) => section === "catalogueEffects")
    .map(({ key }) => key);
  assert.deepEqual(keys, ["roster", "tickets", "provenance", "publications"]);
});

test("exact Nova Rock ticket fixture fences ticket-only effects, rollback and no-op", async () => {
  const fixture = decisionFixture();
  const preview = await replayNovarockMigrationCase(fixture);
  const target = preview.recipe.ticketReviewTarget;
  assert(target);
  const checked = await replayNovarockMigrationCase({ ...fixture, ticketReviewIntent: target });
  assert.equal(checked.recipe.ticketIntentMatch, "exactFixtureMatch");
  const { stock } = checked.recipe;
  const changes = checked.ticketComparison.recipeChanges;
  assert.deepEqual(changes.map(({ field }) => field).sort(), ["ticketStatus", "ticketsUrl"]);

  // The fixture serves as the reviewed caller. There is no live approval or audit here.
  await isolatedPublication(async (tx) => {
    const { edition, snapshot } = await setup(tx, fixture);
    assert.equal(edition.id, target.editionId);
    assert.equal(edition.year, target.editionYear);
    const before = await snapshot();
    assert.equal(before.catalogue.ticketStatus, "UNKNOWN");
    assert.equal(before.catalogue.ticketsUrl, null);
    const request = {
      editionId: edition.id,
      editionYear: edition.year,
      festivalSlug: fixture.baseline.slug,
      sourceId: `fixture-nova-ticket:${target.candidateSha256}`,
      before: { ticketStatus: "UNKNOWN", ticketsUrl: null },
      ticketStatus: changes.find(({ field }) => field === "ticketStatus").after,
      officialPage: {
        url: stock.evidence.url,
        observedAt: stock.evidence.observedAt,
        excerpt: `${stock.product}; ${stock.offer}; ${stock.status}`,
      },
      reviewedAt: new Date(fixture.replayAt),
      evidence: { intent: target, document: stock.evidence },
    };
    const publish = (overrides = {}) =>
      publishReviewedEditionTickets(tx, { ...request, ...overrides });
    await assert.rejects(publish({ editionYear: edition.year - 1 }), /edition changed/);
    await assert.rejects(publish({ editionId: "other-fixture" }), /edition changed/);
    await assert.rejects(
      publish({ before: { ticketStatus: "SOLD_OUT", ticketsUrl: null } }),
      /baseline changed/,
    );
    await assert.rejects(publish({ reviewedAt: new Date(0) }), /Invalid reviewed ticket evidence/);
    assert.deepEqual(await snapshot(), before);

    await tx.$executeRaw`SAVEPOINT fixture_ticket_effects`;
    assert(await publish());
    assert.equal((await snapshot()).catalogue.ticketStatus, "AVAILABLE");
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT fixture_ticket_effects`;
    await tx.$executeRaw`RELEASE SAVEPOINT fixture_ticket_effects`;
    assert.deepEqual(await snapshot(), before);

    const publication = await publish();
    assert(publication);
    assert.equal(publication.lineupChanged, false);
    assert.equal(publication.playlistRefreshRequested, false);
    const after = await snapshot();
    assert.deepEqual(after, {
      ...before,
      catalogue: {
        ...before.catalogue,
        ticketStatus: "AVAILABLE",
        ticketsUrl: tickets,
        sourceUpdatedAt: new Date(stock.evidence.observedAt),
      },
      provenance: ["ticketStatus", "ticketsUrl"].map((field) => ({
        field,
        url: tickets,
        checkedAt: new Date(stock.evidence.observedAt),
      })),
      publications: [{ fields: publication.fields, source: "INGESTION", affectedArtistIds: [] }],
    });
    assert.deepEqual([...publication.fields].sort(), ["ticketStatus", "ticketsUrl"]);
    await assert.rejects(publish(), /baseline changed/);
    assert.equal(
      await publish({
        before: { ticketStatus: "AVAILABLE", ticketsUrl: tickets },
        sourceId: "fixture-nova-ticket-no-op",
      }),
      null,
    );
    assert.deepEqual(await snapshot(), after);

    // The old action cannot be treated as an approval of the newly observed no-op.
    const unchanged = await replayNovarockMigrationCase({
      ...fixture,
      baseline: { ...fixture.baseline, ticketStatus: "available", ticketsUrl: tickets },
      ticketReviewIntent: target,
    });
    assert.equal(unchanged.recipe.ticketIntentMatch, "intentMismatch");
    assert.deepEqual(unchanged.ticketComparison.recipeChanges, []);
  });
});
