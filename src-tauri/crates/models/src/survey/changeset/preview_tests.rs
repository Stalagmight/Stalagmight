//! Equivalence and zero-digest tests for [`Changeset::reversed_lines`] and
//! the targeted preview queries in [`super::preview`].

use std::sync::Arc;

use chrono::NaiveDate;

use crate::survey::changeset::{
    capture, digest_call_count, reset_digest_call_count, Changeset, ShotField, Val,
    MAX_LISTED_SHOTS,
};
use crate::survey::{LineMeta, Project, StartAt};
use crate::{LineId, Person, ShotData, ShotKind, SurveyCredit, SurveyDirection};

fn shot(length: f64, azimuth: f64) -> ShotData {
    ShotData {
        length,
        azimuth_in: azimuth,
        azimuth_out: azimuth,
        depth_in: 5.0,
        depth_out: 5.5,
        left: Some(1.0),
        right: Some(1.2),
        up: Some(0.8),
        down: Some(0.9),
        ..ShotData::default()
    }
}

fn line_meta(name: &str) -> LineMeta {
    LineMeta {
        name: Some(name.to_string()),
        color: "#336699".to_string(),
        ..LineMeta::default()
    }
}

fn credit(
    surveyors: &[&str],
    explorers: &[&str],
    date: Option<(i32, u32, u32)>,
) -> Arc<SurveyCredit> {
    Arc::new(SurveyCredit {
        surveyors: surveyors
            .iter()
            .map(|n| Person::named(n).unwrap())
            .collect(),
        explorers: explorers
            .iter()
            .map(|n| Person::named(n).unwrap())
            .collect(),
        date: date.and_then(|(y, m, d)| NaiveDate::from_ymd_opt(y, m, d)),
    })
}

fn build_multi_line_project() -> (Project, LineId, LineId) {
    let mut p = Project::new("Preview Test", None);
    let a = p
        .add_line(
            line_meta("Main"),
            StartAt::New,
            (0..20)
                .map(|i| shot(4.0 + i as f64 * 0.25, (i * 15) as f64))
                .collect(),
        )
        .unwrap();
    let b = p
        .add_line(
            line_meta("Branch"),
            StartAt::New,
            (0..12)
                .map(|i| shot(3.0 + i as f64 * 0.5, (i * 20) as f64))
                .collect(),
        )
        .unwrap();
    (p, a, b)
}

fn val_eq(a: &Val, b: &Val) -> bool {
    match (a, b) {
        (Val::Null, Val::Null) => true,
        (Val::Int(x), Val::Int(y)) => x == y,
        (Val::Num(x), Val::Num(y)) => x.to_bits() == y.to_bits(),
        (Val::Str(x), Val::Str(y)) => x == y,
        _ => false,
    }
}

fn assert_targeted_matches_digest(cs: &Changeset) {
    reset_digest_call_count();
    let rev: Vec<_> = cs.reversed_lines().collect();
    let (cells5, more5) = cs.shot_cell_preview(5);
    let (cells2, more2) = cs.shot_cell_preview(2);
    let first_kind = cs.first_shot_cell(ShotField::Kind);
    let first_created_shot = cs.first_created_shot_summary();
    let first_created_line = cs.first_created_line();
    let first_deleted_line = cs.first_deleted_line();
    let created_totals = cs.created_lines_totals();
    let first_comment = cs
        .first_station_comment_change()
        .map(|(o, n)| (o.clone(), n.clone()));
    let meta = cs.line_meta_fields();
    let credit_summary = cs.credit_change_summary();
    assert_eq!(
        digest_call_count(),
        0,
        "targeted preview queries must never invoke Changeset::digest()"
    );

    let d = cs.digest();
    assert_eq!(digest_call_count(), 1);

    assert_eq!(rev, d.reversed_lines, "reversed_lines mismatch");

    for (limit, cells, more) in [(5, &cells5, more5), (2, &cells2, more2)] {
        assert_eq!(
            more,
            d.shot_cells.len().saturating_sub(limit),
            "additional_changes mismatch for limit {limit}"
        );
        let expected = &d.shot_cells[..d.shot_cells.len().min(limit)];
        assert_eq!(cells.len(), expected.len());
        for (got, exp) in cells.iter().zip(expected) {
            assert_eq!(
                (got.line, got.index, got.field),
                (exp.line, exp.index, exp.field)
            );
            match (&got.old, &exp.old) {
                (None, None) => {}
                (Some(a), Some(b)) => assert!(val_eq(a, b), "old mismatch: {a:?} vs {b:?}"),
                other => panic!("old presence mismatch: {other:?}"),
            }
            assert!(val_eq(&got.new, &exp.new), "new mismatch");
        }
    }

    let exp_kind = d.shot_cells.iter().find(|c| c.field == ShotField::Kind);
    match (&first_kind, exp_kind) {
        (None, None) => {}
        (Some(got), Some(exp)) => {
            assert_eq!(
                (got.line, got.index, got.field),
                (exp.line, exp.index, exp.field)
            );
            match (&got.old, &exp.old) {
                (None, None) => {}
                (Some(a), Some(b)) => assert!(val_eq(a, b), "first_shot_cell old mismatch"),
                other => panic!("first_shot_cell old presence mismatch: {other:?}"),
            }
            assert!(val_eq(&got.new, &exp.new));
        }
        other => panic!("first_shot_cell(Kind) mismatch: {other:?}"),
    }

    let exp_shot = d
        .shots_created
        .first()
        .map(|a| (a.shot.length.to_bits(), a.shot.azimuth_in.to_bits()));
    assert_eq!(
        first_created_shot.map(|(l, a)| (l.to_bits(), a.to_bits())),
        exp_shot,
        "first_created_shot_summary mismatch"
    );

    assert_eq!(
        first_created_line
            .as_ref()
            .map(|l| (l.id, &l.name, l.shots, l.start)),
        d.lines_created
            .first()
            .map(|l| (l.id, &l.name, l.shots, l.start))
    );
    assert_eq!(
        first_deleted_line
            .as_ref()
            .map(|l| (l.id, &l.name, l.shots, l.start)),
        d.lines_deleted
            .first()
            .map(|l| (l.id, &l.name, l.shots, l.start))
    );
    let exp_shots_total: u64 = d.lines_created.iter().map(|l| u64::from(l.shots)).sum();
    assert_eq!(created_totals, (d.lines_created.len(), exp_shots_total));

    let exp_comment = d
        .station_fields
        .iter()
        .find(|c| c.field == super::StationField::Comment)
        .map(|c| {
            (
                c.old.as_str().map(ToOwned::to_owned),
                c.new.as_str().map(ToOwned::to_owned),
            )
        });
    assert_eq!(first_comment, exp_comment);

    assert_eq!(meta.len(), d.line_fields.len());
    for (got, exp) in meta.iter().zip(&d.line_fields) {
        assert_eq!((got.line, got.field), (exp.line, exp.field));
        assert!(val_eq(&got.old, &exp.old));
        assert!(val_eq(&got.new, &exp.new));
    }

    // Compare credit_change_summary against full digest's credit pairs.
    let exp_credit_cells: Vec<_> = d
        .shot_cells
        .iter()
        .filter(|c| c.field == ShotField::Credit)
        .collect();
    assert_eq!(credit_summary.changed_shots, exp_credit_cells.len());

    let collect_people = |credits: &[&SurveyCredit], explorers: bool| -> Vec<Person> {
        crate::dedupe_people(
            credits
                .iter()
                .flat_map(|c| {
                    if explorers {
                        c.explorers.iter().cloned()
                    } else {
                        c.surveyors.iter().cloned()
                    }
                })
                .collect(),
        )
    };
    let exp_before_owned: Vec<SurveyCredit> = exp_credit_cells
        .iter()
        .map(|c| {
            c.old
                .as_ref()
                .and_then(|v| cs.credit(v))
                .cloned()
                .unwrap_or_default()
        })
        .collect();
    let exp_after_owned: Vec<SurveyCredit> = exp_credit_cells
        .iter()
        .map(|c| cs.credit(&c.new).cloned().unwrap_or_default())
        .collect();
    let exp_before_refs: Vec<&SurveyCredit> = exp_before_owned.iter().collect();
    let exp_after_refs: Vec<&SurveyCredit> = exp_after_owned.iter().collect();

    assert_eq!(
        collect_people(&credit_summary.before, false),
        collect_people(&exp_before_refs, false),
        "before surveyors order/set mismatch"
    );
    assert_eq!(
        collect_people(&credit_summary.after, false),
        collect_people(&exp_after_refs, false),
        "after surveyors order/set mismatch"
    );
    assert_eq!(
        collect_people(&credit_summary.before, true),
        collect_people(&exp_before_refs, true),
        "before explorers order/set mismatch"
    );
    assert_eq!(
        collect_people(&credit_summary.after, true),
        collect_people(&exp_after_refs, true),
        "after explorers order/set mismatch"
    );

    let dates = |list: &[&SurveyCredit]| -> Vec<NaiveDate> {
        let mut s: Vec<_> = list.iter().filter_map(|c| c.date).collect();
        s.sort();
        s.dedup();
        s
    };
    assert_eq!(dates(&credit_summary.before), dates(&exp_before_refs));
    assert_eq!(dates(&credit_summary.after), dates(&exp_after_refs));
}

#[test]
fn reversed_lines_iterator_matches_digest_across_single_multi_and_non_reverse_steps() {
    let (before, a, b) = build_multi_line_project();

    // Single reverse
    let mut after_one = before.clone();
    after_one.reverse_line(a, false).unwrap();
    let cs_one = capture(&before, &after_one);
    assert_targeted_matches_digest(&cs_one);
    assert_eq!(cs_one.reversed_lines().collect::<Vec<_>>(), vec![(a, 20)]);

    // Multi-line reverse (swap_lr on b)
    let mut after_both = before.clone();
    after_both.reverse_line(b, true).unwrap();
    after_both.reverse_line(a, false).unwrap();
    let cs_both = capture(&before, &after_both);
    assert_targeted_matches_digest(&cs_both);
    assert_eq!(
        cs_both.reversed_lines().collect::<Vec<_>>(),
        vec![(a, 20), (b, 12)]
    );

    // Non-reverse edit (cell change + comment)
    let mut after_edit = before.clone();
    after_edit.line_mut(a).unwrap().shots[3].length = 99.5;
    let st = after_edit.line(a).unwrap().start;
    after_edit.stations.get_mut(&st).unwrap().comment = Some("note".to_string());
    let cs_edit = capture(&before, &after_edit);
    assert_targeted_matches_digest(&cs_edit);
    assert!(cs_edit.reversed_lines().next().is_none());
}

#[test]
fn targeted_queries_match_digest_on_multi_cell_kind_and_meta_edits() {
    let (before, a, b) = build_multi_line_project();
    let mut after = before.clone();

    // Edit > SHOT_EDIT_ROWS cells across two lines + multiple fields including Kind.
    for idx in [0usize, 2, 5, 10, 15, 18] {
        let s = &mut after.line_mut(a).unwrap().shots[idx];
        s.length += 1.5;
        s.left = Some(3.25);
    }
    after.line_mut(b).unwrap().shots[4].kind = ShotKind::Jump;
    after.line_mut(b).unwrap().shots[4].azimuth_in = 177.5;

    // Metadata edits on both lines.
    {
        let la = after.line_mut(a).unwrap();
        la.name = Some("Main Edited".to_string());
        la.color = "#ff0000".to_string();
        la.direction = SurveyDirection::Out;
        la.quality = 0.75;
    }

    // Station comment changes on multiple stations (check ascending StationId order).
    let st_b = after.line(b).unwrap().start;
    let st_a = after.line(a).unwrap().start;
    after.stations.get_mut(&st_b).unwrap().comment = Some("second".to_string());
    after.stations.get_mut(&st_a).unwrap().comment = Some("first".to_string());

    let cs = capture(&before, &after);
    assert_targeted_matches_digest(&cs);
}

#[test]
fn credit_change_summary_matches_digest_across_repeat_values_and_shifted_segments() {
    let (mut before, a, b) = build_multi_line_project();
    let c0 = credit(&["Alice"], &["ExpOne"], Some((2026, 1, 10)));
    let c1 = credit(&["Bob", "Alice"], &["ExpTwo"], Some((2026, 2, 15)));
    let c2 = credit(&["Carol"], &["ExpThree"], Some((2026, 3, 20)));
    let c3 = credit(&["Dave"], &["ExpFour"], Some((2026, 4, 25)));

    // Set mixed before credits on `a`: Repeat(0..8, c0), Values(8..10, [c1, c2]), None(10..12), Repeat(12..20, c1)
    for (i, s) in before.line_mut(a).unwrap().shots.iter_mut().enumerate() {
        s.credit = match i {
            0..=7 => Some(Arc::clone(&c0)),
            8 => Some(Arc::clone(&c1)),
            9 => Some(Arc::clone(&c2)),
            10..=11 => None,
            _ => Some(Arc::clone(&c1)),
        };
    }

    // Case 1: line-wide homogeneous update (Span::Repeat on after over mixed before spans)
    let mut after1 = before.clone();
    for s in &mut after1.line_mut(a).unwrap().shots {
        s.credit = Some(Arc::clone(&c3));
    }
    let cs1 = capture(&before, &after1);
    assert_targeted_matches_digest(&cs1);

    // Case 2: insert a shot in the middle of `a` AND update credits on both halves
    // (splits `a` into two CopyRuns with shifted `offset` vs `run.at`) + edit `b` credits.
    let mut after2 = before.clone();
    let split_shot_id = after2.line(a).unwrap().shots[5].id;
    after2
        .create_shot(
            a,
            shot(2.5, 90.0),
            crate::survey::ShotPlace::After(split_shot_id),
        )
        .unwrap();
    for (i, s) in after2.line_mut(a).unwrap().shots.iter_mut().enumerate() {
        s.credit = if i % 2 == 0 {
            Some(Arc::clone(&c2))
        } else {
            Some(Arc::clone(&c3))
        };
    }
    for (i, s) in after2.line_mut(b).unwrap().shots.iter_mut().enumerate() {
        s.credit = if i < 6 { Some(Arc::clone(&c1)) } else { None };
    }
    let cs2 = capture(&before, &after2);
    assert_targeted_matches_digest(&cs2);

    // Case 3: reverse `a` AND change credits (reversed run -> before credit is unpaired/None).
    let mut after3 = before.clone();
    after3.reverse_line(a, false).unwrap();
    for s in &mut after3.line_mut(a).unwrap().shots {
        s.credit = Some(Arc::clone(&c3));
    }
    let cs3 = capture(&before, &after3);
    assert_targeted_matches_digest(&cs3);
}

#[test]
fn digest_rows_early_stop_preserves_listed_shots_and_totals_on_large_lines() {
    let mut before = Project::new("Large Rows", None);
    let existing = before
        .add_line(
            line_meta("Existing"),
            StartAt::New,
            (0..80)
                .map(|i| shot(2.0 + i as f64 * 0.1, (i * 5) as f64))
                .collect(),
        )
        .unwrap();

    // Delete an 80-shot line and create a 100-shot line in one changeset.
    let mut after = before.clone();
    after.delete_line(existing).unwrap();
    after
        .add_line(
            line_meta("Added"),
            StartAt::New,
            (0..100)
                .map(|i| shot(3.0 + i as f64 * 0.1, (i * 3) as f64))
                .collect(),
        )
        .unwrap();

    let cs = capture(&before, &after);
    assert_targeted_matches_digest(&cs);

    let d = cs.digest();
    assert_eq!(d.shots_created.len(), MAX_LISTED_SHOTS);
    assert_eq!(d.shots_created_total, 100);
    assert_eq!(d.shots_deleted.len(), MAX_LISTED_SHOTS);
    assert_eq!(d.shots_deleted_total, 80);
    // Verify the listed shots actually got their column fields populated.
    for (i, added) in d.shots_created.iter().enumerate() {
        assert!((added.shot.length - (3.0 + i as f64 * 0.1)).abs() < 1e-12);
        assert!((added.shot.azimuth_in - (i * 3) as f64).abs() < 1e-12);
    }
    for (i, deleted) in d.shots_deleted.iter().enumerate() {
        assert!((deleted.shot.length - (2.0 + i as f64 * 0.1)).abs() < 1e-12);
    }
}

#[test]
fn shot_cell_preview_handles_zero_limit_exact_cap_and_cross_line_copy_runs() {
    let (mut before, a, b) = build_multi_line_project();
    let c0 = credit(&["Alice"], &["ExpA"], Some((2026, 1, 1)));
    let c1 = credit(&["Bob"], &["ExpB"], Some((2026, 2, 2)));
    for s in &mut before.line_mut(a).unwrap().shots {
        s.credit = Some(Arc::clone(&c0));
    }
    for s in &mut before.line_mut(b).unwrap().shots {
        s.credit = Some(Arc::clone(&c0));
    }

    // Exactly 3 cell edits: test limit 0, exact cap (3), and over cap (10).
    let mut after_exact = before.clone();
    after_exact.line_mut(a).unwrap().shots[0].length = 99.0;
    after_exact.line_mut(a).unwrap().shots[1].azimuth_in = 123.5;
    after_exact.line_mut(b).unwrap().shots[2].left = Some(7.5);
    let cs_exact = capture(&before, &after_exact);
    assert_targeted_matches_digest(&cs_exact);
    let (cells0, more0) = cs_exact.shot_cell_preview(0);
    assert!(cells0.is_empty());
    assert_eq!(more0, 3);
    let (cells3, more3) = cs_exact.shot_cell_preview(3);
    assert_eq!(cells3.len(), 3);
    assert_eq!(more3, 0);
    let (cells10, more10) = cs_exact.shot_cell_preview(10);
    assert_eq!(cells10.len(), 3);
    assert_eq!(more10, 0);

    // Cross-line CopyRun: move shots from `b` onto the end of `a` while editing
    // their credit so `run.line == b != change.id == a`.
    let mut after_cross = before.clone();
    let moved_shots: Vec<_> = after_cross
        .line_mut(b)
        .unwrap()
        .shots
        .drain(6..)
        .map(|mut s| {
            s.credit = Some(Arc::clone(&c1));
            s
        })
        .collect();
    after_cross.line_mut(a).unwrap().shots.extend(moved_shots);
    let cs_cross = capture(&before, &after_cross);
    assert_targeted_matches_digest(&cs_cross);
}

#[test]
fn hostile_fragmented_runs_and_spans_finish_in_near_linear_time_matching_digest() {
    use crate::survey::changeset::{decode_entry, EntryLimits};

    // Build two hostile decoded entries with many fragmented 1-shot copy runs
    // and fragmented spans that would go quadratic under linear re-scanning:
    // (1) K disjoint 1-shot copy runs on both sides;
    // (2) 1 large after run with K/2 spans paired against K/2 aligned back runs.
    let k: usize = 4_000;
    let credits_json = r#"[{"surveyors":[{"name":"Alice"}],"explorers":[],"date":"2026-01-01"},{"surveyors":[{"name":"Bob"}],"explorers":[],"date":"2026-02-02"}]"#;

    // Case 1: K 1-shot copy runs on both before and after.
    let mut before_runs = String::new();
    let mut after_runs = String::new();
    for i in 0..k {
        if i > 0 {
            before_runs.push(',');
            after_runs.push(',');
        }
        before_runs.push_str(&format!(r#"[0,{i},1,0,null,{{"cr":[[0,[0]]]}}]"#));
        after_runs.push_str(&format!(r#"[0,{i},1,0,null,{{"cr":[[0,[1]]]}}]"#));
    }
    let json1 = format!(
        r#"{{"v":2,"t":"2026-06-15T00:00:00Z","k":"edit_shot_credit","label":"Hostile runs","ops":{{"lines":[{{"id":0,"before":{{"n":{k},"h":1,"s":[{before_runs}]}},"after":{{"n":{k},"h":2,"s":[{after_runs}]}}}}],"credits":{credits_json}}}}}"#
    );
    let entry1 = decode_entry(&json1, &EntryLimits::default()).unwrap();
    let t0 = std::time::Instant::now();
    let sum1 = entry1.changes.credit_change_summary();
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(2),
        "fragmented runs took too long: {:?}",
        t0.elapsed()
    );
    assert_eq!(sum1.changed_shots, k);
    assert_eq!(sum1.before.len(), 1);
    assert_eq!(sum1.after.len(), 1);

    // Case 2: 1 after run of length 2*M with M spans paired against M 2-shot back runs
    // (plus spans straddling a back-run boundary to verify monotonic `ai` cursor).
    let m: usize = 2_000;
    let n = m * 2;
    let mut back_segs = String::new();
    let mut spans = String::new();
    for i in 0..m {
        if i > 0 {
            back_segs.push(',');
            spans.push(',');
        }
        let at = i * 2;
        back_segs.push_str(&format!(r#"[0,{at},2,0,null,{{"cr":[[0,[0,0]]]}}]"#));
        // Span covering [at+1, at+3) straddles the boundary between back_seg i and i+1
        let span_len = if at + 2 < n { 2 } else { 1 };
        let start = at + 1;
        let vals = if span_len == 2 { "[1,1]" } else { "[1]" };
        spans.push_str(&format!("[{start},{vals}]"));
    }
    let json2 = format!(
        r#"{{"v":2,"t":"2026-06-15T00:00:00Z","k":"edit_shot_credit","label":"Hostile spans","ops":{{"lines":[{{"id":0,"before":{{"n":{n},"h":1,"s":[{back_segs}]}},"after":{{"n":{n},"h":2,"s":[[0,0,{n},0,null,{{"cr":[{spans}]}}]]}}}}],"credits":{credits_json}}}}}"#
    );
    let entry2 = decode_entry(&json2, &EntryLimits::default()).unwrap();
    let t1 = std::time::Instant::now();
    let sum2 = entry2.changes.credit_change_summary();
    assert!(
        t1.elapsed() < std::time::Duration::from_secs(2),
        "fragmented spans took too long: {:?}",
        t1.elapsed()
    );
    assert_eq!(sum2.changed_shots, n - 1);
    assert_eq!(sum2.before.len(), 1);
    assert_eq!(sum2.after.len(), 1);
    // Cross-check parity with full digest on a smaller straddling case.
    assert_targeted_matches_digest(&entry2.changes);
}
