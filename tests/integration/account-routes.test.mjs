// test-suite: integration
import { OPERATOR_EMAIL, OPERATOR_ID } from "../../lib/admin-operator-identity.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { TRACK_POLICY_MIGRATION_KEY } from "../../lib/catalog/spotify-repertoire.ts";
import { LANGUAGE_KEY } from "../../lib/language-preference.ts";
import { accountExportExclusions } from "../support/account-export-exclusions.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { Prisma } from "@prisma/client";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { spawn } from "node:child_process";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;
requireLocalDisposableDatabase(databaseUrl);
if (!databaseUrl) throw new Error("DATABASE_URL is required for integration tests");
const databaseName = new URL(databaseUrl).pathname.slice(1);
if (!/(?:test|integration)/i.test(databaseName)) {
  throw new Error(`Refusing to reset non-test database: ${databaseName}`);
}

const appPort = 3219;
const mockPort = 3220;
const appUrl = `http://127.0.0.1:${appPort}`;
const mockUrl = `http://127.0.0.1:${mockPort}`;
const authSecret = "integration-auth-secret-with-at-least-32-characters";
const db = createPrismaClient();
let app;
let mock;
let failPlaylists = false;
let importProviderRequests = 0;
let selectionIdentity = null;
let selectionReads = 0;
const selectionWrites = [];
let malformedPlaylists = false;
let foreignNext = false;
let playlistGate = null;
let onPlaylistGate = null;

class Client {
  cookies = new Map();

  async request(path, options = {}) {
    const headers = new Headers(options.headers);
    const method = options.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && !headers.has("origin"))
      headers.set("origin", appUrl);
    if (this.cookies.size)
      headers.set("cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    if (options.body && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    const response = await fetch(`${appUrl}${path}`, { ...options, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const separator = pair.indexOf("=");
      const key = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value) this.cookies.set(key, value);
      else this.cookies.delete(key);
    }
    if (response.status === 308) {
      const location = new URL(response.headers.get("location"), appUrl);
      return this.request(`${location.pathname}${location.search}`, options);
    }
    return response;
  }

  json(path, method = "GET", body) {
    return this.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

async function waitForApp() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (app.exitCode !== null || app.signalCode !== null)
      throw new Error("Next.js integration server exited before readiness");
    try {
      const response = await fetch(`${appUrl}/api/auth/me/`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (
        response.status === 401 &&
        response.headers.get("content-type")?.includes("application/json") &&
        (await response.json()).error === "Authentication required."
      )
        return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Next.js integration server did not start");
}

async function startApp(configured) {
  const args = [
    "node_modules/next/dist/bin/next",
    "dev",
    "--hostname",
    "127.0.0.1",
    "-p",
    String(appPort),
  ];
  app = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: authSecret,
      APP_URL: appUrl,
      GOOGLE_OIDC_ENABLED: String(configured),
      ACCOUNT_SELF_DELETION_ENABLED: String(configured),
      ...(configured
        ? {
            NODE_OPTIONS: [
              process.env.NODE_OPTIONS,
              "--import=./tests/support/mock-google-oidc.mjs",
            ]
              .filter(Boolean)
              .join(" "),
            GOOGLE_OIDC_CLIENT_ID: "integration-google-client",
            GOOGLE_OIDC_CLIENT_SECRET: "integration-google-secret",
            SPOTIFY_CLIENT_ID: "integration-client",
            SPOTIFY_CLIENT_SECRET: "integration-secret",
            SPOTIFY_ACCOUNTS_URL: mockUrl,
            SPOTIFY_API_URL: mockUrl,
          }
        : {
            SPOTIFY_CLIENT_ID: "",
            SPOTIFY_CLIENT_SECRET: "",
          }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  app.stdout.on("data", (chunk) => {
    output = `${output}${chunk}`.slice(-8000);
  });
  app.stderr.on("data", (chunk) => {
    output = `${output}${chunk}`.slice(-8000);
  });
  app.on("exit", (code, signal) => {
    if ((code && code !== 143) || (signal && signal !== "SIGTERM"))
      process.stderr.write(`Next.js exited ${signal ?? code}:\n${output}\n`);
  });
  await waitForApp();
}

async function stopApp() {
  if (!app || app.exitCode !== null || app.signalCode !== null) return;
  app.kill("SIGTERM");
  await once(app, "exit");
}

function decrypt(ciphertext) {
  const [iv, tag, body] = ciphertext.split(".").map((part) => Buffer.from(part, "base64url"));
  const key = createHash("sha256").update(authSecret).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

async function clearRows() {
  await db.notificationDelivery.deleteMany();
  await db.notificationEvent.deleteMany();
  await db.notificationSubscription.deleteMany();
  await db.notificationPreference.deleteMany();
  await db.spotifyConnection.deleteMany();
  await db.shareLink.deleteMany();
  await db.syncDocument.deleteMany();
  await db.session.deleteMany();
  // This suite owns only these registration identities; preserve shared audit actors.
  await db.user.deleteMany({
    where: {
      email: {
        in: [
          "first@example.com",
          "second@example.com",
          "parallel@example.com",
          "google-existing@example.test",
          "google-new@example.test",
          "expired-sessions@example.test",
          "synthetic-document-size@example.test",
          "synthetic-export@example.test",
          "other-export@example.test",
          "delete-fixture@example.test",
          "delete-unrelated@example.test",
        ],
      },
      adminAuditEntries: { none: {} },
    },
  });
  await db.festival.deleteMany({ where: { slug: "synthetic-share-festival" } });
  await db.artist.deleteMany({
    where: {
      OR: [
        { slug: { startsWith: "selection-route-" } },
        { slug: { startsWith: "selection-original-" } },
      ],
    },
  });
}

test.before(async () => {
  await clearRows();

  mock = http
    .createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/token") {
        importProviderRequests++;
        response.end(
          JSON.stringify({
            access_token: "mock-access-token",
            refresh_token: "mock-refresh-token",
          }),
        );
        return;
      }
      if (request.url === "/v1/me") {
        response.end(JSON.stringify({ id: "spotify-user-1" }));
        return;
      }
      if (request.method === "GET" && request.url?.startsWith("/v1/me/playlists")) {
        if (playlistGate) {
          const gate = playlistGate;
          playlistGate = null;
          onPlaylistGate?.();
          await gate;
        }
        if (malformedPlaylists) {
          response.end(JSON.stringify({ items: null, next: null }));
          return;
        }

        if (failPlaylists) {
          response.statusCode = 503;
          response.end(JSON.stringify({ error: "upstream unavailable" }));
          return;
        }
        const page2 = request.url.includes("offset=1");
        const item = (id) => ({
          id,
          name: `Playlist ${id}`,
          external_urls: { spotify: `https://open.spotify.com/playlist/${id}` },
          images: [],
          owner: { id: "owner", display_name: null },
          tracks: { total: 3 },
        });
        response.end(
          JSON.stringify({
            items: [item(page2 ? "two" : "one")],
            next: foreignNext
              ? "https://untrusted.example/v1/me/playlists"
              : page2
                ? null
                : `${mockUrl}/v1/me/playlists?limit=50&offset=1`,
          }),
        );
        return;
      }
      if (
        selectionIdentity &&
        request.url?.startsWith("/v1/artists/" + selectionIdentity.id + "/top-tracks")
      ) {
        selectionReads++;
        response.end(
          JSON.stringify({
            tracks: [
              {
                id: "T".repeat(22),
                uri: "spotify:track:" + "T".repeat(22),
                name: "Synthetic verified studio song",
                duration_ms: 180000,
                popularity: 1,
                artists: [{ id: selectionIdentity.id, name: selectionIdentity.name }],
              },
            ],
          }),
        );
        return;
      }
      if (
        selectionIdentity &&
        request.method === "POST" &&
        (request.url === "/v1/me/playlists" || request.url?.startsWith("/v1/playlists/"))
      ) {
        let body = "";
        for await (const chunk of request) body += chunk;
        selectionWrites.push({ path: request.url, body: JSON.parse(body) });
        response.end(
          JSON.stringify(
            request.url === "/v1/me/playlists"
              ? {
                  id: "P".repeat(22),
                  external_urls: { spotify: "https://open.spotify.com/playlist/" + "P".repeat(22) },
                }
              : { snapshot_id: "synthetic" },
          ),
        );
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
    })
    .listen(mockPort, "127.0.0.1");
  await once(mock, "listening");
  await startApp(false);
});

test.after(async () => {
  await stopApp();
  if (mock) await new Promise((resolve) => mock.close(resolve));
  await clearRows();
  await db.$disconnect();
});

test("auth, sync, sharing, and Spotify OAuth work against PostgreSQL", async () => {
  const anonymous = new Client();
  const googleDisabled = await anonymous.json("/api/auth/google/status/");
  assert.equal(googleDisabled.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await googleDisabled.json(), { available: false });
  assert.equal((await anonymous.json("/api/auth/google/start/?mode=login", "POST")).status, 404);
  assert.equal((await anonymous.json("/api/auth/google/callback/")).status, 404);
  assert.equal((await anonymous.json("/api/auth/me")).status, 401);
  assert.equal((await anonymous.json("/api/sync/favorites")).status, 401);
  assert.equal((await anonymous.json("/api/share", "POST", { documentId: "x" })).status, 401);
  assert.equal((await anonymous.json("/api/spotify/sync", "POST")).status, 401);

  const passkeyClient = new Client();
  assert.equal(
    (
      await passkeyClient.request("/api/auth/passkey/login/options", {
        method: "POST",
        headers: { origin: "https://foreign.example" },
      })
    ).status,
    403,
  );
  const passkeyOptions = await passkeyClient.json("/api/auth/passkey/login/options", "POST", {});
  assert.equal(passkeyOptions.status, 200);
  assert.ok((await passkeyOptions.clone().json()).options.challenge);
  const ceremonyCookie = passkeyOptions.headers
    .getSetCookie()
    .find((value) => value.startsWith("festival_radar_passkey_ceremony="));
  assert.match(ceremonyCookie, /HttpOnly/i);
  assert.match(ceremonyCookie, /SameSite=Strict/i);
  assert.match(ceremonyCookie, /Path=\/api\/auth\/passkey/i);
  const passkeyAnswer = await passkeyClient.json("/api/auth/passkey/login/verify", "POST", {
    id: "unknown",
  });
  assert.equal(passkeyAnswer.status, 401);
  const removedCeremony = passkeyAnswer.headers
    .getSetCookie()
    .find((value) => value.startsWith("festival_radar_passkey_ceremony=;"));
  assert.match(removedCeremony, /Path=\/api\/auth\/passkey/i);

  assert.equal(
    (await anonymous.json("/api/auth/register", "POST", { email: "bad", password: "short" }))
      .status,
    400,
  );
  const registration = await anonymous.json("/api/auth/register", "POST", {
    email: "First@Example.com",
    password: "correct horse battery staple",
  });
  assert.equal(registration.status, 201);
  assert.equal((await registration.clone().json()).user.emailVerified, false);
  const sessionCookie = registration.headers
    .getSetCookie()
    .find((value) => value.startsWith("festival_radar_session="));
  assert.match(sessionCookie, /HttpOnly/i);
  assert.match(sessionCookie, /SameSite=Lax/i);
  assert.match(sessionCookie, /Path=\//i);
  assert.match(sessionCookie, /Expires=/i);
  assert.equal(
    (
      await new Client().json("/api/auth/register", "POST", {
        email: "first@example.com",
        password: "correct horse battery staple",
      })
    ).status,
    409,
  );
  const parallelCredentials = {
    email: "parallel@example.com",
    password: "correct horse battery staple",
  };
  const parallelRegistrations = await Promise.all(
    [new Client(), new Client()].map((client) =>
      client.json("/api/auth/register", "POST", parallelCredentials),
    ),
  );
  assert.deepEqual(parallelRegistrations.map((response) => response.status).sort(), [201, 409]);
  assert.equal(
    (
      await new Client().json("/api/auth/passkey/register/options", "POST", {
        email: "first@example.com",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await anonymous.request("/api/auth/logout", {
        method: "POST",
        headers: { origin: "https://foreign.example" },
      })
    ).status,
    403,
  );
  assert.equal((await anonymous.json("/api/auth/me")).status, 200);
  assert.equal((await anonymous.json("/api/auth/logout", "POST")).status, 204);
  assert.equal((await anonymous.json("/api/auth/me")).status, 401);
  assert.equal(
    (
      await anonymous.json("/api/auth/login", "POST", {
        email: "first@example.com",
        password: "wrong",
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await anonymous.json("/api/auth/login", "POST", {
        email: "first@example.com",
        password: "correct horse battery staple",
      })
    ).status,
    200,
  );
  assert.equal((await (await anonymous.json("/api/auth/me")).json()).user.emailVerified, false);

  const firstUser = await db.user.findUniqueOrThrow({ where: { email: "first@example.com" } });
  await db.session.updateMany({
    where: { userId: firstUser.id },
    data: { expiresAt: new Date(0) },
  });
  assert.equal((await anonymous.json("/api/auth/me")).status, 401);
  assert.equal(
    (
      await anonymous.json("/api/auth/login", "POST", {
        email: "first@example.com",
        password: "correct horse battery staple",
      })
    ).status,
    200,
  );

  assert.equal((await anonymous.json("/api/sync/nope")).status, 404);
  assert.equal(
    (await anonymous.json("/api/sync/favorites", "PUT", { payload: null, revision: 0 })).status,
    400,
  );
  const created = await anonymous.json("/api/sync/favorites", "PUT", {
    payload: { festivals: ["wacken"] },
    revision: 0,
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.document.revision, 1);
  assert.equal(
    (
      await anonymous.request("/api/sync/favorites", {
        method: "PUT",
        headers: { origin: "https://foreign.example", "content-type": "application/json" },
        body: JSON.stringify({ payload: { festivals: ["forged"] }, revision: 1 }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await db.syncDocument.findUniqueOrThrow({ where: { id: createdBody.document.id } })).revision,
    1,
  );
  const updated = await anonymous.json("/api/sync/favorites", "PUT", {
    payload: { festivals: ["wacken", "graspop"] },
    revision: 1,
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).document.revision, 2);
  assert.equal(
    (
      await anonymous.json("/api/sync/favorites", "PUT", {
        payload: { festivals: [] },
        revision: 1,
      })
    ).status,
    409,
  );

  const festival = await db.festival.create({
    data: {
      slug: "synthetic-share-festival",
      name: "Synthetic share festival",
      country: "Germany",
      countryCode: "DE",
      officialUrl: "https://example.invalid/",
    },
  });
  const plan = await db.syncDocument.create({
    data: {
      userId: firstUser.id,
      kind: "FESTIVAL_PLANS",
      payload: {
        attendance: { [festival.slug]: "going", "unknown-slug": "maybe", malformed: ["going"] },
        internal: "never public",
      },
    },
  });
  const ownerHeaders = { "X-Sync-Account": firstUser.id };
  const manageShare = (client, headers, method = "GET", payload) =>
    client.request("/api/share", {
      method,
      headers,
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
  const shareRequest = (documentId) => ({ documentId, consent: "festival-attendance-v2" });
  const second = new Client();
  assert.equal(
    (
      await second.json("/api/auth/register", "POST", {
        email: "second@example.com",
        password: "another secure password",
      })
    ).status,
    201,
  );
  assert.equal((await (await second.json("/api/sync/favorites")).json()).document, null);
  assert.equal(
    (await manageShare(second, ownerHeaders, "POST", shareRequest(plan.id))).status,
    409,
  );
  const secondUser = await db.user.findUniqueOrThrow({ where: { email: "second@example.com" } });
  const secondHeaders = { "X-Sync-Account": secondUser.id };
  assert.equal(
    (await manageShare(second, secondHeaders, "POST", shareRequest(plan.id))).status,
    404,
  );

  const budgets = {
    "synthetic-fest:2027": {
      currency: "EUR",
      people: 1,
      days: 4,
      nights: 1,
      ticket: 25000,
      travel: 10000,
      lodging: 12000,
      food: 3500,
    },
  };
  const budgetWrite = await anonymous.json("/api/sync/budgets", "PUT", {
    payload: budgets,
    revision: 0,
  });
  assert.equal(budgetWrite.status, 201);
  const budgetDoc = (await budgetWrite.json()).document;
  assert.deepEqual(
    (await (await anonymous.json("/api/sync/budgets")).json()).document.payload,
    budgets,
  );
  assert.equal((await (await second.json("/api/sync/budgets")).json()).document, null);
  assert.equal((await new Client().json("/api/sync/budgets")).status, 401);
  assert.equal(
    (await anonymous.json("/api/sync/budgets", "PUT", { payload: budgets, revision: 0 })).status,
    409,
  );
  assert.equal(
    (
      await anonymous.json("/api/sync/budgets", "PUT", {
        payload: { "synthetic-fest:2027": { ...budgets["synthetic-fest:2027"], ticket: -1 } },
        revision: 1,
      })
    ).status,
    400,
  );
  assert.equal(
    (await manageShare(anonymous, ownerHeaders, "POST", shareRequest(budgetDoc.id))).status,
    404,
  );
  await db.shareLink.create({
    data: { userId: firstUser.id, documentId: budgetDoc.id, slug: "synthetic-budget-legacy-link" },
  });
  assert.equal((await new Client().json("/api/share/synthetic-budget-legacy-link")).status, 404);
  // Compile the public page in a fresh server, without the account API module graph.
  // The database and the test clients retain their state across the restart.
  await stopApp();
  await startApp(false);
  const privatePage = await new Client().request("/share/synthetic-budget-legacy-link/");
  assert.doesNotMatch(await privatePage.text(), /61000|25000|synthetic-fest:2027/);

  const legacyToken = "synthetic-unconsented-plan-link";
  await db.shareLink.create({
    data: { userId: firstUser.id, documentId: plan.id, slug: legacyToken },
  });
  const recipient = new Client();
  assert.equal((await recipient.json(`/api/share/${legacyToken}`)).status, 404);
  assert.equal((await recipient.request(`/share/${legacyToken}/`)).status, 404);
  assert.equal(
    (await manageShare(anonymous, ownerHeaders, "POST", { documentId: plan.id })).status,
    400,
  );
  assert.equal(
    (await manageShare(anonymous, ownerHeaders, "POST", shareRequest(createdBody.document.id)))
      .status,
    404,
  );
  // A planner tab from an earlier release promised that other seasons stay private.
  const earlierConsent = { documentId: plan.id, consent: "festival-attendance-v1" };
  assert.equal((await manageShare(anonymous, ownerHeaders, "POST", earlierConsent)).status, 400);
  const share = await manageShare(anonymous, ownerHeaders, "POST", shareRequest(plan.id));
  assert.equal(share.status, 201);
  const shareBody = await share.json();
  assert.notEqual(shareBody.share.slug, legacyToken);
  assert.ok(Date.parse(shareBody.share.expiresAt) > Date.now());
  const publicShare = await recipient.json(`/api/share/${shareBody.share.slug}`);
  assert.equal(publicShare.status, 200);
  assert.equal(publicShare.headers.get("cache-control"), "private, no-store");
  assert.match(publicShare.headers.get("x-robots-tag") ?? "", /noindex/);
  const publicBody = await publicShare.json();
  assert.deepEqual(Object.keys(publicBody).sort(), ["kind", "payload", "updatedAt"]);
  assert.deepEqual(publicBody.payload, {
    attendance: { [festival.slug]: "going" },
    seasonAttendance: {},
  });
  const page = await recipient.request(`/share/${shareBody.share.slug}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("cache-control") ?? "", /no-store/);
  assert.match(page.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.match(await page.text(), /<strong>Synthetic share festival<\/strong>/);
  assert.deepEqual(await (await manageShare(anonymous, ownerHeaders)).json(), shareBody);
  assert.deepEqual(await (await manageShare(second, secondHeaders)).json(), { share: null });
  assert.equal((await manageShare(second, ownerHeaders, "DELETE")).status, 409);

  const rotated = await manageShare(anonymous, ownerHeaders, "POST", shareRequest(plan.id));
  assert.equal(rotated.status, 201);
  const { share: replacement } = await rotated.json();
  assert.notEqual(replacement.slug, shareBody.share.slug);
  assert.equal((await recipient.json(`/api/share/${shareBody.share.slug}`)).status, 404);
  assert.equal((await recipient.request(`/share/${shareBody.share.slug}/`)).status, 404);
  assert.equal((await manageShare(anonymous, ownerHeaders, "DELETE")).status, 200);
  assert.equal((await recipient.json(`/api/share/${replacement.slug}`)).status, 404);
  assert.equal((await recipient.request(`/share/${replacement.slug}/`)).status, 404);
  assert.equal(await db.syncDocument.count({ where: { id: plan.id } }), 1);
  const expiring = await manageShare(anonymous, ownerHeaders, "POST", shareRequest(plan.id));
  assert.equal(expiring.status, 201);
  const { share: expiringLink } = await expiring.json();
  await db.shareLink.update({
    where: { slug: expiringLink.slug },
    data: { expiresAt: new Date(0) },
  });
  assert.equal((await recipient.json(`/api/share/${expiringLink.slug}`)).status, 404);
  assert.equal((await recipient.request(`/share/${expiringLink.slug}/`)).status, 404);

  assert.equal((await anonymous.json("/api/spotify/connect")).status, 503);
  await stopApp();
  await startApp(true);

  const connect = await anonymous.json("/api/spotify/connect");
  assert.equal(connect.status, 302);
  const authorization = new URL(connect.headers.get("location"));
  const validState = authorization.searchParams.get("state");
  assert.ok(validState);
  assert.equal((await anonymous.json(`/api/spotify/callback?code=code&state=wrong`)).status, 400);

  const reconnect = await anonymous.json("/api/spotify/connect");
  const reconnectUrl = new URL(reconnect.headers.get("location"));
  const callback = await anonymous.json(
    `/api/spotify/callback?code=code&state=${encodeURIComponent(reconnectUrl.searchParams.get("state"))}`,
  );
  assert.equal(callback.status, 302);
  const connection = await db.spotifyConnection.findUniqueOrThrow({
    where: { userId: firstUser.id },
  });
  assert.notEqual(connection.encryptedRefreshToken, "mock-refresh-token");
  assert.equal(decrypt(connection.encryptedRefreshToken), "mock-refresh-token");

  // A legacy selection-only client remains supported. Import must not replace it.
  const selection = await anonymous.json("/api/sync/collections", "PUT", {
    revision: 0,
    payload: { playlistFestivals: ["wacken"] },
  });
  assert.equal(selection.status, 201);
  const selected = (await selection.json()).document;
  const importSpotify = (body, headers = ownerHeaders) =>
    anonymous.request("/api/spotify/sync", {
      method: "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const baselineProviderRequests = importProviderRequests;
  for (const headers of [{}, { "X-Sync-Account": "another-synthetic-account" }]) {
    const outcome = await importSpotify({ revision: selected.revision }, headers);
    assert.equal(outcome.status, 409);
    assert.equal((await outcome.json()).error, "The signed-in account changed.");
  }
  assert.equal(importProviderRequests, baselineProviderRequests);
  assert.deepEqual(
    (await (await anonymous.json("/api/sync/collections")).json()).document,
    selected,
  );
  assert.equal((await importSpotify()).status, 400);
  const sync = await importSpotify({ revision: selected.revision });
  assert.equal(sync.status, 200);
  let document = (await sync.json()).document;
  assert.equal(document.payload.schemaVersion, 1);
  assert.deepEqual(document.payload.playlistFestivals, ["wacken"]);
  assert.deepEqual(
    document.payload.spotify.playlists.map((p) => p.id),
    ["one", "two"],
  );
  const imported = document.payload.spotify;
  const normal = await anonymous.json("/api/sync/collections", "PUT", {
    revision: document.revision,
    payload: { playlistFestivals: ["wacken", "graspop"] },
  });
  assert.equal(normal.status, 200);
  document = (await normal.json()).document;
  assert.deepEqual(document.payload.spotify, imported);
  assert.equal((await importSpotify({ revision: selected.revision })).status, 409);
  const secondDevice = new Client();
  assert.equal(
    (
      await secondDevice.json("/api/auth/login", "POST", {
        email: "first@example.com",
        password: "correct horse battery staple",
      })
    ).status,
    200,
  );
  const readback = (await (await secondDevice.json("/api/sync/collections")).json()).document;
  assert.deepEqual(readback, document);
  const staleRevision = document.revision;
  const merged = await secondDevice.json("/api/sync/collections", "PUT", {
    revision: document.revision,
    payload: {
      schemaVersion: 1,
      playlistFestivals: ["wacken", "graspop", "reading"],
      spotify: null,
    },
  });
  assert.equal(merged.status, 200);
  document = (await merged.json()).document;
  assert.deepEqual(document.payload.spotify, imported);
  assert.equal(
    (
      await anonymous.json("/api/sync/collections", "PUT", {
        revision: staleRevision,
        payload: { playlistFestivals: [] },
      })
    ).status,
    409,
  );
  // Provider errors, unexpected response shapes and foreign pagination preserve the last good import/time.
  const lastSuccessful = (
    await db.spotifyConnection.findUniqueOrThrow({ where: { userId: firstUser.id } })
  ).lastSyncedAt.toISOString();
  for (const failure of ["upstream", "schema", "pagination"]) {
    failPlaylists = failure === "upstream";
    malformedPlaylists = failure === "schema";
    foreignNext = failure === "pagination";
    assert.equal((await importSpotify({ revision: document.revision })).status, 502);
    assert.deepEqual(
      (await (await anonymous.json("/api/sync/collections")).json()).document,
      document,
    );
    assert.equal(
      (
        await db.spotifyConnection.findUniqueOrThrow({ where: { userId: firstUser.id } })
      ).lastSyncedAt.toISOString(),
      lastSuccessful,
    );
  }
  failPlaylists = malformedPlaylists = foreignNext = false;
  // Provider fetch starts from revision N; another device commits N+1 before import finishes.
  let release;
  playlistGate = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const gated = new Promise((resolve) => {
    entered = resolve;
  });
  onPlaylistGate = entered;
  const racingImport = importSpotify({ revision: document.revision });
  try {
    let gateTimer;
    try {
      await Promise.race([
        gated,
        new Promise((_, reject) => {
          gateTimer = setTimeout(
            () => reject(new Error("Provider race fixture was not reached")),
            15000,
          );
        }),
      ]);
    } finally {
      clearTimeout(gateTimer);
    }
    const concurrent = await secondDevice.json("/api/sync/collections", "PUT", {
      revision: document.revision,
      payload: { playlistFestivals: ["concurrent-selection"] },
    });
    assert.equal(concurrent.status, 200);
    document = (await concurrent.json()).document;
  } finally {
    release();
    onPlaylistGate = null;
  }
  assert.equal((await racingImport).status, 409);
  assert.deepEqual(
    (await (await anonymous.json("/api/sync/collections")).json()).document,
    document,
  );
  assert.equal(
    (
      await db.spotifyConnection.findUniqueOrThrow({ where: { userId: firstUser.id } })
    ).lastSyncedAt.toISOString(),
    lastSuccessful,
  );
  // Reconnecting a different provider identity while old pages are in flight cannot publish them.
  let releaseReconnect;
  playlistGate = new Promise((resolve) => {
    releaseReconnect = resolve;
  });
  let enteredReconnect;
  const reconnectGated = new Promise((resolve) => {
    enteredReconnect = resolve;
  });
  onPlaylistGate = enteredReconnect;
  const oldIdentityImport = importSpotify({
    revision: document.revision,
  });
  try {
    let gateTimer;
    try {
      await Promise.race([
        reconnectGated,
        new Promise((_, reject) => {
          gateTimer = setTimeout(
            () => reject(new Error("Reconnect fixture was not reached")),
            15000,
          );
        }),
      ]);
    } finally {
      clearTimeout(gateTimer);
    }
    await db.spotifyConnection.update({
      where: { userId: firstUser.id },
      data: { spotifyUserId: "synthetic-other-provider" },
    });
  } finally {
    releaseReconnect();
    onPlaylistGate = null;
  }
  assert.equal((await oldIdentityImport).status, 409);
  assert.deepEqual(
    (await (await anonymous.json("/api/sync/collections")).json()).document,
    document,
  );
  assert.equal(
    (
      await db.spotifyConnection.findUniqueOrThrow({ where: { userId: firstUser.id } })
    ).lastSyncedAt.toISOString(),
    lastSuccessful,
  );
  await db.spotifyConnection.update({
    where: { userId: firstUser.id },
    data: { spotifyUserId: connection.spotifyUserId },
  });
  // Legacy provider-only records survive the next ordinary selection write.
  await db.syncDocument.update({
    where: { id: document.id },
    data: { payload: { source: "spotify", ...imported }, revision: { increment: 1 } },
  });
  const legacy = (await (await anonymous.json("/api/sync/collections")).json()).document;
  const migrated = await anonymous.json("/api/sync/collections", "PUT", {
    revision: legacy.revision,
    payload: { playlistFestivals: ["reading"] },
  });
  assert.equal(migrated.status, 200);
  document = (await migrated.json()).document;
  assert.equal(document.payload.schemaVersion, 1);
  assert.deepEqual(document.payload.spotify, imported);
  assert.deepEqual(document.payload.playlistFestivals, ["reading"]);
  // Concurrent first writes must produce a conflict, not an uncaught unique violation.
  const creates = await Promise.all([
    second.json("/api/sync/collections", "PUT", {
      revision: 0,
      payload: { playlistFestivals: ["a"] },
    }),
    second.json("/api/sync/collections", "PUT", {
      revision: 0,
      payload: { playlistFestivals: ["b"] },
    }),
  ]);
  assert.deepEqual(creates.map((r) => r.status).sort(), [201, 409]);

  // Actual authenticated route -> canonical DB resolver -> real pure-policy RPC.
  {
    const suffix = Date.now().toString(),
      name = "Synthetic Selection Route " + suffix,
      alias = "Synthetic Route Alias " + suffix;
    const identity = createHash("sha256")
      .update("selection-" + suffix)
      .digest("hex")
      .slice(0, 22);
    const created = [];
    const policyKeys = [];
    const previousReadiness = await db.operationalState.findUnique({
      where: { key: TRACK_POLICY_MIGRATION_KEY },
    });
    try {
      const row = await db.artist.create({
        data: {
          slug: "selection-route-" + suffix,
          name,
          aliases: [alias],
          genres: [],
          identityState: "LINKED",
          topTracks: [],
          recentSetlists: [],
          freshness: {},
          identities: { create: { provider: "spotify", externalId: identity } },
          links: {
            create: {
              label: "Spotify",
              source: "spotify",
              url: "https://open.spotify.com/artist/" + identity,
              verified: true,
            },
          },
        },
      });
      created.push(row.id);
      selectionIdentity = { id: identity, name };
      await db.operationalState.deleteMany({ where: { key: TRACK_POLICY_MIGRATION_KEY } });
      const beforeReadiness = { reads: selectionReads, writes: selectionWrites.length };
      const blocked = await anonymous.json("/api/spotify/selection-playlist", "POST", {
        artists: [name],
        festivals: ["Synthetic"],
      });
      assert.equal(blocked.status, 502);
      assert.deepEqual({ reads: selectionReads, writes: selectionWrites.length }, beforeReadiness);
      // Readiness is confined to this guarded disposable fixture, never production seeds.
      await db.operationalState.create({
        data: { key: TRACK_POLICY_MIGRATION_KEY, payload: { schemaVersion: 1, ready: true } },
      });
      const result = await anonymous.json("/api/spotify/selection-playlist", "POST", {
        artists: [name, name, name.toLowerCase(), alias, alias],
        festivals: ["Synthetic"],
      });
      assert.equal(result.status, 200);
      const selected = await result.json();
      assert.equal(selected.artistCount, 1);
      assert.equal(selected.trackCount, 1);
      assert.deepEqual(selected.unresolved, []);
      assert.equal(selectionReads, 1);
      assert.equal(selectionWrites.length, 2);
      assert.equal(selectionWrites[1].path, `/v1/playlists/${"P".repeat(22)}/items`);
      assert.deepEqual(selectionWrites[1].body, { uris: ["spotify:track:" + "T".repeat(22)] });
      for (const [index, original] of [
        "Attack Attack!",
        "Sex Pistols",
        "Ozzy Osbourne",
        "Synthetic Curated Exclusion",
      ].entries()) {
        const originalId = createHash("sha256")
          .update("original-" + index + "-" + suffix)
          .digest("hex")
          .slice(0, 22);
        const row = await db.artist.create({
          data: {
            slug: "selection-original-" + index + "-" + suffix,
            name: original,
            aliases: [],
            genres: [],
            identityState: "LINKED",
            topTracks: [],
            recentSetlists: [],
            freshness: {},
            identities: { create: { provider: "spotify", externalId: originalId } },
            links: {
              create: {
                label: "Spotify",
                source: "spotify",
                url: "https://open.spotify.com/artist/" + originalId,
                verified: true,
              },
            },
          },
        });
        created.push(row.id);
        if (original === "Synthetic Curated Exclusion") {
          const key = "spotify-track-policy:" + row.slug;
          await db.operationalState.create({
            data: {
              key,
              payload: {
                schemaVersion: 1,
                excluded: true,
                reviewedOriginal: false,
                blockedPrimaryNames: [],
                blockedVersionHints: [],
              },
            },
          });
          policyKeys.push(key);
        }
        selectionIdentity = { id: originalId, name: original };
        const beforeWrites = selectionWrites.length;
        const response = await anonymous.json("/api/spotify/selection-playlist", "POST", {
          artists: [original],
          festivals: ["Synthetic"],
        });
        if (original === "Synthetic Curated Exclusion") {
          assert.equal(response.status, 409);
          assert.equal((await response.json()).code, "no_suitable_tracks");
          assert.equal(selectionWrites.length, beforeWrites);
        } else {
          assert.equal(response.status, 200);
          const body = await response.json();
          assert.equal(body.artistCount, 1);
          assert.equal(body.trackCount, 1);
          assert.deepEqual(body.unresolved, []);
          assert.equal(selectionWrites.length, beforeWrites + 2);
        }
      }
      const shared = "Synthetic Ambiguous Route " + suffix;
      for (const extra of ["one", "two"]) {
        const a = await db.artist.create({
          data: {
            slug: "selection-route-" + extra + "-" + suffix,
            name: "Synthetic Other " + extra + " " + suffix,
            aliases: [shared],
            genres: [],
            identityState: "UNRESOLVED",
            topTracks: [],
            recentSetlists: [],
            freshness: {},
          },
        });
        created.push(a.id);
      }
      const before = { reads: selectionReads, writes: selectionWrites.length };
      const rejected = await anonymous.json("/api/spotify/selection-playlist", "POST", {
        artists: [shared, shared],
        festivals: ["Synthetic"],
      });
      assert.equal(rejected.status, 409);
      assert.equal((await rejected.json()).code, "no_suitable_tracks");
      assert.deepEqual({ reads: selectionReads, writes: selectionWrites.length }, before);
    } finally {
      selectionIdentity = null;
      await db.operationalState.deleteMany({
        where: { key: { in: [TRACK_POLICY_MIGRATION_KEY, ...policyKeys] } },
      });
      if (previousReadiness)
        await db.operationalState.create({
          data: { ...previousReadiness, payload: previousReadiness.payload ?? Prisma.JsonNull },
        });
      await db.artist.deleteMany({ where: { id: { in: created } } });
    }
  }
});

test("Google callbacks create or explicitly link an account without replacing its saved plan", async () => {
  await stopApp();
  await startApp(true);
  const owner = new Client();
  const email = "google-existing@example.test";
  const registration = await owner.json("/api/auth/register", "POST", {
    email,
    password: "integration-only password",
  });
  assert.equal(registration.status, 201);
  const { user: originalUser } = await registration.json();
  const plan = { festivals: ["wacken"] };
  assert.equal(
    (await owner.json("/api/sync/favorites", "PUT", { payload: plan, revision: 0 })).status,
    201,
  );

  const guest = new Client();
  assert.deepEqual(await (await guest.json("/api/auth/google/status/")).json(), {
    available: true,
  });
  assert.equal(
    (
      await guest.request("/api/auth/google/start/?mode=login", {
        method: "POST",
        headers: { origin: "https://untrusted.example" },
      })
    ).status,
    403,
  );
  assert.equal((await guest.json("/api/auth/google/start/?mode=link", "POST")).status, 403);

  async function start(client, mode, identity) {
    const response = await client.json(`/api/auth/google/start/?mode=${mode}`, "POST");
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.match(
      response.headers.getSetCookie()[0],
      /Path=\/api\/auth\/google\/callback\/.*HttpOnly.*SameSite=Lax/i,
    );
    const url = new URL(response.headers.get("location"));
    assert.equal(url.origin, "https://accounts.google.com");
    assert.equal(url.searchParams.get("scope"), "openid email");
    const code = JSON.stringify({
      ...identity,
      nonce: url.searchParams.get("nonce"),
      challenge: url.searchParams.get("code_challenge"),
    });
    return `/api/auth/google/callback/?${new URLSearchParams({ state: url.searchParams.get("state"), code })}`;
  }

  async function finish(client, path, status) {
    const response = await client.json(path);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), `${appUrl}/planner/?google=${status}`);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  }

  const existing = { email, subject: "google-fixture-existing" };
  const collision = await start(guest, "login", existing);
  await finish(new Client(), collision, "failed");
  await finish(guest, collision, "conflict");
  assert.equal((await guest.json("/api/auth/me")).status, 401);

  await finish(owner, await start(owner, "link", existing), "connected");
  assert.equal((await (await owner.json("/api/auth/me")).json()).user.id, originalUser.id);
  assert.equal((await owner.json("/api/auth/logout", "POST")).status, 204);
  assert.equal((await owner.json("/api/auth/me")).status, 401);

  const callback = await start(guest, "login", existing);
  const attemptCookie = guest.cookies.get("festival_radar_google_attempt");
  await finish(guest, callback, "connected");
  const linkedUser = (await (await guest.json("/api/auth/me")).json()).user;
  assert.equal(linkedUser.id, originalUser.id);
  assert.deepEqual((await (await guest.json("/api/sync/favorites")).json()).document.payload, plan);
  const replay = new Client();
  replay.cookies.set("festival_radar_google_attempt", attemptCookie);
  await finish(replay, callback, "failed");
  assert.equal((await replay.json("/api/auth/me")).status, 401);

  const newcomer = new Client();
  const newEmail = "google-new@example.test";
  await finish(
    newcomer,
    await start(newcomer, "login", { email: newEmail, subject: "google-fixture-new" }),
    "connected",
  );
  const newUser = (await (await newcomer.json("/api/auth/me")).json()).user;
  assert.equal(newUser.email, newEmail);
  assert.equal(newUser.emailVerified, false);

  // The link is the only way into the new account, but not into the one with a password.
  assert.equal((await newcomer.json("/api/auth/google/", "DELETE")).status, 409);
  assert.equal((await guest.json("/api/auth/google/", "DELETE")).status, 204);
  assert.deepEqual(
    await db.googleIdentity.findMany({
      where: { userId: { in: [originalUser.id, newUser.id] } },
      select: { subject: true },
    }),
    [{ subject: "google-fixture-new" }],
  );
  await db.session.updateMany({
    where: { userId: originalUser.id },
    data: { createdAt: new Date(Date.now() - 11 * 60_000) },
  });
  const oldSession = await guest.json("/api/auth/google/start/?mode=link", "POST");
  assert.equal(oldSession.headers.get("location"), `${appUrl}/planner/?google=recent`);
});

test("each sign-in deletes a bounded batch of expired sessions and keeps valid ones", async (t) => {
  const valid = new Client();
  const credentials = {
    email: "expired-sessions@example.test",
    password: "synthetic disposable password",
  };
  const email = { in: [credentials.email, OPERATOR_EMAIL] };
  t.after(() => db.user.deleteMany({ where: { email, adminAuditEntries: { none: {} } } }));
  const operator = { id: OPERATOR_ID, email: OPERATOR_EMAIL };
  await db.user.upsert({ where: { id: OPERATOR_ID }, create: operator, update: {} });
  const expiresAt = new Date(Date.now() - 60_000);
  // Deleted rows in front of the only session let PostgreSQL plan for a single row. The limit must hold there too.
  await db.session.deleteMany();
  await db.$executeRaw`VACUUM "Session"`;
  await db.session.createMany({
    data: Array.from({ length: 101 }, (_, index) => ({
      userId: OPERATOR_ID,
      tokenHash: `deleted-${index}`,
      expiresAt,
    })),
  });
  const registration = await valid.json("/api/auth/register", "POST", credentials);
  assert.equal(registration.status, 201);
  const userId = (await registration.json()).user.id;
  await db.session.deleteMany({ where: { userId: OPERATOR_ID } });
  await db.$executeRaw`VACUUM ANALYZE "Session"`;
  const owners = [...Array(101).fill(userId), OPERATOR_ID];
  await db.session.createMany({
    data: owners.map((userId, index) => ({ userId, tokenHash: `expired-${index}`, expiresAt })),
  });
  // The last sign-in finds nothing to delete.
  for (const remaining of [1, 0, 0]) {
    assert.equal((await new Client().json("/api/auth/login", "POST", credentials)).status, 200);
    assert.equal(await db.session.count({ where: { userId, expiresAt } }), remaining);
  }
  assert.equal(await db.session.count({ where: { userId } }), 4);
  assert.equal((await valid.json("/api/auth/me")).status, 200);
  assert.equal(await db.session.count({ where: { userId: OPERATOR_ID, expiresAt } }), 1);
});

test("a sync document above the size limit is refused and the saved copy stays", async () => {
  const client = new Client();
  const path = "/api/sync/plans";
  const registration = await client.json("/api/auth/register", "POST", {
    email: "synthetic-document-size@example.test",
    password: "synthetic disposable password",
  });
  assert.equal(registration.status, 201);
  const payload = { attendance: { "synthetic-fest": "going" } };
  assert.equal((await client.json(path, "PUT", { payload, revision: 0 })).status, 201);
  const attendance = Object.fromEntries(
    Array.from({ length: 40_000 }, (_, index) => [`festival-${index}`, "going"]),
  );
  const refused = await client.json(path, "PUT", { payload: { attendance }, revision: 1 });
  assert.equal(refused.status, 413);
  const { document } = await (await client.json(path)).json();
  assert.equal(document.revision, 1);
  assert.deepEqual(document.payload, payload);
});

test("account export is a private download scoped to the current session", async () => {
  const client = new Client();
  const path = "/api/auth/export";
  const denied = await client.json(path, "POST");
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("cache-control"), /no-store/);
  const registration = await client.json("/api/auth/register", "POST", {
    email: "synthetic-export@example.test",
    password: "synthetic disposable password",
  });
  assert.equal(registration.status, 201);
  const { user } = await registration.json();
  const unlinked = await client.json(path, "POST");
  assert.equal(unlinked.status, 200);
  const { account: unlinkedAccount } = await unlinked.json();
  const userModel = Prisma.dmmf.datamodel.models.find(({ name }) => name === "User");
  const notExported = userModel.fields
    .filter(({ kind, name }) => kind === "object" && !(name in unlinkedAccount))
    .map(({ name }) => name);
  assert.deepEqual(
    notExported.sort(),
    Object.keys(accountExportExclusions).sort(),
    "Export every User relation or give the reason in account-export-exclusions.ts",
  );
  assert.equal(unlinkedAccount.googleIdentity, null);
  assert.equal(unlinkedAccount.calendarSubscription, null);
  const other = await db.user.create({ data: { email: "other-export@example.test" } });
  const saved = await db.syncDocument.create({
    data: { userId: user.id, kind: "FAVORITES", payload: { favoriteArtists: ["Synthetic Band"] } },
  });
  await db.syncDocument.create({
    data: { userId: other.id, kind: "FAVORITES", payload: { privateMarker: "OTHER_ACCOUNT_ONLY" } },
  });
  await db.shareLink.create({
    data: { userId: user.id, documentId: saved.id, slug: "EXCLUDED_SHARE_SLUG" },
  });
  await db.spotifyConnection.create({
    data: {
      userId: user.id,
      spotifyUserId: "synthetic-spotify-user",
      encryptedRefreshToken: "EXCLUDED_PROVIDER_TOKEN",
    },
  });
  const connectedAt = "2026-11-28T10:00:00.000Z";
  await db.googleIdentity.create({
    data: { userId: user.id, subject: "synthetic-google-user", createdAt: connectedAt },
  });
  await db.calendarSubscription.create({
    data: {
      userId: user.id,
      keyDigest: "EXCLUDED_CALENDAR_DIGEST",
      seasons: [2027],
      createdAt: connectedAt,
    },
  });
  await db.notificationPreference.create({
    data: { userId: user.id, eventType: "ARTIST_ADDED", channel: "WEB_PUSH" },
  });
  await db.notificationSubscription.create({
    data: {
      userId: user.id,
      channel: "WEB_PUSH",
      endpoint: "EXCLUDED_PUSH_ENDPOINT",
      metadata: { key: "EXCLUDED_PUSH_SECRET" },
    },
  });
  const event = await db.notificationEvent.create({
    data: {
      dedupeKey: "synthetic-export",
      festivalId: "synthetic-fest",
      type: "ARTIST_ADDED",
      title: "Added",
      message: "Synthetic announcement",
      occurredAt: new Date(),
    },
  });
  await db.notificationDelivery.create({
    data: {
      userId: user.id,
      eventId: event.id,
      channel: "WEB_PUSH",
      frequency: "IMMEDIATE",
      status: "FAILED",
      lastError: "EXCLUDED_PROVIDER_ERROR",
      claimToken: "EXCLUDED_CLAIM_TOKEN",
    },
  });
  await db.passkey.create({
    data: {
      userId: user.id,
      id: "EXCLUDED_PASSKEY_ID",
      userHandle: "EXCLUDED_USER_HANDLE",
      publicKey: Buffer.from("EXCLUDED_PUBLIC_KEY"),
      transports: ["internal"],
      deviceType: "singleDevice",
    },
  });
  await db.emailVerificationToken.create({
    data: {
      userId: user.id,
      tokenHash: "EXCLUDED_VERIFICATION_HASH",
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const crossSite = await client.request(path, {
    method: "POST",
    headers: { origin: "https://untrusted.example.test" },
  });
  assert.equal(crossSite.status, 403);
  assert.match(crossSite.headers.get("cache-control"), /no-store/);

  const response = await client.json(path + "?userId=" + other.id, "POST");
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("content-disposition"),
    'attachment; filename="loud-weekend-account-data.json"',
  );
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const raw = await response.text();
  const { version, account } = JSON.parse(raw);
  assert.equal(version, 1);
  assert.equal(account.id, user.id);
  assert.equal(account.email, user.email);
  assert.deepEqual(
    account.documents.map(({ kind, payload }) => [kind, payload]),
    [["FAVORITES", saved.payload]],
  );
  assert.equal(account.spotify.spotifyUserId, "synthetic-spotify-user");
  assert.deepEqual(account.googleIdentity, {
    subject: "synthetic-google-user",
    createdAt: connectedAt,
  });
  assert.deepEqual(account.calendarSubscription, { seasons: [2027], createdAt: connectedAt });
  assert.equal(account.passkeys[0].deviceType, "singleDevice");
  assert.equal(account.shareLinks[0].document.kind, "FAVORITES");
  assert.equal(account.notificationPreferences[0].eventType, "ARTIST_ADDED");
  assert.equal(account.notificationSubscriptions[0].channel, "WEB_PUSH");
  assert.equal(account.notificationDeliveries[0].status, "FAILED");
  assert.doesNotMatch(
    raw,
    /EXCLUDED_|OTHER_ACCOUNT_ONLY|other-export|passwordHash|tokenHash|keyDigest|publicKey/,
  );
  assert.equal((await client.json("/api/auth/logout", "POST")).status, 204);
  assert.equal((await client.json(path, "POST")).status, 401);
});

test("the language setting belongs to the account and never overwrites a change from elsewhere", async () => {
  const path = "/api/auth/language/";
  const credentials = {
    email: "synthetic-language@example.test",
    password: "synthetic disposable password",
  };
  const chosen = (language) => {
    const client = new Client();
    client.cookies.set(LANGUAGE_KEY, language);
    return client;
  };
  const pageLanguage = async (client) =>
    (await (await client.request("/faq/")).text()).match(/<html lang="(..)"/)[1];
  const stored = async (id) => (await db.user.findUniqueOrThrow({ where: { id } })).language;

  const first = new Client();
  const registration = await first.json("/api/auth/register", "POST", credentials);
  assert.equal(registration.status, 201);
  const { id: accountId } = (await registration.json()).user;
  assert.equal(await stored(accountId), null, "a language that nobody chose is not saved");
  assert.equal(await pageLanguage(first), "en");

  const second = chosen("de");
  assert.equal((await second.json("/api/auth/login", "POST", credentials)).status, 200);
  assert.equal(await stored(accountId), "de", "the first sign-in with a choice saves it");
  assert.equal(await pageLanguage(first), "de", "every device follows the account");

  const third = chosen("ru");
  assert.equal(await pageLanguage(third), "ru");
  assert.equal((await third.json("/api/auth/login", "POST", credentials)).status, 200);
  assert.equal(await stored(accountId), "de", "a sign-in never replaces the setting");
  assert.equal(await pageLanguage(third), "de");

  const save = (client, body) => client.json(path, "PUT", { previous: "de", accountId, ...body });
  assert.equal((await save(chosen("ru"), { language: "ru" })).status, 401);
  assert.equal((await save(first, { language: "fr" })).status, 400);
  assert.equal((await save(first, { language: "ru", previous: undefined })).status, 400);
  assert.equal((await save(first, { language: "ru", accountId: "another-account" })).status, 409);
  const foreign = await first.request(path, {
    method: "PUT",
    headers: { origin: "https://attacker.example.test" },
    body: JSON.stringify({ language: "ru", previous: "de", accountId }),
  });
  assert.equal(foreign.status, 403);
  assert.equal(await stored(accountId), "de");

  const saved = await save(first, { language: "ru" });
  assert.equal(saved.status, 204);
  assert.match(saved.headers.get("cache-control"), /private.*no-store/);
  assert.equal(await pageLanguage(second), "ru");
  assert.equal((await save(second, { language: "en" })).status, 409, "de is out of date");
  assert.equal(await stored(accountId), "ru");

  const { account } = await (await first.json("/api/auth/export", "POST")).json();
  assert.equal(account.language, "ru");
  assert.equal((await second.json("/api/auth/logout", "POST")).status, 204);
  assert.equal(await pageLanguage(second), "de", "signing out keeps the choice of the browser");
});

test("account deletion is confirmed, recent and atomic; all sessions lose access", async () => {
  const client = new Client();
  const secondSession = new Client();
  const path = "/api/auth/delete/";
  const credentials = {
    email: "delete-fixture@example.test",
    password: "disposable example password",
  };
  const confirmation = { method: "DELETE", headers: { "x-confirm-account-deletion": "true" } };
  const guest = await client.request(path, confirmation);
  assert.equal(guest.status, 401);
  assert.equal(guest.headers.get("cache-control"), "private, no-store");
  const registration = await client.json("/api/auth/register", "POST", credentials);
  assert.equal(registration.status, 201);
  const { user } = await registration.json();
  assert.equal((await secondSession.json("/api/auth/login", "POST", credentials)).status, 200);
  assert.equal((await client.request(path)).status, 405);
  assert.equal((await client.request(path, { method: "DELETE" })).status, 400);
  const foreign = {
    ...confirmation,
    headers: { ...confirmation.headers, origin: "https://foreign.invalid" },
  };
  assert.equal((await client.request(path, foreign)).status, 403);
  const where = { userId: user.id };
  await db.session.updateMany({ where, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
  assert.equal((await (await client.request(path, confirmation)).json()).code, "REAUTHENTICATE");
  assert.equal((await client.json("/api/auth/login", "POST", credentials)).status, 200);

  const other = await db.user.create({ data: { email: "delete-unrelated@example.test" } });
  const doc = await db.syncDocument.create({
    data: { ...where, kind: "FAVORITES", payload: {} },
  });
  const slug = "delete-synthetic-share-slug";
  await db.shareLink.create({ data: { ...where, documentId: doc.id, slug } });
  await db.spotifyConnection.create({
    data: { ...where, spotifyUserId: "delete-fixture", encryptedRefreshToken: "fixture" },
  });
  await db.googleIdentity.create({ data: { ...where, subject: "delete-fixture" } });
  await db.calendarSubscription.create({
    data: { ...where, keyDigest: "delete-fixture", seasons: [2027] },
  });
  await db.notificationSubscription.create({
    data: { ...where, channel: "WEB_PUSH", endpoint: "https://example.test/fixture" },
  });
  const event = await db.notificationEvent.create({
    data: {
      dedupeKey: "delete-fixture",
      festivalId: "delete-fixture",
      type: "ARTIST_ADDED",
      title: "Test event",
      message: "Synthetic only",
      occurredAt: new Date(),
    },
  });
  await db.notificationDelivery.create({
    data: { ...where, eventId: event.id, channel: "WEB_PUSH", frequency: "IMMEDIATE" },
  });
  await db.user.update({ where: { id: user.id }, data: { role: "EDITOR" } });
  assert.equal((await (await client.request(path, confirmation)).json()).code, "OPERATOR_REVIEW");
  await db.user.update({ where: { id: user.id }, data: { role: "USER" } });
  const formerEditor = new Client();
  const editorRegistration = await formerEditor.json("/api/auth/register", "POST", {
    // The audit entry of this account is append-only, so the account cannot be removed.
    email: `former-editor-${randomUUID()}@example.test`,
    password: credentials.password,
  });
  assert.equal(editorRegistration.status, 201);
  const former = (await editorRegistration.json()).user;
  await db.adminAuditEntry.create({
    data: { actorId: former.id, actorLabel: "Synthetic editor", action: "fixture" },
  });
  await db.notificationDelivery.create({
    data: { userId: former.id, eventId: event.id, channel: "WEB_PUSH", frequency: "IMMEDIATE" },
  });
  const blocked = await formerEditor.request(path, confirmation);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, "OPERATOR_REVIEW");
  assert.equal((await formerEditor.json("/api/auth/me/")).status, 200);
  assert.equal(await db.notificationDelivery.count({ where: { userId: former.id } }), 1);

  const deleted = await client.request(path + "?userId=" + other.id, confirmation);
  assert.equal(deleted.status, 204);
  assert.equal(deleted.headers.get("cache-control"), "private, no-store");
  assert.equal(client.cookies.has("festival_radar_session"), false);
  assert.equal((await secondSession.json("/api/auth/me/")).status, 401);
  assert.equal((await secondSession.json("/api/auth/export/", "POST")).status, 401);
  assert.equal(await db.user.count({ where: { id: user.id } }), 0);
  assert.equal(await db.user.count({ where: { id: other.id } }), 1);
  assert.equal(await db.session.count({ where }), 0);
  assert.equal(await db.syncDocument.count({ where }), 0);
  assert.equal(await db.shareLink.count({ where }), 0);
  assert.equal(await db.spotifyConnection.count({ where }), 0);
  assert.equal(await db.googleIdentity.count({ where }), 0);
  assert.equal(await db.calendarSubscription.count({ where }), 0);
  assert.equal(await db.notificationSubscription.count({ where }), 0);
  assert.equal(await db.notificationDelivery.count({ where }), 0);
});
