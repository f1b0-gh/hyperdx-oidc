#!/usr/bin/env bash
set -euo pipefail

image="ghcr.io/$GITHUB_REPOSITORY"
digest_of() {
  docker buildx imagetools inspect "$1" | awk '/^Digest:/ {print $2}'
}

# A release can promote an earlier build. Only accept the reviewed digest
# from a successful publication of this repository's main branch.
if [[ "$RELEASE" == true ]]; then
  version=$(jq -er .version release.json)
  digest=$(jq -er .digest release.json)
  run=$(jq -er .run release.json)
  [[ "$version" =~ ^2\.47\.0-oidc\.[1-9][0-9]*$ && "$run" =~ ^[0-9]+$ ]]
  revision=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run" | jq -er '
    select(.path == ".github/workflows/publish.yml" and .head_branch == "main" and
      .event == "push" and .conclusion == "success") | .head_sha')
else
  revision=$GITHUB_SHA
  digest=$BUILD_DIGEST
fi
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
test "$(digest_of "$image:sha-$revision")" = "$digest"

if [[ "$RELEASE" == true ]]; then
  # Only an explicit 404 permits creating a tag. Auth and network errors
  # must never be treated as permission to replace a published version.
  token=$(curl -fsS --retry 3 "https://ghcr.io/token?service=ghcr.io&scope=repository:$GITHUB_REPOSITORY:pull" | jq -er .token)
  status=$(curl -sS --retry 3 -I -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $token" -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
    "https://ghcr.io/v2/$GITHUB_REPOSITORY/manifests/$version")
  case "$status" in
    404) ;;
    200) test "$(digest_of "$image:$version")" = "$digest" || { echo "Refusing to move $version" >&2; exit 1; } ;;
    *) echo "Unable to check $version (HTTP $status)" >&2; exit 1 ;;
  esac
fi

cosign sign --yes "$image@$digest"
cosign verify "$image@$digest" \
  --certificate-identity "https://github.com/$GITHUB_REPOSITORY/.github/workflows/publish.yml@refs/heads/main" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

if [[ "$RELEASE" == true && "$status" == 404 ]]; then
  docker buildx imagetools create --prefer-index=false --tag "$image:$version" "$image@$digest"
  test "$(digest_of "$image:$version")" = "$digest"
fi
