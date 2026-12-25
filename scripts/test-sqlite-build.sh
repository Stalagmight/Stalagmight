#!/usr/bin/env bash
# A missing test target fails Cargo. Reject a target with no tests run, too.
set -euo pipefail
export TELEMETRY_ENDPOINT=http://localhost/dummy
output=$(cargo test --manifest-path src-tauri/Cargo.toml --workspace --features telemetry \
  --test sqlite_build -- --ignored --color never) || { echo "$output"; exit 1; }
echo "$output"
if ! grep -Eq '^test result: ok\. [1-9][0-9]* passed;' <<< "$output"; then
  echo "No SQLite build tests ran" >&2
  exit 1
fi
