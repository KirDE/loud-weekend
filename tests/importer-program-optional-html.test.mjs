import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { validateStoredRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifyRetainedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { proveProgramHtmlChainCaptures } from "../lib/ingestion/recipes/program-captures.ts";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const origin = "https://official.example";
const root = origin + "/";
const recipe = {
  version: 2,
  recipeId: "optional",
  revision: 1,
  engine: "quickjs-wasm-v1",
  source: "function parse(){return {}}",
  verification: "function parse(){return {}}",
};
const pinned = { kind: "pinnedLink", role: "stock", selector: "a", targetPath: "/passes/" };
const news = {
  kind: "firstEditionLink",
  role: "article",
  selector: "a",
  scope: { selector: "section", heading: "h2", text: "News" },
  pathPrefixes: ["/news/{year}-"],
};
const binding = (children, other = {}) => ({
  version: 1,
  bindingId: "optional",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: children.includes(pinned) ? ["/", pinned.targetPath] : ["/"],
  linkedHtml: { children },
  ...other,
});
const parent =
  '<main><section><h2>News</h2><a href="/news/2027-release/">News</a></section>' +
  '<a href="/passes/">Buy</a></main>';
const expiry = new Date(Date.now() + 60_000).toISOString();
const acquire = async (target, html, status = 200) => {
  const calls = [];
  const result = await createProgramAcquirer(async (url) => {
    calls.push(url);
    return new Response(calls.length === 1 ? html : "Confirmed", {
      status: calls.length === 1 ? 200 : status,
      headers: { "content-type": "text/html" },
    });
  }, createLocalRecipeOriginBudget(Date.now))(target);
  return { ...result, calls };
};

test("optional HTML preserves both sibling roles and distinguishes failed requests from absence", async () => {
  const pair = binding([news, pinned]);
  validateStoredRecipeDraft(pair, recipe);
  const single = binding([pinned]);
  const missing = await acquire(single, "<main>No link</main>");
  assert.deepEqual(missing.calls, [root]);
  const { manifest } = prepareProgramCaptureSet(
    single,
    recipe,
    missing.captures,
    expiry,
    missing.acquisition,
  );
  assert.deepEqual(manifest.linkedHtml, [{ role: "stock", outcome: "absent" }]);
  const failed = await acquire(single, parent, 503);
  assert.deepEqual(failed.captures, []);
  assert.equal(failed.failures[0].stepId, "stock");
  const short = parent.replace("/passes/", "/passes");
  assert.deepEqual((await acquire(single, short)).calls, [root]);
  const canonical = {
    ...single,
    linkedHtml: { children: [{ ...pinned, acceptSlashlessLink: true }] },
  };
  assert.deepEqual((await acquire(canonical, short)).calls, [root, origin + "/passes/"]);
  const wrongType = await createProgramAcquirer(
    async () => new Response(new TextEncoder().encode(parent)),
    createLocalRecipeOriginBudget(Date.now),
  )(pair);
  assert.equal(wrongType.failures[0].reason, "unexpectedContentType");
  const full = await acquire(pair, parent);
  assert.deepEqual(full.calls, [root, origin + "/news/2027-release/", origin + "/passes/"]);
  assert.throws(() =>
    prepareProgramCaptureSet(
      pair,
      recipe,
      full.captures.slice(0, 2),
      expiry,
      full.acquisition.slice(0, 2),
    ),
  );
  assert.equal(recipeBinding.safeParse(binding([pinned, pinned])).success, false);
});

test("the registered chooser must return an active in-scope link or explicitly prove absence", async () => {
  const rule = {
    kind: "selectedLink",
    role: "article",
    selector: "a",
    pathPrefix: "/news/",
    discovery:
      'function parse({documents:[doc]}){return {path:cheerio.load(doc.body)("a.current").attr("href")||null}}',
  };
  const target = binding([rule]);
  const current = '<a class="current" href="/news/current/">Release</a>';
  const older = '<a href="/news/previous/">Archive</a>';
  for (const html of [older, older + current]) {
    const { captures, acquisition } = await acquire(target, html);
    assert.equal(captures.length, html === older ? 1 : 2);
    assert.throws(() => prepareProgramCaptureSet(target, recipe, captures, expiry, acquisition));
    const proof = await proveProgramHtmlChainCaptures(target, captures);
    const sealed = prepareProgramCaptureSet(
      target,
      recipe,
      captures,
      expiry,
      acquisition,
      undefined,
      proof,
    );
    const verified = await verifyRetainedProgramCaptures(
      target,
      recipe,
      sealed.sha256,
      sealed.manifest,
      [...captures].reverse(),
      new Date().toISOString(),
    );
    assert.equal(verified.status, "verified");
    const altered = [{ ...captures[0], body: html + older }, ...captures.slice(1)];
    assert.throws(() =>
      prepareProgramCaptureSet(target, recipe, altered, expiry, acquisition, undefined, proof),
    );
    if (captures.length === 2) {
      await assert.rejects(proveProgramHtmlChainCaptures(target, captures.slice(0, 1)));
      await assert.rejects(
        proveProgramHtmlChainCaptures(target, [
          captures[0],
          { ...captures[1], url: origin + "/news/previous/" },
        ]),
      );
    }
  }
  for (const html of [
    current.replace("/news/", "/other/"),
    current.replace("current/", "current/?q=1"),
    current.replace("<a", "<a hidden"),
    current.replace("/news/", "https://foreign.example/news/"),
  ]) {
    const failed = await acquire(target, html);
    assert.equal(failed.failures[0].reason, "linkEvidence");
    assert.deepEqual(failed.calls, [root]);
  }
});

test("optional verifier confirms absence and cannot invent stock or swap sibling evidence", async () => {
  const target = binding([news, pinned]);
  const { captures } = await acquire(target, parent.replace('<a href="/passes/">Buy</a>', ""));
  const [entry, article] = captures.map((item, index) => ({
    ...item,
    stepId: index ? "article" : "entry",
  }));
  const storedVerification = {
    sha256: sha256Text("verification"),
    documentRoles: {
      startDate: "entry",
      endDate: "article",
      ticketsUrl: "stock",
      ticketStatus: "stock",
    },
    completeCandidate: { optionalHtml: true, requiredFields: ["startDate"] },
  };
  const authority = {
    sourceUrl: root,
    festivalSlug: "sample",
    editionYear: 2027,
    profile: "candidate",
    allowedFields: Object.keys(storedVerification.documentRoles),
    evidenceAuthority: { storedVerification },
  };
  const candidate = {
    festivalSlug: "sample",
    schemaVersion: 1,
    sourceUrl: root,
    fetchedAt: entry.observedAt,
    observedEditionYears: [2027],
    startDate: "2027-07-07",
    endDate: "2027-07-10",
    warnings: [],
    evidence: [
      { field: "startDate", sourceUrl: root, observedAt: entry.observedAt },
      {
        field: "endDate",
        sourceUrl: article.url,
        observedAt: entry.observedAt,
      },
    ],
  };
  const report = {
    status: "confirmed",
    editionYear: 2027,
    requiredFields: ["startDate"],
    warnings: [],
    optionalHtml: [
      { role: "article", outcome: "approved", url: article.url },
      { role: "stock", outcome: "absent" },
    ],
    documents: [entry, article].map(({ stepId, url, observedAt }) => ({
      role: stepId,
      url,
      observedAt,
    })),
    claims: candidate.evidence.map(({ field }, i) => ({
      field,
      value: candidate[field],
      role: i ? "article" : "entry",
      excerpt: "Current dates",
    })),
  };
  const check = (proof, data = candidate, secondary = article) =>
    verifyProgramCandidateEvidence(
      { candidate: data },
      [entry, secondary].filter(Boolean),
      authority,
      { version: 4, year: 2027 },
      target,
      { status: "parsed", value: proof },
    );
  assert.equal(check(report).status, "verified");
  assert.equal(check({ ...report, optionalHtml: [] }).status, "blocked");
  assert.equal(
    check({ ...report, optionalHtml: [...report.optionalHtml].reverse() }).status,
    "blocked",
  );
  assert.equal(
    check({ ...report, ordinaryAdmission: true }, { ...candidate, ticketStatus: "available" })
      .status,
    "blocked",
  );
  assert.equal(
    check({ ...report, claims: report.claims.map((item) => ({ ...item, role: "entry" })) }).status,
    "blocked",
  );
  assert.equal(check(report, candidate, { ...article, stepId: "stock" }).status, "blocked");
});

test("localized ticket navigation stays separate from verified ordinary admission", async () => {
  const target = binding([pinned], { entryFetchPath: "/locale/", documentPaths: ["/"] });
  const { captures } = await acquire(target, parent);
  const entry = { ...captures[0], stepId: "entry" };
  const stock = { ...captures[1], stepId: "stock", body: '<a href="/sale/">Official shop</a>' };
  const facts = { startDate: "2027-07-07", endDate: "2027-07-10", ticketsUrl: origin + "/sale/" };
  const documentRoles = {
    startDate: "stock",
    endDate: "stock",
    ticketsUrl: "stock",
    ticketStatus: "stock",
  };
  const authority = {
    profile: "candidate",
    sourceUrl: root,
    festivalSlug: "sample",
    editionYear: 2027,
    allowedFields: Object.keys(documentRoles),
    evidenceAuthority: {
      storedVerification: {
        sha256: sha256Text("verification"),
        documentRoles,
        completeCandidate: { optionalHtml: true, requiredFields: ["startDate"] },
      },
    },
  };
  const candidate = {
    festivalSlug: "sample",
    schemaVersion: 1,
    sourceUrl: root,
    fetchedAt: entry.observedAt,
    observedEditionYears: [2027],
    ...facts,
    warnings: [],
    evidence: Object.keys(facts).map((field) => ({
      field,
      sourceUrl: field === "ticketsUrl" ? facts.ticketsUrl : stock.url,
      observedAt: entry.observedAt,
    })),
  };
  const report = {
    status: "confirmed",
    editionYear: 2027,
    requiredFields: ["startDate"],
    warnings: [],
    ordinaryAdmission: false,
    optionalHtml: [{ role: "stock", outcome: "approved", url: stock.url }],
    documents: [entry, stock].map(({ stepId, url, observedAt }) => ({
      role: stepId,
      url,
      observedAt,
    })),
    claims: candidate.evidence.map(({ field }) => ({
      field,
      value: facts[field],
      role: "stock",
      excerpt: "Current ticket page",
    })),
  };
  const check = (proof, page = stock) =>
    verifyProgramCandidateEvidence(
      { candidate },
      [entry, page].filter(Boolean),
      authority,
      { version: 4, year: 2027 },
      target,
      { status: "parsed", value: proof },
    );
  const result = check(report);
  assert.equal(result.status, "verified");
  assert.equal(result.candidate.ticketSupplement, undefined);
  assert.equal(result.candidate.ticketStatus, undefined);
  assert.equal(result.verifiedEvidence.at(-1).sourceUrl, stock.url);
  assert.equal(check({ ...report, ordinaryAdmission: true }).status, "blocked");
  assert.equal(check({ ...report, ordinaryAdmission: undefined }).status, "blocked");
  assert.equal(
    check(report, { ...stock, body: stock.body.replace("<a", "<a hidden") }).status,
    "blocked",
  );
});
