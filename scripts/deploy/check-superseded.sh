#!/usr/bin/env bash
# Reports whether main has moved past the commit of this workflow run: exit code 0 only then.
set -euo pipefail

if ! git fetch --quiet --no-tags origin refs/heads/main; then
  echo "::warning::Could not read the head of main to check whether $GITHUB_SHA is outdated."
  exit 1
fi
head="$(git rev-parse FETCH_HEAD)"
test "$head" != "$GITHUB_SHA"
git merge-base --is-ancestor "$GITHUB_SHA" "$head"
echo "superseded=true" >> "$GITHUB_OUTPUT"
echo "::notice title=Not deployed::This run did not deploy $GITHUB_SHA. Newer main commit: $head"
