import { createHash, randomBytes } from "node:crypto";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { Database, DatabaseReader, Fields } from "./database";
import { readGroupTripFestivals } from "./group-trip-festivals";

const maxOwnedTrips = 15;
const maxOptions = 12;
const maxInvites = 30;
const maxCommentsPerEdition = 50;
const inviteLifetime = 7 * 24 * 60 * 60 * 1000;
type InviteRole = "VIEWER" | "VOTER";
type Vote = "GOING" | "MAYBE" | "NOT_GOING";
type Tx = DatabaseReader["orm"];

export class GroupTripError extends Error {
  constructor(readonly code: "missing" | "invalid" | "limit" | "name" | "unconfirmed") {
    super(`Group trip: ${code}`);
  }
}

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");

async function lockTrip(orm: Tx, tripId: string) {
  const trip = await orm.public.GroupTrip.where({ id: tripId })
    .select("id", "ownerId", "title")
    .forUpdate()
    .first();
  if (!trip) throw new GroupTripError("missing");
  return trip;
}

async function tripRole(orm: Tx, trip: { id: string; ownerId: string }, userId: string) {
  if (trip.ownerId === userId) return "OWNER";
  const grant = await orm.public.GroupTripInvite.where({
    tripId: trip.id,
    claimedById: userId,
    revokedAt: null,
  })
    .select("role")
    .first();
  return grant?.role;
}

/** An accepted invitation, or an open one that still works. */
const isActive = (now: Date) => (invite: Fields<"GroupTripInvite">) =>
  and(
    invite.revokedAt.isNull(),
    or(invite.claimedById.isNotNull(), and(invite.claimedAt.isNull(), invite.expiresAt.gt(now))),
  );

async function requireOption(orm: Tx, tripId: string, editionId: string) {
  const option = await orm.public.GroupTripOption.where({ tripId, editionId })
    .select("editionId")
    .first();
  if (!option) throw new GroupTripError("missing");
}

/** Votes and comments of somebody who is no longer a member. */
async function removeContributions(orm: Tx, tripId: string, userId: string) {
  await orm.public.GroupTripVote.where({ tripId, voterId: userId }).deleteAndCount();
  await orm.public.GroupTripComment.where({ tripId, authorId: userId }).deleteAndCount();
}

export function createGroupTrip(
  db: Database,
  ownerId: string,
  title: string,
  editionIds: string[],
) {
  const name = title.trim();
  const ids = [...new Set(editionIds)].sort();
  if (!name || name.length > 80 || !ids.length || ids.length > maxOptions)
    throw new GroupTripError("invalid");
  return db.transaction(async ({ orm }) => {
    const { FestivalEdition, GroupTrip, GroupTripAudit, GroupTripOption, User } = orm.public;
    await User.where({ id: ownerId }).select("id").forUpdate().first();
    const { owned } = await GroupTrip.where({ ownerId }).aggregate((trips) => ({
      owned: trips.count(),
    }));
    if (owned >= maxOwnedTrips) throw new GroupTripError("limit");
    const editions = await FestivalEdition.where({ recordState: "CURRENT" })
      .where((edition) => edition.id.in(ids))
      .orderBy((edition) => edition.id.asc())
      .select("id")
      .forShare()
      .all();
    if (editions.length !== ids.length) throw new GroupTripError("invalid");
    const { id: tripId } = await GroupTrip.create({ ownerId, title: name });
    await GroupTripOption.createAndCount(editions.map(({ id }) => ({ tripId, editionId: id })));
    await GroupTripAudit.create({ tripId, action: "CREATED" });
    return { id: tripId };
  });
}

export function inviteToGroupTrip(db: Database, ownerId: string, tripId: string, role: InviteRole) {
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    if (trip.ownerId !== ownerId) throw new GroupTripError("missing");
    const now = new Date();
    const { GroupTripAudit, GroupTripInvite } = orm.public;
    const { active } = await GroupTripInvite.where({ tripId })
      .where(isActive(now))
      .aggregate((invites) => ({ active: invites.count() }));
    if (active >= maxInvites) throw new GroupTripError("limit");
    const secret = randomBytes(32).toString("base64url");
    const { id, expiresAt } = await GroupTripInvite.create({
      tripId,
      role,
      tokenHash: digest(secret),
      expiresAt: new Date(+now + inviteLifetime),
    });
    await GroupTripAudit.create({ tripId, action: "INVITED" });
    return { id, expiresAt, secret };
  });
}

export function acceptGroupTripInvite(
  db: Database,
  userId: string,
  secret: string,
  chosenName: string,
) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new GroupTripError("missing");
  const memberName = chosenName.trim().normalize("NFC");
  // An invisible name would leave the owner with an empty row and an empty question.
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(memberName) || memberName.length > 40)
    throw new GroupTripError("invalid");
  return db.transaction(async ({ orm }) => {
    const { GroupTripAudit, GroupTripInvite } = orm.public;
    const invite = await GroupTripInvite.where({ tokenHash: digest(secret) })
      .select("id", "tripId")
      .first();
    if (!invite) throw new GroupTripError("missing");
    const trip = await lockTrip(orm, invite.tripId);
    if (await tripRole(orm, trip, userId)) throw new GroupTripError("invalid");
    const now = new Date();
    const accepted = await GroupTripInvite.where({
      id: invite.id,
      revokedAt: null,
      claimedAt: null,
    })
      .where((open) => open.expiresAt.gt(now))
      .updateAndCount({ claimedById: userId, claimedAt: now, memberName });
    if (accepted !== 1) throw new GroupTripError("missing");
    // Checked after the claim, so that a used or revoked code does not reveal the names.
    const others = await GroupTripInvite.where({ tripId: trip.id })
      .where((other) => and(other.id.neq(invite.id), other.memberName.isNotNull()))
      .select("memberName")
      .all();
    if (others.some((other) => other.memberName?.toLowerCase() === memberName.toLowerCase()))
      throw new GroupTripError("name");
    await GroupTripAudit.create({ tripId: trip.id, action: "JOINED" });
    return { id: trip.id };
  });
}

export function revokeGroupTripInvite(
  db: Database,
  ownerId: string,
  tripId: string,
  inviteId: string,
  confirmed = false,
) {
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    if (trip.ownerId !== ownerId) throw new GroupTripError("missing");
    const { GroupTripAudit, GroupTripInvite } = orm.public;
    const invite = await GroupTripInvite.where({ id: inviteId, tripId })
      .select("claimedById", "revokedAt")
      .first();
    if (!invite) throw new GroupTripError("missing");
    if (invite.revokedAt) return;
    // The owner's page can be older than the acceptance. Nobody is removed without the question.
    if (invite.claimedById && !confirmed) throw new GroupTripError("unconfirmed");
    await GroupTripInvite.where({ id: inviteId }).updateAndCount({
      revokedAt: new Date(),
      claimedById: null,
      memberName: null,
    });
    if (invite.claimedById) await removeContributions(orm, tripId, invite.claimedById);
    await GroupTripAudit.create({ tripId, action: "REVOKED" });
  });
}

export function setGroupTripVote(
  db: Database,
  userId: string,
  tripId: string,
  editionId: string,
  choice: Vote | null,
) {
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    const role = await tripRole(orm, trip, userId);
    if (role !== "OWNER" && role !== "VOTER") throw new GroupTripError("missing");
    await requireOption(orm, tripId, editionId);
    const ballot = { tripId, editionId, voterId: userId };
    if (choice === null) {
      await orm.public.GroupTripVote.where(ballot).deleteAndCount();
      return;
    }
    await orm.public.GroupTripVote.upsert({
      create: { ...ballot, choice },
      update: { choice },
      conflictOn: ["tripId", "editionId", "voterId"],
    });
  });
}

export async function readGroupTrip(db: Database, userId: string, tripId: string) {
  const { options, ...view } = await db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    const role = await tripRole(orm, trip, userId);
    if (!role) throw new GroupTripError("missing");
    // A member without a name is shown with the position in the order of joining. Revoked invitations
    // count, so that numbers do not move. Read before the comments, so that every author is known.
    const { GroupTripAudit, GroupTripInvite, GroupTripOption, GroupTripVote } = orm.public;
    const joined = await GroupTripInvite.where({ tripId })
      .where((invite) => invite.claimedAt.isNotNull())
      .orderBy([(invite) => invite.claimedAt.asc(), (invite) => invite.id.asc()])
      .select("claimedById", "memberName")
      .all();
    const members = new Map(
      joined.map(({ claimedById, memberName }, i) => [claimedById, memberName ?? i + 1]),
    );
    const stored = await GroupTripOption.where({ tripId })
      .select("editionId")
      .include("edition", (edition) =>
        edition
          .select("year", "startDate")
          .include("festival", (festival) => festival.select("slug", "name")),
      )
      .include("votes", (votes) => votes.where({ voterId: userId }).select("choice"))
      .include("comments", (comments) =>
        comments
          .orderBy([(comment) => comment.createdAt.asc(), (comment) => comment.id.asc()])
          .select("id", "authorId", "body", "createdAt"),
      )
      .all();
    const options = stored
      .map(({ edition, ...option }) => {
        const { festival, ...dates } = edition!;
        return { ...option, ...dates, ...festival! };
      })
      .sort(
        (a, b) =>
          a.year - b.year ||
          // An edition without a date comes after the dated ones of its year.
          (a.startDate ?? "9999").localeCompare(b.startDate ?? "9999") ||
          a.name.localeCompare(b.name) ||
          a.editionId.localeCompare(b.editionId),
      );
    const counts = await GroupTripVote.where({ tripId })
      .groupBy("editionId", "choice")
      .aggregate((votes) => ({ count: votes.count() }));
    const ownerDetails =
      role === "OWNER"
        ? {
            invites: (
              await GroupTripInvite.where({ tripId })
                .where(isActive(new Date()))
                .orderBy([(invite) => invite.expiresAt.desc(), (invite) => invite.id.asc()])
                .select("id", "role", "expiresAt", "claimedAt", "claimedById")
                .all()
            ).map(({ claimedById, ...invite }) => ({
              ...invite,
              member: claimedById && members.get(claimedById),
            })),
            audit: await GroupTripAudit.where({ tripId })
              .orderBy([(entry) => entry.createdAt.desc(), (entry) => entry.id.desc()])
              .limit(20)
              .select("action", "createdAt")
              .all(),
          }
        : undefined;
    return {
      id: trip.id,
      title: trip.title,
      role,
      ...ownerDetails,
      options: options.map(({ editionId, slug, year, votes, comments }) => ({
        editionId,
        slug,
        year,
        ownVote: votes[0]?.choice ?? null,
        comments: comments.map(({ id, authorId, body, createdAt }) => ({
          id,
          body,
          createdAt,
          own: authorId === userId,
          member: members.get(authorId) ?? null,
          canRemove: role === "OWNER" || authorId === userId,
        })),
        tally: Object.fromEntries(
          counts
            .filter((count) => count.editionId === editionId)
            .map(({ choice, count }) => [choice, count]),
        ),
      })),
    };
  });
  const festivals = await readGroupTripFestivals(
    db,
    options.map(({ editionId }) => editionId),
  );
  return {
    ...view,
    options: options.flatMap((option) => {
      const festival = festivals.get(option.editionId);
      // An edition deleted in between has taken its option with it.
      return festival ? [{ ...option, ...festival }] : [];
    }),
  };
}

export async function listGroupTrips(db: Database, userId: string) {
  const { FestivalEdition, GroupTrip } = db.orm.public;
  const [trips, editions] = await Promise.all([
    GroupTrip.where((trip) =>
      or(trip.ownerId.eq(userId), trip.invites.some({ claimedById: userId, revokedAt: null })),
    )
      .orderBy([(trip) => trip.createdAt.desc(), (trip) => trip.id.asc()])
      .select("id", "title")
      .all(),
    FestivalEdition.where({ recordState: "CURRENT" })
      .orderBy([
        (edition) => edition.year.asc(),
        (edition) => edition.festival.name.asc(),
        (edition) => edition.id.asc(),
      ])
      .select("id", "year")
      .include("festival", (festival) => festival.select("name"))
      .all(),
  ]);
  return {
    trips,
    editions: editions.map(({ id, year, festival }) => ({ id, year, name: festival!.name })),
  };
}

export function leaveGroupTrip(db: Database, userId: string, tripId: string) {
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    if (trip.ownerId === userId) throw new GroupTripError("invalid");
    const { GroupTripAudit, GroupTripInvite } = orm.public;
    const revoked = await GroupTripInvite.where({
      tripId,
      claimedById: userId,
      revokedAt: null,
    }).updateAndCount({ revokedAt: new Date(), claimedById: null, memberName: null });
    if (!revoked) throw new GroupTripError("missing");
    await removeContributions(orm, tripId, userId);
    await GroupTripAudit.create({ tripId, action: "REVOKED" });
  });
}

export function deleteGroupTrip(db: Database, ownerId: string, tripId: string) {
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    if (trip.ownerId !== ownerId) throw new GroupTripError("missing");
    await orm.public.GroupTrip.where({ id: tripId }).deleteAndCount();
  });
}

export function addGroupTripComment(
  db: Database,
  userId: string,
  tripId: string,
  editionId: string,
  value: string,
) {
  const body = value.trim();
  if (!body || body.length > 500) throw new GroupTripError("invalid");
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    const role = await tripRole(orm, trip, userId);
    if (role !== "OWNER" && role !== "VOTER") throw new GroupTripError("missing");
    await requireOption(orm, tripId, editionId);
    const { GroupTripComment } = orm.public;
    const { written } = await GroupTripComment.where({ tripId, editionId }).aggregate(
      (comments) => ({ written: comments.count() }),
    );
    if (written >= maxCommentsPerEdition) throw new GroupTripError("limit");
    await GroupTripComment.create({ tripId, editionId, authorId: userId, body });
  });
}

export function removeGroupTripComment(
  db: Database,
  userId: string,
  tripId: string,
  commentId: string,
) {
  return db.transaction(async ({ orm }) => {
    const trip = await lockTrip(orm, tripId);
    const role = await tripRole(orm, trip, userId);
    if (role !== "OWNER" && role !== "VOTER") throw new GroupTripError("missing");
    const removed = await orm.public.GroupTripComment.where({
      id: commentId,
      tripId,
      ...(role !== "OWNER" && { authorId: userId }),
    }).deleteAndCount();
    if (!removed) throw new GroupTripError("missing");
  });
}
