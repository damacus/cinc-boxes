#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
compose=(docker compose --file compose.yaml --project-name "cinc-boxes-test-$$-$RANDOM")
# The checks reach the registry over the project network.
export CINC_BOXES_PORT=0

cleanup() {
  local status=$?
  if (( status != 0 )); then
    "${compose[@]}" logs --no-color || true
  fi
  if ! "${compose[@]}" down --volumes --rmi local && (( status == 0 )); then
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${compose[@]}" config --quiet
"${compose[@]}" up --build --wait --wait-timeout 180
"${compose[@]}" run --rm --no-deps -v "$PWD/tests:/app/tests:ro" \
  -e BOX_TEST_ORIGIN=http://registry:4174 registry node --test tests/container/registry.test.mjs

# The in-process test registries use their own object prefixes. Stop the
# assembled registry so its maintenance loop cannot touch their database rows.
"${compose[@]}" stop registry
# The container shell reads DATABASE_URL from the Compose service.
# shellcheck disable=SC2016
"${compose[@]}" run --rm --no-deps -v "$PWD/tests:/app/tests:ro" \
  -v "$PWD/src/api.ts:/app/src/api.ts:ro" registry \
  sh -ec 'export BOX_TEST_DATABASE_URL="$DATABASE_URL"; exec node --test --test-concurrency=1 "tests/registry/*.test.mjs"'
