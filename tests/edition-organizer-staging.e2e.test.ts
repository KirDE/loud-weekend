import assert from "node:assert/strict";
import test from "node:test";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { ROCK_WERCHTER_TERMS as url } from "../lib/ingestion/adapters/edition-organizer.ts";
import { organizerReviewCollector } from "../lib/ingestion/organizer-collector.ts";
import {
  createIngestionRun,
  ingestionQueries,
  persistAttempt,
} from "../lib/ingestion/repository.ts";
import {
  claimAgentIssue,
  inspectSource,
  releaseAgentIssue,
  resolveAgentIssue,
} from "../lib/ingestion/agent-issues.ts";
import { publishReviewedEditionOrganizer } from "../lib/catalog/publication.ts";
import { DatabaseCatalogRepository } from "../lib/catalog/repository.ts";
import { readSitemapPublications } from "../lib/catalog/sitemap-publications.ts";
import { festivalMusicEvent } from "../lib/seo.ts";
import type { ConfiguredSource } from "../lib/sources/repository.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "rock-werchter";
const startDate = "2027-07-01";
const endDate = "2027-07-04";
const html = `<!doctype html>
<title>Conditions of sale | Rock Werchter 2027</title><link rel="canonical" href="${url}">
<header><div class="header__content"><time>1-2-3-4 July 2027</time></div></header>
<main><h1>Conditions of sale</h1><div data-cb-wysiwyg><h3>1. Preamble</h3>
<p>ORGANISER refers to FIXTURE SA/NV - Example Street.</p></div></main>`;
const fetchTerms: typeof fetch = async () => {
  const page = new Response(html, { headers: { "content-type": "text/html" } });
  Object.defineProperty(page, "url", { value: url });
  return page;
};

test("the native worker and protected review publish only the exact edition organizer", async () => {
  const now = new Date();
  const leaseOwner = "fixture-worker";
  const publicationsBefore = await db.catalogPublication.count({ where: { festivalSlug: slug } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Organizer staging fixture",
      country: "Belgium",
      countryCode: "BE",
      officialUrl: "https://www.rockwerchter.be/",
      genres: [],
      catalogOrder: 9000,
      editions: {
        create: {
          year: 2027,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: now,
          startDate: new Date(startDate),
          endDate: new Date(endDate),
        },
      },
    },
    include: { editions: true },
  });
  const editionId = festival.editions[0].id;
  let runId: string | undefined;
  let sourceId: string | undefined;
  let issueKey: string | undefined;
  let testArtistId: string | undefined;
  try {
    const binding = await db.festivalSource.create({
      data: {
        festivalId: festival.id,
        festivalSlug: slug,
        editionId,
        editionYear: 2027,
        url,
        strategies: ["manual_review"],
        parserKey: "manual_review",
        refreshPolicy: "weekly",
        configurationBackfilledAt: now,
        leaseOwner,
        leaseExpiresAt: new Date(now.getTime() + 60_000),
      },
    });
    sourceId = binding.id;
    const run = await createIngestionRun(db, {
      trigger: "TEST",
      sourceCommit: "a".repeat(40),
      totalSources: 1,
    });
    runId = run.id;
    const source = {
      ...binding,
      headers: undefined,
      strategies: ["manual_review"],
    } as ConfiguredSource;
    const collect = organizerReviewCollector(source);
    assert.ok(collect);
    await assert.rejects(
      collect(source, fetchTerms, { startDate, endDate: "2027-07-05" }),
      /dates/,
    );
    const result = await collect(source, fetchTerms, { startDate, endDate });
    const input = {
      runId: run.id,
      festivalSlug: slug,
      requestedUrl: url,
      durationMs: 1,
      startedAt: now,
      endedAt: new Date(),
      result,
      sourceLease: { id: binding.id, owner: leaseOwner, updatedAt: binding.updatedAt },
    };
    await assert.rejects(
      persistAttempt(db, { ...input, sourceLease: undefined }),
      /require a source lease/,
    );
    await assert.rejects(
      persistAttempt(db, { ...input, result: { ...result, publishable: true } }),
      /Invalid/,
    );
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { endDate: new Date("2027-07-05") },
    });
    await assert.rejects(persistAttempt(db, input), /binding changed/);
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { endDate: new Date(endDate) },
    });
    await assert.rejects(
      persistAttempt(db, {
        ...input,
        result: {
          ...result,
          candidate: {
            ...result.candidate,
            organizer: { ...result.candidate.organizer!, editionId: "foreign-edition" },
          },
        },
      }),
      /lease is no longer active/,
    );
    await db.festivalSource.update({
      where: { id: binding.id },
      data: { leaseRecipeRevision: 1, leaseRecipeGeneration: 1, updatedAt: binding.updatedAt },
    });
    await assert.rejects(persistAttempt(db, input), /lease is no longer active/);
    assert.equal(await db.ingestionAttempt.count({ where: { runId: run.id } }), 0);
    await db.festivalSource.update({
      where: { id: binding.id },
      data: {
        leaseRecipeRevision: null,
        leaseRecipeGeneration: null,
        updatedAt: binding.updatedAt,
      },
    });
    const attempt = await persistAttempt(db, input);
    assert.equal(attempt.status, "REVIEW");
    const candidate = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
      include: { evidence: true },
    });
    assert.equal(candidate.reviewState, "PENDING");
    assert.equal(candidate.publishable, false);
    assert.equal(candidate.evidence.length, 1);
    assert.equal(candidate.evidence[0].contentHash, result.candidate.organizer?.contentHash);
    assert.equal(await db.ingestionSourceState.count({ where: { festivalSlug: slug } }), 0);
    assert.equal(
      await db.catalogPublication.count({ where: { festivalSlug: slug } }),
      publicationsBefore,
    );
    assert.equal(await db.festivalPlaylist.count({ where: { editionId } }), 0);
    await db.festivalSource.update({ where: { id: binding.id }, data: { enabled: false } });
    await assert.rejects(persistAttempt(db, input), /lease is no longer active/);
    assert.equal(await db.ingestionAttempt.count({ where: { runId: run.id } }), 1);
    await db.festivalSource.update({
      where: { id: binding.id },
      data: { enabled: true, leaseOwner: null, leaseExpiresAt: null },
    });
    const checked = await inspectSource(db, binding.id);
    assert.ok(checked?.candidate?.editionOrganizerFingerprint);
    issueKey = checked.key;
    const claim = await claimAgentIssue(db, binding.id, checked.issueId);
    const reason = "The exact terms name the organizer for the verified edition.";
    const decision = {
      action: "apply",
      editionOrganizer: checked.candidate.editionOrganizerFingerprint,
      reason,
    };
    const resolution = {
      sourceId: binding.id,
      issueId: claim.issueId,
      snapshot: claim.snapshot,
      leaseToken: claim.leaseToken,
      decision,
    };
    await assert.rejects(
      resolveAgentIssue(db, {
        ...resolution,
        decision: { ...decision, facts: { startDate } },
      }),
      /persisted observation/,
    );
    await assert.rejects(
      resolveAgentIssue(db, {
        ...resolution,
        decision: { ...decision, editionOrganizer: "b".repeat(64) },
      }),
      /invalid/,
    );
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { endDate: new Date("2027-07-05") },
    });
    await assert.rejects(resolveAgentIssue(db, resolution), /stale/);
    assert.equal(await db.editionOrganizer.count({ where: { editionId } }), 0);
    await releaseAgentIssue(db, claim.issueId, claim.leaseToken);
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { endDate: new Date(endDate) },
    });
    const freshClaim = await claimAgentIssue(db, binding.id, checked.issueId);
    const approval = {
      ...resolution,
      leaseToken: freshClaim.leaseToken,
      snapshot: freshClaim.snapshot,
    };
    const receipt = await resolveAgentIssue(db, approval);
    assert.equal(receipt.editionOrganizerPublished, true);
    assert.equal(receipt.providerJobs, 0);
    assert.equal(receipt.parserRepairId, null);
    assert.deepEqual(await resolveAgentIssue(db, approval), receipt);
    const published = await db.editionOrganizer.findUniqueOrThrow({
      where: { editionId },
      include: { publication: true },
    });
    assert.equal(published.name, "FIXTURE SA/NV");
    assert.equal(published.sourceUrl, url);
    assert.equal(published.contentHash, candidate.evidence[0].contentHash);
    assert.deepEqual(published.publication.fields, ["organizer"]);
    assert.equal(published.publication.id, receipt.publicationId);
    const sitemap = (await readSitemapPublications(db, new Date())).get(`${slug}:2027`);
    const changedAt = published.publication.createdAt.toISOString();
    assert.equal(sitemap?.festival, changedAt);
    assert.equal(sitemap?.edition, changedAt);
    assert.equal(sitemap?.directory, null);
    assert.equal(sitemap?.listing, null);
    assert.equal(
      await db.catalogPublication.count({ where: { festivalSlug: slug } }),
      publicationsBefore + 1,
    );
    assert.equal(await db.catalogPlaylistRefresh.count({ where: { festivalSlug: slug } }), 0);
    assert.equal(await db.festivalPlaylist.count({ where: { editionId } }), 0);
    const updatedDocument = { ...result.candidate.organizer!, contentHash: "b".repeat(64) };
    assert.notEqual(updatedDocument.contentHash, published.contentHash);
    const unchanged = await db.$transaction((tx) =>
      publishReviewedEditionOrganizer(tx, {
        sourceId: "organizer-fixture-markup-change",
        organizer: updatedDocument,
        evidence: { observation: updatedDocument },
      }),
    );
    assert.equal(unchanged, null);
    assert.deepEqual(
      await db.editionOrganizer.findUniqueOrThrow({
        where: { editionId },
        include: { publication: true },
      }),
      published,
    );
    assert.deepEqual((await readSitemapPublications(db, new Date())).get(`${slug}:2027`), sitemap);
    assert.equal(
      await db.catalogPublication.count({ where: { festivalSlug: slug } }),
      publicationsBefore + 1,
    );
    const testArtist = await db.artist.create({
      data: {
        slug: "organizer-fixture-artist",
        name: "Organizer Fixture Artist",
        aliases: [],
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        identityState: "UNRESOLVED",
      },
    });
    testArtistId = testArtist.id;
    const catalog = new DatabaseCatalogRepository(db);
    const readEdition = async () => {
      const current = (await catalog.read()).editions.find((item) => item.slug === slug);
      assert.ok(current);
      return current;
    };
    const item = await readEdition();
    for (const language of ["en", "de", "ru"] as const) {
      assert.deepEqual(festivalMusicEvent(item, language)?.organizer, {
        "@type": "Organization",
        name: published.name,
      });
    }
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { endDate: new Date("2027-07-05") },
    });
    assert.equal(festivalMusicEvent(await readEdition())?.organizer, undefined);
    for (const i of [1, 2]) {
      const failedAt = new Date(Date.now() + i * 1_000);
      await persistAttempt(db, {
        runId: run.id,
        festivalSlug: slug,
        requestedUrl: url,
        durationMs: 1,
        startedAt: failedAt,
        endedAt: failedAt,
        error: "fixture-only failure",
      });
    }
    assert.equal(await ingestionQueries.consecutiveFailures(db, slug, url), 2);
    assert.equal(await ingestionQueries.consecutiveFailures(db, slug), 0);
    assert.equal(
      (await ingestionQueries.lastSuccessfulExtraction(db, slug, url))?.observedAt.toISOString(),
      candidate.evidence[0].observedAt.toISOString(),
    );
    assert.equal(await ingestionQueries.lastSuccessfulExtraction(db, slug), null);
  } finally {
    try {
      await db.$transaction(async (tx) => {
        if (issueKey) await tx.operationalState.deleteMany({ where: { key: issueKey } });
        if (runId) {
          await tx.ingestionCandidate.deleteMany({ where: { runId } });
          await tx.ingestionRun.delete({ where: { id: runId } });
        }
        if (sourceId) await tx.festivalSource.deleteMany({ where: { id: sourceId } });
        await tx.festival.delete({ where: { id: festival.id } });
        if (testArtistId) await tx.artist.delete({ where: { id: testArtistId } });
      });
    } finally {
      await db.$disconnect();
    }
  }
});
