import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { sequenceTargets } from "../lib/ingestion/recipes/program-page-sequence.ts";
import {
  runRecipeProgram,
  runnerForBinding,
  runPageSequenceProgram,
} from "../lib/ingestion/recipe-program/runner.ts";

const source = `function parse({documents}) {
  return {pages:documents.map(({stepId,url,body})=>[stepId,url,body.length])};
}`;
const page = (i) => ({
  stepId: i ? "page-" + i : "entry",
  url: "https://source.example.test/" + i,
  format: "html",
  observedAt: new Date(1700000000000 + i).toISOString(),
  body: "<article>🎵</article>",
});
const pages = Array.from({ length: 9 }, (_, i) => page(i));
const run = (documents) => runPageSequenceProgram(source, { editionYear: 2027, documents });
const invalid = { status: "failed", reason: "invalidInput" };

test("ordered page sequences preserve all real documents without changing ordinary program inputs", async () => {
  assert.deepEqual(
    await runRecipeProgram(source, { editionYear: 2027, documents: pages }),
    invalid,
  );
  assert.deepEqual(await run(pages), {
    status: "parsed",
    value: { pages: pages.map(({ stepId, url, body }) => [stepId, url, body.length]) },
  });
});

test("page sequences reject ambiguous page identities, order, and excess bytes", async () => {
  for (const change of [
    { url: pages[0].url },
    { stepId: "entry" },
    { stepId: "page-9" },
    { observedAt: "2022-01-01T00:00:00.000Z" },
    { body: "" },
    { body: "\ud800" },
    { body: "é".repeat(5 * 1024 * 1024) + "!" },
    { format: "text" },
    { url: "https://another.example.test/post/" },
    { url: "https://source.example.test/1#clip" },
  ])
    assert.deepEqual(await run([page(0), { ...page(1), ...change }]), invalid);
  assert.deepEqual(await run(Array.from({ length: 97 }, (_, i) => page(i))), invalid);
  const body = "é".repeat(5 * 1024 * 1024);
  const full = pages.slice(0, 5).map((doc) => ({ ...doc, body }));
  assert.deepEqual(await run([...full, { ...page(5), body: "!" }]), invalid);
  // The full success path runs separately in benchmark-stored-program-budgets.mjs.
  assert.equal(
    (await run([{ ...page(0), body: "x".repeat(3 * 1024 * 1024 + 1) }])).status,
    "parsed",
  );
});

const origin = "https://source.example.test";
const binding = recipeBinding.parse({
  version: 1,
  bindingId: "approved-pages",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  pageSequence: {
    maxPages: 5,
    routes: [
      { path: "/news/", format: "html" },
      { path: "/stock", format: "json" },
      { prefix: "/article/", selector: "h2 > a" },
    ],
    discovery: `function parse({documents:d}){
    if(d.length===1)return {next:[{parent:0,path:"/news/"}]};
    if(d.length===2)return {next:[
      {parent:1,path:"/article/a/"},{parent:1,path:"/article/b/"},{parent:0,path:"/stock"}
    ]};
    return {next:[]};
   }`,
  },
});
const bodies = {
  "/": "<main>Current season</main>",
  "/news/": '<h2><a href="/article/a/">First</a><a href="/article/b/">Second</a></h2>',
  "/article/a/": "<article>First</article>",
  "/article/b/": "<article>Second</article>",
  "/stock": '{"count":3}',
};
function fixture(changes = {}, deny) {
  const calls = [];
  const read = async (url, { linkedHtmlParent }) => {
    const path = new URL(url).pathname;
    calls.push([path, linkedHtmlParent?.url]);
    if (path === deny) return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    return new Response(changes[path] ?? bodies[path], {
      headers: { "content-type": path === "/stock" ? "application/json" : "text/html" },
    });
  };
  return {
    calls,
    collect: createProgramAcquirer(
      read,
      createLocalRecipeOriginBudget(() => 1700000000000),
    ),
  };
}

test("siblings share only their parent document, never a previous link decision", () => {
  const target = sequenceTargets(binding);
  const parent = {
    format: "html",
    observedAt: page(0).observedAt,
    url: origin + "/news/",
    body: bodies["/news/"],
  };
  assert.equal(target(parent, origin + "/article/a/"), "html");
  assert.equal(target(parent, origin + "/article/b/"), "html");
  assert.equal(target(parent, origin + "/article/c/"), undefined);
  parent.body = '<h2 hidden><a href="/article/b/">Second</a></h2>';
  assert.equal(target(parent, origin + "/article/b/"), undefined);
  parent.body = bodies["/news/"];
  parent.url = "https://other.example.test/news/";
  assert.equal(target(parent, origin + "/article/b/"), undefined);
});

test("the approved discovery program is replayed on the exact ordered capture set", async () => {
  const { collect, calls } = fixture();
  const { captures, acquisition, failures } = await collect(binding);
  assert.deepEqual(failures, []);
  assert.deepEqual(
    calls.map((c) => c[0]),
    Object.keys(bodies),
  );
  assert.deepEqual(
    calls.map((c) => c[1]),
    [undefined, origin + "/", origin + "/news/", origin + "/news/", origin + "/"],
  );
  assert.deepEqual(
    acquisition.map((r) => r.requestedUrl),
    captures.map((c) => c.url),
  );
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const actual = programCaptureInput(binding, captures, proof);
  assert.deepEqual(
    actual.documents.map(({ stepId }) => stepId),
    ["entry", "page-1", "page-2", "page-3", "page-4"],
  );
  assert.throws(() => programCaptureInput(binding, captures));
  assert.throws(() =>
    programCaptureInput(
      binding,
      [...captures.slice(0, -1), { ...captures.at(-1), body: "{}" }],
      proof,
    ),
  );
  assert.throws(() => programCaptureInput({ ...binding, revision: 2 }, captures, proof));
  await assert.rejects(proveProgramHtmlChainCaptures(binding, captures.slice(0, -1)));
  const swapped = [...captures];
  [swapped[2], swapped[3]] = [swapped[3], swapped[2]];
  await assert.rejects(proveProgramHtmlChainCaptures(binding, swapped));
});

test("discovery cannot enlarge a page grant or submit an unproved sibling", async () => {
  for (const markup of [
    '<base href="/other/">',
    "<h2 hidden>",
    '<h2><a href="/article/a/">Only</a></h2>',
  ]) {
    const { calls, collect } = fixture({
      "/news/": markup.startsWith("<base") ? markup + bodies["/news/"] : markup,
    });
    const result = await collect(binding);
    assert.deepEqual(result.captures, []);
    assert.equal(result.failures[0]?.reason, "linkEvidence");
    assert.equal(calls.length, 2);
  }
  let resolutions = 0;
  const native = createNativeRecipeRequest(binding, async () => {
    resolutions++;
    return [];
  });
  for (const url of [origin + "/article/a/", origin + "/other/", origin + "/article/a/?other"]) {
    await assert.rejects(
      native(url, {
        signal: AbortSignal.timeout(1000),
        linkedHtmlParent: {
          url: origin + "/news/",
          observedAt: page(0).observedAt,
          format: "html",
          body: "<h2>No article</h2>",
        },
      }),
      /outside its registered binding/,
    );
  }
  assert.equal(resolutions, 0);
  const forced = { ...binding, pageSequence: { ...binding.pageSequence, maxPages: 4 } };
  const { collect, calls } = fixture();
  assert.equal((await collect(forced)).failures[0]?.reason, "linkEvidence");
  assert.equal(calls.length, 2);
});

const scripted = recipeBinding.parse({
  ...binding,
  pageSequence: {
    maxPages: 2,
    routes: [{ prefix: "/assets/", selector: "head > script", format: "text" }],
    discovery: `function parse({documents:[entry,script]}){
      return {next:script?[]:[{parent:0,path:cheerio.load(entry.body)("head > script").attr("src")}]};
    }`,
  },
});
const scriptPage = (src, attributes = 'type="module"') =>
  `<html><head><script ${attributes} src="${src}"></script></head><body></body></html>`;

test("a module script remains bound to its page when a build renames it", async () => {
  const collect = (entry, type = "text/javascript") =>
    createProgramAcquirer(
      async (url) =>
        new Response(url === origin + "/" ? entry : 'const date="4 June 2027";', {
          headers: { "content-type": url === origin + "/" ? "text/html" : type },
        }),
      createLocalRecipeOriginBudget(() => 1700000000000),
    )(scripted);
  for (const src of ["/assets/index-a1.js", "/assets/index-b2.js"]) {
    const { captures, acquisition, failures } = await collect(scriptPage(src));
    assert.deepEqual(failures, []);
    assert.equal(acquisition[1].requestedUrl, origin + src);
    const proof = await proveProgramHtmlChainCaptures(scripted, captures);
    const { documents } = programCaptureInput(scripted, captures, proof);
    assert.deepEqual(
      documents.map(({ stepId, format }) => [stepId, format]),
      [
        ["entry", "html"],
        ["page-1", "text"],
      ],
    );
    const relabelled = [captures[0], { ...captures[1], format: "html" }];
    await assert.rejects(proveProgramHtmlChainCaptures(scripted, relabelled));
  }
  for (const entry of [
    scriptPage("/assets/index-a1.js", ""),
    scriptPage("/other/index-a1.js"),
    scriptPage("/assets/index-a1.css"),
    scriptPage("https://other.example.test/assets/index-a1.js"),
    scriptPage("/assets/index-a1.js").replace("<head>", '<head><base href="/other/">'),
    scriptPage("/assets/a.js").replace("</head>", '<script src="/assets/b.js"></script></head>'),
  ]) {
    const { captures, failures } = await collect(entry);
    assert.deepEqual(captures, []);
    assert.equal(failures[0].reason, "linkEvidence");
  }
  const wrongType = await collect(scriptPage("/assets/index-a1.js"), "text/html");
  assert.equal(wrongType.failures[0].reason, "unexpectedContentType");
});

test("failed collection retains the shared pause and cannot certify a partial set", async () => {
  const { calls, collect } = fixture({}, "/article/a/");
  const result = await collect(binding);
  assert.equal(result.failures[0]?.status, 429);
  assert.deepEqual(result.captures, []);
  assert.deepEqual(result.acquisition, []);
  assert.equal((await collect(binding)).failures[0]?.reason, "originPaused");
  assert.equal(calls.length, 3);
});

test("a reviewed public page pin binds the full query, media type, origin budget and replay", async () => {
  const article = origin + "/story?view=post&id=2:music-2027&group=6";
  const stock = "https://seller.example.test/events/2";
  const routes = [
    { url: article, format: "html" },
    { url: stock, format: "json" },
  ];
  const scope = {
    ...binding,
    pageSequence: {
      maxPages: 3,
      routes,
      discovery: `function parse({documents:d}){
        return { next: d.length === 1 ? ${JSON.stringify(routes.map(({ url }) => ({ parent: 0, url })))} : [] };
      }`,
    },
  };
  const costs = [];
  const budget = createLocalRecipeOriginBudget(() => 1700000000000);
  const collect = createProgramAcquirer(
    async (url) =>
      new Response(url === stock ? "{}" : "<p>Official</p>", {
        headers: { "content-type": url === stock ? "application/json" : "text/html" },
      }),
    async (host) => {
      costs.push(host);
      return budget(host);
    },
  );
  const result = await collect(scope);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(costs, [origin, origin, new URL(stock).origin]);
  const { captures } = result;
  assert.deepEqual(
    captures.map((d) => d.url),
    [origin + "/", article, stock],
  );
  const proof = await proveProgramHtmlChainCaptures(scope, captures);
  const input = programCaptureInput(scope, captures, proof);
  assert.deepEqual(await runPageSequenceProgram(source, input), invalid);
  assert.equal((await runnerForBinding(scope)(source, input)).status, "parsed");
  for (const url of [
    article + "&more=1",
    stock + "/next",
    origin + "/events/2",
    origin + "/story",
    stock + "?id=2",
  ]) {
    await assert.rejects(
      proveProgramHtmlChainCaptures(scope, captures.with(2, { ...captures[2], url })),
    );
  }
  for (const url of [
    article + "#more",
    article + "&id=9",
    stock + "/../post",
    stock + "?go=https://other.test/",
    "http://other.example.test/page",
    "https://127.0.0.1/post",
    origin + "/",
  ]) {
    assert.equal(
      recipeBinding.safeParse({
        ...scope,
        pageSequence: { ...scope.pageSequence, routes: [{ url, format: "html" }] },
      }).success,
      false,
    );
  }
  let resolutions = 0;
  const native = createNativeRecipeRequest(scope, async () => {
    resolutions++;
    return [];
  });
  const parent = { signal: AbortSignal.timeout(1000), linkedHtmlParent: captures[0] };
  for (const url of [stock + "?id=2", article + "&extra=1", new URL(stock).origin + "/post"]) {
    await assert.rejects(native(url, parent), /outside its registered binding/);
  }
  await assert.rejects(
    native(stock, { ...parent, linkedHtmlParent: captures[1] }),
    /outside its registered binding/,
  );
  assert.equal(resolutions, 0);
  await assert.rejects(native(stock, parent), /public addresses/);
  assert.equal(resolutions, 1);
});

test("a pinned same-origin index can prove an article and a JSON product must be data", async () => {
  const index = origin + "/?view=latest";
  const article = "/article/item/";
  const stock = "/products/weekend.js";
  const scope = {
    ...binding,
    pageSequence: {
      maxPages: 4,
      routes: [
        { url: index, format: "html" },
        { prefix: "/article/", selector: "a" },
        { path: stock, format: "json" },
      ],
      discovery: `function parse({documents:d}){
        if(d.length===1)return {next:[{url:"${index}",parent:0}]};
        if(d.length===2)return {next:[{path:"${article}",parent:1},{path:"${stock}",parent:0}]};
        return {next:[]};
      }`,
    },
  };
  const pageIndex = '<a href="' + article + '">New acts</a>';
  const collect = async (body, contentType = "text/javascript", approved = scope) =>
    createProgramAcquirer(
      async (url) =>
        new Response(url === index ? pageIndex : url.endsWith(stock) ? body : "<p>New acts</p>", {
          headers: { "content-type": url.endsWith(stock) ? contentType : "text/html" },
        }),
      createLocalRecipeOriginBudget(Date.now),
    )(approved);
  const { captures, acquisition, failures } = await collect('{"available":true}');
  assert.deepEqual(failures, []);
  assert.equal(captures.at(-1).format, "json");
  assert.equal(acquisition.at(-1).contentType, "text/javascript");
  await proveProgramHtmlChainCaptures(scope, captures);
  const wrongParent = {
    ...scope,
    pageSequence: {
      ...scope.pageSequence,
      discovery: scope.pageSequence.discovery.replace('js",parent:0', 'js",parent:1'),
    },
  };
  assert.deepEqual((await collect("{}", "application/json", wrongParent)).captures, []);
  await assert.rejects(proveProgramHtmlChainCaptures(wrongParent, captures));
  for (const body of ['callback({"available":true})', "let x=2", '"text"', "null"]) {
    assert.deepEqual((await collect(body)).captures, []);
    await assert.rejects(
      proveProgramHtmlChainCaptures(scope, captures.with(3, { ...captures[3], body })),
    );
  }
  assert.deepEqual((await collect("{}", "text/plain")).captures, []);
  for (const url of [index + "&q=1", "https://seller.example.test/posts?view=latest"]) {
    const changed = {
      ...scope,
      pageSequence: {
        ...scope.pageSequence,
        routes: [
          ...scope.pageSequence.routes,
          { url: "https://seller.example.test/posts?view=latest", format: "html" },
        ],
      },
    };
    const request = createNativeRecipeRequest(changed, async () => assert.fail("no resolution"));
    await assert.rejects(
      request(origin + article, {
        signal: AbortSignal.timeout(1000),
        linkedHtmlParent: {
          ...captures[1],
          url,
        },
      }),
      /outside its registered binding/,
    );
  }
});
