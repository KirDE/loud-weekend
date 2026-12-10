import assert from "node:assert/strict";
import test from "node:test";
import {
  programCandidateEvidenceAuthority,
  verifyProgramCandidateEvidence,
} from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://linked-text.example.test";
const sourceUrl = origin + "/";
const childPath = "/assets/module-ver.js";
const childUrl = origin + childPath;
const page = '<head><script type="module" src="' + childPath + '"></script></head>';
const captureTime = "2026-12-10T01:00:00.000Z";
const expiresAt = "2026-12-11T01:00:00.000Z";
const statement = "07.-10. July 2027 | Example City Country";
const jsx = 'r.jsx("p", {className:"date-banner", children:' + JSON.stringify(statement) + "})";
const component = (expression) => "function OfficialHeader() { return " + expression + "; }";
const childBody = component('r.jsx("header",{children:' + jsx + "})");
const binding = recipeBinding.parse({
  version: 1,
  bindingId: "linked-text",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/", childPath],
  linkedText: { documentPath: childPath, selector: "head > script" },
});
const authority = {
  sourceUrl,
  festivalSlug: "linked-text",
  editionYear: 2027,
  allowedFields: ["startDate", "endDate", "city"],
  evidenceAuthority: {
    linkedText: {
      component: "OfficialHeader",
      tag: "p",
      className: "date-banner",
      template: "{range} {year} | {city} Country",
    },
  },
};
const candidate = {
  schemaVersion: 1,
  festivalSlug: authority.festivalSlug,
  sourceUrl,
  fetchedAt: captureTime,
  startDate: "2027-07-07",
  endDate: "2027-07-10",
  city: "Example City",
  evidence: authority.allowedFields.map((field) => ({
    field,
    sourceUrl,
    observedAt: captureTime,
    excerpt: "guest evidence",
  })),
  warnings: [],
  observedEditionYears: [2027],
};
const proposition = { candidate, sourceProof: { document: "document-1", statement } };
const captures = (body = childBody) => [
  { url: sourceUrl, format: "html", body: page, observedAt: captureTime },
  { url: childUrl, format: "text", body, observedAt: captureTime },
];
const take = (url, contentType) => ({
  requestedUrl: url,
  finalUrl: url,
  redirects: [],
  status: 200,
  contentType,
});
const acquisition = [take(sourceUrl, "text/html"), take(childUrl, "text/javascript")];
const recipe = {
  version: 2,
  recipeId: binding.bindingId,
  revision: 1,
  engine: RECIPE_PROGRAM_ENGINE,
  source: "function parse(input) { return " + JSON.stringify(proposition) + "; }",
};

test("requiring an exact active same-origin module link never opens a changed route", async () => {
  const parentMarkers = [
    '<script type="module" src="' + origin + childPath + '"></script>',
    '<script type="module" src="' + childPath + '"></script>',
  ];
  for (const [html, succeeds] of [
    ...parentMarkers.map((marker) => ["<head>" + marker + "</head>", true]),
    ["", false],
    [page.replace(childPath, "/other.js"), false],
    [page.replace(childPath, "https://external.example.test" + childPath), false],
    [page.replace(childPath, "//linked-text.example.test" + childPath), false],
    [page.replace('type="module"', 'type="text/plain"'), false],
    [page.replace('type="module"', 'type="module" crossorigin="Use-Credentials"'), false],
    [page.replace("<head>", '<head><base href="/other/">'), false],
    ["<head>" + parentMarkers.join("") + "</head>", false],
    ["<head><template>" + parentMarkers[0] + "</template></head>", false],
  ]) {
    const calls = [];
    const result = await createProgramAcquirer(async (url, { redirect }) => {
      assert.equal(redirect, "manual");
      calls.push(url);
      return new Response(url === sourceUrl ? html : childBody, {
        headers: { "content-type": url === sourceUrl ? "text/html" : "text/javascript" },
      });
    }, createLocalRecipeOriginBudget(Date.now))(binding);
    assert.deepEqual(calls, succeeds ? [sourceUrl, childUrl] : [sourceUrl]);
    assert.deepEqual(
      result.captures.map(({ format }) => format),
      succeeds ? ["html", "text"] : [],
    );
    assert.equal(result.failures[0]?.reason, succeeds ? undefined : "linkEvidence");
  }
});

test("required child failures preserve existing media, byte and backoff restrictions", async () => {
  for (const [response, reason] of [
    [new Response("gone", { status: 404 }), "http"],
    [new Response(" ", { headers: { "content-type": "text/javascript" } }), "emptyBody"],
    [new Response(null, { status: 302, headers: { location: "/foreign.js" } }), "http"],
    [new Response("slow", { status: 429, headers: { "retry-after": "3600" } }), "http"],
    [
      new Response(childBody, { headers: { "content-type": "text/plain" } }),
      "unexpectedContentType",
    ],
    [
      new Response("x".repeat(512 * 1024 + 1), { headers: { "content-type": "text/javascript" } }),
      "bodyTooLarge",
    ],
  ]) {
    const claims = createLocalRecipeOriginBudget(Date.now);
    const result = await createProgramAcquirer(
      async (url) =>
        url === childUrl
          ? response
          : new Response(page, { headers: { "content-type": "text/html" } }),
      claims,
    )(binding);
    assert.deepEqual(result.captures, []);
    assert.deepEqual(result.acquisition, []);
    assert.equal(result.failures[0].reason, reason);
    assert.equal(result.failures[0].stepId, "document-1");
    if (response.status === 429) assert.equal((await claims(origin)).reason, "originPaused");
  }
});

test("static source evidence is read only from the returned properties of the reviewed component", () => {
  const verify = (body, value = proposition) => {
    const { documents } = programCaptureInput(binding, captures(body));
    return verifyProgramCandidateEvidence(value, documents[0], authority, undefined, documents[1]);
  };
  const result = verify(childBody);
  assert(result.status === "verified");
  assert.deepEqual(result.candidate, candidate);
  assert(
    result.verifiedEvidence.every(
      (item) =>
        item.sourceUrl === childUrl &&
        item.contentHash === sha256Text(childBody) &&
        item.excerpt === statement,
    ),
  );
  for (const body of [
    "// " + jsx + "\n" + component("null"),
    "const decoy = " + JSON.stringify(jsx) + "; " + component("null"),
    jsx + ";" + component("null"),
    component("false && " + jsx),
    "function OfficialHeader() { if (archive) return null; return " + jsx + "; }",
    "function UnreviewedHeader(){return " + jsx + ";} " + component("null"),
    component("[" + jsx + "," + jsx + "]"),
    component(jsx.replace("Example City", "Other City")),
    component(jsx.replace("2027", "2026")),
    component(jsx.replace("07.-10.", "10.-07.")),
    component(jsx.replace("children:", "hidden:true, children:")),
    component(jsx.replace("children:", "...unknown, children:")),
    component('r.jsx("header",{["children"]:' + jsx + "})"),
  ])
    assert.equal(verify(body).status, "blocked", body);
  assert.equal(
    verify(childBody, { ...proposition, candidate: { ...candidate, city: "Other City" } }).status,
    "blocked",
  );
});

test("static source evidence requires ordinary rendered hosts from the return to its text", () => {
  const jsxHost = (tag, children, props = "") =>
    "r.jsx(" + JSON.stringify(tag) + ",{" + props + "children:" + children + "})";
  const verify = (expression, scope = authority) => {
    const { documents } = programCaptureInput(binding, captures(component(expression)));
    return verifyProgramCandidateEvidence(
      proposition,
      documents[0],
      scope,
      undefined,
      documents[1],
    );
  };
  const rendered = jsxHost("header", jsxHost("div", jsx));
  assert.equal(verify(rendered).status, "verified");
  for (const tag of [
    "template",
    "noscript",
    "textarea",
    "script",
    "style",
    "details",
    "select",
    "custom-host",
  ]) {
    assert.equal(verify(jsxHost("header", jsxHost(tag, jsx))).status, "blocked", tag);
  }
  for (const props of [
    "hidden:true,",
    "inert:true,",
    'style:{display:"none"},',
    '"aria-hidden":true,',
  ]) {
    assert.equal(verify(jsxHost("div", jsx, props)).status, "blocked", props);
  }
  assert.equal(verify("[" + jsxHost("template", jsx) + "," + rendered + "]").status, "verified");
  assert.equal(
    verify(jsx.replace('"p"', '"textarea"'), {
      ...authority,
      evidenceAuthority: {
        linkedText: { ...authority.evidenceAuthority.linkedText, tag: "textarea" },
      },
    }).status,
    "blocked",
  );
});

test("the sealed two-document executable replay checks every body and MIME receipt", async () => {
  const proof = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures()));
  assert.equal(proof.status, "parsed");
  const sealed = prepareProgramCaptureSet(binding, recipe, captures(), expiresAt, acquisition, {
    payload: JSON.stringify(proof),
    outcome: { status: "candidate", diagnostic: false },
  });
  const replay = (bodies, manifest = sealed.manifest, digest = sealed.sha256) =>
    verifySealedProgramCaptures(
      binding,
      recipe,
      digest,
      manifest,
      bodies,
      captureTime,
      JSON.stringify(proof),
    );
  assert.equal(replay(captures()).status, "verified");
  assert.equal(replay(captures("changed")).status, "invalid");
  assert.deepEqual(replay(captures().slice(0, 1)), {
    status: "unavailable",
    reason: "missingDocument",
  });
  assert.throws(() =>
    prepareProgramCaptureSet(binding, recipe, captures(), expiresAt, [
      acquisition[0],
      take(childUrl, "text/plain"),
    ]),
  );
  assert.throws(() =>
    prepareProgramCaptureSet(
      binding,
      recipe,
      [{ ...captures()[0], body: page.replace(childPath, "/unapproved.js") }, captures()[1]],
      expiresAt,
      acquisition,
    ),
  );
  assert.throws(() =>
    prepareProgramCaptureSet(
      { ...binding, linkedText: undefined },
      recipe,
      captures(),
      expiresAt,
      acquisition,
    ),
  );
});

test("linked text, catalogue title, and visible locality use distinct approval scopes", () => {
  const catalogueTitle = {
    format: "englishMonthDayChain",
    template: "Lineup - Example Festival {year} - {range}",
    lineup: {
      scopeMarker: "#bill",
      cardMarker: ".card",
      nameAttribute: "data-credit",
      label: ".credit > .label",
      artistLink: "a",
      artistPathPrefix: "/artists/",
      minimumCards: 1,
    },
  };
  assert(programCandidateEvidenceAuthority.safeParse({ catalogueTitle }).success);
  assert(programCandidateEvidenceAuthority.safeParse(authority.evidenceAuthority).success);
  assert(
    !programCandidateEvidenceAuthority.safeParse({ ...authority.evidenceAuthority, catalogueTitle })
      .success,
  );
  const witness = { scope: ".edition", label: { selector: "h2", text: "Dates" }, statement: "p" };
  const visibleLocality = {
    title: "Example Festival 2027",
    format: "germanDottedDayRange",
    separator: " · ",
    primary: witness,
    corroborating: { ...witness, scope: ".footer-dates" },
  };
  assert(programCandidateEvidenceAuthority.safeParse({ visibleLocality }).success);
  for (const other of [authority.evidenceAuthority, { catalogueTitle }]) {
    assert(!programCandidateEvidenceAuthority.safeParse({ ...other, visibleLocality }).success);
  }
});
