import { shellLogicalLines } from "./support/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("deploy no longer derives playlist work from repository catalogue diffs", async () => {
  const workflow = await readFile(".github/workflows/deploy.yml", "utf8");
  assert.doesNotMatch(workflow, /ingestion-publications|changed-publication-lineups|steps\.lineup/);
});

test("deployment requires and installs the internal API secret", async () => {
  const workflow = await readFile(".github/workflows/deploy.yml", "utf8");
  assert.match(workflow, /INTERNAL_API_SECRET: \$\{\{ secrets\.INTERNAL_API_SECRET \}\}/);
  assert.match(
    workflow,
    /for name in DATABASE_URL AUTH_SECRET APP_URL ADMIN_EMAILS INTERNAL_API_SECRET/,
  );
  assert.match(workflow, /printf 'INTERNAL_API_SECRET=%q\\n' "\$INTERNAL_API_SECRET"/);
});

test("deployment preserves the protected admin allowlist", async () => {
  const workflow = await readFile(".github/workflows/deploy.yml", "utf8");
  assert.match(workflow, /ADMIN_EMAILS: \$\{\{ secrets\.ADMIN_EMAILS \}\}/);
  assert.match(
    workflow,
    /for name in DATABASE_URL AUTH_SECRET APP_URL ADMIN_EMAILS INTERNAL_API_SECRET/,
  );
  assert.match(workflow, /printf 'ADMIN_EMAILS=%q\\n' "\$ADMIN_EMAILS"/);
  assert.doesNotMatch(workflow, /echo.*ADMIN_EMAILS/);
});

test("deployment installs only configured protected notification providers", async () => {
  const workflow = await readFile(".github/workflows/deploy.yml", "utf8");
  for (const name of [
    "EMAIL_WEBHOOK_URL",
    "TELEGRAM_BOT_TOKEN",
    "WEB_PUSH_WEBHOOK_URL",
    "NEXT_PUBLIC_WEB_PUSH_VAPID_KEY",
  ]) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`));
    assert.match(
      shellLogicalLines(workflow),
      new RegExp(`test -z "\\$${name}" \\|\\| printf '${name}=%q\\\\n' "\\$${name}"`),
    );
  }
  assert.doesNotMatch(
    workflow,
    /echo.*(?:EMAIL_WEBHOOK_URL|TELEGRAM_BOT_TOKEN|WEB_PUSH_WEBHOOK_URL|NEXT_PUBLIC_WEB_PUSH_VAPID_KEY)/,
  );
});

test("deployment builds and installs the privacy analytics contract", async () => {
  const workflow = await readFile(".github/workflows/deploy.yml", "utf8");
  assert.match(workflow, /NEXT_PUBLIC_ANALYTICS_ENDPOINT: \/api\/analytics\/page-view\//);
  assert.match(workflow, /ANALYTICS_OPERATOR_TOKEN: \$\{\{ secrets\.ANALYTICS_OPERATOR_TOKEN \}\}/);
  assert.match(
    workflow,
    /ANALYTICS_RETENTION_TOKEN: \$\{\{ secrets\.ANALYTICS_RETENTION_TOKEN \}\}/,
  );
  assert.match(workflow, /printf 'ANALYTICS_OPERATOR_TOKEN=%q\\n'/);
  assert.match(workflow, /printf 'ANALYTICS_RETENTION_DAYS=%q\\n'/);
});

test("analytics retention route fails closed behind its dedicated secret", async () => {
  const route = await readFile("app/api/analytics/prune/route.ts", "utf8");
  assert.match(
    route,
    /!token \|\| request\.headers\.get\("authorization"\) !== `Bearer \$\{token\}`/,
  );
  assert.match(route, /pruneAnalytics\(db, process\.env\.ANALYTICS_RETENTION_DAYS\)/);
});

for (const routeName of ["events", "dispatch"]) {
  test(`${routeName} internal API route fails closed for unauthorized requests`, async () => {
    const route = await readFile(`app/api/notifications/${routeName}/route.ts`, "utf8");
    assert.match(route, /!process\.env\.INTERNAL_API_SECRET/);
    assert.match(
      route,
      /request\.headers\.get\("authorization"\) !== `Bearer \$\{process\.env\.INTERNAL_API_SECRET\}`/,
    );
    assert.match(route, /return error\("Unauthorized\.", 401\)/);
  });
}

test("playlist route reads the durable queue without executing provider work", async () => {
  const route = await readFile("app/api/playlists/run/route.ts", "utf8");
  assert.match(route, /authorization/);
  assert.match(route, /status: 202/);
  assert.match(route, /take: 100/);
  assert.doesNotMatch(route, /execFile|updateMany|run-collection-job/);
});

test("standalone release contains the production-local ingestion runner", async () => {
  const packager = await readFile("scripts/deploy/package-release.sh", "utf8");
  assert.match(packager, /cp -a lib/);
  assert.doesNotMatch(packager, /cp -a data/);
  assert.match(packager, /scripts\/ingest-festivals\.mjs/);
});
