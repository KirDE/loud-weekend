import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { importLineupDays } from "../lib/catalog/lineup-days-import.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { db } from "./support/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import {
  inspectLineupDays,
  previewLineupDays,
  refreshLineupDays,
  storeLineupDays,
} from "../lib/ingestion/lineup-days.ts";
import { RecipeSelectionConflictError } from "../lib/ingestion/recipes/activation.ts";
import {
  RecipeAdministratorRequiredError,
  RecipeNotApplicableError,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { waitingLocks } from "./support/waiting-locks.ts";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";
import { selectProgram } from "./support/program-selection.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const pageUrl = "https://www.day-festival.example.test/line-up";
const continuationText = "More artists will be announced.";
const [thursday, friday, saturday] = ["2027-07-01", "2027-07-02", "2027-07-03"];
const names = ["Opening Act", "Middle Act", "Late Act", "Quiet Act"];
type Days = Record<string, readonly string[]>;

/** Two readers that share no code: one walks the lists of the days, the other the entries of the acts. */
const program = `
  function parse(input) {
    const [doc] = input.documents;
    const $ = cheerio.load(doc.body);
    const acts = $("[data-day]").toArray().flatMap((list) =>
      $(list).find("li").toArray().map((item) => (
        { artist: $(item).text(), dates: [$(list).attr("data-day")] })));
    return { editionYear: 2027, sourceUrl: doc.url, acts };
  }
`;
const verification = `
  function parse(input) {
    const { body, url } = input.documents[0];
    const acts = [];
    for (const [, day, list] of body.matchAll(/data-day="([0-9-]+)">(.*?)<.ul>/g))
      for (const [, artist] of list.matchAll(/<li>([^<]+)</g)) acts.push({ artist, dates: [day] });
    return { editionYear: 2027, sourceUrl: url, acts: acts.reverse() };
  }
`;

async function fixture(t: TestContext) {
  const slug = `days-${randomUUID()}`;
  const own = (name: string) => `${name} ${slug}`;
  const links = names.map((name) => `<a href="/acts/${name[0]}">${own(name)}</a>`).join("");
  const page = (days: Days) => {
    const lists = Object.entries(days).map(([day, acts]) => {
      const items = acts.map((act) => `<li>${own(act)}</li>`).join("");
      return `<ul data-day="${day}">${items}</ul>`;
    });
    return `<head><link rel="canonical" href="${pageUrl}"></head><body>
      <p class="dates">1 - 3 July 2027</p><main><h1>Line-up 2027</h1>${links}
      <p class="more">${continuationText}</p></main>${lists.join("")}</body>`;
  };
  const admin = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Day Festival",
      country: "Belgium",
      countryCode: "BE",
      officialUrl: new URL("/", pageUrl).href,
      genres: ["rock"],
      editions: {
        create: {
          year: 2027,
          startDate: new Date(thursday),
          endDate: new Date(saturday),
          status: "CONFIRMED",
          ticketStatus: "AVAILABLE",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date("2026-12-01"),
          lineup: {
            create: names.map((name, position) => ({
              billing: "LINEUP" as const,
              position,
              artist: {
                create: {
                  slug: `${name.split(" ")[0].toLowerCase()}-${slug}`,
                  name: own(name),
                  // The page may use another name of the act.
                  aliases: name === "Late Act" ? [own("Late Act Live")] : [],
                  identityState: "UNRESOLVED" as const,
                  recentSetlists: [],
                  freshness: {},
                },
              },
            })),
          },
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
  // Drafts, publications and audits are permanent, so the fixture stays in the disposable database.
  t.after(() => db.festivalSource.update({ where: { id: sourceId }, data: { enabled: false } }));
  const { origin, pathname } = new URL(pageUrl);
  const binding = {
    version: 1,
    bindingId: "lineup-days-fixture",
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
  await selectProgram(
    db,
    { sourceId, editionId, actorId: admin.id },
    { binding, recipe },
    page({}),
    {
      artistPathPrefix: "/acts/",
      continuationText,
    },
  );
  /** One regular check of the source that receives this page. This recipe always asks for a review of its acts. */
  const check = async (days: Days) => {
    await db.festivalSource.update({ where: { id: sourceId }, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(databaseOf(db), {
      sourceId,
      editionId,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const result = await executeDueRecipe(
      databaseOf(db),
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async () => new Response(page(days), { headers: { "content-type": "text/html" } }),
    );
    return result.status;
  };
  const published = async () => {
    const [row] = (await readCatalog({ database: databaseOf(db) })).festivals.filter(
      (f) => f.slug === slug,
    );
    return Object.fromEntries(
      (row.lineupDays ?? []).map(({ artist, dates, cancelled }) => [
        artist.replace(` ${slug}`, ""),
        cancelled ? "cancelled" : dates.join(),
      ]),
    );
  };
  const publications = () =>
    db.catalogPublication.count({ where: { festivalSlug: slug, fields: { has: "lineupDays" } } });
  const state = async () => {
    const { recipe: row } = await inspectLineupDays(
      databaseOf(db),
      { operation: "inspectLineupDays", sourceId },
      admin.id,
    );
    return row!;
  };
  const store = (
    expectedRevision: number,
    code: { program: string; verification: string } | null = { program, verification },
    actorId = admin.id,
  ) =>
    storeLineupDays(
      databaseOf(db),
      {
        operation: "storeLineupDays",
        sourceId,
        expectedRevision,
        code,
        reason: "The page lists the acts by day",
      },
      actorId,
    );
  /** A reviewed document of a person for one act. */
  const importDay = (name: string, day: string, sourceUrl: string, status = "announced") =>
    importLineupDays(
      databaseOf(db),
      {
        festivalSlug: slug,
        editionYear: 2027,
        startDate: thursday,
        endDate: saturday,
        sourceUrl,
        observedAt: new Date().toISOString(),
        entries: [{ artistSlug: `${name}-${slug}`, dates: [day], status }],
      },
      false,
    );
  return {
    slug,
    own,
    admin,
    editionId,
    sourceId,
    check,
    importDay,
    published,
    publications,
    state,
    store,
  };
}

const firstDays = {
  [thursday]: ["Opening Act"],
  [friday]: ["Middle Act", "Unpublished Act", "Opening Act"],
  [saturday]: ["Late Act Live"],
};

test("a source check publishes the days that two programs read from its pages", async (t) => {
  const {
    own,
    admin,
    editionId,
    sourceId,
    check,
    importDay,
    published,
    publications,
    state,
    store,
  } = await fixture(t);
  await assert.rejects(store(0), RecipeNotApplicableError, "there is no captured page yet");
  assert.equal(await check(firstDays), "reviewPending");
  await assert.rejects(store(0, undefined, "no-admin"), RecipeAdministratorRequiredError);

  const preview = await previewLineupDays(
    databaseOf(db),
    { operation: "previewLineupDays", sourceId, program, verification },
    admin.id,
  );
  assert.partialDeepStrictEqual(preview, {
    status: "changed",
    changed: 3,
    page: pageUrl,
    byDay: { [thursday]: 1, [friday]: 2, [saturday]: 1 },
    unknown: [own("Unpublished Act")],
    withoutDay: [own("Quiet Act")],
  });
  assert.deepEqual(await published(), {}, "a preview changes nothing");

  assert.partialDeepStrictEqual(await store(0), { status: "changed", revision: 1 });
  const first = {
    "Opening Act": `${thursday},${friday}`,
    "Middle Act": friday,
    "Late Act": saturday,
    "Quiet Act": "",
  };
  assert.deepEqual(await published(), first);
  assert.equal(await publications(), 1);
  await assert.rejects(store(0), RecipeSelectionConflictError);

  // The same page again is no change. A moved act and a withdrawn day are one publication.
  assert.equal(await check(firstDays), "reviewPending");
  assert.partialDeepStrictEqual(await state(), { outcome: "unchanged", revision: 1 });
  assert.equal(await publications(), 1);
  await check({ [thursday]: ["Opening Act"], [saturday]: ["Late Act", "Quiet Act"] });
  assert.deepEqual(await published(), {
    "Opening Act": thursday,
    "Middle Act": "",
    "Late Act": saturday,
    "Quiet Act": saturday,
  });
  assert.equal(await publications(), 2);

  // A cancellation that a person has recorded stays.
  await importDay("late", saturday, pageUrl, "cancelled");
  await check({ [friday]: ["Opening Act", "Middle Act"], [saturday]: ["Late Act", "Quiet Act"] });
  assert.partialDeepStrictEqual(await published(), {
    "Opening Act": friday,
    "Late Act": "cancelled",
  });

  // A person can switch the reading off. The published days stay.
  assert.deepEqual(await store(1, null), { status: "off", revision: 2 });
  const before = await published();
  await check({ [thursday]: names });
  assert.deepEqual(await published(), before);
  const { recipes } = await inspectLineupDays(
    databaseOf(db),
    { operation: "inspectLineupDays" },
    admin.id,
  );
  assert.partialDeepStrictEqual(
    recipes!.filter((row) => row.sourceId === sourceId),
    [{ revision: 2, enabled: false }],
  );
  assert.equal(await db.editionLineupDayAllocation.count({ where: { editionId } }), 4);
});

test("a reviewed day from another official page stays until the read page names one", async (t) => {
  const { own, admin, editionId, sourceId, ...actions } = await fixture(t);
  const { check, importDay, published, publications, state, store } = actions;
  const withoutDay = async () => {
    const operation = "previewLineupDays" as const;
    const input = { operation, sourceId, program, verification };
    const preview = await previewLineupDays(databaseOf(db), input, admin.id);
    return "withoutDay" in preview && preview.withoutDay;
  };
  await check(firstDays);
  await store(0);
  await importDay("quiet", friday, new URL("/news/quiet-act", pageUrl).href);
  const before = await published();
  assert.equal(before["Quiet Act"], friday);

  await check(firstDays);
  assert.equal((await state()).outcome, "unchanged");
  assert.deepEqual(await published(), before);
  assert.equal(await publications(), 2);
  assert.deepEqual(await withoutDay(), []);

  // The catalogue hides the reviewed day as soon as the edition has other dates.
  const endOn = (date: string) =>
    db.festivalEdition.update({ where: { id: editionId }, data: { endDate: new Date(date) } });
  await endOn("2027-07-04");
  assert.deepEqual(await withoutDay(), [own("Quiet Act")]);
  await endOn(saturday);

  // An act with a day from elsewhere does not make up for the days that this page has lost.
  await check({ [thursday]: ["Opening Act", "Quiet Act"] });
  assert.equal((await state()).outcome, "held");
  assert.deepEqual(await published(), before);

  await check({ ...firstDays, [saturday]: ["Late Act", "Quiet Act"] });
  assert.equal((await published())["Quiet Act"], saturday);
  await check(firstDays);
  assert.equal((await published())["Quiet Act"], "");
});

test("a doubtful reading keeps the published days and does not fail the check", async (t) => {
  const { own, check, published, state, store } = await fixture(t);
  await check(firstDays);
  const other = (from: string, to: string) => ({
    program,
    verification: verification.replace(from, to),
  });
  for (const [code, reason] of [
    [other("dates: [day]", `dates: ["${thursday}"]`), "the two programs disagree"],
    [other("editionYear: 2027", "editionYear: 2026"), "verification read another edition"],
    [other("acts.reverse()", "acts, more: 1"), "verification returned another format"],
    [{ program: "function parse() { throw 1; }", verification }, "program failed: executionFailed"],
    [
      {
        program: program.replace("doc.url", '"https://other.example.test/"'),
        verification: verification.replace(
          "sourceUrl: url",
          'sourceUrl: "https://other.example.test/"',
        ),
      },
      "the named page was not captured",
    ],
  ] as const)
    assert.deepEqual(await store(0, code), { status: "failed", reason });
  await store(0);
  const days = await published();

  for (const [page, reason] of [
    // An act that gets its first day does not make up for a lost one.
    [{ [thursday]: ["Quiet Act", "Opening Act"] }, "the page names days for far fewer acts"],
    [{}, "the page names days for far fewer acts"],
    [{ ...firstDays, "2027-07-04": ["Quiet Act"] }, "a day is outside the edition"],
  ] as const) {
    assert.equal(await check(page), "reviewPending");
    const { outcome, detail } = await state();
    assert.partialDeepStrictEqual({ outcome, detail }, { outcome: "held", detail: { reason } });
    assert.deepEqual(await published(), days);
  }
  assert.partialDeepStrictEqual((await state()).detail, { act: own("Quiet Act") });
});

test("a check does not publish with a reading that is switched off meanwhile", async (t) => {
  const { admin, sourceId, check, published, store } = await fixture(t);
  await check(firstDays);
  await store(0);
  await store(1, null);
  const days = await published();
  // The pages of this check name other days, and nothing has read them yet.
  await check({ [friday]: names });
  const { pinId } = await db.importerRecipeCaptureRun.findFirstOrThrow({
    where: { sourceId },
    orderBy: { recordedAt: "desc" },
  });
  const add = (revision: number, code = {}) => ({
    data: { sourceId, revision, ...code, reason: "The page has changed", createdById: admin.id },
  });
  await db.lineupDayRecipe.create(add(3, { program, verification }));
  const waiting = async () =>
    (await waitingLocks(db)).some(({ relation }) => relation === '"LineupDayRecipe"');
  let running: Promise<void> | undefined;
  await db.$transaction(
    async (tx) => {
      await tx.lineupDayRecipe.create(add(4));
      running = refreshLineupDays(databaseOf(db), { sourceId, attemptId: pinId! });
      const end = Date.now() + 20_000;
      while (!(await waiting())) {
        assert(Date.now() < end, "the check did not wait for the new revision");
        await setTimeout(50);
      }
    },
    { timeout: 30_000 },
  );
  await running;
  assert.deepEqual(await published(), days);
  const { outcome, detail } = await db.lineupDayRecipe.findUniqueOrThrow({
    where: { sourceId_revision: { sourceId, revision: 3 } },
  });
  assert.deepEqual([outcome, detail], ["held", { reason: "another revision is stored now" }]);
});
