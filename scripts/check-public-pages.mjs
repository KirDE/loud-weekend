import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { load } from "cheerio";
import { supportedLanguages } from "../lib/catalog/public.ts";
import { LANGUAGE_PREFERENCE_KEY } from "../lib/language-preference.ts";
import { SITE_ORIGIN } from "../lib/public-url.ts";
import { listedProblems, readIssue, updateIssue } from "./public-page-issue.mjs";

/**
 * @typedef {{ path: string, language: string }} Page
 * @typedef {{ status?: number, body?: string, duration?: number, error?: string }} Answer
 */

const [mainLanguage, ...otherLanguages] = supportedLanguages;
const sitemapPath = "/sitemap.xml";
const languagePrefix = new RegExp(`^/(${supportedLanguages.join("|")})(?=/)`);
const defaults = {
  workers: 2,
  slow: 5_000,
  timeout: 20_000,
  retryPause: 2_000,
  // The run stops early after this many failures, or missing answers in a row.
  failures: 100,
  outage: 5,
};

/** @param {Page} page */
const pageName = ({ path, language }) => `${language} ${path}`;

/**
 * Names what is wrong with one answer, starting with the party that has to act.
 * @param {Answer} answer
 * @param {(body: string) => (string | false)[]} inspectBody
 */
function inspect({ status, body = "", duration = 0, error }, inspectBody, slow = defaults.slow) {
  if (error) return `unavailable server: ${error}`;
  if (status === 401 || status === 403 || status === 429) return `blocked client: HTTP ${status}`;
  if (status === 502 || status === 503 || status === 504)
    return `unavailable server: HTTP ${status}`;
  if (status !== 200) return `application fault: HTTP ${status}`;
  const problems = [...inspectBody(body), duration > slow && `slower than ${slow / 1000} s`].filter(
    Boolean,
  );
  return problems.length ? `application fault: ${problems.join(", ")}` : undefined;
}

/** @param {Answer} answer @param {string} language */
export function inspectPage(answer, language, slow = defaults.slow) {
  return inspect(
    answer,
    (body) => {
      const $ = load(body);
      return [
        $("html").attr("lang") !== language && `page language is not ${language}`,
        !$("title").not("svg title").first().text().trim() && "no title",
        !$('link[rel="canonical"]').attr("href") && "no canonical link",
      ];
    },
    slow,
  );
}

/** @param {string[]} paths @param {number} count */
function samplePageTypes(paths, count) {
  const types = Map.groupBy(paths, (path) => {
    const [, section, ...rest] = path.replace(languagePrefix, "").split("/");
    return `${section}/${rest.length}`;
  });
  return [...types.values()].flatMap((group) =>
    group.length <= count
      ? group
      : Array.from({ length: count }, (_, i) => group[Math.floor((i * group.length) / count)]),
  );
}

/**
 * The complete selection has every page once in the main language. All other variants of a page are sampled:
 * the other languages, and the address without a language when the sitemap also lists the page with one.
 * @param {string[]} paths
 */
function selectPages(paths, short = false) {
  const known = new Set(paths);
  const count = short ? 3 : 10;
  /** @param {string} language */
  const inLanguage = (language) =>
    paths.filter((path) => {
      const prefix = languagePrefix.exec(path)?.[1];
      return prefix ? prefix === language : !known.has(`/${language}${path}`);
    });
  const main = inLanguage(mainLanguage);
  const covered = new Set(main);
  const unprefixed = paths.filter((path) => !languagePrefix.test(path) && !covered.has(path));
  /** @param {string} language @param {string[]} selected */
  const pages = (language, selected) => selected.map((path) => ({ path, language }));
  return [
    ...pages(mainLanguage, short ? samplePageTypes(main, count) : main),
    ...pages(mainLanguage, samplePageTypes(unprefixed, count)),
    ...otherLanguages.flatMap((language) =>
      pages(language, samplePageTypes(inLanguage(language), count)),
    ),
  ];
}

/** @param {string} body @param {string} origin */
function navigationPaths(body, origin) {
  const $ = load(body);
  return $("header a[href], nav a[href], footer a[href]")
    .get()
    .map((link) => new URL($(link).attr("href") ?? "", `${origin}/`))
    .filter((url) => url.origin === origin || url.origin === SITE_ORIGIN)
    .map((url) => url.pathname);
}

/**
 * Requests the public pages like a new visitor who prefers the language of the page. Changes nothing.
 * @param {string} origin
 * @param {{ short?: boolean, listed?: string[], limits?: Partial<typeof defaults> }} [options]
 */
export async function checkPublicPages(origin, { short, listed = [], limits } = {}) {
  const { workers, slow, timeout, retryPause, failures, outage } = { ...defaults, ...limits };
  /** @type {Map<string, string | undefined>} */
  const results = new Map();
  let failed = 0;
  let missing = 0;

  /** @param {Page} page @returns {Promise<Answer>} */
  const request = async ({ path, language }) => {
    const started = performance.now();
    try {
      const response = await fetch(origin + path, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
        headers: {
          "User-Agent": "LoudWeekendPageCheck/1.0",
          Cookie: `${LANGUAGE_PREFERENCE_KEY}=${language}`,
        },
      });
      const body = await response.text();
      return { status: response.status, body, duration: performance.now() - started };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error.name === "TimeoutError")
        return { error: `no complete answer within ${timeout / 1000} s` };
      const { code } = /** @type {{ code?: string }} */ (error.cause ?? {});
      return { error: code ?? "connection failed" };
    }
  };

  /** @param {Page} page */
  const visit = async (page, inspectAnswer = inspectPage) => {
    let answer = await request(page);
    if (inspectAnswer(answer, page.language, slow)) {
      await pause(retryPause);
      answer = await request(page);
    }
    const problem = inspectAnswer(answer, page.language, slow);
    results.set(pageName(page), problem);
    if (problem) failed += 1;
    missing = problem && !problem.startsWith("application fault") ? missing + 1 : 0;
    return answer.body ?? "";
  };

  /** @type {string[]} */
  let paths = [];
  await visit({ path: sitemapPath, language: mainLanguage }, (answer) =>
    inspect(
      answer,
      (body) => {
        const $ = load(body, { xml: true });
        paths = $("url > loc")
          .get()
          .map((location) => new URL($(location).text()).pathname);
        return [!paths.length && "no addresses"];
      },
      slow,
    ),
  );

  const queue = selectPages(paths, short);
  for (const language of supportedLanguages) {
    const home = { path: "/", language };
    const links = navigationPaths(await visit(home), origin);
    if (!links.length && !results.get(pageName(home)))
      results.set(pageName(home), "application fault: no navigation links");
    queue.unshift(...links.map((path) => ({ path, language })));
  }
  const published = new Set([...paths, ...queue.map(({ path }) => path)]);
  const allPublishedKnown = [...results.values()].every((problem) => !problem);
  for (const name of listed) {
    const [language, path] = name.split(" ");
    if (published.has(path) || !allPublishedKnown) queue.unshift({ path, language });
    // A page that the site no longer offers may answer 404.
    else results.set(name, undefined);
  }

  const pages = new Map(queue.map((page) => [pageName(page), page]));
  for (const name of results.keys()) pages.delete(name);
  const waiting = [...pages.values()];
  const work = async () => {
    while (failed < failures && missing < outage) {
      const page = waiting.shift();
      if (!page) return;
      await visit(page);
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  return { results, skipped: waiting.length };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values, positionals } = parseArgs({
    options: { short: { type: "boolean" } },
    allowPositionals: true,
  });
  const { env } = process;
  const repository = `/${env.GITHUB_REPOSITORY}`;
  const github = env.GITHUB_TOKEN && {
    token: env.GITHUB_TOKEN,
    issues: `${env.GITHUB_API_URL}/repos${repository}/issues`,
    run: `${env.GITHUB_SERVER_URL}${repository}/actions/runs/${env.GITHUB_RUN_ID}`,
  };
  const { results, skipped } = await checkPublicPages(positionals[0] ?? SITE_ORIGIN, {
    short: values.short,
    listed: github ? [...listedProblems(await readIssue(github)).keys()] : [],
  });
  const problems = [...results].filter(([, problem]) => problem);
  for (const [name, problem] of problems) console.error(`${name}: ${problem}`);
  if (skipped) console.error(`Stopped early: ${skipped} addresses were not requested.`);
  console.log(`Public pages: ${results.size} addresses requested, ${problems.length} failed.`);
  if (github) await updateIssue(github, results);
  if (problems.length) process.exitCode = 1;
}
