/**
 * Keeps one GitHub issue with the public pages that fail the page check. The list in its body is the only state.
 * @typedef {{ token: string, issues: string, run: string }} GitHub `issues` is the API address of the issues.
 * @typedef {{ number: number, state: string, body: string | null }} Issue
 */

const marker = "<!-- public-page-check -->";
const title = "Public pages fail the page check";
// The labels that AGENTS.md requires for follow-up issues.
const labels = ["agent-follow-up", "P1"];

/** @param {GitHub} github @param {string} method @param {string} path @param {object} [body] */
async function call({ token, issues }, method, path, body) {
  const response = await fetch(issues + path, {
    method,
    signal: AbortSignal.timeout(20_000),
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`GitHub: HTTP ${response.status} for ${method} issues${path}`);
  return response.json();
}

/**
 * Finds the issue, open or closed. Anybody can open an issue with the marker, so only an issue of the
 * workflow's own account counts.
 * @param {GitHub} github
 * @returns {Promise<Issue | undefined>}
 */
export async function readIssue(github) {
  const query = "?creator=github-actions%5Bbot%5D&state=all&per_page=100";
  /** @type {Issue[]} */
  const issues = await call(github, "GET", query);
  return issues.find(({ body }) => body?.startsWith(marker));
}

/** @param {Issue} [issue] @returns {Map<string, string>} the problem of each listed page */
export function listedProblems(issue) {
  const lines = (issue?.body ?? "").matchAll(/^- `([a-z]{2} \/\S*)`: (.+)$/gm);
  return new Map(Array.from(lines, ([, page, problem]) => [page, problem]));
}

/** @param {Iterable<[string, string]>} problems */
const list = (problems) => Array.from(problems, ([page, text]) => `- \`${page}\`: ${text}`);

/**
 * Pages that this run did not request keep their entry: they are neither new nor repaired.
 * @param {GitHub} github
 * @param {Map<string, string | undefined>} results
 */
export async function updateIssue(github, results) {
  const issue = await readIssue(github);
  const listed = listedProblems(issue);
  const problems = new Map(listed);
  for (const [page, problem] of results) {
    if (problem) problems.set(page, problem);
    else problems.delete(page);
  }
  if (!problems.size && !listed.size) return;

  const state = problems.size ? "open" : "closed";
  const body = [
    marker,
    "The page check requested these public pages twice, and both answers had the named problem.",
    "Each entry has the language of the visitor, the address and the cause.",
    "Each run updates this list, so do not edit it. See `docs/production-deployment.md`.",
    "",
    ...(problems.size ? list(problems) : ["No page is listed at present."]),
  ].join("\n");
  if (!issue) {
    await call(github, "POST", "", { title, body, labels });
    return;
  }
  if (issue.body === body && issue.state === state) return;

  const added = [...problems].filter(([page]) => !listed.has(page));
  const repaired = [...listed].filter(([page]) => !problems.has(page));
  const comment = [
    ...(added.length ? ["New:", ...list(added), ""] : []),
    ...(repaired.length ? ["Repaired or no longer on the site:", ...list(repaired), ""] : []),
  ];
  if (!comment.length && issue.state !== state) comment.push("The listed pages still fail.", "");
  if (comment.length) {
    await call(github, "POST", `/${issue.number}/comments`, {
      body: [...comment, `[Run](${github.run})`].join("\n"),
    });
  }
  await call(github, "PATCH", `/${issue.number}`, { body, state });
}
