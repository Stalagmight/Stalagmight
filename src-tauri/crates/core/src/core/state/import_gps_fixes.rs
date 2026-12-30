//! The GPS fixes an imported file sets on its stations: the last step of an
//! import that adds zero datums, inside the same undo entry as the lines.

use std::collections::{HashMap, HashSet};

use super::import_funnel::{ImportOutcome, ImportStep, LineBuilder};
use crate::models::survey::{Project, ZeroDatum};
use crate::models::{ImportGpsFix, LineId, StationId, StationRef};

/// What became of a file's GPS fixes, for the receipt. Each fix counts once,
/// however many stations the file ties it to.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct GpsFixTally {
    /// Fixes set on a station.
    restored: u32,
    /// Of those, the ones the file also ties to another station.
    shared: u32,
    /// Fixes left out because nothing else gives their piece of the survey a
    /// GPS position.
    unplaced: u32,
    /// Fixes left out because their station already has a zero datum.
    taken: u32,
}

/// Why a station cannot take a fix.
#[derive(Clone, Copy)]
enum Refusal {
    Unplaced,
    Taken,
}

/// Set each of `fixes` on the first of its stations that can take it.
///
/// Call after every line is built and before the anchors settle. A piece is
/// placed by its FIRST zero datum in list order, so a fix added to a piece
/// that has none would become its placement and carry the survey off to the
/// fix's GPS - away from the origin the user chose for it. No station of such
/// a piece takes a fix.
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
        let mut refusal = None;
        let mut target = None;
        for at in &fix.stations {
            // A line the project refused is on the receipt already, and what
            // was on it went with it.
            let Some(&line) = created.get(&at.line_index) else {
                continue;
            };
            let Some(station) = builder.built_station(line, at.station_index) else {
                continue;
            };
            if !placed(station) {
                refusal.get_or_insert(Refusal::Unplaced);
            } else if !taken.insert(station) {
                refusal.get_or_insert(Refusal::Taken);
            } else {
                target = Some((station, StationRef::new(line, at.station_index)));
                break;
            }
        }
        let Some((station, slot)) = target else {
            match refusal {
                Some(Refusal::Unplaced) => tally.unplaced = tally.unplaced.saturating_add(1),
                Some(Refusal::Taken) => tally.taken = tally.taken.saturating_add(1),
                None => {}
            }
            continue;
        };
        project.push_datum(ZeroDatum {
            via: Some(slot.line_id),
            ..ZeroDatum::new(station, fix.gps)
        });
        outcome.steps.push(ImportStep::Datum { slot, gps: fix.gps });
        tally.restored = tally.restored.saturating_add(1);
        if fix.tied_elsewhere || fix.stations.len() > 1 {
            tally.shared = tally.shared.saturating_add(1);
        }
    }
    tracing::info!(
        restored = tally.restored,
        shared = tally.shared,
        unplaced = tally.unplaced,
        taken = tally.taken,
        purpose = "restore the GPS fixes of an imported file",
        "Set imported GPS fixes"
    );
    outcome.gps_fixes = tally;
}

impl GpsFixTally {
    /// How many fixes landed, for the receipt; `None` when none did.
    pub(super) fn restored(self) -> Option<u32> {
        (self.restored > 0).then_some(self.restored)
    }

    /// The receipt warnings on the fixes that did not, or not everywhere the
    /// file has them.
    pub(super) fn warnings(self) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.unplaced > 0 {
            let one = self.unplaced == 1;
            warnings.push(format!(
                "{} GPS fix{} in the file {} not restored, because {} part of the survey was \
                 placed at the origin. To keep {}, import the file again with a GPS position \
                 instead",
                self.unplaced,
                plural_es(self.unplaced),
                was_were(self.unplaced),
                if one { "its" } else { "their" },
                if one { "it" } else { "them" }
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
        if self.shared > 0 {
            let one = self.shared == 1;
            warnings.push(format!(
                "The file ties {} GPS fix{} to more than one station; {} restored on one \
                 station only",
                self.shared,
                plural_es(self.shared),
                if one { "it was" } else { "each was" }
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
