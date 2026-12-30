//! The GPS fixes an imported file sets on its stations (#765): the last step of
//! an import that adds zero datums, inside the same undo entry as the lines.

use std::collections::{HashMap, HashSet};

use super::import_funnel::{ImportOutcome, ImportStep, LineBuilder};
use crate::models::survey::{Project, ZeroDatum};
use crate::models::{ImportGpsFix, LineId, StationId, StationRef};

/// What became of a file's GPS fixes, for the receipt.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct GpsFixTally {
    /// Fixes set on their station.
    restored: u32,
    /// Fixes left out because nothing else gives their piece of the survey a
    /// GPS position.
    unplaced: u32,
    /// Fixes left out because their station already has a zero datum.
    taken: u32,
}

/// Set `fixes` on the stations of the lines just built.
///
/// Call after every line is built and before the anchors settle. A piece is
/// placed by its FIRST zero datum in list order, so a fix added to a piece
/// that has none would become its placement and carry the survey off to the
/// fix's GPS - away from the origin the user chose for it. Such a fix is left
/// out and counted instead.
pub(super) fn restore_gps_fixes(
    project: &mut Project,
    fixes: &[ImportGpsFix],
    builder: &LineBuilder,
    created: &HashMap<u32, LineId>,
    outcome: &mut ImportOutcome,
) {
    if fixes.is_empty() {
        return;
    }
    let topology = project.topology_arc();
    let placement = project.placement_datums();
    let placed = |station: StationId| {
        topology
            .component_of(station)
            .and_then(|c| placement.get(c).copied().flatten())
            .is_some()
    };
    let mut taken: HashSet<StationId> = project.datums.iter().map(|d| d.station).collect();
    let mut tally = GpsFixTally::default();
    for fix in fixes {
        // A line the project refused is on the receipt already, and what was
        // on it went with it.
        let Some(&line) = created.get(&fix.line_index) else {
            continue;
        };
        let Some(station) = builder.built_station(line, fix.station_index) else {
            continue;
        };
        if !placed(station) {
            tally.unplaced = tally.unplaced.saturating_add(1);
            continue;
        }
        if !taken.insert(station) {
            tally.taken = tally.taken.saturating_add(1);
            continue;
        }
        project.push_datum(ZeroDatum {
            via: Some(line),
            ..ZeroDatum::new(station, fix.gps)
        });
        outcome.steps.push(ImportStep::Datum {
            slot: StationRef::new(line, fix.station_index),
            gps: fix.gps,
        });
        tally.restored = tally.restored.saturating_add(1);
    }
    tracing::info!(
        restored = tally.restored,
        unplaced = tally.unplaced,
        taken = tally.taken,
        purpose = "restore the GPS fixes of an imported file (#765)",
        "Set imported GPS fixes"
    );
    outcome.gps_fixes = tally;
}

impl GpsFixTally {
    /// The receipt note on the fixes that landed.
    pub(super) fn note(self) -> Option<String> {
        (self.restored > 0).then(|| {
            format!(
                "{} GPS fix{} restored from the file",
                self.restored,
                plural_es(self.restored)
            )
        })
    }

    /// The receipt warnings on the fixes that did not.
    pub(super) fn warnings(self) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.unplaced > 0 {
            warnings.push(format!(
                "{} GPS fix{} in the file {} not restored, because the survey around {} was \
                 placed at the origin. To keep GPS fixes, import the file again and give the \
                 survey a GPS position",
                self.unplaced,
                plural_es(self.unplaced),
                was_were(self.unplaced),
                if self.unplaced == 1 { "it" } else { "them" }
            ));
        }
        if self.taken > 0 {
            warnings.push(format!(
                "{} GPS fix{} in the file {} not restored: the station already has a zero datum",
                self.taken,
                plural_es(self.taken),
                was_were(self.taken)
            ));
        }
        warnings
    }
}

fn plural_es(count: u32) -> &'static str {
    if count == 1 {
        ""
    } else {
        "es"
    }
}

fn was_were(count: u32) -> &'static str {
    if count == 1 {
        "was"
    } else {
        "were"
    }
}
