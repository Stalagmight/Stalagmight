//! Rewriting 0.6.0 dive-plan anchors into this build's form: against the
//! migration-time survey (a delete or discard of unsaved edits) or through a
//! resolver over the survey being saved.

use std::cell::OnceCell;

use super::{
    anchor_line_in, locate_in, place_by_neighbours_in, place_key_in, to_anchor, written_by_legacy,
    BaselineView, LegacyLineSnapshot, LegacyParity, LineId, LineView, PersistedDivePlanSnapshot,
    PlanAnchor, Resolver, StationAnchor, StationKey, StoredAnchor,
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
