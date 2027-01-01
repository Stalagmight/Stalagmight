//! Rewriting 0.6.0 dive-plan anchors into this build's form: against the
//! migration-time survey (a delete or discard of unsaved edits) or through a
//! resolver over the survey being saved.

use std::cell::OnceCell;
use std::path::Path;

use super::{
    anchor_line_in, locate_in, place_by_neighbours_in, place_key_in, plans_not_opened, to_anchor,
    written_by_legacy, BaselineView, CachePlanError, LegacyLineSnapshot, LegacyParity, LineId,
    LineView, PersistedDivePlanSnapshot, PlanAnchor, PlanOwner, PlanUpgrade, PlnxContext,
    PlnxStore, Project, Resolver, StationAnchor, StationKey, StationRef, StoredAnchor,
};

fn place_in_view(
    view: &impl LineView,
    legacy: Option<&LegacyParity>,
    stored: &StoredAnchor,
) -> Option<(LineId, usize)> {
    match stored {
        StoredAnchor::Pair(anchor) => {
            let a = anchor
                .a
                .as_deref()
                .and_then(|u| locate_in(view, legacy, anchor.line_id, u));
            let b = anchor
                .b
                .as_deref()
                .and_then(|u| locate_in(view, legacy, anchor.line_id, u));
            let line_id = anchor_line_in(view, anchor, a, b)?;
            place_by_neighbours_in(view, legacy, anchor, line_id, a, b)
        }
        StoredAnchor::Legacy(key) => place_key_in(view, legacy, key),
    }
}

pub(super) fn baseline_anchor_for(
    view: &BaselineView<'_, '_>,
    lines: &[LegacyLineSnapshot],
    legacy: Option<&LegacyParity>,
    stored: &StoredAnchor,
) -> Option<PlanAnchor> {
    let (base_line_id, base_index) = place_in_view(view, legacy, stored)?;
    let line = lines.iter().find(|l| l.id == base_line_id)?;
    let station = if base_index == 0 {
        line.start
    } else {
        line.shots.get(base_index - 1)?.to
    };
    let before = base_index.checked_sub(1).and_then(|p| line.shots.get(p));
    let after = line.shots.get(base_index);
    let terminal_shot_length_bits = match (before, after) {
        (Some(shot), None) | (None, Some(shot)) => Some(shot.length_bits),
        _ => None,
    };
    Some(PlanAnchor {
        line_id: base_line_id,
        a: before.map(|s| s.uuid.clone()),
        b: after.map(|s| s.uuid.clone()),
        after_a: true,
        parity: false,
        parity_b: None,
        terminal_shot_length_bits,
        station: Some(station),
    })
}

fn rewrite_unresolved_legacy_anchor(
    anchor: &mut StoredAnchor,
    legacy: &LegacyParity,
    no_parity_places: impl Fn(&StoredAnchor) -> bool,
) {
    match anchor {
        StoredAnchor::Legacy(key) => {
            match &mut key.anchor {
                StationAnchor::AfterShot(stored_uuid) => {
                    if let Some(reminted) = legacy
                        .renamed_shot_uuids
                        .get(&(key.line_id, stored_uuid.clone()))
                    {
                        *stored_uuid = reminted.clone();
                    }
                }
                StationAnchor::LineStart | StationAnchor::Index(_)
                    if legacy.rebased_lines.contains_key(&key.line_id)
                        || legacy.synthetic_piece_ids.contains(&key.line_id) =>
                {
                    key.anchor = StationAnchor::Index(u32::MAX);
                }
                _ => {}
            }
            if no_parity_places(&StoredAnchor::Legacy(key.clone())) {
                key.anchor = StationAnchor::Index(u32::MAX);
            }
        }
        StoredAnchor::Pair(pair) => {
            for slot in [&mut pair.a, &mut pair.b] {
                if let Some(stored_uuid) = slot.as_mut() {
                    if let Some(reminted) = legacy
                        .renamed_shot_uuids
                        .get(&(pair.line_id, stored_uuid.clone()))
                    {
                        *stored_uuid = reminted.clone();
                    }
                }
            }
            let parity_dependent = pair.parity
                || pair.parity_b == Some(true)
                || legacy.reversed_lines.contains(&pair.line_id)
                || (pair.a.is_none()
                    && pair.b.is_none()
                    && (legacy.rebased_lines.contains_key(&pair.line_id)
                        || legacy.synthetic_piece_ids.contains(&pair.line_id)))
                || [pair.a.as_deref(), pair.b.as_deref()]
                    .into_iter()
                    .flatten()
                    .any(|u| legacy.counter_parity_shots.contains(u));
            if parity_dependent || no_parity_places(&StoredAnchor::Pair(pair.clone())) {
                *anchor = StoredAnchor::Legacy(StationKey::positional(pair.line_id, u32::MAX));
            }
        }
    }
}

pub(super) fn upgrade_snapshot_on_baseline(
    lines: &[LegacyLineSnapshot],
    legacy: &LegacyParity,
    id: i64,
    json: &str,
) -> anyhow::Result<Option<String>> {
    let mut persisted: PersistedDivePlanSnapshot =
        match crate::models::disk_names::from_disk_str(json) {
            Ok(p) => p,
            Err(e) => {
                tracing::warn!(plan = id, error = %e, "an unreadable dive plan was not upgraded");
                return Ok(None);
            }
        };
    if !persisted.anchors().any(written_by_legacy) {
        return Ok(None);
    }
    let shots = OnceCell::new();
    let view = BaselineView {
        lines,
        shots: &shots,
    };
    let renew = |anchor: &mut StoredAnchor| {
        if !written_by_legacy(anchor) {
            return;
        }
        if let Some(fresh) = baseline_anchor_for(&view, lines, Some(legacy), anchor) {
            *anchor = StoredAnchor::Pair(fresh);
            return;
        }
        rewrite_unresolved_legacy_anchor(anchor, legacy, |a| {
            place_in_view(&view, None, a).is_some()
        });
    };
    persisted.origin.iter_mut().for_each(renew);
    persisted.endpoint.iter_mut().for_each(renew);
    persisted.waypoints.iter_mut().for_each(renew);
    persisted
        .stage_drop_overrides
        .iter_mut()
        .flatten()
        .for_each(renew);
    persisted
        .marked_points
        .iter_mut()
        .for_each(|m| renew(&mut m.station));
    Ok(Some(crate::models::disk_names::to_disk_string(&persisted)?))
}

/// `p` with every 0.6.0 anchor that places (through `r`) replaced by the anchor of its
/// station, and unresolved legacy anchors rewritten so clearing `legacy_parity` cannot
/// silently rebind them to an unrelated shot or rebased station.
pub(super) fn reanchor_legacy(
    r: &Resolver<'_>,
    mut p: PersistedDivePlanSnapshot,
) -> PersistedDivePlanSnapshot {
    let no_parity = Resolver::new(r.project, None);
    let renew = |anchor: &mut StoredAnchor| {
        if !written_by_legacy(anchor) {
            return;
        }
        if let Some(fresh) = r.place(anchor).and_then(|s| to_anchor(r.project, Some(s))) {
            *anchor = fresh;
            return;
        }
        if let Some(legacy) = r.legacy {
            rewrite_unresolved_legacy_anchor(anchor, legacy, |a| no_parity.place(a).is_some());
        }
    };
    p.origin.iter_mut().for_each(renew);
    p.endpoint.iter_mut().for_each(renew);
    p.waypoints.iter_mut().for_each(renew);
    p.stage_drop_overrides.iter_mut().flatten().for_each(renew);
    p.marked_points
        .iter_mut()
        .for_each(|m| renew(&mut m.station));
    p
}

/// Reconcile a station-bearing anchor against its neighbouring shot UUIDs when
/// an independent legacy remigration cannot guarantee station-ID continuity.
fn reconcile_station_anchor(r: &Resolver<'_>, anchor: &mut StoredAnchor) -> bool {
    let StoredAnchor::Pair(pair) = anchor else {
        return false;
    };
    let placed = if pair.a.is_some() || pair.b.is_some() {
        let a = pair.a.as_deref().and_then(|u| r.locate(pair.line_id, u));
        let b = pair.b.as_deref().and_then(|u| r.locate(pair.line_id, u));
        anchor_line_in(r.project, pair, a, b)
            .and_then(|line| place_by_neighbours_in(r.project, r.legacy, pair, line, a, b))
            .and_then(|(line, idx)| Some(StationRef::new(line, u32::try_from(idx).ok()?)))
    } else if r
        .project
        .line(pair.line_id)
        .is_some_and(|line| line.shots.is_empty())
    {
        Some(StationRef::new(pair.line_id, 0))
    } else {
        None
    };
    if let Some(fresh) = placed.and_then(|slot| to_anchor(r.project, Some(slot))) {
        if *anchor != fresh {
            *anchor = fresh;
            return true;
        }
        return false;
    }
    if pair.station.take().is_some() {
        return true;
    }
    false
}

/// Upgrade a plan row during a cache install, reconciling both legacy anchors
/// and station-bearing anchors when migration lacks station-ID continuity.
pub(super) fn upgrade_snapshot_for_cache(
    resolver: &Resolver<'_>,
    reconcile_station_anchors: bool,
    id: i64,
    json: &str,
) -> anyhow::Result<Option<String>> {
    let mut persisted: PersistedDivePlanSnapshot =
        match crate::models::disk_names::from_disk_str(json) {
            Ok(p) => p,
            Err(e) => {
                tracing::warn!(plan = id, error = %e, "an unreadable dive plan was not upgraded");
                return Ok(None);
            }
        };
    if !reconcile_station_anchors {
        if !persisted.anchors().any(written_by_legacy) {
            return Ok(None);
        }
        let upgraded = reanchor_legacy(resolver, persisted);
        return Ok(Some(crate::models::disk_names::to_disk_string(&upgraded)?));
    }
    let no_parity = Resolver::new(resolver.project, None);
    let mut changed = false;
    let mut renew = |anchor: &mut StoredAnchor| {
        if written_by_legacy(anchor) {
            changed = true;
            if let Some(fresh) = resolver
                .place(anchor)
                .and_then(|s| to_anchor(resolver.project, Some(s)))
            {
                *anchor = fresh;
                return;
            }
            if let Some(legacy) = resolver.legacy {
                rewrite_unresolved_legacy_anchor(anchor, legacy, |a| no_parity.place(a).is_some());
            }
            return;
        }
        if reconcile_station_anchor(resolver, anchor) {
            changed = true;
        }
    };
    persisted.origin.iter_mut().for_each(&mut renew);
    persisted.endpoint.iter_mut().for_each(&mut renew);
    persisted.waypoints.iter_mut().for_each(&mut renew);
    persisted
        .stage_drop_overrides
        .iter_mut()
        .flatten()
        .for_each(&mut renew);
    persisted
        .marked_points
        .iter_mut()
        .for_each(|m| renew(&mut m.station));
    if !changed {
        return Ok(None);
    }
    Ok(Some(crate::models::disk_names::to_disk_string(&persisted)?))
}

/// Set aside an adjacent `.plnx` on a non-lineage cache replacement whenever
/// timestamp-only matching would let the unrelated incoming project claim it.
pub(in crate::core::state) fn back_up_timestamp_matching_cache_plans(
    stalx: &Path,
    incoming: &Project,
) -> Result<Option<PlanUpgrade>, CachePlanError> {
    let path = PlnxContext::path_beside(stalx);
    let incoming_owner = PlanOwner::of(incoming);
    let stored = PlnxStore::probe_owner(&path).map_err(|e| {
        CachePlanError::Unreadable(plans_not_opened(&path, "Could not inspect dive plans", &e))
    })?;
    let Some(stored) = stored else {
        return Ok(None);
    };
    let timestamp_only_match = (stored.project_id.is_none() || incoming_owner.project_id.is_none())
        && stored.matches(&incoming_owner);
    if !timestamp_only_match {
        return Ok(None);
    }
    let backup = PlnxStore::move_owned_to_backup(&path, &incoming_owner).map_err(|e| {
        CachePlanError::UpgradeFailed(plans_not_opened(&path, "Could not back up dive plans", &e))
    })?;
    Ok(backup.map(|saved| PlanUpgrade::from_backup(path, saved)))
}
