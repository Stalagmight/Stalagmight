//! Incremental closure archiving for imported loop closures.
//!
//! Maintains the acyclic closure-archive forest and per-component maximum line
//! lengths across an import batch so archiving `C` closures runs in
//! `O(C + L + S)`.

use std::collections::{HashMap, HashSet};

use crate::models::survey::{rule_k_pair, ClosureEnd, ClosureId, Project, RecordIndex};
use crate::models::{LineId, StationId};

use super::import_funnel::{station_label, ImportOutcome};

/// Archive one end of each loop closure this import created, decided in list
/// order once the lines are classified, and record the resulting notes and
/// warnings on `outcome`.
pub(super) fn archive_import_closures(
    project: &mut Project,
    first_new_station: StationId,
    outcome: &mut ImportOutcome,
) {
    if outcome.closure_ids.is_empty() {
        return;
    }
    let made: HashSet<ClosureId> = outcome.closure_ids.iter().copied().collect();
    let initial_shown = project.shown_index();
    let has_preexisting_cycle = initial_shown
        .archived_nodes()
        .any(|node| initial_shown.resolve(node).is_none());
    if has_preexisting_cycle {
        for position in 0..project.closures.len() {
            let closure = project.closures[position];
            if !made.contains(&closure.id) {
                continue;
            }
            let archived = import_closure_keep(project, closure.a, closure.b).map(|keep| {
                if keep == closure.a {
                    ClosureEnd::B
                } else {
                    ClosureEnd::A
                }
            });
            project.closures[position].archived = archived;
        }
    } else {
        // Measure each line once and maintain the acyclic closure-archive
        // forest incrementally so archiving C closures stays O(C + L + S).
        let lengths = project.measured_lengths();
        let topology = project.topology_arc();
        let mut node_max_cache: HashMap<StationId, Option<f64>> = HashMap::new();
        let mut node_max_len = |node: StationId| -> Option<f64> {
            *node_max_cache.entry(node).or_insert_with(|| {
                topology
                    .slots_of(node)
                    .iter()
                    .filter_map(|slot| lengths.get(slot.line_id))
                    .max_by(f64::total_cmp)
            })
        };
        let mut kept_of: HashMap<StationId, StationId> = HashMap::new();
        let mut root_of: HashMap<StationId, StationId> = HashMap::new();
        let mut group_max: HashMap<StationId, Option<f64>> = HashMap::new();
        for closure in &project.closures {
            if let Some((archived, kept)) = closure.archive() {
                kept_of.entry(archived).or_insert(kept);
            }
        }
        for archived in initial_shown.archived_nodes() {
            if let Some(root) = initial_shown.resolve(archived) {
                root_of.insert(archived, root);
                let len = node_max_len(archived);
                let entry = group_max.entry(root).or_insert_with(|| node_max_len(root));
                *entry = max_opt_f64(*entry, len);
            }
        }
        let find_root =
            |root_of: &mut HashMap<StationId, StationId>, start: StationId| -> StationId {
                let mut cur = start;
                while let Some(&next) = root_of.get(&cur) {
                    if next == cur {
                        break;
                    }
                    cur = next;
                }
                let root = cur;
                let mut walk = start;
                while walk != root {
                    let Some(&next) = root_of.get(&walk) else {
                        break;
                    };
                    root_of.insert(walk, root);
                    walk = next;
                }
                root
            };
        for position in 0..project.closures.len() {
            let closure = project.closures[position];
            if !made.contains(&closure.id) {
                continue;
            }
            let (a, b) = (closure.a, closure.b);
            if a == b {
                project.closures[position].archived = None;
                continue;
            }
            let ra = find_root(&mut root_of, a);
            let rb = find_root(&mut root_of, b);
            let len_a = *group_max.entry(ra).or_insert_with(|| node_max_len(ra));
            let len_b = *group_max.entry(rb).or_insert_with(|| node_max_len(rb));
            let first = rule_k_pair((a, len_a), (b, len_b));
            let other = if first == a { b } else { a };
            let chosen = [first, other].into_iter().find(|&keep| {
                let archived = if keep == a { b } else { a };
                !kept_of.contains_key(&archived) && find_root(&mut root_of, keep) != archived
            });
            project.closures[position].archived = chosen.map(|keep| {
                let (archived, end) = if keep == a {
                    (b, ClosureEnd::B)
                } else {
                    (a, ClosureEnd::A)
                };
                kept_of.insert(archived, keep);
                let root_kept = find_root(&mut root_of, keep);
                let len_arch = *group_max
                    .entry(archived)
                    .or_insert_with(|| node_max_len(archived));
                let entry = group_max
                    .entry(root_kept)
                    .or_insert_with(|| node_max_len(root_kept));
                *entry = max_opt_f64(*entry, len_arch);
                root_of.insert(archived, root_kept);
                end
            });
        }
    }
    let unarchived = project.normalise_closure_archives();
    if !unarchived.is_empty() {
        tracing::warn!(
            count = unarchived.len(),
            purpose = "archive one end of each imported loop closure",
            "The closure normalisation dropped imported archives"
        );
    }

    let shown_index = project.shown_index();
    let records = RecordIndex::of(project);
    let mut home_lines: HashMap<StationId, Option<LineId>> = HashMap::new();
    for closure in project.closures.iter().filter(|c| made.contains(&c.id)) {
        let mut line_of = |identity: StationId, end: StationId| {
            let via = if end == closure.a {
                closure.a_via
            } else {
                closure.b_via
            };
            (*home_lines
                .entry(identity)
                .or_insert_with(|| records.home_line(project, identity)))
            .or(via)
        };
        let Some((archived, kept)) = closure.archive() else {
            let mut end = |node: StationId| {
                let shown = shown_index.shown(node);
                let name = project.stations.get(&shown).map_or("", |s| s.name.as_str());
                station_label(project, line_of(shown, node), name)
            };
            outcome.identity_notes.push(format!(
                "Loop closure between \"{}\" and \"{}\" shows both names: neither end can be \
                 shown as the other",
                end(closure.a),
                end(closure.b)
            ));
            continue;
        };
        let own = project.station(archived);
        let hidden = station_label(
            project,
            line_of(archived, archived),
            own.map_or("", |s| s.name.as_str()),
        );
        let shown_id = shown_index.shown(kept);
        let shown_station = project.stations.get(&shown_id);
        let shown = station_label(
            project,
            line_of(shown_id, kept),
            shown_station.map_or("", |s| s.name.as_str()),
        );
        let own_comment = own
            .and_then(|s| s.comment.as_deref())
            .filter(|c| !c.is_empty());
        let kept_comment = shown_station
            .and_then(|s| s.comment.as_deref())
            .filter(|c| !c.is_empty());
        let comment_hidden = own_comment.is_some_and(|c| kept_comment != Some(c));
        let (and_comment, back) = if comment_hidden {
            (", and its comment is hidden", " and comment")
        } else {
            ("", "")
        };
        if archived < first_new_station {
            outcome.identity_warnings.push(format!(
                "Loop closure: station \"{hidden}\", already in the project, is now shown as \
                 \"{shown}\"{and_comment}: Remove Closure brings its name{back} back"
            ));
        } else {
            outcome.identity_notes.push(format!(
                "Loop closure: station \"{hidden}\" is shown as \"{shown}\"{and_comment}: Remove \
                 Closure brings its own name{back} back"
            ));
        }
    }
}

fn import_closure_keep(project: &Project, a: StationId, b: StationId) -> Option<StationId> {
    let first = project.rule_k_nodes(&[a, b])?;
    let other = if first == a { b } else { a };
    [first, other]
        .into_iter()
        .find(|&keep| project.closure_keep_allowed(a, b, keep))
}

fn max_opt_f64(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if x.total_cmp(&y).is_ge() { x } else { y }),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::survey::{ClosureStrategy, Line, LoopClosure, Shot, Station};
    use crate::models::{ShotKind, SurveyDirection};

    fn make_line(id: LineId, start: StationId, end: StationId, length: f64) -> Line {
        Line {
            id,
            name: Some(format!("L{id}")),
            color: "#ffffff".into(),
            direction: SurveyDirection::In,
            quality: 1.0,
            azimuth_reference: None,
            section_id: None,
            legacy_surveyor: None,
            legacy_date: None,
            start,
            hand_moves: std::collections::BTreeMap::new(),
            next_shot_id: 2,
            shots: vec![Shot {
                id: id * 100_000 + 1,
                uuid: format!("uuid-{id}-1"),
                to: end,
                azimuth_in: 0.0,
                azimuth_out: 180.0,
                length,
                depth_in: 0.0,
                depth_out: 0.0,
                pitch_in: None,
                pitch_out: None,
                left: None,
                right: None,
                up: None,
                down: None,
                comment: None,
                kind: ShotKind::default(),
                marker_index: None,
                temperature: None,
                credit: None,
            }],
        }
    }

    fn make_project_with_lines(lengths: &[f64]) -> (Project, Vec<StationId>) {
        let mut p = Project::new("ArchiveTest", None);
        let mut ends = Vec::new();
        for (idx, &len) in lengths.iter().enumerate() {
            let lid = u32::try_from(idx + 1).unwrap_or(u32::MAX);
            let s0 = u32::try_from(idx * 2 + 1).unwrap_or(u32::MAX);
            let s1 = u32::try_from(idx * 2 + 2).unwrap_or(u32::MAX);
            p.stations.insert(s0, Station::new(s0, format!("{lid}a")));
            p.stations.insert(s1, Station::new(s1, format!("{lid}b")));
            p.lines_mut().push(make_line(lid, s0, s1, len));
            ends.push(s1);
        }
        (p, ends)
    }

    fn reference_archive(project: &mut Project, made: &[ClosureId]) {
        let set: HashSet<ClosureId> = made.iter().copied().collect();
        for pos in 0..project.closures.len() {
            let c = project.closures[pos];
            if !set.contains(&c.id) {
                continue;
            }
            project.closures[pos].archived = import_closure_keep(project, c.a, c.b).map(|keep| {
                if keep == c.a {
                    ClosureEnd::B
                } else {
                    ClosureEnd::A
                }
            });
        }
        project.normalise_closure_archives();
    }

    #[test]
    fn incremental_archiving_matches_reference_on_chains_ties_and_cycles() {
        let (mut fast, ends) = make_project_with_lines(&[100.0, 20.0, 50.0, 50.0]);
        let closures = [
            (1_u64, ends[0], ends[1]),
            (2_u64, ends[1], ends[2]),
            (3_u64, ends[2], ends[3]),
            (4_u64, ends[0], ends[3]),
            (5_u64, ends[0], ends[0]),
        ];
        let mut made = Vec::new();
        for (id, a, b) in closures {
            fast.closures.push(LoopClosure {
                id,
                a,
                a_via: None,
                b,
                b_via: None,
                strategy: ClosureStrategy::Batch,
                archived: None,
            });
            made.push(id);
        }
        let mut slow = fast.clone();

        let mut outcome = ImportOutcome {
            closure_ids: made.clone(),
            ..ImportOutcome::default()
        };
        archive_import_closures(&mut fast, 1, &mut outcome);
        reference_archive(&mut slow, &made);

        assert_eq!(
            fast.closures.iter().map(|c| c.archived).collect::<Vec<_>>(),
            slow.closures.iter().map(|c| c.archived).collect::<Vec<_>>(),
        );
        assert_eq!(fast.closures[0].archived, Some(ClosureEnd::B));
        assert_eq!(fast.closures[1].archived, Some(ClosureEnd::B));
        assert_eq!(fast.closures[3].archived, None);
        assert_eq!(fast.closures[4].archived, None);
    }

    #[test]
    fn preexisting_archive_cycle_falls_back_to_reference() {
        let (mut fast, ends) = make_project_with_lines(&[10.0, 20.0, 30.0]);
        fast.closures.push(LoopClosure {
            id: 1,
            a: ends[0],
            a_via: None,
            b: ends[1],
            b_via: None,
            strategy: ClosureStrategy::Batch,
            archived: Some(ClosureEnd::B),
        });
        fast.closures.push(LoopClosure {
            id: 2,
            a: ends[1],
            a_via: None,
            b: ends[0],
            b_via: None,
            strategy: ClosureStrategy::Batch,
            archived: Some(ClosureEnd::B),
        });
        fast.closures.push(LoopClosure {
            id: 3,
            a: ends[1],
            a_via: None,
            b: ends[2],
            b_via: None,
            strategy: ClosureStrategy::Batch,
            archived: None,
        });
        let mut slow = fast.clone();
        let mut outcome = ImportOutcome {
            closure_ids: vec![3],
            ..ImportOutcome::default()
        };
        archive_import_closures(&mut fast, 1, &mut outcome);
        reference_archive(&mut slow, &[3]);

        assert_eq!(
            fast.closures.iter().map(|c| c.archived).collect::<Vec<_>>(),
            slow.closures.iter().map(|c| c.archived).collect::<Vec<_>>(),
        );
    }
}
