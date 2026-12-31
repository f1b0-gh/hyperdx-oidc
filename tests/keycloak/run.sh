#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
project="hyperdx-oidc-$(date +%s)-$$"
compose=(docker compose --project-name "$project" -f compose.yaml)
cleanup() {
  result=$?
  if ((result != 0)); then
    "${compose[@]}" ps -a
    "${compose[@]}" logs --tail 50 app bootstrap keycloak clickhouse
  fi
  "${compose[@]}" down -v --remove-orphans --rmi local
}
trap cleanup EXIT
"${compose[@]}" build browser
for enabled in 1 0; do
  export OIDC_REVALIDATE_SESSION="$enabled" OIDC_LOGOUT_PROVIDER="$enabled"
  echo "Testing with session renewal and provider logout set to $enabled"
  "${compose[@]}" up -d app
  "${compose[@]}" run --rm --no-deps browser
  # Every successful login has now been replaced, signed out or denied on
  # renewal. A previous Passport session must not leave a credential behind.
  "${compose[@]}" exec -T mongo sh -c 'exec "$(command -v mongosh || command -v mongo)" hyperdx --quiet --eval "$1"' check \
    'if (db.oidc_session_renewals.countDocuments({}) !== 0) throw new Error("orphaned renewal records")'
  # Each pass removes group membership. Start the next one with a fresh realm.
  if ((enabled)); then "${compose[@]}" down -v --remove-orphans; fi
done
