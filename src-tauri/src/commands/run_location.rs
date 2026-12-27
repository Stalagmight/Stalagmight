//! Where the running copy of the app is, on macOS.
//!
//! Opened straight from its disk image, or by macOS from a temporary read-only
//! copy (App Translocation: a downloaded app opened before it was moved), the
//! app cannot be replaced by an update, and it loses its own code when that
//! volume goes away. The frontend says so in a banner, and the updater refuses.

#[cfg(any(target_os = "macos", test))]
use std::path::Path;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Pretends a location in a debug build, on any platform (`read_only_volume` or
/// `translocated`), so the banner and the refusal can be tried without a disk
/// image. A release build ignores it.
pub const RUN_LOCATION_ENV: &str = "STALAGMIGHT_RUN_LOCATION";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RunLocation {
    /// Anywhere the app can stay. The only answer on Linux and Windows: an
    /// `AppImage` also runs from a read-only mount, but updates replace its file.
    Installed,
    /// A volume nothing can be written to: the app's disk image.
    ReadOnlyVolume,
    /// A temporary copy macOS made of a downloaded app that was never moved.
    Translocated,
}

/// Where this copy runs from. Asked of the system once: it cannot change while
/// the app runs, and a volume that has gone away no longer answers.
pub fn run_location() -> RunLocation {
    static LOCATION: OnceLock<RunLocation> = OnceLock::new();
    *LOCATION.get_or_init(|| {
        let pretended = std::env::var(RUN_LOCATION_ENV).ok();
        let location =
            pretended_location(pretended.as_deref(), cfg!(debug_assertions)).unwrap_or_else(detect);
        if location != RunLocation::Installed {
            tracing::warn!(
                ?location,
                "Stalagmight is not running from where it was installed; it cannot update itself"
            );
        }
        location
    })
}

fn pretended_location(value: Option<&str>, debug_build: bool) -> Option<RunLocation> {
    match value? {
        _ if !debug_build => None,
        "read_only_volume" => Some(RunLocation::ReadOnlyVolume),
        "translocated" => Some(RunLocation::Translocated),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn detect() -> RunLocation {
    match tauri::utils::platform::current_exe() {
        Ok(exe) => classify(&exe, sys::is_on_read_only_volume(&exe)),
        // Nothing to warn about that we could name.
        Err(_) => RunLocation::Installed,
    }
}

#[cfg(not(target_os = "macos"))]
fn detect() -> RunLocation {
    RunLocation::Installed
}

/// The temporary copy is on a read-only mount too, so its path decides first.
#[cfg(any(target_os = "macos", test))]
fn classify(exe: &Path, read_only_volume: bool) -> RunLocation {
    // Match AppTranslocation/<id>/d even when statfs failed. A writable
    // folder or disk named AppTranslocation alone is an ordinary install.
    let translocated = exe.ancestors().any(|dir| {
        dir.ends_with("d")
            && dir
                .parent()
                .and_then(Path::parent)
                .is_some_and(|root| root.ends_with("AppTranslocation"))
    });
    if translocated {
        RunLocation::Translocated
    } else if read_only_volume {
        RunLocation::ReadOnlyVolume
    } else {
        RunLocation::Installed
    }
}

/// Where this copy runs from, for the banner.
#[tauri::command]
pub fn get_run_location() -> RunLocation {
    run_location()
}

/// The system call. The only `unsafe` in the module.
#[cfg(target_os = "macos")]
#[expect(
    unsafe_code,
    reason = "std cannot tell whether a volume is mounted read-only"
)]
mod sys {
    use std::ffi::CString;
    use std::mem::MaybeUninit;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    /// False when the volume does not answer: an unknown place is no reason to
    /// tell the user to move the app.
    pub(super) fn is_on_read_only_volume(path: &Path) -> bool {
        let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        let mut volume = MaybeUninit::<libc::statfs>::zeroed();
        // SAFETY: `path` is NUL-terminated and `volume` is a valid
        // out-parameter, both for the length of the call.
        if unsafe { libc::statfs(path.as_ptr(), volume.as_mut_ptr()) } != 0 {
            return false;
        }
        // SAFETY: zeroed is a valid `statfs` (integers and character arrays),
        // and the call succeeded, so it filled the fields in.
        let volume = unsafe { volume.assume_init() };
        volume.f_flags & libc::MNT_RDONLY.cast_unsigned() != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_disk_image_a_temporary_copy_and_an_install_are_told_apart() {
        let cases = [
            (
                "/Volumes/Stalagmight/Stalagmight.app/Contents/MacOS/stalagmight",
                true,
                RunLocation::ReadOnlyVolume,
            ),
            (
                "/private/var/folders/x/T/AppTranslocation/0C5E/d/Stalagmight.app/Contents/MacOS/stalagmight",
                true,
                RunLocation::Translocated,
            ),
            (
                "/private/var/folders/x/T/AppTranslocation/0C5E/d/Stalagmight.app/Contents/MacOS/stalagmight",
                false,
                RunLocation::Translocated,
            ),
            (
                "/Volumes/AppTranslocation/Stalagmight.app/Contents/MacOS/stalagmight",
                false,
                RunLocation::Installed,
            ),
            (
                "/Applications/Stalagmight.app/Contents/MacOS/stalagmight",
                false,
                RunLocation::Installed,
            ),
            (
                "/Volumes/External/Stalagmight.app/Contents/MacOS/stalagmight",
                false,
                RunLocation::Installed,
            ),
            (
                "/Users/me/AppTranslocation notes/Stalagmight.app/Contents/MacOS/stalagmight",
                false,
                RunLocation::Installed,
            ),
        ];
        for (exe, read_only, expected) in cases {
            assert_eq!(classify(Path::new(exe), read_only), expected, "{exe}");
        }
    }

    #[test]
    fn a_location_can_be_pretended_in_a_debug_build_only() {
        let translocated = Some("translocated");
        assert_eq!(
            pretended_location(translocated, true),
            Some(RunLocation::Translocated)
        );
        assert_eq!(pretended_location(translocated, false), None);
        assert_eq!(pretended_location(Some("nonsense"), true), None);
        assert_eq!(pretended_location(None, true), None);
    }

    /// The volume this test's own binary is on can be written to: the build
    /// just put the binary there.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_writable_macos_volume_counts_as_installed() {
        assert_eq!(detect(), RunLocation::Installed);
    }
}
