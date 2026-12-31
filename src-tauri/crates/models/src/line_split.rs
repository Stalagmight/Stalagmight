//! Arguments for Split Line Here (#335): where to cut a line, and the
//! names and colours of the two halves (which share the split station).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ShotId;

/// Where Split Line Here cuts a line.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SplitAt {
    /// At an existing mid-line station (not the first or last).
    Station { station_index: u32 },
    /// At a point `distance` metres along a shot. A station is inserted there
    /// first; within `MIN_SPLIT_CHILD_LENGTH_M` of either end the cut snaps to
    /// that end's station instead.
    Shot { shot_id: ShotId, distance: f64 },
}

/// The choices the Split Line Here dialog sends. The halves share the split
/// station, so its name, comment and datums stay on that one station: there
/// is no side to choose.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SplitLineOptions {
    pub name_a: String,
    pub name_b: String,
    /// `#rrggbb`.
    pub color_a: String,
    /// `#rrggbb`.
    pub color_b: String,
}

/// Minimum length (meters) either child of a split may end up with (issue
/// #59). A split is only accepted when both `distance` and
/// `shot.length - distance` are at least this floor, so a shot must be at
/// least `2 * MIN_SPLIT_CHILD_LENGTH_M` long to be splittable at all. Mirrored
/// on the frontend in `src/utils/shotSplit.ts`.
pub const MIN_SPLIT_CHILD_LENGTH_M: f64 = 0.01;
