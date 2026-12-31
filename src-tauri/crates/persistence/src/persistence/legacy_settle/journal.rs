use std::path::Path;
use std::time::{Duration, Instant};

use super::{is_absent, sidecar_of};
use crate::persistence::open_regular_nofollow;

pub fn check_bounds(
    copy: &Path,
    max_bytes: u64,
    started: Instant,
    deadline: Duration,
) -> anyhow::Result<()> {
    let journal = sidecar_of(copy, "-journal");
    if !is_absent(&journal) {
        stalagmight_legacy::persistence::journal::check_bounds(
            open_regular_nofollow(&journal)?.0,
            || open_regular_nofollow(copy).map(|(file, _)| file),
            max_bytes,
            started,
            deadline,
        )?;
    }
    let wal = sidecar_of(copy, "-wal");
    if !is_absent(&wal) {
        stalagmight_legacy::persistence::journal::check_wal_bounds(
            open_regular_nofollow(&wal)?.0,
            max_bytes,
            started,
            deadline,
        )?;
    }
    Ok(())
}
