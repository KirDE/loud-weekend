import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import {
  acceptGroupTripInvite,
  addGroupTripComment,
  createGroupTrip,
  GroupTripError,
  inviteToGroupTrip,
  readGroupTrip,
  removeGroupTripComment,
  revokeGroupTripInvite,
  setGroupTripVote,
} from "../lib/group-trips";
import { decideEditionLifecycle } from "../lib/ingestion/edition-lifecycle-proposal-store";
import { requireLocalDisposableDatabase } from "./support/disposable-db";
import { storeEditionLifecycle } from "./support/stored-proposals";

test("group trip grants scope reads and votes, serialize claims and revoke access atomically", async () => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const key = randomUUID();
  const emails = ["owner", "voter", "viewer", "stranger"].map(
    (person) => `${person}-${key}@example.test`,
  );
  const slug = `group-trip-fixture-${key}`;
  const denied = (code: GroupTripError["code"]) => (error: unknown) =>
    error instanceof GroupTripError && error.code === code;
  try {
    const users = await Promise.all(
      emails.map((email) => db.user.create({ data: { email }, select: { id: true } })),
    );
    const [owner, voter, viewer, stranger] = users.map(({ id }) => id);
    const festival = await db.festival.create({
      data: {
        slug,
        name: "Fixture",
        countryCode: "DE",
        country: "Germany",
        officialUrl: "https://example.test/",
        catalogOrder: 1,
        genres: [],
        editions: {
          create: [
            {
              year: 2027,
              status: "TBA",
              completeness: "TBA",
              recordState: "CURRENT",
              ticketStatus: "UNKNOWN",
              sourceUpdatedAt: new Date(),
            },
            {
              year: 2028,
              status: "TBA",
              completeness: "TBA",
              recordState: "TRACKING",
              ticketStatus: "UNKNOWN",
              sourceUpdatedAt: new Date(),
            },
          ],
        },
      },
      select: { editions: { select: { id: true, year: true } } },
    });
    const edition = festival.editions.find(({ year }) => year === 2027)!.id;
    const unverified = festival.editions.find(({ year }) => year === 2028)!.id;
    await assert.rejects(
      createGroupTrip(db, owner, "Fixture trip", [unverified]),
      denied("invalid"),
    );
    const { id } = await createGroupTrip(db, owner, "Fixture trip", [edition]);
    await assert.rejects(readGroupTrip(db, stranger, id), denied("missing"));
    await assert.rejects(inviteToGroupTrip(db, stranger, id, "VOTER"), denied("missing"));

    const voteGrant = await inviteToGroupTrip(db, owner, id, "VOTER");
    const claim = await Promise.allSettled([
      acceptGroupTripInvite(db, voter, voteGrant.secret),
      acceptGroupTripInvite(db, voter, voteGrant.secret),
    ]);
    assert.equal(claim.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(await db.groupTripInvite.count({ where: { tokenHash: voteGrant.secret } }), 0);
    const viewGrant = await inviteToGroupTrip(db, owner, id, "VIEWER");
    await acceptGroupTripInvite(db, viewer, viewGrant.secret);
    await assert.rejects(setGroupTripVote(db, viewer, id, edition, "NOT_GOING"), denied("missing"));
    await assert.rejects(setGroupTripVote(db, voter, id, unverified, "GOING"), denied("missing"));

    await Promise.all([
      setGroupTripVote(db, voter, id, edition, "GOING"),
      setGroupTripVote(db, owner, id, edition, "MAYBE"),
    ]);
    const visible = await readGroupTrip(db, viewer, id);
    assert.deepEqual(visible, {
      id,
      title: "Fixture trip",
      role: "VIEWER",
      options: [
        {
          editionId: edition,
          slug,
          name: "Fixture",
          year: 2027,
          officialUrl: "https://example.test/",
          city: undefined,
          countryCode: "DE",
          startDate: undefined,
          endDate: undefined,
          ticketStatus: "unknown",
          ticketsUrl: undefined,
          editionLifecycle: undefined,
          ownVote: null,
          comments: [],
          tally: { GOING: 1, MAYBE: 1 },
        },
      ],
    });
    await assert.rejects(
      addGroupTripComment(db, viewer, id, edition, "Read-only"),
      denied("missing"),
    );
    await assert.rejects(
      addGroupTripComment(db, voter, id, unverified, "Wrong edition"),
      denied("missing"),
    );
    await addGroupTripComment(db, voter, id, edition, "Meet at the entrance");
    const [comment] = (await readGroupTrip(db, viewer, id)).options[0].comments;
    assert.deepEqual(Object.keys(comment).sort(), ["body", "canRemove", "createdAt", "id", "own"]);
    assert.equal(comment.body, "Meet at the entrance");
    assert.equal(comment.canRemove, false);
    await assert.rejects(removeGroupTripComment(db, viewer, id, comment.id), denied("missing"));
    await removeGroupTripComment(db, owner, id, comment.id);
    await addGroupTripComment(db, voter, id, edition, "Remove on revocation");

    await assert.rejects(revokeGroupTripInvite(db, voter, id, voteGrant.id), denied("missing"));
    await revokeGroupTripInvite(db, owner, id, voteGrant.id);
    await assert.rejects(readGroupTrip(db, voter, id), denied("missing"));
    await assert.rejects(setGroupTripVote(db, voter, id, edition, "GOING"), denied("missing"));
    const afterRevoke = (await readGroupTrip(db, viewer, id)).options[0];
    assert.deepEqual(afterRevoke.tally, { MAYBE: 1 });
    assert.deepEqual(afterRevoke.comments, []);

    const expired = await inviteToGroupTrip(db, owner, id, "VIEWER");
    await db.groupTripInvite.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(0) },
    });
    await assert.rejects(acceptGroupTripInvite(db, stranger, expired.secret), denied("missing"));
    await revokeGroupTripInvite(db, owner, id, expired.id);
    assert.equal(await db.groupTripAudit.count({ where: { tripId: id, action: "REVOKED" } }), 2);
  } finally {
    await db.user.deleteMany({ where: { email: { in: emails } } });
    await db.festival.deleteMany({ where: { slug } });
    await db.$disconnect();
  }
});

test("trip options carry the catalogue facts of their edition, earliest dates first", async (t) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const key = randomUUID();
  const email = `owner-${key}@example.test`;
  const reviewer = `reviewer-${key}@example.test`;
  const adminEmails = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = reviewer;
  t.after(async () => {
    if (adminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = adminEmails;
    // The append-only audit keeps the synthetic reviewer.
    await db.editionLifecycleReviewDecision.deleteMany({ where: { actor: { email: reviewer } } });
    await db.user.deleteMany({ where: { email } });
    await db.festival.deleteMany({ where: { slug: { endsWith: key } } });
    await db.$disconnect();
  });
  const { id: owner } = await db.user.create({ data: { email } });
  const { id: actorId } = await db.user.create({ data: { email: reviewer, role: "ADMIN" } });
  const ticketsUrl = "https://tickets.example.test/";
  // Named against the expected order, so that sorting by name cannot pass.
  const editions = [
    { name: "D early", dates: ["2027-06-09", "2027-06-12"], tickets: "AVAILABLE" },
    { name: "C overlap", dates: ["2027-06-17", "2027-06-20"], tickets: "SOLD_OUT" },
    { name: "B paused", dates: ["2027-06-18", "2027-06-20"], tickets: "AVAILABLE" },
    { name: "A undated", dates: [], tickets: "UNKNOWN" },
  ] as const;
  const ids: string[] = [];
  for (const [catalogOrder, { name, dates, tickets }] of editions.entries()) {
    const { editions: created } = await db.festival.create({
      data: {
        slug: `${name[0].toLowerCase()}-${key}`,
        name,
        city: "Sample City",
        countryCode: "BE",
        country: "Belgium",
        officialUrl: "https://example.test/",
        catalogOrder,
        genres: [],
        editions: {
          create: {
            year: 2027,
            startDate: dates[0] && new Date(dates[0]),
            endDate: dates[1] && new Date(dates[1]),
            status: "CONFIRMED",
            completeness: "PARTIAL",
            recordState: "CURRENT",
            ticketStatus: tickets,
            ticketsUrl,
            sourceUpdatedAt: new Date(),
          },
        },
      },
      select: { editions: { select: { id: true } } },
    });
    ids.push(created[0].id);
  }
  const notice = await storeEditionLifecycle(db, { editionId: ids[2] });
  await decideEditionLifecycle(db, {
    snapshotId: notice.id,
    expectedContentHash: notice.contentHash,
    decision: "approve",
    actorId,
  });
  const { id } = await createGroupTrip(db, owner, "Four friends", ids);
  const read = async () => (await readGroupTrip(db, owner, id)).options;

  const options = await read();
  assert.deepEqual(
    options.map((option) => [option.name, option.startDate, option.endDate, option.ticketStatus]),
    [
      ["D early", "2027-06-09", "2027-06-12", "available"],
      ["C overlap", "2027-06-17", "2027-06-20", "sold_out"],
      ["B paused", "2027-06-18", "2027-06-20", "available"],
      ["A undated", undefined, undefined, "unknown"],
    ],
  );
  for (const option of options) {
    assert.equal(option.city, "Sample City");
    assert.equal(option.countryCode, "BE");
    assert.equal(option.ticketsUrl, ticketsUrl);
    assert.equal(option.editionLifecycle?.lifecycle === "hiatus", option.name === "B paused");
  }

  await db.festivalEdition.update({ where: { id: ids[0] }, data: { recordState: "ARCHIVED" } });
  const [archived] = await read();
  assert.equal(archived.startDate, "2027-06-09");
  assert.deepEqual([archived.ticketStatus, archived.ticketsUrl], ["unknown", undefined]);
});
