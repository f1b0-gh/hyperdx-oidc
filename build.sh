#!/usr/bin/env bash
set -euo pipefail
project=$(cd "$(dirname "$0")" && pwd)
upstream=041c19bc547bca37308aecc17da141c8340e1d35
scratch=$(mktemp -d "${TMPDIR:-/tmp}/hyperdx-oidc-build.XXXXXXXX")
echo "Build scratch: $scratch" >&2
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
curl --fail --location --silent --show-error --retry 3 \
  "https://codeload.github.com/ClickHouse/ClickStack/tar.gz/$upstream" |
  tar -xz --strip-components=1
python3 "$project/prepare.py" .
docker buildx build --load --target hyperdx-oidc --tag "${1:-hyperdx-oidc:2.47.0}" \
  --build-context oidc="$project" --build-context hyperdx=./docker/hyperdx \
  --build-context clickhouse=./docker/clickhouse --build-context otel-collector=./docker/otel-collector \
  --build-context api=./packages/api --build-context app=./packages/app \
  --build-arg CODE_VERSION="$upstream" -f docker/hyperdx/Dockerfile .
