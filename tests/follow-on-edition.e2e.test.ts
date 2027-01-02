import { database } from "../lib/database.ts";
import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { POST as sendForm } from "../app/api/submissions/route.ts";
import sitemap from "../app/sitemap.ts";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { decideSubmission } from "../lib/admin-store.ts";
import { issueCalendarKey, readCalendarFeed } from "../lib/calendar-subscription.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { readSharedPlanFestivals } from "../lib/catalog/shared-plan-festivals.ts";
import { db } from "./support/db.ts";
import { decideFestivalRequest } from "../lib/festival-requests/decision.ts";
import { prepareRequestedEdition } from "../lib/festival-requests/next-edition.ts";
import { readOpenRequests } from "../lib/festival-requests/open-requests.ts";
import { prepareFollowOnEdition } from "../lib/ingestion/follow-on-preparation.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { recordChange } from "../lib/notifications.ts";
import { linkSubmissionEdition } from "../lib/submission-edition-link.ts";
import { readFollowOnDraft, reviewFollowOnEdition } from "../lib/submission-follow-on-edition.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";
import { selectProgram } from "./support/program-selection.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.SUBMISSION_HASH_SALT = "synthetic-submission-salt";
test.after(() => db.$disconnect());

const announcement = "Sample Festival returns on 6–9 July 2028.";
const pageUrl = "https://www.sample-festival.example.test/line-up";
const continuationText = "More artists will be announced.";
const page = (statement = "") =>
  `<head><link rel="canonical" href="${pageUrl}"></head><body><p class="dates">1 - 4 July 2027</p>
  <main><h1>Line-up 2027</h1><a href="/acts/opening">Opening Act</a>
  <p class="more">${continuationText}</p><p>${statement}</p></main></body>`;

/** A current 2027 edition with a line-up, a playlist and an official page that a recipe follows. */
async function fixture(t: TestContext) {
  const slug = `follow-on-${randomUUID()}`;
  const admin = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
  const artist = { slug, name: slug, recentSetlists: [], freshness: {} };
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Sample Festival",
      city: "Fixture city",
      country: "Belgium",
      countryCode: "BE",
      officialUrl: new URL("/", pageUrl).href,
      genres: ["rock"],
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-07-01"),
          endDate: new Date("2027-07-04"),
          status: "CONFIRMED",
          ticketStatus: "AVAILABLE",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date("2026-12-01"),
          lineup: {
            create: {
              billing: "LINEUP",
              position: 0,
              artist: { create: { ...artist, identityState: "UNRESOLVED" } },
            },
          },
          playlists: { create: { provider: "spotify", url: `https://playlist.example/${slug}` } },
        },
      },
    },
    include: { editions: true },
  });
  const [{ id: editionId }] = festival.editions;
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId,
      editionYear: 2027,
      url: pageUrl,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86_400,
      nextRunAt: new Date(0),
      configurationBackfilledAt: new Date(),
    },
  });
  // Registered drafts and submission audits are permanent, so the fixture stays in the disposable database.
  t.after(() => db.festivalSource.update({ where: { id: sourceId }, data: { enabled: false } }));
  const scope = { sourceId, editionId, actorId: admin.id };
  const { origin, pathname } = new URL(pageUrl);
  const binding = {
    version: 1,
    bindingId: "follow-on-fixture",
    revision: 1,
    editionYear: 2027,
    origin,
    entryPath: pathname,
    documentPaths: [pathname],
  };
  const recipe = linkedLineupProgram(slug, {
    scope: "main",
    heading: "h1",
    date: ".dates",
    continuation: ".more",
  });
  await selectProgram(db, scope, { binding, recipe }, page(), {
    artistPathPrefix: "/acts/",
    continuationText,
  });
  const observe = (statement: string, day: string) =>
    prepareFollowOnEdition(
      database,
      { sourceId, editionYear: 2027 },
      { url: pageUrl, body: page(statement), observedAt: `${day}T10:00:00.000Z` },
    );
  /** The reviews of this festival, oldest first. The importer writes the slug into its evidence only. */
  const reviews = async () => {
    const rows = await db.festivalSubmission.findMany({
      where: { audit: { some: { detail: { path: ["slug"], equals: slug } } } },
      include: { audit: { orderBy: { createdAt: "asc" } } },
      orderBy: { submittedAt: "asc" },
    });
    return rows.map(({ audit, ...row }) => ({ ...row, draft: readFollowOnDraft(audit)! }));
  };
  const decide = async (decision: "approve" | "reject", actor = admin) => {
    const { publicReference, draft } = (await reviews()).at(-1)!;
    await decideSubmission(publicReference, decision, "", actor);
    return (day: string, actorId = actor.id) =>
      reviewFollowOnEdition(
        databaseOf(db),
        publicReference,
        { action: "publish", draftId: draft.id },
        actorId,
        new Date(`${day}T10:00:00.000Z`),
      );
  };
  const editions = () =>
    db.festivalEdition.findMany({
      where: { festival: { slug } },
      include: { lineup: true, playlists: true, provenance: true },
      orderBy: { year: "asc" },
    });
  const states = async () =>
    (await editions()).map(({ year, recordState }) => `${year} ${recordState}`);
  return {
    slug,
    admin,
    sourceId,
    editionId,
    binding,
    recipe,
    observe,
    reviews,
    decide,
    editions,
    states,
  };
}

test("a festival changes from 2027 to 2028 after the organizer announced the next edition", async (t) => {
  const { slug, sourceId, editionId, binding, recipe, observe, reviews, decide, editions, states } =
    await fixture(t);
  const where = { id: sourceId };

  // Before the festival the native check finds the announcement. The current edition has to stay.
  const claim = await claimRecipeSourceLease(databaseOf(db), {
    sourceId,
    editionId,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(claim);
  await executeDueRecipe(
    databaseOf(db),
    claim,
    { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
    () => async () =>
      new Response(page(announcement), { headers: { "content-type": "text/html" } }),
  );
  await db.operationalState.delete({
    where: { key: "import-event-recipe-" + claim.pin.attemptId },
  });
  const [prepared, ...others] = await reviews();
  assert.equal(others.length, 0);
  const { name, editionYear, officialUrl, notes, status } = prepared;
  assert.deepEqual(
    { name, editionYear, officialUrl, notes, status },
    {
      name: "Sample Festival",
      editionYear: 2028,
      officialUrl: pageUrl,
      notes: announcement,
      status: "PENDING",
    },
  );
  assert.equal(prepared.draft.excerpt, announcement);
  assert.deepEqual(await states(), ["2027 CURRENT"]);
  await observe(announcement, "2027-01-10");
  assert.equal((await reviews()).length, 1);
  const track = await decide("approve");
  const tracked = await track("2027-07-04");
  assert.equal(tracked?.state, "linked");
  assert.deepEqual(await states(), ["2027 CURRENT", "2028 TRACKING"]);
  assert.equal((await db.festivalSource.findUniqueOrThrow({ where })).editionId, editionId);
  await observe(announcement, "2027-07-04");
  assert.equal((await reviews()).length, 1, "nothing to decide before the end");

  // Visitor data that refers to the festival.
  const attendance = { [slug]: "going" };
  const documents = {
    FAVORITES: { favorites: [slug] },
    FESTIVAL_PLANS: { attendance },
    SEASON_ATTENDANCE: { seasonAttendance: { [`2028:${slug}`]: "maybe" } },
  };
  const visitor = await db.user.create({
    data: {
      email: `visitor-${slug}@example.test`,
      emailVerifiedAt: new Date(),
      documents: {
        create: Object.entries(documents).map(([kind, payload]) => ({
          kind: kind as keyof typeof documents,
          payload,
        })),
      },
      notificationPreferences: {
        create: { festivalId: slug, eventType: "TICKETS_ON_SALE", channel: "EMAIL" },
      },
    },
  });
  const calendarKey = (await issueCalendarKey(database, visitor.id))!;
  const calendar = async () =>
    (await readCalendarFeed(database, calendarKey))!.replace(/\r\n /g, "");
  assert.match(await calendar(), /SUMMARY:Sample Festival/);
  const publicLinks = async () =>
    (await sitemap()).flatMap(({ url }) => url.match(`/festivals/${slug}/.*`) ?? []).sort();
  const links = await publicLinks();
  const sharedPlan = await readSharedPlanFestivals(database, [slug]);

  // After the festival the same page asks for the change.
  await observe(announcement, "2027-07-06");
  await observe(announcement, "2027-07-07");
  assert.equal((await reviews()).length, 2);
  const open = await decide("approve");
  const [finished] = await editions();
  await db.festivalSource.update({
    where,
    data: { leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 60_000) },
  });
  await assert.rejects(open("2027-07-08"), { code: "concurrent_change" });
  await db.festivalSource.update({ where, data: { leaseOwner: null, leaseExpiresAt: null } });
  // A cover that is on its way to the playlist holds the edition too, until it ends or its time is over.
  const covers = { key: "playlist-covers:v1:spotify" };
  const sending = (offset: number) => ({
    playlists: {
      [finished.playlists[0].url]: { sendingUntil: new Date(Date.now() + offset).toISOString() },
    },
  });
  const storeCover = (payload: object) =>
    db.operationalState.upsert({
      where: covers,
      create: { ...covers, payload },
      update: { payload },
    });
  await storeCover(sending(60_000));
  await assert.rejects(open("2027-07-08"), { code: "concurrent_change" });
  await storeCover(sending(-1000));
  const editor = await db.user.create({
    data: { email: `editor-${slug}@example.test`, role: "EDITOR" },
  });
  await assert.rejects(open("2027-07-08", editor.id), { code: "forbidden" });
  assert.deepEqual(await states(), ["2027 CURRENT", "2028 TRACKING"]);

  const opened = await open("2027-07-08");
  assert.deepEqual(opened, tracked, "the tracked edition is used again");
  await db.operationalState.delete({ where: covers });
  const [archived, current] = await editions();
  const { updatedAt: _before, ...facts } = finished;
  const { updatedAt: _after, ...kept } = archived;
  assert.deepEqual(kept, {
    ...facts,
    recordState: "ARCHIVED",
    snapshotAt: new Date("2027-07-08T10:00:00.000Z"),
  });
  assert.equal(kept.playlists.length, 1);
  assert.equal(current.recordState, "CURRENT");
  assert.deepEqual([current.lineup, current.playlists, current.startDate], [[], [], null]);

  const source = await db.festivalSource.findUniqueOrThrow({
    where,
    include: { recipeActivation: true, recipeDrafts: { orderBy: { revision: "asc" } } },
  });
  assert.deepEqual([source.editionId, source.editionYear], [current.id, 2028]);
  assert.equal(source.recipeActivation?.revision, null, "a person selects the new recipe");
  assert.deepEqual(
    source.recipeDrafts.map(({ revision, editionId, binding, recipe }) => ({
      revision,
      editionId,
      binding,
      recipe,
    })),
    [
      {
        revision: 1,
        editionId,
        binding,
        recipe,
      },
      {
        revision: 2,
        editionId: current.id,
        binding: { ...binding, revision: 2, editionYear: 2028 },
        recipe,
      },
    ],
  );

  // A repeated decision or observation changes nothing.
  const settled = await editions();
  for (const again of [open, track]) assert.deepEqual(await again("2027-07-09"), opened);
  await observe(announcement, "2027-07-09");
  assert.equal((await reviews()).length, 2);
  assert.deepEqual(await editions(), settled);

  // Visitors keep their choices, links and alerts.
  for (const { kind, payload } of await db.syncDocument.findMany({ where: { userId: visitor.id } }))
    assert.deepEqual(payload, documents[kind as keyof typeof documents]);
  assert.match(await calendar(), /^BEGIN:VCALENDAR/);
  assert.doesNotMatch(await calendar(), /VALUE=DATE:2028/, "the announced dates are not published");
  assert.deepEqual(await publicLinks(), links);
  assert.deepEqual(await readSharedPlanFestivals(database, [slug]), sharedPlan);
  const catalogue = await readCatalog({ database });
  const shown = catalogue.festivals.filter((item) => item.slug === slug);
  assert.deepEqual(
    shown.map((item) => item.editionYear),
    [2028],
  );
  const alerts = { festivalId: { startsWith: slug } };
  assert.equal(await db.notificationEvent.count({ where: alerts }), 0, "the change is no news");
  await recordChange({
    dedupeKey: `${slug}:2028`,
    festivalId: `${slug}:2028`,
    type: "TICKETS_ON_SALE",
    title: "Sample Festival",
    message: "tickets on sale",
    occurredAt: new Date(),
  });
  assert.equal(await db.notificationDelivery.count({ where: { userId: visitor.id } }), 1);
  await db.notificationEvent.deleteMany({ where: alerts });
  await db.user.delete({ where: { id: visitor.id } });
});

test("a wrong announcement prepares nothing or ends with its rejection", async (t) => {
  const { observe, reviews, decide, states } = await fixture(t);
  for (const statement of [
    "Another Festival takes place on 6–9 July 2028.",
    "Sample Festival 2028: early tickets on sale now",
    "Sample Festival presale on 1–3 March 2028",
    "Sample Festival returns on 6–9 July 2029.",
  ])
    await observe(statement, "2027-09-01");
  assert.deepEqual(await reviews(), []);

  await observe("Sample Festival returns on 13–16 July 2028.", "2027-09-02");
  const publish = await decide("reject");
  assert.equal(await publish("2027-09-02"), null);
  await observe("Sample Festival returns on 13–16 July 2028.", "2027-09-03");
  assert.equal((await reviews()).length, 1, "a rejected announcement stays rejected");
  assert.deepEqual(await states(), ["2027 CURRENT"]);
  await observe(announcement, "2027-09-04");
  assert.equal((await reviews()).length, 2, "corrected dates are a new announcement");
  await (
    await decide("approve")
  )("2027-09-05");
  assert.deepEqual(await states(), ["2027 ARCHIVED", "2028 CURRENT"]);
});

test("a person opens a tracked edition by hand if the importer cannot read the page", async (t) => {
  const { slug, admin, states } = await fixture(t);
  const at = (day: string) => new Date(`${day}T10:00:00.000Z`);
  const headers = { "x-real-ip": `2001:db8::${randomInt(1, 0xffff).toString(16)}` };
  const submit = async (name: string) => {
    const body = JSON.stringify({ name, year: 2028, officialUrl: pageUrl });
    const form = new Request("https://app.example.test/", { method: "POST", headers, body });
    const { reference, duplicate } = await (await sendForm(form)).json();
    if (!duplicate) await decideSubmission(reference, "approve", "", admin);
    return reference as string;
  };
  const publish = async (reference: string, day: string) => {
    const review = (action: Parameters<typeof reviewFollowOnEdition>[2]) =>
      reviewFollowOnEdition(databaseOf(db), reference, action, admin.id, at(day));
    const excerpt = "Sample Festival: Do 6. – So 9. Juli 2028";
    const staged = await review({ action: "stage", slug, evidenceUrl: pageUrl, excerpt });
    return staged?.state === "staged"
      ? review({ action: "publish", draftId: staged.draft.id })
      : staged;
  };

  const first = await submit(slug);
  await publish(first, "2027-06-01");
  assert.deepEqual(await states(), ["2027 CURRENT", "2028 TRACKING"]);

  assert.equal(await submit(slug), first, "the same name finds the submission that is done");
  const second = await submit(`${slug} 2028`);
  assert.equal(await publish(second, "2027-07-04"), null, "the last day still counts");
  const link = await linkSubmissionEdition(database, second, slug, admin.id, at("2027-07-05"));
  assert.equal(link, null, "a link would leave the finished edition current");
  await publish(second, "2027-07-05");
  assert.deepEqual(await states(), ["2027 ARCHIVED", "2028 CURRENT"]);
});

test("the review agent accepts only fresh evidence of the importer", async (t) => {
  const agent = await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { role: "ADMIN" },
  });
  const refused = { code: "forbidden", message: "A person must review this edition" };

  const clear = await fixture(t);
  await clear.observe(announcement, "2027-09-01");
  const publish = await clear.decide("approve", agent);
  await assert.rejects(publish("2027-09-09"), refused, "evidence older than a week");
  const edition = { where: { id: clear.editionId } };
  await db.festivalEdition.update({ ...edition, data: { startDate: null } });
  await assert.rejects(publish("2027-09-02"), refused, "a current edition without dates");
  await db.festivalEdition.update({ ...edition, data: { startDate: new Date("2027-07-01") } });
  await publish("2027-09-02");
  assert.deepEqual(await clear.states(), ["2027 ARCHIVED", "2028 CURRENT"]);

  const edited = await fixture(t);
  await edited.observe(announcement, "2026-12-01");
  await edited.decide("approve", agent);
  const [{ publicReference }] = await edited.reviews();
  const review = (action: Parameters<typeof reviewFollowOnEdition>[2]) =>
    reviewFollowOnEdition(
      databaseOf(db),
      publicReference,
      action,
      agent.id,
      new Date("2026-12-02"),
    );
  const staged = await review({
    action: "stage",
    slug: edited.slug,
    evidenceUrl: pageUrl,
    excerpt: "Sample Festival 2028 is announced",
  });
  assert(staged?.state === "staged");
  await assert.rejects(review({ action: "publish", draftId: staged.draft.id }), refused);
  assert.deepEqual(await edited.states(), ["2027 CURRENT"]);
});

test("the review agent finishes a visitor's request for the next year of a known festival", async (t) => {
  const agent = await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { role: "ADMIN" },
  });
  const f = await fixture(t);
  const ask = async (year: number) => {
    const form = new Request("https://app.example.test/", {
      method: "POST",
      headers: { "x-real-ip": `2001:db8::${f.slug.slice(-4)}` },
      // The visitor knows only a shop, not the official site.
      body: JSON.stringify({ name: f.slug, year, officialUrl: "https://shop.example.test/" }),
    });
    return (await (await sendForm(form)).json()).reference as string;
  };
  const reference = await ask(2028);
  const prepare = (
    day: string,
    { statement = announcement, evidenceUrl = pageUrl, status = 200, request = reference } = {},
  ) =>
    prepareRequestedEdition(
      database,
      request,
      { slug: f.slug, evidenceUrl },
      {
        now: new Date(`${day}T10:00:00.000Z`),
        request: async (url) =>
          url.endsWith("/robots.txt")
            ? { status: 404 }
            : status === 200
              ? { status, contentType: "text/html", body: page(statement) }
              : { status },
      },
    );
  const refused = (reason: string) => ({ status: "refused", reason });
  assert.deepEqual(await prepare("2026-12-01", { statement: "" }), refused("editionNotAnnounced"));
  assert.deepEqual(await prepare("2026-12-01", { status: 503 }), refused("pageUnavailable"));
  assert.deepEqual(
    await prepare("2026-12-01", { evidenceUrl: "https://shop.example.test/" }),
    refused("evidenceSite"),
  );
  const later = await ask(2029);
  assert.deepEqual(await prepare("2026-12-01", { request: later }), refused("notNextEdition"));
  assert.equal(await prepare("2026-12-01", { request: "unknown" }), null);
  assert.deepEqual(await f.reviews(), []);

  const prepared = async (day: string) => {
    const result = await prepare(day);
    assert(result?.status === "completed", JSON.stringify(result));
    return result.review;
  };
  const first = await prepared("2026-12-01");
  assert.equal(first.excerpt, announcement);
  assert.deepEqual(await prepared("2026-12-02"), first, "a repeated call changes nothing");
  // Evidence of last week cannot be accepted. The page still shows it, so the service renews it.
  const renewed = await prepared("2026-12-20");
  assert.equal(renewed.reference, first.reference);
  assert.notEqual(renewed.id, first.id);

  const publish = await f.decide("approve", agent);
  await publish("2026-12-21");
  assert.deepEqual(await f.states(), ["2027 CURRENT", "2028 TRACKING"]);
  const accept = {
    decision: "accept" as const,
    slug: f.slug,
    reason: "The organizer announced it",
    evidenceUrl: pageUrl,
  };
  assert.deepEqual(
    await decideFestivalRequest(database, reference, accept, agent.id, new Date("2026-12-21")),
    { status: "completed" },
  );
  assert.deepEqual(await readOpenRequests(database, { reference }), []);
});
