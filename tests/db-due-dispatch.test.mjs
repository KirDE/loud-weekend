import { shellLogicalLines } from "./support/source-contracts.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { dueWorkerHealth } from "../lib/ingestion/due-health.ts";

const now = new Date("2026-10-01T09:00:00.000Z");
test("health emits numeric aggregates only and partitions due, live, expired and lagged rows", async () => {
  const queries = [];
  const engines = {
    programSelections: 9,
    declarativeSelections: 10,
    programRollbackTargets: 11,
    declarativeRollbackTargets: 12,
  };
  const db = {
    $queryRaw: async () => [engines],
    festivalSource: {
      count: async (query) => {
        queries.push(query);
        // Enabled and claimable sources are counted last.
        return [1, 2, 3, 4, 5, 6, 7, 20, 12][queries.length - 1];
      },
    },
    ingestionNotificationOutbox: {
      count: async (query) => {
        queries.push(query);
        // Enabled and claimable sources are counted last.
        return [1, 2, 3, 4, 5, 6, 7, 20, 12][queries.length - 1];
      },
    },
  };
  const result = await dueWorkerHealth(db, now);
  assert.deepEqual(result, {
    due: 1,
    queueLaggedOverHour: 2,
    active: 3,
    expired: 4,
    error: 5,
    outboxPending: 6,
    outboxLaggedOverHour: 7,
    unknownParserKeys: 8,
    ...engines,
  });
  for (const index of [0, 1, 2, 3, 8])
    assert.deepEqual(queries[index].where.recipeActivation, { is: { revision: { not: null } } });
  assert.deepEqual(queries[7].where, { enabled: true });
  assert.equal(queries[0].where.OR[1].nextRunAt.lte, now);
  assert.equal(queries[2].where.leaseExpiresAt.gt, now);
  assert.equal(queries[3].where.leaseExpiresAt.lte, now);
  assert.equal(queries[6].where.createdAt.lte.toISOString(), "2026-10-01T08:00:00.000Z");
});

test("manual unit is fixed-mode and due timer rearms only after exact-release checks", async () => {
  const [installer, starter, runner, packageScript] = await Promise.all(
    [
      "scripts/deploy/install-release.sh",
      "scripts/deploy/start-db-due",
      "scripts/deploy/run-db-due-operation.sh",
      "scripts/deploy/package-release.sh",
    ].map((file) => readFile(file, "utf8")),
  );
  assert.ok(installer.includes("$service-db-due@.service"));
  assert.match(installer, /db_due_restore_assets.*systemctl daemon-reload/s);
  assert.ok(installer.includes("trap cleanup_install EXIT"));
  assert.ok(installer.includes("db_due_assets_armed=true"));
  const cleanup = installer.slice(
    installer.indexOf("cleanup_install()"),
    installer.indexOf("trap cleanup_install EXIT"),
  );
  assert.match(cleanup, /if \[\[ "\$status" -ne 0 \]\]; then/);
  assert.match(
    cleanup,
    new RegExp(
      'if \\[\\[ "\\$db_due_assets_armed" == true \\]\\]; then\\s+put_back "ingestion service" ' +
        'db_due_restore_assets "\\$db_due_unit" "\\$db_due_wrapper" "\\$db_due_backup"',
      "",
    ),
  );
  assert.match(
    cleanup,
    new RegExp(
      'if \\[\\[ "\\$db_due_assets_armed" == true \\|\\| "\\$scheduler_as' +
        'sets_armed" == true \\]\\]; then\\s+systemctl daemon-reload',
      "",
    ),
  );
  assert.ok(
    installer.includes("ExecStart=$release/scripts/deploy/run-db-due-operation.sh %i $commit"),
  );
  assert.match(installer, /if \[\[ "\$db_due_timer_was_armed" == true \]\]/);
  assert.match(installer, /systemctl enable --now "\$service-db-due.timer"/);
  assert.ok(installer.includes("User=www-data") && installer.includes("ProtectSystem=strict"));
  assert.match(starter, /flock -n 9/);
  assert.match(starter, /DEPLOYED_COMMIT/);
  assert.ok(starter.includes("health|ingest|drain"));
  assert.match(shellLogicalLines(runner), /--db-due --publish --max-fetch-errors=0/);
  assert.ok(runner.includes("--output=$output"));
  assert.match(runner, /trap 'rm -rf/);
  assert.ok(packageScript.includes("scripts/report-db-due-health.mjs"));
  assert.ok(packageScript.includes("scripts/deploy/db-due-assets.sh"));
});

test("failed cleanup restores DB due only when armed; success never restores", async () => {
  const installer = await readFile("scripts/deploy/install-release.sh", "utf8");
  // The first state values of the installer, its restore helper and the exit handler.
  const cleanup = installer.slice(
    installer.indexOf('db_due_backup=""'),
    installer.indexOf("trap cleanup_install EXIT"),
  );
  const temporary = await mkdtemp(path.join(os.tmpdir(), "db-due-rollback-"));
  try {
    for (const [armed, failed, priorActive, expected] of [
      [true, true, true, ["restore", "daemon-reload"]],
      [true, true, false, ["daemon-reload"]],
      [false, true, true, []],
      [true, false, true, []],
    ]) {
      const script =
        "set -euo pipefail; " +
        cleanup +
        "\n" +
        'db_due_restore_assets() { printf "restore\n"; }; systemctl() { printf "%s\n" "$*"; }; ' +
        ('prior_release_is_active() { [[ "$PRIOR_ACTIVE" == true ]]; }' +
          "; previous_commit=prior; web_unit_changed=false; ") +
        'db_due_assets_armed="$ARMED"; db_due_unit=unit; db_due_wrapper=wrapper; ' +
        'archive="$TEMP/archive"; env_source="$TEMP/env"; ' +
        (failed ? "false || cleanup_install" : "finished=true; cleanup_install");
      const result = spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: {
          ...process.env,
          TEMP: temporary,
          ARMED: armed ? "true" : "false",
          PRIOR_ACTIVE: priorActive ? "true" : "false",
        },
      });
      assert.equal(result.status, failed ? 1 : 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split("\n").filter(Boolean), expected);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
