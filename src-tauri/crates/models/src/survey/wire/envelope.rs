//! The input of the binary load envelope (`load_project_full_binary`,
//! `crates/core/src/core/load_binary.rs`, decoded by
//! `src/utils/loadProjectBinary.ts`) from the station-graph model.
//!
//! The encoder reads, today: the project header fields, each line's
//! metadata and shots (packed into the per-shot typed arrays), the wire
//! `station_merges` / `zero_datums` / `loop_closures`, `line_offsets`,
//! `station_offsets` and `station_comments_map` (both resolved to slots),
//! the per-slot station list, the stats and the frozen shots. Every one of
//! them is here with the same field names and element types, so the
//! encoder's packing loops are unchanged; the only layout change is that
//! `line_offsets` is gone (plan 9.2), which is a new envelope version (8 ->
//! 9, see docs/survey-model.md, "Wire API").

use crate::{FrozenShotRef, StationRef};

use super::super::{Project, RawPositions};
use super::ProjectStateWire;

/// Everything the load envelope packs (beside the load's own `loading_id`,
/// `is_remote`, warnings and display settings).
#[derive(Debug, Clone)]
pub struct LoadEnvelopeInput {
    /// The header fields and lines (`state.project`), the per-slot raw
    /// stations, the stats and the frozen shots: exactly
    /// `get_project_state`'s payload, so a binary load and a JSON refresh
    /// of one state agree.
    pub state: ProjectStateWire,
    /// `ProjectHeaderBinary.station_offsets`: every legacy hand move on its
    /// slot, lines in list order then chain index.
    pub station_offsets: Vec<(StationRef, (f64, f64, f64))>,
    /// `ProjectHeaderBinary.station_comments_map`: the comment of every slot
    /// whose station has one (a junction's comment on each of its slots),
    /// wire order. The decoder does not read it; the per-slot comment it
    /// reads is `Station::comment`.
    pub station_comments_map: Vec<(StationRef, String)>,
}

impl Project {
    /// The load envelope's input for this state; `include_reference_legs`
    /// is the penetration figure's opt-in, as for
    /// [`Self::project_state_wire`].
    pub fn load_envelope_input(&self, include_reference_legs: bool) -> LoadEnvelopeInput {
        self.load_envelope_input_with(&self.raw_positions(), include_reference_legs)
    }

    /// [`Self::load_envelope_input`] from this state's raw layout `raw` (the
    /// caller memoises it per revision).
    pub fn load_envelope_input_with(
        &self,
        raw: &RawPositions,
        include_reference_legs: bool,
    ) -> LoadEnvelopeInput {
        let aligned = self.closure_alignment(raw);
        let frozen_shots = self.frozen_shots(&aligned);
        let penetration = self.penetration(include_reference_legs);
        self.load_envelope_input_cached(raw, &aligned, frozen_shots, penetration)
    }

    /// [`Self::load_envelope_input`] from precomputed raw layout, closure
    /// alignment, frozen shots, and penetration distance.
    pub fn load_envelope_input_cached(
        &self,
        raw: &RawPositions,
        aligned: &[bool],
        frozen_shots: Vec<FrozenShotRef>,
        penetration_distance: f64,
    ) -> LoadEnvelopeInput {
        let mut station_offsets = Vec::new();
        let mut station_comments_map = Vec::new();
        for line in self.lines() {
            for (index, station) in line.stations().enumerate() {
                let slot = StationRef::new(line.id, index as u32);
                if let Some(&[dx, dy, dz]) = line.hand_moves.get(&station) {
                    station_offsets.push((slot, (dx, dy, dz)));
                }
                if let Some(comment) = self
                    .stations
                    .get(&station)
                    .and_then(|s| s.comment.as_ref())
                    .filter(|c| !c.is_empty())
                {
                    station_comments_map.push((slot, comment.clone()));
                }
            }
        }
        LoadEnvelopeInput {
            state: self.project_state_wire_cached(raw, aligned, frozen_shots, penetration_distance),
            station_offsets,
            station_comments_map,
        }
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test module: known-valid literals")]
mod tests {
    use super::*;
    use crate::survey::{ClosureStrategy, LineMeta, StartAt, ZeroDatum};
    use crate::{GpsCoordinates, ShotData};

    #[test]
    fn load_envelope_input_cached_matches_load_envelope_input_with() {
        let mut project = Project::new("envelope-cached", None);
        let l1 = project
            .add_line(
                LineMeta {
                    name: Some("Main".into()),
                    ..LineMeta::default()
                },
                StartAt::New,
                vec![
                    ShotData {
                        azimuth_in: 0.0,
                        azimuth_out: 0.0,
                        length: 12.5,
                        depth_in: 5.0,
                        depth_out: 5.0,
                        ..ShotData::default()
                    },
                    ShotData {
                        azimuth_in: 90.0,
                        azimuth_out: 90.0,
                        length: 7.5,
                        depth_in: 5.0,
                        depth_out: 6.0,
                        ..ShotData::default()
                    },
                ],
            )
            .unwrap();
        let chain = project.topology().chain(l1).unwrap().to_vec();
        project.push_datum(ZeroDatum {
            via: Some(l1),
            ..ZeroDatum::new(chain[0], GpsCoordinates::new(20.0, -87.0, 0.0).unwrap())
        });
        project.push_closure(chain[0], Some(l1), chain[2], Some(l1), ClosureStrategy::Tie);

        let raw = project.raw_positions();
        let aligned = project.closure_alignment(&raw);
        let frozen = project.frozen_shots(&aligned);
        let penetration = project.penetration(false);

        let via_with = project.load_envelope_input_with(&raw, false);
        let via_cached = project.load_envelope_input_cached(&raw, &aligned, frozen, penetration);

        assert_eq!(via_cached.station_offsets, via_with.station_offsets);
        assert_eq!(
            via_cached.station_comments_map,
            via_with.station_comments_map
        );
        let frozen_pairs = |v: &[FrozenShotRef]| -> Vec<(u32, u32)> {
            v.iter().map(|f| (f.line_id, f.shot_index)).collect()
        };
        assert_eq!(
            frozen_pairs(&via_cached.state.frozen_shots),
            frozen_pairs(&via_with.state.frozen_shots)
        );
        assert_eq!(
            via_cached.state.stats.penetration_distance.to_bits(),
            via_with.state.stats.penetration_distance.to_bits()
        );
        assert_eq!(
            via_cached.state.stations.len(),
            via_with.state.stations.len()
        );
    }
}
