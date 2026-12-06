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
"${compose[@]}" up -d app
"${compose[@]}" run --rm --no-deps browser
