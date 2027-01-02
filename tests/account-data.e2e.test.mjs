import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { db } from "./support/db.ts";
import { accountExportExclusions } from "./support/account-export-exclusions.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { signedInClient, SiteClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.ACCOUNT_SELF_DELETION_ENABLED = "true";
const foreign = { origin: "https://foreign.example" };
const address = (name) => `${name}-${randomUUID()}@example.test`;
const account = (name) => signedInClient({ email: address(name) });
const save = (client, kind, revision, payload, headers) =>
  client.json(`/api/sync/${kind}`, "PUT", { payload, revision }, headers);
const read = async (client, kind) =>
  (await (await client.json(`/api/sync/${kind}`)).json()).document;

test.after(() => db.$disconnect());

test("a saved document counts its revisions and refuses an outdated change", async () => {
  const { client } = await account("sync");
  const { client: second } = await account("sync-second");
  const favorites = (...festivals) => ({ festivals });
  assert.equal((await client.json("/api/sync/nope")).status, 404);
  assert.equal((await save(client, "favorites", 0, null)).status, 400);
  assert.equal((await save(client, "favorites", 0, favorites("wacken"))).status, 201);
  assert.equal((await save(client, "favorites", 1, favorites("forged"), foreign)).status, 403);
  assert.equal((await read(client, "favorites")).revision, 1);
  const updated = await save(client, "favorites", 1, favorites("wacken", "graspop"));
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).document.revision, 2);
  assert.equal((await save(client, "favorites", 1, favorites())).status, 409);
  assert.deepEqual((await read(client, "favorites")).payload, favorites("wacken", "graspop"));
  assert.equal(await read(second, "favorites"), null);
});

const budget = {
  currency: "EUR",
  people: 1,
  days: 4,
  nights: 1,
  ticket: 25000,
  travel: 10000,
  lodging: 12000,
  food: 3500,
};

test("a trip budget is private and never negative", async () => {
  const { client } = await account("budget");
  const budgets = { "synthetic-fest:2027": budget };
  assert.equal((await save(client, "budgets", 0, budgets)).status, 201);
  assert.deepEqual((await read(client, "budgets")).payload, budgets);
  assert.equal((await save(client, "budgets", 0, budgets)).status, 409);
  const negative = { "synthetic-fest:2027": { ...budget, ticket: -1 } };
  assert.equal((await save(client, "budgets", 1, negative)).status, 400);
});

test("a document above the size limit is refused and the saved copy stays", async () => {
  const { client } = await account("size");
  const payload = { attendance: { "synthetic-fest": "going" } };
  assert.equal((await save(client, "plans", 0, payload)).status, 201);
  const attendance = Object.fromEntries(
    Array.from({ length: 40_000 }, (_, index) => [`festival-${index}`, "going"]),
  );
  assert.equal((await save(client, "plans", 1, { attendance })).status, 413);
  const document = await read(client, "plans");
  assert.equal(document.revision, 1);
  assert.deepEqual(document.payload, payload);
});

/** An account with a saved plan, and the requests that manage the public link of the plan. */
async function planOwner(attendance = {}) {
  const { client, user } = await account("plan");
  const plan = await db.syncDocument.create({
    data: {
      userId: user.id,
      kind: "FESTIVAL_PLANS",
      payload: { attendance, internal: "never public" },
    },
  });
  const manage = (method = "GET", body, { by = client, userId = user.id } = {}) =>
    by.json("/api/share", method, body, { "X-Sync-Account": userId });
  const share = async () => {
    const answer = await manage("POST", consent(plan.id));
    assert.equal(answer.status, 201);
    return (await answer.json()).share;
  };
  return { client, user, plan, manage, share };
}
const consent = (documentId) => ({ documentId, consent: "festival-attendance-v2" });
const publicPlan = (slug) => new SiteClient().json(`/api/share/${slug}`);

test("a shared plan shows the attendance at known festivals and nothing else", async () => {
  const festival = await db.festival.create({
    data: {
      slug: `shared-${randomUUID()}`,
      name: "Synthetic share festival",
      country: "Germany",
      countryCode: "DE",
      officialUrl: "https://example.invalid/",
    },
  });
  const { manage, share } = await planOwner({
    [festival.slug]: "going",
    "unknown-slug": "maybe",
    malformed: ["going"],
  });
  const link = await share();
  assert.ok(Date.parse(link.expiresAt) > Date.now());
  assert.deepEqual(await (await manage()).json(), { share: link });
  const answer = await publicPlan(link.slug);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "private, no-store");
  assert.match(answer.headers.get("x-robots-tag"), /noindex/);
  const body = await answer.json();
  assert.deepEqual(Object.keys(body).sort(), ["kind", "payload", "updatedAt"]);
  const attendance = { [festival.slug]: "going" };
  assert.deepEqual(body.payload, { attendance, seasonAttendance: {} });
});

test("only the owner shares a plan, and only with the current consent", async () => {
  const { client, user, plan, manage } = await planOwner();
  const second = await account("plan-stranger");
  const stranger = { by: second.client, userId: second.user.id };
  const request = consent(plan.id);
  assert.equal((await manage("POST", request, stranger)).status, 404);
  assert.deepEqual(await (await manage("GET", undefined, stranger)).json(), { share: null });
  // A tab that still shows the plan of the account that was signed in before.
  const outdatedTab = { by: second.client };
  assert.equal((await manage("POST", request, outdatedTab)).status, 409);
  assert.equal((await manage("DELETE", undefined, outdatedTab)).status, 409);
  assert.equal((await manage("POST", { documentId: plan.id })).status, 400);
  // A planner tab from an earlier release promised that other seasons stay private.
  const earlier = { documentId: plan.id, consent: "festival-attendance-v1" };
  assert.equal((await manage("POST", earlier)).status, 400);
  for (const [kind, payload] of [
    ["favorites", { festivals: ["wacken"] }],
    ["budgets", { "synthetic-fest:2027": budget }],
  ]) {
    await save(client, kind, 0, payload);
    const { id } = await read(client, kind);
    assert.equal((await manage("POST", consent(id))).status, 404, kind);
  }
  assert.equal(await db.shareLink.count({ where: { userId: user.id } }), 0);
});

test("a link ends when it is replaced, removed or expired", async () => {
  const { plan, manage, share } = await planOwner();
  const status = async ({ slug }) => (await publicPlan(slug)).status;
  const first = await share();
  const second = await share();
  assert.notEqual(second.slug, first.slug);
  assert.deepEqual([await status(first), await status(second)], [404, 200]);
  assert.equal((await manage("DELETE")).status, 200);
  assert.equal(await status(second), 404);
  assert.equal(await db.syncDocument.count({ where: { id: plan.id } }), 1);
  const third = await share();
  const expiresAt = new Date(0);
  await db.shareLink.update({ where: { slug: third.slug }, data: { expiresAt } });
  assert.equal(await status(third), 404);
});

for (const [name, kind, payload] of [
  ["a budget", "TRIP_BUDGETS", { "synthetic-fest:2027": budget }],
  ["a plan without consent", "FESTIVAL_PLANS", { attendance: {} }],
])
  test(`an old link to ${name} shows nothing`, async () => {
    const { user } = await account("old-link");
    const slug = randomUUID();
    await db.syncDocument.create({
      data: { userId: user.id, kind, payload, shareLink: { create: { userId: user.id, slug } } },
    });
    assert.equal((await publicPlan(slug)).status, 404);
  });

const createdAt = "2026-11-28T10:00:00.000Z";

/** Something in every table that belongs to an account. The marked values are secrets. */
async function fillAccount(userId, secret = (name) => `${name}-${userId}`) {
  const event = await db.notificationEvent.create({
    data: {
      dedupeKey: userId,
      festivalId: "synthetic-fest",
      type: "ARTIST_ADDED",
      title: "Added",
      message: "Synthetic announcement",
      occurredAt: new Date(),
    },
  });
  await db.user.update({
    where: { id: userId },
    data: {
      documents: { create: { kind: "FAVORITES", payload: { favoriteArtists: ["Band"] } } },
      spotify: {
        create: { spotifyUserId: userId, encryptedRefreshToken: secret("PROVIDER_TOKEN") },
      },
      googleIdentity: { create: { subject: userId, createdAt } },
      calendarSubscription: {
        create: { keyDigest: secret("CALENDAR_DIGEST"), seasons: [2027], createdAt },
      },
      notificationPreferences: { create: { eventType: "ARTIST_ADDED", channel: "WEB_PUSH" } },
      notificationSubscriptions: {
        create: {
          channel: "WEB_PUSH",
          endpoint: secret("PUSH_ENDPOINT"),
          metadata: { key: secret("PUSH_SECRET") },
        },
      },
      notificationDeliveries: {
        create: {
          eventId: event.id,
          channel: "WEB_PUSH",
          frequency: "IMMEDIATE",
          status: "FAILED",
          lastError: secret("PROVIDER_ERROR"),
          claimToken: secret("CLAIM_TOKEN"),
        },
      },
      passkeys: {
        create: {
          id: secret("PASSKEY_ID"),
          userHandle: secret("USER_HANDLE"),
          publicKey: Buffer.from(secret("PUBLIC_KEY")),
          transports: ["internal"],
          deviceType: "singleDevice",
        },
      },
      emailVerificationTokens: {
        create: {
          tokenHash: secret("VERIFICATION_HASH"),
          expiresAt: new Date(Date.now() + 60_000),
        },
      },
    },
  });
  const { id: documentId } = await db.syncDocument.findFirstOrThrow({ where: { userId } });
  await db.shareLink.create({ data: { userId, documentId, slug: secret("SHARE_SLUG") } });
}

const exportPath = "/api/auth/export";

test("the account export names every relation or says why it is left out", async () => {
  const { client } = await account("export-relations");
  const { account: exported } = await (await client.json(exportPath, "POST")).json();
  const { fields } = Prisma.dmmf.datamodel.models.find(({ name }) => name === "User");
  const missing = fields
    .filter(({ kind, name }) => kind === "object" && !(name in exported))
    .map(({ name }) => name);
  assert.deepEqual(
    missing.sort(),
    Object.keys(accountExportExclusions).sort(),
    "Export every User relation or give the reason in account-export-exclusions.ts",
  );
  assert.equal(exported.googleIdentity, null);
  assert.equal(exported.calendarSubscription, null);
});

test("the account export is a private download for the session of this site", async () => {
  const { client } = await account("export-private");
  for (const [answer, status] of [
    [await new SiteClient().json(exportPath, "POST"), 401],
    [await client.json(exportPath, "POST", undefined, foreign), 403],
  ]) {
    assert.equal(answer.status, status);
    assert.match(answer.headers.get("cache-control"), /no-store/);
  }
  const { headers } = await client.json(exportPath, "POST");
  const expected = {
    "content-disposition": 'attachment; filename="loud-weekend-account-data.json"',
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  for (const [name, value] of Object.entries(expected)) assert.equal(headers.get(name), value);
});

test("the account export holds the data of this account without its secrets", async () => {
  const email = address("export");
  const { client, user } = await signedInClient({ email, language: "ru" });
  const other = await account("other-export");
  await db.syncDocument.create({
    data: { userId: other.user.id, kind: "FAVORITES", payload: { marker: "OTHER_ACCOUNT_ONLY" } },
  });
  await fillAccount(user.id, (name) => `EXCLUDED_${name}_${randomUUID()}`);
  const answer = await client.json(`${exportPath}?userId=${other.user.id}`, "POST");
  const raw = await answer.text();
  const { version, account: exported } = JSON.parse(raw);
  assert.equal(version, 1);
  assert.deepEqual([exported.id, exported.email, exported.language], [user.id, email, "ru"]);
  assert.deepEqual(
    exported.documents.map(({ kind, payload }) => [kind, payload]),
    [["FAVORITES", { favoriteArtists: ["Band"] }]],
  );
  assert.equal(exported.spotify.spotifyUserId, user.id);
  assert.deepEqual(exported.googleIdentity, { subject: user.id, createdAt });
  assert.deepEqual(exported.calendarSubscription, { seasons: [2027], createdAt });
  assert.equal(exported.passkeys[0].deviceType, "singleDevice");
  assert.equal(exported.shareLinks[0].document.kind, "FAVORITES");
  assert.equal(exported.notificationPreferences[0].eventType, "ARTIST_ADDED");
  assert.equal(exported.notificationSubscriptions[0].channel, "WEB_PUSH");
  assert.equal(exported.notificationDeliveries[0].status, "FAILED");
  assert.doesNotMatch(
    raw,
    /EXCLUDED_|OTHER_ACCOUNT_ONLY|other-export|passwordHash|tokenHash|keyDigest|publicKey/,
  );
});

const deletionPath = "/api/auth/delete/";
const confirmation = { "x-confirm-account-deletion": "true" };
const erase = (client, headers = confirmation, query = "") =>
  client.json(deletionPath + query, "DELETE", undefined, headers);
const code = async (answer) => (await answer.json()).code;

test("an account is deleted only on a confirmed request of a recent session", async () => {
  const guest = await erase(new SiteClient());
  assert.equal(guest.status, 401);
  assert.equal(guest.headers.get("cache-control"), "private, no-store");
  const { client, user } = await account("delete-refused");
  assert.equal((await client.json(deletionPath)).status, 405);
  assert.equal((await erase(client, {})).status, 400);
  assert.equal((await erase(client, { ...confirmation, ...foreign })).status, 403);
  const where = { userId: user.id };
  const old = new Date(Date.now() - 11 * 60_000);
  await db.session.updateMany({ where, data: { createdAt: old } });
  assert.equal(await code(await erase(client)), "REAUTHENTICATE");
  assert.equal((await client.json("/api/auth/me")).status, 200);
});

test("the account of an editor waits for the operator, also of a former one", async () => {
  const editor = await signedInClient({ email: address("editor"), role: "EDITOR" });
  assert.equal(await code(await erase(editor.client)), "OPERATOR_REVIEW");
  const { client, user } = await account("former-editor");
  await db.adminAuditEntry.create({
    data: { actorId: user.id, actorLabel: "Synthetic editor", action: "fixture" },
  });
  await fillAccount(user.id);
  const refused = await erase(client);
  assert.equal(refused.status, 409);
  assert.equal(await code(refused), "OPERATOR_REVIEW");
  assert.equal((await client.json("/api/auth/me")).status, 200);
  assert.equal(await db.notificationDelivery.count({ where: { userId: user.id } }), 1);
});

test("a deletion removes everything of this account and ends all its sessions", async () => {
  const { client, user } = await account("delete");
  const other = await account("delete-unrelated");
  const where = { userId: user.id };
  await fillAccount(user.id);
  const cookies = new Map(client.cookies);
  const deleted = await erase(client, confirmation, `?userId=${other.user.id}`);
  assert.equal(deleted.status, 204);
  assert.equal(deleted.headers.get("cache-control"), "private, no-store");
  assert.equal(client.cookies.size, 0);
  const copy = new SiteClient();
  copy.cookies = cookies;
  assert.equal((await copy.json("/api/auth/me")).status, 401);
  assert.equal((await copy.json(exportPath, "POST")).status, 401);
  assert.equal(await db.user.count({ where: { id: user.id } }), 0);
  assert.equal(await db.user.count({ where: { id: other.user.id } }), 1);
  for (const model of [
    "session",
    "syncDocument",
    "shareLink",
    "spotifyConnection",
    "googleIdentity",
    "calendarSubscription",
    "notificationPreference",
    "notificationSubscription",
    "notificationDelivery",
    "passkey",
    "emailVerificationToken",
  ])
    assert.equal(await db[model].count({ where }), 0, model);
});
