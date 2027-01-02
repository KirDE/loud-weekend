import "./support/in-process-recipe-sandbox.mjs";
import { PROGRAM_PAGE_BYTES } from "../lib/ingestion/program-budgets.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import test from "node:test";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { discoverProgramHtmlChildren } from "../lib/ingestion/recipes/program-html-links.ts";
import { prepareProgramSelection } from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";

const time = Date.parse("2026-10-29T10:00:00.000Z");
const checkedAt = new Date(time + 60_000).toISOString();
const expiresAt = new Date(time + 86_400_000).toISOString();
const html = { "content-type": "text/html" };
const origin = "https://tuska.fi";
const editions = [
  {
    language: "fi",
    entryPath: "/",
    ticketPath: "/liput/",
    prefix: "/tuska-",
    heading: "Uutiset",
    newsPath: "/tuska-2027-lisaa-bandeja-soittopaivat-julki-ja-kaikki-liput-myyntiin/",
  },
  {
    language: "en",
    entryPath: "/en/",
    ticketPath: "/en/tickets/",
    prefix: "/en/tuska-",
    heading: "News",
    newsPath: "/en/tuska-2027-more-bands-announced-daily-lineup-revealed-and-all-tickets-on-sale/",
  },
];

async function fixture({ language, entryPath, ticketPath, prefix, heading, newsPath }) {
  const [parent, article, ticket] = await Promise.all(
    ["home", "news", "tickets"].map((kind) =>
      readFile(
        new URL(
          "../tests/fixtures/official-markup/tuska-" + kind + "-" + language + "-20261029.html",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );
  const entryUrl = origin + entryPath;
  const newsUrl = origin + newsPath;
  const ticketUrl = origin + ticketPath;
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "linked-html-" + language,
    revision: 1,
    editionYear: 2027,
    origin,
    entryPath,
    documentPaths: [entryPath, ticketPath],
    linkedHtml: {
      children: [
        {
          kind: "firstEditionLink",
          role: "news",
          selector: ".card-link-overlay",
          scope: { selector: ".block-article-highlights", heading: "h2", text: heading },
          pathPrefixes: [prefix + "{year}-"],
        },
        {
          kind: "pinnedLink",
          role: "admission",
          selector: "nav > a",
          targetPath: ticketPath,
        },
      ],
    },
  });
  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: binding.revision,
    engine: RECIPE_PROGRAM_ENGINE,
    source:
      "function parse(input) { return { candidate: { documents: " +
      "input.documents.map(({stepId,url}) => [stepId,url]) } }; }",
  };
  return {
    entryUrl,
    newsUrl,
    ticketUrl,
    parent,
    binding,
    recipe,
    bodies: new Map([
      [entryUrl, parent],
      [newsUrl, article],
      [ticketUrl, ticket],
    ]),
    otherNews: origin + prefix + "2027-another-update/",
  };
}

function acquire(f, responses = new Map(), claims = createLocalRecipeOriginBudget(() => time)) {
  const calls = [];
  const signals = new Set();
  let elapsed = 0;
  const result = createProgramAcquirer(
    async (url, options) => {
      assert.equal(options.redirect, "manual");
      calls.push(url);
      signals.add(options.signal);
      if (url !== f.entryUrl) {
        assert.equal(options.linkedHtmlParent.url, f.entryUrl);
        assert.equal(options.linkedHtmlParent.body, f.parent);
      }
      return responses.get(url) ?? new Response(f.bodies.get(url), { headers: html });
    },
    claims,
    () => time + elapsed++,
  )(f.binding);
  return { calls, signals, result };
}

test("both retained locale routes use first eligible news, approved tickets and one exact sealed capture", async () => {
  for (const edition of editions) {
    const f = await fixture(edition);
    const order = [f.entryUrl, f.newsUrl, f.ticketUrl];
    const request = acquire(f);
    const { captures, acquisition, failures } = await request.result;
    assert.deepEqual(failures, []);
    assert.deepEqual(request.calls, order);
    assert.equal(request.signals.size, 1);
    assert.deepEqual(
      acquisition.map((receipt) => receipt.finalUrl),
      order,
    );
    assert.deepEqual(
      captures.map(({ observedAt }) => observedAt),
      [0, 1, 2].map((n) => new Date(time + n).toISOString()),
    );
    const result = await runRecipeProgram(
      f.recipe.source,
      programCaptureInput(f.binding, captures),
    );
    const documents = [
      ["entry", f.entryUrl],
      ["news", f.newsUrl],
      ["admission", f.ticketUrl],
    ];
    assert.deepEqual(result, { status: "parsed", value: { candidate: { documents } } });

    const payload = JSON.stringify(result);
    const sealed = prepareProgramCaptureSet(f.binding, f.recipe, captures, expiresAt, acquisition, {
      payload,
      outcome: { status: "candidate", diagnostic: false },
    });
    assert.deepEqual(sealed.manifest.linkedHtml, [
      { role: "news", outcome: "approved", url: f.newsUrl },
      { role: "admission", outcome: "approved", url: f.ticketUrl },
    ]);
    const replay = (bodies, manifest = sealed.manifest) =>
      verifySealedProgramCaptures(
        f.binding,
        f.recipe,
        sha256Text(JSON.stringify(manifest)),
        manifest,
        bodies,
        checkedAt,
        payload,
      );
    const verified = replay(captures.toReversed());
    assert.equal(verified.status, "verified");
    assert.deepEqual(verified.captures, captures);
    assert.equal(replay(captures.slice(0, 2)).reason, "missingDocument");
    assert.equal(
      replay([{ ...captures[0], body: f.parent + "changed" }, ...captures.slice(1)]).status,
      "invalid",
    );
    assert.throws(
      () =>
        prepareProgramCaptureSet(
          f.binding,
          f.recipe,
          [
            captures[0],
            { ...captures[1], observedAt: new Date(time - 1).toISOString() },
            captures[2],
          ],
          expiresAt,
          acquisition,
        ),
      /in order/,
    );
    const withoutMedia = acquisition.with(1, { ...acquisition[1], contentType: null });
    assert.throws(() =>
      prepareProgramCaptureSet(f.binding, f.recipe, captures, expiresAt, withoutMedia),
    );

    // Even an internally consistent rehash of the manifest cannot authorize an alternate current news route.
    const substituted = structuredClone(sealed.manifest);
    substituted.linkedHtml[0].url = f.otherNews;
    substituted.documents[1].url = f.otherNews;
    substituted.documents[1].acquisition.requestedUrl = f.otherNews;
    substituted.documents[1].acquisition.finalUrl = f.otherNews;
    assert.equal(
      replay(captures.with(1, { ...captures[1], url: f.otherNews }), substituted).status,
      "invalid",
    );
    const wrongRole = structuredClone(sealed.manifest);
    wrongRole.linkedHtml.reverse();
    assert.equal(replay(captures, wrongRole).status, "invalid");

    const catalogue = { version: 4 };
    const selected = await prepareProgramSelection(
      { binding: f.binding, recipe: f.recipe, programSha256: sealed.manifest.programSha256 },
      {
        profile: "candidate",
        allowedFields: ["lineup"],
        baselineSha256: jsonDigest(catalogue),
      },
      { sourceUrl: f.entryUrl, editionYear: f.binding.editionYear },
      captures,
      catalogue,
      checkedAt,
    );
    assert.equal(selected.status, "blocked");
    assert.match(JSON.stringify(selected), /requires one exact approved HTML document/u);
  }
});

test("ineligible links never substitute for the first visible same-edition link", async () => {
  const f = await fixture(editions[1]);
  const candidate = (href, attributes = "") =>
    '<a class="card-link-overlay" href="' + href + '" ' + attributes + ">News</a>";
  const outside = candidate("/en/tuska-2027-outside/");
  const controls = [
    candidate("/en/tuska-2026-archive/"),
    candidate("/en/tuska-2027-hidden/", "hidden"),
    candidate("/en/tuska-2027-disabled/", 'aria-disabled="true"'),
    "<details>" + candidate("/en/tuska-2027-collapsed/") + "</details>",
    "<nav>" + candidate("/en/tuska-2027-navigation/") + "</nav>",
    "<aside>" + candidate("/en/tuska-2027-aside/") + "</aside>",
    '<div role="complementary">' + candidate("/en/tuska-2027-related/") + "</div>",
    "<footer>" + candidate("/en/tuska-2027-footer/") + "</footer>",
    candidate("https://other.example/en/tuska-2027-foreign/"),
    candidate("//tuska.fi/en/tuska-2027-protocol-relative/"),
    candidate("/en/tuska-2027-query/?unexpected=1"),
    candidate("/en/tuska-2027-" + "x".repeat(200) + "/"),
  ].join("");
  f.parent = f.parent
    .replace("<section", outside + "<section")
    .replace("</h2>", "</h2>" + controls);
  f.bodies.set(f.entryUrl, f.parent);
  const proven = acquire(f);
  assert.deepEqual((await proven.result).failures, []);
  assert.deepEqual(proven.calls, [f.entryUrl, f.newsUrl, f.ticketUrl]);

  f.parent = f.parent
    .replaceAll(
      /href="https:\/\/tuska\.fi\/en\/tuska-2027-/gu,
      'href="https://tuska.fi/en/tuska-2026-',
    )
    .replace(f.ticketUrl, origin + "/en/other-tickets/");
  f.bodies.set(f.entryUrl, f.parent);
  const absent = acquire(f);
  const { captures, acquisition, failures } = await absent.result;
  assert.deepEqual(failures, []);
  assert.deepEqual(absent.calls, [f.entryUrl]);
  assert.deepEqual(
    programCaptureInput(f.binding, captures).documents.map((doc) => doc.stepId),
    ["entry"],
  );
  const sealed = prepareProgramCaptureSet(f.binding, f.recipe, captures, expiresAt, acquisition);
  assert.deepEqual(sealed.manifest.linkedHtml, [
    { role: "news", outcome: "absent" },
    { role: "admission", outcome: "absent" },
  ]);
  assert.equal(
    verifySealedProgramCaptures(
      f.binding,
      f.recipe,
      sealed.sha256,
      sealed.manifest,
      captures,
      checkedAt,
    ).status,
    "verified",
  );

  const absentParent = f.parent;
  f.parent = absentParent.replace(origin + "/en/other-tickets/", f.ticketUrl);
  f.bodies.set(f.entryUrl, f.parent);
  const optional = acquire(f);
  const onlyAdmission = await optional.result;
  assert.deepEqual(onlyAdmission.failures, []);
  assert.deepEqual(optional.calls, [f.entryUrl, f.ticketUrl]);
  const mixed = prepareProgramCaptureSet(
    f.binding,
    f.recipe,
    onlyAdmission.captures,
    expiresAt,
    onlyAdmission.acquisition,
  );
  assert.deepEqual(mixed.manifest.linkedHtml, [
    { role: "news", outcome: "absent" },
    { role: "admission", outcome: "approved", url: f.ticketUrl },
  ]);
  for (const changed of [
    '<base href="/unexpected/">' + absentParent,
    absentParent.replace(/<h2[^>]*>.*?<\/h2>/u, "<h2>Other section</h2>"),
    absentParent.replace("</h2>", "<span hidden>decoy</span></h2>"),
    absentParent.replace("<h2", "<aside><h2").replace("</h2>", "</h2></aside>"),
    absentParent + absentParent.match(/<section[\s\S]*?<\/section>/u)[0],
    absentParent.replace("<section", "<aside><section").replace("</section>", "</section></aside>"),
  ]) {
    f.parent = changed;
    f.bodies.set(f.entryUrl, changed);
    const invalid = acquire(f);
    assert.deepEqual(
      (await invalid.result).failures.map((item) => item.reason),
      ["linkEvidence"],
    );
    assert.deepEqual(invalid.calls, [f.entryUrl]);
  }
});

test("an approved news heading in capitals is recognized in every alphabet", async () => {
  const { binding, entryUrl, parent } = await fixture(editions[1]);
  binding.linkedHtml.children[0].scope.text = "Νεες ειδησεις";
  const discover = (heading) => {
    const body = parent.replace("NEWS</h2>", heading + "</h2>");
    const capture = { url: entryUrl, format: "html", observedAt: checkedAt, body };
    return discoverProgramHtmlChildren(binding, capture).status;
  };
  assert.equal(discover("ΝΕΕΣ ΕΙΔΗΣΕΙΣ"), "proved");
  assert.equal(discover("ΝΕΕΣ ΕΚΔΗΛΩΣΕΙΣ"), "invalid");
});

test("many headings inside each other make the approved news section ambiguous", async () => {
  const { binding, entryUrl, parent } = await fixture(editions[1]);
  const discover = (levels) => {
    const body = parent.replace("</h2>", "$&" + "<h2><object>".repeat(levels));
    const capture = { url: entryUrl, format: "html", observedAt: checkedAt, body };
    return withinCpuBudget(() => discoverProgramHtmlChildren(binding, capture));
  };
  assert.equal(discover(0).status, "proved");
  assert.deepEqual(discover(600), { status: "invalid", role: "news" });
});

test("non-editorial ARIA role tokens cannot authorize news routes", async () => {
  const f = await fixture(editions[1]);
  const retained = f.parent;
  for (const role of [
    "navigation region",
    " navigation ",
    "contentinfo region",
    "region\tcomplementary",
  ]) {
    f.parent = retained
      .replace("<section", '<div role="' + role + '"><section')
      .replace("</section>", "</section></div>");
    f.bodies.set(f.entryUrl, f.parent);
    const rejected = acquire(f);
    assert.deepEqual(
      (await rejected.result).failures,
      [{ reason: "linkEvidence", stepId: "news" }],
      role,
    );
    assert.deepEqual(rejected.calls, [f.entryUrl], role);
  }
  f.parent = retained.replace(
    "</h2>",
    '</h2><div role="navigation region">' +
      '<a class="card-link-overlay" href="' +
      f.otherNews +
      '">Related links</a></div>',
  );
  f.bodies.set(f.entryUrl, f.parent);
  const proven = acquire(f);
  assert.deepEqual((await proven.result).failures, []);
  assert.deepEqual(proven.calls, [f.entryUrl, f.newsUrl, f.ticketUrl]);
});

test("failure of an accepted child discards the whole collection and retains the shared origin backoff", async () => {
  const f = await fixture(editions[1]);
  for (const [url, response, reason, role] of [
    [f.newsUrl, new Response("denied", { status: 403 }), "http", "news"],
    [
      f.ticketUrl,
      new Response("wait", { status: 429, headers: { "retry-after": "120" } }),
      "http",
      "admission",
    ],
    [
      f.ticketUrl,
      new Response(null, { status: 302, headers: { location: "/other/" } }),
      "http",
      "admission",
    ],
    [
      f.ticketUrl,
      new Response("x".repeat(PROGRAM_PAGE_BYTES + 1), { headers: html }),
      "bodyTooLarge",
      "admission",
    ],
    [
      f.newsUrl,
      new Response("{}", { headers: { "content-type": "application/json" } }),
      "unexpectedContentType",
      "news",
    ],
  ]) {
    const budget = createLocalRecipeOriginBudget(() => time);
    const request = acquire(f, new Map([[url, response]]), budget);
    const { captures, acquisition, failures } = await request.result;
    assert.deepEqual(captures, []);
    assert.deepEqual(acquisition, []);
    assert.deepEqual(
      failures.map(({ stepId, reason }) => [stepId, reason]),
      [[role, reason]],
    );
    assert.equal(request.signals.size, 1);
    assert.deepEqual(
      request.calls,
      [f.entryUrl, f.newsUrl, f.ticketUrl].slice(0, role === "news" ? 2 : 3),
    );
    if (response.status === 429) {
      assert.deepEqual(await budget(origin), { reason: "originPaused", retryAt: time + 120_000 });
      const next = acquire(f, new Map(), budget);
      assert.equal((await next.result).failures[0].reason, "originPaused");
      assert.deepEqual(next.calls, []);
    }
  }
});

test("the native transport rejects unproven children before DNS and pins HTTPS for each proven role", async () => {
  const f = await fixture(editions[1]);
  const observedAt = new Date(time).toISOString();
  const parent = { url: f.entryUrl, format: "html", observedAt, body: f.parent };
  const network = [];
  const request = createNativeRecipeRequest(
    f.binding,
    async (host) => {
      network.push(host);
      return [{ address: "93.184.215.14", family: 4 }];
    },
    (options, receive) => {
      network.push(options.path);
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.servername, "tuska.fi");
      const body = f.bodies.get(origin + options.path);
      assert(body, options.path);
      queueMicrotask(() =>
        receive(
          Object.assign(Readable.from([Buffer.from(body)]), {
            statusCode: 200,
            headers: html,
          }),
        ),
      );
      return new EventEmitter();
    },
  );
  const options = { signal: new AbortController().signal, redirect: "manual" };
  for (const [url, linkedHtmlParent] of [
    [f.newsUrl, undefined],
    [f.ticketUrl, { ...parent, url: origin + "/" }],
    [f.otherNews, parent],
    [f.ticketUrl, { ...parent, body: f.parent.replace(f.ticketUrl, origin + "/old/") }],
  ]) {
    await assert.rejects(
      request(url, { ...options, linkedHtmlParent }),
      /outside its registered binding/u,
    );
  }
  assert.deepEqual(network, []);
  const acquired = await createProgramAcquirer(
    request,
    createLocalRecipeOriginBudget(() => time),
    () => time,
  )(f.binding);
  assert.deepEqual(acquired.failures, []);
  assert.deepEqual(
    acquired.captures.map(({ url }) => url),
    [f.entryUrl, f.newsUrl, f.ticketUrl],
  );
  assert.deepEqual(
    network,
    [f.entryUrl, f.newsUrl, f.ticketUrl].flatMap((url) => ["tuska.fi", new URL(url).pathname]),
  );
});
