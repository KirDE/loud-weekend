import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { databaseOf } from "../lib/database";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import {
  acceptGroupTripInvite,
  addGroupTripComment,
  createGroupTrip,
  GroupTripError,
  inviteToGroupTrip,
  leaveGroupTrip,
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
  const database = databaseOf(db);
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
      createGroupTrip(database, owner, "Fixture trip", [unverified]),
      denied("invalid"),
    );
    const { id } = await createGroupTrip(database, owner, "Fixture trip", [edition]);
    await assert.rejects(readGroupTrip(database, stranger, id), denied("missing"));
    await assert.rejects(inviteToGroupTrip(database, stranger, id, "VOTER"), denied("missing"));

    const voteGrant = await inviteToGroupTrip(database, owner, id, "VOTER");
    const claim = await Promise.allSettled([
      acceptGroupTripInvite(database, voter, voteGrant.secret, "Voter"),
      acceptGroupTripInvite(database, voter, voteGrant.secret, "Voter"),
    ]);
    assert.equal(claim.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(await db.groupTripInvite.count({ where: { tokenHash: voteGrant.secret } }), 0);
    const viewGrant = await inviteToGroupTrip(database, owner, id, "VIEWER");
    await acceptGroupTripInvite(database, viewer, viewGrant.secret, "Viewer");
    await assert.rejects(
      setGroupTripVote(database, viewer, id, edition, "NOT_GOING"),
      denied("missing"),
    );
    await assert.rejects(
      setGroupTripVote(database, voter, id, unverified, "GOING"),
      denied("missing"),
    );

    await Promise.all([
      setGroupTripVote(database, voter, id, edition, "GOING"),
      setGroupTripVote(database, owner, id, edition, "MAYBE"),
    ]);
    const visible = await readGroupTrip(database, viewer, id);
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
      addGroupTripComment(database, viewer, id, edition, "Read-only"),
      denied("missing"),
    );
    await assert.rejects(
      addGroupTripComment(database, voter, id, unverified, "Wrong edition"),
      denied("missing"),
    );
    await addGroupTripComment(database, voter, id, edition, "Meet at the entrance");
    const [comment] = (await readGroupTrip(database, viewer, id)).options[0].comments;
    assert.deepEqual(Object.keys(comment).sort(), [
      "body",
      "canRemove",
      "createdAt",
      "id",
      "member",
      "own",
    ]);
    assert.equal(comment.body, "Meet at the entrance");
    assert.equal(comment.canRemove, false);
    await assert.rejects(
      removeGroupTripComment(database, viewer, id, comment.id),
      denied("missing"),
    );
    await removeGroupTripComment(database, owner, id, comment.id);
    await addGroupTripComment(database, voter, id, edition, "Remove on revocation");

    await assert.rejects(
      revokeGroupTripInvite(database, voter, id, voteGrant.id),
      denied("missing"),
    );
    // The owner's page can still show this invitation as pending.
    await assert.rejects(
      revokeGroupTripInvite(database, owner, id, voteGrant.id),
      denied("unconfirmed"),
    );
    const kept = (await readGroupTrip(database, voter, id)).options[0];
    assert.deepEqual([kept.ownVote, kept.comments.length], ["GOING", 1]);
    await revokeGroupTripInvite(database, owner, id, voteGrant.id, true);
    await assert.rejects(readGroupTrip(database, voter, id), denied("missing"));
    await assert.rejects(
      setGroupTripVote(database, voter, id, edition, "GOING"),
      denied("missing"),
    );
    const afterRevoke = (await readGroupTrip(database, viewer, id)).options[0];
    assert.deepEqual(afterRevoke.tally, { MAYBE: 1 });
    assert.deepEqual(afterRevoke.comments, []);

    const expired = await inviteToGroupTrip(database, owner, id, "VIEWER");
    await db.groupTripInvite.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(0) },
    });
    await assert.rejects(
      acceptGroupTripInvite(database, stranger, expired.secret, "Viewer"),
      denied("missing"),
    );
    await revokeGroupTripInvite(database, owner, id, expired.id);
    assert.equal(await db.groupTripAudit.count({ where: { tripId: id, action: "REVOKED" } }), 2);
  } finally {
    await db.user.deleteMany({ where: { email: { in: emails } } });
    await db.festival.deleteMany({ where: { slug } });
    await db.$disconnect();
  }
});

test("a trip-only name tells members apart and is deleted when the member goes", async (t) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const database = databaseOf(db);
  const key = randomUUID();
  t.after(async () => {
    await db.user.deleteMany({ where: { email: { endsWith: `${key}@example.test` } } });
    await db.festival.deleteMany({ where: { slug: key } });
    await db.$disconnect();
  });
  const emails = ["owner", "earlier", "leaver", "deleter", "stranger"].map(
    (person) => `${person}-${key}@example.test`,
  );
  const users: string[] = [];
  for (const email of emails) users.push((await db.user.create({ data: { email } })).id);
  const [owner, earlier, leaver, deleter, stranger] = users;
  const festival = await db.festival.create({
    data: {
      slug: key,
      name: "Fixture",
      countryCode: "DE",
      country: "Germany",
      officialUrl: "https://example.test/",
      catalogOrder: 1,
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          completeness: "TBA",
          recordState: "CURRENT",
          ticketStatus: "UNKNOWN",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    select: { editions: { select: { id: true } } },
  });
  const edition = festival.editions[0].id;
  const { id } = await createGroupTrip(database, owner, "Named friends", [edition]);
  const invite = () => inviteToGroupTrip(database, owner, id, "VOTER");
  const code = (expected: GroupTripError["code"]) => (error: unknown) =>
    error instanceof GroupTripError && error.code === expected;
  const members = async () => {
    const { invites = [] } = await readGroupTrip(database, owner, id);
    return Object.fromEntries(invites.map((entry) => [entry.id, entry.member]));
  };
  const names = async () =>
    (
      await db.groupTripInvite.findMany({
        where: { tripId: id, memberName: { not: null } },
        orderBy: { memberName: "asc" },
      })
    ).map(({ memberName }) => memberName);

  // The second invitation stands for a member who joined before names existed.
  const grants = [await invite(), await invite(), await invite()];
  await acceptGroupTripInvite(database, leaver, grants[0].secret, "  Zoe\u0301 ");
  await acceptGroupTripInvite(database, earlier, grants[1].secret, "Earlier");
  await db.groupTripInvite.update({ where: { id: grants[1].id }, data: { memberName: null } });
  await acceptGroupTripInvite(database, deleter, grants[2].secret, "Kim");

  const open = await invite();
  for (const name of [" ", "\u200b", "x".repeat(41)])
    await assert.rejects(async () => {
      await acceptGroupTripInvite(database, stranger, open.secret, name);
    }, code("invalid"));
  await assert.rejects(acceptGroupTripInvite(database, stranger, open.secret, "zoé"), code("name"));
  // A used code must not reveal which names are taken.
  await assert.rejects(
    acceptGroupTripInvite(database, stranger, grants[0].secret, "zoé"),
    code("missing"),
  );
  assert.deepEqual(await members(), {
    [grants[0].id]: "Zoé",
    [grants[1].id]: 2,
    [grants[2].id]: "Kim",
    [open.id]: null,
  });

  for (const author of [owner, leaver, earlier, deleter])
    await addGroupTripComment(database, author, id, edition, "Hello");
  const seen = await readGroupTrip(database, earlier, id);
  assert.deepEqual(
    seen.options[0].comments.map(({ member, own }) => [member, own]),
    [
      [null, false],
      ["Zoé", false],
      [2, true],
      ["Kim", false],
    ],
  );
  for (const hidden of [...users, "@"]) assert.ok(!JSON.stringify(seen).includes(hidden));

  await leaveGroupTrip(database, leaver, id);
  assert.deepEqual(await names(), ["Kim"]);
  // Numbers must not move, or the owner could remove the wrong person.
  assert.equal((await members())[grants[1].id], 2);
  await db.user.delete({ where: { id: deleter } });
  assert.deepEqual(await names(), []);
  await acceptGroupTripInvite(database, stranger, open.secret, "zoé");
  assert.deepEqual(await names(), ["zoé"]);
  await revokeGroupTripInvite(database, owner, id, open.id, true);
  assert.deepEqual(await names(), []);
});

test("trip options carry the catalogue facts of their edition, earliest dates first", async (t) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const database = databaseOf(db);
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
  await decideEditionLifecycle(databaseOf(db), {
    snapshotId: notice.id,
    expectedContentHash: notice.contentHash,
    decision: "approve",
    actorId,
  });
  const { id } = await createGroupTrip(database, owner, "Four friends", ids);
  const read = async () => (await readGroupTrip(database, owner, id)).options;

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
