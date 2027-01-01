//! What an open from SpeleoDB may replace at a project's cache path, end to end
//! against a loopback SpeleoDB: never a project the user unlinked without asking,
//! and never more than the user agreed to when they reopen the project over its own
//! unsaved changes. And what a conversion to an unmanaged file leaves there: nothing,
//! once the file the user chose provably holds it all.
//!
//! All data is synthetic: the server is `speleodb_base_survey_tests`' loopback one.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::recent_projects::take_trashed_for_tests;
use super::speleodb_base_survey_tests::{
    downloaded_survey, open_for_editing, open_link, raw_mark, revision, save, set_elevation, setup,
    signed_in, survey_at, Repo, BASE, ID, NAME, NEWER,
};
use super::speleodb_cache::LocalEditsPolicy;
use super::speleodb_cache_install::ShownLocalEdits;
use super::speleodb_local_state::{cache_path_in, TestCacheRoot};
use super::stalx_fixtures::{legacy_linked_project, link_on_disk, relink, write_v2};
use super::AppState;
use crate::core::Command;
use crate::models::DivePlanSnapshot;
use crate::speleodb::{SpeleoDbAction, SpeleoErrorDto, SpeleoOpenResult, SpeleoReleaseContext};

/// Everything a test needs around one downloaded copy of [`ID`].
struct Bench {
    temp: tempfile::TempDir,
    _cache: TestCacheRoot,
    endpoint: String,
    repo: std::sync::Arc<Mutex<Repo>>,
    dest: PathBuf,
}

impl Bench {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("temp");
        let cache = TestCacheRoot::set(temp.path());
        let (endpoint, repo, dest) = setup(temp.path(), None);
        Self {
            temp,
            _cache: cache,
            endpoint,
            repo,
            dest,
        }
    }

    /// Where the user saves the converted project: outside the app's folders.
    fn kept(&self) -> PathBuf {
        self.temp.path().join("my copy.stalx")
    }

    fn plans_beside(&self, stalx: &Path) -> PathBuf {
        stalx.with_extension("plnx")
    }

    fn someone_uploads(&self) {
        self.repo
            .lock()
            .expect("repo")
            .push(NEWER, revision(&self.endpoint, Some(3.0)));
    }

    /// What Home's open sends, over `dest` as the cached copy.
    #[expect(clippy::result_large_err, reason = "the open's own error type")]
    fn open(
        &self,
        state: &AppState,
        discard_unsaved: Option<&SpeleoReleaseContext>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        state.speleodb_open_project(ID.to_owned(), NAME.to_owned(), None, discard_unsaved)
    }

    /// The prompt's "replace it" over the time it showed.
    #[expect(clippy::result_large_err, reason = "the open's own error type")]
    fn replace(
        &self,
        state: &AppState,
        shown: Option<String>,
    ) -> Result<SpeleoOpenResult, SpeleoErrorDto> {
        state.speleodb_pull_project_to(
            &self.dest,
            ID.to_owned(),
            NAME.to_owned(),
            None,
            LocalEditsPolicy::Discard,
            Some(ShownLocalEdits {
                last_edit_at: shown,
            }),
        )
    }

    /// "Save as an unmanaged file", as the frontend runs it: the copy, the unlink,
    /// the copy opened. Returns what the clean-up after it says.
    fn convert(&self, state: &AppState) -> bool {
        self.convert_up_to_the_clean_up(state);
        state.speleodb_remove_detached_copy(&self.dest)
    }

    fn convert_up_to_the_clean_up(&self, state: &AppState) {
        let saved = state.execute(Command::SaveProject {
            path: Some(self.kept()),
        });
        assert!(saved.unlinked_copy_path.is_some(), "{:?}", saved.error);
        state.speleodb_unlink().expect("unlink");
        assert!(state.open_project(self.kept()).success, "open the copy");
    }
}

fn recents(state: &AppState) -> Vec<PathBuf> {
    state
        .get_recent_projects()
        .into_iter()
        .map(|p| p.file_path)
        .collect()
}

/// The time the refusal over the user's own file shows; `None` when nothing refused.
fn refused_as_unlinked(outcome: Result<SpeleoOpenResult, SpeleoErrorDto>) -> Option<String> {
    let refused = outcome.err()?;
    assert_eq!(refused.action, SpeleoDbAction::UnpushedLocalEdits);
    let local = refused.unpushed_local?;
    assert_eq!(local.unlinked, Some(true));
    assert_eq!(
        local.other_owner, None,
        "the owner record is about the copy it came from"
    );
    local.last_edit_at
}

// --- the user's own file at the cached copy's path ------------------------------

/// The reported loss: the file a conversion left at the cache path, opened from
/// Recents, edited and saved, was replaced by the next open from SpeleoDB without a
/// word. A legacy file is refused alike.
///
/// Injection: read an unlinked file as `CachedLink::Absent` and the open succeeds,
/// with the saved edit gone.
#[test]
fn work_saved_in_an_unlinked_file_is_never_replaced_without_asking() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        bench.convert_up_to_the_clean_up(&state);
        assert!(state.open_project(bench.dest.clone()).success);
        set_elevation(&state, Some(77.0));
        save(&state);
        assert!(state.close_project().success);
        let before = std::fs::read(&bench.dest).expect("the file");

        let shown = refused_as_unlinked(bench.open(&state, None));
        assert!(shown.is_some(), "the prompt can say when it was saved");
        assert_eq!(std::fs::read(&bench.dest).expect("the file"), before);
        assert_eq!(
            survey_at(&bench.dest).settings.surface_elevation,
            Some(77.0)
        );

        // Open right now, it is still the user's own file.
        assert!(state.open_project(bench.dest.clone()).success);
        assert!(refused_as_unlinked(bench.open(&state, None)).is_some());
        assert!(state.close_project().success);

        std::fs::remove_file(&bench.dest).expect("make room");
        legacy_linked_project(&bench.dest, None);
        assert!(refused_as_unlinked(bench.open(&state, None)).is_some());
    });
}

/// Agreeing to replace the file covers the file the prompt was about: saved again
/// since, it is asked about again; unchanged, it is replaced.
///
/// Injection: leave the file's time out of the refusal and the second save is lost.
#[test]
fn replacing_an_unlinked_file_covers_only_what_was_shown() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        write_v2(&bench.dest, "Mine", None);
        let state = signed_in(&bench.endpoint);
        let shown = refused_as_unlinked(bench.open(&state, None));
        assert!(shown.is_some());

        write_v2(&bench.dest, "Mine, saved again", None);
        std::fs::File::options()
            .write(true)
            .open(&bench.dest)
            .and_then(|file| {
                file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))
            })
            .expect("a later save");
        let newer = refused_as_unlinked(bench.replace(&state, shown.clone()));
        assert!(newer.is_some() && newer != shown, "{newer:?}");
        assert_eq!(survey_at(&bench.dest).name, "Mine, saved again");

        bench.replace(&state, newer).expect("agreed to");
        let link = link_on_disk(&bench.dest).expect("the project's copy again");
        assert_eq!(link.base_commit_sha.as_deref(), Some(BASE));
    });
}

/// Saved or edited again while SpeleoDB is answering, the file is no longer the one
/// agreed to: nothing is replaced. A local project stays editable meanwhile.
///
/// Injection: pass no agreement to `replace_cache_as_agreed` and both are lost.
#[test]
fn a_file_changed_during_the_download_is_not_replaced() {
    for open in [false, true] {
        crate::test_helpers::with_isolated_config(|| {
            let bench = Bench::new();
            write_v2(&bench.dest, "Mine", None);
            let state = std::sync::Arc::new(signed_in(&bench.endpoint));
            let shown = refused_as_unlinked(bench.open(&state, None));
            if open {
                assert!(state.open_project(bench.dest.clone()).success);
            }
            let (during, dest) = (std::sync::Arc::clone(&state), bench.dest.clone());
            bench.repo.lock().expect("repo").during_download = Some(Box::new(move || {
                if open {
                    set_elevation(&during, Some(5.0));
                } else {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    write_v2(&dest, "Mine, saved again", None);
                }
            }));

            let refused = bench
                .replace(&state, shown)
                .expect_err("not what was shown");

            if open {
                assert_eq!(refused.project_changed, Some(true));
                let kept = state.get_project_state().expect("still open");
                assert_eq!(kept.settings.surface_elevation, Some(5.0));
            } else {
                let now = refused.unpushed_local.expect("asked about again");
                assert_eq!(now.unlinked, Some(true));
                assert_eq!(survey_at(&bench.dest).name, "Mine, saved again");
            }
            assert_eq!(link_on_disk(&bench.dest), None, "open: {open}");
        });
    }
}

/// The install waits its turn behind another lock operation, which may be on the
/// network for a while. An edit made during that wait counts like any other.
///
/// Injection: check the agreement before the wait instead of after it.
#[test]
fn an_edit_made_while_the_install_waits_is_not_replaced() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        write_v2(&bench.dest, "Mine", None);
        let state = std::sync::Arc::new(signed_in(&bench.endpoint));
        let shown = refused_as_unlinked(bench.open(&state, None));
        assert!(state.open_project(bench.dest.clone()).success);
        let (answered, waiting) = std::sync::mpsc::channel();
        bench.repo.lock().expect("repo").during_download = Some(Box::new(move || {
            let _ = answered.send(());
        }));

        let operation = state.speleodb_lock_ops_guard();
        let refused = std::thread::scope(|scope| {
            let replace = scope.spawn(|| {
                let _cache = TestCacheRoot::set(bench.temp.path());
                bench.replace(&state, shown)
            });
            waiting.recv().expect("the download was asked for");
            // Long enough for the small download to reach the wait.
            std::thread::sleep(std::time::Duration::from_millis(500));
            set_elevation(&state, Some(5.0));
            drop(operation);
            replace.join().expect("the open does not panic")
        })
        .expect_err("not what was shown");

        assert_eq!(refused.project_changed, Some(true));
        let kept = state.get_project_state().expect("still open");
        assert_eq!(kept.settings.surface_elevation, Some(5.0));
        assert_eq!(link_on_disk(&bench.dest), None);
    });
}

// --- the conversion's leftover --------------------------------------------------

/// The conversion leaves nothing behind: the cache copy is in the trash, Recents
/// offers only the file the user chose, and the next open from SpeleoDB downloads
/// without a question. Unsaved edits are in the chosen file; saved first in the copy
/// too (as the frontend does), they do not stop the clean-up.
///
/// Injection: skip the clean-up and Recents still offers the cache file.
#[test]
fn a_conversion_leaves_no_second_copy_behind() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        set_elevation(&state, Some(12.5));
        save(&state);
        let _ = take_trashed_for_tests();

        assert!(bench.convert(&state), "removed");

        assert!(!bench.dest.exists());
        assert!(
            !bench.dest.parent().expect("dir").exists(),
            "nor its folder, with nothing else in it"
        );
        assert_eq!(take_trashed_for_tests().len(), 1, "through the trash");
        assert_eq!(recents(&state), [bench.kept()]);
        assert_eq!(state.open_project_path(), Some(bench.kept()));
        assert_eq!(
            survey_at(&bench.kept()).settings.surface_elevation,
            Some(12.5)
        );

        assert!(state.close_project().success);
        bench.open(&state, None).expect("nothing in the way");
        assert_eq!(survey_at(&bench.dest), downloaded_survey(BASE, &bench.repo));
    });
}

/// A copy an earlier version downloaded is a SQLite file until its first save. The
/// unlink converts it, and it goes like any other.
#[test]
fn a_converted_legacy_copy_goes_too() {
    crate::app_dirs::init_for_test();
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let mut link = super::stalx_fixtures::fixture_link(&bench.endpoint, false);
        link.project_id = ID.to_owned();
        legacy_linked_project(&bench.dest, Some(&link));
        let state = signed_in(&bench.endpoint);
        assert!(state.open_project(bench.dest.clone()).success);
        assert!(bench.convert(&state));
        assert!(!bench.dest.exists());
    });
}

/// The clean-up removes only what the open project provably holds: a cache file with
/// other content, one that is linked or open, a file outside the cache, and anything
/// while no converted project is open all stay.
///
/// Injection: drop the survey comparison and the edited file goes.
#[test]
fn the_clean_up_keeps_whatever_the_converted_project_does_not_hold() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        bench.convert_up_to_the_clean_up(&state);
        let unlinked = std::fs::read(&bench.dest).expect("the leftover");

        // Edited and saved since.
        assert!(state.open_project(bench.dest.clone()).success);
        assert!(!state.speleodb_remove_detached_copy(&bench.dest), "open");
        set_elevation(&state, Some(77.0));
        save(&state);
        assert!(state.open_project(bench.kept()).success);
        assert!(!state.speleodb_remove_detached_copy(&bench.dest), "edited");
        assert!(bench.dest.exists());

        // Linked: the project was opened from SpeleoDB again.
        std::fs::write(&bench.dest, &unlinked).expect("the leftover as it was");
        relink(
            &bench.dest,
            Some(&super::stalx_fixtures::fixture_link(&bench.endpoint, false)),
        );
        assert!(!state.speleodb_remove_detached_copy(&bench.dest), "linked");

        // Not a cached copy at all, whatever it holds.
        let elsewhere = bench.temp.path().join("elsewhere.stalx");
        std::fs::write(&elsewhere, &unlinked).expect("a twin");
        assert!(!state.speleodb_remove_detached_copy(&elsewhere), "outside");
        assert!(elsewhere.exists());

        std::fs::write(&bench.dest, &unlinked).expect("the leftover as it was");
        assert!(state.close_project().success);
        assert!(
            !state.speleodb_remove_detached_copy(&bench.dest),
            "no project open to hold it"
        );
        assert!(bench.dest.exists());
        assert!(state.open_project(bench.kept()).success);
        assert!(state.speleodb_remove_detached_copy(&bench.dest));
    });
}

/// A cache folder that is a link to one of the user's own is never reached through.
#[cfg(unix)]
#[test]
fn the_clean_up_never_follows_a_linked_folder() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        bench.convert_up_to_the_clean_up(&state);
        let folder = bench.dest.parent().expect("dir").to_path_buf();
        let users = bench.temp.path().join("my caves");
        std::fs::rename(&folder, &users).expect("move");
        std::os::unix::fs::symlink(&users, &folder).expect("symlink");

        assert!(!state.speleodb_remove_detached_copy(&bench.dest));
        assert!(users.join("project.stalx").exists());
    });
}

/// Dive plans sit beside the project file, so removing the cache copy would strand
/// them: they are copied beside the chosen file, and stay for the project's next
/// download. Plans already beside the chosen file are never overwritten; the cache
/// copy then stays.
///
/// Injection: drop the plan copy and the converted project lists no plan.
#[test]
fn dive_plans_follow_a_converted_project() {
    crate::test_helpers::with_isolated_config(|| {
        let plan = || serde_json::from_str::<DivePlanSnapshot>("{}").expect("an empty plan");
        let named = |state: &AppState| -> Vec<String> {
            let plans = state.list_dive_plans().expect("plans");
            plans.into_iter().map(|p| p.name).collect()
        };
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        state
            .save_dive_plan(None, "Sump dive".to_owned(), plan())
            .expect("save a plan");

        assert!(bench.convert(&state));
        assert_eq!(named(&state), ["Sump dive"], "with the converted project");
        assert!(!bench.dest.exists());
        assert!(bench.plans_beside(&bench.dest).exists(), "and in the cache");

        // Converting again preserves the previous destination under its backup name.
        assert!(state.close_project().success);
        bench.open(&state, None).expect("open");
        assert!(state.open_project(bench.dest.clone()).success);
        assert_eq!(named(&state), ["Sump dive"]);
        let kept = bench.plans_beside(&bench.kept());
        let previous = std::fs::read(&kept).expect("previous plans");
        bench.convert_up_to_the_clean_up(&state);
        assert_eq!(
            std::fs::read(kept.with_extension("plnx.backup")).expect("backup"),
            previous
        );
        assert_eq!(named(&state), ["Sump dive"]);

        // Losing the new stamp before cleanup must still keep the cache.
        rusqlite::Connection::open(&kept)
            .expect("existing plans")
            .execute("UPDATE plnx_meta SET project_id = NULL", [])
            .expect("timestamp-only ownership");
        let theirs = std::fs::read(bench.plans_beside(&bench.kept())).expect("plans");
        assert!(!state.speleodb_remove_detached_copy(&bench.dest), "kept");
        assert!(bench.dest.exists());
        assert_eq!(
            std::fs::read(bench.plans_beside(&bench.kept())).expect("plans"),
            theirs
        );
    });
}

/// A plan file that could run its own SQL is not carried along: the conversion
/// itself stands, the file stays where it was, unread, and nothing is made
/// beside the converted project.
#[test]
fn a_hostile_plan_file_is_not_copied_with_a_converted_project() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        state
            .save_dive_plan(
                None,
                "Sump dive".to_owned(),
                serde_json::from_str("{}").expect("an empty plan"),
            )
            .expect("save a plan");
        let plans = bench.plans_beside(&bench.dest);
        rusqlite::Connection::open(&plans)
            .and_then(|conn| {
                conn.execute_batch(
                    "CREATE TRIGGER t AFTER INSERT ON dive_plans
                     BEGIN DELETE FROM dive_plans; END;",
                )
            })
            .expect("tamper");
        let before = std::fs::read(&plans).expect("plans");

        assert!(!bench.convert(&state), "the cached copy is kept");

        assert!(bench.dest.exists());
        assert_eq!(std::fs::read(&plans).expect("plans"), before);
        assert!(!bench.plans_beside(&bench.kept()).exists());
    });
}

// --- reopening a project over its own unsaved changes ----------------------------

/// "Discard changes" on the way into the same project does discard them, whatever
/// SpeleoDB answers: the newer revision is installed, or the copy opens as it is
/// saved. It was refused over the very changes the user had just given up, or, with
/// nothing newer on SpeleoDB, opened with them still there.
///
/// Injection: drop the consent (`discard_unsaved: None`) and the first case is
/// refused; drop `close_given_up_session` and the others keep the edit.
#[test]
fn reopening_over_a_discarded_unsaved_edit_drops_it() {
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Server {
        Newer,
        Same,
        NoReply,
        SignedOut,
    }
    for server in [
        Server::Newer,
        Server::Same,
        Server::NoReply,
        Server::SignedOut,
    ] {
        crate::test_helpers::with_isolated_config(|| {
            let bench = Bench::new();
            let state = open_for_editing(&bench.endpoint, &bench.dest);
            set_elevation(&state, Some(12.5));
            match server {
                Server::Newer => bench.someone_uploads(),
                Server::Same => {}
                Server::NoReply => bench.repo.lock().expect("repo").lose_reads = true,
                Server::SignedOut => state.speleodb_forget(),
            }
            let agreed = state.speleodb_consent_context().expect("a linked project");

            let opened = bench
                .open(&state, Some(&agreed))
                .unwrap_or_else(|e| panic!("{server:?}: refused: {}", e.message));

            assert_ne!(opened.has_unpushed_edits, Some(true), "{server:?}");
            assert!(
                !state.has_open_project(),
                "{server:?}: a load reads the file"
            );
            assert!(state.open_project(bench.dest.clone()).success);
            let expected = if server == Server::Newer { NEWER } else { BASE };
            let link = open_link(&state);
            assert_eq!(link.base_commit_sha.as_deref(), Some(expected));
            assert!(!link.has_unpushed_edits, "{server:?}");
            assert!(!raw_mark(&bench.dest), "{server:?}");
            assert_eq!(
                survey_at(&bench.dest),
                downloaded_survey(expected, &bench.repo),
                "{server:?}"
            );
        });
    }
}

/// The consent is for the unsaved changes alone: work saved in the copy is still
/// protected, and a refusal leaves the open project as it was, unsaved edit included.
///
/// Injection: treat the consent as a discard and the saved edit is replaced; have the
/// refusal name the saved edit's time alone and the discard it offers is refused.
#[test]
fn discarding_unsaved_changes_never_gives_up_saved_ones() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        set_elevation(&state, Some(12.5));
        save(&state);
        set_elevation(&state, Some(20.0));
        bench.someone_uploads();
        let agreed = state.speleodb_consent_context().expect("a linked project");

        let refused = bench
            .open(&state, Some(&agreed))
            .expect_err("the saved edit is protected");

        assert_eq!(refused.action, SpeleoDbAction::UnpushedLocalEdits);
        let shown = refused.unpushed_local.expect("what the prompt needs");
        assert_eq!(shown.unlinked, None);
        assert!(state.has_unsaved_changes(), "nothing was dropped");
        assert_eq!(
            survey_at(&bench.dest).settings.surface_elevation,
            Some(12.5)
        );

        // "Discard my changes" on that prompt is about everything it named.
        bench
            .replace(&state, shown.last_edit_at)
            .expect("agreed to");
        assert_eq!(
            survey_at(&bench.dest),
            downloaded_survey(NEWER, &bench.repo)
        );
    });
}

/// With nothing newer on SpeleoDB, saved un-uploaded work opens as it is, without the
/// unsaved edit on top of it.
#[test]
fn saved_work_reopens_without_the_discarded_edit() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        set_elevation(&state, Some(12.5));
        save(&state);
        set_elevation(&state, Some(20.0));
        let agreed = state.speleodb_consent_context().expect("a linked project");

        let opened = bench.open(&state, Some(&agreed)).expect("open");

        assert_eq!(opened.has_unpushed_edits, Some(true));
        assert!(state.open_project(bench.dest.clone()).success);
        let open = state.get_project_state().expect("open");
        assert_eq!(open.settings.surface_elevation, Some(12.5));
        assert!(open_link(&state).has_unpushed_edits);
    });
}

/// An edit made after the question went on screen was never agreed to, and neither
/// was another project's: nothing is replaced or closed.
///
/// Injection: skip the comparison with what was shown and the later edit is lost.
#[test]
fn a_consent_about_something_else_discards_nothing() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        set_elevation(&state, Some(12.5));
        let agreed = state.speleodb_consent_context().expect("a linked project");
        set_elevation(&state, Some(20.0));
        bench.someone_uploads();

        let refused = bench
            .open(&state, Some(&agreed))
            .expect_err("edited since the question");
        assert_eq!(refused.project_changed, Some(true));

        let agreed = state.speleodb_consent_context().expect("a linked project");
        let other = "22222222-2222-2222-2222-222222222222";
        let refused = state
            .speleodb_open_project(other.to_owned(), "Other".to_owned(), None, Some(&agreed))
            .expect_err("agreed to for another project");
        assert_eq!(refused.project_changed, Some(true));
        assert!(!cache_path_in(bench.temp.path(), other).exists());

        let open = state.get_project_state().expect("still open");
        assert_eq!(open.settings.surface_elevation, Some(20.0));
    });
}

#[test]
fn deleting_the_last_dive_plan_does_not_block_detach_cleanup() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let state = open_for_editing(&bench.endpoint, &bench.dest);
        let plan = serde_json::from_str::<DivePlanSnapshot>("{}").expect("empty plan");
        let meta = state
            .save_dive_plan(None, "Temporary plan".to_owned(), plan)
            .expect("save plan");
        state.delete_dive_plan(meta.id).expect("delete plan");
        assert!(bench.plans_beside(&bench.dest).exists());
        assert!(state.list_dive_plans().expect("list").is_empty());

        assert!(
            bench.convert(&state),
            "empty owned .plnx must not block removing detached cache copy"
        );
        assert!(!bench.dest.exists());
    });
}

#[test]
fn discarding_unlinked_project_does_not_adopt_its_dive_plans_for_unrelated_remote_project() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        // Build closed unlinked project A at the cache path with a shotless line (station 0).
        let mut proj_a = crate::models::survey::Project::new("Local A".to_owned(), None);
        proj_a.ensure_id();
        let line_a = proj_a
            .add_line(
                crate::models::survey::LineMeta {
                    name: Some("Shotless".to_owned()),
                    color: "#336699".to_owned(),
                    ..Default::default()
                },
                crate::models::survey::StartAt::New,
                Vec::new(),
            )
            .expect("shotless line");
        let start_a = proj_a.line(line_a).expect("line").start;
        proj_a.placements.push(crate::models::survey::Placement {
            station: start_a,
            x: 0.0,
            y: 0.0,
        });
        let owner_a = crate::persistence::plnx::PlanOwner::of(&proj_a);
        std::fs::create_dir_all(bench.dest.parent().expect("dir")).expect("mkdir");
        let bytes_a = crate::persistence::stalx_v2::encode(
            &proj_a,
            &crate::persistence::stalx_v2::Extras::default(),
            crate::persistence::stalx_v2::Mode::Normal,
        )
        .expect("encode A");
        std::fs::write(&bench.dest, bytes_a).expect("write A");

        let state = signed_in(&bench.endpoint);
        assert!(state.open_project(bench.dest.clone()).success);
        let mut snap: DivePlanSnapshot = serde_json::from_str("{}").expect("empty plan");
        snap.origin = Some(crate::models::StationRef::new(line_a, 0));
        state
            .save_dive_plan(None, "Project A plan".to_owned(), snap)
            .expect("save A plan");
        assert!(state.close_project().success);

        // Unrelated SpeleoDB project B also starts at station ID 0; discard A and download B.
        let shown = refused_as_unlinked(bench.open(&state, None));
        assert!(shown.is_some());
        bench.replace(&state, shown).expect("replace A with B");

        assert!(state.open_project(bench.dest.clone()).success);
        assert!(
            state.list_dive_plans().expect("list B plans").is_empty(),
            "unrelated remote project B must not adopt discarded unlinked project A's plans"
        );
        let stored_owner =
            crate::persistence::plnx::PlnxStore::probe_owner(&bench.plans_beside(&bench.dest))
                .expect("probe")
                .expect("owner");
        assert_eq!(stored_owner.project_id, owner_a.project_id);
    });
}

#[test]
fn discarding_unlinked_project_does_not_adopt_its_dive_plans_for_legacy_download_sharing_created_at(
) {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        // Build closed unlinked v2 project A at the cache path with a UUID-stamped `.plnx`.
        let mut proj_a = crate::models::survey::Project::new("Local A".to_owned(), None);
        proj_a.ensure_id();
        let shared_created_at = proj_a.created_at;
        let line_a = proj_a
            .add_line(
                crate::models::survey::LineMeta {
                    name: Some("Shotless".to_owned()),
                    color: "#336699".to_owned(),
                    ..Default::default()
                },
                crate::models::survey::StartAt::New,
                Vec::new(),
            )
            .expect("shotless line");
        let start_a = proj_a.line(line_a).expect("line").start;
        proj_a.placements.push(crate::models::survey::Placement {
            station: start_a,
            x: 0.0,
            y: 0.0,
        });
        let owner_a = crate::persistence::plnx::PlanOwner::of(&proj_a);
        std::fs::create_dir_all(bench.dest.parent().expect("dir")).expect("mkdir");
        let bytes_a = crate::persistence::stalx_v2::encode(
            &proj_a,
            &crate::persistence::stalx_v2::Extras::default(),
            crate::persistence::stalx_v2::Mode::Normal,
        )
        .expect("encode A");
        std::fs::write(&bench.dest, bytes_a).expect("write A");

        let state = signed_in(&bench.endpoint);
        assert!(state.open_project(bench.dest.clone()).success);
        let mut snap: DivePlanSnapshot = serde_json::from_str("{}").expect("empty plan");
        snap.origin = Some(crate::models::StationRef::new(line_a, 0));
        state
            .save_dive_plan(None, "Project A plan".to_owned(), snap)
            .expect("save A plan");
        assert!(state.close_project().success);

        // Push a LEGACY SQLite revision for unrelated SpeleoDB project B that
        // shares the exact `created_at` timestamp of unlinked project A.
        let mut legacy_b = stalagmight_legacy::LegacyProject::new("Remote B".to_owned(), None);
        legacy_b.created_at = shared_created_at;
        legacy_b.add_line(stalagmight_legacy::models::LineData {
            name: Some("Shotless B".to_owned()),
            ..Default::default()
        });
        let legacy_b_bytes =
            stalagmight_legacy::write_v18(&legacy_b, &stalagmight_legacy::LegacyExtras::default())
                .expect("write legacy B");
        bench.repo.lock().expect("repo").push(NEWER, legacy_b_bytes);

        let shown = refused_as_unlinked(bench.open(&state, None));
        assert!(shown.is_some());
        bench
            .replace(&state, shown)
            .expect("replace A with legacy B");

        assert!(state.open_project(bench.dest.clone()).success);
        assert!(
            state.list_dive_plans().expect("list B plans").is_empty(),
            "legacy download sharing created_at must not adopt discarded unlinked project A's plans"
        );
        let stored_owner =
            crate::persistence::plnx::PlnxStore::probe_owner(&bench.plans_beside(&bench.dest))
                .expect("probe")
                .expect("owner");
        assert_eq!(stored_owner.project_id, owner_a.project_id);
    });
}

#[test]
fn discarding_unlinked_project_sets_aside_timestamp_only_plnx_sharing_created_at() {
    crate::test_helpers::with_isolated_config(|| {
        let bench = Bench::new();
        let mut legacy_a = stalagmight_legacy::LegacyProject::new("Local A".to_owned(), None);
        let shared_created_at = legacy_a.created_at;
        legacy_a.add_line(stalagmight_legacy::models::LineData {
            name: Some("Shotless A".to_owned()),
            ..Default::default()
        });
        let legacy_a_bytes =
            stalagmight_legacy::write_v18(&legacy_a, &stalagmight_legacy::LegacyExtras::default())
                .expect("write legacy A");
        std::fs::create_dir_all(bench.dest.parent().expect("dir")).expect("mkdir");
        std::fs::write(&bench.dest, legacy_a_bytes).expect("write A");

        let state = signed_in(&bench.endpoint);
        assert!(state.open_project(bench.dest.clone()).success);
        let mut snap: DivePlanSnapshot = serde_json::from_str("{}").expect("empty plan");
        snap.origin = Some(crate::models::StationRef::new(0, 0));
        state
            .save_dive_plan(None, "Legacy A plan".to_owned(), snap)
            .expect("save A plan");
        assert!(state.close_project().success);

        let plans_path = bench.plans_beside(&bench.dest);
        let owner_a = crate::persistence::plnx::PlnxStore::probe_owner(&plans_path)
            .expect("probe A")
            .expect("owner A");
        assert_eq!(
            owner_a.project_id, None,
            "legacy .plnx must be timestamp-only before replacement"
        );

        // Push unrelated SpeleoDB project B sharing the exact created_at timestamp.
        let mut proj_b = crate::models::survey::Project::new("Remote B".to_owned(), None);
        proj_b.created_at = shared_created_at;
        proj_b.modified_at = shared_created_at;
        proj_b.ensure_id();
        let line_b = proj_b
            .add_line(
                crate::models::survey::LineMeta {
                    name: Some("Shotless B".to_owned()),
                    color: "#336699".to_owned(),
                    ..Default::default()
                },
                crate::models::survey::StartAt::New,
                Vec::new(),
            )
            .expect("line B");
        let start_b = proj_b.line(line_b).expect("line B").start;
        proj_b.placements.push(crate::models::survey::Placement {
            station: start_b,
            x: 0.0,
            y: 0.0,
        });
        let bytes_b = crate::persistence::stalx_v2::encode(
            &proj_b,
            &crate::persistence::stalx_v2::Extras::default(),
            crate::persistence::stalx_v2::Mode::Normal,
        )
        .expect("encode B");
        bench.repo.lock().expect("repo").push(NEWER, bytes_b);

        // Verify rollback: if writing the cache file fails, the backed-up .plnx
        // is restored to its original path intact.
        let obstacle = crate::persistence::stalx_v2::temp_path(&bench.dest);
        std::fs::create_dir(&obstacle).expect("plant temp obstacle");
        let shown_blocked = refused_as_unlinked(bench.open(&state, None));
        assert!(shown_blocked.is_some());
        assert!(bench.replace(&state, shown_blocked).is_err());
        assert!(
            plans_path.exists(),
            "failed cache install must roll back the backed-up .plnx"
        );
        std::fs::remove_dir(&obstacle).expect("remove temp obstacle");

        let shown = refused_as_unlinked(bench.open(&state, None));
        assert!(shown.is_some());
        bench.replace(&state, shown).expect("replace A with B");

        assert!(
            !plans_path.exists(),
            "timestamp-only .plnx matching incoming created_at must be moved aside"
        );
        assert!(
            crate::persistence::plnx::PlnxStore::previous_backup(&plans_path, &owner_a).is_some(),
            "discarded project's .plnx must be preserved as a backup"
        );
        assert!(state.open_project(bench.dest.clone()).success);
        assert!(
            state.list_dive_plans().expect("list B plans").is_empty(),
            "unrelated remote project B must not adopt discarded legacy project A's timestamp-only plans"
        );
    });
}
