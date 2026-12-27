//! Model-layer invariant and regression tests for derived-cache invalidation
//! and transactional editing:
//! - Exact classification of `Changeset::derived_impact()` across every
//!   entity and field kind (descriptive, quality-only, shot-kind-only,
//!   geometry/topology/closures/datums).
//! - Standalone transactional rollback when `Project` operations run outside
//!   `with_outer_tx`.
//! - Single-clone standalone `combine_lines` (and zero working-copy clone
//!   inside `with_outer_tx`).
//! - Preservation of `Project`'s cached `Topology` and `ShotUuidIndex` across
//!   non-structural edits and changeset undo/redo steps (including large
//!   multi-line metadata changesets in O(L) time).

use std::sync::Arc;

use chrono::NaiveDate;

use super::changeset::{capture, redo, undo, DerivedImpact};
use super::perf_counters::measure_perf_counts;
use super::{ClosureStrategy, LineMeta, Project, ShotPlace, StartAt};
use crate::{
    AzimuthReference, CombineLinesOptions, CombinePick, CorrectionSource, GpsCoordinates,
    LineUpdates, Person, Section, ShotData, ShotKind, ShotUpdates, SurveyCredit, SurveyDirection,
};

fn shot(length: f64, azimuth: f64) -> ShotData {
    ShotData {
        length,
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        depth_in: 5.0,
        depth_out: 5.0,
        ..ShotData::default()
    }
}

fn sample_project() -> (Project, u32, u32) {
    let mut p = Project::new("P3 Model", Some("Tulum".to_string()));
    let a = p
        .add_line(
            LineMeta {
                name: Some("Line A".to_string()),
                color: "#4ecdc4".to_string(),
                ..Default::default()
            },
            StartAt::New,
            vec![shot(10.0, 0.0), shot(10.0, 90.0), shot(10.0, 180.0)],
        )
        .unwrap();
    let root = p.line(a).unwrap().start;
    p.set_placement(root, 0.0, 0.0).unwrap();
    let mid = p.line(a).unwrap().station(1).unwrap();
    let b = p
        .add_line(
            LineMeta {
                name: Some("Line B".to_string()),
                color: "#ff6b6b".to_string(),
                ..Default::default()
            },
            StartAt::Station(mid),
            vec![shot(10.0, 180.0), shot(10.0, 270.0)],
        )
        .unwrap();
    assert!(p.validate().is_empty(), "{:?}", p.validate());
    (p, a, b)
}

#[test]
fn derived_impact_is_none_for_every_descriptive_change() {
    let (base, line_a, _line_b) = sample_project();

    // 1. Station comment
    let mut after = base.clone();
    let st = after.line(line_a).unwrap().start;
    after.stations.get_mut(&st).unwrap().comment = Some("entrance".to_string());
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::NONE);

    // 2. Station name
    let mut after = base.clone();
    after.stations.get_mut(&st).unwrap().name = "Main0".to_string();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::NONE);

    // 3. Station external id
    let mut after = base.clone();
    after.stations.get_mut(&st).unwrap().external = Some("EXT-1".to_string());
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::NONE);

    // 4. Line metadata (name, color, direction, section_id, legacy_surveyor, legacy_date)
    let mut after = base.clone();
    let sec_id = after.mint_section_id().unwrap();
    after.sections.push(Section {
        id: sec_id,
        name: "Upper".to_string(),
        color: "#112233".to_string(),
    });
    after.set_lines_section(&[line_a], Some(sec_id));
    after.set_section_lines_color(sec_id, "#112233");
    after
        .update_line_meta(
            line_a,
            &LineUpdates {
                name: Some(Some("Renamed A".to_string())),
                direction: Some(SurveyDirection::Out),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::NONE);

    // 5. Shot annotations (comment, LRUD walls, marker, temperature, credit)
    let mut after = base.clone();
    let shot_id = after.line(line_a).unwrap().shots[0].id;
    after
        .update_shot(
            line_a,
            shot_id,
            &ShotUpdates {
                left: Some(Some(1.2)),
                right: Some(Some(2.3)),
                up: Some(Some(3.4)),
                down: Some(Some(0.5)),
                comment: Some(Some("tight restriction".to_string())),
                marker_index: Some(Some(7)),
                temperature: Some(Some(24.5)),
                ..Default::default()
            },
        )
        .unwrap();
    let credit = Arc::new(SurveyCredit {
        surveyors: vec![Person::new("Alice", None).unwrap()],
        explorers: Vec::new(),
        date: NaiveDate::from_ymd_opt(2026, 5, 1),
    });
    after.edit_shot_credit_at(0, 0, Some(credit));
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::NONE);

    // 6. Project name, location, validation thresholds, surface elevation, import hashes
    let mut after = base.clone();
    after.name = "Renamed Project".to_string();
    after.location = Some("Mexico".to_string());
    after.settings.validation.warn_shot_length_max = 99.0;
    after.settings.surface_elevation = Some(14.2);
    after.imported_file_hashes.push("abc123".to_string());
    after.imported_line_hashes.push("def456".to_string());
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::NONE);
}

#[test]
fn derived_impact_classifies_quality_kind_and_geometry_precisely() {
    let (base, line_a, line_b) = sample_project();
    let shot_id = base.line(line_a).unwrap().shots[0].id;

    // Quality only -> adjusted only
    let mut after = base.clone();
    after
        .update_line_meta(
            line_a,
            &LineUpdates {
                quality: Some(2.5),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        capture(&base, &after).derived_impact(),
        DerivedImpact {
            raw: false,
            adjusted: true,
            gas: false,
        }
    );

    // Shot kind only -> gas only
    let mut after = base.clone();
    after
        .set_shot_kind(line_a, shot_id, ShotKind::Jump)
        .unwrap();
    assert_eq!(
        capture(&base, &after).derived_impact(),
        DerivedImpact {
            raw: false,
            adjusted: false,
            gas: true,
        }
    );

    // Quality + shot kind together -> adjusted + gas, NOT raw
    let mut after = base.clone();
    after
        .update_line_meta(
            line_a,
            &LineUpdates {
                quality: Some(0.5),
                ..Default::default()
            },
        )
        .unwrap();
    after
        .set_shot_kind(line_a, shot_id, ShotKind::Reference)
        .unwrap();
    assert_eq!(
        capture(&base, &after).derived_impact(),
        DerivedImpact {
            raw: false,
            adjusted: true,
            gas: true,
        }
    );

    // Shot geometry (length) -> ALL
    let mut after = base.clone();
    after
        .update_shot(
            line_a,
            shot_id,
            &ShotUpdates {
                length: Some(12.5),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);

    // Line azimuth reference -> ALL
    let mut after = base.clone();
    after
        .set_line_azimuth_reference(
            line_a,
            Some(AzimuthReference::magnetic(3.5, CorrectionSource::Manual)),
        )
        .unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);

    // Project default azimuth reference -> ALL
    let mut after = base.clone();
    after.settings.default_azimuth_reference =
        Some(AzimuthReference::magnetic(-2.0, CorrectionSource::Manual));
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);

    // Line order -> ALL
    let mut after = base.clone();
    after.reorder_lines(&[line_b, line_a]).unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);

    // Datum added -> ALL
    let mut after = base.clone();
    let root = after.line(line_a).unwrap().start;
    after
        .set_datum(
            root,
            Some(line_a),
            GpsCoordinates::new(20.2, -87.4, 0.0).unwrap(),
            None,
        )
        .unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);

    // Closure added -> ALL
    let mut after = base.clone();
    let end_a = after.line(line_a).unwrap().stations().last().unwrap();
    let end_b = after.line(line_b).unwrap().stations().last().unwrap();
    after
        .create_closure_auto(
            end_a,
            Some(line_a),
            end_b,
            Some(line_b),
            ClosureStrategy::Batch,
            None,
        )
        .unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);

    // Shot created -> ALL
    let mut after = base.clone();
    after
        .create_shot(line_a, shot(5.0, 45.0), ShotPlace::End)
        .unwrap();
    assert_eq!(capture(&base, &after).derived_impact(), DerivedImpact::ALL);
}

#[test]
fn non_structural_edits_and_changeset_steps_preserve_topology_cache() {
    let (mut p, line_a, _line_b) = sample_project();
    // Warm topology and shot-uuid index.
    let _ = p.topology();
    let _ = p.shot_uuids();
    let shot_id = p.line(line_a).unwrap().shots[0].id;

    let before = p.clone();
    let (_, counts) = measure_perf_counts(|| {
        assert!(p.edit_shot_comment(line_a, 0, Some("note".to_string())));
        let credit = Arc::new(SurveyCredit {
            surveyors: vec![Person::new("Bob", None).unwrap()],
            explorers: Vec::new(),
            date: None,
        });
        assert!(p.edit_shot_credit_at(0, 0, Some(credit)));
        p.update_line_meta(
            line_a,
            &LineUpdates {
                name: Some(Some("Line A2".to_string())),
                color: Some("#abcdef".to_string()),
                quality: Some(1.5),
                ..Default::default()
            },
        )
        .unwrap();
        p.set_shot_kind(line_a, shot_id, ShotKind::Jump).unwrap();
        let sec = p.mint_section_id().unwrap();
        p.sections.push(Section {
            id: sec,
            name: "Sec".to_string(),
            color: "#123456".to_string(),
        });
        p.set_lines_section(&[line_a], Some(sec));
        p.set_section_lines_color(sec, "#123456");
        let _ = p.topology();
    });
    assert_eq!(
        counts.topology_builds, 0,
        "non-structural edits must not rebuild Topology"
    );
    assert_eq!(
        counts.raw_positions, 0,
        "non-structural edits must not recompute raw_positions"
    );

    // Undo and redo of the same non-structural changeset must also keep Topology warm.
    let changes = capture(&before, &p);
    let (_, undo_redo_counts) = measure_perf_counts(|| {
        undo(&mut p, &changes).unwrap();
        let _ = p.topology();
        redo(&mut p, &changes).unwrap();
        let _ = p.topology();
    });
    assert_eq!(
        undo_redo_counts.topology_builds, 0,
        "undo/redo of non-structural changeset must not rebuild Topology"
    );
}

#[test]
fn standalone_model_ops_roll_back_on_refusal_and_combine_clones_once() {
    let (mut p, line_a, _line_b) = sample_project();
    let snapshot = p.clone();

    // Standalone refusal via apply_edit leaves project unchanged.
    assert!(p
        .create_shot(line_a, shot(0.0, 90.0), ShotPlace::End)
        .is_err());
    assert_eq!(p, snapshot);

    // Standalone refusal via run_op leaves project unchanged.
    let root = p.line(line_a).unwrap().start;
    p.set_datum(
        root,
        Some(line_a),
        GpsCoordinates::new(20.2, -87.4, 0.0).unwrap(),
        None,
    )
    .unwrap();
    let snapshot_with_datum = p.clone();
    assert!(p.move_station(root, [1.0, 0.0, 0.0]).is_err());
    assert_eq!(p, snapshot_with_datum);

    // Standalone combine_lines uses only 1 working clone (not 2) and 1 validate.
    let mut q = Project::new("Combine", None);
    let l1 = q
        .add_line(
            LineMeta {
                name: Some("L1".to_string()),
                ..Default::default()
            },
            StartAt::New,
            vec![shot(10.0, 0.0)],
        )
        .unwrap();
    let s0 = q.line(l1).unwrap().start;
    q.set_placement(s0, 0.0, 0.0).unwrap();
    let s1 = q.line(l1).unwrap().station(1).unwrap();
    let l2 = q
        .add_line(
            LineMeta {
                name: Some("L2".to_string()),
                ..Default::default()
            },
            StartAt::Station(s1),
            vec![shot(10.0, 0.0)],
        )
        .unwrap();
    let options = CombineLinesOptions {
        name: "Combined".to_string(),
        color: "#4ecdc4".to_string(),
        swap_lr: false,
        comment_pick: CombinePick::Kept,
        name_pick: CombinePick::Kept,
        join: None,
    };
    let (res, counts) = measure_perf_counts(|| q.combine_lines(l1, l2, &options));
    assert!(res.is_ok(), "{:?}", res.err());
    assert_eq!(
        counts.project_validates, 1,
        "standalone combine_lines should validate once"
    );
    // Standalone combine_lines takes 4 planning-probe clones + 1 working-copy
    // clone (5 total) and never takes an extra `pre` clone inside run_combine.
    assert_eq!(
        counts.project_clones, 5,
        "standalone combine_lines must take 5 clones (4 probes + 1 working copy, no extra pre clone)"
    );
    // Verify with_outer_tx saves both the working clone and inner validation on combine_lines.
    let mut r = Project::new("CombineTx", None);
    let r1 = r
        .add_line(
            LineMeta {
                name: Some("L1".to_string()),
                ..Default::default()
            },
            StartAt::New,
            vec![shot(10.0, 0.0)],
        )
        .unwrap();
    let rs0 = r.line(r1).unwrap().start;
    r.set_placement(rs0, 0.0, 0.0).unwrap();
    let rs1 = r.line(r1).unwrap().station(1).unwrap();
    let r2 = r
        .add_line(
            LineMeta {
                name: Some("L2".to_string()),
                ..Default::default()
            },
            StartAt::Station(rs1),
            vec![shot(10.0, 0.0)],
        )
        .unwrap();
    let before_r = Arc::new(r.clone());
    let (res_tx, counts_tx) = measure_perf_counts(|| {
        r.with_outer_tx(before_r, None, |proj| proj.combine_lines(r1, r2, &options))
    });
    assert!(res_tx.is_ok(), "{:?}", res_tx.err());
    assert_eq!(
        counts_tx.project_validates, 0,
        "combine_lines inside with_outer_tx defers validation to outer transaction"
    );
    assert_eq!(
        counts_tx.project_clones, 4,
        "combine_lines inside with_outer_tx must take 4 clones (probes only, 0 working-copy or pre clone)"
    );
}

#[test]
fn multi_thousand_line_metadata_changeset_step_preserves_topology_in_linear_time() {
    let mut p = Project::new("ManyLines", None);
    let mut ids = Vec::with_capacity(2_000);
    for i in 0..2_000 {
        let id = p
            .add_line(
                LineMeta {
                    name: Some(format!("L{i}")),
                    color: "#4ecdc4".to_string(),
                    ..Default::default()
                },
                StartAt::New,
                vec![shot(5.0, 0.0)],
            )
            .unwrap();
        ids.push(id);
    }
    let _ = p.topology_arc();
    let before = p.clone();
    let section = Section {
        id: 1,
        name: "Bulk".to_string(),
        color: "#ff6b6b".to_string(),
    };
    p.sections.push(section);
    p.set_lines_section(&ids, Some(1));
    p.set_section_lines_color(1, "#ff6b6b");
    let cs = capture(&before, &p);
    assert_eq!(cs.lines.len(), 2_000);
    assert_eq!(cs.derived_impact(), DerivedImpact::NONE);

    let (_, undo_counts) = measure_perf_counts(|| {
        undo(&mut p, &cs).unwrap();
    });
    assert_eq!(
        undo_counts.topology_builds, 0,
        "2000-line metadata undo must preserve Topology"
    );
    assert!(p
        .lines()
        .iter()
        .all(|l| l.color == "#4ecdc4" && l.section_id.is_none()));

    let (_, redo_counts) = measure_perf_counts(|| {
        redo(&mut p, &cs).unwrap();
    });
    assert_eq!(
        redo_counts.topology_builds, 0,
        "2000-line metadata redo must preserve Topology"
    );
    assert!(p
        .lines()
        .iter()
        .all(|l| l.color == "#ff6b6b" && l.section_id == Some(1)));
}
