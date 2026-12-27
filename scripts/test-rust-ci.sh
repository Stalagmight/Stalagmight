#!/usr/bin/env bash
# The normal CI run uses one Cargo workspace build per platform.
set -euo pipefail

manifest=src-tauri/Cargo.toml
# Only the live job gets credentials.
args=(-- --skip speleodb::client::tests::live_used_api_calls_with_email_and_token)
case "${1:-}" in
  cargo|nextest) ;;
  focused)
    # libtest ORs these substrings. Include shared tests that exercise
    # native OS behavior alongside platform-only cases.
    case "${RUNNER_OS:-}" in
      macOS)
        command=(cargo test --manifest-path "$manifest" --workspace --features telemetry)
        filters=(
          test_open_project_updates_recent_projects_when_config_save_fails_macos
          test_delete_project_partial_failure_still_prunes_recents
          test_delete_project_tears_down_before_removing_the_file
          log_directory_uses_macos_library_path
          commands::run_location::tests::
          commands::launch::tests::decodes_file_urls
          commands::launch::tests::rejects_non_file_urls
          commands::launch::tests::rejects_file_urls_with_a_remote_host
          commands::launch::tests::urls_are_filtered_and_deduped
          commands::app_update::tests::the_exit_install_
          commands::app_update::tests::only_self_replaceable_installs_may_check
          commands::app_update::tests::only_installed_copies_query_the_manifest
          commands::mnemo::port::tests::
          fault_signals::tests::
        )
        required=(
          macos_lists_only_the_callout_device_for_each_serial_port
          a_plain_bad_write_still_ends_in_sigsegv
          a_fault_the_handler_cannot_run_for_ends_the_process
          a_main_thread_stack_overflow_is_still_reported
          a_worker_thread_stack_overflow_is_still_reported
          a_library_handler_is_left_alone
          a_handler_that_blocks_other_signals_is_left_alone
          the_app_hardens_its_handler_as_it_starts
        )
        ;;
      Windows)
        command=(pwsh -NoProfile -File ./scripts/test.ps1)
        filters=(
          commands::launch::tests:: commands::app_update::tests::
          commands::mmap_fault_fuzz_tests::
          core::state::project_save_tests:: core::state::project_restore_tests::
          core::state::speleodb_install_sidecar_tests:: core::state::speleodb_sidecars::
          a_non_regular_or_oversized_source_is_refused
          a_release_that_got_no_reply_carries_its_cause_not_the_raw_diagnostic
          persistence::stalx_v2::format_v2_crash_tests:: write_atomic
          survey::wire::ts_tests:: resolve_path_clamps_traversal_and_honors_absolute
        )
        required=(
          windows_requires_an_explicit_restart_to_install
          file_identity_tracks_a_rename_and_distinguishes_the_replacement
          save_failure_tags_an_over_max_path_destination_as_too_long
          windows_os_replacement_failure_with_readonly_backup_leaves_no_temp_files
        )
        ;;
      *) echo "Focused tests require a macOS or Windows runner" >&2; exit 2 ;;
    esac
    # On macOS an EXIT trap in the launching shell leaves a nonempty
    # SIGSEGV/SIGBUS mask across exec. Rust inherits it, so harden() correctly
    # refuses both handlers. Keep cleanup in the log reader, away from Cargo.
    {
      "${command[@]}" --lib "${args[@]}" --color never "${filters[@]}" || exit $?
      if [[ "$RUNNER_OS" == macOS ]]; then
        # The crash cases need the main thread, which libtest never runs a test on.
        "${command[@]}" --test macos_fault_signals
      fi
    } | (
      log=$(mktemp)
      trap 'rm -f "$log"' EXIT
      tee "$log"
      # Cargo succeeds for zero matching tests. Check each group and the named
      # platform cases so renames cannot silently remove coverage.
      for pattern in "${filters[@]}" "${required[@]}"; do
        if ! grep -F "$pattern" "$log" | grep -F ' ... ok' >/dev/null; then
          echo "No passing $RUNNER_OS test for $pattern" >&2
          exit 1
        fi
      done
    )
    exit 0
    ;;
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
  *) echo "Usage: $0 cargo|nextest|app|core|focused" >&2; exit 2 ;;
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
