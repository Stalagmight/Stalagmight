#!/usr/bin/env bash
# Keep the slow core tests off the Tauri build's critical path. SpeleoDB
# supplies the telemetry feature in the core group. New workspace members
# automatically run with the app. Both groups include doctests.
set -euo pipefail

case "${1:-}" in
  app|core) ;;
  *) echo "Usage: $0 app|core" >&2; exit 2 ;;
esac
manifest=src-tauri/Cargo.toml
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

# The live test runs separately with credentials on pushes only.
args=("${exclude[@]}")
if [[ "$1" == core ]]; then
  # The app normally enables this dev-dependency feature. Without it
  # rustdoc skips the ConfigHandoff example in the core-only run.
  args+=(--features stalagmight-core/test-support)
fi
args+=(-- --skip speleodb::client::tests::live_used_api_calls_with_email_and_token)
if [[ "${RUNNER_OS:-}" == Windows ]]; then
  exec pwsh -NoProfile -File ./scripts/test.ps1 "${args[@]}"
fi
exec cargo test --manifest-path "$manifest" --workspace --features telemetry "${args[@]}"
