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
  --pids-limit 128 --memory 512m -e POSTGRES_PASSWORD=disposable-only postgres:16-alpine)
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
INSERT INTO "RecipeAttemptPin" VALUES ('pin', 1, 2, 3);
INSERT INTO "ImporterRecipeCaptureRun" VALUES ('capture', 'pin', '2027-01-02T03:04:05Z', '{}', repeat('a', 64));
INSERT INTO "ImporterRecipeCaptureBody" VALUES ('capture', 0, decode('616263', 'hex'));
INSERT INTO "IngestionRun" VALUES ('run', repeat('b', 40));
INSERT INTO "IngestionAttempt" VALUES ('attempt', 'run', 'capture');
INSERT INTO "IngestionCandidate" VALUES ('candidate', 'attempt', 'APPROVED');
INSERT INTO "AdminAuditEntry" VALUES ('audit', 'candidate', 'ingestion.recipe.approve-organizer', '{"pin":"pin"}');
INSERT INTO "CatalogPublication" VALUES
  ('publication', 'recipe-review:candidate', '{"capture":"capture"}'),
  ('ticket-publication', 'recipe-review-ticket-status:ticket-candidate', '{}'),
  ('roster-publication', 'recipe-review-headliners:roster-candidate', '{}'),
  ('other-publication', 'recipe-review-headliners-old:other-candidate', '{}');
INSERT INTO "CatalogPlaylistRefresh" VALUES
  ('refresh', 'publication', 'PENDING'),
  ('roster-refresh', 'roster-publication', 'PENDING'),
  ('other-refresh', 'other-publication', 'PENDING');
INSERT INTO "IngestionNotificationOutbox" VALUES
  ('notification', 'publication', 'event'),
  ('ticket-notification', 'ticket-publication', 'ticket-event'),
  ('other-notification', 'other-publication', 'other-event');
INSERT INTO "OperationalState" VALUES ('import-event-recipe-pin', '{"candidateId":"candidate"}');
INSERT INTO "OperationalState" VALUES ('import-date-review-v1-recipe-date-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-date-review-v0-recipe-date-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-candidate-review-v1-recipe-candidate-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-candidate-review-v0-recipe-candidate-pin', '{"status":"pending"}');
INSERT INTO "OperationalState" VALUES ('import-dispatch-fixture', '{"accepted":true}');
INSERT INTO "OperationalState" VALUES
  ('playlist-provider:v1:spotify:roster-refresh', '{"status":"PENDING"}'),
  ('playlist-provider:v1:youtube_music:roster-refresh', '{"status":"BLOCKED"}'),
  ('playlist-discovery:spotify:v1:roster-refresh', '{"checkpoint":"fixture"}'),
  ('playlist-provider:v1:spotify:other-refresh', '{}'),
  ('playlist-provider:v1:unknown:roster-refresh', '{}'),
  ('playlist-discovery:spotify:v1:other-refresh', '{}'),
  ('unrelated-provider-state', '{}');
SQL
docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -f - \
  < "$root/scripts/backup/recipe-recovery-fingerprints.sql" > "$tmp/recipe-fingerprints.json"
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
WHERE key = 'playlist-provider:v1:youtube_music:roster-refresh';
SQL
docker exec -u postgres "$container" pg_dump -Fc -U postgres postgres > "$tmp/changed-checkpoint.dump"
chmod 0600 "$tmp/"*.dump
python3 - "$tmp" <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
manifest = json.loads((root / 'expected.json').read_text())
manifest['counts']['FestivalSource'] = 1
recipe = json.loads((root / 'recipe-fingerprints.json').read_text())
assert recipe['version'] == 1
expected_rows = dict.fromkeys(recipe['fingerprints'], 1)
expected_rows.update(
    CatalogPublication=3, CatalogPlaylistRefresh=2, IngestionNotificationOutbox=2, OperationalState=7,
)
assert {scope: item['rows'] for scope, item in recipe['fingerprints'].items()} == expected_rows
manifest['recipeRecovery'] = recipe
for label in ['recipe', 'changed-body', 'changed-pause', 'changed-checkpoint']:
    manifest['sha256'] = hashlib.sha256((root / f'{label}.dump').read_bytes()).hexdigest()
    (root / f'{label}.json').write_text(json.dumps(manifest))
manifest['sha256'] = hashlib.sha256((root / 'recipe.dump').read_bytes()).hexdigest()
recipe['version'] = 2
(root / 'unsupported-version.json').write_text(json.dumps(manifest))
recipe['version'] = 1
recipe['fingerprints'].pop('ImporterRecipeCaptureBody')
(root / 'missing-scope.json').write_text(json.dumps(manifest))
PY
"$script" "$tmp/recipe.dump" "$tmp/recipe.json"
for changed in changed-body changed-pause changed-checkpoint; do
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
echo 'recipe recovery fingerprints matched; same-count body, pause and provider drift and invalid version rejected'
