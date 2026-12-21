import { claimRecipeSourceLease } from "../../lib/ingestion/lease.ts";
import { prepareImportEvent } from "../../lib/ingestion/import-events.ts";
import { changeRecipeActivation } from "../../lib/ingestion/recipes/activation.ts";
import { registerRecipeDraft } from "../../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  readRecipeImportEvent,
} from "../../lib/ingestion/recipes/import-event.ts";
import { readCatalog } from "../../lib/catalog/repository.ts";
import { stageEditionLifecycle } from "../../lib/ingestion/edition-lifecycle-proposal-store.ts";
import { stageHellfestOffers } from "../../lib/ingestion/ticket-offer-proposal-store.ts";
import {
  OPERATOR_COOKIE,
  OPERATOR_EMAIL,
  OPERATOR_ID,
  operatorTokenHash,
} from "../../lib/admin-operator-identity.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "../support/recipe-lineup-cards.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;
requireLocalDisposableDatabase(databaseUrl);
const db = createPrismaClient();
const port = 3244;
const origin = `http://127.0.0.1:${port}`;
let app;
const sourceOrigin = "http://127.0.0.1:3250";
const requests = [];
const ticketsUrl = "https://tickets.example.test/integration";
let primaryFails = false;
let primaryOffersWithoutEdition = false;
let primaryHasDatedFallback = false;
let observedTicketsUrl = ticketsUrl;
let includePerformer = false;
let includeAnotherEvent = false;
let primaryStartDate;
let observedCity = "Wacken Preview";
const performer = "Example Metal Band";
const replacementTicketsUrl = "https://tickets.example.test/replacement";
let originalStartDate = "2027-07-28";
let datesChanged = false;
const correctedStartDate = "2027-07-29";
const sourceServer = createServer((request, response) => {
  requests.push(request.url);
  if (request.url === "/failing" || primaryFails) {
    response.writeHead(503, { "retry-after": "0" });
    response.end("unavailable");
    return;
  }
  assert.ok(request.url === "/primary" || request.url === "/dates");
  const startDate =
    request.url === "/primary"
      ? (primaryStartDate ?? originalStartDate)
      : datesChanged
        ? correctedStartDate
        : originalStartDate;
  const event = {
    "@context": "https://schema.org",
    "@type": "MusicEvent",
    name: "Wacken Open Air",
    startDate,
    ...(includePerformer && { performer: [{ "@type": "MusicGroup", name: performer }] }),
    endDate: "2027-07-31",
    location: { "@type": "Place", address: { addressLocality: observedCity } },
    offers: {
      "@type": "Offer",
      url: observedTicketsUrl,
      ...(request.url === "/primary" && { availability: "https://schema.org/SoldOut" }),
    },
  };
  if (request.url === "/primary" && primaryOffersWithoutEdition) {
    delete event.startDate;
    delete event.endDate;
    event.offers.availability = "https://schema.org/InStock";
  }
  response.setHeader("content-type", "text/html");
  const fallback =
    request.url === "/primary" && primaryOffersWithoutEdition && primaryHasDatedFallback
      ? `<meta property="event:start_time" content="${startDate}">`
      : "";
  const otherEvent =
    request.url === "/primary" && includeAnotherEvent
      ? `<script type="application/ld+json">${JSON.stringify({
          "@type": "MusicEvent",
          name: "Another event",
          startDate: "2027-08-01",
        })}</script>`
      : "";
  response.end(
    `${fallback}<script type="application/ld+json">${JSON.stringify(event)}</script>${otherEvent}`,
  );
});

class Client {
  cookies = new Map();
  async json(path, method = "GET", body, initialHeaders) {
    const headers = new Headers(initialHeaders);
    if (method !== "GET" && method !== "HEAD" && !headers.has("origin"))
      headers.set("origin", origin);
    if (body !== undefined) headers.set("content-type", "application/json");
    if (this.cookies.size)
      headers.set("cookie", [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "));
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      if (at > 0) this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    if (response.status === 308) {
      const redirect = new URL(response.headers.get("location"), origin);
      return this.json(redirect.pathname + redirect.search, method, body, headers);
    }
    return response;
  }
}

test.before(async () => {
  await db.$executeRawUnsafe(
    'TRUNCATE TABLE "AdminChange", "AdminDraft", "AdminParserRun"' +
      ', "AdminResourceState", "AdminAuditEntry", "Session", "User"' +
      " CASCADE",
  );
  const festival = await db.festival.upsert({
    where: { slug: "wacken-open-air" },
    create: {
      slug: "wacken-open-air",
      name: "Wacken Open Air",
      country: "Germany",
      countryCode: "DE",
      city: "Wacken",
      officialUrl: "https://www.wacken.com/",
      genres: ["metal"],
    },
    update: { city: "Wacken" },
  });
  const edition = await db.festivalEdition.upsert({
    where: { festivalId_year: { festivalId: festival.id, year: 2027 } },
    create: {
      festivalId: festival.id,
      year: 2027,
      startDate: new Date("2027-07-28T00:00:00Z"),
      endDate: new Date("2027-07-31T00:00:00Z"),
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      ticketsUrl,
      recordState: "CURRENT",
      completeness: "PARTIAL",
      sourceUpdatedAt: new Date(),
    },
    update: {
      recordState: "CURRENT",
      startDate: new Date("2027-07-28T00:00:00Z"),
      endDate: new Date("2027-07-31T00:00:00Z"),
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      ticketsUrl,
    },
  });
  await db.lineupEntry.deleteMany({ where: { editionId: edition.id } });
  const archive = await db.festivalEdition.upsert({
    where: { festivalId_year: { festivalId: festival.id, year: 2026 } },
    create: {
      festivalId: festival.id,
      year: 2026,
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      recordState: "ARCHIVED",
      completeness: "PARTIAL",
      sourceUpdatedAt: new Date(),
    },
    update: { recordState: "ARCHIVED" },
  });
  await db.festivalSource.deleteMany({ where: { festivalSlug: festival.slug } });
  await db.artist.updateMany({
    where: { slug: "integration-headliner" },
    data: { name: "Integration Headliner", aliases: [], biography: null },
  });
  await db.artistLink.deleteMany({ where: { artist: { slug: "integration-headliner" } } });
  await db.artistProvenance.deleteMany({ where: { artist: { slug: "integration-headliner" } } });
  const configured = {
    festivalSlug: festival.slug,
    festivalId: festival.id,
    editionId: edition.id,
    editionYear: 2027,
    strategies: ["json_ld_event", "html_fallback"],
    refreshPolicy: "daily",
    enabled: true,
    parserKey: "json_ld_event+html_fallback",
    cadenceSeconds: 86400,
    configurationBackfilledAt: new Date(),
  };
  await db.festivalSource.createMany({
    data: [
      { ...configured, url: sourceOrigin + "/primary" },
      { ...configured, url: sourceOrigin + "/dates" },
      { ...configured, url: sourceOrigin + "/failing" },
      { ...configured, url: sourceOrigin + "/disabled", enabled: false },
      { ...configured, url: sourceOrigin + "/archived", editionId: archive.id, editionYear: 2026 },
    ],
  });
  sourceServer.listen(3250, "127.0.0.1");
  await once(sourceServer, "listening");
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(port)], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: "admin-integration-secret-at-least-32",
      APP_URL: origin,
      SUBMISSION_HASH_SALT: "integration-submission-salt",
      ADMIN_EMAILS: "viewer@example.test,editor@example.test,admin@example.test",
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=./tests/support/mock-spotify-artist.mjs"]
        .filter(Boolean)
        .join(" "),
      SPOTIFY_CLIENT_ID: "integration-spotify-client",
      SPOTIFY_CLIENT_SECRET: "integration-spotify-secret",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if ((await fetch(origin)).status < 500) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Integration server did not start");
});
test.after(async () => {
  if (app?.exitCode === null) {
    app.kill("SIGTERM");
    await once(app, "exit");
  }
  sourceServer.close();
  await once(sourceServer, "close");
  await db.$disconnect();
});

async function operator(args, body, env) {
  const child = spawn(process.execPath, ["scripts/admin-operator.mjs", ...args], {
    env: {
      ...process.env,
      APP_URL: origin,
      PORT: String(port),
      DEPLOYED_COMMIT: "development",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

async function checkProposalDecisions(t) {
  const cases = [
    {
      slug: "rock-en-seine",
      url: "https://www.rockenseine.com/",
      fixture: "rock-en-seine/hiatus.html",
      parserVersion: "rock-en-seine-hiatus-v1",
      route: "edition-lifecycle",
      stage: stageEditionLifecycle,
      decisions: db.editionLifecycleReviewDecision,
    },
    {
      slug: "hellfest",
      url: "https://hellfest.fr/",
      fixture: "hellfest/offer-cards.html",
      route: "ticket-offers",
      stage: stageHellfestOffers,
      decisions: db.ticketOfferReviewDecision,
    },
  ];
  for (const { slug, url, fixture, parserVersion, route, stage, decisions } of cases) {
    const festival = await db.festival.create({
      data: {
        slug,
        officialUrl: url,
        name: "Synthetic " + slug,
        country: "France",
        countryCode: "FR",
      },
    });
    let proposalId;
    t.after(async () => {
      if (proposalId) await decisions.deleteMany({ where: { snapshotId: proposalId } });
      await db.festival.delete({ where: { id: festival.id } });
    });
    const edition = await db.festivalEdition.create({
      data: {
        festivalId: festival.id,
        year: 2027,
        status: "CONFIRMED",
        ticketStatus: "UNKNOWN",
        recordState: "CURRENT",
        completeness: "COMPLETE",
        sourceUpdatedAt: new Date(),
      },
    });
    const proposal = await stage(db, {
      editionId: edition.id,
      parserVersion,
      html: await readFile(new URL(`../fixtures/${fixture}`, import.meta.url), "utf8"),
      requestedUrl: url,
      finalUrl: url,
      status: 200,
      observedAt: new Date().toISOString(),
    });
    proposalId = proposal.id;
    const result = await operator(["POST", `/api/admin/${route}/snapshots/${proposal.id}`], {
      decision: "reject",
      expectedContentHash: proposal.contentHash,
    });
    assert.equal(result.code, 0, result.stdout || result.stderr);
    const stored = await decisions.findUniqueOrThrow({ where: { snapshotId: proposal.id } });
    assert.equal(stored.actorId, OPERATOR_ID);
    assert.equal(stored.decision, "reject");
  }
}

test("the on-host automation administrator can operate without a browser account session", async (t) => {
  const request = ["GET", "/api/admin"];
  const anonymous = new Client();
  assert.equal((await anonymous.json("/api/admin")).status, 403);
  assert.equal((await operator(request)).code, 1);
  assert.equal(
    (
      await anonymous.json("/api/auth/register", "POST", {
        email: OPERATOR_EMAIL.toUpperCase(),
        password: "Unused long test password",
      })
    ).status,
    409,
  );
  assert.equal(
    (await anonymous.json("/api/auth/passkey/register/options", "POST", { email: OPERATOR_EMAIL }))
      .status,
    409,
  );
  assert.equal((await operator(["enable"])).code, 0);
  assert.equal((await operator(["enable"])).code, 0);
  assert.equal((await operator(["enable"], undefined, { NODE_ENV: "production" })).code, 1);
  assert.equal((await operator(request, undefined, { DEPLOYED_COMMIT: "0".repeat(40) })).code, 1);
  assert.equal(await db.adminAuditEntry.count({ where: { action: "admin.operator.enabled" } }), 1);
  assert.equal((await operator(["GET", "/api/admin/%2e%2e/auth/me"])).code, 1);
  const read = await operator(request);
  assert.equal(read.code, 0, read.stderr);
  assert.ok(Array.isArray(JSON.parse(read.stdout).drafts));
  const page = await operator(["GET", "/admin/corrections"]);
  assert.equal(page.code, 0, page.stderr);
  const write = { action: "festival.refresh", target: "disposable-operator-case" };
  const result = await operator(["POST", "/api/admin/actions"], write);
  assert.equal(result.code, 0, result.stderr);
  const entry = await db.adminAuditEntry.findUniqueOrThrow({
    where: { id: JSON.parse(result.stdout).auditId },
  });
  assert.equal(entry.actorId, OPERATOR_ID);
  assert.equal(entry.actorLabel, OPERATOR_EMAIL);
  await checkProposalDecisions(t);
  assert.equal(await db.session.count({ where: { userId: OPERATOR_ID } }), 0);
  const source = await db.festivalSource.findFirstOrThrow({
    where: { festivalSlug: "wacken-open-air" },
  });
  const selection = await operator(
    ["POST", "/api/admin/importer-recipes"],
    " ".repeat(1_100_000) + JSON.stringify({ operation: "selection", sourceId: source.id }),
  );
  assert.equal(selection.code, 0, selection.stderr);
  assert.equal(JSON.parse(selection.stdout).selection.generation, 0);
  const invalid = Buffer.from('{"action":"festival.refresh","target":"\u00ff"}', "latin1");
  assert.equal((await operator(["POST", "/api/admin/actions"], invalid)).code, 1);
  assert.equal(await db.session.count({ where: { userId: OPERATOR_ID } }), 0);

  const token = newSessionToken();
  const browserToken = newSessionToken();
  const now = new Date();
  await db.session.createMany({
    data: [
      {
        userId: OPERATOR_ID,
        tokenHash: operatorTokenHash(token),
        expiresAt: new Date(+now + 30_000),
      },
      {
        userId: OPERATOR_ID,
        tokenHash: sessionTokenHash(browserToken),
        expiresAt: new Date(+now + 30_000),
      },
    ],
  });
  const client = new Client();
  client.cookies.set(SESSION_COOKIE, token);
  assert.equal((await client.json("/api/admin")).status, 403);
  client.cookies.set(SESSION_COOKIE, browserToken);
  assert.equal((await client.json("/api/auth/me")).status, 401);
  client.cookies.clear();
  client.cookies.set(OPERATOR_COOKIE, token);
  assert.equal((await client.json("/api/auth/me")).status, 401);
  assert.equal((await client.json("/api/admin")).status, 200);
  const eventRequest = {
    operation: "inspectOrganizerEvent",
    event: {
      kind: "recipe",
      notice: "review",
      eventId: "a".repeat(64),
      sourceId: "unknown-source",
      attemptId: randomUUID(),
      candidateId: "unknown-candidate",
    },
  };
  const organizerEventPath = "/api/admin/importer-recipes";
  const unknownEvent = await client.json(organizerEventPath, "POST", eventRequest);
  assert.equal(unknownEvent.status, 409);
  assert.deepEqual(await unknownEvent.json(), { status: "blocked", reason: "eventMismatch" });
  const dateEvent = {
    ...eventRequest.event,
    profile: "dates",
    editionId: "unknown-edition",
    generation: 1,
    captureId: randomUUID(),
    manifestSha256: "b".repeat(64),
  };
  const inspectDates = { operation: "inspectDateEvent", event: dateEvent };
  const approveDates = {
    operation: "approveDateEvent",
    event: dateEvent,
    decisionSha256: "c".repeat(64),
  };
  assert.equal((await anonymous.json(organizerEventPath, "POST", inspectDates)).status, 401);
  assert.equal((await client.json(organizerEventPath, "POST", approveDates)).status, 400);
  for (const body of [inspectDates, { ...approveDates, confirmDateCorrection: true }]) {
    const result = await client.json(organizerEventPath, "POST", body);
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { status: "blocked", reason: "eventMismatch" });
  }
  assert.equal(
    (await client.json(organizerEventPath, "POST", { ...eventRequest, capture: {} })).status,
    400,
  );
  assert.equal(
    (
      await client.json(organizerEventPath, "POST", {
        ...eventRequest,
        event: { ...eventRequest.event, notice: "parser_error" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await client.json(organizerEventPath, "POST", eventRequest, {
        origin: "https://foreign.test",
      })
    ).status,
    403,
  );
  assert.equal(
    (await client.json("/api/admin/actions", "POST", write, { origin: "https://foreign.test" }))
      .status,
    403,
  );
  await db.session.update({
    where: { tokenHash: operatorTokenHash(token) },
    data: { expiresAt: new Date(+now - 1000) },
  });
  assert.equal((await client.json("/api/admin")).status, 403);
  await db.session.update({
    where: { tokenHash: operatorTokenHash(token) },
    data: { expiresAt: new Date(+now + 30_000) },
  });
  assert.equal((await operator(["disable"])).code, 0);
  assert.equal(await db.session.count({ where: { userId: OPERATOR_ID } }), 0);
  assert.equal((await client.json("/api/admin")).status, 403);
  assert.equal((await operator(request)).code, 1);
  assert.equal(await db.adminAuditEntry.count({ where: { action: "admin.operator.disabled" } }), 1);
});

test("persisted admin drafts, decisions, conflicts, authorization and audit invariants", async () => {
  const anonymous = new Client();
  assert.equal((await anonymous.json("/api/admin")).status, 403);
  assert.equal((await anonymous.json("/api/admin", "POST", {})).status, 403);
  assert.equal(
    (await anonymous.json("/api/admin/changes/missing", "POST", { decision: "approve" })).status,
    403,
  );
  assert.equal(
    (await anonymous.json("/api/admin/drafts/missing", "PATCH", { values: { city: "x" } })).status,
    403,
  );
  assert.equal((await anonymous.json("/api/admin/drafts/missing", "DELETE")).status, 403);
  assert.equal((await anonymous.json("/api/admin/refresh/wacken-open-air", "POST")).status, 403);
  assert.equal(
    (
      await anonymous.json("/api/submissions", "POST", {
        name: "  New   Metal Fest ",
        year: 2028,
        officialUrl: "https://WWW.Example.test/festival#tickets",
        notes: "Official source",
        website: "",
      })
    ).status,
    201,
  );
  const persistedSubmission = await db.festivalSubmission.findFirstOrThrow({
    include: { audit: true },
  });
  assert.equal(persistedSubmission.name, "New Metal Fest");
  assert.equal(persistedSubmission.officialUrl, "https://www.example.test/festival");
  assert.equal(persistedSubmission.notes, "Official source");
  assert.ok(persistedSubmission.publicReference.length >= 20);
  assert.equal(persistedSubmission.audit[0].action, "SUBMITTED");
  const duplicate = await anonymous.json("/api/submissions", "POST", {
    name: "new metal fest",
    year: 2028,
    officialUrl: "https://example.test/other",
    notes: "duplicate",
    website: "",
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).reference, persistedSubmission.publicReference);
  assert.equal(await db.festivalSubmission.count(), 1);
  assert.equal(
    (
      await anonymous.json("/api/submissions", "POST", {
        name: "Bot",
        year: 2028,
        officialUrl: "https://bot.test",
        website: "filled",
      })
    ).status,
    400,
  );
  const nonAdmin = new Client();
  assert.equal(
    (
      await nonAdmin.json("/api/auth/register", "POST", {
        email: "viewer@example.test",
        password: "correct horse battery staple",
      })
    ).status,
    201,
  );
  assert.equal((await nonAdmin.json("/api/admin")).status, 403);
  assert.equal(
    (
      await nonAdmin.json("/api/admin", "POST", {
        resourceKind: "festival",
        resourceKey: "denied",
        baseRevision: 0,
        values: { city: "denied" },
      })
    ).status,
    403,
  );
  assert.equal((await nonAdmin.json("/api/admin/refresh/wacken-open-air", "POST")).status, 403);
  assert.equal((await nonAdmin.json("/api/admin/parser-runs/missing/log")).status, 403);
  assert.equal((await anonymous.json("/api/admin/parser-runs/missing/log")).status, 403);

  const editor = new Client();
  assert.equal(
    (
      await editor.json("/api/auth/register", "POST", {
        email: "editor@example.test",
        password: "correct horse battery staple",
      })
    ).status,
    201,
  );
  await db.user.update({ where: { email: "editor@example.test" }, data: { role: "EDITOR" } });
  assert.equal((await editor.json("/api/admin")).status, 200);
  assert.equal(
    (
      await editor.json("/api/admin", "POST", {
        resourceKind: "link",
        resourceKey: "editor-draft",
        baseRevision: 0,
        values: { officialUrl: "https://editor.example.test" },
      })
    ).status,
    201,
  );
  assert.equal((await editor.json("/api/admin/refresh/wacken-open-air", "POST")).status, 403);
  const admin = new Client();
  assert.equal(
    (
      await admin.json("/api/auth/register", "POST", {
        email: "admin@example.test",
        password: "correct horse battery staple",
      })
    ).status,
    201,
  );
  await db.user.update({ where: { email: "admin@example.test" }, data: { role: "ADMIN" } });
  const beforeForgedDrafts = await db.adminDraft.count();
  const beforeForgedAudit = await db.adminAuditEntry.count();
  assert.equal(
    (
      await admin.json(
        "/api/admin",
        "POST",
        {
          resourceKind: "festival",
          resourceKey: "forged",
          baseRevision: 0,
          values: { city: "forged" },
        },
        { origin: "https://foreign.example" },
      )
    ).status,
    403,
  );
  assert.equal(await db.adminDraft.count(), beforeForgedDrafts);
  assert.equal(await db.adminAuditEntry.count(), beforeForgedAudit);
  const malformedDraft = await admin.json("/api/admin", "POST", {
    resourceKind: "festival",
    resourceKey: "wacken-open-air",
    baseRevision: 0,
    values: ["not a field map"],
  });
  assert.equal(malformedDraft.status, 409);
  assert.equal((await malformedDraft.json()).error, "Invalid draft");
  assert.equal(await db.adminDraft.count(), beforeForgedDrafts);
  assert.equal(await db.adminChange.count({ where: { resourceKey: "wacken-open-air" } }), 0);
  assert.equal(await db.adminAuditEntry.count(), beforeForgedAudit);

  const draftResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "festival",
    resourceKey: "wacken-open-air",
    baseRevision: 0,
    values: { city: "Wacken Preview", status: "confirmed" },
  });
  assert.equal(draftResponse.status, 201);
  const draft = await draftResponse.json();
  assert.equal(
    (
      await admin.json(`/api/admin/drafts/${draft.id}`, "PATCH", {
        values: { city: "Wacken Preview", status: "confirmed", country: "Germany" },
      })
    ).status,
    200,
  );
  assert.equal(await db.adminChange.count({ where: { draftId: draft.id } }), 3);
  const city = await db.adminChange.findFirstOrThrow({
    where: { draftId: draft.id, field: "city" },
  });
  const cityApproval = await admin.json(`/api/admin/changes/${city.id}`, "POST", {
    decision: "approve",
  });
  assert.equal(cityApproval.status, 200, await cityApproval.text());
  assert.deepEqual(
    (
      await db.adminResourceState.findUniqueOrThrow({
        where: {
          resourceKind_resourceKey: { resourceKind: "FESTIVAL", resourceKey: "wacken-open-air" },
        },
      })
    ).values,
    { city: "Wacken Preview" },
  );
  assert.equal(
    (
      await admin.json("/api/admin", "POST", {
        resourceKind: "festival",
        resourceKey: "wacken-open-air",
        baseRevision: 0,
        values: { city: "stale" },
      })
    ).status,
    409,
  );
  const status = await db.adminChange.findFirstOrThrow({
    where: { draftId: draft.id, field: "status" },
  });
  assert.equal(
    (await admin.json(`/api/admin/changes/${status.id}`, "POST", { decision: "reject" })).status,
    200,
  );
  assert.equal(
    (
      await db.adminResourceState.findUniqueOrThrow({
        where: {
          resourceKind_resourceKey: { resourceKind: "FESTIVAL", resourceKey: "wacken-open-air" },
        },
      })
    ).values.city,
    "Wacken Preview",
  );
  assert.equal(
    (await db.festival.findUniqueOrThrow({ where: { slug: "wacken-open-air" } })).city,
    "Wacken Preview",
  );
  assert.ok(await db.catalogPublication.findUnique({ where: { sourceId: `admin:${city.id}` } }));

  const lineupDraftResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "festival",
    resourceKey: "wacken-open-air",
    baseRevision: 1,
    values: { headliners: "Integration Headliner" },
  });
  assert.equal(lineupDraftResponse.status, 201);
  const lineupDraft = await lineupDraftResponse.json();
  const lineupChange = await db.adminChange.findFirstOrThrow({
    where: { draftId: lineupDraft.id, field: "headliners" },
  });
  assert.equal(
    (await admin.json(`/api/admin/changes/${lineupChange.id}`, "POST", { decision: "approve" }))
      .status,
    200,
  );
  const lineupPublication = await db.catalogPublication.findUniqueOrThrow({
    where: { sourceId: `admin:${lineupChange.id}` },
  });
  assert.equal(lineupPublication.lineupChanged, true);
  assert.equal(
    (
      await db.catalogPlaylistRefresh.findUniqueOrThrow({
        where: { publicationId: lineupPublication.id },
      })
    ).status,
    "PENDING",
  );
  const publishedHeadliners = await db.lineupEntry.findMany({
    where: {
      edition: { festival: { slug: "wacken-open-air" }, recordState: "CURRENT" },
      billing: "HEADLINER",
    },
    include: { artist: true },
  });
  assert.deepEqual(
    publishedHeadliners.map(({ artist }) => artist.name),
    ["Integration Headliner"],
  );

  const artistSlug = "integration-headliner";
  const originalArtist = await db.artist.findUniqueOrThrow({ where: { slug: artistSlug } });
  const editionId = publishedHeadliners[0].editionId;
  for (const [start, artistId] of [
    ["12:00", originalArtist.id],
    ["18:00", null],
  ]) {
    const slot = {
      editionId,
      date: new Date("2027-07-28T00:00:00Z"),
      stage: "Integration Stage",
      start,
      artistName: originalArtist.name,
    };
    await db.timetablePerformance.upsert({
      where: { editionId_date_stage_start_artistName: slot },
      create: { ...slot, artistId },
      update: { artistId },
    });
  }
  const artistName = "Integration Headliner Revised";
  const officialSite = "https://artist.example.test/";
  const queueArtist = () =>
    admin.json("/api/admin", "POST", {
      resourceKind: "artist",
      resourceKey: artistSlug,
      baseRevision: 0,
      values: { canonicalName: artistName, officialUrl: officialSite },
    });
  const artistResponse = await queueArtist();
  assert.equal(artistResponse.status, 201);
  const artistDraft = await artistResponse.json();
  const artistChanges = await db.adminChange.findMany({
    where: { draftId: artistDraft.id },
    orderBy: { field: "asc" },
  });
  assert.deepEqual(
    artistChanges.map(({ beforeValue }) => beforeValue),
    ["Integration Headliner", null],
  );
  const decideArtist = (id, decision = "approve") =>
    admin.json(`/api/admin/changes/${id}`, "POST", { decision });

  // A concurrent canonical edit outside the admin revision counters must not be overwritten.
  await db.artist.update({
    where: { id: originalArtist.id },
    data: { name: "Integration Independent Edit" },
  });
  async function assertCanonicalConflict(change) {
    const response = await decideArtist(change.id);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).status, "CONFLICT");
    const stored = await db.adminChange.findUniqueOrThrow({ where: { id: change.id } });
    assert.equal(stored.status, "CONFLICT");
    assert.ok(stored.decidedById);
    assert.ok(stored.decidedAt);
    const audit = await db.adminAuditEntry.findMany({
      where: { action: "CHANGE_CONFLICT", metadata: { path: ["changeId"], equals: change.id } },
    });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.reason, "CANONICAL_STATE_CHANGED");
  }
  await assertCanonicalConflict(artistChanges[0]);
  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: artistDraft.id } })).status,
    "QUEUED",
  );
  assert.equal((await decideArtist(artistChanges[1].id, "reject")).status, 200);
  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: artistDraft.id } })).status,
    "CONFLICT",
  );
  assert.equal(
    await db.adminResourceState.count({
      where: { resourceKind: "ARTIST", resourceKey: artistSlug },
    }),
    0,
  );
  assert.equal(
    (await db.artist.findUniqueOrThrow({ where: { slug: artistSlug } })).name,
    "Integration Independent Edit",
  );
  await db.artist.update({ where: { id: originalArtist.id }, data: { name: originalArtist.name } });

  // Claiming the proposed name as another artist's alias while review is
  // pending must produce a durable conflict without renaming either artist.
  const nameClaimResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "artist",
    resourceKey: artistSlug,
    baseRevision: 0,
    values: { canonicalName: artistName },
  });
  assert.equal(nameClaimResponse.status, 201);
  const nameClaimDraft = await nameClaimResponse.json();
  const nameClaim = await db.adminChange.findFirstOrThrow({
    where: { draftId: nameClaimDraft.id },
  });
  const otherArtist = await db.artist.upsert({
    where: { slug: "integration-artist-name-claim" },
    create: {
      slug: "integration-artist-name-claim",
      name: "Integration Alias Holder",
      identityState: "UNRESOLVED",
      aliases: [artistName],
      genres: [],
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
    update: { aliases: [artistName] },
  });
  try {
    await assertCanonicalConflict(nameClaim);
    assert.equal(
      (await db.adminDraft.findUniqueOrThrow({ where: { id: nameClaimDraft.id } })).status,
      "CONFLICT",
    );
    assert.equal(
      await db.adminResourceState.count({
        where: { resourceKind: "ARTIST", resourceKey: artistSlug },
      }),
      0,
    );
    assert.equal(
      (await db.artist.findUniqueOrThrow({ where: { slug: artistSlug } })).name,
      originalArtist.name,
    );
    assert.deepEqual(
      (await db.artist.findUniqueOrThrow({ where: { id: otherArtist.id } })).aliases,
      [artistName],
    );
    const alreadyClaimed = await admin.json("/api/admin", "POST", {
      resourceKind: "artist",
      resourceKey: artistSlug,
      baseRevision: 0,
      values: { canonicalName: artistName },
    });
    assert.equal(alreadyClaimed.status, 409);
    assert.equal(
      (await alreadyClaimed.json()).error,
      "The name belongs to another artist identity",
    );
  } finally {
    await db.artist.delete({ where: { id: otherArtist.id } });
  }

  const linkClaimResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "artist",
    resourceKey: artistSlug,
    baseRevision: 0,
    values: { officialUrl: officialSite },
  });
  assert.equal(linkClaimResponse.status, 201);
  const linkClaimDraft = await linkClaimResponse.json();
  const linkClaim = await db.adminChange.findFirstOrThrow({
    where: { draftId: linkClaimDraft.id },
  });
  const providerLink = await db.artistLink.create({
    data: {
      artistId: originalArtist.id,
      label: "Provider profile",
      source: "provider",
      url: officialSite,
      verified: true,
    },
  });
  try {
    await assertCanonicalConflict(linkClaim);
    assert.equal(
      (await db.adminDraft.findUniqueOrThrow({ where: { id: linkClaimDraft.id } })).status,
      "CONFLICT",
    );
    assert.deepEqual(await db.artistLink.findMany({ where: { artistId: originalArtist.id } }), [
      providerLink,
    ]);
    assert.equal(await db.artistProvenance.count({ where: { artistId: originalArtist.id } }), 0);
    assert.equal(
      await db.adminResourceState.count({
        where: { resourceKind: "ARTIST", resourceKey: artistSlug },
      }),
      0,
    );
    const alreadyClaimed = await queueArtist();
    assert.equal(alreadyClaimed.status, 409);
    assert.equal(
      (await alreadyClaimed.json()).error,
      "This URL already belongs to a different artist link",
    );
  } finally {
    await db.artistLink.delete({ where: { id: providerLink.id } });
  }

  const resubmittedArtist = await queueArtist();
  assert.equal(resubmittedArtist.status, 201);
  const { id: resubmittedArtistId } = await resubmittedArtist.json();
  const correctedArtistChanges = await db.adminChange.findMany({
    where: { draftId: resubmittedArtistId },
    orderBy: { field: "asc" },
  });
  for (const change of correctedArtistChanges) {
    const response = await decideArtist(change.id);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).artistPublication, "published");
  }
  const canonicalArtist = await db.artist.findUniqueOrThrow({
    where: { slug: artistSlug },
    include: { links: true, provenance: true },
  });
  assert.equal(canonicalArtist.id, originalArtist.id);
  assert.equal(canonicalArtist.name, artistName);
  assert.ok(canonicalArtist.aliases.includes(originalArtist.name));
  assert.equal(canonicalArtist.links[0].url, officialSite);
  assert.equal(canonicalArtist.provenance[0].url, officialSite);
  const publishedCatalog = await readCatalog({ database: db });
  const scheduled = publishedCatalog.festivals
    .find(({ slug }) => slug === "wacken-open-air")
    .timetable.filter(({ stage }) => stage === "Integration Stage");
  assert.deepEqual(
    scheduled.map(({ artist }) => artist),
    [artistName, artistName],
  );
  assert.equal(
    await db.timetablePerformance.count({
      where: { editionId, artistName: originalArtist.name, stage: "Integration Stage" },
    }),
    2,
  );

  const publicArtist = await anonymous.json(`/artists/${artistSlug}/`);
  assert.equal(publicArtist.status, 200);
  const artistHtml = await publicArtist.text();
  assert.match(artistHtml, /Integration Headliner Revised/);
  assert.match(artistHtml, /https:\/\/artist\.example\.test\//);

  const noopResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "artist",
    resourceKey: artistSlug,
    baseRevision: 2,
    values: { officialUrl: officialSite },
  });
  assert.equal(noopResponse.status, 201);
  const noopDraft = await noopResponse.json();
  const noop = await db.adminChange.findFirstOrThrow({ where: { draftId: noopDraft.id } });
  assert.equal((await (await decideArtist(noop.id)).json()).artistPublication, "unchanged");
  assert.equal(await db.artistProvenance.count({ where: { artistId: originalArtist.id } }), 1);
  const socialUrl = "https://www.instagram.com/synthetic-artist/";
  const evidenceUrl = "https://artist.example.test/official-links/";
  const observedAt = "2026-01-01T00:00:00Z";
  const candidate = await db.artistLink.create({
    data: {
      artistId: originalArtist.id,
      url: socialUrl,
      label: "Social profile",
      source: "musicbrainz",
      position: 1,
    },
  });
  const saveSocial = (proof, baseRevision = 3) =>
    admin.json("/api/admin", "POST", {
      resourceKind: "artist",
      resourceKey: artistSlug,
      baseRevision,
      values: { socialProfile: proof },
    });
  const proof = { url: socialUrl, sourceUrl: evidenceUrl, observedAt };
  assert.equal(
    (await saveSocial({ ...proof, sourceUrl: "https://other.example.test/" })).status,
    409,
  );
  assert.equal(
    (await saveSocial({ ...proof, sourceUrl: evidenceUrl + "?secret=test" })).status,
    409,
  );
  assert.equal((await saveSocial({ ...proof, url: socialUrl + "wrong-identity" })).status, 409);
  const socialResponse = await saveSocial(proof);
  assert.equal(socialResponse.status, 201, await socialResponse.clone().text());
  const savedSocial = await socialResponse.json();
  const socialChange = await db.adminChange.findFirstOrThrow({
    where: { draftId: savedSocial.id },
  });
  const getCandidate = () => db.artistLink.findUniqueOrThrow({ where: { id: candidate.id } });
  assert.equal((await getCandidate()).verified, false);
  const officialLinkId = canonicalArtist.links[0].id;
  await db.artistLink.update({
    where: { id: officialLinkId },
    data: { url: "https://artist.example.test/new/" },
  });
  assert.equal((await decideArtist(socialChange.id)).status, 409);
  assert.equal((await getCandidate()).verified, false);
  await db.artistLink.update({ where: { id: officialLinkId }, data: { url: officialSite } });
  const approvedSocial = await decideArtist(socialChange.id);
  assert.equal(approvedSocial.status, 200);
  assert.equal((await approvedSocial.json()).artistPublication, "published");
  assert.equal((await getCandidate()).verified, true);
  const socialProof = await db.artistProvenance.findFirstOrThrow({
    where: {
      artistId: originalArtist.id,
      field: "links",
      source: "official",
      url: evidenceUrl,
    },
  });
  assert.equal(socialProof.checkedAt.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.ok(
    await db.adminAuditEntry.findFirst({
      where: {
        action: "CHANGE_APPROVED",
        resourceKey: artistSlug,
        afterValue: { path: ["sourceUrl"], equals: evidenceUrl },
      },
    }),
  );
  const publishedArtist = await anonymous.json(`/artists/${artistSlug}/`);
  assert.match(
    await publishedArtist.text(),
    /href="https:\/\/www\.instagram\.com\/synthetic-artist\/"/,
  );

  const biography = {
    text: "The integration fixture blends two guitar styles.",
    sourceUrl: "https://artist.example.test/biography/",
    observedAt: "2026-01-02T00:00:00Z",
  };
  const saveBiography = (client, proof, baseRevision = 4) =>
    client.json("/api/admin", "POST", {
      resourceKind: "artist",
      resourceKey: artistSlug,
      baseRevision,
      values: { biography: proof },
    });
  const getArtist = () => db.artist.findUniqueOrThrow({ where: { id: originalArtist.id } });
  assert.equal((await saveBiography(anonymous, biography)).status, 403);
  assert.equal(
    (await saveBiography(admin, { ...biography, sourceUrl: "https://unrelated.example.test/" }))
      .status,
    409,
  );
  assert.equal(
    (await saveBiography(admin, { ...biography, observedAt: "2099-01-01T00:00:00Z" })).status,
    409,
  );
  const queuedBiography = await saveBiography(admin, biography);
  assert.equal(queuedBiography.status, 201, await queuedBiography.clone().text());
  const biographyDraft = await queuedBiography.json();
  const biographyChange = await db.adminChange.findFirstOrThrow({
    where: { draftId: biographyDraft.id },
  });
  assert.equal((await getArtist()).biography, null);
  assert.doesNotMatch(
    await (await anonymous.json(`/artists/${artistSlug}/`)).text(),
    /blends two guitar styles/,
  );
  await db.artist.update({
    where: { id: originalArtist.id },
    data: { biography: "Previously reviewed biography" },
  });
  assert.equal((await decideArtist(biographyChange.id)).status, 409);
  assert.equal((await getArtist()).biography, "Previously reviewed biography");
  await db.artist.update({ where: { id: originalArtist.id }, data: { biography: null } });
  const approvedBiography = await decideArtist(biographyChange.id);
  assert.equal(approvedBiography.status, 200, await approvedBiography.clone().text());
  assert.equal((await approvedBiography.json()).artistPublication, "published");
  assert.equal((await getArtist()).biography, biography.text);
  const publicBiography = await (await anonymous.json(`/artists/${artistSlug}/`)).text();
  assert.match(publicBiography, /blends two guitar styles/);
  assert.match(publicBiography, /href="https:\/\/artist\.example\.test\/biography\/"/);
  assert.equal(
    (await saveBiography(admin, { ...biography, text: "Stale edit", observedAt }, 5)).status,
    409,
  );
  const noopBiography = await saveBiography(admin, biography, 5);
  assert.equal(noopBiography.status, 201, await noopBiography.clone().text());
  const noopBiographyDraft = await noopBiography.json();
  const noopBiographyChange = await db.adminChange.findFirstOrThrow({
    where: { draftId: noopBiographyDraft.id },
  });
  assert.equal(
    (await (await decideArtist(noopBiographyChange.id)).json()).artistPublication,
    "unchanged",
  );
  assert.equal(
    await db.artistProvenance.count({ where: { artistId: originalArtist.id, field: "biography" } }),
    1,
  );

  const rejectedResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "artist",
    resourceKey: artistSlug,
    baseRevision: 6,
    values: { canonicalName: "Unpublished Name" },
  });
  assert.equal(rejectedResponse.status, 201);
  const rejectedDraft = await rejectedResponse.json();
  const rejected = await db.adminChange.findFirstOrThrow({ where: { draftId: rejectedDraft.id } });
  assert.equal((await decideArtist(rejected.id, "reject")).status, 200);
  assert.equal(
    (await db.artist.findUniqueOrThrow({ where: { slug: artistSlug } })).name,
    artistName,
  );

  // A rejection does not change the live revision and must not prevent a
  // corrected proposal from using that same base. Keep the old audit record.
  const submitArtistCorrection = (canonicalName) =>
    admin.json("/api/admin", "POST", {
      resourceKind: "artist",
      resourceKey: artistSlug,
      baseRevision: 6,
      values: { canonicalName },
    });
  const correctionResponse = await submitArtistCorrection("Integration Reviewer Correction");
  assert.equal(correctionResponse.status, 201);
  const correction = await correctionResponse.json();
  assert.ok(correction.revision > rejectedDraft.revision);
  assert.equal(correction.baseRevision, rejectedDraft.baseRevision);
  const competingResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "artist",
    resourceKey: artistSlug,
    baseRevision: correction.baseRevision,
    values: {
      canonicalName: "Integration Competing Correction",
      officialUrl: "https://competing.example.test/",
    },
  });
  assert.equal(competingResponse.status, 201);
  const competing = await competingResponse.json();
  assert.ok(competing.revision > correction.revision);

  const correctedName = await db.adminChange.findFirstOrThrow({
    where: { draftId: correction.id },
  });
  const competingName = await db.adminChange.findFirstOrThrow({
    where: { draftId: competing.id, field: "canonicalName" },
  });
  assert.equal((await decideArtist(correctedName.id)).status, 200);
  const staleDecision = await decideArtist(competingName.id);
  assert.equal(staleDecision.status, 409);
  assert.equal((await staleDecision.json()).status, "CONFLICT");
  const conflictedChange = await db.adminChange.findUniqueOrThrow({
    where: { id: competingName.id },
  });
  assert.equal(conflictedChange.status, "CONFLICT");
  assert.ok(conflictedChange.decidedById);
  assert.ok(conflictedChange.decidedAt);
  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: competing.id } })).status,
    "QUEUED",
  );
  const competingUrl = await db.adminChange.findFirstOrThrow({
    where: { draftId: competing.id, field: "officialUrl" },
  });
  assert.equal((await decideArtist(competingUrl.id, "reject")).status, 200);
  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: competing.id } })).status,
    "CONFLICT",
  );
  assert.equal((await decideArtist(competingName.id)).status, 409);
  const conflictAudit = await db.adminAuditEntry.findMany({
    where: {
      action: "CHANGE_CONFLICT",
      metadata: { path: ["changeId"], equals: competingName.id },
    },
  });
  assert.equal(conflictAudit.length, 1);
  assert.deepEqual(conflictAudit[0].metadata, {
    changeId: competingName.id,
    baseRevision: correction.baseRevision,
    currentRevision: correction.baseRevision + 1,
  });
  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: rejectedDraft.id } })).status,
    "REJECTED",
  );
  assert.equal(
    (await db.artist.findUniqueOrThrow({ where: { slug: artistSlug } })).name,
    "Integration Reviewer Correction",
  );

  for (const approveFirst of [true, false]) {
    const approvedName = approveFirst ? "Integration Approved First" : "Integration Rejected First";
    const { revision } = await db.adminResourceState.findUniqueOrThrow({
      where: { resourceKind_resourceKey: { resourceKind: "ARTIST", resourceKey: artistSlug } },
      select: { revision: true },
    });
    const mixedResponse = await admin.json("/api/admin", "POST", {
      resourceKind: "artist",
      resourceKey: artistSlug,
      baseRevision: revision,
      values: { canonicalName: approvedName, officialUrl: "https://rejected.example.test/" },
    });
    assert.equal(mixedResponse.status, 201, await mixedResponse.clone().text());
    const mixedDraft = await mixedResponse.json();
    const name = await db.adminChange.findFirstOrThrow({
      where: { draftId: mixedDraft.id, field: "canonicalName" },
    });
    const url = await db.adminChange.findFirstOrThrow({
      where: { draftId: mixedDraft.id, field: "officialUrl" },
    });
    const approve = () => decideArtist(name.id);
    const reject = () => decideArtist(url.id, "reject");
    const [first, second] = approveFirst ? [approve, reject] : [reject, approve];
    assert.equal((await first()).status, 200);
    assert.equal(
      (await db.adminDraft.findUniqueOrThrow({ where: { id: mixedDraft.id } })).status,
      "QUEUED",
    );
    assert.equal((await second()).status, 200);
    assert.equal(
      (await db.adminDraft.findUniqueOrThrow({ where: { id: mixedDraft.id } })).status,
      "PARTIALLY_APPLIED",
    );
    const published = await db.artist.findUniqueOrThrow({
      where: { id: originalArtist.id },
      include: { links: true },
    });
    assert.equal(published.name, approvedName);
    assert.equal(published.links.find(({ id }) => id === officialLinkId)?.url, officialSite);
    assert.ok(!published.links.some(({ url }) => url === "https://rejected.example.test/"));
  }

  const logoBytes = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "#c05040" },
  })
    .png()
    .toBuffer();
  const logoHash = createHash("sha256").update(logoBytes).digest("hex");
  await db.assetBlob.upsert({
    where: { sha256: logoHash },
    create: {
      sha256: logoHash,
      mimeType: "image/png",
      sizeBytes: logoBytes.length,
      bytes: logoBytes,
    },
    update: {},
  });
  const festivalRecord = await db.festival.findUniqueOrThrow({
    where: { slug: "wacken-open-air" },
  });
  await db.festivalLogo.deleteMany({ where: { festivalId: festivalRecord.id } });
  const logoPath = "/api/logos/wacken-open-air.png/";
  assert.equal((await anonymous.json(logoPath)).status, 404);
  const invalidLogo = await admin.json("/api/admin", "POST", {
    resourceKind: "asset",
    resourceKey: "wacken-open-air",
    baseRevision: 0,
    values: { logoUrl: officialSite },
  });
  assert.equal(invalidLogo.status, 409);
  const logoResponse = await admin.json("/api/admin", "POST", {
    resourceKind: "asset",
    resourceKey: "wacken-open-air",
    baseRevision: 0,
    values: { logoAssetHash: logoHash },
  });
  assert.equal(logoResponse.status, 201);
  const logoDraft = await logoResponse.json();
  const logoChange = await db.adminChange.findFirstOrThrow({ where: { draftId: logoDraft.id } });
  assert.equal((await anonymous.json(logoPath)).status, 404);
  const approvedLogo = await decideArtist(logoChange.id);
  assert.equal(approvedLogo.status, 200);
  assert.equal((await approvedLogo.json()).logoPublication, "published");
  const servedLogo = await anonymous.json(logoPath);
  assert.equal(servedLogo.status, 200);
  assert.equal(servedLogo.headers.get("etag"), `"${logoHash}"`);
  assert.deepEqual(Buffer.from(await servedLogo.arrayBuffer()), logoBytes);

  const queueLogo = async (baseRevision) => {
    const response = await admin.json("/api/admin", "POST", {
      resourceKind: "asset",
      resourceKey: "wacken-open-air",
      baseRevision,
      values: { logoAssetHash: logoHash },
    });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    return db.adminChange.findFirstOrThrow({ where: { draftId: id } });
  };
  const noOpLogo = await queueLogo(1);
  assert.equal((await (await decideArtist(noOpLogo.id)).json()).logoPublication, "unchanged");
  const staleLogo = await queueLogo(2);
  await db.festivalLogo.delete({ where: { festivalId: festivalRecord.id } });
  await assertCanonicalConflict(staleLogo);
  assert.equal((await anonymous.json(logoPath)).status, 404);
  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: staleLogo.draftId } })).status,
    "CONFLICT",
  );

  const playlistEdition = await db.festivalEdition.findFirstOrThrow({
    where: { festivalId: festivalRecord.id, recordState: "CURRENT" },
  });
  const playlistKey = `wacken-open-air:${playlistEdition.year}:spotify`;
  const bindingKey = { editionId: playlistEdition.id, provider: "spotify" };
  const managedUrl = "https://open.spotify.com/playlist/Managed000000000000001";
  const reviewedUrl = "https://open.spotify.com/playlist/Reviewed00000000000001";
  const otherUrl = "https://open.spotify.com/playlist/Reviewed00000000000002";
  await db.festivalPlaylist.upsert({
    where: { editionId_provider: bindingKey },
    create: { ...bindingKey, url: managedUrl, artistCount: 3, trackCount: 7 },
    update: { url: managedUrl, artistCount: 3, trackCount: 7 },
  });
  await db.festivalPlaylistLink.deleteMany({ where: bindingKey });
  const pendingProviderJobs = await db.catalogPlaylistRefresh.count();

  async function savePlaylist(key, revision, url) {
    return admin.json("/api/admin", "POST", {
      resourceKind: "playlist",
      resourceKey: key,
      baseRevision: revision,
      values: { url },
    });
  }

  async function queuePlaylist(revision, url) {
    const response = await savePlaylist(playlistKey, revision, url);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    return db.adminChange.findFirstOrThrow({ where: { draftId: id } });
  }

  async function festivalPage() {
    const response = await anonymous.json("/festivals/wacken-open-air/");
    assert.equal(response.status, 200);
    return response.text();
  }

  assert.equal((await savePlaylist("integration-playlist", 0, reviewedUrl)).status, 409);
  assert.equal((await savePlaylist("wacken-open-air:2025:spotify", 0, reviewedUrl)).status, 409);
  assert.equal((await savePlaylist(playlistKey, 0, "https://example.test/playlist")).status, 409);
  const playlistChange = await queuePlaylist(0, otherUrl);
  const updatedDraft = await admin.json(`/api/admin/drafts/${playlistChange.draftId}`, "PATCH", {
    values: { url: reviewedUrl },
  });
  assert.equal(updatedDraft.status, 200);
  const updatedChange = await db.adminChange.findFirstOrThrow({
    where: { draftId: playlistChange.draftId },
  });
  assert.deepEqual(updatedChange.sourceEvidence, {
    kind: "playlist-draft",
    editionId: playlistEdition.id,
    draftId: playlistChange.draftId,
  });
  assert.ok(!(await festivalPage()).includes(reviewedUrl));
  const playlistApproval = await decideArtist(updatedChange.id);
  assert.equal(playlistApproval.status, 200);
  assert.equal((await playlistApproval.json()).playlistPublication, "published");
  assert.ok((await festivalPage()).includes(reviewedUrl));
  assert.equal(
    (await db.festivalPlaylist.findUniqueOrThrow({ where: { editionId_provider: bindingKey } }))
      .url,
    managedUrl,
  );

  const noopPlaylist = await queuePlaylist(1, reviewedUrl);
  assert.equal(
    (await (await decideArtist(noopPlaylist.id)).json()).playlistPublication,
    "unchanged",
  );
  const stalePlaylist = await queuePlaylist(2, null);
  await db.festivalPlaylistLink.update({
    where: { editionId_provider: bindingKey },
    data: { url: otherUrl },
  });
  await assertCanonicalConflict(stalePlaylist);
  assert.ok((await festivalPage()).includes(otherUrl));

  assert.equal(
    (await db.adminDraft.findUniqueOrThrow({ where: { id: stalePlaylist.draftId } })).status,
    "CONFLICT",
  );
  assert.equal(
    (await admin.json(`/api/admin/drafts/${stalePlaylist.draftId}`, "DELETE")).status,
    409,
  );
  const withdrawn = await queuePlaylist(2, reviewedUrl);
  assert.equal((await admin.json(`/api/admin/drafts/${withdrawn.draftId}`, "DELETE")).status, 200);
  const removal = await queuePlaylist(2, null);
  assert.equal((await (await decideArtist(removal.id)).json()).playlistPublication, "removed");
  assert.ok((await festivalPage()).includes(managedUrl));
  assert.equal(await db.catalogPlaylistRefresh.count(), pendingProviderJobs);

  const refreshPath = "/api/admin/refresh/wacken-open-air";
  assert.equal((await admin.json(`${refreshPath}?year=2026`, "POST")).status, 404);
  assert.deepEqual(requests, []);

  const refresh = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(refresh.status, 201);
  const successfulRun = await refresh.json();
  assert.equal(successfulRun.editionYear, 2027);
  assert.equal(successfulRun.status, "PARTIAL");
  assert.equal(successfulRun.checked, 2);
  assert.equal(successfulRun.failed, 1);
  assert.equal(successfulRun.queued, 1);
  assert.deepEqual([...new Set(requests)].sort(), ["/dates", "/failing", "/primary"]);
  datesChanged = true;
  const followup = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(followup.status, 201);
  assert.equal((await followup.json()).queued, 1);
  const observations = await db.adminChange.findMany({
    where: { resourceKey: "wacken-open-air", parserRunId: { not: null } },
  });
  const ticketChange = observations.find(({ field }) => field === "ticketStatus");
  const datesChange = observations.find(({ field }) => field === "startDate");
  assert.equal(observations.length, 2);
  assert.ok(ticketChange && datesChange);
  assert.notEqual(ticketChange.parserRunId, datesChange.parserRunId);
  assert.notEqual(ticketChange.sourceEvidence.refreshId, datesChange.sourceEvidence.refreshId);
  assert.equal(ticketChange.field, "ticketStatus");
  assert.equal(ticketChange.beforeValue, "unknown");
  assert.equal(ticketChange.afterValue, "sold_out");
  assert.equal(ticketChange.sourceEvidence.editionYear, 2027);
  assert.equal(ticketChange.sourceEvidence.evidence[0].sourceUrl, sourceOrigin + "/primary");

  async function publicTicketStatus() {
    const response = await anonymous.json("/festivals/wacken-open-air/");
    assert.equal(response.status, 200);
    const page = await response.text();
    const event = [...page.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
      .map((match) => JSON.parse(match[1]))
      .find((entry) => entry["@type"] === "MusicEvent");
    assert.ok(event);
    assert.equal(event.offers, undefined);
    const ticketStatus = page.match(/data-ticket-status="([^"]+)"/);
    assert.ok(ticketStatus, "The public ticket status must render");
    return ticketStatus[1];
  }
  assert.equal(await publicTicketStatus(), "unknown");

  // Legacy proposals could accidentally publish to a later edition whose prior
  // value happened to match. Even an otherwise valid review cannot bind them.
  const legacyRun = await db.adminParserRun.create({
    data: {
      festivalSlug: "wacken-open-air",
      sourceId: sourceOrigin + "/primary",
      adapter: "json_ld_event",
      status: "SUCCEEDED",
      startedAt: new Date("2026-01-01T10:00:00Z"),
      finishedAt: new Date("2026-01-01T10:01:00Z"),
      log: [],
    },
  });
  const legacyChange = await db.adminChange.create({
    data: {
      resourceKind: "FESTIVAL",
      resourceKey: "wacken-open-air",
      field: "ticketStatus",
      beforeValue: ticketChange.beforeValue,
      afterValue: ticketChange.afterValue,
      baseRevision: ticketChange.baseRevision,
      parserRunId: legacyRun.id,
      sourceEvidence: ticketChange.sourceEvidence.evidence,
    },
  });
  const legacyPath = `/api/admin/changes/${legacyChange.id}`;
  const unbound = await admin.json(legacyPath, "POST", { decision: "approve" });
  assert.equal(unbound.status, 409);
  assert.match(await unbound.text(), /missing its edition binding/);
  assert.equal(
    (await db.adminChange.findUniqueOrThrow({ where: { id: legacyChange.id } })).status,
    "PENDING",
  );
  assert.equal(
    await db.catalogPublication.count({ where: { sourceId: `admin:${legacyChange.id}` } }),
    0,
  );
  assert.equal(await publicTicketStatus(), "unknown");
  assert.equal((await admin.json(legacyPath, "POST", { decision: "reject" })).status, 200);

  const attempts = requests.filter((path) => path === "/failing").length;
  const replay = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(replay.status, 201);
  const repeated = await replay.json();
  assert.equal(repeated.skipped, 1);
  assert.equal(repeated.queued, 0);
  assert.equal(requests.filter((path) => path === "/failing").length, attempts);

  // Normal ingestion may already have applied a reviewed value.
  await db.festivalEdition.update({
    where: { id: datesChange.sourceEvidence.editionId },
    data: { startDate: new Date(`${correctedStartDate}T00:00:00Z`) },
  });
  const approveDates = await admin.json(`/api/admin/changes/${datesChange.id}`, "POST", {
    decision: "approve",
  });
  assert.equal(approveDates.status, 200);
  assert.equal((await approveDates.json()).catalogPublicationId, null);

  const approvePath = `/api/admin/changes/${ticketChange.id}`;
  assert.equal((await admin.json(approvePath, "POST", { decision: "approve" })).status, 200);
  assert.equal((await admin.json(approvePath, "POST", { decision: "approve" })).status, 409);
  assert.equal(await publicTicketStatus(), "sold_out");
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { sourceId: `admin:${ticketChange.id}` },
  });
  assert.deepEqual(publication.fields, ["ticketStatus"]);
  assert.equal(publication.editionYear, 2027);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { publicationId: publication.id } }),
    0,
  );
  originalStartDate = correctedStartDate;
  const afterApproval = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(afterApproval.status, 201);
  assert.equal((await afterApproval.json()).queued, 0);

  const configuredSource = await db.festivalSource.findUniqueOrThrow({
    where: {
      festivalSlug_url: { festivalSlug: "wacken-open-air", url: sourceOrigin + "/primary" },
    },
  });
  await db.festivalSource.updateMany({
    where: { festivalSlug: "wacken-open-air", editionYear: 2027 },
    data: { enabled: false },
  });
  const beforeDisabledRuns = await db.adminParserRun.count();
  assert.equal((await admin.json(refreshPath, "POST")).status, 409);
  assert.equal(await db.adminParserRun.count(), beforeDisabledRuns);
  await db.festivalSource.update({ where: { id: configuredSource.id }, data: { enabled: true } });
  // A current source configuration cannot establish the year of a dateless offer.
  primaryOffersWithoutEdition = true;
  observedTicketsUrl = replacementTicketsUrl;
  const unscopedStock = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(unscopedStock.status, 201);
  const stockRun = await unscopedStock.json();
  assert.equal(stockRun.queued, 0);
  assert.equal(stockRun.status, "PARTIAL");
  const stockLog = await (await admin.json(`/api/admin/parser-runs/${stockRun.id}/log`)).json();
  assert.ok(
    stockLog.log.some(({ reviewReasons }) =>
      reviewReasons?.includes(
        "Ticket availability could not be verified for the selected edition.",
      ),
    ),
  );
  assert.equal(
    await db.adminChange.count({ where: { parserRunId: stockRun.id, field: "ticketStatus" } }),
    0,
  );
  assert.equal(await publicTicketStatus(), "sold_out");
  assert.equal(
    await db.adminChange.count({ where: { parserRunId: stockRun.id, field: "ticketsUrl" } }),
    0,
  );
  assert.ok(
    stockLog.log.some(({ reviewReasons }) =>
      reviewReasons?.includes("Ticket URL could not be verified for the selected edition."),
    ),
  );
  assert.equal(
    (await db.festivalEdition.findUniqueOrThrow({ where: { id: configuredSource.editionId } }))
      .ticketsUrl,
    ticketsUrl,
  );

  // A separate parser can date the page without dating the offer it did not extract.
  primaryHasDatedFallback = true;
  const mixedOffer = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(mixedOffer.status, 201);
  const mixedRun = await mixedOffer.json();
  assert.equal(mixedRun.queued, 0);
  assert.equal(mixedRun.status, "PARTIAL");

  // The same link is eligible once the official event establishes the selected year.
  primaryOffersWithoutEdition = false;
  const scopedLink = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(scopedLink.status, 201);
  const linkRun = await scopedLink.json();
  assert.equal(linkRun.queued, 1);
  const linkChange = await db.adminChange.findFirstOrThrow({
    where: { parserRunId: linkRun.id, field: "ticketsUrl" },
  });
  assert.equal(linkChange.afterValue, replacementTicketsUrl);
  assert.equal(
    (await admin.json(`/api/admin/changes/${linkChange.id}`, "POST", { decision: "approve" }))
      .status,
    200,
  );
  assert.equal(
    (await db.festivalEdition.findUniqueOrThrow({ where: { id: configuredSource.editionId } }))
      .ticketsUrl,
    replacementTicketsUrl,
  );

  // A date from the HTML parser does not establish the edition of a JSON-LD roster.
  primaryOffersWithoutEdition = true;
  includePerformer = true;
  const unscopedLineup = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(unscopedLineup.status, 201);
  const unscopedLineupRun = await unscopedLineup.json();
  assert.equal(unscopedLineupRun.queued, 0);
  assert.equal(unscopedLineupRun.status, "PARTIAL");
  const lineupLog = await (
    await admin.json(`/api/admin/parser-runs/${unscopedLineupRun.id}/log`)
  ).json();
  assert.ok(
    lineupLog.log.some(({ reviewReasons }) =>
      reviewReasons?.includes("Lineup could not be verified for the selected edition."),
    ),
  );

  primaryOffersWithoutEdition = false;
  const scopedLineup = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(scopedLineup.status, 201);
  const scopedLineupRun = await scopedLineup.json();
  assert.equal(scopedLineupRun.queued, 1);
  const scopedLineupChange = await db.adminChange.findFirstOrThrow({
    where: { parserRunId: scopedLineupRun.id, field: "lineup" },
  });
  assert.deepEqual(scopedLineupChange.afterValue, [performer]);
  assert.equal(
    (
      await admin.json(`/api/admin/changes/${scopedLineupChange.id}`, "POST", {
        decision: "approve",
      })
    ).status,
    200,
  );
  assert.match(
    await (await anonymous.json("/festivals/wacken-open-air/")).text(),
    /Example Metal Band/,
  );
  includePerformer = false;

  // A date from the HTML parser does not date a different parser's venue.
  primaryOffersWithoutEdition = true;
  observedCity = "Example Festival City";
  const unscopedCity = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(unscopedCity.status, 201);
  const unscopedCityRun = await unscopedCity.json();
  assert.equal(unscopedCityRun.queued, 0);
  assert.equal(unscopedCityRun.status, "PARTIAL");
  const cityLog = await (
    await admin.json(`/api/admin/parser-runs/${unscopedCityRun.id}/log`)
  ).json();
  assert.ok(
    cityLog.log.some(({ reviewReasons }) =>
      reviewReasons?.includes("City could not be verified for the selected edition."),
    ),
  );

  primaryOffersWithoutEdition = false;
  primaryStartDate = "2027-02-29";
  const invalidDate = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(invalidDate.status, 201);
  const invalidDateRun = await invalidDate.json();
  assert.equal(invalidDateRun.queued, 0);
  const invalidDateLog = await (
    await admin.json(`/api/admin/parser-runs/${invalidDateRun.id}/log`)
  ).json();
  assert.ok(
    invalidDateLog.log.some(({ reviewReasons }) =>
      reviewReasons?.includes("JSON-LD Event contains an invalid start date"),
    ),
  );
  primaryStartDate = undefined;

  includeAnotherEvent = true;
  const ambiguousCity = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(ambiguousCity.status, 201);
  const ambiguousRun = await ambiguousCity.json();
  assert.equal(ambiguousRun.queued, 0);
  assert.equal(ambiguousRun.status, "PARTIAL");
  const ambiguousLog = await (
    await admin.json(`/api/admin/parser-runs/${ambiguousRun.id}/log`)
  ).json();
  assert.ok(
    ambiguousLog.log.some(({ reviewReasons }) =>
      reviewReasons?.some((reason) => reason.includes("Multiple JSON-LD Events")),
    ),
  );
  includeAnotherEvent = false;

  const scopedCity = await admin.json(`${refreshPath}?year=2027`, "POST");
  assert.equal(scopedCity.status, 201);
  const scopedCityRun = await scopedCity.json();
  assert.equal(scopedCityRun.queued, 1);
  const scopedCityChange = await db.adminChange.findFirstOrThrow({
    where: { parserRunId: scopedCityRun.id, field: "city" },
  });
  assert.equal(scopedCityChange.afterValue, observedCity);
  assert.equal(
    (await admin.json(`/api/admin/changes/${scopedCityChange.id}`, "POST", { decision: "approve" }))
      .status,
    200,
  );
  assert.equal(
    (await db.festival.findUniqueOrThrow({ where: { slug: "wacken-open-air" } })).city,
    observedCity,
  );

  primaryFails = true;
  assert.equal((await admin.json(refreshPath, "POST")).status, 502);
  const failedRun = await db.adminParserRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(failedRun.status, "FAILED");
  assert.equal(await publicTicketStatus(), "sold_out");
  const logResponse = await admin.json(`/api/admin/parser-runs/${failedRun.id}/log`);
  assert.equal(logResponse.status, 200);
  const storedLog = await logResponse.json();
  assert.equal(storedLog.id, failedRun.id);
  assert.equal(storedLog.status, "FAILED");
  assert.deepEqual(storedLog.log, failedRun.log);
  assert.equal((await admin.json("/api/admin/parser-runs/missing/log")).status, 404);

  const conflictA = await db.adminChange.create({
    data: {
      resourceKind: "LINK",
      resourceKey: "concurrent",
      field: "url",
      baseRevision: 0,
      beforeValue: null,
      afterValue: "https://a.example",
      sourceEvidence: { test: true },
    },
  });
  const conflictB = await db.adminChange.create({
    data: {
      resourceKind: "LINK",
      resourceKey: "concurrent",
      field: "url",
      baseRevision: 0,
      beforeValue: null,
      afterValue: "https://b.example",
      sourceEvidence: { test: true },
    },
  });
  const results = await Promise.all(
    [conflictA, conflictB].map((change) =>
      admin.json(`/api/admin/changes/${change.id}`, "POST", { decision: "approve" }),
    ),
  );
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
  const published = await db.adminResourceState.findUniqueOrThrow({
    where: { resourceKind_resourceKey: { resourceKind: "LINK", resourceKey: "concurrent" } },
  });
  assert.ok(["https://a.example", "https://b.example"].includes(published.values.url));
  assert.equal(published.revision, 1);

  const audit = await db.adminAuditEntry.findMany({ orderBy: { createdAt: "asc" } });
  assert.ok(audit.some((entry) => entry.action === "DRAFT_UPDATED"));
  assert.ok(audit.some((entry) => entry.action === "DRAFT_DELETED"));
  const approvedAudit = audit.find((entry) => entry.action === "CHANGE_APPROVED");
  assert.equal(approvedAudit.actorLabel, "admin@example.test");
  assert.ok(approvedAudit.evidence);
  await assert.rejects(
    db.adminAuditEntry.update({ where: { id: approvedAudit.id }, data: { action: "TAMPERED" } }),
    /append-only/,
  );
  await assert.rejects(
    db.adminAuditEntry.delete({ where: { id: approvedAudit.id } }),
    /append-only/,
  );
  assert.equal((await admin.json("/api/admin")).status, 200);
  const reviewed = await admin.json(
    `/api/admin/submissions/${persistedSubmission.publicReference}`,
    "POST",
    { decision: "approve", reviewNote: "Official source verified" },
  );
  assert.equal(reviewed.status, 200);
  assert.equal((await reviewed.json()).status, "APPROVED");
  const submissionAudit = await db.festivalSubmissionAudit.findMany({
    where: { submissionId: persistedSubmission.id },
    orderBy: { createdAt: "asc" },
  });
  assert.deepEqual(
    submissionAudit.map((entry) => entry.action),
    ["SUBMITTED", "APPROVED"],
  );
  await assert.rejects(
    db.festivalSubmissionAudit.update({
      where: { id: submissionAudit[1].id },
      data: { action: "TAMPERED" },
    }),
    /append-only/,
  );
});

test("administrator recipe API previews, selects and rolls back an exact fixture revision", async (t) => {
  const path = "/api/admin/importer-recipes";
  const anonymous = new Client();
  const post = (client, body, headers) => client.json(path, "POST", body, headers);
  const admin = new Client();
  const credentials = {
    email: "recipe-api@example.test",
    password: "correct horse battery staple",
  };
  assert.equal((await admin.json("/api/auth/register", "POST", credentials)).status, 201);
  const authUser = await db.user.findUniqueOrThrow({ where: { email: credentials.email } });
  const shadow = { operation: "shadow", sourceId: "missing", revision: 1 };
  const early = {
    operation: "observeEarly",
    requestId: randomUUID(),
    sourceId: "missing",
    editionId: "missing",
    revision: 1,
    generation: 1,
    reason: "Synthetic early observation",
  };
  const event = {
    kind: "recipe",
    notice: "review",
    eventId: "a".repeat(64),
    sourceId: "unknown-source",
    attemptId: randomUUID(),
    candidateId: "unknown-candidate",
  };
  const inspectEvent = { operation: "inspectOrganizerEvent", event };
  const approveEvent = {
    operation: "approveOrganizerEvent",
    event,
    intent: { captureId: "unknown-capture", manifestSha256: "b".repeat(64), name: "Organizer" },
  };
  const supersede = {
    operation: "supersede",
    candidateId: "unknown-candidate",
    intent: {
      sourceId: "unknown-source",
      editionId: "unknown-edition",
      captureId: "unknown-capture",
      manifestSha256: "b".repeat(64),
      attemptPinId: randomUUID(),
      revision: 1,
      generation: 1,
      expectedGeneration: 2,
      reason: "Historical selection was replaced",
    },
  };
  assert.equal((await post(anonymous, shadow)).status, 401);
  assert.equal((await post(anonymous, early, { authorization: "Bearer fixture" })).status, 401);
  assert.equal(
    (await post(anonymous, inspectEvent, { authorization: "Bearer fixture" })).status,
    401,
  );
  assert.equal((await post(anonymous, approveEvent)).status, 401);
  assert.equal((await post(anonymous, supersede, { authorization: "Bearer fixture" })).status, 401);
  for (const role of ["USER", "EDITOR"]) {
    await db.user.update({ where: { id: authUser.id }, data: { role } });
    assert.equal((await post(admin, shadow)).status, 403);
    assert.equal((await post(admin, early)).status, 403);
    assert.equal((await post(admin, inspectEvent)).status, 403);
    assert.equal((await post(admin, approveEvent)).status, 403);
    assert.equal((await post(admin, supersede)).status, 403);
  }
  await db.user.update({ where: { id: authUser.id }, data: { role: "ADMIN" } });
  assert.equal((await post(admin, inspectEvent)).status, 403);
  assert.equal((await post(admin, approveEvent)).status, 403);
  assert.equal(
    (await post(admin, supersede, { origin: "https://foreign.example.test" })).status,
    403,
  );
  assert.equal((await post(admin, supersede)).status, 409);
  assert.equal(
    (await post(admin, { ...supersede, intent: { ...supersede.intent, reason: "" } })).status,
    400,
  );
  assert.equal((await post(admin, shadow, { origin: "https://foreign.example.test" })).status, 403);
  assert.equal((await post(admin, early, { origin: "https://foreign.example.test" })).status, 403);
  assert.equal((await post(admin, { ...early, captures: [] })).status, 400);
  assert.equal((await post(admin, early)).status, 409);
  assert.equal(
    (await post(admin, { ...shadow, url: "https://unregistered.example.test" })).status,
    400,
  );
  assert.equal((await post(admin, shadow)).status, 409);
  const festival = await db.festival.create({
    data: {
      slug: `recipe-api-fixture-${randomUUID()}`,
      name: "Synthetic Recipe API Festival",
      officialUrl: "https://recipe-api.example.test",
      country: "Testland",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          startDate: new Date("2027-07-28T00:00:00.000Z"),
          endDate: new Date("2027-07-31T00:00:00.000Z"),
          sourceUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      },
    },
    include: { editions: true },
  });
  const [edition] = festival.editions;
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId: edition.id,
      editionYear: edition.year,
      url: "https://recipe-api.example.test/edition",
      refreshPolicy: "weekly",
      strategies: ["manual_review"],
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      enabled: false,
    },
  });
  t.after(async () => {
    // Quality runs this HTTP test twice before testing the global capture quota.
    // Remove only this disposable fixture's payloads; leave immutable history in place.
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
  });
  const before = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
  const providerJobsBefore = await db.catalogPlaylistRefresh.count();
  const attemptsBefore = await db.ingestionAttempt.count({ where: { requestedUrl: source.url } });
  const captures = [
    {
      url: source.url,
      format: "html",
      observedAt: "2026-01-01T00:00:00.000Z",
      body: '<div id="year">2027</div><div id="old">First Crew</div><div id="new">Second Crew</div>',
    },
  ];
  for (const [revision, selector] of [
    [1, "#old"],
    [2, "#new"],
  ]) {
    const binding = {
      version: 1,
      bindingId: "fixture",
      revision: 1,
      editionYear: edition.year,
      origin: new URL(source.url).origin,
      entryPath: "/edition",
      documentPaths: ["/edition"],
    };
    const recipe = {
      version: 1,
      recipeId: "fixture",
      revision,
      steps: [
        {
          id: "entry",
          access: { kind: "entry" },
          format: "html",
          edition: { kind: "html", selector: "#year" },
          fields: { organizerName: { kind: "html", selector } },
        },
      ],
    };
    const pair = { binding, recipe, ...(revision === 2 ? { draftRevision: 2 } : {}) };
    if (revision === 2) {
      assert.equal((await post(admin, { operation: "validate", binding, recipe })).status, 422);
    }
    const validated = await post(admin, { operation: "validate", ...pair });
    assert.equal(validated.status, 200);
    assert.deepEqual(await validated.json(), { revision });
    const registration = {
      operation: "register",
      sourceId: source.id,
      editionId: edition.id,
      ...pair,
    };
    assert.equal(
      (await post(admin, registration, { origin: "https://foreign.example.test" })).status,
      403,
    );
    assert.equal((await post(admin, { ...registration, actorId: "forged" })).status, 400);
    assert.equal((await post(admin, registration)).status, 201);
    assert.equal((await post(admin, registration)).status, 409);
  }
  const program = {
    version: 2,
    recipeId: "fixture-program",
    revision: 1,
    engine: "quickjs-wasm-v1",
    source: `function parse(input) {
      return { year: input.editionYear, text: input.documents[0].body.includes("First Crew") };
    }`,
  };
  const savedProgram = await post(admin, {
    operation: "register",
    sourceId: source.id,
    editionId: edition.id,
    draftRevision: 3,
    binding: {
      version: 1,
      bindingId: "fixture",
      revision: 1,
      editionYear: edition.year,
      origin: new URL(source.url).origin,
      entryPath: "/edition",
      documentPaths: ["/edition"],
    },
    recipe: program,
  });
  assert.equal(savedProgram.status, 201);
  const programPreview = { operation: "preview", sourceId: source.id, revision: 3, captures };
  assert.equal((await post(anonymous, programPreview)).status, 401);
  const programResult = await post(admin, programPreview);
  assert.equal(programResult.status, 200);
  assert.deepEqual(await programResult.json(), {
    status: "parsed",
    programSha256: createHash("sha256").update(program.source).digest("hex"),
    value: { year: 2027, text: true },
  });
  const full = {
    ...captures[0],
    body: captures[0].body.padEnd(1_048_576, "\u0001").padEnd(10_485_760),
  };
  const largePreview = { ...programPreview, captures: [full] };
  assert(Buffer.byteLength(JSON.stringify(largePreview)) > 5 * 1024 * 1024);
  const largeResult = await post(admin, largePreview);
  assert.equal(largeResult.status, 200);
  assert.deepEqual((await largeResult.json()).value, { year: 2027, text: true });
  const oversized = {
    ...programPreview,
    captures: [{ ...full, body: full.body.padEnd(10_485_761) }],
  };
  assert.equal((await post(admin, oversized)).status, 413);
  const foreignProgram = { ...captures[0], url: "https://foreign.example.test/edition" };
  assert.equal((await post(admin, { ...programPreview, captures: [foreignProgram] })).status, 422);
  const paths = ["/one", "/two", "/three", "/four"];
  const sequenceOrigin = new URL(source.url).origin;
  const sequence = {
    ...programPreview,
    revision: 4,
    captures: [
      ...captures,
      ...paths.map((path) => ({ ...captures[0], url: sequenceOrigin + path })),
    ],
  };
  const registeredSequence = await post(admin, {
    operation: "register",
    sourceId: source.id,
    editionId: edition.id,
    draftRevision: 4,
    binding: {
      version: 1,
      bindingId: "fixture-sequence",
      revision: 1,
      editionYear: edition.year,
      origin: sequenceOrigin,
      entryPath: "/edition",
      documentPaths: ["/edition"],
      pageSequence: {
        maxPages: sequence.captures.length,
        routes: paths.map((path) => ({ path, format: "html" })),
        discovery: `function parse({documents}) {
          return {next: documents.length > 1 ? [] : ${JSON.stringify(paths)}.map(path => ({parent: 0, path}))};
        }`,
      },
    },
    recipe: {
      ...program,
      recipeId: "fixture-sequence",
      source: "function parse({documents}){return {count:documents.length}}",
      verification: "function parse({documents:d}){return {last:d[d.length-1].url}}",
    },
  });
  assert.equal(registeredSequence.status, 201);
  const replay = await post(admin, sequence);
  assert.equal(replay.status, 200);
  const parsedSequence = await replay.json();
  assert.deepEqual(parsedSequence.value, { count: 5 });
  assert.equal(parsedSequence.verification.value.last, sequenceOrigin + "/four");
  assert.equal((await post(admin, { ...sequence, revision: 3 })).status, 422);
  const reversed = [captures[0], ...sequence.captures.slice(1).reverse()];
  assert.equal((await post(admin, { ...sequence, captures: reversed })).status, 422);
  const readSelection = async () => {
    const response = await post(admin, { operation: "selection", sourceId: source.id });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()).selection;
  };
  assert.deepEqual(await readSelection(), { revision: null, generation: 0 });
  const preview = await post(admin, {
    operation: "preview",
    sourceId: source.id,
    revision: 1,
    captures,
  });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).observations.organizerName.value, "First Crew");
  const comparison = await post(admin, {
    operation: "compare",
    sourceId: source.id,
    revisions: { before: 1, after: 2 },
    input: { mode: "shared", captures },
  });
  assert.equal(comparison.status, 200);
  assert.deepEqual((await comparison.json()).changedFields, ["organizerName"]);
  const selection = {
    operation: "select",
    sourceId: source.id,
    expectedGeneration: 0,
    reason: "Check fixture revision",
    target: { revision: 2, captures },
  };
  const invalid = await post(admin, {
    ...selection,
    target: {
      revision: 2,
      captures: [{ ...captures[0], body: captures[0].body.replace("2027", "2026") }],
    },
  });
  assert.equal(invalid.status, 422);
  assert.deepEqual(await readSelection(), { revision: null, generation: 0 });
  assert.equal((await post(admin, selection)).status, 200);
  assert.equal((await post(admin, selection)).status, 409);
  const receipt = await post(admin, { ...selection, operation: "selectionReceipt" });
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.json()).receipt.revision, 2);
  assert.equal(
    (
      await post(admin, {
        ...selection,
        expectedGeneration: 1,
        reason: "Rollback fixture",
        target: { revision: 1, captures },
      })
    ).status,
    200,
  );
  assert.deepEqual(await readSelection(), { revision: 1, generation: 2 });
  assert.equal(
    (
      await post(admin, {
        ...selection,
        expectedGeneration: 2,
        reason: "Restore fixture to legacy",
        target: null,
      })
    ).status,
    200,
  );
  assert.deepEqual(await readSelection(), { revision: null, generation: 3 });
  assert.equal((await post(admin, { operation: "candidate", candidateId: "missing" })).status, 404);
  assert.deepEqual(
    await (await post(admin, { operation: "identities", artistIds: ["missing"] })).json(),
    [],
  );
  assert.equal(
    (
      await post(admin, {
        operation: "approveOrganizer",
        candidateId: "missing",
        intent: { captureId: "missing", manifestSha256: "a".repeat(64), name: "First Crew" },
      })
    ).status,
    409,
  );
  assert.equal(
    (await post(admin, { operation: "validate", padding: "x".repeat(5 * 1024 * 1024) })).status,
    413,
  );
  const after = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
  assert.deepEqual({ ...after, legacyReviewAfter: before.legacyReviewAfter }, before);
  assert.equal(
    await db.ingestionAttempt.count({ where: { requestedUrl: source.url } }),
    attemptsBefore,
  );
  assert.equal(await db.catalogPlaylistRefresh.count(), providerJobsBefore);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { actorId: authUser.id, action: "importer.recipe.selection.changed" },
    }),
    3,
  );
  assert.equal(
    (
      await post(admin, {
        ...selection,
        expectedGeneration: 3,
        reason: "Stage fixture for review",
      })
    ).status,
    200,
  );
  const scope = { sourceId: source.id, editionId: edition.id };
  const where = { id: source.id };
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      nextRunAt: new Date(Date.now() - 10_000),
    },
  });
  const claim = await claimRecipeSourceLease(db, {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert.ok(claim);
  assert.deepEqual(
    await executeDueRecipe(
      db,
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async (url) => {
        assert.equal(url, source.url);
        return new Response(captures[0].body, {
          headers: { "Content-Type": "text/html; charset=UTF-8" },
        });
      },
    ),
    { status: "reviewPending" },
  );
  const pendingRequest = { operation: "pending", sourceId: source.id };
  const pending = await post(admin, pendingRequest);
  assert.equal(pending.status, 200);
  const { candidates } = await pending.json();
  assert.equal(candidates.length, 1);
  const [{ id: candidateId }] = candidates;
  const readCandidate = { operation: "candidate", candidateId };
  const read = await post(admin, readCandidate);
  assert.equal(read.status, 200);
  const candidate = await read.json();
  assert.equal(candidate.status, "pendingMatch");
  assert.ok(!JSON.stringify(candidate).includes(captures[0].body));
  const approval = {
    operation: "approveOrganizer",
    candidateId,
    intent: {
      captureId: candidate.captureId,
      manifestSha256: candidate.manifestSha256,
      name: "Second Crew",
    },
  };
  assert.equal(
    (
      await post(admin, {
        ...approval,
        intent: { ...approval.intent, name: "Unproven Crew" },
      })
    ).status,
    409,
  );
  const approved = await post(admin, approval);
  assert.equal(approved.status, 200);
  const approvedReceipt = await approved.json();
  assert.equal(approvedReceipt.status, "approved");
  assert.ok(approvedReceipt.publicationId);
  assert.deepEqual(await (await post(admin, approval)).json(), approvedReceipt);
  assert.deepEqual(await (await post(admin, pendingRequest)).json(), { candidates: [] });
  assert.equal((await (await post(admin, readCandidate)).json()).status, "approved");
  await db.festivalSource.update({ where, data: { nextRunAt: new Date(Date.now() - 10_000) } });
  const secondClaim = await claimRecipeSourceLease(db, {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert.ok(secondClaim);
  assert.deepEqual(
    await executeDueRecipe(
      db,
      secondClaim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async () =>
        new Response(captures[0].body, { headers: { "Content-Type": "text/html" } }),
    ),
    { status: "reviewPending" },
  );
  const {
    candidates: [{ id: staleCandidateId }],
  } = await (await post(admin, pendingRequest)).json();
  const readStale = { operation: "candidate", candidateId: staleCandidateId };
  assert.equal((await (await post(admin, readStale)).json()).status, "pendingMatch");
  const changedSelection = await post(admin, {
    ...selection,
    expectedGeneration: 4,
    reason: "Roll back the pending observation",
    target: null,
  });
  assert.equal(changedSelection.status, 200);
  const stale = await (await post(admin, readStale)).json();
  assert.equal(stale.status, "pendingBlocked");
  assert.equal(stale.supersession.expectedGeneration, 5);
  const disposition = {
    operation: "supersede",
    candidateId: staleCandidateId,
    intent: { ...stale.supersession, reason: "Dispose the observation from generation four" },
  };
  assert.equal((await post(admin, { ...disposition, candidateId })).status, 409);
  const closed = await post(admin, disposition);
  assert.equal(closed.status, 200);
  const supersessionReceipt = await closed.json();
  assert.equal(supersessionReceipt.status, "superseded");
  assert.deepEqual(await (await post(admin, disposition)).json(), supersessionReceipt);
  assert.deepEqual(await (await post(admin, pendingRequest)).json(), { candidates: [] });
  assert.equal((await (await post(admin, readStale)).json()).auditId, supersessionReceipt.auditId);
  assert.deepEqual(await (await post(admin, approval)).json(), approvedReceipt);
  assert.equal(await db.catalogPlaylistRefresh.count(), providerJobsBefore);
});

test("protected lineup events approve the due proof only through the automation administrator", async (t) => {
  const path = "/api/admin/importer-recipes";
  const reviewer = new Client();
  const suffix = randomUUID();
  const fixtureOrigin = "https://lineup-review.example.test";
  const entryPath = "/artistes-2027/" + suffix + "/";
  const fixtureUrl = fixtureOrigin + entryPath;
  const fixtureBinding = {
    ...datedLineupFixtureBinding,
    origin: fixtureOrigin,
    entryPath,
    documentPaths: [entryPath],
  };
  const captureHtml = (cards) =>
    datedLineupFixtureHtml(cards).replace(datedLineupFixtureUrl, fixtureUrl);
  const email = `lineup-event-${suffix}@example.test`;
  assert.equal(
    (
      await reviewer.json("/api/auth/register", "POST", {
        email,
        password: "correct horse battery staple",
      })
    ).status,
    201,
  );
  const reviewUser = await db.user.findUniqueOrThrow({ where: { email } });

  assert.equal((await operator(["enable"])).code, 0);
  t.after(async () => assert.equal((await operator(["disable"])).code, 0));
  const command = async (input, code = 0) => {
    const response = await operator(["POST", path], input);
    assert.equal(response.code, code, response.stdout || response.stderr);
    return JSON.parse(response.stdout);
  };
  const festival = await db.festival.create({
    data: {
      slug: "lineup-event-" + suffix,
      name: "Scoped Lineup Event Fixture",
      country: "Switzerland",
      countryCode: "CH",
      officialUrl: fixtureOrigin,
      genres: [],
    },
  });
  const startDate = "2027-08-20";
  const endDate = "2027-08-22";
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      recordState: "CURRENT",
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      completeness: "PARTIAL",
      status: "PARTIAL",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId: edition.id,
      editionYear: edition.year,
      url: fixtureUrl,
      strategies: ["json_ld_event"],
      parserKey: "json_ld_event",
      refreshPolicy: "weekly",
      cadenceSeconds: 604800,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const ownedBodies = { run: { sourceId: source.id } };
  const ownedWork = { publication: { festivalSlug: festival.slug, editionYear: edition.year } };
  t.after(async () => {
    // Keep immutable history and remove this fixture's work before later tests drain shared queues.
    await db.$transaction([
      db.importerRecipeCaptureBody.deleteMany({ where: ownedBodies }),
      db.ingestionNotificationOutbox.deleteMany({ where: ownedWork }),
      db.catalogPlaylistRefresh.deleteMany({ where: ownedWork }),
      db.festivalSource.update({ where: { id: source.id }, data: { enabled: false } }),
      db.festivalEdition.update({ where: { id: edition.id }, data: { recordState: "ARCHIVED" } }),
    ]);
    assert.equal(await db.importerRecipeCaptureBody.count({ where: ownedBodies }), 0);
    assert.equal(await db.ingestionNotificationOutbox.count({ where: ownedWork }), 0);
    assert.equal(await db.catalogPlaylistRefresh.count({ where: ownedWork }), 0);
  });

  const artist = (role, linked = false) =>
    db.artist.create({
      data: {
        slug: role + "-" + suffix,
        name: role + " " + suffix,
        aliases: [],
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        identityState: linked ? "LINKED" : "UNRESOLVED",
        ...(linked && {
          identities: { create: { provider: "spotify", externalId: role + "-" + suffix } },
        }),
      },
    });
  const existing = await artist("existing");
  const addition = await artist("addition", true);
  const replacement = await artist("replacement", true);
  await db.lineupEntry.create({
    data: {
      editionId: edition.id,
      artistId: existing.id,
      billing: "LINEUP",
      status: "ANNOUNCED",
      position: 0,
    },
  });

  const scope = { sourceId: source.id, editionId: edition.id, actorId: OPERATOR_ID };
  const [step] = datedLineupFixtureRecipe.steps;
  await registerRecipeDraft(db, scope, fixtureBinding, {
    ...datedLineupFixtureRecipe,
    steps: [
      { ...step, lineupCardInterval: { ...step.lineupCardInterval, reviewPolicy: "additive" } },
    ],
  });
  const retained = [existing];
  const expanded = [addition, existing];
  const activation = await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise the protected lineup event route",
    target: {
      revision: 1,
      captures: [
        {
          format: "html",
          url: source.url,
          body: captureHtml(retained),
          observedAt: new Date().toISOString(),
        },
      ],
    },
  });
  const run = async (cards) => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const result = await executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => async (target) => {
        assert.equal(target, source.url);
        const response = new Response(captureHtml(cards), {
          headers: { "content-type": "text/html" },
        });
        return Object.defineProperty(response, "url", { value: source.url });
      },
    );
    assert.deepEqual(result, { status: "reviewPending" });
    const outbox = await readRecipeImportEvent(db, claim.pin.attemptId);
    assert(outbox);
    return lineupReviewEvent.parse((await prepareImportEvent(db, outbox)).event);
  };
  const postInspect = (event) => ({ operation: "inspectLineupEvent", event });
  const postApprove = (event, proofSha256) => ({
    operation: "approveLineupEvent",
    event,
    proofSha256,
  });
  const roster = () =>
    db.lineupEntry.findMany({
      where: { editionId: edition.id },
      orderBy: { position: "asc" },
      select: { artistId: true, billing: true, status: true, position: true },
    });
  const publicationCount = () =>
    db.catalogPublication.count({ where: { festivalSlug: festival.slug } });
  const readAudit = (id) => db.adminAuditEntry.findUniqueOrThrow({ where: { id } });

  const unchangedEvent = await run(retained);
  const inspectUnchanged = postInspect(unchangedEvent);
  assert.equal((await new Client().json(path, "POST", inspectUnchanged)).status, 401);
  for (const role of ["EDITOR", "ADMIN"]) {
    await db.user.update({ where: { id: reviewUser.id }, data: { role } });
    assert.equal((await reviewer.json(path, "POST", inspectUnchanged)).status, 403);
    assert.equal(
      (await reviewer.json(path, "POST", postApprove(unchangedEvent, "a".repeat(64)))).status,
      403,
    );
  }
  assert.deepEqual(
    await command(
      {
        ...inspectUnchanged,
        event: { ...unchangedEvent, eventId: "a".repeat(64) },
      },
      3,
    ),
    { status: "blocked", reason: "eventMismatch" },
  );
  assert.equal(
    (await command({ operation: "approveLineupEvent", event: unchangedEvent }, 3)).error,
    "Invalid recipe request.",
  );

  const ready = await command(inspectUnchanged);
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.binding, {
    editionId: edition.id,
    editionYear: edition.year,
    revision: 1,
    generation: activation.generation,
  });
  const { proof } = ready;
  assert.equal(proof.sourceUrl, source.url);
  assert.match(proof.proofSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    [proof.startDate, proof.endDate, proof.creditCount, proof.action, proof.additions],
    [startDate, endDate, 1, "noChanges", []],
  );
  const approveUnchanged = postApprove(unchangedEvent, proof.proofSha256);
  const unchanged = await command(approveUnchanged);
  assert.deepEqual(unchanged, {
    status: "approved",
    auditId: unchanged.auditId,
    publicationId: null,
    decisionSource: "lineupEvent",
  });
  assert.deepEqual(await command(approveUnchanged), unchanged);
  assert.equal(
    (await readAudit(unchanged.auditId)).metadata.lineupEvent.proofSha256,
    proof.proofSha256,
  );
  assert.equal(await publicationCount(), 0);

  const changedEvent = await run(expanded);
  const inspectChanged = postInspect(changedEvent);
  const changedReady = await command(inspectChanged);
  assert.equal(changedReady.status, "ready");
  assert.deepEqual(changedReady.proof.additions, [
    { artistId: addition.id, billingText: addition.name },
  ]);
  assert.equal(changedReady.proof.action, "additions");
  assert.equal(changedReady.proof.creditCount, 2);
  const approveChanged = postApprove(changedEvent, changedReady.proof.proofSha256);

  // The same sealed billing now has a different unique canonical owner.
  await db.artist.update({ where: { id: addition.id }, data: { name: "hidden " + suffix } });
  await db.artist.update({ where: { id: replacement.id }, data: { name: addition.name } });
  assert.deepEqual(await command(approveChanged, 3), {
    status: "blocked",
    reason: "lineupProofChanged",
  });
  assert.equal(await publicationCount(), 0);
  await db.artist.update({ where: { id: replacement.id }, data: { name: replacement.name } });
  await db.artist.update({ where: { id: addition.id }, data: { name: addition.name } });
  const before = await roster();
  const published = await command(approveChanged);
  assert.equal(published.status, "approved");
  assert.equal(published.decisionSource, "lineupEvent");
  assert(published.publicationId);
  assert.deepEqual(await roster(), [
    ...before,
    { artistId: addition.id, billing: "LINEUP", status: "ANNOUNCED", position: 1 },
  ]);
  assert.equal(await publicationCount(), 1);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { publicationId: published.publicationId } }),
    1,
  );
  assert.equal(
    await db.ingestionNotificationOutbox.count({
      where: { publicationId: published.publicationId },
    }),
    1,
  );
  const catalogue = await readCatalog({ database: db });
  const publicEdition = catalogue.festivals.find(({ slug }) => slug === festival.slug);
  assert.ok(publicEdition);
  assert.deepEqual(publicEdition.lineup, [existing.name, addition.name]);
  assert.deepEqual([publicEdition.startDate, publicEdition.endDate], [startDate, endDate]);
  const actualEdition = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  assert.deepEqual(
    [actualEdition.startDate, actualEdition.endDate],
    [edition.startDate, edition.endDate],
  );

  const historicalEvent = await run(expanded);
  const historical = await command(postInspect(historicalEvent));
  const [identity] = await command({ operation: "identities", artistIds: [addition.id] });
  const manual = await reviewer.json(path, "POST", {
    operation: "approveLineup",
    candidateId: historicalEvent.candidateId,
    intent: {
      captureId: historical.proof.captureId,
      manifestSha256: historical.proof.manifestSha256,
      artists: [
        {
          billingText: addition.name,
          artistId: addition.id,
          identitySha256: identity.identitySha256,
        },
        { billingText: existing.name, artistId: existing.id, identitySha256: null },
      ],
    },
  });
  assert.equal(manual.status, 200);
  const oldDecision = await manual.json();
  assert.equal((await readAudit(oldDecision.auditId)).actorId, reviewUser.id);
  assert.deepEqual(await command(postInspect(historicalEvent)), {
    ...oldDecision,
    decisionSource: "administrator",
  });
  assert.deepEqual(await command(postApprove(historicalEvent, historical.proof.proofSha256), 3), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });

  const rejectedEvent = await run(expanded);
  const rejectedInspection = await command(postInspect(rejectedEvent));
  const rejected = await reviewer.json(path, "POST", {
    operation: "reject",
    candidateId: rejectedEvent.candidateId,
    captureId: rejectedInspection.proof.captureId,
    manifestSha256: rejectedInspection.proof.manifestSha256,
    reason: "insufficientEvidence",
  });
  assert.equal(rejected.status, 200);
  assert.equal((await rejected.json()).status, "rejected");
  const obsolete = { status: "blocked", reason: "attemptNotCurrent" };
  assert.deepEqual(await command(postInspect(rejectedEvent), 3), obsolete);
  assert.deepEqual(
    await command(postApprove(rejectedEvent, rejectedInspection.proof.proofSha256), 3),
    obsolete,
  );

  const staleEvent = await run(expanded);
  const staleInspection = await command(postInspect(staleEvent));
  const missingEvent = await run(expanded);
  const missingInspection = await command(postInspect(missingEvent));
  assert.deepEqual(await command(postApprove(staleEvent, staleInspection.proof.proofSha256), 3), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  await db.importerRecipeCaptureBody.deleteMany({
    where: { runId: missingInspection.proof.captureId },
  });
  assert.deepEqual(
    await command(postApprove(missingEvent, missingInspection.proof.proofSha256), 3),
    {
      status: "blocked",
      reason: "replayUnavailable",
    },
  );
  assert.equal(
    await db.adminAuditEntry.count({
      where: {
        target: { in: [missingEvent.candidateId, staleEvent.candidateId] },
        action: "ingestion.recipe.approve-lineup",
      },
    }),
    0,
  );

  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: activation.generation,
    reason: "Roll back the approved fixture selection",
    target: null,
  });
  await db.importerRecipeCaptureBody.deleteMany({ where: ownedBodies });
  assert.equal(await db.importerRecipeCaptureBody.count({ where: ownedBodies }), 0);
  assert.deepEqual(await command(approveChanged), published);
  assert.deepEqual(await command(inspectChanged), published);
  assert.deepEqual(await command(postApprove(changedEvent, "a".repeat(64)), 3), {
    status: "blocked",
    reason: "decisionConflict",
  });
  assert.equal(await publicationCount(), 1);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { target: changedEvent.candidateId, action: "ingestion.recipe.approve-lineup" },
    }),
    1,
  );
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { publicationId: published.publicationId } }),
    1,
  );
  assert.equal(
    await db.ingestionNotificationOutbox.count({
      where: { publicationId: published.publicationId },
    }),
    1,
  );
});

test("reviewed Spotify identities are protected, atomic and replayable", async (t) => {
  assert.equal((await operator(["enable"])).code, 0);
  t.after(async () => assert.equal((await operator(["disable"])).code, 0));
  const editor = new Client();
  assert.equal(
    (
      await editor.json("/api/auth/login", "POST", {
        email: "editor@example.test",
        password: "correct horse battery staple",
      })
    ).status,
    200,
  );

  const sourceUrl = "https://festival.example.test/lineup-2027";
  const festival = await db.festival.create({
    data: {
      slug: "spotify-review-fixture",
      name: "Spotify Review Fixture",
      country: "Germany",
      countryCode: "DE",
      officialUrl: sourceUrl,
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      startDate: new Date("2027-07-01"),
      endDate: new Date("2027-07-03"),
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "PARTIAL",
      sourceUpdatedAt: new Date(),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      url: sourceUrl,
      festivalSlug: festival.slug,
      festivalId: festival.id,
      editionId: edition.id,
      editionYear: edition.year,
      refreshPolicy: "weekly",
      strategies: ["html_fallback"],
      enabled: true,
    },
  });
  const firstPartyRoutes = [
    ["artistWebsite", "https://artist-one.example.test/", "html:a.music"],
    ["artistWebsite", "https://artist-two.example.test/en", "html:footer .spotify"],
    [
      "artistLinktree",
      "https://linktr.ee/artist-three",
      "props.pageProps.account.socialLinks.3.url",
    ],
    [
      "festivalCardYouTube",
      "https://www.youtube.com/watch?v=6JaAFgLYspA",
      "videoDetails.shortDescription",
    ],
  ];
  const fixtures = new Map();
  for (const number of [1, 2, 3, 4, 5, 6, 8]) {
    const artist = await db.artist.create({
      data: {
        slug: `reviewed-spotify-${number}`,
        name: `Reviewed Spotify ${number}`,
        biography: "Existing artist biography",
        identityState: "UNRESOLVED",
        recentSetlists: [],
        freshness: {},
        identities: { create: { provider: "youtube", externalId: `legacy-video-${number}` } },
        links: {
          create: {
            label: "YouTube",
            url: `https://www.youtube.com/@reviewfixture${number}`,
            source: "youtube",
            verified: true,
          },
        },
      },
      include: { identities: true, links: true },
    });
    await db.lineupEntry.create({
      data: { editionId: edition.id, artistId: artist.id, billing: "LINEUP", position: number },
    });
    const [kind, url, locator] = firstPartyRoutes[number - 1] ?? firstPartyRoutes[0];
    const observedAt = new Date(Date.now() - 1000).toISOString();
    const spotifyId = "r".repeat(21) + number;
    const proof = {
      version: 1,
      artistId: artist.id,
      spotifyId,
      festivalCard: {
        sourceId: source.id,
        editionId: edition.id,
        url: sourceUrl,
        contentSha256: createHash("sha256").update(`festival-fixture-${number}`).digest("hex"),
        observedAt,
        billingText: artist.name,
        linkedUrl: url,
      },
      firstParty: {
        kind,
        url,
        spotifyUrl: `https://open.spotify.com/artist/${spotifyId}`,
        contentSha256: createHash("sha256").update(`first-party-fixture-${number}`).digest("hex"),
        observedAt,
        locator,
      },
    };
    const draft = {
      resourceKind: "artist",
      resourceKey: artist.slug,
      baseRevision: 0,
      values: { spotifyIdentity: proof },
    };
    fixtures.set(number, { artist, proof, draft });
  }

  async function stage(draft) {
    const result = await operator(["POST", "/api/admin"], draft);
    assert.equal(result.code, 0, result.stderr);
    return db.adminChange.findFirstOrThrow({ where: { draftId: JSON.parse(result.stdout).id } });
  }

  const approve = (id) => operator(["POST", `/api/admin/changes/${id}`], { decision: "approve" });
  async function effects() {
    return Promise.all([
      db.catalogPublication.count(),
      db.catalogPlaylistRefresh.count(),
      db.festivalPlaylist.count(),
      db.notificationEvent.count(),
      db.notificationDelivery.count(),
    ]);
  }
  const baseline = await effects();

  const first = fixtures.get(1);
  assert.equal((await editor.json("/api/admin", "POST", first.draft)).status, 403);
  const verified = [];
  for (const number of [1, 2, 3, 4]) {
    const { artist, proof, draft } = fixtures.get(number);
    const pending = await stage(draft);
    assert.equal(pending.sourceEvidence.proof.provider.id, proof.spotifyId);
    assert.equal(pending.sourceEvidence.proof.provider.type, "artist");
    assert.equal(
      pending.sourceEvidence.proof.firstParty.contentSha256,
      proof.firstParty.contentSha256,
    );
    assert.match(pending.sourceEvidence.proofSha256, /^[a-f0-9]{64}$/);
    if (number === 1) {
      const denied = await editor.json(`/api/admin/changes/${pending.id}`, "POST", {
        decision: "approve",
      });
      assert.equal(denied.status, 403);
    }
    const missingIdentity = await db.artistIdentity.findUnique({
      where: { artistId_provider: { artistId: artist.id, provider: "spotify" } },
    });
    assert.equal(missingIdentity, null);
    const approved = await approve(pending.id);
    assert.equal(approved.code, 0, approved.stderr);
    const receipt = JSON.parse(approved.stdout);
    const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.auditId } });
    assert.equal(audit.action, "CHANGE_APPROVED");
    assert.equal(audit.actorId, OPERATOR_ID);
    assert.equal(audit.evidence.proofSha256, pending.sourceEvidence.proofSha256);

    const readback = await db.artist.findUniqueOrThrow({
      where: { id: artist.id },
      include: { identities: true, links: true, provenance: true },
    });
    assert.equal(readback.identityState, "LINKED");
    assert.equal(readback.biography, artist.biography);
    assert.deepEqual(
      readback.identities.find(({ provider }) => provider === "youtube"),
      artist.identities[0],
    );
    assert.deepEqual(
      readback.links.find(({ source }) => source === "youtube"),
      artist.links[0],
    );
    assert.equal(
      readback.identities.find(({ provider }) => provider === "spotify").externalId,
      proof.spotifyId,
    );
    assert.deepEqual(
      readback.links
        .filter(({ source }) => source === "spotify")
        .map(({ url, verified }) => [url, verified]),
      [[proof.firstParty.spotifyUrl, true]],
    );
    assert.deepEqual(
      readback.provenance.map(({ field, url }) => [field, url]),
      [["spotifyIdentity", proof.firstParty.url]],
    );
    const replay = await approve(pending.id);
    assert.equal(replay.code, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).auditId, audit.id);
    assert.equal(
      await db.adminAuditEntry.count({ where: { action: audit.action, resourceKey: artist.slug } }),
      1,
    );
    assert.equal(await db.artistProvenance.count({ where: { artistId: artist.id } }), 1);
    verified.push(artist.id);
  }

  const linked = await operator(["POST", "/api/admin/importer-recipes"], {
    operation: "identities",
    artistIds: verified,
  });
  assert.equal(linked.code, 0, linked.stderr);
  assert.deepEqual(
    JSON.parse(linked.stdout)
      .map(({ id }) => id)
      .sort(),
    verified.sort(),
  );

  const stale = structuredClone(fixtures.get(5).draft);
  stale.values.spotifyIdentity.festivalCard.observedAt = "2020-01-01T00:00:00.000Z";
  assert.equal((await operator(["POST", "/api/admin"], stale)).code, 3);
  const unmatched = structuredClone(fixtures.get(5).draft);
  unmatched.values.spotifyIdentity.firstParty.spotifyUrl = first.proof.firstParty.spotifyUrl;
  assert.equal((await operator(["POST", "/api/admin"], unmatched)).code, 3);
  assert.equal((await operator(["POST", "/api/admin"], fixtures.get(8).draft)).code, 3);

  const { artist: conflicting, proof: contested, draft: contestedDraft } = fixtures.get(5);
  const contestedChange = await stage(contestedDraft);
  await db.artistIdentity.create({
    data: {
      artistId: fixtures.get(8).artist.id,
      provider: "spotify",
      externalId: contested.spotifyId,
    },
  });
  assert.equal((await approve(contestedChange.id)).code, 3);
  assert.equal(
    await db.artistIdentity.count({ where: { artistId: conflicting.id, provider: "spotify" } }),
    0,
  );

  const atomic = fixtures.get(6);
  const atomicChange = await stage(atomic.draft);
  await db.adminChange.update({
    where: { id: atomicChange.id },
    data: { beforeValue: { ...atomicChange.beforeValue, previousProof: { unexpected: true } } },
  });
  const invalidStage = await approve(atomicChange.id);
  assert.equal(invalidStage.code, 3);
  assert.match(JSON.parse(invalidStage.stdout).error, /draft audit/i);
  await db.adminChange.update({
    where: { id: atomicChange.id },
    data: { beforeValue: atomicChange.beforeValue },
  });
  await db.$executeRaw`
    ALTER TABLE "AdminAuditEntry" ADD CONSTRAINT "spotify_test_approval_failure"
    CHECK (action <> 'CHANGE_APPROVED' OR "resourceKey" <> 'reviewed-spotify-6')
  `;
  try {
    assert.equal((await approve(atomicChange.id)).code, 3);
    assert.equal(
      await db.artistIdentity.count({ where: { artistId: atomic.artist.id, provider: "spotify" } }),
      0,
    );
    assert.equal(
      await db.artistLink.count({ where: { artistId: atomic.artist.id, source: "spotify" } }),
      0,
    );
    assert.equal(await db.artistProvenance.count({ where: { artistId: atomic.artist.id } }), 0);
    assert.equal(
      (await db.adminChange.findUniqueOrThrow({ where: { id: atomicChange.id } })).status,
      "PENDING",
    );
  } finally {
    await db.$executeRaw`ALTER TABLE "AdminAuditEntry" DROP CONSTRAINT "spotify_test_approval_failure"`;
  }
  const retried = await approve(atomicChange.id);
  assert.equal(retried.code, 0, retried.stderr);
  assert.deepEqual(await effects(), baseline);
});
