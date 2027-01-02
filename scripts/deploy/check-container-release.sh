#!/usr/bin/env bash
set -euo pipefail

commit="${1:?expected image commit}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
image="loudweekend-release:$commit"
revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
test "$revision" = "$commit"
# The caller supplies only the disposable local CI database.
node --input-type=module -e '
  import { requireLocalDisposableDatabase } from "./tests/support/disposable-db.ts";
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
'
args=(--rm --pull=never --network host --user 33:33 --cap-drop=ALL --security-opt=no-new-privileges)
migrate=(/app/.runtime/node node_modules/@prisma/prisma7/build/prisma7.js migrate deploy)
docker run "${args[@]}" --env DATABASE_URL "$image" "${migrate[@]}"
docker run "${args[@]}" --env DATABASE_URL "$image" "${migrate[@]}"
docker run "${args[@]}" --env DATABASE_URL "$image" /app/.runtime/node scripts/deploy/check-prisma-release.mjs
docker run "${args[@]}" "$image" /usr/bin/python3 -c 'import requests, ytmusicapi'
docker run "${args[@]}" "$image" /usr/bin/ssh -V
name="loudweekend-image-check-$commit"
trap 'docker stop --time 5 "$name" >/dev/null 2>&1 || true' EXIT
docker run "${args[@]}" --init --detach --name "$name" --env DATABASE_URL \
  --env AUTH_SECRET=container-ci-test-secret-not-for-production \
  --env APP_URL=http://127.0.0.1:39181 --env PORT=39181 --env HOSTNAME=127.0.0.1 \
  --env NODE_ENV=production --env "DEPLOYED_COMMIT=$commit" "$image" >/dev/null
for _ in {1..20}; do
  if curl -fsS --max-time 3 http://127.0.0.1:39181/api/health/deployment/ 2>/dev/null |
    jq -e --arg sha "$commit" '.commit==$sha and .database=="ok" and .catalog=="database"' >/dev/null; then
    docker run "${args[@]}" "$image" /app/.runtime/node scripts/deploy/check-importer-release.mjs \
      http://127.0.0.1:39181
    echo 'Container release health, importer and repeat-safe Prisma migrations verified.'
    exit 0
  fi
  sleep 1
done
docker logs --tail 20 "$name" >&2
exit 1
