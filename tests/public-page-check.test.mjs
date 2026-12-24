import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { checkPublicPages, inspectPage } from "../scripts/check-public-pages.mjs";
import { listedProblems, updateIssue } from "../scripts/public-page-issue.mjs";

// Recorded from the public site on 2026-12-24, without scripts, styles and the catalogue.
const [home, notFound] = await Promise.all(
  ["home-de", "not-found-de"].map((name) =>
    readFile(new URL(`fixtures/public-pages/${name}.html`, import.meta.url), "utf8"),
  ),
);
const inLanguage = (language) =>
  home.replace('lang="de"', `lang="${language}"`).replaceAll('href="/de/', `href="/${language}/`);

const variants = (path) => [path, `/en${path}`, `/de${path}`, `/ru${path}`];
const artists = Array.from({ length: 30 }, (_, i) => `/artists/artist-${i + 10}/`);
const sitemapPaths = [...variants("/"), ...artists.flatMap(variants), "/browse/"];
const quick = { retryPause: 0 };

async function listen(t, handler) {
  const server = createServer(handler);
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

/** Replays the recorded pages. `answers` replaces the answer of single pages, named like `de /browse/`. */
async function site(t, answers = {}) {
  const requests = [];
  const load = { now: 0, peak: 0 };
  const origin = await listen(t, async (request, response) => {
    const language = request.headers.cookie.match(/^festival-radar-language=(en|de|ru)$/)[1];
    const page = `${language} ${request.url}`;
    requests.push(page);
    load.peak = Math.max(load.peak, ++load.now);
    await new Promise((resolve) => setTimeout(resolve, 2));
    load.now -= 1;
    if (answers[page]) return answers[page](response);
    if (request.url === "/sitemap.xml") {
      const urls = sitemapPaths.map(
        (path) => `<url><loc>https://loudweekend.eu${path}</loc></url>`,
      );
      return response.end(`<urlset>${urls.join("")}</urlset>`);
    }
    return response.end(inLanguage(language));
  });
  return { origin, requests, load };
}
const respond = (status, body) => (response) => response.writeHead(status).end(body);
const failures = ({ results }) => Object.fromEntries([...results].filter(([, problem]) => problem));

test("the complete check requests every page in English and a sample of the other variants", async (t) => {
  const { origin, requests, load } = await site(t);
  const outcome = await checkPublicPages(origin, { limits: quick });
  assert.deepEqual(failures(outcome), {});
  assert.equal(outcome.skipped, 0);
  assert.equal(new Set(requests).size, requests.length, "no page is requested twice");
  assert.ok(load.peak <= 2, `${load.peak} requests at the same time`);

  for (const path of artists) assert.ok(requests.includes(`en /en${path}`), path);
  for (const pattern of [/^en \/artists\//, /^de \/de\/artists\//, /^ru \/ru\/artists\//])
    assert.equal(requests.filter((page) => pattern.test(page)).length, 10, String(pattern));
  for (const language of ["en", "de", "ru"]) {
    const local = ["about", "faq", "announcements", "guides/germany", "guides/multi-day"];
    for (const path of ["/", "/planner/", "/notifications/", "/browse/", "/submit/"])
      assert.ok(requests.includes(`${language} ${path}`), `${language} ${path}`);
    for (const path of local) assert.ok(requests.includes(`${language} /${language}/${path}/`));
  }
});

test("the short check requests a few pages of each type and the pages that failed before", async (t) => {
  const { origin, requests } = await site(t, { "en /en/artists/artist-11/": respond(500) });
  const listed = ["en /en/artists/artist-11/", "en /en/artists/removed/"];
  const outcome = await checkPublicPages(origin, { short: true, listed, limits: quick });
  const inEnglish = new Set(requests.filter((page) => page.startsWith("en /en/artists/")));
  assert.equal(inEnglish.size, 4);
  assert.deepEqual(failures(outcome), {
    "en /en/artists/artist-11/": "application fault: HTTP 500",
  });
  assert.ok(outcome.results.has("en /en/artists/removed/"), "a removed page is settled");
  assert.ok(!inEnglish.has("en /en/artists/removed/"));
});

test("names each problem and whether the application, the server or the client causes it", async (t) => {
  const limits = { ...quick, slow: 800, timeout: 1_600 };
  let attempts = 0;
  const { origin } = await site(t, {
    "en /en/artists/artist-10/": respond(500),
    "en /en/artists/artist-11/": respond(307),
    "en /en/artists/artist-12/": respond(200, home),
    "en /en/artists/artist-13/": respond(200, '<html lang="en"><svg><title>Icon</title></svg>'),
    "en /en/artists/artist-14/": (response) =>
      setTimeout(() => response.end(inLanguage("en")), limits.slow + 100),
    "en /en/artists/artist-15/": respond(502),
    "en /en/artists/artist-16/": respond(403),
    "en /en/artists/artist-17/": (response) => response.destroy(),
    "en /en/artists/artist-18/": () => {},
    "en /en/artists/artist-19/": (response) =>
      respond(attempts++ ? 200 : 500, inLanguage("en"))(response),
    "de /browse/": respond(404, notFound),
  });
  const outcome = await checkPublicPages(origin, { limits });
  const { "en /en/artists/artist-17/": dropped, ...others } = failures(outcome);
  assert.match(dropped, /^unavailable server: (?:UND_ERR_SOCKET|ECONNRESET)$/);
  assert.deepEqual(others, {
    "en /en/artists/artist-10/": "application fault: HTTP 500",
    "en /en/artists/artist-11/": "application fault: HTTP 307",
    "en /en/artists/artist-12/": "application fault: page language is not en",
    "en /en/artists/artist-13/": "application fault: no title, no canonical link",
    "en /en/artists/artist-14/": "application fault: slower than 0.8 s",
    "en /en/artists/artist-15/": "unavailable server: HTTP 502",
    "en /en/artists/artist-16/": "blocked client: HTTP 403",
    "en /en/artists/artist-18/": "unavailable server: no complete answer within 1.6 s",
    "de /browse/": "application fault: HTTP 404",
  });
  assert.equal(attempts, 2, "one failed answer is not enough");
});

test("the recorded pages alone decide the result", () => {
  assert.equal(inspectPage({ status: 200, body: home, duration: 700 }, "de"), undefined);
  assert.equal(inspectPage({ status: 404, body: notFound }, "de"), "application fault: HTTP 404");
  // The recorded error page would also be found if it answered with 200.
  assert.equal(
    inspectPage({ status: 200, body: notFound }, "de"),
    "application fault: no canonical link",
  );
});

test("a server that is down or refuses the client ends the check early", async (t) => {
  const refusing = await listen(t, (_, response) => respond(429)(response));
  const stopped = createServer().listen(0, "127.0.0.1");
  await once(stopped, "listening");
  const down = `http://127.0.0.1:${stopped.address().port}`;
  await new Promise((resolve) => stopped.close(resolve));
  for (const [origin, problem] of [
    [refusing, "blocked client: HTTP 429"],
    [down, "unavailable server: ECONNREFUSED"],
  ]) {
    const listed = Array.from({ length: 20 }, (_, i) => `en /en/artists/artist-${i}/`);
    const outcome = await checkPublicPages(origin, { listed, limits: quick });
    assert.deepEqual(new Set(outcome.results.values()), new Set([problem]));
    assert.ok(outcome.results.size <= 6, `${outcome.results.size} addresses requested`);
    assert.equal(outcome.results.size + outcome.skipped, 24);
  }
});

/** The part of the GitHub API that the check uses. */
async function fakeGitHub(t) {
  const issues = [{ number: 1, user: "somebody", state: "open", body: "" }];
  const comments = [];
  const address = await listen(t, async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer test");
    const url = new URL(request.url, "http://localhost");
    const [, , number, comment] = url.pathname.split("/");
    const body = JSON.parse((await Array.fromAsync(request)).join("") || "null");
    if (request.method === "GET") {
      assert.equal(url.searchParams.get("state"), "all");
      const own = issues.filter(({ user }) => user === url.searchParams.get("creator"));
      return response.end(JSON.stringify(own));
    }
    if (comment) comments.push(body.body);
    else if (number) Object.assign(issues[number - 1], body);
    else issues.push({ number: 2, user: "github-actions[bot]", state: "open", ...body });
    return response.end("{}");
  });
  const github = { token: "test", issues: `${address}/issues`, run: "https://github.test/run" };
  return { issues, comments, update: (results) => updateIssue(github, new Map(results)) };
}

test("one issue lists the failing pages through failure, repair and a new failure", async (t) => {
  const { issues, comments, update } = await fakeGitHub(t);
  const fault = "application fault: HTTP 500";
  const [first, second, third] = ["en /en/a/", "de /browse/", "ru /ru/c/"];
  await update([[first, undefined]]);
  assert.equal(issues.length, 1, "no issue without a failure");

  await update([
    [first, fault],
    [second, fault],
    [third, undefined],
  ]);
  const issue = issues[1];
  assert.deepEqual(issue.labels, ["agent-follow-up", "P1"]);
  assert.deepEqual([...listedProblems(issue).keys()], [first, second]);
  // The contents of an issue of another account never count.
  issues[0].body = issue.body.replaceAll("/en/a/", "/injected/");

  const unchanged = structuredClone(issue);
  await update([[first, fault]]);
  assert.deepEqual([issue, comments], [unchanged, []], "a repeated failure changes nothing");

  await update([
    [first, undefined],
    [third, "blocked client: HTTP 403"],
  ]);
  assert.deepEqual([...listedProblems(issue).keys()], [second, third]);
  assert.equal(
    comments.pop(),
    [
      "New:",
      "- `ru /ru/c/`: blocked client: HTTP 403",
      "",
      "Repaired or no longer on the site:",
      "- `en /en/a/`: application fault: HTTP 500",
      "",
      "[Run](https://github.test/run)",
    ].join("\n"),
  );

  // A pull request closed the issue before the repaired release was live.
  issue.state = "closed";
  await update([[second, undefined]]);
  assert.equal(issue.state, "open");
  await update([[third, undefined]]);
  assert.equal(issue.state, "closed");
  assert.equal(listedProblems(issue).size, 0);
  assert.equal(comments.length, 2);
  await update([[third, undefined]]);
  assert.equal(comments.length, 2, "a healthy site changes nothing");

  await update([[first, fault]]);
  assert.equal(issue.state, "open");
  assert.equal(issues.length, 2, "the same issue is used again");
});

test("a deployment runs the short check, and only a start by hand runs the complete one", async () => {
  const [deploy, check] = await Promise.all(
    ["deploy", "public-pages"].map((name) => readFile(`.github/workflows/${name}.yml`, "utf8")),
  );
  const [production, pages] = deploy.split("\n  public-pages:\n");
  assert.doesNotMatch(production, /issues: write/, "the job with the secrets cannot edit issues");
  assert.match(pages, /needs: deploy\n {4}if: needs\.deploy\.outputs\.superseded != 'true'/);
  assert.match(
    pages,
    /uses: \.\/\.github\/workflows\/public-pages\.yml\n {4}with:\n {6}short: true/,
  );
  assert.match(check, /\n {2}workflow_dispatch:\n/);
  assert.match(check, /inputs\.short && '--short' \|\| ''/);
});
