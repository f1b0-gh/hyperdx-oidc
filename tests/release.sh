#!/usr/bin/env bash
# Exercise the release policy without credentials, network or registry writes.
set -euo pipefail
cd "$(dirname "$0")/.."
export GITHUB_REPOSITORY=example/hyperdx-oidc
export GITHUB_SHA=1111111111111111111111111111111111111111
BUILD_DIGEST=$(jq -er .digest release.json)
export BUILD_DIGEST
export RELEASE=true
version=$(jq -er .version release.json)
run=$(jq -er .run release.json)
for doc in README.md CHANGELOG.md; do
  grep -Fq "ghcr.io/f1b0-gh/hyperdx-oidc@$BUILD_DIGEST" "$doc"
  grep -Fq "$version" "$doc"
  grep -Fq "actions/runs/$run" "$doc"
done

gh() {
  jq -n --arg sha "$GITHUB_SHA" --arg result "${RESULT:-success}" '{
    path: ".github/workflows/publish.yml", head_branch: "main", event: "push",
    conclusion: $result, head_sha: $sha
  }'
}
curl() {
  if [[ "$*" == *ghcr.io/token* ]]; then echo '{"token":"fixture"}'; else echo "${STATUS:-404}"; fi
}
docker() {
  case "$*" in
    "buildx imagetools inspect "*":sha-$GITHUB_SHA") echo "Digest: ${SOURCE:-$BUILD_DIGEST}" ;;
    "buildx imagetools inspect "*":2.47.0-oidc."*) echo "Digest: ${EXISTING:-$BUILD_DIGEST}" ;;
    "buildx imagetools create --prefer-index=false --tag "*":2.47.0-oidc."*"@$BUILD_DIGEST") echo tag ;;
    *) exit 1 ;;
  esac
}
cosign() {
  [[ "$*" == *"@$BUILD_DIGEST"* ]] || exit 1
  echo "$1"
  [[ "$1" != "${FAIL:-}" ]]
}
export -f gh curl docker cosign

# Use a fresh shell per case so the script's errexit policy is exercised.
run_case() {
  env "$@" bash .github/sign-image.sh
}
test "$(run_case RELEASE=false)" = $'sign\nverify'
test "$(run_case)" = $'sign\nverify\ntag'
test "$(run_case STATUS=200)" = $'sign\nverify'
for failure in 'RESULT=failure' 'SOURCE=wrong' 'STATUS=401' 'STATUS=500' 'FAIL=sign' 'FAIL=verify'; do
  if output=$(run_case "$failure"); then echo "Unexpected success for $failure" >&2; exit 1; fi
  [[ "$output" != *tag* ]]
done
if output=$(run_case STATUS=200 EXISTING=other); then echo "Reused an existing release" >&2; exit 1; fi
test -z "$output"
echo 'Release checks passed.'
