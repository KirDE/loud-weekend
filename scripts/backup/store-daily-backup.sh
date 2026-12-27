#!/usr/bin/env bash
# Store encrypted copies of the application database and the application files in the external storage of the operator.
# Setup, schedule, retention and restore: docs/production-deployment.md#daily-database-backup
set -euo pipefail
umask 077

storage="${DATABASE_BACKUP_STORAGE_URL:-}"
retention_days="${DATABASE_BACKUP_RETENTION_DAYS:-30}"
files="${DATABASE_BACKUP_FILES_DIRECTORY:-/opt/festival-radar/shared}"
state_file="${DATABASE_BACKUP_STATE_FILE:-/opt/festival-radar/shared/public-health/database-backup-state.json}"
credentials="${CREDENTIALS_DIRECTORY:?CREDENTIALS_DIRECTORY is required}"
queries="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

[[ "$storage" =~ ^ftps?://[^/@[:space:]]+/([^@[:space:]]+/)?$ ]] || {
  echo "DATABASE_BACKUP_STORAGE_URL must be an ftp:// or ftps:// directory with a final slash and no login" >&2
  exit 2
}
[[ "$retention_days" =~ ^[1-9][0-9]{0,3}$ ]] || {
  echo "DATABASE_BACKUP_RETENTION_DAYS must be a number of days" >&2
  exit 2
}

work="$(mktemp -d)"
state_tmp=""
trap 'rm -rf -- "$work" "$state_tmp"' EXIT
cd "$work"

# Without TLS for the login and the data curl stops before it sends the login.
remote() {
  curl -q --config "$credentials/storage.curl" --silent --show-error --proto '=ftp,ftps' --ssl-reqd \
    --connect-timeout 30 "$@"
}
# curl runs a command with a leading "-" in the storage directory after the transfer, here a new listing.
delete_stored() {
  local name commands=()
  for name in "$@"; do commands+=(--quote "-DELE $name"); done
  remote --list-only --output /dev/null "${commands[@]}" "$storage"
}
encrypt() {
  gpg --batch --no-options --homedir "$work/gnupg" --recipient-file "$credentials/public-key.asc" \
    --output "$1" --encrypt
}
# Read the stored object back. Equal bytes include an equal size and checksum.
store() {
  local name="$1" sha256
  if ! remote --upload-file "$name" "$storage" || ! remote "$storage$name" | cmp - "$name"; then
    delete_stored "$name" || true
    echo "backup $name was not stored correctly" >&2
    exit 1
  fi
  read -r sha256 _ < <(sha256sum "$name")
  echo "stored and verified $name: $(stat -c %s "$name") bytes, SHA-256 $sha256"
}

# Every local account can read process arguments, so libpq takes the connection from the environment.
# URL.parse, unlike new URL, does not print a malformed address with its password.
mapfile -t database < <("$NODE_BINARY" -p '
  const { hostname, port, username, password, pathname } = URL.parse(process.env.DATABASE_URL);
  [hostname, port || 5432, ...[username, password, pathname.slice(1)].map(decodeURIComponent)].join("\n")')
export PGHOST="${database[0]}" PGPORT="${database[1]}" PGUSER="${database[2]}"
export PGPASSWORD="${database[3]}" PGDATABASE="${database[4]}"

taken_at="$(date -u +%FT%TZ)"
stamp="${taken_at//[-:]/}"
database_archive="loud-weekend-pg-$stamp.tar.gpg"
files_archive="loud-weekend-files-$stamp.tar.gpg"

# The dump and the values that a restore must reproduce come from one snapshot.
psql -X -qAt -v ON_ERROR_STOP=1 -v queries="$queries" <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snapshot \gset
\setenv SNAPSHOT :snapshot
\! pg_dump --format=custom --snapshot="$SNAPSHOT" --file=partial.dump && mv partial.dump database.dump
\o counts.json
\i :queries/table-counts.sql
\o recipe-recovery.json
\i :queries/recipe-recovery-fingerprints.sql
COMMIT;
SQL
read -r dump_sha256 _ < <(sha256sum database.dump)
printf '{"sha256":"%s","counts":%s,"recipeRecovery":%s}\n' \
  "$dump_sha256" "$(<counts.json)" "$(<recipe-recovery.json)" > expected-counts.json

mkdir gnupg
tar --create database.dump expected-counts.json | encrypt "$database_archive"
rm -- database.dump
store "$database_archive"

# Only root can read production.env, so systemd hands over a copy. Status 1 of tar means that a file changed or
# disappeared while it was read, which is normal for running jobs. An unreadable file gives status 2.
{
  tar --create --exclude="${files##*/}/production.env" --exclude="${files##*/}/ingestion/.db-due.*" \
    --directory="${files%/*}" "${files##*/}" --directory="$credentials" production.env || (($? == 1))
} | encrypt "$files_archive"
store "$files_archive"

# Only two verified new backups remove old ones, and only files that this job named.
oldest="$(date -u -d "$retention_days days ago" +%Y%m%dT%H%M%SZ)"
listing="$(remote --list-only "$storage")"
expired=()
while IFS= read -r stored; do
  stored="${stored%$'\r'}"
  if [[ "$stored" =~ ^loud-weekend-(pg|files)-([0-9]{8}T[0-9]{6}Z)\.tar\.gpg$ &&
    "${BASH_REMATCH[2]}" < "$oldest" ]]; then
    expired+=("$stored")
  fi
done <<<"$listing"
if ((${#expired[@]})); then
  delete_stored "${expired[@]}"
  echo "removed after $retention_days days: ${expired[*]}"
fi

# /api/health/database-backup/ reports the age of this last complete run.
state_tmp="$(mktemp "$(dirname "$state_file")/.database-backup-state.XXXXXX")"
printf '{"takenAt":"%s"}\n' "$taken_at" > "$state_tmp"
chmod 0640 "$state_tmp"
mv -f -- "$state_tmp" "$state_file"
