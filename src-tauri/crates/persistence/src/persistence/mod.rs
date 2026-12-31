pub mod kept;
pub mod legacy_copy;
pub mod legacy_link;
mod legacy_rebuild;
pub mod legacy_settle;
pub mod migrate;
pub mod plnx;
pub mod recovery;
pub mod schema_verdict;
pub mod stalx_v2;
pub mod undo_limits;

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: a failed setup step is a failed test"
)]
mod history_size_gate_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test module: a failed setup step is a failed test"
)]
mod history_v2_property_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: a failed setup step is a failed test"
)]
mod legacy_link_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "test module: a failed setup step is a failed test"
)]
mod legacy_rebuild_tests;
#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test module: a failed setup step is a failed test"
)]
mod legacy_settle_tests;

pub use recovery::*;

/// Follow links for reads. Reject FIFOs before opening and recheck the handle
/// in case the file at the path was replaced.
pub fn open_regular(path: &std::path::Path) -> std::io::Result<(std::fs::File, std::fs::Metadata)> {
    open_regular_with(path, true)
}

/// Read a regular file without following a link in its final path component.
pub fn open_regular_nofollow(
    path: &std::path::Path,
) -> std::io::Result<(std::fs::File, std::fs::Metadata)> {
    open_regular_with(path, false)
}

fn open_regular_with(
    path: &std::path::Path,
    follow_links: bool,
) -> std::io::Result<(std::fs::File, std::fs::Metadata)> {
    let check = |metadata: std::fs::Metadata| {
        if metadata.is_file() {
            Ok(metadata)
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Expected a regular project file",
            ))
        }
    };
    check(if follow_links {
        std::fs::metadata(path)?
    } else {
        std::fs::symlink_metadata(path)?
    })?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // A FIFO swapped in after the metadata check must not block open.
        // Regular files ignore O_NONBLOCK.
        options.custom_flags(libc::O_NONBLOCK | if follow_links { 0 } else { libc::O_NOFOLLOW });
    }
    #[cfg(windows)]
    if !follow_links {
        use std::os::windows::fs::OpenOptionsExt as _;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let metadata = check(file.metadata()?)?;
    Ok((file, metadata))
}

/// Open an existing directory without following a final symlink and tighten its
/// Unix permissions to 0o700 through the open handle (`fchmod`).
pub fn ensure_private_dir_handle(path: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
        let mut options = std::fs::OpenOptions::new();
        options
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY);
        let dir = options.open(path)?;
        let meta = dir.metadata()?;
        if !meta.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("{} is not a private directory", path.display()),
            ));
        }
        if meta.permissions().mode() & 0o777 != 0o700 {
            dir.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let meta = std::fs::symlink_metadata(path)?;
        if !meta.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("{} is not a private directory", path.display()),
            ));
        }
        Ok(())
    }
}
