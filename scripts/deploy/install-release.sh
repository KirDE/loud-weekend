#!/usr/bin/env bash
set -euo pipefail

archive="${1:?usage: install-release.sh ARCHIVE COMMIT ENV_FILE}"
commit="${2:?usage: install-release.sh ARCHIVE COMMIT ENV_FILE}"
env_source="${3:?usage: install-release.sh ARCHIVE COMMIT ENV_FILE}"
db_due_backup=""
db_due_assets_armed=false
scheduler_assets_armed=false
scheduler_backup=""
runtime_preflight=""
finished=false previous="" previous_commit="" web_unit_changed=false web_server_changed=false
repeated=false copy_replaced=false active_image="" tag_moved=false
env_changed=false had_previous_env=false shared_owner=""
healthy="" restored="" not_restored=""
prior_release_is_active() {
  [[ "$healthy" != true && -n "$previous" && "$previous_commit" =~ ^[0-9a-f]{40}$ &&
     "$previous" == "$app_root/releases/$previous_commit" &&
     "$(readlink -f "$app_root/current" 2>/dev/null)" == "$previous" &&
     "$(cat "$previous/DEPLOYED_COMMIT" 2>/dev/null)" == "$previous_commit" ]]
}
# Run one restore step and keep its result for the final message.
put_back() {
  local part="$1"
  shift
  if "$@"; then
    restored+="${restored:+, }$part"
  else
    not_restored+="${not_restored:+, }$part"
    cleanup_failed=true
  fi
}
cleanup_install() {
  local status=$? active=uncertain cleanup_failed=false retain_backups=false
  set +e
  trap '' PIPE # Finish even when the SSH connection for the messages is gone.
  # A signal, for example from a message to a closed connection, ends the
  # installer with the status of its last command, which can be 0.
  [[ "$finished" == true || "$status" -ne 0 ]] || status=1
  if [[ "$status" -ne 0 ]]; then
    # A healthy new copy stays, even if a later step fails.
    if [[ "$healthy" != true ]]; then
      if [[ "$copy_replaced" == true ]]; then put_back "release directory" restore_active_copy; fi
      if [[ "$tag_moved" == true ]]; then put_back "container image" restore_container_tag; fi
    fi
    # Even a failed activation command may have switched current. Restore old
    # assets only when the actual current still selects the prior stamped
    # release (or rollback really selected it). Unknown current/stamp fails closed.
    if prior_release_is_active; then
      active="$previous_commit"
      if [[ "$web_unit_changed" == true ]]; then put_back "web unit" restore_web_unit; fi
      if [[ "$scheduler_assets_armed" == true ]]; then
        put_back "ingestion scheduler" scheduler_restore_assets "$scheduler_backup"
      fi
      if [[ "$db_due_assets_armed" == true ]]; then
        put_back "ingestion service" db_due_restore_assets "$db_due_unit" "$db_due_wrapper" "$db_due_backup"
      fi
      if [[ "$web_server_changed" == true ]]; then put_back "web server files" restore_web_server; fi
      if [[ "$db_due_assets_armed" == true || "$scheduler_assets_armed" == true ]]; then
        systemctl daemon-reload || cleanup_failed=true
      fi
      if [[ "$env_changed" == true ]]; then put_back "production.env" restore_environment; fi
      # A release from before the root-owned shared directory writes directly into it.
      # The installer writes there only before this step and restarts that release only after it.
      if [[ -n "$shared_owner" ]]; then put_back "shared directory owner" chown "$shared_owner" "$shared"; fi
      # The new release was started and is not healthy.
      if [[ "$healthy" == false ]]; then
        put_back "web service (health not checked)" systemctl restart "$service"
      fi
      if [[ -n "${paused_provider_timers[*]:-}" ]]; then
        exec 6<&- 7<&-
        put_back "playlist and enrichment timers" resume_provider_timers
      fi
    elif [[ "$db_due_assets_armed" == true || "$scheduler_assets_armed" == true ]]; then
      # Current may have moved or lost its stamp: leave the installed assets
      # untouched, load those units into systemd, and keep snapshots for a
      # deliberate manual recovery. The DB-due timer remains quiesced.
      retain_backups=true
      systemctl daemon-reload || cleanup_failed=true
    fi
    if [[ "$active" != uncertain || -n "$restored$not_restored" ]]; then
      echo "deployment failed; active release: $active${restored:+; restored: $restored}\
${not_restored:+; NOT restored: $not_restored}" >&2
    fi
    if [[ "${db_due_timer_was_armed:-}" == true && -e "$db_due_rearm_pending" ]]; then
      echo "ingestion timer stays off until the next successful deployment;\
 to keep it paused after that, delete $db_due_rearm_pending" >&2
    fi
  fi
  # Keep recovery snapshots if any restore/reload failed; do not turn a failed
  # installation into success or discard its only remaining recovery evidence.
  if [[ "$cleanup_failed" == true || "$retain_backups" == true ]]; then
    if [[ "$cleanup_failed" == true ]]; then
      echo "asset cleanup failed; recovery snapshots retained: $scheduler_backup $db_due_backup" >&2
    else
      echo "active release uncertain; old assets not restored; recovery snapshots retained: $sc\
heduler_backup $db_due_backup" >&2
    fi
    [[ "$status" -ne 0 ]] || status=1
  else
    if [[ -n "$scheduler_backup" ]]; then rm -rf -- "$scheduler_backup" || status=1; fi
    if [[ -n "$db_due_backup" ]]; then rm -rf -- "$db_due_backup" || status=1; fi
  fi
  if [[ -n "$runtime_preflight" ]]; then rm -rf -- "$runtime_preflight" || status=1; fi
  if [[ "$repeated" == true ]]; then rm -rf -- "$repeat_release" "$repeat_env" || status=1; fi
  rm -f "$archive" "$env_source" || status=1
  exit "$status"
}
trap cleanup_install EXIT
app_root="${APP_ROOT:-/opt/festival-radar}"
service="${SERVICE_NAME:-festival-radar}"
domain="${APP_DOMAIN:-loudweekend.eu}"
port="${PORT:-3100}"
release="$app_root/releases/$commit"
shared="$app_root/shared"
previous="$(readlink -e "$app_root/current" 2>/dev/null || true)"
previous_commit="$(cat "$previous/DEPLOYED_COMMIT" 2>/dev/null || true)"
env_file="$shared/production.env"
protected_env_dir="$app_root/deploy-env"
staged_env="$protected_env_dir/$commit.env"
# A repeat of the active commit is built beside the active copy and replaces it
# after the migration. The active copy is kept until the new one is healthy.
repeat_release="$app_root/releases/.repeat"
repeat_env="$protected_env_dir/.repeat.env"
replaced_release="$app_root/releases/.replaced"
if prior_release_is_active && [[ "$previous" == "$release" ]]; then
  repeated=true
  active_image="$(cat "$previous/CONTAINER_IMAGE_ID" 2>/dev/null || true)"
  release="$repeat_release"
  staged_env="$repeat_env"
fi
restore_active_copy() {
  if [[ -d "$replaced_release" ]]; then
    [[ ! -e "$previous" ]] || mv -T -- "$previous" "$repeat_release" || return
    mv -T -- "$replaced_release" "$previous" || return
  fi
  if [[ -f "$scheduler_backup/web-env" ]]; then
    cp -a -- "$scheduler_backup/web-env" "$protected_env_dir/$commit.env" || return
  fi
}
restore_container_tag() {
  docker image tag "$active_image" "$container_tag" && tag_moved=false
}
web_unit="/etc/systemd/system/$service.service"
restore_web_unit() {
  [[ "$web_unit_changed" == true ]] || return 0
  return_host_file "$web_unit" || return
  return_host_file "$web_launcher" || return
  web_unit_changed=false
}
web_launcher=/usr/local/libexec/festival-radar/run-web-release
web_server_script="" # Set when the new files are complete: only then the web server may have read them.
restore_web_server() {
  local file differs=false
  [[ "$web_server_changed" == true ]] || return 0
  for file in "${web_server_files[@]}"; do
    cmp -s -- "$scheduler_backup/${file##*/}" "$file" && continue
    return_host_file "$file" || return
    differs=true
  done
  [[ "$differs" == false || -z "$web_server_script" ]] || bash "$web_server_script" "$domain"
}
# Copy a host file before the release overwrites it. A file without a copy is new and is removed.
keep_host_file() {
  [[ ! -f "$1" ]] || cp -p -- "$1" "$scheduler_backup/${1##*/}"
}
return_host_file() {
  local kept="$scheduler_backup/${1##*/}"
  if [[ -f "$kept" ]]; then cp -p -- "$kept" "$1"; else rm -f -- "$1"; fi
}
previous_env="$protected_env_dir/$commit.previous"
restore_environment() {
  if [[ "$had_previous_env" == true ]]; then
    mv -f "$previous_env" "$env_file"
  else
    rm -f "$env_file"
  fi
}

[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "invalid commit" >&2; exit 2; }
[[ "$app_root" == /opt/festival-radar ]] || { echo "unsupported APP_ROOT" >&2; exit 2; }
test -s "$archive"
test -s "$env_source"
# Test the actual archive executable before changing releases, timers or assets.
# Official Node >=25 requires libatomic.so.1 (in addition to glibc/libstdc++).
# Fail closed with the loader diagnostic; provisioning is an operator action.
runtime_preflight="$(mktemp -d)"
tar -xzf "$archive" -C "$runtime_preflight" app/.runtime/node
if ! "$runtime_preflight/app/.runtime/node" --version; then
  echo 'Bundled Node cannot run: install required host libraries (including libatomic1) before retrying deployment.' >&2
  exit 1
fi
tar -xzf "$archive" -C "$runtime_preflight" app/CONTAINER_IMAGE.tar app/CONTAINER_IMAGE_SHA256
# Image IDs are local to the daemon's image store. Check the transported bytes
# before load, then pin the destination's image ID for migration and launch.
read -r container_archive_hash < "$runtime_preflight/app/CONTAINER_IMAGE_SHA256"
[[ "$container_archive_hash" =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$container_archive_hash" "$runtime_preflight/app/CONTAINER_IMAGE.tar" | sha256sum --check --status
container_tag="loudweekend-release:$commit"
[[ -z "$active_image" ]] || tag_moved=true
docker load --input "$runtime_preflight/app/CONTAINER_IMAGE.tar"
container_image=$(docker image inspect --format '{{.Id}}' "$container_tag")
[[ "$container_image" =~ ^sha256:[0-9a-f]{64}$ ]]
[[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' \
    "$container_tag")" == "$commit" ]]
# Loading moved the tag. The web service of the active copy needs its own image.
[[ "$tag_moved" == false ]] || restore_container_tag || true
rm -rf -- "$runtime_preflight"
runtime_preflight=""
shared_owner="$(stat -c %u:%g "$shared" 2>/dev/null || true)"
install -d -o root -g root -m 0755 "$app_root" "$app_root/releases" "$shared"
install -d -o root -g root -m 0700 "$protected_env_dir"
[[ ! -L "$protected_env_dir" && "$(stat -c %u:%a "$protected_env_dir")" == 0:700 ]] || exit 4
# Root owns the shared directory, so www-data cannot replace an entry that root uses.
# Host workers write only inside these subdirectories. Work below them runs as www-data.
[[ ! -L "$env_file" ]] || { echo 'shared production.env must not be a symbolic link' >&2; exit 4; }
for directory in analytics collection-jobs ingestion public-health; do
  [[ ! -L "$shared/$directory" ]] || { echo "shared $directory must not be a symbolic link" >&2; exit 4; }
  install -d -o www-data -g www-data -m 0750 "$shared/$directory"
done
as_www_data() { setpriv --reuid=www-data --regid=www-data --init-groups --no-new-privs "$@"; }
if [[ ! -e "$shared/ingestion/source-fetch.lock" && ! -L "$shared/ingestion/source-fetch.lock" ]]; then
  as_www_data install -m 0640 /dev/null "$shared/ingestion/source-fetch.lock"
fi
[[ -f "$shared/ingestion/source-fetch.lock" && ! -L "$shared/ingestion/source-fetch.lock" &&
   "$(stat -c %U:%a -- "$shared/ingestion/source-fetch.lock")" == www-data:640 ]] || { echo\
 'ingestion lock unsafe' >&2; exit 4; }
# activate-release already holds the deployment lock. Serialize release changes
# with all supported fetch paths too; no source execution occurs here.
exec 8<"$shared/ingestion/source-fetch.lock"
flock -n 8 || { echo 'source fetch already running' >&2; exit 5; }
scheduler_state=/var/lib/festival-radar-scheduler
if [[ ! -e "$scheduler_state" && ! -L "$scheduler_state" ]]; then
  install -d -o root -g root -m 0755 "$scheduler_state"
fi
[[ -d "$scheduler_state" && ! -L "$scheduler_state" && "$(stat -c %u:%a "$scheduler_state")" == 0:755 ]] || exit 4
# Snapshot the prior opt-in under the activation and source-fetch locks. Only
# a previously armed DB-mode timer may be restored after exact-SHA health. A
# disabled timer is an operator pause, not a request to re-enable it, unless
# the marker shows that an earlier, failed deployment switched it off.
db_due_timer_was_armed=false
db_due_rearm_pending="$scheduler_state/rearm-pending"
db_due_timer=/etc/systemd/system/festival-radar-db-due.timer
if [[ -e "$db_due_timer" || -L "$db_due_timer" ]]; then
  [[ -f "$db_due_timer" && ! -L "$db_due_timer" ]] || { echo\
 "DB-due timer unit unsafe; deployment refused" >&2; exit 6; }
  due_enabled="$(systemctl is-enabled festival-radar-db-due.timer 2>/dev/null || true)"
  due_active="$(systemctl is-active festival-radar-db-due.timer 2>/dev/null || true)"
  if [[ "$due_enabled" == enabled && "$due_active" == active ]]; then
    db_due_timer_was_armed=true
    : > "$db_due_rearm_pending"
  elif [[ "$due_enabled" != disabled || "$due_active" != inactive ]]; then
    echo "DB-due timer state ambiguous; deployment refused" >&2
    exit 6
  elif [[ -e "$db_due_rearm_pending" ]]; then
    db_due_timer_was_armed=true
  fi
fi
if [[ -f "$db_due_timer" ]]; then
  systemctl disable --now festival-radar-db-due.timer
  old_db_due_services=(festival-radar-db-due-scheduler.service festival-radar-db-due@tick.service)
  systemctl stop "${old_db_due_services[@]}"
  # A stopped unit can retain its previous failure. Clear it before replacing
  # the units so the rearm guard can still refuse a failure on the new release.
  if [[ "$db_due_timer_was_armed" == true ]]; then
    for due_unit in "${old_db_due_services[@]}"; do
      if [[ "$(systemctl is-active "$due_unit" 2>/dev/null || true)" == failed ]]; then
        systemctl reset-failed "$due_unit"
      fi
    done
  fi
fi
rm -f -- "$scheduler_state/last-tick"
install -o root -g root -m 0600 "$env_source" "$staged_env"

# Root runs helpers from the release: host workers may read it but not change it.
own_release() {
  chown -R root:root "$release"
  chmod -R u=rwX,go=rX "$release"
}
rm -rf -- "$release" "$repeat_release" "$replaced_release"
install -d -m 0755 "$release"
tar -xzf "$archive" --no-same-owner --strip-components=1 -C "$release"
test "$(cat "$release/DEPLOYED_COMMIT")" = "$commit"
rm -f -- "$release/CONTAINER_IMAGE.tar" "$release/CONTAINER_IMAGE_SHA256"
printf '%s\n' "$container_image" > "$release/CONTAINER_IMAGE_ID"
source "$release/scripts/deploy/db-due-assets.sh"
source "$release/scripts/deploy/db-due-scheduler-assets.sh"
scheduler_backup="$(mktemp -d /run/festival-radar-scheduler.XXXXXXXX)"
scheduler_snapshot_assets "$scheduler_backup"
scheduler_assets_armed=true
db_due_unit="/etc/systemd/system/$service-db-due@.service"
db_due_wrapper=/usr/local/libexec/festival-radar/start-db-due
db_due_backup="$(mktemp -d /run/festival-radar-db-due.XXXXXXXX)"
db_due_snapshot_assets "$db_due_unit" "$db_due_wrapper" "$db_due_backup"
db_due_assets_armed=true

cd "$release"
test -x "$release/.runtime/node"
test -f "$release/.runtime/npm/bin/npm-cli.js"
PLAYLIST_PYTHON=/usr/bin/python3.13 bash "$release/scripts/deploy/check-python-release.sh" "$release"
"$release/.runtime/node" "$release/.runtime/npm/bin/npm-cli.js" \
  ci --omit=dev --ignore-scripts --no-audit --no-fund
set -a
# shellcheck disable=SC1090
source "$staged_env"
set +a
export DEPLOYED_COMMIT="$commit" PORT="$port" HOSTNAME=127.0.0.1
source "$release/scripts/deploy/provider-timers.sh"
pause_provider_timers
# Drain provider operations before applying database changes. Independent locks
# serialize each active worker through acknowledgement without killing a request.
provider_lock_dir="$shared/collection-jobs/playlists"
as_www_data install -d -m 0750 "$provider_lock_dir"
for provider in spotify youtube_music; do
  provider_lock="$provider_lock_dir/refresh-$provider.lock"
  if [[ ! -e "$provider_lock" && ! -L "$provider_lock" ]]; then
    as_www_data install -m 0640 /dev/null "$provider_lock"
  fi
  [[ -f "$provider_lock" && ! -L "$provider_lock" && "$(stat -c %U:%a "$provider_lock")" ==\
 www-data:640 ]] || { echo 'provider lock unsafe' >&2; exit 4; }
done
exec 7<"$provider_lock_dir/refresh-spotify.lock"
flock -w 600 7 || { echo 'Spotify operation still active' >&2; exit 5; }
exec 6<"$provider_lock_dir/refresh-youtube_music.lock"
flock -w 600 6 || { echo 'YouTube operation still active' >&2; exit 5; }
"$release/.runtime/node" node_modules/@prisma/prisma7/build/prisma7.js generate
run_in_release=(docker run --rm --pull=never --network host --user 33:33 --cap-drop=ALL
  --security-opt=no-new-privileges --env DATABASE_URL "$container_image" /app/.runtime/node)
"${run_in_release[@]}" node_modules/@prisma/prisma7/build/prisma7.js migrate deploy
# The new release must read the stored catalogue while the previous one still serves it.
"${run_in_release[@]}" scripts/deploy/check-prisma-release.mjs

if [[ "$repeated" == true ]]; then
  own_release # The new copy is in use as soon as it replaces the active one.
  release="$previous"
  staged_env="$protected_env_dir/$commit.env"
  if [[ -f "$staged_env" ]]; then cp -a -- "$staged_env" "$scheduler_backup/web-env"; fi
  copy_replaced=true
  mv -T -- "$release" "$replaced_release"
  mv -T -- "$repeat_release" "$release"
  mv -f -- "$repeat_env" "$staged_env"
  [[ -z "$active_image" ]] || tag_moved=true
  docker image tag "$container_image" "$container_tag"
fi

keep_host_file "$web_unit"
keep_host_file "$web_launcher"
web_unit_changed=true
install -o root -g root -m 0755 "$release/scripts/deploy/run-web-release" "$web_launcher"

cat > "$web_unit" <<UNIT
[Unit]
Description=Loud Weekend Next.js application
After=network-online.target postgresql.service docker.service
Wants=network-online.target docker.service

[Service]
Type=simple
EnvironmentFile=$staged_env
Environment=NODE_ENV=production
Environment=PORT=$port
Environment=HOSTNAME=127.0.0.1
ExecStart=/usr/local/libexec/festival-radar/run-web-release
ExecStop=-/usr/bin/docker stop --time 25 loudweekend-web
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
KillMode=mixed
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
UNIT

# Manual-only, operator-triggered, fixed-mode DB due operation. The application
# user still holds the database credentials: this is NOT a DB access
# security boundary. No timer or enablement.
cat > "$db_due_unit" <<UNIT
[Unit]
Description=Manual Loud Weekend DB due operation %i
After=postgresql.service

[Service]
Type=oneshot
User=www-data
Group=www-data
WorkingDirectory=$release
EnvironmentFile=$shared/production.env
Environment=NODE_ENV=production
ExecStart=$release/scripts/deploy/run-db-due-operation.sh %i $commit
StandardOutput=append:/run/festival-radar-db-due/%i.audit
StandardError=null
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$shared
TimeoutStartSec=7500
UNIT
install -o root -g root -m 0755 "$release/scripts/deploy/start-db-due" "$db_due_wrapper"

install -o root -g root -m 0755 "$release/scripts/deploy/db-due-scheduler"\
 /usr/local/libexec/festival-radar/db-due-scheduler
install -o root -g root -m 0755 "$release/scripts/deploy/check-db-due-tick-ready"\
 /usr/local/libexec/festival-radar/check-db-due-tick-ready
cat > "/etc/systemd/system/$service-db-due-scheduler.service" <<UNIT
[Unit]
Description=Serialized bounded Loud Weekend DB due tick
After=postgresql.service
[Service]
Type=oneshot
User=root
# OnBootSec may already have elapsed when the timer is re-enabled under the
# activation lock. A classified lock deferral skips just this tick without
# marking the unit failed; the next OnUnitInactiveSec tick still runs normally.
ExecCondition=/usr/local/libexec/festival-radar/check-db-due-tick-ready
ExecStart=/usr/local/libexec/festival-radar/db-due-scheduler $commit tick
TimeoutStartSec=1300
StandardError=null
UNIT
cat > "/etc/systemd/system/$service-db-due.timer" <<UNIT
[Unit]
Description=Opt-in Loud Weekend DB due schedule
[Timer]
OnBootSec=10min
OnUnitInactiveSec=10min
AccuracySec=15s
Unit=$service-db-due-scheduler.service
[Install]
WantedBy=timers.target
UNIT
# Intentionally no enable/start for the new timer or service.

cat > "/etc/systemd/system/$service-collection@.service" <<UNIT
[Unit]
Description=Loud Weekend production collection job %i
After=network-online.target $service.service
Requires=$service.service
[Service]
Type=oneshot
User=www-data
Group=www-data
WorkingDirectory=$app_root/current
EnvironmentFile=$shared/production.env
Environment=NODE_ENV=production
Environment=APP_ROOT=$app_root
Environment=PLAYLIST_PYTHON=/usr/bin/python3.13
Environment=PYTHONPATH=$app_root/current/.python
ExecStart=$app_root/current/scripts/deploy/run-collection-job.sh %i
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$shared
TimeoutStartSec=2700
UNIT

install_collection_timer() {
  local job="$1" calendar="$2"
  cat > "/etc/systemd/system/$service-collection-$job.timer" <<UNIT
[Unit]
Description=Schedule Loud Weekend collection job $job
[Timer]
OnCalendar=$calendar
Persistent=true
RandomizedDelaySec=300
Unit=$service-collection@$job.service
[Install]
WantedBy=timers.target
UNIT
}
install_collection_timer artist-identities '*-*-* *:17:00 UTC'
install_collection_timer spotify-stats '*-*-* *:37:00 UTC'
install_collection_timer artist-enrichment '*-*-* *:47:00 UTC'
# Stays off until an operator enables it: docs/artist-setlists.md
install_collection_timer artist-setlists '*-*-* *:27:00 UTC'
# Independent provider workers use only the durable database queue.
install_collection_timer playlists-db '*-*-* *:00/10:00 UTC'
install_collection_timer playlists-youtube '*-*-* *:03/10:00 UTC'
install_collection_timer source-monitor '*-*-01,04,07,10,13,16,19,22,25,28 04:17:00 UTC'

cat > "/etc/systemd/system/$service-notifications.service" <<UNIT
[Unit]
Description=Loud Weekend notification dispatcher
After=$service.service
Requires=$service.service

[Service]
Type=oneshot
User=www-data
Group=www-data
EnvironmentFile=$shared/production.env
Environment=NODE_BINARY=$app_root/current/.runtime/node
Environment=NOTIFICATION_SCHEDULER_APP_URL=http://127.0.0.1:$port
ExecStart=$app_root/current/scripts/notifications/dispatch-production.sh
RuntimeDirectory=festival-radar-notifications
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$shared /run/festival-radar-notifications
UNIT

cat > "/etc/systemd/system/$service-notifications.timer" <<UNIT
[Unit]
Description=Dispatch Loud Weekend notifications every ten minutes

[Timer]
OnBootSec=2min
OnUnitInactiveSec=10min
AccuracySec=15s
Persistent=true
Unit=$service-notifications.service

[Install]
WantedBy=timers.target
UNIT

cat > "/etc/systemd/system/$service-analytics-retention.service" <<UNIT
[Unit]
Description=Loud Weekend privacy analytics retention
After=$service.service
Requires=$service.service

[Service]
Type=oneshot
User=www-data
Group=www-data
EnvironmentFile=$shared/production.env
Environment=NODE_BINARY=$app_root/current/.runtime/node
Environment=ANALYTICS_RETENTION_APP_URL=http://127.0.0.1:$port
ExecStart=$app_root/current/scripts/analytics/prune-production.sh
RuntimeDirectory=festival-radar-analytics
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$shared /run/festival-radar-analytics
UNIT

cat > "/etc/systemd/system/$service-analytics-retention.timer" <<UNIT
[Unit]
Description=Prune Loud Weekend privacy analytics daily

[Timer]
OnCalendar=*-*-* 03:17:00 UTC
RandomizedDelaySec=2min
Persistent=true
Unit=$service-analytics-retention.service

[Install]
WantedBy=timers.target
UNIT
install -o root -g root -m 0644 "$release"/scripts/backup/festival-radar-database-backup.{service,timer} \
  /etc/systemd/system/

vhost_directory="/var/www/vhosts/system/$domain/conf"
install -d -m 0755 "$vhost_directory"
web_server_files=("$vhost_directory"/{vhost,vhost_ssl,vhost_nginx}.conf)
for file in "${web_server_files[@]}"; do keep_host_file "$file"; done
web_server_changed=true
for vhost in "$vhost_directory/vhost.conf" "$vhost_directory/vhost_ssl.conf"; do
cat > "$vhost" <<APACHE
ProxyPreserveHost On
ProxyPass / http://127.0.0.1:$port/
ProxyPassReverse / http://127.0.0.1:$port/
RequestHeader set X-Forwarded-Proto "https" env=HTTPS
<IfModule mod_security2.c>
  # The OWASP CRS treats the word "logout" in this POST target as an attack
  # before the request reaches Next.js. Keep the exception scoped to the one
  # session-destruction endpoint; the application still enforces same-origin.
  <LocationMatch "^/api/auth/logout/?$">
    SecRuleEngine Off
  </LocationMatch>
</IfModule>
APACHE
done

# Privacy analytics bypasses both nginx and Apache access logs. The exact
# locations proxy directly to the loopback application and deliberately omit
# client-address forwarding; query strings do not participate in nginx
# location matching, so both endpoint spellings remain covered.
nginx_vhost="/var/www/vhosts/system/$domain/conf/vhost_nginx.conf"
cat > "$nginx_vhost" <<NGINX
location = /api/analytics/page-view {
    access_log off;
    proxy_pass http://127.0.0.1:$port;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header X-Real-IP "";
    proxy_set_header X-Forwarded-For "";
}

location = /api/analytics/page-view/ {
    access_log off;
    proxy_pass http://127.0.0.1:$port;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header X-Real-IP "";
    proxy_set_header X-Forwarded-For "";
}

# A subscription key is a bearer secret. Keep both spellings out of request logs.
location = /api/calendar/feed {
    access_log off;
    error_log /dev/null;
    proxy_cache off;
    proxy_pass http://127.0.0.1:$port;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header X-Real-IP "";
    proxy_set_header X-Forwarded-For "";
    proxy_hide_header Cache-Control;
    add_header Cache-Control "private, no-store" always;
    proxy_hide_header Referrer-Policy;
    add_header Referrer-Policy "no-referrer" always;
}


# A subscription key is a bearer secret. Keep both spellings out of request logs.
location = /api/calendar/feed/ {
    access_log off;
    error_log /dev/null;
    proxy_cache off;
    proxy_pass http://127.0.0.1:$port;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header X-Real-IP "";
    proxy_set_header X-Forwarded-For "";
    proxy_hide_header Cache-Control;
    add_header Cache-Control "private, no-store" always;
    proxy_hide_header Referrer-Policy;
    add_header Referrer-Policy "no-referrer" always;
}
NGINX
chmod 0644 "$nginx_vhost"
web_server_script="$release/scripts/deploy/reconfigure-webserver.sh"

if [[ -f "$env_file" ]]; then
  cp -p "$env_file" "$previous_env"
  had_previous_env=true
fi
env_changed=true
install -m 0600 "$staged_env" "$env_file"
ln -sfn "$release" "$app_root/current"
own_release
systemctl daemon-reload
systemctl enable "$service"
for collection_job in artist-identities source-monitor spotify-stats; do
  systemctl enable --now "$service-collection-$collection_job.timer"
done
systemctl enable --now festival-radar-database-backup.timer

healthy=false
if systemctl restart "$service" &&
   systemctl enable --now "$service-notifications.timer" &&
   systemctl enable --now "$service-analytics-retention.timer" &&
   bash "$web_server_script" "$domain"; then
for _ in $(seq 1 20); do
  if response="$(curl --fail --silent --show-error --max-time 5 "http://127.0.0.1:$port/api/health/deployment/")" \
    && grep -Fq "\"commit\":\"$commit\"" <<<"$response" \
    && grep -Fq '"database":"ok"' <<<"$response" \
    && grep -Fq '"catalog":"database"' <<<"$response"; then
    healthy=true
    break
  fi
  sleep 2
done
fi

if [[ "$healthy" != true ]]; then
  if [[ -n "$previous" && -d "$previous" && "$previous_commit" =~ ^[0-9a-f]{40}$ &&
        "$previous" == "$app_root/releases/$previous_commit" &&
        "$(cat "$previous/DEPLOYED_COMMIT" 2>/dev/null)" == "$previous_commit" ]]; then
    ln -sfn "$previous" "$app_root/current"
    [[ "$repeated" == true ]] || restored="previous release"
  fi
  prior_release_is_active || { echo\
 "release health check failed; prior stamped release not restored; active assets retained" >&2; exit 1; }
  # The exit handler restores everything else and reports it.
  echo "release health check failed" >&2
  exit 1
fi
rm -rf -- "$replaced_release" || echo "Could not remove the replaced copy of the release" >&2

# Rearm only after successful release health; a rollback or a paused DB-due
# timer never gets here with an armed snapshot. Keep both shared locks held.
flock -u 7
flock -u 6
install_provider_timers
if [[ "$db_due_timer_was_armed" == true ]]; then
  # Recheck the active release and current scheduler state before rearming.
  [[ "$(readlink -f "$app_root/current")" == "$release" &&
     "$(cat "$release/DEPLOYED_COMMIT")" == "$commit" &&
     "$(systemctl is-enabled "$service-db-due.timer" 2>/dev/null || true)" == disabled &&
     "$(systemctl is-active "$service-db-due.timer" 2>/dev/null || true)" == inactive &&
     "$(systemctl is-active "$service-db-due-scheduler.service" 2>/dev/null || true)" == inactive &&
     "$(systemctl is-active "$service-db-due@tick.service" 2>/dev/null || true)" == inactive ]] || {\
 echo "DB-due rearm state ambiguous; deployment refused" >&2; exit 6; }
  due_health="$(curl --fail --silent --show-error --max-time 10 "http://127.0.0.1:$port/api/hea\
lth/deployment/")" || { echo "DB-due deployment health unavailable; deployment refused" >&2; exit 6; }
  if [[ ${#due_health} -gt 2048 ]] || ! "$release/.runtime/node" -e\
 'const h=JSON.parse(process.argv[1]); if (h.status!=="ok" || h.database!=="ok" || h.catalog!=='\
'"database" || h.commit!==process.argv[2]) process.exit(1)' "$due_health" "$commit" >/dev/null 2>&1; then
    echo "DB-due exact-SHA health failed; deployment refused" >&2
    exit 6
  fi
  # If systemctl partially arms the timer, inhibit it before returning failure.
  if ! systemctl enable --now "$service-db-due.timer" ||
     [[ "$(systemctl is-enabled "$service-db-due.timer" 2>/dev/null || true)" != enabled ]] ||
     [[ "$(systemctl is-active "$service-db-due.timer" 2>/dev/null || true)" != active ]]; then
    systemctl disable --now "$service-db-due.timer" || true
    echo "DB-due timer rearm failed; deployment refused" >&2
    exit 6
  fi
  rm -f -- "$db_due_rearm_pending"
else
  echo "ingestion timer was already off and stays off" >&2
fi

db_due_assets_armed=false
scheduler_assets_armed=false
rm -f "$previous_env"

# Retire only tags for the release directories actually removed.
while IFS= read -r old_release; do
  old_commit=${old_release##*/}
  [[ "$old_commit" =~ ^[0-9a-f]{40}$ && "$old_commit" != "$commit" && "$old_release" != "$previous" ]] || continue
  rm -rf -- "$old_release"
  rm -f -- "$protected_env_dir/$old_commit.env"
  old_image="loudweekend-release:$old_commit"
  if docker image inspect "$old_image" >/dev/null 2>&1; then
    docker image rm "$old_image" || echo "Could not retire inactive release image $old_commit" >&2
  fi
done < <(find "$app_root/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' \
  | sort -nr | awk 'NR > 5 { sub(/^[^ ]+ /, ""); print }')
finished=true
