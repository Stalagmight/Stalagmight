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
    let path = sidecar_of(copy, "-journal");
    if is_absent(&path) {
        return Ok(());
    }
    stalagmight_legacy::persistence::journal::check_bounds(
        open_regular_nofollow(&path)?.0,
        || open_regular_nofollow(copy).map(|(file, _)| file),
        max_bytes,
        started,
        deadline,
    )
}
