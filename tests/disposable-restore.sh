#!/usr/bin/env bash
# Synthetic only: never reads a host database or a production archive.
set -euo pipefail
docker_bin=$(command -v docker)
docker() { env -u DOCKER_HOST -u DOCKER_CONTEXT "$docker_bin" --host unix:///var/run/docker.sock "$@"; }
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
container=''
cleanup() {
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null 2>&1 || :; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
container=$(docker run --rm -d --network none --security-opt no-new-privileges \
  --pids-limit 128 --memory 512m -e POSTGRES_PASSWORD=disposable-only postgres:17-alpine)
# The initialization server is socket-only. Wait for the final server on container loopback.
for ((i=0; i<30; i++)); do
  if docker exec -u postgres "$container" pg_isready -q -h 127.0.0.1 -U postgres 2>/dev/null; then break; fi
  if (( i == 29 )); then exit 1; fi
  sleep 1
done
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
CREATE TABLE "Festival" (id int PRIMARY KEY);
CREATE TABLE "FestivalEdition" (id int PRIMARY KEY);
CREATE TABLE "Artist" (id int PRIMARY KEY);
CREATE TABLE "FestivalSource" (id int PRIMARY KEY);
CREATE TABLE "FestivalPlaylist" (id int PRIMARY KEY);
CREATE TABLE "AssetBlob" (id int PRIMARY KEY);
CREATE TABLE "FestivalLogo" (id int PRIMARY KEY);
INSERT INTO "Festival" VALUES (1);
INSERT INTO "FestivalEdition" VALUES (1);
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/synthetic.dump"
chmod 0600 "$tmp/synthetic.dump"
python3 - "$tmp" <<'PY'
import hashlib, json, pathlib, sys
p = pathlib.Path(sys.argv[1])
counts = {key: int(key in ('Festival', 'FestivalEdition')) for key in (
    'Festival', 'FestivalEdition', 'Artist', 'FestivalSource', 'FestivalPlaylist', 'AssetBlob', 'FestivalLogo')}
sha = hashlib.sha256((p / 'synthetic.dump').read_bytes()).hexdigest()
(p / 'expected.json').write_text(json.dumps({'sha256': sha, 'counts': counts}))
counts['Artist'] = 1
(p / 'wrong-count.json').write_text(json.dumps({'sha256': sha, 'counts': counts}))
(p / 'wrong-hash.json').write_text(json.dumps({'sha256': '0' * 64, 'counts': counts}))
PY
script="$root/scripts/backup/verify-disposable-restore.sh"
DOCKER_HOST=tcp://127.0.0.1:1 "$script" "$tmp/synthetic.dump" "$tmp/expected.json"
if "$script" "$tmp/synthetic.dump" "$tmp/wrong-count.json"; then
  echo 'count mismatch was accepted' >&2; exit 1
fi
if "$script" "$tmp/synthetic.dump" "$tmp/wrong-hash.json"; then
  echo 'checksum mismatch was accepted' >&2; exit 1
fi
if "$script" "$tmp/synthetic.dump" "$tmp/expected.json" 'postgresql://production'; then
  echo 'target URL argument was accepted' >&2; exit 1
fi
echo 'synthetic restore, wrong count, wrong checksum and target rejection passed'

docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
CREATE TABLE "ImporterRecipeDraft" (
  "sourceId" int, revision int, "editionId" text, binding jsonb, recipe jsonb,
  PRIMARY KEY ("sourceId", revision)
);
CREATE TABLE "ImporterRecipeActivation" ("sourceId" int PRIMARY KEY, revision int, generation int);
CREATE TABLE "ImporterRecipeOriginBudget" (
  origin text PRIMARY KEY, owner text, "expiresAt" timestamptz, "retryAtMs" bigint
);
CREATE TABLE "RecipeAttemptPin" (id text PRIMARY KEY, "sourceId" int, revision int, generation int);
CREATE TABLE "ImporterRecipeCaptureRun" (
  id text PRIMARY KEY, "attemptPinId" text, "expiresAt" timestamptz, manifest jsonb, "manifestSha256" text
);
CREATE TABLE "ImporterRecipeCaptureBody" ("runId" text, position int, body bytea, PRIMARY KEY ("runId", position));
CREATE TABLE "IngestionRun" (id text PRIMARY KEY, "sourceCommit" text);
CREATE TABLE "IngestionAttempt" (id text PRIMARY KEY, "runId" text, "recipeCaptureId" text);
CREATE TABLE "IngestionCandidate" (id text PRIMARY KEY, "attemptId" text, "reviewState" text);
CREATE TABLE "AdminAuditEntry" (id text PRIMARY KEY, target text, action text, metadata jsonb);
CREATE TABLE "CatalogPublication" (id text PRIMARY KEY, "sourceId" text, evidence jsonb);
CREATE TABLE "CatalogPlaylistRefresh" (id text PRIMARY KEY, "publicationId" text, status text);
CREATE TABLE "IngestionNotificationOutbox" (id text PRIMARY KEY, "publicationId" text, "dedupeKey" text);
CREATE TABLE "OperationalState" (key text PRIMARY KEY, payload jsonb);

INSERT INTO "FestivalSource" VALUES (1);
INSERT INTO "ImporterRecipeDraft" VALUES (1, 2, 'edition', '{"entryPath":"/"}', '{"revision":2}');
INSERT INTO "ImporterRecipeActivation" VALUES (1, 2, 3);
INSERT INTO "ImporterRecipeOriginBudget"
VALUES ('https://source.example.test', 'fixture-lease', '2027-01-02T03:04:05Z', 1798859050000);
INSERT INTO "RecipeAttemptPin" VALUES ('pin', 1, 2, 3), ('native-pin', 1, 2, 3);
INSERT INTO "ImporterRecipeCaptureRun" VALUES
  ('capture', 'pin', '2027-01-02T03:04:05Z', '{}', repeat('a', 64)),
  ('native-capture', 'native-pin', '2027-01-03T03:04:05Z', '{}', repeat('c', 64));
INSERT INTO "ImporterRecipeCaptureBody" VALUES ('capture', 0, decode('616263', 'hex'));
INSERT INTO "IngestionRun" VALUES ('run', repeat('b', 40)), ('native-run', repeat('b', 40));
INSERT INTO "IngestionAttempt" VALUES
  ('attempt', 'run', 'capture'), ('native-attempt', 'native-run', 'native-capture'), ('legacy-attempt', 'run', NULL);
INSERT INTO "IngestionCandidate" VALUES
  ('candidate', 'attempt', 'APPROVED'), ('native-candidate', 'native-attempt', 'PUBLISHED'),
  ('legacy-candidate', 'legacy-attempt', 'PUBLISHED');
INSERT INTO "AdminAuditEntry" VALUES ('audit', 'candidate', 'ingestion.recipe.approve-organizer', '{"pin":"pin"}');
INSERT INTO "CatalogPublication" VALUES
  ('publication', 'recipe-review:candidate', '{"capture":"capture"}'),
  ('ticket-publication', 'recipe-review-ticket-status:ticket-candidate', '{}'),
  ('roster-publication', 'recipe-review-headliners:roster-candidate', '{}'),
  ('native-publication', 'ingestion:native-candidate', '{"capture":"native-capture"}'),
  ('legacy-publication', 'ingestion:legacy-candidate', '{}'),
  ('other-publication', 'recipe-review-headliners-old:other-candidate', '{}');
INSERT INTO "CatalogPlaylistRefresh" VALUES
  ('refresh', 'publication', 'PENDING'),
  ('roster-refresh', 'roster-publication', 'PENDING'),
  ('native-refresh', 'native-publication', 'PENDING'),
  ('legacy-refresh', 'legacy-publication', 'PENDING'),
  ('other-refresh', 'other-publication', 'PENDING');
INSERT INTO "IngestionNotificationOutbox" VALUES
  ('notification', 'publication', 'event'),
  ('ticket-notification', 'ticket-publication', 'ticket-event'),
  ('native-notification', 'native-publication', 'native-event'),
  ('legacy-notification', 'legacy-publication', 'legacy-event'),
  ('other-notification', 'other-publication', 'other-event');
INSERT INTO "OperationalState" VALUES ('import-event-recipe-pin', '{"candidateId":"candidate"}');
INSERT INTO "OperationalState" VALUES ('import-date-review-v1-recipe-date-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-date-review-v0-recipe-date-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-candidate-review-v1-recipe-candidate-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-candidate-review-v0-recipe-candidate-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES
  ('import-candidate-diagnostic-v1-recipe-warning-pin', '{"status":"pending"}'),
  ('import-candidate-diagnostic-v0-recipe-warning-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES
  ('import-candidate-admission-warning-v1-recipe-warning-pin', '{"status":"pending"}'),
  ('import-candidate-admission-warning-v0-recipe-warning-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES
  ('import-candidate-roster-v1-recipe-roster-pin', '{"status":"pending"}'),
  ('import-candidate-roster-v0-recipe-roster-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES
  ('import-candidate-review-v2-recipe-camping-pin', '{"status":"pending"}'),
  ('import-candidate-review-v3-recipe-camping-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES
  ('import-candidate-page-roster-v1-recipe-page-pin', '{"status":"pending"}'),
  ('import-candidate-page-roster-v0-recipe-page-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-dispatch-fixture', '{"accepted":true}');
INSERT INTO "OperationalState" VALUES
  ('playlist-provider:v1:spotify:roster-refresh', '{"status":"PENDING"}'),
  ('playlist-provider:v1:youtube_music:roster-refresh', '{"status":"BLOCKED"}'),
  ('playlist-discovery:spotify:v1:roster-refresh', '{"checkpoint":"fixture"}'),
  ('playlist-provider:v1:youtube_music:native-refresh', '{"status":"BLOCKED"}'),
  ('playlist-provider:v1:spotify:legacy-refresh', '{}'),
  ('playlist-provider:v1:spotify:other-refresh', '{}'),
  ('playlist-provider:v1:unknown:roster-refresh', '{}'),
  ('playlist-discovery:spotify:v1:other-refresh', '{}'),
  ('unrelated-provider-state', '{}');
SQL
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -f - \
  < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints.json"
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -v recipe_recovery_version=1 \
  -U postgres -f - < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints-v1.json"
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -v recipe_recovery_version=2 \
  -U postgres -f - < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints-v2.json"
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -v recipe_recovery_version=3 \
  -U postgres -f - < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints-v3.json"
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -v recipe_recovery_version=4 \
  -U postgres -f - < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints-v4.json"
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -v recipe_recovery_version=5 \
  -U postgres -f - < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints-v5.json"
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -v recipe_recovery_version=6 \
  -U postgres -f - < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints-v6.json"
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/recipe.dump"
docker exec -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres \
  -c "UPDATE \"ImporterRecipeCaptureBody\" SET body = decode('646566', 'hex')" >/dev/null
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-body.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "ImporterRecipeCaptureBody" SET body = decode('616263', 'hex');
UPDATE "ImporterRecipeOriginBudget" SET "retryAtMs" = "retryAtMs" + 60000;
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-pause.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "ImporterRecipeOriginBudget" SET "retryAtMs" = "retryAtMs" - 60000;
UPDATE "OperationalState" SET payload = '{"status":"PENDING"}'
WHERE key = 'playlist-provider:v1:youtube_music:native-refresh';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-checkpoint.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "OperationalState" SET payload = '{"status":"BLOCKED"}'
WHERE key = 'playlist-provider:v1:youtube_music:native-refresh';
UPDATE "CatalogPublication" SET evidence = '{"capture":"changed"}' WHERE id = 'native-publication';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-native-publication.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "CatalogPublication" SET evidence = '{"capture":"native-capture"}' WHERE id = 'native-publication';
UPDATE "OperationalState" SET payload = '{"status":"done"}'
WHERE key = 'import-candidate-diagnostic-v1-recipe-warning-pin';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-diagnostic.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "OperationalState" SET payload = '{"status":"pending"}'
WHERE key = 'import-candidate-diagnostic-v1-recipe-warning-pin';
UPDATE "OperationalState" SET payload = '{"status":"done"}'
WHERE key = 'import-candidate-admission-warning-v1-recipe-warning-pin';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-admission-warning.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "OperationalState" SET payload = '{"status":"pending"}'
WHERE key = 'import-candidate-admission-warning-v1-recipe-warning-pin';
UPDATE "OperationalState" SET payload = '{"status":"done"}'
WHERE key = 'import-candidate-roster-v1-recipe-roster-pin';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-roster.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "OperationalState" SET payload = '{"status":"pending"}'
WHERE key = 'import-candidate-roster-v1-recipe-roster-pin';
UPDATE "OperationalState" SET payload = '{"status":"done"}'
WHERE key = 'import-candidate-review-v2-recipe-camping-pin';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-camping.dump"
docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
UPDATE "OperationalState" SET payload = '{"status":"pending"}'
WHERE key = 'import-candidate-review-v2-recipe-camping-pin';
UPDATE "OperationalState" SET payload = '{"status":"done"}'
WHERE key = 'import-candidate-page-roster-v1-recipe-page-pin';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-page-roster.dump"
chmod 0600 "$tmp/"*.dump
python3 - "$tmp" <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
manifest = json.loads((root / 'expected.json').read_text())
manifest['counts']['FestivalSource'] = 1
recipe = json.loads((root / 'recipe-fingerprints.json').read_text())
assert recipe['version'] == 7
expected_rows = dict.fromkeys(recipe['fingerprints'], 1)
expected_rows.update(
    RecipeAttemptPin=2, ImporterRecipeCaptureRun=2, IngestionRun=2, IngestionAttempt=2, IngestionCandidate=2,
    CatalogPublication=4, CatalogPlaylistRefresh=3, IngestionNotificationOutbox=3, OperationalState=13,
)
assert {scope: item['rows'] for scope, item in recipe['fingerprints'].items()} == expected_rows
v6 = json.loads((root / 'recipe-fingerprints-v6.json').read_text())
assert v6['version'] == 6
assert {scope: item['rows'] for scope, item in v6['fingerprints'].items()} == dict(expected_rows, OperationalState=12)
v5 = json.loads((root / 'recipe-fingerprints-v5.json').read_text())
assert v5['version'] == 5
assert {scope: item['rows'] for scope, item in v5['fingerprints'].items()} == dict(expected_rows, OperationalState=11)
v4 = json.loads((root / 'recipe-fingerprints-v4.json').read_text())
assert v4['version'] == 4
assert {scope: item['rows'] for scope, item in v4['fingerprints'].items()} == dict(expected_rows, OperationalState=10)
v3 = json.loads((root / 'recipe-fingerprints-v3.json').read_text())
assert v3['version'] == 3
assert {scope: item['rows'] for scope, item in v3['fingerprints'].items()} == dict(expected_rows, OperationalState=9)
v2 = json.loads((root / 'recipe-fingerprints-v2.json').read_text())
assert v2['version'] == 2
assert {scope: item['rows'] for scope, item in v2['fingerprints'].items()} == dict(expected_rows, OperationalState=8)
v1 = json.loads((root / 'recipe-fingerprints-v1.json').read_text())
assert v1['version'] == 1
previous_rows = dict(expected_rows, CatalogPublication=3, CatalogPlaylistRefresh=2,
                     IngestionNotificationOutbox=2, OperationalState=7)
assert {scope: item['rows'] for scope, item in v1['fingerprints'].items()} == previous_rows
manifest['recipeRecovery'] = recipe
for label in ['recipe', 'changed-body', 'changed-pause', 'changed-checkpoint', 'changed-native-publication',
              'changed-diagnostic', 'changed-admission-warning', 'changed-roster', 'changed-camping',
              'changed-page-roster']:
    manifest['sha256'] = hashlib.sha256((root / f'{label}.dump').read_bytes()).hexdigest()
    (root / f'{label}.json').write_text(json.dumps(manifest))
manifest['sha256'] = hashlib.sha256((root / 'recipe.dump').read_bytes()).hexdigest()
(root / 'recipe-v1.json').write_text(json.dumps({**manifest, 'recipeRecovery': v1}))
(root / 'recipe-v2.json').write_text(json.dumps({**manifest, 'recipeRecovery': v2}))
(root / 'recipe-v3.json').write_text(json.dumps({**manifest, 'recipeRecovery': v3}))
(root / 'recipe-v4.json').write_text(json.dumps({**manifest, 'recipeRecovery': v4}))
(root / 'recipe-v5.json').write_text(json.dumps({**manifest, 'recipeRecovery': v5}))
(root / 'recipe-v6.json').write_text(json.dumps({**manifest, 'recipeRecovery': v6}))
recipe['version'] = 8
(root / 'unsupported-version.json').write_text(json.dumps(manifest))
recipe['version'] = 7
recipe['fingerprints'].pop('ImporterRecipeCaptureBody')
(root / 'missing-scope.json').write_text(json.dumps(manifest))
PY
"$script" "$tmp/recipe.dump" "$tmp/recipe.json"
"$script" "$tmp/recipe.dump" "$tmp/recipe-v1.json"
"$script" "$tmp/recipe.dump" "$tmp/recipe-v2.json"
"$script" "$tmp/recipe.dump" "$tmp/recipe-v3.json"
"$script" "$tmp/recipe.dump" "$tmp/recipe-v4.json"
"$script" "$tmp/recipe.dump" "$tmp/recipe-v5.json"
"$script" "$tmp/recipe.dump" "$tmp/recipe-v6.json"
for changed in changed-body changed-pause changed-checkpoint changed-native-publication changed-diagnostic \
  changed-admission-warning changed-roster changed-camping changed-page-roster; do
  if "$script" "$tmp/$changed.dump" "$tmp/$changed.json" > "$tmp/recipe-error" 2>&1 ||
     ! grep -Fq 'restore recipe recovery fingerprint parity failed' "$tmp/recipe-error"; then
    echo "same-count recovery drift was not detected: $changed" >&2; exit 1
  fi
done
for invalid in missing-scope unsupported-version; do
  if PYTHONOPTIMIZE=1 "$script" "$tmp/recipe.dump" "$tmp/$invalid.json" > "$tmp/recipe-error" 2>&1 ||
     ! grep -Fq 'invalid manifest or checksum mismatch; no restore attempted' "$tmp/recipe-error"; then
    echo 'invalid recipe recovery manifest was not rejected before restore' >&2; exit 1
  fi
done
echo 'recipe recovery fingerprints matched; drift and invalid versions rejected'

docker exec -i -u postgres "$container" psql -X -v ON_ERROR_STOP=1 -U postgres <<'SQL' >/dev/null
CREATE TABLE "SyncDocument" (id int PRIMARY KEY);
CREATE TABLE "LineupEntry" (id int PRIMARY KEY);
INSERT INTO "SyncDocument" VALUES (1), (2);
INSERT INTO "LineupEntry" VALUES (1);
SQL
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -f - \
  < "$root/scripts/backup/table-counts.sql" > "$tmp/table-counts.json"
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/all-tables.dump"
docker exec -u postgres "$container" pg_dump -Fc -U postgres \
  --exclude-table-data='public."SyncDocument"' postgres > "$tmp/missing-rows.dump"
docker exec -u postgres "$container" pg_dump -Fc -U postgres \
  --exclude-table='public."LineupEntry"' postgres > "$tmp/missing-table.dump"
chmod 0600 "$tmp/"*.dump
python3 - "$tmp" <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
counts = json.loads((root / 'table-counts.json').read_text())
assert len(counts) == 23 and counts['SyncDocument'] == 2 and counts['LineupEntry'] == 1 and counts['Artist'] == 0
def write(label, dump, counts):
    sha = hashlib.sha256((root / f'{dump}.dump').read_bytes()).hexdigest()
    (root / f'{label}.json').write_text(json.dumps({'sha256': sha, 'counts': counts}))
for label in ['all-tables', 'missing-rows', 'missing-table']:
    write(label, label, counts)
write('unlisted-table', 'all-tables', {name: rows for name, rows in counts.items() if name != 'SyncDocument'})
basic = json.loads((root / 'expected.json').read_text())['counts']
write('basic', 'missing-rows', {name: counts[name] for name in basic})
write('incomplete', 'all-tables', {name: rows for name, rows in counts.items() if name != 'Festival'})
PY
"$script" "$tmp/all-tables.dump" "$tmp/all-tables.json"
reject() {
  if "$script" "$tmp/$1.dump" "$tmp/$2.json" > "$tmp/count-error" 2>&1 || ! grep -Fq "$3" "$tmp/count-error"; then
    echo "table count difference was not detected: $2" >&2; exit 1
  fi
}
reject missing-rows missing-rows 'restore count parity failed (SyncDocument: expected 2, restored 0)'
reject missing-table missing-table 'restore count parity failed (LineupEntry: expected 1, restored no table)'
reject all-tables unlisted-table 'restore count parity failed (SyncDocument: expected no table, restored 2)'
reject all-tables incomplete 'invalid manifest or checksum mismatch; no restore attempted'
"$script" "$tmp/missing-rows.dump" "$tmp/basic.json" 2>&1 |
  grep -F 'older seven-table manifest; 16 other tables were not compared'
echo 'all-table counts matched; missing rows, missing tables and unlisted tables rejected'
