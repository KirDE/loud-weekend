#!/usr/bin/env bash
set -euo pipefail

commit="${1:?usage: package-release.sh COMMIT [OUTPUT]}"
output="${2:-festival-radar-${commit}.tar.gz}"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

test -f .next/standalone/server.js
mkdir -p "$stage/app/.next" "$stage/app/.runtime" "$stage/app/scripts/analytics"\
 "$stage/app/scripts/deploy" "$stage/app/scripts/notifications" "$stage/app/scripts/spotify_gmm_2026"
"$(dirname "$0")/bundle-node-runtime.sh" "$stage/app/.runtime"
cp -a .next/standalone/. "$stage/app/"
cp -a .next/static "$stage/app/.next/static"
cp -a public "$stage/app/public"
cp prisma.config.ts package.json package-lock.json "$stage/app/"
cp -a prisma "$stage/app/prisma"
cp -a lib "$stage/app/"
cp scripts/add-artist-aliases.mjs scripts/near-artist-names.mjs scripts/join-artists.mjs\
 scripts/ingest-festivals.mjs\
 scripts/drain-ingestion-notifications.mjs scripts/export-ingestion-review-queue.mjs "$stage/app/scripts/"
cp scripts/configure-spotify-repertoire.ts scripts/configure-artist-track-policy.ts "$stage/app/scripts/"
cp scripts/artist-repertoires.ts scripts/refresh-artist-setlists.ts "$stage/app/scripts/"
cp scripts/import-event-receiver.mjs "$stage/app/scripts/"
cp scripts/admin-operator.mjs "$stage/app/scripts/"
cp scripts/organizer-review-command.mjs scripts/organizer-review-relay.mjs "$stage/app/scripts/"
cp scripts/recipe-review-io.mjs scripts/lineup-review-command.mjs scripts/lineup-review-relay.mjs "$stage/app/scripts/"
cp scripts/program-repair-command.mjs "$stage/app/scripts/"
cp scripts/program-revision-command.mjs "$stage/app/scripts/"
cp scripts/date-review-command.mjs "$stage/app/scripts/"
cp scripts/admission-review-command.mjs scripts/admission-review-relay.mjs "$stage/app/scripts/"
cp scripts/archive-review-command.mjs scripts/archive-review-relay.mjs "$stage/app/scripts/"
cp scripts/festival-onboarding-relay.ts "$stage/app/scripts/"
cp scripts/db-due-tick.mjs scripts/report-db-due-health.mjs scripts/report-db-due-run.mjs "$stage/app/scripts/"
cp scripts/refresh-spotify-stats.mjs scripts/audit-catalog.ts scripts/import-timetable.mjs\
 scripts/enrich-artists.mjs scripts/playlist-provider-worker.ts scripts/playlist-lease-guard.ts\
 scripts/resolve-artist-identities.mjs scripts/check-festival-sources.mjs "$stage/app/scripts/"
cp -a scripts/spotify_gmm_2026/. "$stage/app/scripts/spotify_gmm_2026/"
cp requirements.txt "$stage/app/"
# Resolve wheels for the production minor, not the builder; fail closed on sdists.
python3 -m pip install --disable-pip-version-check --no-input --only-binary=:all: --python-version\
 3.13 --target "$stage/app/.python" -r requirements.txt
cp scripts/deploy/check-prisma-release.mjs scripts/deploy/check-importer-release.mjs "$stage/app/scripts/deploy/"
cp scripts/deploy/check-python-release.sh "$stage/app/scripts/deploy/"
cp scripts/deploy/reconfigure-webserver.sh "$stage/app/scripts/deploy/"
cp scripts/deploy/run-web-release "$stage/app/scripts/deploy/"
cp scripts/deploy/organizer-review-ssh scripts/deploy/lineup-review-ssh "$stage/app/scripts/deploy/"
cp scripts/deploy/admission-review-ssh "$stage/app/scripts/deploy/"
cp scripts/deploy/archive-review-ssh scripts/deploy/festival-onboarding-ssh "$stage/app/scripts/deploy/"
cp scripts/deploy/provider-timers.sh "$stage/app/scripts/deploy/"
cp scripts/analytics/prune-production.sh "$stage/app/scripts/analytics/"
cp scripts/deploy/run-collection-job.sh "$stage/app/scripts/deploy/"
cp scripts/deploy/db-due-scheduler-assets.sh scripts/deploy/db-due-scheduler\
 scripts/deploy/check-db-due-tick-ready scripts/deploy/run-db-due-operation.sh\
 scripts/deploy/start-db-due scripts/deploy/db-due-assets.sh "$stage/app/scripts/deploy/"
cp scripts/notifications/dispatch-production.sh "$stage/app/scripts/notifications/"
cp -a scripts/backup "$stage/app/scripts/"
chmod 0755 "$stage/app/scripts/deploy/reconfigure-webserver.sh"
chmod 0755 "$stage/app/scripts/analytics/prune-production.sh"
chmod 0755 "$stage/app/scripts/deploy/run-collection-job.sh"
chmod 0755 "$stage/app/scripts/deploy/run-db-due-operation.sh" "$stage/app/scripts/deploy/start-db-due"
chmod 0755 "$stage/app/scripts/notifications/dispatch-production.sh"
node scripts/deploy/prepare-release.mjs "$stage/app"
printf '%s\n' "$commit" > "$stage/app/DEPLOYED_COMMIT"
if [[ "${RELEASE_CONTAINER:-0}" == 1 ]]; then
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid container release commit" >&2; exit 2; }
  image="loudweekend-release:$commit"
  docker build --file "$(dirname "$0")/release.Dockerfile" \
    --label "org.opencontainers.image.revision=$commit" --tag "$image" "$stage"
  docker save "$image" > "$stage/app/CONTAINER_IMAGE.tar"
  sha256sum < "$stage/app/CONTAINER_IMAGE.tar" | cut -d " " -f 1 > "$stage/app/CONTAINER_IMAGE_SHA256"
fi
tar -C "$stage" -czf "$output" app
archive_contents="$stage/archive-contents.txt"
tar -tzf "$output" > "$archive_contents"
grep -Fxq 'app/scripts/deploy/reconfigure-webserver.sh' "$archive_contents"
grep -Fxq 'app/.runtime/npm/bin/npm-cli.js' "$archive_contents"
grep -Fxq 'app/.runtime/NPM_VERSION' "$archive_contents"
grep -Fxq 'app/scripts/analytics/prune-production.sh' "$archive_contents"
grep -Fxq 'app/scripts/deploy/run-collection-job.sh' "$archive_contents"
grep -Fxq 'app/scripts/deploy/check-db-due-tick-ready' "$archive_contents"
if grep -Eq '^app/(data/|public/(logos|offline)/|lib/catalog/(seed|backfill|logo-import)\.ts)' "$archive_contents"; then
  echo 'dynamic catalogue leaked into archive' >&2; exit 1
fi
if grep -Eq '^app/(lib/ingestion/adapters/|scripts/collect-)' "$archive_contents"; then
  echo 'retired source importer leaked into archive' >&2; exit 1
fi
grep -Fxq 'app/scripts/drain-ingestion-notifications.mjs' "$archive_contents"
grep -Fxq 'app/scripts/export-ingestion-review-queue.mjs' "$archive_contents"
grep -Fxq 'app/lib/ingestion/review-queue.mjs' "$archive_contents"
grep -Fxq 'app/lib/ingestion/recipe-program/worker.ts' "$archive_contents"
grep -Fxq 'app/scripts/spotify_gmm_2026/spotify_auth.py' "$archive_contents"
grep -Fxq 'app/scripts/spotify_gmm_2026/playlist_worker_rpc.py' "$archive_contents"
grep -Fxq 'app/scripts/spotify_gmm_2026/spotify_repertoire.py' "$archive_contents"
grep -Fxq 'app/lib/catalog/spotify-repertoire.ts' "$archive_contents"
grep -Fxq 'app/scripts/configure-spotify-repertoire.ts' "$archive_contents"
grep -Fxq 'app/scripts/configure-artist-track-policy.ts' "$archive_contents"
grep -Fxq 'app/lib/catalog/artist-track-policy-repository.ts' "$archive_contents"
grep -Fxq 'app/lib/catalog/python-playlist-rpc.ts' "$archive_contents"
grep -Eq '^app/\.python/(requests|ytmusicapi)/' "$archive_contents"
grep -Fxq 'app/scripts/notifications/dispatch-production.sh' "$archive_contents"
grep -Fxq 'app/scripts/backup/store-daily-backup.sh' "$archive_contents"

grep -Fxq 'app/scripts/audit-catalog.ts' "$archive_contents"

grep -Fxq 'app/scripts/playlist-provider-worker.ts' "$archive_contents"
grep -Fxq 'app/lib/catalog/playlist-provider-worker.ts' "$archive_contents"
grep -Fxq 'app/scripts/deploy/provider-timers.sh' "$archive_contents"

grep -Fxq 'app/scripts/deploy/check-python-release.sh' "$archive_contents"

grep -Fxq 'app/scripts/add-artist-aliases.mjs' "$archive_contents"
grep -Fxq 'app/scripts/admin-operator.mjs' "$archive_contents"
grep -Fxq 'app/scripts/organizer-review-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/organizer-review-relay.mjs' "$archive_contents"
grep -Fxq 'app/scripts/deploy/organizer-review-ssh' "$archive_contents"
grep -Fxq 'app/scripts/recipe-review-io.mjs' "$archive_contents"
grep -Fxq 'app/scripts/lineup-review-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/lineup-review-relay.mjs' "$archive_contents"
grep -Fxq 'app/scripts/program-repair-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/program-revision-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/date-review-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/deploy/lineup-review-ssh' "$archive_contents"
grep -Fxq 'app/scripts/admission-review-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/admission-review-relay.mjs' "$archive_contents"
grep -Fxq 'app/scripts/deploy/admission-review-ssh' "$archive_contents"
grep -Fxq 'app/scripts/archive-review-command.mjs' "$archive_contents"
grep -Fxq 'app/scripts/archive-review-relay.mjs' "$archive_contents"
grep -Fxq 'app/scripts/deploy/archive-review-ssh' "$archive_contents"
grep -Fxq 'app/scripts/festival-onboarding-relay.ts' "$archive_contents"
grep -Fxq 'app/scripts/deploy/festival-onboarding-ssh' "$archive_contents"
grep -Fxq 'app/lib/catalog/camping-import.ts' "$archive_contents"
