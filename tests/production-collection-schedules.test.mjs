import { shellLogicalLines } from "./support/source-contracts.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const jobs = [
  "artist-identities",
  "artist-enrichment",
  "artist-setlists",
  "playlists-db",
  "playlists-youtube",
  "source-monitor",
];

test("production installer owns every collection schedule", async () => {
  const [installer, runner, packager, deploy] = await Promise.all([
    readFile("scripts/deploy/install-release.sh", "utf8"),
    readFile("scripts/deploy/run-collection-job.sh", "utf8"),
    readFile("scripts/deploy/package-release.sh", "utf8"),
    readFile(".github/workflows/deploy.yml", "utf8"),
  ]);
  for (const job of jobs) {
    assert.match(installer, new RegExp(`install_collection_timer ${job}`));
    assert.match(runner, new RegExp(`${job}\\)`));
  }
  assert.doesNotMatch(installer, /for collection_job in[^;]*artist-setlists/);
  assert.match(installer, /Persistent=true/);
  assert.match(installer, /RandomizedDelaySec=300/);
  assert.match(packager, /scripts\/spotify_gmm_2026\/\./);
  assert.match(packager, /spotify_gmm_2026\/spotify_auth\.py/);
  assert.match(shellLogicalLines(packager), /python3 -m pip install[^\n]+--target[^\n]+\.python/);
  assert.match(deploy, /actions\/setup-python@[0-9a-f]{40}/);
  assert.match(installer, /Environment=PYTHONPATH=\$app_root\/current\/\.python/);
  assert.match(installer, /^Environment=PLAYLIST_PYTHON=\/usr\/bin\/python3\.13$/m);
  assert.doesNotMatch(installer, /python3 -m venv|playlist-venv\/bin\/pip/);
  for (const name of ["SETLIST_API_KEY", "SPOTIFY_REFRESH_TOKEN"])
    assert.match(deploy, new RegExp(name));
});
