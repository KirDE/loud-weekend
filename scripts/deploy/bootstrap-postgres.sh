#!/usr/bin/env bash
set -euo pipefail

database="${FESTIVAL_DB_NAME:-festival_radar}"
role="${FESTIVAL_DB_USER:-festival_radar}"
# Every local account can read process arguments and sudo logs them, so the password must never become one.
IFS= read -rsp "Database password: " password || true
[[ ! -t 0 ]] || echo

[[ "$database" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "invalid database name" >&2; exit 2; }
[[ "$role" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "invalid database role" >&2; exit 2; }
(( ${#password} >= 24 )) || { echo "database password on standard input needs at least 24 characters" >&2; exit 2; }

# psql treats backslashes and quotes inside a quoted \set value as special.
quoted_password="$(sed "s/[\\\\']/\\\\&/g" <<<"$password")"
sudo -u postgres psql --no-psqlrc --set=ON_ERROR_STOP=1 \
  --set=role_name="$role" --set=database_name="$database" postgres <<SQL
\set role_password '$quoted_password'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'role_name', :'role_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role_name') \gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', :'role_name', :'role_password') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'database_name', :'role_name')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'database_name') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'database_name') \gexec
SQL

echo "PostgreSQL database and least-privilege application role are ready."
