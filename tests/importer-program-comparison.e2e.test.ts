// test-suite: ingestion-db
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { db } from "../lib/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { sha256Text, type CaptureAcquisition } from "../lib/ingestion/recipes/capture.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { prepareProgramCaptureSet } from "../lib/ingestion/recipes/sealed-replay.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

// The real route, guard and session reader run. Only the request cookie is replaced.
const cookies = new Map<string, { value: string }>();
Object.assign(globalThis, { testCookies: { get: (name: string) => cookies.get(name) } });
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "next/headers") return nextResolve(specifier, context);
    const source = "export const cookies = async () => globalThis.testCookies";
    return { url: `data:text/javascript,${source}`, shortCircuit: true };
  },
});
const appOrigin = "https://comparison.example.test";
process.env.APP_URL = appOrigin;

const pageMarker = "PAGE_TEXT_THAT_STAYS_PRIVATE";
const codeMarker = "PROGRAM_SOURCE_THAT_STAYS_PRIVATE";
const fields = ["startDate", "endDate", "lineup", "status", "ticketsUrl", "ticketStatus"] as const;
const page = `<main><h1>${pageMarker} 2027</h1><time>2027-07-07</time><time>2027-07-10</time>
  <ul><li>First Act</li><li>Second Act</li></ul><ol><li>Third Act</li></ol>
  <a data-old="available" data-new="sold_out" href="/tickets/">Tickets</a></main>`;

/** A parser and its verifier read the same facts. The arguments select what they see on the page. */
function pair(slug: string, { acts = "ul li", stock = "data-old", more = "", check = "" } = {}) {
  const read = `// ${codeMarker}
    const $=cheerio.load(doc.body), [startDate,endDate]=$("time").toArray().map(n=>$(n).text());
    const facts={startDate,endDate,lineup:$("${acts}").toArray().map(n=>$(n).text()),status:"partial",
      ticketsUrl:new URL($("a").attr("href"),doc.url).href,ticketStatus:$("a").attr("${stock}")};
    ${more}`;
  return {
    source: `function parse({documents:[doc],editionYear}){${read}
      return {candidate:{...facts,schemaVersion:1,festivalSlug:"${slug}",sourceUrl:doc.url,
        fetchedAt:doc.observedAt,observedEditionYears:[editionYear],warnings:[],
        evidence:Object.keys(facts).map(field=>(
          {field,excerpt:$("h1").text(),sourceUrl:doc.url,observedAt:doc.observedAt}))}};}`,
    verification: `function parse({documents:[doc],editionYear}){${read}${check}
      return {status:"confirmed",editionYear,requiredFields:${JSON.stringify(fields)},
        warnings:[],ordinaryAdmission:true,
        documents:[{role:doc.stepId,url:doc.url,observedAt:doc.observedAt}],
        claims:Object.entries(facts).map(([field,value])=>(
          {field,value,role:doc.stepId,excerpt:$("h1").text()+value}))};}`,
  };
}
type Pair = Partial<ReturnType<typeof pair>>;

async function sourceFixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "comparison-" + randomUUID();
  const origin = `https://${slug}.example.test`;
  const url = origin + "/";
  const email = slug + "@example.test";
  const admin = await db.user.create({ data: { email, role: "ADMIN" } });
  const token = newSessionToken();
  await db.session.create({
    data: {
      userId: admin.id,
      tokenHash: sessionTokenHash(token),
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  });
  cookies.set(SESSION_COOKIE, { value: token });
  process.env.ADMIN_EMAILS = email;
  const festival = await db.festival.create({
    data: { slug, name: slug, country: "Germany", countryCode: "DE", officialUrl: url, genres: [] },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      startDate: new Date("2027-07-07"),
      endDate: new Date("2027-07-10"),
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "AVAILABLE",
      ticketsUrl: url + "tickets/",
      sourceUpdatedAt: new Date(),
    },
  });
  for (const [position, name] of ["First Act", "Second Act"].entries()) {
    const artist = { slug: slug + "-" + position, identityState: "LINKED" as const };
    await db.lineupEntry.create({
      data: {
        edition: { connect: { id: edition.id } },
        artist: {
          create: { ...artist, name: `${name} ${slug}`, recentSetlists: [], freshness: {} },
        },
        billing: "LINEUP",
        position,
      },
    });
  }
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear: 2027,
      url,
      strategies: ["json_ld_event"],
      parserKey: "json_ld_event",
      refreshPolicy: "daily",
      cadenceSeconds: 86_400,
      nextRunAt: new Date(Date.now() + 60_000),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  t.after(() => db.festivalSource.update({ where: { id: source.id }, data: { enabled: false } }));
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const body = page.replaceAll(" Act<", ` Act ${slug}<`);
  const capture = {
    url,
    body,
    format: "html" as const,
    observedAt: new Date(Date.now() - 3_000).toISOString(),
  };
  let revision = 0;
  async function register(programs: Pair, extra?: object) {
    revision += 1;
    const recipe = {
      version: 2,
      revision,
      recipeId: "comparison",
      engine: RECIPE_PROGRAM_ENGINE,
      ...pair(slug),
      ...programs,
    } as const;
    const binding = recipeBinding.parse({
      version: 1,
      revision: extra ? revision : 1,
      bindingId: "comparison",
      editionYear: 2027,
      origin,
      entryPath: "/",
      documentPaths: ["/"],
      ...extra,
    });
    const draft = await registerRecipeDraft(
      db,
      { ...scope, draftRevision: revision },
      binding,
      recipe,
    );
    return { revision, binding, recipe, draft };
  }

  /** Select one revision and let the scheduled worker retain its capture of the page. */
  async function observe({
    revision,
    binding,
    recipe,
    draft,
  }: Awaited<ReturnType<typeof register>>) {
    assert("auditId" in draft);
    const program = validateStoredRecipeDraft(binding, recipe, revision);
    assert(program.kind === "program");
    const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
      source,
      revision,
      program,
    );
    const authority = await recordRecipeSourceAuthority(db, {
      ...scope,
      revision,
      review: {
        version: 1,
        sourceSha256,
        pairSha256,
        verificationSha256,
        legacyCommitSha: "1".repeat(40),
        inventoryEvidenceSha256: "2".repeat(64),
        transport: "directEntry",
        fields: ["startDate", "endDate", "lineup", "status", "ordinaryAdmission"],
        effects: ["publication", "dateMovedNotification", "provider", "otherNotifications"],
      },
    });
    const acquisition: CaptureAcquisition[] = [
      { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
    ];
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const sealed = prepareProgramCaptureSet(binding, recipe, [capture], expiresAt, acquisition);
    const output = await runRecipeProgram(recipe.source, programCaptureInput(binding, [capture]));
    assert(output.status === "parsed", JSON.stringify(output));
    await changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 0,
      reason: "Select the original parser",
      target: {
        revision,
        captures: [capture],
        programEvidence: {
          version: 1,
          profile: "candidate",
          registrationAuditId: draft.auditId,
          authorityAuditId: authority.id,
          allowedFields: [...fields],
          evidenceAuthority: {
            storedVerification: {
              sha256: sha256Text(recipe.verification),
              documentRoles: Object.fromEntries(fields.map((field) => [field, "entry"])),
              completeCandidate: { requiredFields: [...fields] },
            },
          },
          acquisition,
          expiresAt,
          programSha256: program.programSha256,
          manifestSha256: sealed.sha256,
          baselineSha256: jsonDigest(await readRecipeCatalogueContext(db, edition.id, 4)),
          outputSha256: jsonDigest(output.value),
        },
      },
    });
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    const run = { trigger: "SCHEDULE" as const, sourceCommit: "a".repeat(40) };
    const request = () => async () =>
      new Response(body, { headers: { "content-type": "text/html" } });
    assert.deepEqual(await executeDueRecipe(db, lease, run, request), { status: "unchanged" });
    return db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: lease.pin.attemptId },
    });
  }

  const { POST } = await import("../app/api/admin/importer-recipes/route.ts");
  async function compare(before: number, after: number, input: object) {
    const response = await POST(
      new Request(appOrigin + "/api/admin/importer-recipes/", {
        method: "POST",
        headers: { origin: appOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          operation: "compare",
          sourceId: source.id,
          revisions: { before, after },
          input,
        }),
      }),
    );
    const text = await response.text();
    assert(!text.includes(pageMarker) && !text.includes(codeMarker), text);
    return { status: response.status, answer: JSON.parse(text) };
  }
  const where = { sourceId: source.id };
  const rows = async () => ({
    source: await db.festivalSource.findUnique({ where: { id: source.id } }),
    activation: await db.importerRecipeActivation.findUnique({ where }),
    captures: await db.importerRecipeCaptureRun.count({ where }),
    pins: await db.recipeAttemptPin.count({ where }),
    drafts: await db.importerRecipeDraft.count({ where }),
    audits: await db.adminAuditEntry.count({ where: { resourceKey: source.id } }),
    attempts: await db.ingestionAttempt.count({ where: { festivalSlug: slug } }),
    candidates: await db.ingestionCandidate.count({ where: { festivalSlug: slug } }),
    publications: await db.catalogPublication.count({ where: { festivalSlug: slug } }),
    refreshes: await db.catalogPlaylistRefresh.count({ where: { festivalSlug: slug } }),
    states: await db.operationalState.count({ where: { key: { contains: source.id } } }),
  });
  return { slug, scope, capture, register, observe, compare, rows };
}

const unchangedFields = {
  startDate: "same",
  endDate: "same",
  city: "absent",
  status: "same",
  ticketStatus: "same",
  ticketsUrl: "same",
  headliners: "absent",
  lineup: "same",
};
const sameNames = { added: [], removed: [], onlyOrder: false };
const sameFacts = {
  fields: unchangedFields,
  names: { headliners: sameNames, lineup: sameNames },
  warnings: { added: [], removed: [] },
};

test("a corrected program is compared with the selected one on the retained page", async (t) => {
  const f = await sourceFixture(t);
  const first = await f.register({});
  const run = await f.observe(first);
  const second = await f.register(pair(f.slug, { acts: "main li", stock: "data-new" }));
  const retained = { mode: "retained", captureId: run.id };
  const before = await f.rows();
  const { status, answer } = await f.compare(1, 2, retained);
  assert.equal(status, 200, JSON.stringify(answer));

  assert.equal(answer.captureMode, "retained");
  assert.deepEqual(answer.capture, {
    id: run.id,
    manifestSha256: run.manifestSha256,
    expiresAt: run.expiresAt.toISOString(),
  });
  for (const [side, { revision, recipe }] of [
    [answer.before, first],
    [answer.after, second],
  ] as const) {
    assert.equal(side.revision, revision);
    assert.equal(side.programSha256, sha256Text(recipe.source));
    assert.equal(side.verificationSha256, sha256Text(recipe.verification));
    assert.equal(side.result.status, "parsed");
    assert.equal(side.verification.verdict, "confirmed");
  }
  const third = "Third Act " + f.slug;
  assert.equal(answer.before.candidate.ticketStatus, "available");
  assert.equal(answer.after.candidate.ticketStatus, "sold_out");
  assert.deepEqual(answer.difference, {
    parser: true,
    verifier: true,
    binding: [],
    facts: {
      ...sameFacts,
      fields: { ...unchangedFields, ticketStatus: "changed", lineup: "changed" },
      names: { headliners: sameNames, lineup: { ...sameNames, added: [third] } },
    },
  });
  assert.deepEqual(answer.decision, {
    before: { status: "unchanged", changes: [], reviewReasons: [] },
    after: {
      status: "review",
      changes: [
        { kind: "artist_added", field: "lineup", after: third, reviewRequired: false },
        {
          kind: "ticket_status_changed",
          field: "ticketStatus",
          before: "available",
          after: "sold_out",
          reviewRequired: false,
        },
      ],
      reviewReasons: ["Agent review required before lineup-triggered provider activity"],
    },
  });
  const correction = answer.difference;
  assert.deepEqual((await f.compare(1, 2, retained)).answer, answer);
  const same = (await f.compare(1, 1, retained)).answer;
  assert.deepEqual(same.after, same.before);
  assert.deepEqual(same.difference, {
    parser: false,
    verifier: false,
    binding: [],
    facts: sameFacts,
  });
  assert.deepEqual(await f.rows(), before);

  await t.test("other code with the same facts shows only in the digests", async () => {
    // A trailing point is another spelling of the same act.
    const respelled = await f.register({
      ...pair(f.slug, { more: "facts.lineup[1]+='.';" }),
      verification: first.recipe.verification,
    });
    const parser = (await f.compare(1, respelled.revision, retained)).answer;
    assert.deepEqual(parser.difference, {
      parser: true,
      verifier: false,
      binding: [],
      facts: sameFacts,
    });
    // The approved check still expects the page spelling.
    assert.deepEqual(parser.decision.after, {
      status: "blocked",
      reason: "programCandidateEvidenceUnproven",
    });

    const stricter = await f.register(
      { verification: first.recipe.verification + "\n;" },
      { lineupPage: "full" },
    );
    const verifier = (await f.compare(1, stricter.revision, retained)).answer;
    assert.deepEqual(verifier.difference, {
      parser: false,
      verifier: true,
      binding: ["revision", "lineupPage"],
      facts: sameFacts,
    });
    assert.notEqual(verifier.after.verificationSha256, verifier.before.verificationSha256);
    assert.equal(verifier.decision.after.status, "unchanged");

    const reversed = await f.register(pair(f.slug, { more: "facts.lineup.reverse();" }));
    const { facts } = (await f.compare(1, reversed.revision, retained)).answer.difference;
    assert.deepEqual(facts.fields, { ...unchangedFields, lineup: "changed" });
    assert.deepEqual(facts.names.lineup, { added: [], removed: [], onlyOrder: true });
  });

  await t.test("a program that fails on the page leaves the other result visible", async () => {
    const broken = await f.register({ source: "function parse(){throw new Error('no page');}" });
    const { status, answer } = await f.compare(1, broken.revision, retained);
    assert.equal(status, 200);
    assert.deepEqual(answer.after.result, { status: "failed", reason: "executionFailed" });
    assert.equal(answer.after.candidate, null);
    assert.equal(answer.before.candidate.lineup.length, 2);
    assert.equal(answer.difference.facts, null);
    assert.equal(answer.decision.before.status, "unchanged");
    assert.deepEqual(answer.decision.after, { status: "blocked", reason: "executionFailed" });

    const withheld = pair(f.slug, { check: 'return {status:"withheld"};' });
    const doubtful = await f.register({ verification: withheld.verification });
    const { after } = (await f.compare(1, doubtful.revision, retained)).answer;
    assert.equal(after.verification.verdict, "withheld");
    assert.equal(after.candidate.lineup.length, 2);

    // The approved scope requires a verifier.
    const unchecked = await f.register({ verification: undefined });
    const { decision } = (await f.compare(1, unchecked.revision, retained)).answer;
    assert.deepEqual(decision.after, { status: "blocked", reason: "unsupportedScope" });
  });

  await t.test("captures from the request need no retained capture", async () => {
    const other = { ...f.capture, body: f.capture.body.replace('"available"', '"low"') };
    const input = { mode: "per-revision", before: [f.capture], after: [other] };
    const { answer } = await f.compare(1, 1, input);
    assert.deepEqual(answer.difference.facts.fields, {
      ...unchangedFields,
      ticketStatus: "changed",
    });
    assert(!("capture" in answer) && !("decision" in answer));
    const shared = { mode: "shared", captures: [f.capture] };
    const sameCapture = (await f.compare(1, 2, shared)).answer;
    assert.equal(sameCapture.captureMode, "shared");
    assert.deepEqual(sameCapture.difference, correction);
  });

  await t.test("a comparison without one common document set is refused", async () => {
    const refused = async (after: number, input: object, detail: string) =>
      assert.deepEqual(await f.compare(1, after, input), {
        status: 409,
        answer: { error: "Recipe state does not match this request.", detail },
      });
    const otherEntry = await f.register({}, { entryFetchPath: "/en/" });
    const twoPages = await f.register(
      { verification: undefined },
      { documentPaths: ["/", "/more/"] },
    );
    for (const { revision } of [otherEntry, twoPages])
      await refused(
        revision,
        retained,
        "A compared revision reads other documents than the retained capture",
      );
    const missing = { mode: "retained", captureId: randomUUID() };
    await refused(2, missing, "No retained worker capture has this ID");
    const now = t.mock.timers;
    now.enable({ apis: ["Date"], now: run.expiresAt });
    await refused(2, retained, "The retained capture has expired");
    now.reset();

    await registerRecipeDraft(db, { ...f.scope, draftRevision: 99 }, first.binding, {
      version: 1,
      revision: 1,
      recipeId: "declared",
      steps: [
        {
          id: "entry",
          access: { kind: "entry" },
          format: "html",
          edition: { kind: "html", selector: "h1" },
          fields: { lineup: { kind: "html", selector: "li" } },
        },
      ],
    });
    await refused(99, retained, "Compare two executable or two declarative revisions");

    const foreign = await sourceFixture(t);
    await foreign.register({});
    assert.equal(
      (await foreign.compare(1, 1, retained)).answer.detail,
      "The retained capture belongs to another source",
    );
    await db.user.update({ where: { id: foreign.scope.actorId }, data: { role: "EDITOR" } });
    assert.equal((await foreign.compare(1, 1, retained)).status, 403);
  });
});
