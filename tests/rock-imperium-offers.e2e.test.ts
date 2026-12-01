import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { collectRockImperiumOffers } from "../scripts/collect-rock-imperium-offers.ts";
import {
  decideHellfestOffers,
  listTicketOfferReviewEditions,
  readApprovedTicketOffers,
  readPendingHellfestOffers,
} from "../lib/ingestion/ticket-offer-proposal-store.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

test("Rock Imperium: linked price needs exact human review and never rewrites festival ticket status", async () => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const slug = "rock-imperium";
  const officialUrl = "https://www.rockimperiumfestival.es/";
  const category = "https://www.madnesslive.es/es/85-rock-imperium-festival-2027";
  const product =
    "https://www.madnesslive.es/es/rock-imperium-festival-2027/" +
    "2041-comprar-entrada-abono-rock-imperium-festival-2027-cartagena.html";
  const fixture = (name: string) =>
    readFile(new URL(`./fixtures/rock-imperium/${name}.html`, import.meta.url), "utf8");
  const oldAdminEmails = process.env.ADMIN_EMAILS;
  let festivalId: string | undefined;
  let sourceId: string | undefined;
  let actorId: string | undefined;
  try {
    assert.equal(await db.festival.count({ where: { slug } }), 0);
    const festival = await db.festival.create({
      data: {
        slug,
        name: "Synthetic Rock Imperium",
        country: "Spain",
        countryCode: "ES",
        officialUrl,
        genres: [],
      },
    });
    festivalId = festival.id;
    const edition = await db.festivalEdition.create({
      data: {
        festivalId,
        year: 2027,
        recordState: "CURRENT",
        status: "CONFIRMED",
        completeness: "COMPLETE",
        sourceUpdatedAt: new Date(),
        ticketStatus: "AVAILABLE",
        ticketsUrl: officialUrl,
      },
    });
    const source = await db.festivalSource.create({
      data: {
        festivalId,
        festivalSlug: slug,
        url: officialUrl,
        editionId: edition.id,
        editionYear: 2027,
        strategies: ["html_fallback"],
        parserKey: "html_fallback",
        refreshPolicy: "daily",
        cadenceSeconds: 86400,
      },
    });
    sourceId = source.id;
    const pages = new Map([
      [officialUrl, await fixture("direct-home")],
      [category, await fixture("category")],
      [
        product,
        (await fixture("product")) +
          '<div class="product-prices"><span class="current-price">' +
          '<span class="current-price-value" content="215">215,00&nbsp;€</span></span></div>',
      ],
    ]);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      assert.ok(pages.has(url));
      assert.equal(init?.method ?? "GET", "GET");
      return new Response(pages.get(url));
    };
    const args = ["--year=2027", "--stage-pending", `--edition-id=${edition.id}`];
    const jobs = await db.catalogPlaylistRefresh.count();
    assert.ok((await listTicketOfferReviewEditions(db)).some(({ id }) => id === edition.id));
    await assert.rejects(
      collectRockImperiumOffers(["--year=2026", ...args.slice(1)], { db, fetchImpl }),
    );
    await collectRockImperiumOffers(args, { db, fetchImpl });
    const pending = await readPendingHellfestOffers(db, edition.id);
    assert.ok(pending);
    assert.equal(pending.reviewState, "pending");
    assert.equal(pending.proposal.sourceUrl, product);
    assert.deepEqual(await readApprovedTicketOffers(db, [edition.id]), []);
    const email = "synthetic-rock-offer-review@example.test";
    const actor = await db.user.create({ data: { email, role: "ADMIN" } });
    actorId = actor.id;
    process.env.ADMIN_EMAILS = email;
    const approve = { snapshotId: pending.id, decision: "approve" as const, actorId: actor.id };
    await assert.rejects(
      decideHellfestOffers(db, { ...approve, expectedContentHash: "0".repeat(64) }),
    );
    await decideHellfestOffers(db, { ...approve, expectedContentHash: pending.contentHash });
    const [approved] = await readApprovedTicketOffers(db, [edition.id]);
    assert.deepEqual(approved.proposal.offers[0].price, {
      amountMinor: 21500,
      currency: "EUR",
      fees: "unknown",
    });
    assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: edition.id } }), edition);
    assert.deepEqual(await db.festivalSource.findUnique({ where: { id: source.id } }), source);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    assert.equal(
      await db.adminAuditEntry.count({
        where: { target: pending.id, action: "TICKET_OFFERS_APPROVED" },
      }),
      1,
    );
  } finally {
    if (oldAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = oldAdminEmails;
    try {
      if (actorId) {
        const id = actorId;
        // Audit rows retain their actor; revoke access and release the fixture email instead.
        await db.$transaction(async (tx) => {
          await tx.session.deleteMany({ where: { userId: id } });
          if (await tx.adminAuditEntry.count({ where: { actorId: id } })) {
            await tx.user.update({
              where: { id },
              data: { role: "USER", email: `retired-rock-offer-${randomUUID()}@example.test` },
            });
          } else {
            await tx.user.delete({ where: { id } });
          }
        });
      }
      if (sourceId) await db.festivalSource.delete({ where: { id: sourceId } });
      if (festivalId) await db.festival.delete({ where: { id: festivalId } });
    } finally {
      await db.$disconnect();
    }
  }
});
