import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { db } from "./support/db.ts";
import { runStoredProgram } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { sha256Text, type CaptureAcquisition } from "../lib/ingestion/recipes/capture.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import { validateStoredRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { programCatalogueVersion } from "../lib/ingestion/recipes/program-selection.ts";
import { prepareProgramCaptureSet } from "../lib/ingestion/recipes/sealed-replay.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { recipeTemplates } from "./support/recipe-templates.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

// The real route handler runs; only the request cookies are replaced.
const cookies = new Map<string, { value: string }>();
Object.assign(globalThis, { testCookies: cookies });
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "next/headers") return nextResolve(specifier, context);
    const source = "export const cookies = async () => globalThis.testCookies";
    return { url: `data:text/javascript,${source}`, shortCircuit: true };
  },
});
const { POST } = await import("../app/api/admin/importer-recipes/route.ts");

const run = randomUUID().slice(0, 8);
const year = 2027;
const { lineupBlocks } = recipeTemplates;
const templateId = `blocks-${run}`;

async function session(role: "ADMIN" | "EDITOR") {
  const email = `${role.toLowerCase()}-${run}@example.test`;
  const user = await db.user.create({ data: { email, role } });
  const value = newSessionToken();
  const expiresAt = new Date(Date.now() + 3_600_000);
  await db.session.create({
    data: { userId: user.id, tokenHash: sessionTokenHash(value), expiresAt },
  });
  return { user, signIn: () => cookies.set(SESSION_COOKIE, { value }) };
}
const admin = await session("ADMIN");
const editor = await session("EDITOR");
process.env.ADMIN_EMAILS = `${admin.user.email},${editor.user.email}`;
admin.signIn();

async function api(operation: string, body: object) {
  const url = new URL(
    "/api/admin/importer-recipes/",
    process.env.APP_URL ?? "https://app.example.test",
  );
  const response = await POST(
    new Request(url, {
      method: "POST",
      headers: { origin: url.origin },
      body: JSON.stringify({ operation, ...body }),
    }),
  );
  return { status: response.status, ...(await response.json()) };
}

/** A festival with a current edition and one registered page of the pattern. */
async function source(site: (typeof lineupBlocks.sites)[number]) {
  const slug = `${site.name}-${run}`;
  const url = `https://${slug}.example.test${site.path}`;
  const edition = {
    status: "TBA",
    ticketStatus: "UNKNOWN",
    completeness: "TBA",
    sourceUpdatedAt: new Date(),
  } as const;
  const festival = await db.festival.create({
    data: {
      slug,
      name: `Synthetic ${site.name}`,
      country: "Germany",
      countryCode: "DE",
      officialUrl: url,
      genres: [],
      editions: {
        create: [
          { ...edition, year, recordState: "CURRENT" },
          { ...edition, year: year - 1, recordState: "ARCHIVED" },
        ],
      },
    },
    include: { editions: { orderBy: { year: "desc" } } },
  });
  const [{ id: editionId }, { id: archivedId }] = festival.editions;
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId,
      editionYear: year,
      url,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86_400,
      nextRunAt: new Date(Date.now() + 86_400_000),
      configurationBackfilledAt: new Date(),
    },
  });
  const use = (revision = 1, draftRevision = revision) => ({
    sourceId,
    editionId,
    draftRevision,
    template: { templateId, revision, parameters: site.parameters },
  });
  return { slug, url, sourceId, editionId, archivedId, use };
}
const [coast, hills] = await Promise.all(lineupBlocks.sites.map(source));
const where = { sourceId: { in: [coast.sourceId, hills.sourceId] } };
test.after(async () => {
  // Drafts and templates are immutable, so the synthetic sources stay in the disposable database.
  await db.festivalSource.updateMany({
    where: { id: where.sourceId },
    data: { enabled: false },
  });
  await db.festival.deleteMany({ where: { slug: { endsWith: run } } });
  await db.$disconnect();
});

const register = (revision: number, change = {}) =>
  api("registerTemplate", {
    templateId,
    revision,
    definition: { ...lineupBlocks.definition, ...change },
    reason: "Two pages of one organizer",
  });
const drafts = () => db.importerRecipeDraft.findMany({ where, orderBy: { createdAt: "asc" } });
const audits = () => db.adminAuditEntry.count();
/** Everything that decides the next run of the two sources. */
const running = async () => ({
  drafts: await drafts(),
  selections: await db.importerRecipeActivation.findMany({ where, orderBy: { sourceId: "asc" } }),
  sources: await db.festivalSource.findMany({
    where: { id: where.sourceId },
    orderBy: { id: "asc" },
  }),
});

test("one stored template creates the drafts of two sources", async () => {
  const stored = await register(1);
  assert.equal(stored.status, 201, JSON.stringify(stored));
  assert.equal(stored.sha256, jsonDigest(JSON.parse(JSON.stringify(lineupBlocks.definition))));
  const [registration] = await db.adminAuditEntry.findMany({ where: { resourceKey: templateId } });
  assert.equal(registration.actorId, admin.user.id);
  assert.equal(registration.action, "importer.recipe.template.registered");
  assert.deepEqual(registration.afterValue, { revision: 1, sha256: stored.sha256 });
  assert.deepEqual(registration.metadata, { reason: "Two pages of one organizer" });
  let count = await audits();
  assert.deepEqual(await register(1), stored);
  assert.deepEqual(await register(1, { verificationExecution: undefined }), {
    status: 409,
    error: "Recipe state does not match this request.",
    detail: "Template revision already has different content",
  });
  await assert.rejects(
    db.importerRecipeTemplate.updateMany({ where: { templateId }, data: { definition: {} } }),
    /immutable/,
  );
  await assert.rejects(
    db.importerRecipeTemplate.deleteMany({ where: { templateId } }),
    /immutable/,
  );

  for (const item of [coast, hills]) {
    const expanded = await api("expandTemplate", item.use());
    assert.equal(expanded.status, 200, JSON.stringify(expanded));
    assert.equal(await audits(), count);
    assert.equal(await db.importerRecipeDraft.count({ where: { sourceId: item.sourceId } }), 0);
    const { auditId, ...registered } = await api("register", item.use());
    assert.deepEqual(registered, { status: 201, sourceId: item.sourceId, revision: 1 });
    count = await audits();
    const draft = await db.importerRecipeDraft.findUniqueOrThrow({
      where: { sourceId_revision: { sourceId: item.sourceId, revision: 1 } },
    });
    assert.deepEqual(draft.binding, expanded.binding);
    assert.deepEqual(draft.recipe, expanded.recipe);
    assert.equal(expanded.binding.origin + expanded.binding.entryPath, item.url);
    assert.equal(expanded.programSha256, sha256Text(expanded.recipe.source));

    // The audit entry is enough to build the same draft again.
    const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: auditId } });
    assert.deepEqual(audit.afterValue, {
      revision: 1,
      editionId: item.editionId,
      programSha256: expanded.programSha256,
    });
    const { template } = audit.metadata as { template: Record<string, unknown> };
    assert.deepEqual(template, expanded.template);
    const { sha256, ...provenance } = template;
    assert.equal(sha256, stored.sha256);
    assert.deepEqual(
      await api("expandTemplate", { ...item.use(), template: provenance }),
      expanded,
    );
  }
});

test("a template never reaches another edition, another address or another role", async () => {
  const before = { audits: await audits(), ...(await running()) };
  const [definition, reason] = [lineupBlocks.definition, "Second revision"];
  editor.signIn();
  for (const [operation, body] of [
    ["registerTemplate", { templateId, revision: 2, definition, reason }],
    ["expandTemplate", coast.use(1, 2)],
    ["inspectTemplate", { templateId, revision: 1 }],
    ["register", coast.use(1, 2)],
  ] as const)
    assert.equal((await api(operation, body)).status, 403);
  admin.signIn();
  const use = coast.use(1, 2);
  for (const operation of ["expandTemplate", "register"]) {
    for (const [change, detail] of [
      [{ sourceId: "missing" }, "Source is missing"],
      [{ editionId: coast.archivedId }, "Recipe does not match the registered source and edition"],
      [{ template: { ...use.template, revision: 9 } }, "Template revision is missing"],
    ] as const) {
      const refused = await api(operation, { ...use, ...change });
      assert.equal(refused.status, 409);
      assert.equal(refused.detail, detail);
    }
    const parameters = {
      ...lineupBlocks.sites[0].parameters,
      origin: "https://other.example.test",
    };
    const refused = await api(operation, { ...use, template: { ...use.template, parameters } });
    assert.equal(refused.status, 422);
    assert.equal(refused.detail, "The template does not declare every given parameter");
  }
  const { draftRevision: _, ...unnumbered } = use;
  assert.equal(
    (await api("register", unnumbered)).detail,
    "A template needs an explicit draft revision",
  );
  const [draft] = before.drafts;
  assert.equal((await api("register", { ...use, binding: draft.binding })).status, 400);
  const { verification: _verification, ...unverified } = definition;
  const refused = await api("registerTemplate", {
    templateId,
    revision: 2,
    definition: unverified,
    reason,
  });
  assert.equal(refused.status, 422);
  assert.match(refused.detail, /^A template needs the engine quickjs-wasm-v1/);

  // The registered address has a query, which no binding can express.
  await db.festivalSource.update({
    where: { id: coast.sourceId },
    data: { url: coast.url + "?a=1" },
  });
  assert.equal((await api("register", use)).status, 409);
  await db.festivalSource.update({
    where: { id: coast.sourceId },
    data: {
      url: coast.url,
      updatedAt: before.sources.find(({ id }) => id === coast.sourceId)!.updatedAt,
    },
  });
  assert.deepEqual({ audits: await audits(), ...(await running()) }, before);
});

/** Review the source scope and select a registered draft with one official page, as for every other draft. */
async function select(item: typeof coast, revision: number, expectedGeneration: number) {
  const { sourceId, editionId } = item;
  const key = { sourceId, revision };
  const stored = await db.importerRecipeDraft.findUniqueOrThrow({
    where: { sourceId_revision: key },
  });
  const draft = validateStoredRecipeDraft(stored.binding, stored.recipe, revision);
  assert(draft.recipe.verification);
  const { drafts: made } = await api("inspectTemplate", { templateId, revision });
  const registered = made.find((entry: { sourceId: string }) => entry.sourceId === sourceId);
  const { status: _status, ...digests } = await api("expandTemplate", {
    sourceId,
    editionId,
    draftRevision: revision,
    template: { templateId, revision, parameters: registered.parameters },
  });
  const allowedFields = ["startDate", "endDate", "headliners", "lineup"] as const;
  const review = await api("recordSourceAuthority", {
    ...key,
    review: {
      version: 1,
      sourceSha256: digests.sourceSha256,
      pairSha256: digests.pairSha256,
      verificationSha256: digests.verificationSha256,
      legacyCommitSha: "0".repeat(40),
      inventoryEvidenceSha256: "0".repeat(64),
      transport: "directEntry",
      fields: allowedFields,
      effects: [
        "publication",
        "manualReview",
        "dateMovedNotification",
        "otherNotifications",
        "provider",
      ],
    },
  });
  assert.equal(review.status, 201, JSON.stringify(review));
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const [body] = lineupBlocks.pages(registered.parameters, year);
  const observedAt = new Date(Date.now() - 3_000).toISOString();
  const captures = [{ url: item.url, format: "html" as const, observedAt, body }];
  const acquisition: [CaptureAcquisition] = [
    {
      requestedUrl: item.url,
      finalUrl: item.url,
      redirects: [],
      status: 200,
      contentType: "text/html",
    },
  ];
  const { binding, recipe } = draft;
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const { result } = await runStoredProgram(draft, programCaptureInput(binding, captures));
  assert(result.status === "parsed");
  const authority = {
    profile: "candidate" as const,
    allowedFields,
    evidenceAuthority: {
      storedVerification: { sha256: digests.verificationSha256, ...lineupBlocks.authority },
    },
  };
  const baseline = await readRecipeCatalogueContext(
    databaseOf(db),
    editionId,
    programCatalogueVersion(authority),
  );
  return api("select", {
    sourceId,
    expectedGeneration,
    reason: "Check a draft from a template",
    target: {
      revision,
      captures: sealed.captures,
      programEvidence: {
        version: 1,
        ...authority,
        registrationAuditId: registered.auditId,
        authorityAuditId: review.id,
        acquisition,
        expiresAt,
        programSha256: draft.programSha256,
        manifestSha256: sealed.sha256,
        baselineSha256: jsonDigest(baseline),
        outputSha256: jsonDigest(result.value),
      },
    },
  });
}

test("a new template revision changes no source until its own draft is selected", async () => {
  const selected = await select(coast, 1, 0);
  assert.equal(selected.status, 200, JSON.stringify(selected));
  const before = await running();
  assert.deepEqual(
    before.selections.map(({ revision, generation }) => ({ revision, generation })),
    [{ revision: 1, generation: 1 }],
  );
  const source = lineupBlocks.definition.source.replace(
    "function parse",
    "// Second\nfunction parse",
  );
  assert.equal((await register(2, { source })).status, 201);
  assert.deepEqual(await running(), before);

  // The first revision still answers with its content and its own drafts.
  const first = await api("inspectTemplate", { templateId, revision: 1 });
  assert.deepEqual(first.definition, lineupBlocks.definition);
  assert.deepEqual(
    first.drafts.map((draft: { sourceId: string; revision: number }) => [
      draft.sourceId,
      draft.revision,
    ]),
    before.drafts.map((draft) => [draft.sourceId, draft.revision]),
  );
  assert.deepEqual((await api("inspectTemplate", { templateId, revision: 2 })).drafts, []);

  assert.equal((await api("register", coast.use(2))).status, 201);
  assert.deepEqual((await running()).selections, before.selections);
  assert.deepEqual((await running()).sources, before.sources);
  const generation = async () => {
    const { selection } = await api("selection", { sourceId: coast.sourceId });
    return selection;
  };
  assert.equal((await select(coast, 2, 1)).status, 200);
  assert.deepEqual(await generation(), { revision: 2, generation: 2 });
  assert.equal((await select(coast, 1, 2)).status, 200);
  assert.deepEqual(await generation(), { revision: 1, generation: 3 });
});
