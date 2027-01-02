import { databaseOf } from "../lib/database.ts";
import sitemap from "../app/sitemap.ts";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { DatabaseCatalogRepository } from "../lib/catalog/repository.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { storeTicketOffers } from "./support/stored-proposals.ts";
import { TICKET_OFFER_MAX_AGE_MS } from "../lib/domain/ticket-offer-proposal.ts";
import {
  approvedTicketOffers,
  listTicketOfferReviewEditions,
  readApprovedTicketOffers,
  readPendingTicketOffers,
} from "../lib/ingestion/ticket-offer-proposal-store.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "tier-fixture";
const officialUrl = "https://tier-fixture.example/";
let editionId: string;
let fixtureArtistId: string;
const publicItem = async () =>
  (await new DatabaseCatalogRepository(databaseOf(db)).read()).festivals.find(
    (f) => f.slug === slug,
  )!;
const time = Date.now() - 10_000;
const readApproved = async () =>
  (await readApprovedTicketOffers(databaseOf(db), [editionId]))[0] ?? null;
const input = (delta = 0) => ({
  editionId,
  observedAt: new Date(time + delta).toISOString(),
});
test.before(async () => {
  // Refuse to overwrite fixtures/data owned by another test suite.
  assert.equal(await db.festival.count({ where: { slug } }), 0, "Requires isolated disposable DB");
  const f = await db.festival.create({
    data: {
      slug,
      name: "Synthetic Tier Festival",
      country: "France",
      countryCode: "FR",
      officialUrl,
      genres: [],
    },
  });
  const e = await db.festivalEdition.create({
    data: {
      festivalId: f.id,
      year: 2027,
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "COMPLETE",
      sourceUpdatedAt: new Date(time),
    },
  });
  editionId = e.id;
  const artist = await db.artist.create({
    data: {
      slug: `tier-${randomUUID()}`,
      name: "Synthetic Tier Artist",
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  fixtureArtistId = artist.id;
});
test.after(async () => {
  if (editionId)
    await db.festival.deleteMany({ where: { slug, editions: { some: { id: editionId } } } });
  if (fixtureArtistId) await db.artist.delete({ where: { id: fixtureArtistId } });
  await db.$disconnect();
});
test("a stored observation is listed and read as pending without catalogue or provider work", async () => {
  const before = await db.festivalEdition.findUnique({ where: { id: editionId } });
  const pubs = await db.catalogPublication.count();
  const jobs = await db.catalogPlaylistRefresh.count();
  const notifications = await db.ingestionNotificationOutbox.count();
  assert.deepEqual(await listTicketOfferReviewEditions(db), []);
  await storeTicketOffers(db, input());
  assert.deepEqual(await listTicketOfferReviewEditions(db), [{ id: editionId, year: 2027 }]);
  const pending = await readPendingTicketOffers(db, editionId);
  assert.equal(pending!.reviewState, "pending");
  assert.deepEqual(
    pending!.proposal.offers.map((o) => o.status),
    ["sold_out", "not_on_sale"],
  );
  assert.equal(pending!.proposal.offers[0].price!.amountMinor, 38900);
  assert.equal(pending!.proposal.offers[1].price, null);
  assert.equal(await db.ticketOfferProposalSnapshot.count(), 1);
  assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: editionId } }), before);
  assert.equal(await db.catalogPublication.count(), pubs);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  assert.equal(await db.ingestionNotificationOutbox.count(), notifications);
});
test("the newest observation wins without rewriting history", async () => {
  await storeTicketOffers(db, input(1));
  await storeTicketOffers(db, { ...input(2), amountMinor: 39900 });
  assert.equal(await db.ticketOfferProposalSnapshot.count(), 3);
  assert.equal(
    (await readPendingTicketOffers(db, editionId))!.proposal.offers[0].price!.amountMinor,
    39900,
  );
});
test("readback rejects stored value/time/source/hash drift instead of falling back", async () => {
  const row = await db.ticketOfferProposalSnapshot.findFirstOrThrow({
    orderBy: { observedAt: "desc" },
  });
  for (const patch of [
    { sourceUrl: "https://other.invalid/" },
    { contentHash: "0".repeat(64) },
    { proposal: { ...(row.proposal as object), ticketStatus: "available" } },
    { observedAt: new Date(time + 50) },
  ]) {
    await db.ticketOfferProposalSnapshot.update({ where: { id: row.id }, data: patch });
    await assert.rejects(readPendingTicketOffers(db, editionId));
    await db.ticketOfferProposalSnapshot.update({
      where: { id: row.id },
      data: {
        sourceUrl: row.sourceUrl,
        contentHash: row.contentHash,
        parserVersion: row.parserVersion,
        proposal: row.proposal!,
        observedAt: row.observedAt,
      },
    });
  }
  await db.festivalEdition.update({ where: { id: editionId }, data: { year: 2028 } });
  await assert.rejects(readPendingTicketOffers(db, editionId));
  await db.festivalEdition.update({ where: { id: editionId }, data: { year: 2027 } });
  assert.equal(await db.ticketOfferProposalSnapshot.count(), 3);
});

test("rejects slug and current-edition target drift", async () => {
  const e = await db.festivalEdition.findUniqueOrThrow({ where: { id: editionId } });
  await db.festival.update({ where: { id: e.festivalId }, data: { slug: "foreign-festival" } });
  await assert.rejects(readPendingTicketOffers(db, editionId));
  await db.festival.update({ where: { id: e.festivalId }, data: { slug } });
  await db.festivalEdition.update({ where: { id: editionId }, data: { recordState: "ARCHIVED" } });
  await assert.rejects(readPendingTicketOffers(db, editionId));
  assert.deepEqual(await listTicketOfferReviewEditions(db), []);
  await db.festivalEdition.update({ where: { id: editionId }, data: { recordState: "CURRENT" } });
  assert.equal(await db.ticketOfferProposalSnapshot.count(), 3);
});

test("explicit review validates revision and authorization, audits and supports replay", async () => {
  const { decideTicketOffers } = await import("../lib/ingestion/ticket-offer-proposal-store.ts");
  const sitemapDates = async () =>
    Object.fromEntries(
      (await sitemap()).map(({ url, lastModified }) => [new URL(url).pathname, lastModified]),
    );
  const baseline = await sitemapDates();
  const oldAllowlist = process.env.ADMIN_EMAILS;
  const actor = await db.user.create({
    data: { email: `synthetic-tier-${randomUUID()}@example.invalid`, role: "USER" },
  });
  const before = await db.festivalEdition.findUnique({ where: { id: editionId } });
  const counts = await Promise.all([
    db.catalogPublication.count(),
    db.catalogPlaylistRefresh.count(),
    db.ingestionNotificationOutbox.count(),
  ]);
  try {
    const row = await db.ticketOfferProposalSnapshot.findFirstOrThrow({
      where: { editionId },
      orderBy: { observedAt: "desc" },
    });
    const review = {
      snapshotId: row.id,
      expectedContentHash: row.contentHash,
      decision: "approve" as const,
      actorId: actor.id,
    };
    assert.equal(await readApproved(), null, "pending is never public");
    assert.equal((await publicItem()).ticketOffers, undefined);
    process.env.ADMIN_EMAILS = actor.email;
    await assert.rejects(decideTicketOffers(db, review), /Authorized/);
    await db.user.update({ where: { id: actor.id }, data: { role: "EDITOR" } });
    process.env.ADMIN_EMAILS = "";
    await assert.rejects(decideTicketOffers(db, review), /Authorized/);
    process.env.ADMIN_EMAILS = actor.email;
    await assert.rejects(decideTicketOffers(db, { ...review, actorId: "missing" }), /Authorized/);
    await assert.rejects(
      decideTicketOffers(db, { ...review, expectedContentHash: "0".repeat(64) }),
      /revision/,
    );
    const old = await db.ticketOfferProposalSnapshot.findFirstOrThrow({
      where: { editionId },
      orderBy: { observedAt: "asc" },
    });
    await assert.rejects(
      decideTicketOffers(db, {
        ...review,
        snapshotId: old.id,
        expectedContentHash: old.contentHash,
      }),
      /Superseded/,
    );
    assert.equal(await db.ticketOfferReviewDecision.count(), 0);
    assert.equal(await db.adminAuditEntry.count({ where: { actorId: actor.id } }), 0);
    // A real transaction with an injected audit failure must roll back the decision.
    const failAuditDb = new Proxy(db, {
      get(target, key) {
        if (key === "$transaction")
          return (
            fn: (tx: import("@prisma/client").Prisma.TransactionClient) => Promise<unknown>,
          ) =>
            db.$transaction(async (tx) => {
              const wrapped = new Proxy(tx, {
                get(inner, name) {
                  if (name === "adminAuditEntry")
                    return {
                      create: async () => {
                        throw new Error("injected audit failure");
                      },
                    };
                  return Reflect.get(inner, name);
                },
              });
              return (fn as (value: typeof tx) => Promise<unknown>)(wrapped);
            });
        return Reflect.get(target, key);
      },
    });
    await assert.rejects(decideTicketOffers(failAuditDb, review), /injected audit failure/);
    assert.equal(await db.ticketOfferReviewDecision.count(), 0);
    assert.equal(await readApproved(), null);
    assert.deepEqual(await sitemapDates(), baseline, "pending and rolled-back reviews are private");
    const [first, second] = await Promise.all([
      decideTicketOffers(db, review),
      decideTicketOffers(db, review),
    ]);
    assert.equal(first.id, second.id);
    const published = await sitemapDates();
    const dossierPaths = new Set(["/", "/festivals/tier-fixture/"]);
    assert.deepEqual(Object.keys(published), Object.keys(baseline));
    for (const path of dossierPaths) assert.ok(path in published, path);
    for (const [path, date] of Object.entries(published)) {
      assert.equal(
        date,
        dossierPaths.has(path) ? first.createdAt.toISOString() : baseline[path],
        path,
      );
    }
    await decideTicketOffers(db, review);
    assert.deepEqual(await sitemapDates(), published, "decision replay leaves freshness unchanged");
    assert.equal(await db.adminAuditEntry.count({ where: { actorId: actor.id } }), 1);
    assert.equal((await readPendingTicketOffers(db, editionId))!.reviewState, "approved");
    const publicOffers = (await publicItem()).ticketOffers!;
    assert.deepEqual(
      publicOffers.offers.map((o) => o.status),
      ["sold_out", "not_on_sale"],
    );
    assert.equal(publicOffers.offers[0].price!.amountMinor, 39900);
    assert.equal((await publicItem()).ticketStatus, "unknown");
    assert.doesNotMatch(
      JSON.stringify(publicOffers),
      /actorId|contentHash|excerpt|approvedAt|snapshotId|reviewState/,
    );
    assert.equal(
      (await new DatabaseCatalogRepository(databaseOf(db)).read()).editions.find(
        (e) => e.slug === slug,
      )!.ticketOffers!.editionYear,
      2027,
    );
    // A row from the time when the sessions used the zone of Berlin.
    const shift = (hours: number) => db.$executeRaw`UPDATE "TicketOfferProposalSnapshot"
      SET "observedAt" = "observedAt" + ${hours} * interval '1 hour' WHERE id = ${row.id}`;
    await shift(-2);
    assert.equal((await readApproved())!.proposal.observedAt, row.observedAt.toISOString());
    assert.equal(
      (await approvedTicketOffers(db, editionId))!.proposal.observedAt,
      row.observedAt.toISOString(),
    );
    await shift(2);
    await assert.rejects(
      decideTicketOffers(db, { ...review, decision: "reject" }),
      /already decided/,
    );
    // Newer pending and rejected proposals must not replace explicit approval.
    const newer = await storeTicketOffers(db, {
      editionId,
      observedAt: new Date(Math.max(Date.now(), row.observedAt.getTime() + 1)).toISOString(),
      amountMinor: 40900,
    });
    assert.equal((await readPendingTicketOffers(db, editionId))!.reviewState, "pending");
    assert.equal((await readApproved())!.proposal.observedAt, row.observedAt.toISOString());
    const reject = {
      ...review,
      snapshotId: newer.id,
      expectedContentHash: newer.contentHash,
      decision: "reject" as const,
    };
    assert.deepEqual(await sitemapDates(), published, "new staging stays private");
    await decideTicketOffers(db, reject);
    assert.deepEqual(await sitemapDates(), published, "rejection leaves freshness unchanged");
    assert.equal((await readPendingTicketOffers(db, editionId))!.reviewState, "rejected");
    assert.deepEqual((await publicItem()).ticketOffers, publicOffers);
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { recordState: "ARCHIVED" },
    });
    const archived = (await new DatabaseCatalogRepository(databaseOf(db)).read()).editions.find(
      (e) => e.slug === slug,
    )!;
    assert.equal(archived.ticketOffers, undefined, "the batch reader excludes archived approvals");
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { recordState: "CURRENT", updatedAt: before!.updatedAt },
    });
    assert.equal((await readApproved())!.proposal.observedAt, row.observedAt.toISOString());
    assert.equal(await db.adminAuditEntry.count({ where: { actorId: actor.id } }), 2);
    // Mutated approval proof must fail, never fall back to another snapshot.
    await db.ticketOfferReviewDecision.update({
      where: { id: first.id },
      data: { contentHash: "0".repeat(64) },
    });
    await assert.rejects(readApproved(), /decision proof/);
    await assert.rejects(publicItem(), /decision proof/);
    await db.ticketOfferReviewDecision.update({
      where: { id: first.id },
      data: { contentHash: row.contentHash },
    });
    await db.ticketOfferProposalSnapshot.update({
      where: { id: row.id },
      data: { contentHash: "0".repeat(64) },
    });
    await assert.rejects(readApproved(), /proof mismatch/);
    await db.ticketOfferProposalSnapshot.update({
      where: { id: row.id },
      data: { contentHash: row.contentHash },
    });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + TICKET_OFFER_MAX_AGE_MS + 1;
      assert.equal(await readApproved(), null, "expired approval is not current inventory");
      assert.equal((await publicItem()).ticketOffers, undefined);
    } finally {
      Date.now = realNow;
    }
    // Target drift invalidates even an approved snapshot.
    await db.festivalEdition.update({ where: { id: editionId }, data: { year: 2028 } });
    await assert.rejects(readApproved(), /proof mismatch/);
    await db.festivalEdition.update({
      where: { id: editionId },
      data: { year: 2027, updatedAt: before!.updatedAt },
    });
    assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: editionId } }), before);
    assert.deepEqual(
      await Promise.all([
        db.catalogPublication.count(),
        db.catalogPlaylistRefresh.count(),
        db.ingestionNotificationOutbox.count(),
      ]),
      counts,
    );
  } finally {
    if (oldAllowlist === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = oldAllowlist;
    // Keep append-only audit and its synthetic actor in this disposable DB.
    // The fixture edition cleanup cascades its proposal/decision history only.
  }
});

test("actual HTTP handlers: session-derived review through durable DB audit and approved readback", async () => {
  // Test-only JavaScript route loader executes transpiled actual handlers.
  const { loadReviewRoute } = await import("./support/ticket-offer-review-routes.mjs");
  const adminResponses = await import("../lib/admin-responses.ts");
  const { rejectUntrustedOrigin } = await import("../lib/request-origin.ts");
  const store = await import("../lib/ingestion/ticket-offer-proposal-store.ts");
  const oldAllowlist = process.env.ADMIN_EMAILS;
  const oldApp = process.env.APP_URL;
  const actor = await db.user.create({
    data: { email: `synthetic-http-tier-${randomUUID()}@example.invalid`, role: "EDITOR" },
  });
  const before = await db.festivalEdition.findUnique({ where: { id: editionId } });
  const row = await storeTicketOffers(db, {
    ...input(),
    observedAt: new Date(Date.now()).toISOString(),
  });
  try {
    process.env.ADMIN_EMAILS = actor.email;
    process.env.APP_URL = "https://tier.example.invalid";
    // Only cookie/session lookup is stubbed. Store, origin guard and isolated DB are real.
    const deps = {
      "@/lib/admin-access": { currentAdmin: async () => ({ id: actor.id }) },
      "@/lib/admin-responses": adminResponses,
      "@/lib/db": { db },
      "@/lib/request-origin": { rejectUntrustedOrigin },
      "@/lib/ingestion/ticket-offer-proposal-store": store,
    };
    const { GET } = await loadReviewRoute("editions", deps);
    const { POST } = await loadReviewRoute("snapshots", deps);
    const url = "https://tier.example.invalid/api/admin/ticket-offers";
    const getContext = { params: Promise.resolve({ id: editionId }) };
    const postContext = { params: Promise.resolve({ id: row.id }) };
    const pending = await GET(new Request(url), getContext);
    assert.equal(pending.status, 200);
    const revision = await pending.json();
    assert.equal(revision.contentHash, row.contentHash);
    const post = (extra = {}) =>
      POST(
        new Request(url, {
          method: "POST",
          headers: { origin: "https://tier.example.invalid", "content-type": "application/json" },
          body: JSON.stringify({
            decision: "approve",
            expectedContentHash: revision.contentHash,
            ...extra,
          }),
        }),
        postContext,
      );
    assert.equal((await post({ actorId: "forged" })).status, 400);
    assert.equal((await post({ expectedContentHash: "0".repeat(64) })).status, 409);
    assert.equal(await db.ticketOfferReviewDecision.count({ where: { snapshotId: row.id } }), 0);
    const approved = await post();
    assert.equal(approved.status, 200);
    assert.deepEqual(await approved.json(), { snapshotId: row.id, decision: "approve" });
    assert.equal((await post()).status, 200, "HTTP replay idempotent");
    assert.equal((await post({ decision: "reject" })).status, 409);
    assert.equal((await readApproved())!.proposal.observedAt, row.observedAt.toISOString());
    assert.equal((await (await GET(new Request(url), getContext)).json()).reviewState, "approved");
    assert.equal(await db.adminAuditEntry.count({ where: { actorId: actor.id } }), 1);
    assert.equal(
      (await db.ticketOfferReviewDecision.findUniqueOrThrow({ where: { snapshotId: row.id } }))
        .actorId,
      actor.id,
    );
    // Session role revocation is rechecked by persisted authorization at decision time.
    await db.user.update({ where: { id: actor.id }, data: { role: "USER" } });
    assert.equal((await post()).status, 409);
    assert.equal(await db.adminAuditEntry.count({ where: { actorId: actor.id } }), 1);
    assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: editionId } }), before);
  } finally {
    if (oldAllowlist === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = oldAllowlist;
    if (oldApp === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = oldApp;
  }
});

test("verified resale stays pending until exact approval and expires with its tiers", async () => {
  const { decideTicketOffers } = await import("../lib/ingestion/ticket-offer-proposal-store.ts");
  const resale = "https://tier-fixture.example/resale";
  const camping = {
    key: `${slug}-2027-camping-comfort`,
    kind: "camping" as const,
    label: "Comfort Camping",
    status: "available" as const,
    price: { amountMinor: 45_000, currency: "ISK", fees: "unknown" as const },
    saleDateText: null,
    excerpt: "Comfort Camping, 4 days: tickets available now",
    days: 4,
    stockText: "tickets available now",
  };
  const previous = await db.ticketOfferProposalSnapshot.findFirstOrThrow({
    where: { editionId },
    orderBy: { observedAt: "desc" },
  });
  const actor = await db.user.create({
    data: { email: `synthetic-resale-${randomUUID()}@example.invalid`, role: "EDITOR" },
  });
  const oldAllowlist = process.env.ADMIN_EMAILS;
  const before = await db.festivalEdition.findUnique({ where: { id: editionId } });
  const providerJobs = await db.catalogPlaylistRefresh.count();
  const clock = Date.now;
  try {
    process.env.ADMIN_EMAILS = actor.email;
    Date.now = () => previous.observedAt.getTime() + 2_000;
    const { id: snapshotId, contentHash } = await storeTicketOffers(db, {
      editionId,
      observedAt: new Date(Date.now()).toISOString(),
      resaleUrl: resale,
      amountMinor: 41900,
      more: [camping],
    });
    assert.equal((await publicItem()).ticketOffers?.resale, undefined);
    const pending = await readPendingTicketOffers(db, editionId);
    assert.equal(pending?.reviewState, "pending");
    assert.equal(pending?.proposal.resale?.url, resale);
    assert.match(pending?.proposal.resale?.pageHash ?? "", /^[a-f0-9]{64}$/);
    await assert.rejects(
      decideTicketOffers(db, {
        snapshotId,
        expectedContentHash: previous.contentHash,
        decision: "approve",
        actorId: actor.id,
      }),
      /revision conflict/,
    );
    await decideTicketOffers(db, {
      snapshotId,
      expectedContentHash: contentHash,
      decision: "approve",
      actorId: actor.id,
    });
    const published = await publicItem();
    assert.deepEqual(published.ticketOffers?.resale, {
      url: resale,
      sourceUrl: officialUrl,
      observedAt: pending?.proposal.resale?.observedAt,
    });
    assert.equal(published.ticketOffers?.offers[0].price?.fees, "unknown");
    const { excerpt: _excerpt, stockText: _stockText, ...publicCamping } = camping;
    assert.deepEqual(published.ticketOffers?.offers[2], publicCamping);
    assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: editionId } }), before);
    assert.equal(await db.catalogPlaylistRefresh.count(), providerJobs);
    Date.now = () => Date.parse(pending!.proposal.observedAt) + TICKET_OFFER_MAX_AGE_MS + 1;
    assert.equal((await publicItem()).ticketOffers, undefined);
  } finally {
    Date.now = clock;
    if (oldAllowlist === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = oldAllowlist;
    await db.user.update({ where: { id: actor.id }, data: { role: "USER" } });
  }
});
