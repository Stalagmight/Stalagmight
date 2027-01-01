//! The durable save and the external-modification guard: after any failure
//! or crash the destination holds exactly the old or exactly the new file,
//! and a torn temp is refused by the decoder.

use std::path::Path;

use super::atomic::{Stage, AFTER_GUARD, FAIL_AT};
use super::test_helpers::{generate, SMALL};
use super::{
    check_unchanged, decode, encode, temp_path, write_atomic, DecodeOptions, Fingerprint, Guard,
    Mode, WriteError,
};

fn files(seed: u64) -> (Vec<u8>, Vec<u8>) {
    let (p, extras) = generate(seed, SMALL);
    let old = encode(&p, &extras, Mode::Normal).unwrap();
    let mut q = p;
    q.name = "after the save".to_string();
    let new = encode(&q, &extras, Mode::Normal).unwrap();
    (old, new)
}

fn name_on_disk(path: &Path) -> String {
    decode(&std::fs::read(path).unwrap(), &DecodeOptions::default())
        .unwrap()
        .project
        .name
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn a_save_replaces_the_file_and_leaves_no_temp() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cave.stalx");
    let (old, new) = files(1);
    let first = write_atomic(&dest, &old, Guard::Absent).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), old);
    let (_, read) = Fingerprint::read(&dest, u64::MAX).unwrap();
    assert!(first.same_content(&read));
    let second = write_atomic(&dest, &new, Guard::Expect(&first)).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), new);
    assert!(!second.same_content(&first));
    assert_eq!(entries(dir.path()), vec!["cave.stalx".to_string()]);
    assert_eq!(temp_path(&dest), dir.path().join("cave.stalx.tmp"));
}

#[test]
fn the_guard_refuses_an_externally_modified_file() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cave.stalx");
    let (old, new) = files(2);
    let saved = write_atomic(&dest, &old, Guard::Absent).unwrap();
    // Same size, one byte different: only the hash tells.
    let mut edited = old.clone();
    let at = edited.len() / 2;
    edited[at] = if edited[at] == b'1' { b'2' } else { b'1' };
    std::fs::write(&dest, &edited).unwrap();
    match write_atomic(&dest, &new, Guard::Expect(&saved)) {
        Err(WriteError::ExternallyModified {
            found_len: Some(_), ..
        }) => {}
        other => panic!("{other:?}"),
    }
    assert_eq!(
        std::fs::read(&dest).unwrap(),
        edited,
        "the external edit is kept"
    );
    assert_eq!(entries(dir.path()), vec!["cave.stalx".to_string()]);
    // Deleted meanwhile.
    std::fs::remove_file(&dest).unwrap();
    assert!(matches!(
        write_atomic(&dest, &new, Guard::Expect(&saved)),
        Err(WriteError::ExternallyModified {
            found_len: None,
            ..
        })
    ));
    // A first save does not replace a file that appeared meanwhile.
    std::fs::write(&dest, b"someone else's").unwrap();
    assert!(matches!(
        write_atomic(&dest, &new, Guard::Absent),
        Err(WriteError::Exists { .. })
    ));
    // Touched but unchanged content passes.
    let saved = write_atomic(&dest, &old, Guard::Overwrite).unwrap();
    std::fs::write(&dest, &old).unwrap();
    check_unchanged(&dest, &saved).unwrap();
}

/// Pre-PR review finding 6: a first save (`Guard::Absent`) checked that
/// nothing was there, then renamed over whatever appeared in between. On
/// Unix the last step itself refuses a taken name now (a hard link), so a
/// file another program created after the check is kept and the save is
/// refused as `Exists`, with no temp left behind. Injection: a plain rename
/// as the last step replaces "someone else's" here.
#[cfg(unix)]
#[test]
fn a_first_save_never_replaces_a_file_that_appears_after_the_check() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cave.stalx");
    let (old, _) = files(4);
    AFTER_GUARD.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(|dest: &Path| {
            std::fs::write(dest, b"someone else's").unwrap();
        }));
    });
    let result = write_atomic(&dest, &old, Guard::Absent);
    AFTER_GUARD.with(|hook| hook.borrow_mut().take());
    assert!(
        matches!(result, Err(WriteError::Exists { .. })),
        "{result:?}"
    );
    assert_eq!(std::fs::read(&dest).unwrap(), b"someone else's");
    assert_eq!(entries(dir.path()), vec!["cave.stalx".to_string()]);

    // A dangling link counts as taken too, as the check says.
    std::fs::remove_file(&dest).unwrap();
    AFTER_GUARD.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(|dest: &Path| {
            std::os::unix::fs::symlink("nowhere.stalx", dest).unwrap();
        }));
    });
    let result = write_atomic(&dest, &old, Guard::Absent);
    AFTER_GUARD.with(|hook| hook.borrow_mut().take());
    assert!(
        matches!(result, Err(WriteError::Exists { .. })),
        "{result:?}"
    );
    assert!(std::fs::symlink_metadata(&dest)
        .unwrap()
        .file_type()
        .is_symlink());

    // Nothing in the way: the first save lands, under its name only.
    std::fs::remove_file(&dest).unwrap();
    let saved = write_atomic(&dest, &old, Guard::Absent).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), old);
    let (_, read) = Fingerprint::read(&dest, u64::MAX).unwrap();
    assert!(saved.same_content(&read));
    assert_eq!(entries(dir.path()), vec!["cave.stalx".to_string()]);
}

/// Pre-PR delta review finding 6: the first save's hard-link placement puts
/// the file in place under both names, then unlinks the temp. When that
/// unlink fails (or the app dies between the two), `<dest>.tmp` is left as a
/// second NAME of the saved file, not a copy of it. The next save's
/// stale-temp removal unlinks only that name: the project keeps its content
/// until the new one replaces it, and nothing is left beside it. Injection:
/// dropping the stale-temp removal fails the next save at `CreateTemp`.
#[cfg(unix)]
#[test]
fn the_name_a_first_save_left_behind_is_unlinked_by_the_next_save() {
    use std::os::unix::fs::MetadataExt as _;

    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cave.stalx");
    let (old, new) = files(5);
    let saved = write_atomic(&dest, &old, Guard::Absent).unwrap();
    // The state a failed unlink (or a crash after the link) leaves.
    let temp = temp_path(&dest);
    std::fs::hard_link(&dest, &temp).unwrap();
    let inode = |path: &Path| std::fs::metadata(path).unwrap().ino();
    assert_eq!(inode(&temp), inode(&dest), "one file under two names");

    let resaved = write_atomic(&dest, &new, Guard::Expect(&saved)).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), new);
    let (_, read) = Fingerprint::read(&dest, u64::MAX).unwrap();
    assert!(resaved.same_content(&read));
    assert_eq!(entries(dir.path()), vec!["cave.stalx".to_string()]);
}

#[test]
fn a_failure_at_any_step_keeps_the_old_file() {
    for stage in [
        Stage::CreateTemp,
        Stage::WriteTemp,
        Stage::SyncTemp,
        Stage::Guard,
        Stage::Rename,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("cave.stalx");
        let (old, new) = files(3);
        let saved = write_atomic(&dest, &old, Guard::Absent).unwrap();
        FAIL_AT.with(|f| f.set(Some(stage)));
        let result = write_atomic(&dest, &new, Guard::Expect(&saved));
        FAIL_AT.with(|f| f.set(None));
        assert!(result.is_err(), "{stage:?}");
        assert_eq!(std::fs::read(&dest).unwrap(), old, "{stage:?}");
        assert_eq!(
            entries(dir.path()),
            vec!["cave.stalx".to_string()],
            "{stage:?}: the temp is cleaned up"
        );
    }
}

/// The on-disk states a crash at each boundary leaves, built directly.
#[test]
fn crash_states_read_as_old_or_new_and_torn_temps_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cave.stalx");
    let temp = temp_path(&dest);
    let (old, new) = files(4);
    std::fs::write(&dest, &old).unwrap();
    // Killed while writing the temp: any prefix of the new bytes.
    for cut in (0..new.len() - 1).step_by(7) {
        std::fs::write(&temp, &new[..cut]).unwrap();
        assert!(
            decode(&new[..cut], &DecodeOptions::default()).is_err(),
            "cut {cut}"
        );
        assert_eq!(name_on_disk(&dest), name_on_disk_of(&old));
    }
    // Killed after the temp's fsync, before the rename: old destination, a
    // complete temp that reads as the interrupted save.
    std::fs::write(&temp, &new).unwrap();
    assert_eq!(name_on_disk(&dest), name_on_disk_of(&old));
    assert_eq!(name_on_disk(&temp), "after the save");
    // The next save sweeps the leftover and lands.
    let saved = write_atomic(&dest, &new, Guard::Overwrite).unwrap();
    assert_eq!(name_on_disk(&dest), "after the save");
    assert!(!temp.exists());
    check_unchanged(&dest, &saved).unwrap();
}

fn name_on_disk_of(bytes: &[u8]) -> String {
    decode(bytes, &DecodeOptions::default())
        .unwrap()
        .project
        .name
}

#[cfg(unix)]
#[test]
fn a_symlink_at_the_temp_name_is_removed_not_followed() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cave.stalx");
    let victim = dir.path().join("victim");
    std::fs::write(&victim, b"not yours").unwrap();
    std::os::unix::fs::symlink(&victim, temp_path(&dest)).unwrap();
    let (old, _) = files(5);
    std::fs::write(&dest, b"x").unwrap();
    std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600)).unwrap();
    write_atomic(&dest, &old, Guard::Overwrite).unwrap();
    assert_eq!(std::fs::read(&victim).unwrap(), b"not yours");
    assert_eq!(std::fs::read(&dest).unwrap(), old);
    let mode = std::fs::metadata(&dest).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "the file keeps its permissions");
}

#[test]
fn reading_a_fingerprint_is_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("big.stalx");
    std::fs::write(&path, vec![b' '; 4096]).unwrap();
    assert!(Fingerprint::read(&path, 1024).is_err());
    let (bytes, fingerprint) = Fingerprint::read(&path, 4096).unwrap();
    assert_eq!(bytes.len(), 4096);
    assert_eq!(fingerprint.len, 4096);
}

#[cfg(unix)]
#[test]
fn a_write_and_execute_only_directory_still_accepts_saves() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("survey.stalx");
    let chmod =
        |mode| std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(mode)).unwrap();
    chmod(0o300);
    let saved = write_atomic(&dest, b"survey", Guard::Absent);
    chmod(0o700);
    saved.unwrap();
    assert_eq!(std::fs::read(dest).unwrap(), b"survey");
}

#[cfg(unix)]
#[test]
fn first_save_obeys_umask_and_locks_the_directory_during_commit() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("survey.stalx");
    let reference = dir.path().join("reference");
    std::fs::write(&reference, b"").unwrap();
    AFTER_GUARD.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(|dest| {
            let other = std::fs::File::open(dest.parent().unwrap()).unwrap();
            assert!(matches!(
                other.try_lock(),
                Err(std::fs::TryLockError::WouldBlock)
            ));
        }));
    });
    write_atomic(&dest, b"survey", Guard::Absent).unwrap();
    let mode = |path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(dest), mode(reference));
}

#[cfg(target_os = "linux")]
#[test]
fn a_missing_local_pid_does_not_identify_a_fresh_remote_temp_as_stale() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("survey.stalx");
    let temp = dir.path().join("survey.stalx.4294967295.12.12345678.tmp");
    std::fs::write(&temp, b"writing").unwrap();
    write_atomic(&dest, b"survey", Guard::Absent).unwrap();
    assert!(temp.exists());
    std::fs::File::open(&temp)
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH)
        .unwrap();
    write_atomic(&dest, b"survey", Guard::Overwrite).unwrap();
    assert!(!temp.exists());
}

#[test]
fn long_destinations_have_distinct_stable_sweep_prefixes() {
    use super::atomic::unique_temp_path;
    let dir = tempfile::tempdir().unwrap();
    let dest = |suffix| {
        dir.path()
            .join(format!("{}{suffix}.stalx", "a".repeat(235)))
    };
    let (stale, prefix) = unique_temp_path(&dest("one"), 0);
    let (unrelated, other) = unique_temp_path(&dest("two"), 0);
    assert_ne!(prefix, other);
    assert_eq!(unique_temp_path(&dest("one"), u64::MAX).1, prefix);
    std::fs::write(&stale, b"stale").unwrap();
    std::fs::write(&unrelated, b"keep").unwrap();
    write_atomic(&dest("one"), b"new", Guard::Absent).unwrap();
    assert!(!stale.exists());
    assert!(unrelated.exists());
}

#[cfg(unix)]
#[test]
fn commit_lock_degrades_on_enolck_and_serializes_staged_before_commit() {
    use super::atomic::is_unsupported_lock_error;
    use super::write_atomic_staged;

    assert!(is_unsupported_lock_error(
        &std::io::Error::from_raw_os_error(libc::ENOLCK)
    ));
    assert!(is_unsupported_lock_error(
        &std::io::Error::from_raw_os_error(libc::ENOTSUP)
    ));
    assert!(!is_unsupported_lock_error(
        &std::io::Error::from_raw_os_error(libc::ENOENT)
    ));
    for unset in [None, Some(std::ffi::OsString::new())] {
        let err = super::atomic::windows_commit_lock_dir(unset).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Unsupported);
        assert!(is_unsupported_lock_error(&err));
    }

    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("survey.stalx");
    let sibling = dir.path().join("survey.plnx");
    write_atomic_staged::<(), WriteError>(
        &dest,
        b"survey",
        Guard::Absent,
        false,
        || {
            // Another handle in the same directory must observe the held commit lock.
            let other = std::fs::File::open(dir.path()).unwrap();
            assert!(matches!(
                other.try_lock(),
                Err(std::fs::TryLockError::WouldBlock)
            ));
            // Same-thread sibling write in the same directory must not deadlock.
            write_atomic(&sibling, b"plans", Guard::Absent)?;
            Ok(())
        },
        |(), err| err,
    )
    .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"survey");
    assert_eq!(std::fs::read(&sibling).unwrap(), b"plans");
}

#[cfg(unix)]
#[test]
fn expect_nofollow_and_private_writes_refuse_symlink_with_identical_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("cache.stalx");
    let identical = dir.path().join("identical.stalx");
    let original = b"same-content-bytes";
    std::fs::write(&dest, original).unwrap();
    std::fs::write(&identical, original).unwrap();
    let fp = Fingerprint::hash_file(&dest, 1024).unwrap();

    // Swap dest to a symlink pointing at identical bytes.
    std::fs::remove_file(&dest).unwrap();
    std::os::unix::fs::symlink(&identical, &dest).unwrap();

    let err = write_atomic(&dest, b"updated", Guard::ExpectNofollow(&fp)).unwrap_err();
    assert!(
        matches!(err, WriteError::ExternallyModified { .. }),
        "Guard::ExpectNofollow must refuse a symlink even with identical bytes: {err:?}"
    );
    let err_priv = super::write_atomic_private(&dest, b"updated", Guard::Expect(&fp)).unwrap_err();
    assert!(
        matches!(err_priv, WriteError::ExternallyModified { .. }),
        "write_atomic_private must enforce nofollow even when given Guard::Expect: {err_priv:?}"
    );
    assert!(std::fs::symlink_metadata(&dest)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(std::fs::read(&identical).unwrap(), original);
}
