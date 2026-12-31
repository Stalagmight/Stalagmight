pub mod kept;
pub mod legacy_copy;
mod legacy_gaps;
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
    check(std::fs::metadata(path)?)?;
    let file = std::fs::File::open(path)?;
    let metadata = check(file.metadata()?)?;
    Ok((file, metadata))
}
