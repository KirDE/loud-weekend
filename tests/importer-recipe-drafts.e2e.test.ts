import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import {
  diffRecipeDrafts,
  registerRecipeDraft,
  replayRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
test.after(() => db.$disconnect());

test("administrator can append edition-scoped drafts; replay and diff leave operational state unchanged", async () => {
  const origin = "https://recipe.example.test";
  const festival = await db.festival.create({
    data: {
      slug: "recipe-draft-fixture",
      name: "Synthetic Recipe Draft",
      officialUrl: origin,
      country: "Testland",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-01-01"),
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
      url: origin + "/edition",
      editionId: edition.id,
      editionYear: edition.year,
      strategies: ["manual_review"],
      refreshPolicy: "weekly",
    },
  });
  const admin = await db.user.create({
    data: { email: "recipe-admin@example.test", role: "ADMIN" },
  });
  const user = await db.user.create({ data: { email: "recipe-viewer@example.test" } });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const makeBinding = (revision: number) => ({
    version: 1,
    bindingId: "fixture",
    revision,
    editionYear: 2027,
    origin,
    entryPath: "/edition",
    documentPaths: ["/edition"],
  });
  const makeRecipe = (revision: number, selector: string) => ({
    version: 1,
    recipeId: "fixture",
    revision,
    steps: [
      {
        id: "page",
        access: { kind: "entry" },
        format: "html",
        edition: { kind: "html", selector: "#year" },
        fields: { lineup: { kind: "html", selector } },
      },
    ],
  });
  await assert.rejects(
    registerRecipeDraft(db, { ...scope, actorId: user.id }, makeBinding(1), makeRecipe(1, ".old")),
    /requires an administrator/,
  );
  await assert.rejects(
    registerRecipeDraft(db, scope, { ...makeBinding(1), editionYear: 2028 }, makeRecipe(1, ".old")),
    /registered source and edition/,
  );
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  await assert.rejects(registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".new")));
  await registerRecipeDraft(db, scope, makeBinding(2), makeRecipe(2, ".new"));
  await assert.rejects(
    db.importerRecipeDraft.updateMany({ data: { editionId: "foreign" } }),
    /immutable/,
  );

  const state = async () => ({
    source: await db.festivalSource.findUnique({ where: { id: source.id } }),
    audit: await db.adminAuditEntry.findMany({
      where: { resourceKey: source.id },
      orderBy: { createdAt: "asc" },
    }),
    attempts: await db.ingestionAttempt.count({ where: { festivalSlug: festival.slug } }),
    candidates: await db.ingestionCandidate.count({ where: { festivalSlug: festival.slug } }),
    lineup: await db.lineupEntry.count({ where: { editionId: edition.id } }),
  });
  const before = await state();
  assert.equal(before.audit.length, 2);
  assert(before.audit.every((event) => event.actorId === admin.id));
  const captures = [
    {
      url: source.url,
      format: "html" as const,
      observedAt: "2026-12-01T10:00:00.000Z",
      body: '<h1 id="year">2027</h1><p class="old">One</p><p class="new">Two</p>',
    },
  ];
  const diff = await diffRecipeDrafts(db, source.id, { before: 1, after: 2 }, captures);
  assert.deepEqual(diff.changedFields, ["lineup"]);
  assert.deepEqual(diff.after.observations.lineup?.value, ["Two"]);
  const older = await replayRecipeDraft(db, { sourceId: source.id, revision: 1 }, captures);
  assert.deepEqual(older.observations.lineup?.value, ["One"]);
  assert.deepEqual(await state(), before);
});
