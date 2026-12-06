#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
project="hyperdx-oidc-$(date +%s)-$$"
compose=(docker compose --project-name "$project" -f compose.yaml)
reader_dir=
cleanup() {
  result=$?
  if ((result != 0)); then
    "${compose[@]}" ps -a
    "${compose[@]}" logs --tail 50 app bootstrap keycloak clickhouse
  fi
  "${compose[@]}" down -v --remove-orphans --rmi local || result=1
  if [[ -n "$reader_dir" ]]; then rm -rf -- "$reader_dir"; fi
  exit "$result"
}
trap cleanup EXIT
if [[ ${1:-} == --reader-tls ]]; then
  reader_dir=$(mktemp -d)
  printf 'Disposable reader credentials: %s\n' "$reader_dir" >&2
  node ../reader-credentials.cjs "$reader_dir"
  export READER_FIXTURE_DIR="$reader_dir"
  compose+=(-f reader-tls.yaml)
fi
"${compose[@]}" build browser
"${compose[@]}" up -d app
"${compose[@]}" run --rm --no-deps browser
if [[ -n "$reader_dir" ]]; then
  docker run --rm --network none \
    -v "$reader_dir/server:/run/server-tls:ro" -v "$reader_dir/first:/run/reader-tls:ro" \
    -v "$PWD/reader-proxy.cjs:/run/reader-proxy.cjs:ro" --entrypoint node \
    "${HYPERDX_OIDC_IMAGE:-hyperdx-oidc:2.47.0}" /run/reader-proxy.cjs
fi
