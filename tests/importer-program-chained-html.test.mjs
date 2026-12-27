import assert from "node:assert/strict";
import test from "node:test";
import { publishLockedProgramCandidate } from "../lib/catalog/publication.ts";
import { serializeCapturedProgramResult } from "../lib/ingestion/recipe-program/protocol.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { runStoredRecipeVerification } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import {
  readApprovedProgramControl,
  readProgramCaptureEvidence,
  RECIPE_WORKER_LABEL,
  storeApprovedProgramControl,
} from "../lib/ingestion/recipes/capture-store.ts";
import { previewRecipeDraft, validateStoredRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { programReviewPreview } from "../lib/ingestion/recipes/program-review-preview.ts";
import {
  prepareProgramSelection,
  programSelectionEvidence,
  programSelectionReceiptKey,
} from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";

const origin = "https://festival.example.test";
const paths = ["/edition/", "/updates/", "/updates/first-announcement/"];
const urls = paths.map((path) => origin + path);
const entry = '<main><a href="/updates/">Updates</a></main>';
const news = `<main><a href="/updates/archived/">Earlier edition</a>
  <a data-edition="2027" href="${paths[2]}">Announcement</a></main>`;
const article = "<article><h1>New announcement</h1></article>";
const headers = { "content-type": "text/html;charset=UTF-8" };
const releaseDate = Date.parse("2026-12-10T01:00:00.000Z");
const checkedAt = new Date(releaseDate + 10_000).toISOString();
const expiresAt = new Date(releaseDate + 80_000).toISOString();
const bindingInput = {
  version: 1,
  bindingId: "chained-html",
  revision: 1,
  origin,
  entryPath: paths[0],
  editionYear: 2027,
  documentPaths: paths.slice(0, 2),
  linkedHtmlChain: {
    first: {
      kind: "pinnedLink",
      role: "updates",
      selector: "a",
      scope: "main",
      targetPath: paths[1],
    },
    second: {
      role: "announcement",
      selector: "a",
      scope: "main",
      pathPrefix: "/updates/",
      discovery: `function parse({documents: [news], editionYear}) {
        const route = new RegExp('data-edition="' + editionYear + '" href="([^"]+)"').exec(news.body);
        return { path: route?.[1] ?? null };
      }`,
    },
  },
};
const recipe = {
  version: 2,
  recipeId: bindingInput.bindingId,
  revision: 1,
  engine: RECIPE_PROGRAM_ENGINE,
  source: `function parse({documents}) {
    return { roles: documents.map(({stepId}) => stepId), article: documents[2].body };
  }`,
};
const partialFields = ["lineup", "status", "ticketsUrl", "ticketStatus"];
const sourceIdentity = { sourceUrl: urls[0], festivalSlug: "example-festival", editionYear: 2027 };
const verifiedRecipe = {
  ...recipe,
  source: `function parse({editionYear, documents: [home, news, announcement]}) {
    const roster = [...announcement.body.matchAll(/<li>([^<]+)<\\/li>/g)].map((match) => match[1]);
    const evidence = Object.entries({
      lineup: announcement.url, status: home.url, ticketsUrl: home.url, ticketStatus: home.url,
    }).map(([field, sourceUrl]) => ({field, sourceUrl, observedAt: home.observedAt}));
    return {candidate: {
      schemaVersion: 1, festivalSlug: "example-festival", sourceUrl: home.url, fetchedAt: home.observedAt,
      evidence, warnings: [], observedEditionYears: [editionYear],
      fieldEditionYears: {startDate: [editionYear], lineup: [editionYear]},
      status: "partial", lineupScope: "announcement", artistListMode: "additive",
      lineup: roster, ticketStatus: "available", ticketsUrl: home.url,
      ticketSupplement: {sourceUrl: home.url, ticketUrl: home.url, editionYear},
    }};
  }`,
  verificationExecution: "perDocument",
  verification: `function parse({editionYear, documents: [{body, stepId, url, observedAt}]}) {
    const report = {status: "confirmed", editionYear, interval: null,
      documents: [{role: stepId, url, observedAt}], claims: []};
    function claim(field, value, excerpt) { return {field, value, role: stepId, excerpt}; }
    if (stepId === "updates") return report;
    if (stepId === "entry" && body.includes(">Ordinary admission available<")) {
      report.claims = [claim("ticketsUrl", url, "Ordinary admission available"),
        claim("ticketStatus", "available", "Ordinary admission available")];
      return report;
    }
    if (stepId === "announcement" && body.includes("2027 announced artists") &&
        body.includes("<li>Synthetic Band</li>")) {
      report.interval = {startDate: "2027-08-19", endDate: "2027-08-22"};
      report.claims = [claim("lineup", ["Synthetic Band"], "Synthetic Band"),
        claim("status", "partial", "2027 announced artists")];
      return {...report, artistListMode: "additive", lineupScope: "announcement"};
    }
    return {status: "withheld"};
  }`,
};
const baseline = { version: 4, year: 2027, startDate: "2027-08-19", endDate: "2027-08-22" };
const announcementWitness =
  "<article><h1>2027 announced artists</h1><ul><li>Synthetic Band</li></ul></article>";
const admissionWitness = entry + "<p>Ordinary admission available</p>";

async function scopedFixture(
  currentRecipe = verifiedRecipe,
  pages = [admissionWitness, news, announcementWitness],
) {
  const binding = recipeBinding.parse(bindingInput);
  const { captures, acquisition, failures } = await fixture(pages).acquire(binding);
  assert.deepEqual(failures, []);
  const chainProof = await proveProgramHtmlChainCaptures(binding, captures);
  const input = programCaptureInput(binding, captures, chainProof);
  const result = await runRecipeProgram(currentRecipe.source, input);
  assert.equal(result.status, "parsed");
  const verification = await runStoredRecipeVerification(currentRecipe, input, binding);
  const authority = {
    ...sourceIdentity,
    profile: "candidate",
    allowedFields: partialFields,
    evidenceAuthority: {
      storedVerification: {
        partialAnnouncement: true,
        sha256: sha256Text(currentRecipe.verification),
        documentRoles: {
          lineup: "announcement",
          status: "announcement",
          ticketsUrl: "entry",
          ticketStatus: "entry",
        },
      },
    },
  };
  const draft = { ...validateStoredRecipeDraft(binding, currentRecipe, 1), editionId: "example" };
  const control = prepareProgramCaptureSet(
    binding,
    currentRecipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    chainProof,
  );
  const selection = {
    version: 1,
    profile: authority.profile,
    allowedFields: authority.allowedFields,
    evidenceAuthority: authority.evidenceAuthority,
    registrationAuditId: "registered",
    authorityAuditId: "approved",
    programSha256: draft.programSha256,
    manifestSha256: control.sha256,
    baselineSha256: jsonDigest(baseline),
    outputSha256: jsonDigest(result.value),
    expiresAt,
    acquisition,
  };
  return {
    binding,
    captures,
    acquisition,
    result,
    verification,
    authority,
    draft,
    chainProof,
    control,
    selection,
  };
}

function fixture(pages = [entry, news, article]) {
  let time = releaseDate;
  const now = () => time++;
  const calls = [];
  const acquire = createProgramAcquirer(
    async (url, options) => {
      calls.push({ url, ...options });
      const body = pages[urls.indexOf(url)];
      assert.ok(body !== undefined, "Unbound request must never reach the test transport");
      return body instanceof Response ? body : new Response(body, { headers });
    },
    createLocalRecipeOriginBudget(now),
    now,
  );
  return { calls, acquire };
}

test("the optional entry proof independently corroborates every exact announcement credit", async () => {
  const f = await scopedFixture();
  const roster = {
    interval: { startDate: baseline.startDate, endDate: baseline.endDate },
    visible: ["Synthetic Band", "Other Band"],
    performers: ["Other Band", "Synthetic Band"],
  };
  const project = (artistRoster, reviewArtistCreation = true) => {
    const storedVerification = {
      ...f.authority.evidenceAuthority.storedVerification,
      ...(reviewArtistCreation && { reviewArtistCreation }),
    };
    const authority = { ...f.authority, evidenceAuthority: { storedVerification } };
    const verification = {
      ...f.verification,
      value: { ...f.verification.value, ...(artistRoster && { artistRoster }) },
    };
    return programReviewPreview(
      f.draft,
      f.captures,
      f.result,
      authority,
      baseline,
      verification,
      f.chainProof,
    );
  };
  assert.deepEqual(project(roster).creationEvidence, {
    role: "entry",
    sourceUrl: urls[0],
    observedAt: f.captures[0].observedAt,
    contentHash: sha256Text(f.captures[0].body),
    verificationSha256: sha256Text(f.draft.recipe.verification),
    interval: roster.interval,
    credits: [{ name: "Synthetic Band", visibleIndex: 0, performerIndex: 1 }],
  });
  assert.equal(project(roster, false).status, "blocked");
  assert.equal(project(null, false).status, "projected");
  for (const invalid of [
    null,
    { ...roster, visible: ["Other Band"] },
    { ...roster, performers: ["Other Band"] },
    { ...roster, visible: ["Synthetic Band", "Synthetic Band"] },
    { ...roster, performers: ["Synthetic Band", "SYNTHETIC BAND"] },
    { ...roster, interval: { ...roster.interval, startDate: "2027-08-20" } },
    { ...roster, visible: [...roster.visible, ...Array(149).fill("Other Band")] },
  ])
    assert.equal(project(invalid).status, "blocked");
});

test("protected chained preflight binds each claim to its role and requires a registered source", async () => {
  const f = await scopedFixture();
  const approval = programSelectionEvidence.parse(f.selection);
  const preflight = await prepareProgramSelection(
    f.draft,
    approval,
    sourceIdentity,
    f.captures,
    baseline,
    checkedAt,
  );
  assert.equal(preflight.status, "verified");
  assert.deepEqual(preflight.documents, f.control.manifest.documents);
  assert.deepEqual(
    programCaptureInput(f.binding, f.captures, preflight.chainProof).documents.map((d) => d.url),
    urls,
  );
  const projection = programReviewPreview(
    f.draft,
    f.captures,
    f.result,
    f.authority,
    baseline,
    f.verification,
    preflight.chainProof,
  );
  assert.equal(projection.status, "projected");
  assert.equal(projection.diagnostic, false);
  assert.deepEqual(projection.announcementInterval, {
    startDate: baseline.startDate,
    endDate: baseline.endDate,
  });
  assert.equal(projection.programCandidate.startDate, undefined);
  assert.equal(projection.programCandidate.endDate, undefined);
  assert.deepEqual(
    projection.preview.documents.map(({ url }) => url),
    urls,
  );
  assert.equal(
    f.result.value.candidate.evidence.find(({ field }) => field === "status").sourceUrl,
    urls[0],
  );
  for (const [field, capture] of [
    ["lineup", f.captures[2]],
    ["status", f.captures[2]],
    ["ticketsUrl", f.captures[0]],
    ["ticketStatus", f.captures[0]],
  ]) {
    const proof = projection.programCandidate.evidence.find((item) => item.field === field);
    assert.equal(proof.sourceUrl, capture.url);
    assert.equal(proof.observedAt, capture.observedAt);
    assert.equal(proof.contentHash, sha256Text(capture.body));
  }
  const state = {
    user: { findUnique: async () => ({ role: "ADMIN" }) },
    importerRecipeActivation: { findUnique: async () => null },
    importerRecipeDraft: { findUnique: async () => f.draft },
    festivalSource: {
      findFirst: async () => null,
      findUnique: async () => ({
        editionId: "example",
        edition: { recordState: "CURRENT", year: 2027, festivalId: "festival" },
        festivalId: "festival",
        editionYear: 2027,
        url: urls[0],
        fetchUrl: null,
        requestHeaders: null,
        followLinkPattern: null,
      }),
    },
    $executeRaw: async () => 0,
  };
  const preview = await previewRecipeDraft(state, { sourceId: "source", revision: 1 }, f.captures);
  assert.deepEqual(preview, {
    ...f.result,
    programSha256: f.draft.programSha256,
    verification: f.verification,
  });
  const readOnly = { $transaction: (fn) => fn(state) };
  await assert.rejects(
    changeRecipeActivation(readOnly, {
      sourceId: "source",
      actorId: "admin",
      expectedGeneration: 0,
      reason: "Reviewed capture",
      target: { revision: 1, captures: f.captures, programEvidence: approval },
    }),
    /registration or source did not match/,
  );
});

test("dormant captures without edition dates stay readable but cannot authorize a selection", async () => {
  const undated = {
    ...verifiedRecipe,
    verification: verifiedRecipe.verification.replace(/      report\.interval = .*\n/, ""),
  };
  const f = await scopedFixture(undated);
  const preview = await previewRecipeDraft(
    { importerRecipeDraft: { findUnique: async () => f.draft } },
    { sourceId: "source", revision: 1 },
    f.captures,
  );
  assert.equal(preview.verification.status, "parsed");
  assert.equal(preview.verification.value.announcementInterval, undefined);
  const wrongBaseline = { ...baseline, startDate: "2027-08-20" };
  const fresh = await scopedFixture();
  for (const [fixture, dates] of [
    [f, baseline],
    [fresh, wrongBaseline],
  ]) {
    const approval = { ...fixture.selection, baselineSha256: jsonDigest(dates) };
    const preflight = await prepareProgramSelection(
      fixture.draft,
      approval,
      sourceIdentity,
      fixture.captures,
      dates,
      checkedAt,
    );
    assert.deepEqual(preflight, {
      status: "blocked",
      reason: "Executable announcement interval does not match the reviewed edition",
    });
  }
});

test("retained worker and control captures reconstruct chain proof in recorded order", async () => {
  const f = await scopedFixture();
  let inserted;
  const db = {
    $queryRaw: async () => [{ charged: 0n, sourceCharged: 0n }],
    importerRecipeCaptureRun: {
      async create({ data }) {
        inserted = data;
        return data;
      },
    },
  };
  const scope = { sourceId: "source", draft: f.draft, actorId: "admin" };
  await assert.rejects(
    storeApprovedProgramControl(db, scope, f.captures, f.acquisition, checkedAt),
    /exact chained HTML discovery proof/,
  );
  await storeApprovedProgramControl(db, scope, f.captures, f.acquisition, checkedAt, f.chainProof);
  const pinned = {
    id: "pin",
    sourceId: "source",
    revision: 1,
    generation: 1,
    claimedAt: new Date(releaseDate),
    catalogueContext: null,
  };
  const rowsFrom = (bodies) => ({
    user: { findUnique: async () => ({ role: "ADMIN" }) },
    importerRecipeCaptureRun: {
      findUnique: async ({ where }) => {
        assert.equal(where.id, "capture");
        if (where.recordedBy) assert.equal(where.recordedBy, RECIPE_WORKER_LABEL);
        return row;
      },
    },
    importerRecipeCaptureBody: { findMany: async () => [...bodies].reverse() },
  });
  let row = { ...inserted, draft: f.draft, pin: null };
  const now = new Date(Date.parse(checkedAt) + 1_000).toISOString();
  const restored = await readApprovedProgramControl(
    rowsFrom(inserted.bodies.create),
    {
      id: "capture",
      sourceId: "source",
      draft: f.draft,
      manifestSha256: row.manifestSha256,
      expiresAt: row.expiresAt.toISOString(),
    },
    now,
  );
  assert.deepEqual(
    programCaptureInput(f.binding, restored.captures, restored.chainProof).documents.map(
      (d) => d.url,
    ),
    urls,
  );
  const payload = serializeCapturedProgramResult(f);
  const sealed = prepareProgramCaptureSet(
    f.binding,
    f.draft.recipe,
    f.captures,
    expiresAt,
    f.acquisition,
    { payload, outcome: { status: "candidate", diagnostic: false } },
    f.chainProof,
  );
  row = {
    manifest: sealed.manifest,
    manifestSha256: sealed.sha256,
    pin: pinned,
    draft: f.draft,
    recordedAt: new Date(checkedAt),
    expiresAt: new Date(expiresAt),
  };
  const storedBodies = [...f.captures.map(({ body }) => body), payload].map((body, position) => ({
    position,
    body: Buffer.from(body),
  }));
  const key = { id: "capture", actorId: "admin" };
  const worker = await readProgramCaptureEvidence(rowsFrom(storedBodies), key, now);
  assert.equal(worker.status, "verified");
  assert.deepEqual(worker.programResult, f.result);
  assert.deepEqual(worker.verificationResult, f.verification);
  assert.deepEqual(
    programCaptureInput(f.binding, worker.captures, worker.chainProof).documents.map((d) => d.url),
    urls,
  );
  assert.deepEqual(await readProgramCaptureEvidence(rowsFrom(storedBodies.slice(1)), key, now), {
    status: "unavailable",
    reason: "missingDocument",
  });
  const altered = structuredClone(storedBodies);
  altered[1].body = Buffer.from(news.replace("2027", "2026"));
  assert.deepEqual(await readProgramCaptureEvidence(rowsFrom(altered), key, now), {
    status: "invalid",
  });
});

test("a withheld or role-mismatched verifier cannot authorize a chained selection", async () => {
  const held = await scopedFixture(verifiedRecipe, [
    admissionWitness,
    news,
    announcementWitness.replace("2027 announced artists", "2026 announced artists"),
  ]);
  assert.deepEqual(held.verification, { status: "parsed", value: { status: "withheld" } });
  const projection = programReviewPreview(
    held.draft,
    held.captures,
    held.result,
    held.authority,
    baseline,
    held.verification,
    held.chainProof,
  );
  assert.equal(projection.diagnostic, true);
  assert.deepEqual(projection.programCandidate.evidence, []);
  assert.equal(projection.programCandidate.lineup, undefined);
  const rejected = await prepareProgramSelection(
    held.draft,
    held.selection,
    sourceIdentity,
    held.captures,
    baseline,
    checkedAt,
  );
  assert.equal(rejected.status, "blocked");
  assert.equal(rejected.reason, "Candidate cannot authorize selection");
  const soldOut = await scopedFixture(verifiedRecipe, [
    admissionWitness,
    news,
    announcementWitness.replace("<ul>", "<p>All festival tickets are sold out.</p><ul>"),
  ]);
  const contradicted = programReviewPreview(
    soldOut.draft,
    soldOut.captures,
    soldOut.result,
    soldOut.authority,
    baseline,
    soldOut.verification,
    soldOut.chainProof,
  );
  assert.equal(contradicted.diagnostic, true);
  assert.deepEqual(contradicted.programCandidate.warnings, [
    'A page says that the festival is sold out: "All festival tickets are sold out."',
    "Reviewed source verification withheld facts",
  ]);
  const good = await scopedFixture();
  const verification = structuredClone(good.verification);
  verification.value.claims.find(({ field }) => field === "status").role = "entry";
  assert.equal(
    programReviewPreview(
      good.draft,
      good.captures,
      good.result,
      good.authority,
      baseline,
      verification,
      good.chainProof,
    ).status,
    "blocked",
  );
  const unsafeScope = structuredClone(good.authority);
  unsafeScope.evidenceAuthority.storedVerification.documentRoles.status = "entry";
  assert.equal(
    programReviewPreview(
      good.draft,
      good.captures,
      good.result,
      unsafeScope,
      baseline,
      good.verification,
      good.chainProof,
    ).status,
    "blocked",
  );
});

test("the locked canonical writer uses the entry ticket proof and never writes the article fields", async () => {
  const f = await scopedFixture();
  const approval = programSelectionEvidence.parse(f.selection);
  const selected = await prepareProgramSelection(
    f.draft,
    approval,
    sourceIdentity,
    f.captures,
    baseline,
    checkedAt,
  );
  assert.equal(selected.status, "verified");
  const projected = programReviewPreview(
    f.draft,
    f.captures,
    f.result,
    f.authority,
    baseline,
    f.verification,
    f.chainProof,
  );
  assert.equal(projected.status, "projected");
  const artist = {
    id: "artist",
    slug: "synthetic-band",
    name: "Synthetic Band",
    identityState: "LINKED",
    aliases: [],
  };
  const catalogue = {
    ...baseline,
    festivalId: "festival-id",
    editionId: "example",
    status: "PARTIAL",
    completeness: "PARTIAL",
    organizerName: null,
    organizerPublicationId: null,
    lineup: [{ artistId: "artist", artist, status: "ANNOUNCED", billing: "LINEUP", position: 0 }],
    tickets: { ticketStatus: "SOLD_OUT", ticketsUrl: urls[0], provenanceSha256: "a".repeat(64) },
  };
  const source = {
    id: "source",
    parserKey: "official_markup",
    editionId: "example",
    editionYear: 2027,
    festivalId: "festival-id",
    festivalSlug: sourceIdentity.festivalSlug,
    url: urls[0],
    strategies: ["official_markup"],
    fetchUrl: null,
    followLinkPattern: null,
    requestHeaders: null,
    edition: { recordState: "CURRENT", festivalId: "festival-id", year: 2027 },
  };
  const policy = { announcementInterval: projected.announcementInterval };
  const updates = [];
  const clocks = [];
  const effects = [];
  const evidence = projected.programCandidate.evidence.map((item, index) => ({
    ...item,
    id: "evidence-" + index,
    observedAt: new Date(item.observedAt),
    observedValue: projected.programCandidate[item.field],
  }));
  const edition = {
    id: "example",
    year: 2027,
    status: "PARTIAL",
    completeness: "PARTIAL",
    ticketStatus: "SOLD_OUT",
    ticketsUrl: urls[0],
    startDate: new Date(baseline.startDate),
    endDate: new Date(baseline.endDate),
  };
  const festival = {
    id: "festival-id",
    slug: source.festivalSlug,
    name: "Example Festival",
    country: "France",
    countryCode: "FR",
    officialUrl: urls[0],
    updatedAt: new Date(releaseDate),
    genres: [],
    editions: [edition],
  };
  const tx = {
    festival: { findUnique: async () => festival },
    artist: { findMany: async () => [artist] },
    editionProvenance: { findFirst: async () => null },
    festivalEdition: {
      update: async ({ data }) => updates.push(data),
      updateMany: async ({ data }) => clocks.push(data),
    },
    catalogPublication: {
      findUnique: async () => null,
      create: async ({ data }) => ({ id: "publication", ...data }),
    },
    ingestionNotificationOutbox: { createMany: async ({ data }) => effects.push(...data) },
    importerRecipeActivation: { findUnique: async () => ({ revision: 1, generation: 1 }) },
    importerRecipeDraft: { findUnique: async () => f.draft },
    festivalSource: { findUnique: async () => source, findFirst: async () => source },
  };
  const plan = await planProgramCandidate(tx, catalogue, projected.programCandidate, policy);
  assert.equal(plan.announcementDecision, "ordinaryAdmission");
  const payload = serializeCapturedProgramResult(f);
  const sealed = prepareProgramCaptureSet(
    f.binding,
    f.draft.recipe,
    f.captures,
    expiresAt,
    f.acquisition,
    { payload, outcome: { status: "candidate", diagnostic: false } },
    f.chainProof,
  );
  tx.importerRecipeCaptureRun = {
    findFirst: async () => ({
      revision: 1,
      sourceId: source.id,
      recordedBy: RECIPE_WORKER_LABEL,
      manifest: sealed.manifest,
      manifestSha256: sealed.sha256,
      pin: { generation: 1 },
      draft: { binding: f.binding },
    }),
  };
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    f.draft,
  );
  tx.adminAuditEntry = {
    findMany: async () => [
      {
        createdAt: new Date(checkedAt),
        afterValue: {
          revision: 1,
          generation: 1,
          editionId: "example",
          documents: selected.documents,
          programProof: selected.programProof,
        },
        metadata: { [programSelectionReceiptKey]: "0".repeat(64) },
      },
    ],
    findUnique: async () => ({
      afterValue: { editionId: "example", revision: 1, programSha256: f.draft.programSha256 },
    }),
    findFirst: async () => ({
      id: approval.authorityAuditId,
      actorId: "admin",
      afterValue: {
        sourceSha256,
        pairSha256,
        verificationSha256,
        version: 1,
        legacyCommitSha: "0".repeat(40),
        inventoryEvidenceSha256: "a".repeat(64),
        transport: "composedDocuments",
        fields: ["lineup", "status", "ordinaryAdmission"],
        effects: ["publication", "manualReview", "otherNotifications"],
      },
    }),
  };
  const stored = {
    id: "candidate",
    festivalSlug: source.festivalSlug,
    sourceYear: 2027,
    publishable: true,
    reviewState: "PENDING",
    normalized: plan.result.candidate,
    evidence,
    attempt: {
      festivalSlug: source.festivalSlug,
      requestedUrl: source.url,
      finalUrl: source.url,
      httpStatus: 200,
      endedAt: new Date(checkedAt),
    },
    diffs: plan.result.changes.map(({ field, before, after, reviewRequired }) => ({
      field,
      beforeValue: before,
      afterValue: after,
      reviewRequired,
    })),
  };
  tx.ingestionCandidate = { findUnique: async () => stored, update: async () => undefined };
  const input = {
    result: plan.result,
    notificationEvents: plan.notificationEvents,
    sourceCommit: "0".repeat(40),
    captureId: "capture",
    attemptId: "attempt",
    editionId: "example",
  };
  const entryProof = evidence.find(({ field }) => field === "ticketStatus");
  entryProof.contentHash = sealed.manifest.documents[2].sha256;
  await assert.rejects(
    publishLockedProgramCandidate(tx, input),
    /does not match the persisted candidate evidence/,
  );
  assert.deepEqual(updates, []);
  entryProof.contentHash = sealed.manifest.documents[0].sha256;
  const publication = await publishLockedProgramCandidate(tx, input);
  assert.deepEqual(updates, [{ ticketStatus: "AVAILABLE" }]);
  assert.equal(clocks[0].sourceUpdatedAt.toISOString(), f.captures[0].observedAt);
  assert.deepEqual(publication.fields, ["ticketStatus"]);
  assert.equal(publication.playlistRefreshRequested, false);
  assert.deepEqual(
    effects.map(({ event }) => event.type),
    ["TICKETS_ON_SALE"],
  );
});

test("the captured first hop supplies the single chooser input and sealed same-origin child", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const f = fixture();
  const collected = await f.acquire(binding);
  const { captures, acquisition } = collected;
  assert.deepEqual(collected.failures, []);
  assert.deepEqual(
    f.calls.map(({ url }) => url),
    urls,
  );
  assert.ok(
    f.calls.every(({ signal, redirect }) => signal === f.calls[0].signal && redirect === "manual"),
  );
  assert.deepEqual(f.calls[1].linkedHtmlParent, captures[0]);
  assert.deepEqual(f.calls[2].linkedHtmlParent, captures[1]);
  const chainProof = await proveProgramHtmlChainCaptures(binding, captures);
  const input = programCaptureInput(binding, captures, chainProof);
  const result = await runRecipeProgram(recipe.source, input);
  assert.deepEqual(result, {
    status: "parsed",
    value: { roles: ["entry", "updates", "announcement"], article },
  });
  const sealed = prepareProgramCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    chainProof,
  );
  assert.equal(sealed.manifest.version, 3);
  assert.deepEqual(sealed.manifest.linkedHtml, [
    { role: "updates", outcome: "approved", url: urls[1] },
    { role: "announcement", outcome: "approved", url: urls[2] },
  ]);
  assert.deepEqual(
    sealed.manifest.documents.map(({ url }) => url),
    urls,
  );
  const replayProof = await proveProgramHtmlChainCaptures(binding, sealed.captures);
  const replay = verifySealedProgramCaptures(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    sealed.captures,
    checkedAt,
    undefined,
    replayProof,
  );
  assert.equal(replay.status, "verified");
  assert.deepEqual(replay.captures, captures);

  const preview = await previewRecipeDraft(
    {
      importerRecipeDraft: {
        async findUnique() {
          return { binding, recipe, revision: 1, editionId: "example" };
        },
      },
    },
    { sourceId: "example", revision: 1 },
    captures,
  );
  const { programSha256, ...output } = preview;
  assert.match(programSha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(output, result);
  assert.deepEqual(await prepareProgramSelection({ binding }, null, {}, [], null, checkedAt), {
    status: "blocked",
    reason: "Executable recipe with chained HTML requires reviewed activation support",
  });
});

test("no continuation from invalid or paused parents, a withheld route or non-HTML response", async () => {
  const binding = recipeBinding.parse(bindingInput);
  for (const [pages, callCount, failure] of [
    [
      [entry.replace("href=", "hidden href="), news, article],
      1,
      { reason: "linkEvidence", stepId: "updates" },
    ],
    [
      [entry, news.replace("2027", "2026"), article],
      2,
      { reason: "linkEvidence", stepId: "announcement" },
    ],
    [
      [entry, news.replace("<a data-edition", "<a hidden data-edition"), article],
      2,
      { reason: "linkEvidence", stepId: "announcement" },
    ],
    [
      [entry, news.replace(paths[2], "https://other.example.test/updates/foreign/"), article],
      2,
      { reason: "linkEvidence", stepId: "announcement" },
    ],
    [
      [entry, news, new Response("wrong", { headers: { "content-type": "text/plain" } })],
      3,
      { reason: "unexpectedContentType", stepId: "announcement" },
    ],
  ]) {
    const f = fixture(pages);
    assert.deepEqual(await f.acquire(binding), {
      captures: [],
      acquisition: [],
      failures: [failure],
    });
    assert.equal(f.calls.length, callCount);
  }
  const paused = fixture([
    entry,
    new Response(null, { status: 429, headers: { "retry-after": "9" } }),
    article,
  ]);
  const first = await paused.acquire(binding);
  assert.deepEqual(first.failures, [{ reason: "http", status: 429, stepId: "updates" }]);
  assert.equal((await paused.acquire(binding)).failures[0].reason, "originPaused");
  assert.equal(paused.calls.length, 2);
});

test("sealing and replay fail on changed route, exact body, chronology or acquisition receipt", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const { captures, acquisition } = await fixture().acquire(binding);
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  assert.throws(() => prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition));
  const sealed = prepareProgramCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    proof,
  );
  const mutable = [...captures];
  mutable[1] = { ...captures[1], body: captures[1].body.replace(paths[2], "/updates/archived/") };
  await assert.rejects(proveProgramHtmlChainCaptures(binding, mutable), /cannot prove/);
  mutable[1] = { ...captures[1], body: captures[1].body + "<!-- edited bytes -->" };
  assert.throws(
    () => programCaptureInput(binding, mutable, proof),
    /exact chained HTML discovery proof/,
  );
  const newProof = await proveProgramHtmlChainCaptures(binding, mutable);
  const invalid = verifySealedProgramCaptures(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    mutable,
    checkedAt,
    undefined,
    newProof,
  );
  assert.equal(invalid.status, "invalid");
  mutable[1] = { ...captures[1], observedAt: "2026-12-09T01:00:00.000Z" };
  await assert.rejects(proveProgramHtmlChainCaptures(binding, mutable), /cannot prove/);
  const changedReceipt = [...acquisition];
  changedReceipt[2] = { ...acquisition[2], finalUrl: urls[1] };
  assert.throws(
    () =>
      prepareProgramCaptureSet(
        binding,
        recipe,
        captures,
        expiresAt,
        changedReceipt,
        undefined,
        proof,
      ),
    (error) => error.issues?.some(({ path }) => path[0] === "documents" && path[1] === 2),
  );
});

test("chained discovery signs the same binding snapshot that the chooser used", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const reviewedBinding = structuredClone(binding);
  const { captures, acquisition } = await fixture().acquire(binding);
  const pending = proveProgramHtmlChainCaptures(binding, captures);
  binding.linkedHtmlChain.second.discovery =
    'function parse() { return { path: "/updates/archived/" }; }';
  const proof = await pending;

  assert.throws(
    () =>
      prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition, undefined, proof),
    /exact chained HTML discovery proof/,
  );
  const input = programCaptureInput(reviewedBinding, captures, proof);
  assert.equal(input.documents[2].url, urls[2]);
  await assert.rejects(proveProgramHtmlChainCaptures(binding, captures), /cannot prove/);
});

test("the native request rejects a chained child without its exact active parent before DNS", async () => {
  const binding = recipeBinding.parse(bindingInput);
  const { captures } = await fixture().acquire(binding);
  let dnsCalls = 0;
  const native = createNativeRecipeRequest(binding, async () => {
    dnsCalls++;
    return [];
  });
  const signal = new AbortController().signal;
  for (const [url, linkedHtmlParent] of [
    [urls[2], undefined],
    [urls[2], captures[0]],
    [urls[1], captures[1]],
    [urls[2] + "?query", captures[1]],
  ])
    await assert.rejects(
      native(url, { signal, linkedHtmlParent }),
      /outside its registered binding/,
    );
  assert.equal(dnsCalls, 0);
});
