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
for mode in defaults opt-out; do
  if [[ "$mode" == defaults ]]; then
    unset OIDC_REVALIDATE_SESSION OIDC_LOGOUT_PROVIDER OIDC_LOGIN_MAX_PER_MINUTE
  else
    export OIDC_REVALIDATE_SESSION=0 OIDC_LOGOUT_PROVIDER=0 OIDC_LOGIN_MAX_PER_MINUTE=90
  fi
  echo "Testing session $mode"
  "${compose[@]}" up -d app
  "${compose[@]}" exec -T mongo sh -c 'exec "$(command -v mongosh || command -v mongo)" hyperdx --quiet --eval "$1"' check \
    'db.dashboards.insertOne({ _id: ObjectId("67527aff0000000000000002"), team: ObjectId("67527aff0000000000000001"),
      name: "Reader dashboard", tags: [], filters: [], createdAt: new Date(), updatedAt: new Date(),
      tiles: [{ id: "events", x: 0, y: 0, w: 12, h: 6, config: {
        name: "Observation count", displayType: "number", granularity: "auto",
        source: db.sources.findOne({ name: "LO observations" })._id.toString().match(/[0-9a-f]{24}/)[0],
        select: [{ aggFn: "count", valueExpression: "" }], where: "", whereLanguage: "sql",
        numberFormat: { output: "number", mantissa: 0 }
      } }] })'
  "${compose[@]}" run --rm --no-deps browser
  "${compose[@]}" logs --no-color app | grep -F 'HyperDX OIDC code exchange Nonce mismatch' >/dev/null
  # Every successful login has now been replaced, signed out or denied on
  # renewal. A previous Passport session must not leave a credential behind.
  "${compose[@]}" exec -T mongo sh -c 'exec "$(command -v mongosh || command -v mongo)" hyperdx --quiet --eval "$1"' check \
    'if (db.oidc_session_renewals.countDocuments({}) !== 0) throw new Error("orphaned renewal records")'
  # Each pass removes group membership. Start the next one with a fresh realm.
  if [[ "$mode" == defaults ]]; then "${compose[@]}" down -v --remove-orphans; fi
done
