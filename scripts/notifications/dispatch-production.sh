#!/usr/bin/env bash
set -euo pipefail

state_file="${NOTIFICATION_SCHEDULER_STATE_FILE:-\
/opt/festival-radar/shared/public-health/notification-scheduler-state.json}"
lock_file="${NOTIFICATION_SCHEDULER_LOCK_FILE:-/run/festival-radar-notifications/dispatch.lock}"
app_url="${NOTIFICATION_SCHEDULER_APP_URL:-http://127.0.0.1:3100}"

test -n "${INTERNAL_API_SECRET:-}" || { echo "INTERNAL_API_SECRET is required" >&2; exit 2; }
exec 9>"$lock_file"
flock -n 9 || { echo "notification dispatch already running"; exit 0; }

started_at="$(date -u +%FT%TZ)"
response_file="$(mktemp)"
state_tmp="$(mktemp "$(dirname "$state_file")/.notification-scheduler-state.XXXXXX")"
trap 'rm -f "$response_file" "$state_tmp"' EXIT

http_status=""
# Every local account can read process arguments, so curl takes the secret header from standard input.
if http_status="$(curl --silent --show-error --max-time 240 \
  -H @- <<<"authorization: Bearer $INTERNAL_API_SECRET" \
  -H "content-type: application/json" \
  --data '{"limit":500}' \
  --output "$response_file" \
  --write-out '%{http_code}' \
  "${app_url%/}/api/notifications/dispatch/")" && [[ "$http_status" == 2?? ]]; then
  finished_at="$(date -u +%FT%TZ)"
  "$NODE_BINARY" - "$response_file" "$state_file" "$started_at" "$finished_at" >"$state_tmp" <<'NODE'
const fs = require("node:fs");
const [file, stateFile, startedAt, finishedAt] = process.argv.slice(2);
const result = JSON.parse(fs.readFileSync(file, "utf8"));
let previous = {};
try { previous = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
const statuses = (result.results || []).reduce((out, item) => {
  out[item.status] = (out[item.status] || 0) + 1;
  return out;
}, {});
const hadDelivery = (result.results || []).length > 0;
const state = {
  startedAt, finishedAt, ok: true, processed: result.processed, statuses,
  lastDeliveryAt: hadDelivery ? finishedAt : previous.lastDeliveryAt,
  lastDeliveryStatuses: hadDelivery ? statuses : previous.lastDeliveryStatuses,
};
for (const key of ["lastDeliveryAt", "lastDeliveryStatuses"]) if (state[key] === undefined) delete state[key];
process.stdout.write(JSON.stringify(state) + "\n");
NODE
  chmod 0640 "$state_tmp"
  mv -f "$state_tmp" "$state_file"
  cat "$state_file"
else
  finished_at="$(date -u +%FT%TZ)"
  if [[ -n "$http_status" && "$http_status" != "000" ]]; then
    printf 'notification dispatch failed with HTTP %s\n' "$http_status" >&2
  else
    printf 'notification dispatch request failed before an HTTP response\n' >&2
  fi
  printf '{"startedAt":"%s","finishedAt":"%s","ok":false}\n' "$started_at" "$finished_at" >"$state_tmp"
  chmod 0640 "$state_tmp"
  mv -f "$state_tmp" "$state_file"
  exit 1
fi
