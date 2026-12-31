//! The upgrade an older-format (0.6.0) project waits for: it opens read-only
//! and nothing is written until the user accepts the upgrade, which keeps the
//! original at once. A conversion difference no rule explains needs Upgrade
//! anyway; a SpeleoDB-linked project waits until its server lists version 2.
//! Synthetic files only.

use std::path::Path;

use tempfile::TempDir;

use super::format_upgrade::{awaiting_reason, UPGRADE_REFUSED_CODE};
use super::legacy_upgrade_tests::{forget_backups, unique_stem};
use super::project_restore::kept_originals_in;
use super::project_save_tests::{write_legacy_drift, write_legacy_unchanged};
use super::stalx_fixtures::legacy_linked_project;
use super::{AppState, ConversionFile, EXTERNALLY_MODIFIED_CODE, READ_ONLY_FILE_CODE};
use crate::core::Command;
use crate::models::{LineUpdates, SpeleoLink};
use crate::persistence::stalx_v2::{self, Format};
use crate::speleodb::formats::note_formats;

fn open(path: &Path) -> AppState {
    let state = AppState::new().unwrap();
    let opened = state.execute(Command::OpenProject {
        path: path.to_path_buf(),
    });
    assert!(opened.success, "{:?}", opened.error);
    state
}

fn kept(path: &Path) -> Vec<std::path::PathBuf> {
    let backups = super::project_io::upgrade_backup_dir().unwrap();
    kept_originals_in(&backups, path)
}

fn is_v2(path: &Path) -> bool {
    stalx_v2::sniff(&std::fs::read(path).unwrap()) == Format::V2
}

fn starts_with(result: &Result<impl std::fmt::Debug, String>, code: &str) -> bool {
    result.as_ref().err().is_some_and(|e| e.starts_with(code))
}

/// A clean 0.6.0 file opens waiting for its upgrade: the prompt offers it,
/// and every write is refused (an edit, the save autosave also makes, a
/// display toggle's local write), so the file and the backups folder stay
/// as they were. Injection: drop `hold_for_upgrade` from the open and the
/// save converts the file.
#[test]
fn an_older_format_file_writes_nothing_until_the_upgrade_is_accepted() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-clean");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let original = std::fs::read(&path).unwrap();
        let state = open(&path);

        let view = state.read_only_reason_view().expect("read-only");
        assert!(view.text.contains("older format"), "{}", view.text);
        let prompt = view.awaiting_upgrade.expect("the prompt");
        assert_eq!(prompt.mismatch, None);
        assert!(!prompt.held_by_speleodb && prompt.can_upgrade);

        let edited = state.execute(Command::UpdateLineMetadata {
            line_id: 0,
            updates: LineUpdates {
                color: Some("#112233".to_owned()),
                ..LineUpdates::default()
            },
        });
        assert!(!edited.success);
        let saved = state.save_project(None);
        assert!(!saved.success);
        let error = saved.error.unwrap_or_default();
        assert!(error.starts_with(READ_ONLY_FILE_CODE), "{error}");
        assert!(error.contains("older format"), "{error}");
        state.save_display_setting("showGrid", "true").unwrap();
        assert!(!state.has_unsaved_changes(), "nothing to save or ask about");

        assert_eq!(std::fs::read(&path).unwrap(), original, "never written");
        assert_eq!(kept(&path), Vec::<std::path::PathBuf>::new());
        assert!(state.close_project().success);
        assert_eq!(std::fs::read(&path).unwrap(), original);
        forget_backups(&stem);
    });
}

/// Accepting keeps the original in the backups folder and saves the file in
/// the new format at once, with no edit; it reopens with nothing to accept.
/// Injection: drop the save from the accept and the file is still the old
/// format.
#[test]
fn the_accept_keeps_the_original_and_upgrades_the_file_at_once() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-accept-saves");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let original = std::fs::read(&path).unwrap();
        let state = open(&path);

        let accepted = state.accept_format_upgrade(false).expect("accepted");
        assert!(accepted.saved.success, "{:?}", accepted.saved.error);
        assert_eq!(accepted.saved.legacy_converted, Some(ConversionFile::Saved));
        let kept_path = std::path::PathBuf::from(accepted.kept_path.expect("kept"));
        assert_eq!(std::fs::read(&kept_path).unwrap(), original);
        assert!(is_v2(&path), "upgraded on disk");
        assert!(!state.has_unsaved_changes());
        assert!(state.close_project().success);
        let state = open(&path);
        assert_eq!(state.read_only_reason_view(), None, "no prompt on reopen");
        assert_eq!(kept(&path), vec![kept_path], "no second copy");
        forget_backups(&stem);
    });
}

/// An accept whose save fails leaves the project editable, the file the old
/// one, and says why; a later save upgrades it, and a close without one
/// leaves a file the next open asks about again. Root-safe inducer: a
/// directory squatting the save's temporary path. Injection: leave the
/// read-only reason set in the keep and the project stays read-only.
#[test]
fn an_accept_whose_save_fails_leaves_the_project_editable_and_unsaved() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-accept-fails");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let original = std::fs::read(&path).unwrap();
        let state = open(&path);
        let squatter = stalx_v2::temp_path(&path);
        std::fs::create_dir(&squatter).unwrap();

        let accepted = state.accept_format_upgrade(false).expect("accepted");
        assert!(!accepted.saved.success, "the save failed");
        assert!(accepted.saved.error.is_some());
        assert_eq!(
            std::fs::read(&path).unwrap(),
            original,
            "still the old file"
        );
        assert_eq!(state.read_only_reason_view(), None, "editable");
        assert_eq!(kept(&path).len(), 1, "the original is kept");
        assert!(state.close_project().success);
        assert!(open(&path).format_upgrade_status().is_some(), "asked again");

        let state = open(&path);
        state.keep_for_upgrade(false).expect("accepted");
        std::fs::remove_dir(&squatter).unwrap();
        assert!(state.save_project(None).success);
        assert!(is_v2(&path));
        forget_backups(&stem);
    });
}

/// A SpeleoDB unlink writes the file at once, so it is refused while the
/// file waits for its upgrade, and the file stays as it was. Injection:
/// drop the refusal in `speleodb_unlink` and the file is upgraded.
#[test]
fn an_unlink_of_a_file_awaiting_its_upgrade_is_refused() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-unlink");
        let link = SpeleoLink {
            endpoint: format!("https://{stem}.test/"),
            project_id: "11111111-1111-1111-1111-111111111111".to_owned(),
            project_name: "Linked".to_owned(),
            base_commit_sha: Some("abc123".to_owned()),
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: None,
            undo_mode: None,
        };
        let path = legacy_linked_project(&dir.path().join(format!("{stem}.stalx")), Some(&link));
        let original = std::fs::read(&path).unwrap();
        let state = open(&path);
        state.with_file(|file| {
            if let Some(notice) = file.conversion.as_mut() {
                notice.unexplained = 2;
            }
            file.extras.read_only = Some(awaiting_reason(file));
        });
        assert!(state.format_upgrade_status().is_some());

        let refused = state.speleodb_unlink().expect_err("refused");
        assert!(
            refused.message.contains(READ_ONLY_FILE_CODE),
            "{}",
            refused.message
        );
        assert!(refused.message.contains("older"), "{}", refused.message);
        assert_eq!(std::fs::read(&path).unwrap(), original, "never written");
        assert!(state.speleo_link().is_some(), "still linked");
        assert_eq!(kept(&path), Vec::<std::path::PathBuf>::new());
        forget_backups(&stem);
    });
}

/// Keeping the original (the accept's first half) makes the project editable;
/// the save that converts the file keeps no second copy. Injection: skip
/// `keep_original` and the kept path is gone (the save then keeps the only
/// copy).
#[test]
fn the_accept_keeps_the_original_and_the_save_keeps_no_second_copy() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-accept");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let original = std::fs::read(&path).unwrap();
        let state = open(&path);

        let kept_path = state
            .keep_for_upgrade(false)
            .expect("accepted")
            .expect("kept");
        assert_eq!(std::fs::read(&kept_path).unwrap(), original);
        assert_eq!(kept(&path), vec![kept_path.clone()]);
        assert_eq!(std::fs::read(&path).unwrap(), original, "not yet converted");
        assert_eq!(state.read_only_reason_view(), None, "editable");
        assert!(
            starts_with(&state.accept_format_upgrade(true), UPGRADE_REFUSED_CODE),
            "accepted once"
        );

        let saved = state.save_project(None);
        assert!(saved.success, "{:?}", saved.error);
        assert_eq!(saved.legacy_converted, Some(ConversionFile::Saved));
        assert!(is_v2(&path));
        assert_eq!(kept(&path), vec![kept_path], "no second copy");
        forget_backups(&stem);
    });
}

/// A conversion difference no rule explains is said in the prompt, and only
/// Upgrade anyway accepts it. Injection: accept without checking
/// `acknowledge_mismatch` and the first accept succeeds.
#[test]
fn an_unexplained_difference_needs_upgrade_anyway() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-mismatch");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_drift(&path, true);
        let state = open(&path);
        // The verification's mismatch count, as a conversion that left two
        // raw differences unexplained reports it.
        state.with_file(|file| {
            file.conversion.as_mut().expect("the notice").unexplained = 2;
            file.extras.read_only = Some(awaiting_reason(file));
        });
        let notice = state.take_conversion_notice().expect("a notice");
        assert_eq!(notice.file, ConversionFile::ReadOnly);

        let prompt = state.format_upgrade_status().expect("the prompt");
        let mismatch = prompt.mismatch.expect("the mismatch is said");
        assert!(mismatch.contains("2 differences"), "{mismatch}");
        let refused = state.accept_format_upgrade(false);
        assert!(starts_with(&refused, UPGRADE_REFUSED_CODE), "{refused:?}");
        assert_eq!(kept(&path), Vec::<std::path::PathBuf>::new());
        assert!(state.read_only_reason().is_some(), "still read-only");

        assert!(state.accept_format_upgrade(true).is_ok(), "Upgrade anyway");
        assert_eq!(kept(&path).len(), 1);
        forget_backups(&stem);
    });
}

/// A SpeleoDB-linked older-format project waits, with the reason, until a
/// reply from its server lists version 2: no reply, or a list without 2,
/// refuses the accept and keeps nothing. Injection: drop the SpeleoDB
/// prong in `accept_format_upgrade` and the first accept succeeds.
#[test]
fn a_speleodb_linked_project_waits_until_its_server_lists_version_2() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-speleodb");
        // An endpoint of its own: the session's format store is shared.
        let endpoint = format!("https://{stem}.test/");
        let link = SpeleoLink {
            endpoint: endpoint.clone(),
            project_id: "11111111-1111-1111-1111-111111111111".to_owned(),
            project_name: "Linked".to_owned(),
            base_commit_sha: Some("abc123".to_owned()),
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: None,
            undo_mode: None,
        };
        let path = legacy_linked_project(&dir.path().join(format!("{stem}.stalx")), Some(&link));
        let state = open(&path);

        let prompt = state.format_upgrade_status().expect("the prompt");
        assert!(prompt.held_by_speleodb && !prompt.can_upgrade);
        assert!(starts_with(
            &state.accept_format_upgrade(true),
            UPGRADE_REFUSED_CODE
        ));
        note_formats(&endpoint, [1].into());
        assert!(starts_with(
            &state.accept_format_upgrade(true),
            UPGRADE_REFUSED_CODE
        ));
        assert_eq!(kept(&path), Vec::<std::path::PathBuf>::new());

        note_formats(&endpoint, [1, 2].into());
        assert!(state.format_upgrade_status().unwrap().can_upgrade);
        assert!(state.accept_format_upgrade(false).is_ok());
        assert_eq!(state.read_only_reason(), None);
        forget_backups(&stem);
    });
}

/// A file another program changed since the open is not kept or made
/// editable: the accept says so, as a save would. Injection: skip the
/// fingerprint check and the changed bytes are kept as the original.
#[test]
fn an_accept_over_a_file_changed_since_the_open_is_refused() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-changed");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let state = open(&path);
        // Same length, other bytes: only the content check can tell.
        let mut changed = std::fs::read(&path).unwrap();
        let last = changed.len() - 1;
        changed[last] ^= 0xff;
        std::fs::write(&path, &changed).unwrap();

        let refused = state.accept_format_upgrade(true);
        assert!(
            starts_with(&refused, EXTERNALLY_MODIFIED_CODE),
            "{refused:?}"
        );
        assert_eq!(kept(&path), Vec::<std::path::PathBuf>::new());
        assert!(state.format_upgrade_status().is_some(), "still waiting");
        forget_backups(&stem);
    });
}

/// A version 2 project has nothing to accept, and adding an older-format
/// file to it still works: only the open project waits, never a source.
#[test]
fn a_version_2_project_accepts_nothing_and_still_adds_an_older_source() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let dir = TempDir::new().unwrap();
        let stem = unique_stem("gate-v2");
        let path = dir.path().join(format!("{stem}.stalx"));
        write_legacy_unchanged(&path);
        let state = open(&path);
        state.accept_upgrade();
        assert!(state.save_project(None).success);
        let state = open(&path);
        assert_eq!(state.read_only_reason_view(), None);
        assert!(starts_with(
            &state.accept_format_upgrade(true),
            UPGRADE_REFUSED_CODE
        ));

        let source = dir.path().join(format!("{stem}-source.stalx"));
        write_legacy_drift(&source, false);
        let source_bytes = std::fs::read(&source).unwrap();
        let added = state.execute(Command::add_project_file(source.clone()));
        assert!(added.success, "{:?}", added.error);
        assert_eq!(std::fs::read(&source).unwrap(), source_bytes);
        forget_backups(&stem);
    });
}
