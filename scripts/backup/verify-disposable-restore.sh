#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || $1 != /* || $2 != /* || ! -f $1 || ! -f $2 || -L $1 || -L $2 ]]; then
  echo 'usage: verify-disposable-restore.sh trusted.dump expected-counts.json (no target URL)' >&2
  exit 2
fi
archive=$(realpath -- "$1")
expected=$(realpath -- "$2")
command -v python3 >/dev/null
manifest=$(python3 - "$expected" "$archive" <<'PY'
import hashlib, json, pathlib, re, sys
count_keys = {
    'Festival', 'FestivalEdition', 'Artist', 'FestivalSource', 'FestivalPlaylist', 'AssetBlob', 'FestivalLogo',
}
recipe_scopes = {
    'FestivalSource', 'ImporterRecipeDraft', 'ImporterRecipeActivation', 'RecipeAttemptPin',
    'ImporterRecipeCaptureRun', 'ImporterRecipeCaptureBody', 'IngestionRun', 'IngestionAttempt',
    'IngestionCandidate', 'AdminAuditEntry', 'CatalogPublication', 'CatalogPlaylistRefresh',
    'IngestionNotificationOutbox', 'OperationalState', 'ImporterRecipeOriginBudget',
}
def require(condition):
    if not condition:
        raise ValueError()
def count(value):
    return type(value) is int and value >= 0
def checksum(value):
    return type(value) is str and re.fullmatch('[0-9a-f]{64}', value)
def unique_fields(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result
try:
    manifest = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'), object_pairs_hook=unique_fields)
    required = {'sha256', 'counts'}
    require(type(manifest) is dict and set(manifest) in (required, required | {'recipeRecovery'}))
    counts = manifest['counts']
    require(type(counts) is dict and count_keys <= set(counts) and all(map(count, counts.values())))
    require(checksum(manifest['sha256']))
    if 'recipeRecovery' in manifest:
        recipe = manifest['recipeRecovery']
        require(type(recipe) is dict and set(recipe) == {'version', 'fingerprints'})
        require(type(recipe['version']) is int and recipe['version'] in (1, 2, 3, 4, 5, 6, 7))
        fingerprints = recipe['fingerprints']
        require(type(fingerprints) is dict and set(fingerprints) == recipe_scopes)
        for value in fingerprints.values():
            require(type(value) is dict and set(value) == {'rows', 'sha256'})
            require(count(value['rows']) and checksum(value['sha256']))
    with open(sys.argv[2], 'rb') as archive:
        digest = hashlib.file_digest(archive, 'sha256').hexdigest()
    require(digest == manifest['sha256'])
    # Manifests from before table-counts.sql list only these seven tables.
    manifest['basic'] = set(counts) == count_keys
except (OSError, ValueError, TypeError, KeyError, RecursionError):
    sys.exit('invalid manifest or checksum mismatch; no restore attempted')
print(json.dumps(manifest, separators=(',', ':')))
PY
)
recipe_version=$(printf '%s\n' "$manifest" |
  python3 -c 'import json,sys; print(json.load(sys.stdin).get("recipeRecovery", {}).get("version", 0))')
docker_bin=$(command -v docker)
# Explicit local socket: never honor an operator environment pointing at a remote Docker host.
docker() { env -u DOCKER_HOST -u DOCKER_CONTEXT "$docker_bin" --host unix:///var/run/docker.sock "$@"; }
container=''
cleanup() { if [[ -n $container ]]; then docker rm -f "$container" >/dev/null 2>&1 || :; fi; }
trap cleanup EXIT
# New private database, no host mount, network, exposed port or supplied target.
# PostgreSQL 16 refuses archive format 1.16, which newer clients write. PostgreSQL 17 reads it and older formats.
container=$(docker run --rm -d --network none --security-opt no-new-privileges \
  --pids-limit 128 --memory 512m -e POSTGRES_PASSWORD=disposable-only postgres:17-alpine)
# The initialization server is socket-only. Wait for the final server on container loopback.
for ((i=0; i<30; i++)); do
  if docker exec -u postgres "$container" pg_isready -q -h 127.0.0.1 -U postgres 2>/dev/null; then break; fi
  if (( i == 29 )); then echo 'disposable database did not start' >&2; exit 1; fi
  sleep 1
done
docker exec -u postgres "$container" createdb -U postgres festival_restore
docker cp "$archive" "$container:/tmp/restore.dump" >/dev/null
docker exec -u root "$container" chown postgres:postgres /tmp/restore.dump
docker exec -u root "$container" chmod 0400 /tmp/restore.dump
docker exec -u postgres "$container" pg_restore --list /tmp/restore.dump >/dev/null
docker exec -u postgres "$container" pg_restore --exit-on-error --single-transaction \
  --no-owner --no-acl -U postgres -d festival_restore /tmp/restore.dump >/dev/null
counts=$(docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 \
  -U postgres -d festival_restore -f - < "$(dirname -- "${BASH_SOURCE[0]}")/table-counts.sql")
fingerprints='null'
if [[ $recipe_version != 0 ]]; then
  query_file=$(dirname -- "${BASH_SOURCE[0]}")/recipe-recovery-fingerprints.sql
  fingerprints=$(docker exec -i -u postgres "$container" psql -X -qAt -v ON_ERROR_STOP=1 \
    -v "recipe_recovery_version=$recipe_version" -U postgres -d festival_restore -f - < "$query_file")
fi
printf '%s\n' "$manifest" "$counts" "$fingerprints" | python3 -c '
import json, sys
expected = json.loads(sys.stdin.readline())
counts = json.loads(sys.stdin.readline())
fingerprints = json.loads(sys.stdin.readline())
unlisted = counts.keys() - expected["counts"].keys() if expected["basic"] else set()
counts = {name: rows for name, rows in counts.items() if name not in unlisted}
if counts != expected["counts"]:
    difference = "; ".join(
        "%s: expected %s, restored %s" % (name, expected["counts"].get(name, "no table"), counts.get(name, "no table"))
        for name in sorted(counts.keys() | expected["counts"].keys())
        if counts.get(name) != expected["counts"].get(name))
    sys.exit(f"restore count parity failed ({difference}); disposable database will be removed")
if "recipeRecovery" in expected and fingerprints != expected["recipeRecovery"]:
    sys.exit("restore recipe recovery fingerprint parity failed; disposable database will be removed")
print("disposable restore succeeded; independent manifest count parity:", json.dumps(counts, sort_keys=True))
if unlisted:
    print(f"WARNING: older seven-table manifest; {len(unlisted)} other tables were not compared", file=sys.stderr)
if "recipeRecovery" in expected:
    print("independent recipe recovery fingerprints matched, version", fingerprints["version"])
'
