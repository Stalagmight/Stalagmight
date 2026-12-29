//! Incremental closure archiving for imported loop closures (RS 9).
//!
//! Extracted from `import_funnel.rs` to keep the import funnel within the
//! Rust production file-size budget while avoiding per-closure `ShownIndex`
//! and line-length rebuilds (`O(C^2 log C)` -> `O(C + L + S)`).

use std::collections::{HashMap, HashSet};

use crate::models::survey::{rule_k_pair, ClosureEnd, ClosureId, Project, RecordIndex};
use crate::models::{LineId, StationId};

use super::import_funnel::{station_label, ImportOutcome};

/// Archive one end of each loop closure this import created (RS 9), decided in
/// list order once the lines are classified, and record the resulting notes and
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
        // forest incrementally so archiving C closures is O(C + L + S) instead
        // of rebuilding ShownIndex and re-summing line lengths per closure.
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
            purpose = "archive one end of each imported loop closure (RS 9)",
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
