#!/usr/bin/env bash
# The normal CI run uses one Cargo workspace build per platform.
set -euo pipefail

manifest=src-tauri/Cargo.toml
# Only the live job gets credentials.
args=(-- --skip speleodb::client::tests::live_used_api_calls_with_email_and_token)
case "${1:-}" in
  cargo|nextest) ;;
  app|core)
    # The manual split benchmark pairs the slow core tests with SpeleoDB
    # (which supplies the telemetry feature). New members run with the app.
    members=$(cargo metadata --manifest-path "$manifest" --format-version 1 --no-deps |
      jq -er '.packages[].name' | tr -d '\r')
    exclude=()
    selected=()
    while IFS= read -r member; do
      case "$member" in
        stalagmight-core|stalagmight-speleodb) group=core ;;
        *) group=app ;;
      esac
      if [[ "$group" != "$1" ]]; then
        exclude+=(--exclude "$member")
      else
        selected+=("$member")
      fi
    done <<< "$members"
    if [[ ${#selected[@]} -eq 0 ]]; then
      echo "No packages selected for $1" >&2
      exit 1
    fi
    echo "Testing $1 packages: ${selected[*]}"
    if [[ "$1" == core ]]; then
      # The app normally enables this feature for the ConfigHandoff doctest.
      args=(--features stalagmight-core/test-support "${args[@]}")
    fi
    args=("${exclude[@]}" "${args[@]}")
    ;;
  *) echo "Usage: $0 cargo|nextest|app|core" >&2; exit 2 ;;
esac

if [[ "${RUNNER_OS:-}" == Windows ]]; then
  export STALAGMIGHT_CI_TEST_RUNNER="$1"
  exec pwsh -NoProfile -File ./scripts/test.ps1 "${args[@]}"
fi
workspace=(--manifest-path "$manifest" --workspace --features telemetry)
if [[ "$1" == nextest ]]; then
  cargo nextest run "${workspace[@]}" --no-fail-fast "${args[@]}"
  exec cargo test "${workspace[@]}" --doc
fi
exec cargo test "${workspace[@]}" "${args[@]}"
