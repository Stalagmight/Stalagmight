mod app_state;
mod command_cave_section;
mod command_combine_lines;
mod command_comment;
mod command_credit;
mod command_delete_split;
mod command_import;
mod command_line;
mod command_move;
mod command_query;
mod command_shot;
mod command_split_line;
mod command_split_shot;
mod command_station;
mod command_station_name;
mod commands;
mod config;
mod conversion_notice;
mod display_persist;
mod display_settings;
mod display_store;
pub mod dive_plan;
mod edit_admission;
pub mod export_views;
mod format_upgrade;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod format_upgrade_probe_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod format_upgrade_tests;
mod import_classify;
mod import_closure_archive;
mod import_funnel;
mod import_gps_fixes;
mod import_overlap;
mod import_suggest;
mod import_tracking;
mod labels;
mod legacy_upgrade;
mod open_file;
mod project_add;
mod project_create;
mod project_io;
mod project_load;
mod project_merge;
mod project_restore;
mod project_salvage;
mod project_source;
mod raw_data;
mod recent_projects;
mod speleodb;
mod speleodb_admin;
mod speleodb_base_survey;
mod speleodb_cache;
mod speleodb_cache_install;
mod speleodb_cached;
mod speleodb_collaborators;
mod speleodb_credentials;
mod speleodb_detach;
mod speleodb_discard;
mod speleodb_edit_gate;
mod speleodb_foreign;
mod speleodb_local_state;
mod speleodb_lock_loss;
mod speleodb_lock_release;
mod speleodb_logout;
mod speleodb_own_uploads;
mod speleodb_project;
mod speleodb_pull;
mod speleodb_push;
mod speleodb_reload;
mod speleodb_revision_swap;
mod speleodb_revisions;
mod speleodb_session;
mod speleodb_sidecars;
mod speleodb_write_guard;
mod undo;
mod undo_policy;
mod warnings;

#[cfg(test)]
#[expect(
    clippy::print_stdout,
    reason = "a fuzzer's summary IS its output, and `--nocapture` is a test's only channel"
)]
mod adversarial_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod azimuth_reference_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod batch_label_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point"
)]
mod c0_foundation_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod cave_sections_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout,
    reason = "on-demand characterisation dump: fails loudly, and says where it wrote"
)]
mod characterization_dump_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod closed_upgrade_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod closure_promotion_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point"
)]
mod combine_lines_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::print_stdout,
    reason = "a fuzzer's summary IS its output, and a failed setup step is the point"
)]
mod concurrency_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod conversion_notice_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::print_stdout,
    reason = "a property sweep's summary IS its output, and a failed setup step is the point"
)]
mod crash_property_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod credit_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod datum_entrance_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod datum_ui_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::cast_precision_loss,
    clippy::print_stdout,
    reason = "test module: panics on a failed assumption and benchmark stdout"
)]
mod display_persist_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod earlier_version2_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod edit_admission_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    reason = "live check: fails loudly, and reports each step it proved"
)]
mod exit_prompt_live_tests;
#[cfg(test)]
#[expect(
    clippy::print_stdout,
    reason = "a property sweep's summary IS its output, and `--nocapture` is a test's only channel"
)]
mod format_property_tests;
#[cfg(test)]
mod fuzz_rarity_tests;
#[cfg(test)]
mod fuzz_shrink_tests;
#[cfg(test)]
mod fuzz_undo_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod history_labels_tests;
#[cfg(test)]
mod history_preview_bench_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod history_preview_cache_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stderr,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, bit-exact float \
              equality is what it checks, and the profiler prints"
)]
mod import_commands_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod import_gps_fixes_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod import_identity_tests;
#[cfg(test)]
#[expect(clippy::unwrap_used, clippy::expect_used)]
mod import_pipeline_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_485_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    // The read-only fixture says on stderr when the OS declined to make it
    // read-only - root ignores mode bits, and CI's check job runs as root - so
    // a pass there is not mistaken for a pass of the guard (the #485 pattern).
    clippy::print_stderr,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_517_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_555_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_649_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stderr,
    reason = "test module: panics on a failed assumption are the point, and the delete fuzz \
              beside snaps prints what it covered"
)]
mod issue_737_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_738_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_756_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod issue_780_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod kept_station_commands_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test kit: a setup step that fails is a broken fixture"
)]
mod legacy_fixture_kit;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::unreachable,
    reason = "test module: panics on a failed assumption are the point"
)]
mod legacy_recovery_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::print_stderr,
    reason = "test module: panics on a failed assumption are the point; a skipped case says why"
)]
mod legacy_upgrade_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod line_commands_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod load_change_notice_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod merge_depth_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point"
)]
mod merge_projects_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod meta_moves_tests;
#[cfg(test)]
mod metamorphic_undo_tests;
#[cfg(test)]
mod misc_state_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::print_stderr,
    reason = "fuzz test: panics on a failed property are the point, the sweep prints what it \
              covered and the replay prints each step"
)]
mod multi_datum_fuzz_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "fuzz test helpers: a trail that does not parse is a broken replay string"
)]
mod multi_datum_steps_fuzz;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point"
)]
mod multi_datum_tests;
#[cfg(test)]
#[expect(
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod mutation_scan_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod name_rules_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod no_change_tests;
#[cfg(test)]
mod open_undo_bugs_tests;
#[cfg(test)]
mod p3_bench_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod p3_regression_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod p9_regression_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod partial_import_tests;
#[cfg(test)]
mod perf_bench_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point"
)]
mod project_add_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::print_stderr,
    reason = "test module: panics on a failed assumption are the point; a root-uid skip says why"
)]
mod project_create_tests;
#[cfg(test)]
mod project_io_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod project_restore_tests;
#[cfg(test)]
mod project_salvage_tests;
#[cfg(test)]
mod project_save_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod project_unique_uuid_tests;
#[cfg(test)]
mod raw_data_tests;
#[cfg(test)]
mod recents_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod reverse_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test kit: a setup step that fails is a broken fixture"
)]
mod robustness_kit;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod rs_wire_dump_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point, and exact float equality is what it checks"
)]
mod shot_commands_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod shot_uuid_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod snapshot_fixes_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_account_switch_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_acquire_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_base_survey_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_cached_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_close_release_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_detach_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_discard_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_edit_gate_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_explicit_release_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_fix_interactions_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_foreign_claim_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_install_sidecar_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_lock_loss_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_nonblocking_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_offline_open_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_push_v2_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_restore_refusal_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_same_account_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_server_identity_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod speleodb_upload_limit_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod split_line_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test fixtures: a failed setup step is a failed test"
)]
mod stalx_fixtures;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod station_identity_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod station_names_import_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::float_cmp,
    reason = "test module: panics on a failed assumption are the point"
)]
mod topology_commands_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test kit: panics on a failed assumption are the point"
)]
mod topology_kit;
#[cfg(test)]
#[expect(
    clippy::panic,
    clippy::print_stderr,
    reason = "fuzz test: a failing seed prints its replay line, a sweep its coverage counts"
)]
mod transition_fuzz_tests;
#[cfg(test)]
mod undo_after_reopen_tests;
#[cfg(test)]
mod undo_pipeline_tests;
#[cfg(test)]
mod undo_size_gate_tests;
#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    reason = "test module: panics on a failed assumption are the point"
)]
mod warnings_tests;
// `any(test, feature = "test-support")`: the root crate's tests reach the
// AppState test setters in here (via the `test-support` feature the root's
// [dev-dependencies] enable); the source-scan tripwires inside stay
// `cfg(test)`-gated.
#[cfg(any(test, feature = "test-support"))]
mod tests_support;

pub use app_state::AppState;
pub use command_import::VirtualShotMode;
pub use conversion_notice::{ConversionFile, ConversionNoticeView, ConversionSource};
pub use format_upgrade::{
    AcceptedFormatUpgrade, FormatUpgradeView, ReadOnlyReasonView, UPGRADE_REFUSED_CODE,
};
pub use open_file::{
    EXTERNALLY_MODIFIED_CODE, FILE_EXISTS_MARKER, FILE_MISSING_MARKER, READ_ONLY_FILE_CODE,
};
pub use project_io::set_generator;
pub use speleodb_cached::{SpeleoCacheOwnership, SpeleoCachedProject, SpeleoPurgeReport};
