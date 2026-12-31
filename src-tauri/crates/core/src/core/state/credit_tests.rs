//! Per-shot survey credit through the command path on the station graph:
//! `EditShotCredit`, its one undo step (the pipeline's changeset, which keys
//! shots by uuid and interns each credit once), the legacy line-level
//! surveyor/date, and inheritance by new shots.
//!
//! History labels and preview rows are the history-labels package's
//! (`history_labels_tests.rs`); these tests pin what the edit does.

use std::sync::Arc;

use chrono::NaiveDate;

use super::commands::Record;
use super::AppState;
use crate::core::{Command, CommandResult};
use crate::models::survey::{Project, ShotPlace};
use crate::models::{
    CreditEdit, CreditTargets, ImportLineConfig, ImportPlacement, LineId, LineUpdates, Person,
    ShotData, ShotId, SurveyCredit,
};

fn shot(length: f64) -> ShotData {
    ShotData {
        azimuth_in: 30.0,
        azimuth_out: 30.0,
        length,
        ..Default::default()
    }
}

fn person(name: &str) -> Person {
    Person::named(name).unwrap()
}

fn credit(surveyors: &[&str], explorers: &[&str], date: Option<NaiveDate>) -> SurveyCredit {
    SurveyCredit {
        surveyors: surveyors.iter().map(|n| person(n)).collect(),
        explorers: explorers.iter().map(|n| person(n)).collect(),
        date,
    }
}

fn day(d: u32) -> Option<NaiveDate> {
    NaiveDate::from_ymd_opt(2024, 5, d)
}

fn state_with_project() -> AppState {
    let state = AppState::new().unwrap();
    assert!(
        state
            .execute(Command::CreateProject {
                name: "Credit".to_string(),
                location: None,
            })
            .success
    );
    state
}

fn create_line(state: &AppState, surveyor: Option<String>, shots: Vec<ShotData>) -> LineId {
    let r = state.execute(Command::CreateLine {
        name: Some("S".to_string()),
        surveyor,
        date: None,
        color: "#123456".to_string(),
        direction: None,
        shots,
        cave_section_id: None,
        placement: None,
    });
    assert!(r.success, "{:?}", r.error);
    r.line_id.unwrap()
}

fn project(state: &AppState) -> Project {
    state.get_project_state().unwrap()
}

fn credits(state: &AppState, line_id: LineId) -> Vec<SurveyCredit> {
    project(state)
        .line(line_id)
        .unwrap()
        .shots
        .iter()
        .map(|s| s.credit.as_deref().cloned().unwrap_or_default())
        .collect()
}

fn shot_ids(state: &AppState, line_id: LineId) -> Vec<ShotId> {
    project(state)
        .line(line_id)
        .unwrap()
        .shots
        .iter()
        .map(|s| s.id)
        .collect()
}

fn undo_len(state: &AppState) -> usize {
    state.get_undo_stack().len()
}

fn edit_shots(state: &AppState, shots: Vec<(LineId, ShotId)>, edit: CreditEdit) -> CommandResult {
    state.execute(Command::EditShotCredit {
        targets: CreditTargets::Shots { shots },
        edit,
    })
}

/// Run a shot operation of the model through the execute pipeline as one
/// recorded edit (the shot family's commands are another package's).
fn run_model(
    state: &AppState,
    f: impl FnOnce(&mut Project) -> Result<(), String>,
) -> CommandResult {
    let recorded = state.run_admitted(
        |_| Record {
            kind: "create_shot".to_string(),
            label: "Create shot".to_string(),
            ..Record::default()
        },
        |p, _| f(p),
    );
    match recorded {
        Ok(r) => r.into_result(|()| CommandResult::success()),
        Err(failure) => failure,
    }
}

fn add_shot(state: &AppState, line: LineId, data: ShotData, place: ShotPlace) {
    let r = run_model(state, |p| {
        p.create_shot(line, data, place)
            .map(|_| ())
            .map_err(|e| e.to_string())
    });
    assert!(r.success, "{:?}", r.error);
}

/// The canonical text of the newest undo entry (what a save writes).
fn newest_entry_text(state: &AppState) -> String {
    state
        .undo_stack
        .lock()
        .unwrap()
        .peek_undo()
        .unwrap()
        .raw()
        .as_str()
        .to_string()
}

#[test]
fn a_date_edit_with_more_than_half_the_credit_budget_per_side_keeps_undo_and_redo() {
    use crate::models::{CreditBudget, MAX_CREDIT_BYTES, MAX_CREDIT_PEOPLE, MAX_PEOPLE_PER_CREDIT};

    let state = state_with_project();
    let team_bytes = MAX_PEOPLE_PER_CREDIT * (512 + 512 + 2);
    let teams = MAX_CREDIT_BYTES / 2 / team_bytes + 1;
    let shots = (0..teams)
        .map(|t| {
            let team = SurveyCredit {
                surveyors: (0..MAX_PEOPLE_PER_CREDIT)
                    .map(|i| Person {
                        name: format!("{i:0512}"),
                        email: Some(format!("{t:0512}")),
                    })
                    .collect(),
                ..Default::default()
            };
            ShotData {
                credit: Some(Arc::new(team)),
                ..shot(1.0)
            }
        })
        .collect();
    let line_id = create_line(&state, None, shots);
    let before = project(&state);
    assert!(before.validate().is_empty());
    let half_budget = || CreditBudget::new(MAX_CREDIT_PEOPLE, MAX_CREDIT_BYTES / 2);
    assert!(half_budget().check_project(&before).is_err());
    let result = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: CreditEdit {
            set_date: Some(day(7)),
            ..Default::default()
        },
    });
    assert!(result.success, "{:?}", result.error);
    let after = project(&state);
    assert!(half_budget().check_project(&after).is_err());
    assert!(after.lines()[0]
        .shots
        .iter()
        .all(|s| s.credit.as_ref().unwrap().date == day(7)));
    assert!(state.undo().success);
    assert_eq!(project(&state).lines(), before.lines());
    assert!(state.redo().success);
    assert_eq!(project(&state).lines(), after.lines());
}

#[test]
fn a_line_wide_edit_is_one_undo_step_and_round_trips() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0), shot(2.0), shot(3.0)]);
    let before = credits(&state, sid);
    let steps = undo_len(&state);

    let r = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id: sid },
        edit: CreditEdit {
            add_surveyors: Some(vec![person("Ann"), person("Bo")]),
            set_date: Some(day(3)),
            ..Default::default()
        },
    });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(r.line_ids, vec![sid]);
    let after = credits(&state, sid);
    assert!(after
        .iter()
        .all(|c| c == &credit(&["Ann", "Bo"], &[], day(3))));
    assert_eq!(undo_len(&state), steps + 1, "one step for three shots");
    assert_eq!(state.get_undo_stack()[0].command_type, "edit_shot_credit");

    assert!(state.undo().success);
    assert_eq!(credits(&state, sid), before);
    assert!(state.redo().success);
    assert_eq!(credits(&state, sid), after);
}

/// Shots that held one credit before share one allocation after, as an
/// import's do (#719 review, item 5a).
#[test]
fn a_line_wide_edit_stores_one_shared_credit() {
    let state = state_with_project();
    let sid = create_line(
        &state,
        Some("Ann".to_string()),
        vec![shot(1.0), shot(2.0), shot(3.0)],
    );
    let r = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id: sid },
        edit: CreditEdit {
            set_date: Some(day(8)),
            ..Default::default()
        },
    });
    assert!(r.success, "{:?}", r.error);
    let p = project(&state);
    let shots = &p.line(sid).unwrap().shots;
    let first = shots[0].credit.as_ref().unwrap();
    assert!(shots
        .iter()
        .all(|s| s.credit.as_ref().is_some_and(|c| Arc::ptr_eq(c, first))));
    assert_eq!(**first, credit(&["Ann"], &[], day(8)));
}

/// A data-table paste of credit cells: one `EditShotCredit` per shot inside
/// ONE batch. Each sub-command applies, and one undo takes them all back.
#[test]
fn credit_edits_run_inside_a_batch_as_one_undo_step() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0), shot(2.0)]);
    let ids = shot_ids(&state, sid);
    let before = credits(&state, sid);
    let steps = undo_len(&state);
    let set = |shot_id: ShotId, name: &str| Command::EditShotCredit {
        targets: CreditTargets::Shots {
            shots: vec![(sid, shot_id)],
        },
        edit: CreditEdit {
            set_surveyors: Some(vec![person(name)]),
            ..Default::default()
        },
    };

    let r = state.execute(Command::Batch {
        commands: vec![set(ids[0], "Ann"), set(ids[1], "Bo")],
        label: None,
    });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(
        credits(&state, sid),
        vec![credit(&["Ann"], &[], None), credit(&["Bo"], &[], None)]
    );
    assert_eq!(undo_len(&state), steps + 1);
    assert!(state.undo().success);
    assert_eq!(credits(&state, sid), before);
}

/// Edit Line's Save: a rename and a credit edit in ONE batch are one undo
/// step - a single undo restores both, and nothing else is left to undo.
#[test]
fn a_rename_and_a_credit_edit_batch_into_one_undo_step() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0), shot(2.0)]);
    let before = credits(&state, sid);
    let steps = undo_len(&state);

    let r = state.execute(Command::Batch {
        commands: vec![
            Command::UpdateLineMetadata {
                line_id: sid,
                updates: LineUpdates {
                    name: Some(Some("Renamed".to_string())),
                    ..Default::default()
                },
            },
            Command::EditShotCredit {
                targets: CreditTargets::Line { line_id: sid },
                edit: CreditEdit {
                    add_surveyors: Some(vec![person("Ann")]),
                    ..Default::default()
                },
            },
        ],
        label: None,
    });
    assert!(r.success, "{:?}", r.error);
    let name = |state: &AppState| project(state).line(sid).unwrap().name.clone();
    assert_eq!(name(&state).as_deref(), Some("Renamed"));
    assert!(credits(&state, sid)
        .iter()
        .all(|c| c == &credit(&["Ann"], &[], None)));
    assert_eq!(undo_len(&state), steps + 1, "one step for the whole Save");

    assert!(state.undo().success);
    assert_eq!(name(&state).as_deref(), Some("S"));
    assert_eq!(credits(&state, sid), before);
    assert_eq!(undo_len(&state), steps);
}

#[test]
fn explicit_targets_touch_only_those_shots() {
    let state = state_with_project();
    let sid = create_line(
        &state,
        Some("Old".to_string()),
        vec![shot(1.0), shot(2.0), shot(3.0)],
    );
    let ids = shot_ids(&state, sid);
    let r = edit_shots(
        &state,
        vec![(sid, ids[0]), (sid, ids[2]), (sid, ids[0])],
        CreditEdit {
            remove_surveyors: Some(vec![person("old")]),
            add_surveyors: Some(vec![person("New")]),
            ..Default::default()
        },
    );
    assert!(r.success, "{:?}", r.error);
    assert_eq!(r.line_ids, vec![sid]);
    let now = credits(&state, sid);
    assert_eq!(now[0], credit(&["New"], &[], None));
    assert_eq!(now[1], credit(&["Old"], &[], None));
    assert_eq!(now[2], credit(&["New"], &[], None));
    assert!(state.undo().success);
    assert!(credits(&state, sid)
        .iter()
        .all(|c| c == &credit(&["Old"], &[], None)));
    assert!(state.redo().success);
    assert_eq!(credits(&state, sid), now);
}

#[test]
fn an_unknown_target_fails_and_records_nothing() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0)]);
    let steps = undo_len(&state);
    let r = edit_shots(
        &state,
        vec![(sid, 999_999)],
        CreditEdit {
            set_date: Some(day(1)),
            ..Default::default()
        },
    );
    assert_eq!(r.error.as_deref(), Some(crate::models::SHOT_GONE));
    let r = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id: 77 },
        edit: CreditEdit::default(),
    });
    assert_eq!(r.error.as_deref(), Some(crate::models::LINE_GONE));
    let r = edit_shots(&state, vec![(77, 0)], CreditEdit::default());
    assert_eq!(r.error.as_deref(), Some(crate::models::LINE_GONE));
    assert_eq!(undo_len(&state), steps);
}

#[test]
fn an_oversized_selection_is_refused() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0)]);
    let id = shot_ids(&state, sid)[0];
    let r = edit_shots(&state, vec![(sid, id); 100_001], CreditEdit::default());
    assert_eq!(
        r.error.as_deref(),
        Some("A credit edit can name at most 100000 shots")
    );
}

#[test]
fn an_edit_that_changes_nothing_pushes_no_undo_step() {
    let state = state_with_project();
    let sid = create_line(&state, Some("Ann".to_string()), vec![shot(1.0)]);
    let steps = undo_len(&state);
    let r = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id: sid },
        edit: CreditEdit {
            add_surveyors: Some(vec![person("ann")]),
            ..Default::default()
        },
    });
    assert!(r.success, "{:?}", r.error);
    assert_eq!(undo_len(&state), steps);
}

#[test]
fn a_shotless_lines_credit_edit_succeeds_and_changes_nothing() {
    let state = state_with_project();
    let sid = create_line(&state, None, Vec::new());
    let steps = undo_len(&state);
    let r = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id: sid },
        edit: CreditEdit {
            set_date: Some(day(2)),
            ..Default::default()
        },
    });
    assert!(r.success, "{:?}", r.error);
    assert!(r.line_ids.is_empty(), "no shot was named");
    assert_eq!(undo_len(&state), steps);
}

/// The entry never names a session shot id (a reload mints new ones; the
/// changeset addresses shots by position under each line's content hash)
/// and writes each credit once however many shots it covers.
#[test]
fn the_undo_record_holds_no_session_ids_and_writes_each_credit_once() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0), shot(2.0)]);
    let r = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id: sid },
        edit: CreditEdit {
            set_explorers: Some(vec![person("Explorer Ex")]),
            ..Default::default()
        },
    });
    assert!(r.success, "{:?}", r.error);
    let text = newest_entry_text(&state);
    assert_eq!(
        text.matches("Explorer Ex").count(),
        1,
        "the credit is interned once: {text}"
    );
    assert!(!text.contains("shot_id"), "no session ids: {text}");
}

#[test]
fn a_legacy_line_surveyor_edit_sets_every_shot_and_undoes_exactly() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0), shot(2.0), shot(3.0)]);
    let ids = shot_ids(&state, sid);
    // Three different credits, so a line-level undo could not restore them.
    for (i, id) in ids.iter().enumerate() {
        let name = format!("P{i}");
        assert!(
            edit_shots(
                &state,
                vec![(sid, *id)],
                CreditEdit {
                    set_surveyors: Some(vec![person(&name)]),
                    set_date: Some(day(u32::try_from(i).unwrap() + 1)),
                    ..Default::default()
                },
            )
            .success
        );
    }
    let before = credits(&state, sid);

    let r = state.execute(Command::UpdateLineMetadata {
        line_id: sid,
        updates: LineUpdates {
            name: Some(Some("Renamed".to_string())),
            surveyor: Some(Some("nh / ds".to_string())),
            ..Default::default()
        },
    });
    assert!(r.success, "{:?}", r.error);
    let after = credits(&state, sid);
    for (i, c) in after.iter().enumerate() {
        assert_eq!(
            c,
            &credit(&["ds"], &["nh"], day(u32::try_from(i).unwrap() + 1))
        );
    }
    assert_eq!(
        state.get_undo_stack()[0].command_type,
        "update_line_metadata"
    );

    assert!(state.undo().success);
    assert_eq!(credits(&state, sid), before);
    assert_eq!(
        project(&state).line(sid).unwrap().name.as_deref(),
        Some("S")
    );

    assert!(state.redo().success);
    assert_eq!(credits(&state, sid), after);
    assert_eq!(
        project(&state).line(sid).unwrap().name.as_deref(),
        Some("Renamed")
    );
}

#[test]
fn a_legacy_date_edit_sets_every_shot() {
    let state = state_with_project();
    let sid = create_line(&state, Some("A".to_string()), vec![shot(1.0), shot(2.0)]);
    assert!(
        state
            .execute(Command::UpdateLineMetadata {
                line_id: sid,
                updates: LineUpdates {
                    date: Some(day(9)),
                    ..Default::default()
                },
            })
            .success
    );
    assert!(credits(&state, sid)
        .iter()
        .all(|c| c == &credit(&["A"], &[], day(9))));
    assert!(state.undo().success);
    assert!(credits(&state, sid)
        .iter()
        .all(|c| c == &credit(&["A"], &[], None)));
}

#[test]
fn a_new_shot_inherits_its_neighbours_credit() {
    let state = state_with_project();
    let sid = create_line(&state, None, vec![shot(1.0), shot(2.0)]);
    let ids = shot_ids(&state, sid);
    let first = credit(&["First"], &[], day(1));
    let second = credit(&["Second"], &["X"], day(2));
    for (id, c) in [(ids[0], &first), (ids[1], &second)] {
        assert!(
            edit_shots(
                &state,
                vec![(sid, id)],
                CreditEdit {
                    set_surveyors: Some(c.surveyors.clone()),
                    set_explorers: Some(c.explorers.clone()),
                    set_date: Some(c.date),
                    ..Default::default()
                },
            )
            .success
        );
    }

    // Append: the previous (last) shot.
    add_shot(&state, sid, shot(3.0), ShotPlace::End);
    // Insert after the first: the first.
    add_shot(&state, sid, shot(4.0), ShotPlace::After(ids[0]));
    // Insert before the first: the next one, i.e. the old first.
    add_shot(&state, sid, shot(5.0), ShotPlace::Before(ids[0]));
    // An explicit credit is kept.
    let own = credit(&["Own"], &[], None);
    add_shot(
        &state,
        sid,
        ShotData {
            credit: Some(own.clone().into()),
            ..shot(6.0)
        },
        ShotPlace::End,
    );
    // Order now: 5.0(new), 1.0, 4.0(new), 2.0, 3.0(new), 6.0(own)
    let now = credits(&state, sid);
    assert_eq!(
        now,
        vec![
            first.clone(),
            first.clone(),
            first,
            second.clone(),
            second,
            own
        ]
    );

    // Redo replays the inherited credit, not a fresh inheritance.
    assert!(state.undo().success);
    assert!(state.redo().success);
    assert_eq!(credits(&state, sid), now);
}

#[test]
fn a_split_gives_both_pieces_the_shots_credit() {
    let state = state_with_project();
    let sid = create_line(
        &state,
        Some("Split Person".to_string()),
        vec![shot(4.0), shot(4.0)],
    );
    let ids = shot_ids(&state, sid);
    let r = run_model(&state, |p| {
        p.split_shot_at_distance(sid, ids[0], 1.5, None)
            .map(|_| ())
            .map_err(|e| e.to_string())
    });
    assert!(r.success, "{:?}", r.error);
    let now = credits(&state, sid);
    assert_eq!(now.len(), 3);
    assert!(now
        .iter()
        .all(|c| c == &credit(&["Split Person"], &[], None)));
}

fn import_config(shots: Vec<ShotData>, surveyors: Option<Vec<Person>>) -> ImportLineConfig {
    ImportLineConfig {
        cave_section: None,
        line_index: 0,
        name: Some("Imported".to_string()),
        surveyor: None,
        date: None,
        surveyors,
        explorers: None,
        override_date: None,
        color: "#ffffff".to_string(),
        direction: None,
        quality: 1.0,
        shots,
        placement: ImportPlacement::Origin,
        station_comments: Vec::new(),
        station_names: Vec::new(),
        station_external: Vec::new(),
        reverse: false,
        azimuth_reference: None,
        landed_warnings: Vec::new(),
    }
}

#[test]
fn import_overrides_replace_every_shots_credit() {
    let state = state_with_project();
    let mut file_shot = shot(1.0);
    file_shot.credit = Some(credit(&["From File"], &["Ex"], day(1)).into());
    let config = ImportLineConfig {
        override_date: day(20),
        ..import_config(vec![file_shot, shot(2.0)], Some(vec![person("Dialog")]))
    };
    let r = state.execute_import_lines(
        vec![config],
        Vec::new(),
        None,
        Vec::new(),
        Vec::new(),
        crate::core::VirtualShotMode::Auto,
    );
    assert!(r.success, "{:?}", r.error);
    let sid = r.line_ids[0];
    assert_eq!(
        credits(&state, sid),
        vec![
            credit(&["Dialog"], &["Ex"], day(20)),
            credit(&["Dialog"], &[], day(20)),
        ]
    );
}

/// #719 review, item 5a: an import that gives every shot of a survey ONE
/// credit (a Compass or Walls team line) costs one allocation.
#[test]
fn an_imported_team_credit_stays_one_shared_allocation() {
    for overrides in [false, true] {
        let state = state_with_project();
        let team = Arc::new(credit(&["Ann Smith", "Bo"], &[], day(3)));
        let shots: Vec<ShotData> = (1..=4)
            .map(|i| ShotData {
                credit: Some(Arc::clone(&team)),
                ..shot(f64::from(i))
            })
            .collect();
        let config = import_config(shots, overrides.then(|| vec![person("Dialog")]));
        let r = state.execute_import_lines(
            vec![config],
            Vec::new(),
            None,
            Vec::new(),
            Vec::new(),
            crate::core::VirtualShotMode::Auto,
        );
        assert!(r.success, "{:?}", r.error);
        let p = project(&state);
        let line = p.line(r.line_ids[0]).unwrap();
        let first = line.shots[0].credit.as_ref().unwrap();
        assert!(
            line.shots
                .iter()
                .all(|s| s.credit.as_ref().is_some_and(|c| Arc::ptr_eq(c, first))),
            "overrides: {overrides}"
        );
        if !overrides {
            assert!(Arc::ptr_eq(first, &team));
        }
    }
}

#[test]
fn a_credit_edit_undoes_after_save_and_reopen() {
    let _config = crate::test_helpers::isolated_config();
    let temp = tempfile::TempDir::new().unwrap();
    let path = temp.path().join("credit.stalx");
    let (sid, before, after) = {
        let state = state_with_project();
        let sid = create_line(
            &state,
            Some("nh / ds".to_string()),
            vec![shot(1.0), shot(2.0)],
        );
        let before = credits(&state, sid);
        let ids = shot_ids(&state, sid);
        assert!(
            edit_shots(
                &state,
                vec![(sid, ids[1])],
                CreditEdit {
                    add_explorers: Some(vec![Person::new("Mail", Some("m@x.org")).unwrap()]),
                    set_date: Some(day(7)),
                    ..Default::default()
                },
            )
            .success
        );
        let after = credits(&state, sid);
        let saved = state.execute(Command::SaveProject {
            path: Some(path.clone()),
        });
        assert!(saved.success, "save failed: {:?}", saved.error);
        (sid, before, after)
    };

    let state = AppState::new().unwrap();
    let opened = state.execute(Command::OpenProject { path });
    assert!(opened.success, "open failed: {:?}", opened.error);
    assert_eq!(credits(&state, sid), after, "the credit survives the file");
    // Session shot ids are minted anew by the load; the entry keys by uuid.
    assert!(state.undo().success);
    assert_eq!(credits(&state, sid), before);
    assert!(state.redo().success);
    assert_eq!(credits(&state, sid), after);
}

/// A selection across lines - out of order, with gaps, over shots with
/// different previous credits - undoes and redoes exactly after a save and
/// a reopen, where every session shot id is new.
#[test]
fn a_credit_edit_over_runs_undoes_exactly_after_save_and_reopen() {
    let _config = crate::test_helpers::isolated_config();
    let temp = tempfile::TempDir::new().unwrap();
    let path = temp.path().join("runs.stalx");
    let (lines, before, after) = {
        let state = state_with_project();
        let lines: Vec<LineId> = (0..3)
            .map(|_| create_line(&state, None, (1..=12).map(|i| shot(f64::from(i))).collect()))
            .collect();
        // Shots 4..8 of the middle line start from another credit.
        let middle = shot_ids(&state, lines[1]);
        assert!(
            edit_shots(
                &state,
                middle[4..8].iter().map(|id| (lines[1], *id)).collect(),
                CreditEdit {
                    set_surveyors: Some(vec![person("Earlier")]),
                    ..Default::default()
                },
            )
            .success
        );
        let mut targets: Vec<(LineId, ShotId)> = Vec::new();
        for line in lines.iter().rev() {
            let ids = shot_ids(&state, *line);
            // Two runs per line with a gap between, the second listed first.
            targets.extend(ids[7..11].iter().rev().map(|id| (*line, *id)));
            targets.extend(ids[1..6].iter().map(|id| (*line, *id)));
        }
        let before: Vec<Vec<SurveyCredit>> = lines.iter().map(|l| credits(&state, *l)).collect();
        let r = edit_shots(
            &state,
            targets,
            CreditEdit {
                add_surveyors: Some(vec![person("Runs")]),
                set_date: Some(day(9)),
                ..Default::default()
            },
        );
        assert!(r.success, "{:?}", r.error);
        let mut touched = r.line_ids;
        touched.sort_unstable();
        assert_eq!(touched, lines, "every line the selection names");
        let text = newest_entry_text(&state);
        assert_eq!(
            text.matches("\"Earlier\"").count(),
            2,
            "each distinct credit is written once per side: {text}"
        );
        let after: Vec<Vec<SurveyCredit>> = lines.iter().map(|l| credits(&state, *l)).collect();
        let saved = state.execute(Command::SaveProject {
            path: Some(path.clone()),
        });
        assert!(saved.success, "save failed: {:?}", saved.error);
        (lines, before, after)
    };

    let state = AppState::new().unwrap();
    assert!(state.execute(Command::OpenProject { path }).success);
    let now = |state: &AppState| -> Vec<Vec<SurveyCredit>> {
        lines.iter().map(|l| credits(state, *l)).collect()
    };
    assert_eq!(now(&state), after);
    assert!(state.undo().success);
    assert_eq!(now(&state), before);
    assert!(state.redo().success);
    assert_eq!(now(&state), after);
    assert!(state.undo().success);
    assert_eq!(now(&state), before);
}

#[test]
fn a_shotless_line_keeps_its_surveyor_until_its_first_shot_takes_it() {
    let state = state_with_project();
    let sid = create_line(&state, Some("nh / ds".to_string()), Vec::new());
    let legacy = |state: &AppState| {
        let p = project(state);
        let line = p.line(sid).unwrap();
        (line.legacy_surveyor.clone(), line.legacy_date)
    };
    assert_eq!(legacy(&state), (Some("nh / ds".to_string()), None));

    // A legacy edit of a shot-less line edits the pair, undoably.
    assert!(
        state
            .execute(Command::UpdateLineMetadata {
                line_id: sid,
                updates: LineUpdates {
                    surveyor: Some(Some("Solo".to_string())),
                    date: Some(day(4)),
                    ..Default::default()
                },
            })
            .success
    );
    assert_eq!(legacy(&state), (Some("Solo".to_string()), day(4)));
    assert!(state.undo().success);
    assert_eq!(legacy(&state), (Some("nh / ds".to_string()), None));

    // The first shot takes the pair as its credit; the line lets it go.
    add_shot(&state, sid, shot(1.0), ShotPlace::End);
    assert_eq!(credits(&state, sid), vec![credit(&["ds"], &["nh"], None)]);
    assert_eq!(legacy(&state), (None, None));

    // Undo: shot-less again, the pair is back; redo: the shot takes it again.
    assert!(state.undo().success);
    assert_eq!(legacy(&state), (Some("nh / ds".to_string()), None));
    assert!(state.redo().success);
    assert_eq!(credits(&state, sid), vec![credit(&["ds"], &["nh"], None)]);
    assert_eq!(legacy(&state), (None, None));
}

fn open_teams(path: &std::path::Path, sizes: &[usize]) -> (AppState, LineId) {
    let teams = sizes
        .iter()
        .map(|&size| SurveyCredit {
            surveyors: (0..size).map(|i| person(&format!("Diver {i}"))).collect(),
            ..Default::default()
        })
        .collect();
    open_credits(path, teams)
}

fn open_credits(path: &std::path::Path, teams: Vec<SurveyCredit>) -> (AppState, LineId) {
    use crate::persistence::stalx_v2::{encode, Extras, Mode};

    let state = state_with_project();
    let line_id = create_line(&state, None, vec![shot(1.0); teams.len()]);
    let mut p = project(&state);
    for (shot, team) in p.lines_mut()[0].shots.iter_mut().zip(teams) {
        shot.credit = Some(Arc::new(team));
    }
    std::fs::write(path, encode(&p, &Extras::default(), Mode::Normal).unwrap()).unwrap();
    assert!(
        state
            .execute(Command::OpenProject {
                path: path.to_owned()
            })
            .success
    );
    (state, line_id)
}

#[test]
fn one_history_entry_restores_165_distinct_teams_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("teams.stalx");
    let teams = (0..165)
        .map(|t| SurveyCredit {
            surveyors: (0..200)
                .map(|i| Person {
                    name: format!("Diver {i}"),
                    email: Some(format!("{t}-{i}@example.org")),
                })
                .collect(),
            ..Default::default()
        })
        .collect();
    let (state, line_id) = open_credits(&path, teams);
    let before = credits(&state, line_id);
    let result = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: CreditEdit {
            set_surveyors: Some(Vec::new()),
            ..Default::default()
        },
    });
    assert!(result.success, "{:?}", result.error);
    assert!(state.save_project(None).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert!(!state.history_discarded());
    assert_eq!(undo_len(&state), 1);
    assert!(credits(&state, line_id).iter().all(SurveyCredit::is_empty));
    assert!(state.undo().success);
    assert_eq!(credits(&state, line_id), before);
}

#[test]
fn splitting_inside_a_shot_preserves_the_full_team_on_both_lines() {
    use crate::models::survey::SplitOptions;
    use crate::models::SplitAt;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("split.stalx");
    let (state, line_id) = open_teams(&path, &[201, 201]);
    let team = credits(&state, line_id).remove(0);
    assert_eq!(team.surveyors.len(), 201);
    let shot_id = shot_ids(&state, line_id)[0];
    let result = run_model(&state, |p| {
        p.split_line(
            line_id,
            SplitAt::Shot {
                shot_id,
                distance: 0.5,
            },
            &SplitOptions {
                name_a: "Front".into(),
                name_b: "Back".into(),
                color_a: "#112233".into(),
                color_b: "#334455".into(),
            },
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    });
    assert!(result.success, "{:?}", result.error);
    assert!(state.save_project(None).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    let p = project(&state);
    assert_eq!(p.lines().len(), 2);
    assert_eq!(p.lines()[0].shots.len(), 1);
    assert_eq!(p.lines()[1].shots.len(), 2);
    for shot in p.lines().iter().flat_map(|line| &line.shots) {
        assert_eq!(shot.credit.as_deref(), Some(&team));
    }
}

#[test]
fn inserting_a_shot_inherits_names_and_emails_at_the_storage_limit() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("insert.stalx");
    let team = SurveyCredit {
        surveyors: vec![Person {
            name: "a".repeat(512),
            email: Some("b".repeat(512)),
        }],
        ..Default::default()
    };
    let (state, line_id) = open_credits(&path, vec![team.clone()]);
    add_shot(&state, line_id, shot(1.0), ShotPlace::End);
    assert!(state.save_project(None).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert_eq!(credits(&state, line_id), vec![team.clone(), team]);
}

#[test]
fn promoting_a_stored_person_keeps_one_exact_identity_on_both_shots() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("promote.stalx");
    let stored = Person {
        name: "x".repeat(300),
        email: Some("y".repeat(300)),
    };
    let team = SurveyCredit {
        surveyors: vec![stored.clone()],
        ..Default::default()
    };
    let (state, line_id) = open_credits(&path, vec![SurveyCredit::default(), team.clone()]);
    let result = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: CreditEdit {
            add_surveyors: Some(vec![stored]),
            ..Default::default()
        },
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(credits(&state, line_id), [team.clone(), team]);
}

#[test]
fn replacing_a_role_preserves_distinct_long_names_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("names.stalx");
    let prefix = "x".repeat(299);
    let kept = vec![person(&format!("{prefix}A")), person(&format!("{prefix}B"))];
    let mut team = SurveyCredit {
        surveyors: kept.clone(),
        ..Default::default()
    };
    team.surveyors.push(person("Remove"));
    let (state, line_id) = open_credits(&path, vec![team]);
    let result = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: CreditEdit {
            set_surveyors: Some(kept.clone()),
            ..Default::default()
        },
    });
    assert!(result.success, "{:?}", result.error);
    assert!(state.save_project(None).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert_eq!(credits(&state, line_id)[0].surveyors, kept);
}

#[test]
fn large_role_edits_preserve_existing_members_through_save_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("team.stalx");
    let (state, line_id) = open_teams(&path, &[202]);
    let mut expected = credits(&state, line_id);
    let removed = expected[0].surveyors.remove(1);
    expected[0].date = day(7);
    for edit in [
        CreditEdit {
            set_date: Some(day(7)),
            ..Default::default()
        },
        CreditEdit {
            remove_surveyors: Some(vec![removed]),
            ..Default::default()
        },
    ] {
        let result = state.execute(Command::EditShotCredit {
            targets: CreditTargets::Line { line_id },
            edit,
        });
        assert!(result.success, "{:?}", result.error);
    }
    assert_eq!(credits(&state, line_id), expected);
    assert!(state.execute(Command::SaveProject { path: None }).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert_eq!(credits(&state, line_id), expected);
}

#[test]
fn replacing_a_large_team_keeps_the_201_remaining_surveyors_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("team.stalx");
    let (state, line_id) = open_teams(&path, &[202]);
    let mut expected = credits(&state, line_id);
    expected[0].surveyors.remove(1);
    let result = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: CreditEdit {
            set_surveyors: Some(expected[0].surveyors.clone()),
            ..Default::default()
        },
    });
    assert!(result.success, "{:?}", result.error);
    assert_eq!(credits(&state, line_id), expected);
    assert!(state.execute(Command::SaveProject { path: None }).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert_eq!(credits(&state, line_id), expected);
}

#[test]
fn the_combined_credit_limit_refuses_the_whole_selection_before_commit() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("team.stalx");
    let (state, line_id) = open_teams(&path, &[511, 512]);
    let mut expected = credits(&state, line_id);
    let edit = CreditEdit {
        add_explorers: Some(vec![person("Explorer")]),
        ..Default::default()
    };
    let result = state.execute(Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: edit.clone(),
    });
    assert!(!result.success);
    assert!(result.error.unwrap().contains("512"));
    assert_eq!(credits(&state, line_id), expected);
    assert_eq!(undo_len(&state), 0);
    assert!(!state.has_unsaved_changes());

    let id = shot_ids(&state, line_id)[0];
    assert!(edit_shots(&state, vec![(line_id, id)], edit).success);
    expected[0].explorers.push(person("Explorer"));
    assert!(state.execute(Command::SaveProject { path: None }).success);
    assert!(state.execute(Command::OpenProject { path }).success);
    assert_eq!(credits(&state, line_id), expected);
}

#[test]
fn converging_line_edits_share_the_result_with_an_already_matching_shot() {
    let state = state_with_project();
    let shots = (1..=28)
        .map(|i| ShotData {
            credit: Some(Arc::new(credit(&[], &[], day(i)))),
            ..shot(1.0)
        })
        .collect();
    let line_id = create_line(&state, None, shots);
    for edit in [
        CreditEdit {
            set_date: Some(day(8)),
            ..Default::default()
        },
        CreditEdit {
            add_surveyors: Some((0..200).map(|i| person(&format!("Diver {i}"))).collect()),
            ..Default::default()
        },
    ] {
        let expected = if edit.add_surveyors.is_some() { 200 } else { 0 };
        let result = state.execute(Command::EditShotCredit {
            targets: CreditTargets::Line { line_id },
            edit,
        });
        assert!(result.success, "{:?}", result.error);
        let p = project(&state);
        let shots = &p.line(line_id).unwrap().shots;
        let shared = shots[0].credit.as_ref().unwrap();
        assert_eq!(shared.date, day(8));
        assert_eq!(shared.surveyors.len(), expected);
        assert!(shots
            .iter()
            .all(|s| Arc::ptr_eq(s.credit.as_ref().unwrap(), shared)));
    }
}

#[test]
fn alternating_large_teams_share_each_date_edit_result() {
    use crate::models::survey::{LineMeta, StartAt};

    let mut p = Project::new("Alternating", None);
    let line_id = p
        .add_line(LineMeta::default(), StartAt::New, vec![shot(1.0); 90_000])
        .unwrap();
    let teams = ["A", "B"].map(|name| {
        Arc::new(SurveyCredit {
            surveyors: (0..512).map(|i| person(&format!("{name} {i}"))).collect(),
            ..Default::default()
        })
    });
    for (shot, team) in p.lines_mut()[0].shots.iter_mut().zip(teams.iter().cycle()) {
        shot.credit = Some(Arc::clone(team));
    }

    let cmd = Command::EditShotCredit {
        targets: CreditTargets::Line { line_id },
        edit: CreditEdit {
            set_date: Some(day(8)),
            ..Default::default()
        },
    };
    super::command_credit::apply(&mut p, &mut Record::default(), &cmd).unwrap();
    let shots = &p.line(line_id).unwrap().shots;
    assert!(!Arc::ptr_eq(
        shots[0].credit.as_ref().unwrap(),
        shots[1].credit.as_ref().unwrap()
    ));
    for (i, shot) in shots.iter().enumerate() {
        let team = shot.credit.as_ref().unwrap();
        assert_eq!(team.date, day(8));
        assert_eq!(team.surveyors[0], teams[i % 2].surveyors[0]);
        assert!(Arc::ptr_eq(team, shots[i % 2].credit.as_ref().unwrap()));
    }
}

#[test]
fn splitting_a_shared_team_by_date_rolls_back_at_the_expanded_people_limit() {
    use crate::models::survey::{LineMeta, StartAt};

    let mut p = Project::new("Teams", None);
    p.add_line(LineMeta::default(), StartAt::New, vec![shot(1.0); 2])
        .unwrap();
    p.set_placement(p.lines()[0].start, 0.0, 0.0).unwrap();
    let team = Arc::new(SurveyCredit {
        surveyors: (0..500).map(|i| person(&format!("Diver {i}"))).collect(),
        ..Default::default()
    });
    let first = &mut p.lines_mut()[0];
    for shot in &mut first.shots {
        shot.credit = Some(Arc::clone(&team));
    }
    let target = (first.id, first.shots[0].id);
    let mut line = first.clone();
    line.shots.truncate(1);
    let mut start = first.shots[1].to;
    for id in 1..4_000 {
        line.id = id;
        line.start = start;
        start = p.mint_station(format!("S{id}")).unwrap();
        line.shots[0].to = start;
        line.shots[0].uuid = format!("shot-{id}");
        line.assign_session_shot_ids();
        p.lines_mut().push(line.clone());
        p.observe_line_id(id);
    }
    // A separate allocation with the same value still counts only once.
    p.lines_mut()[0].shots[1].credit = Some(Arc::new((*team).clone()));
    assert!(p.is_valid());
    let state = AppState::new().unwrap();
    state.set_project_for_tests(p.clone());
    let result = edit_shots(
        &state,
        vec![target],
        CreditEdit {
            set_date: Some(day(7)),
            ..Default::default()
        },
    );
    assert!(!result.success);
    assert!(result.error.unwrap().contains("2000000 credited people"));
    assert_eq!(project(&state), p);
    assert!(!state.has_unsaved_changes());
    assert_eq!(undo_len(&state), 0);
}

#[test]
fn splitting_at_the_expanded_people_limit_rolls_back_and_leaves_original_intact() {
    use crate::models::survey::{LineMeta, SplitOptions, StartAt};
    use crate::models::SplitAt;
    use crate::persistence::stalx_v2::{encode, Extras, Mode};

    let teams: Vec<_> = (0..16)
        .map(|t| {
            Arc::new(SurveyCredit {
                explorers: (0..500).map(|i| person(&format!("{t}-{i}"))).collect(),
                ..Default::default()
            })
        })
        .collect();
    let mut p = Project::new("Shared teams", None);
    // 4000 line/team pairs of 500 people. Both shots on the first line
    // use one team, so a split adds one more pair.
    for n in 0..251 {
        let count = match n {
            0 => 2,
            1 => 15,
            _ => 16,
        };
        let id = p
            .add_line(LineMeta::default(), StartAt::New, vec![shot(1.0); count])
            .unwrap();
        let line = p.line_mut(id).unwrap();
        for (i, shot) in line.shots.iter_mut().enumerate() {
            shot.credit = Some(Arc::clone(&teams[if n == 0 { 0 } else { i }]));
        }
        let start = line.start;
        p.set_placement(start, 0.0, 0.0).unwrap();
    }
    let first = p.lines()[0].id;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("boundary.stalx");
    let original = encode(&p, &Extras::default(), Mode::Normal).unwrap();
    std::fs::write(&path, &original).unwrap();
    let state = AppState::new().unwrap();
    let opened = state.execute(Command::OpenProject { path: path.clone() });
    assert!(opened.success, "{:?}", opened.error);
    let result = run_model(&state, |p| {
        p.split_line(
            first,
            SplitAt::Station { station_index: 1 },
            &SplitOptions {
                name_a: "Front".to_string(),
                name_b: "Back".to_string(),
                color_a: "#112233".to_string(),
                color_b: "#334455".to_string(),
            },
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    });
    assert!(!result.success);
    assert!(result.error.unwrap().contains("2000000 credited people"));
    assert_eq!(std::fs::read(path).unwrap(), original);
    assert_eq!(project(&state).lines().len(), p.lines().len());
    assert!(!state.has_unsaved_changes());
    assert_eq!(undo_len(&state), 0);
}
