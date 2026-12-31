//! [#206]/[#207]/[#200] The SpeleoDB project RECORD: fold the server's project
//! name into the local file, and create the record (publish a local project onto
//! the server).
//!
//! Split out of `core/state/speleodb.rs` (which is frozen at the file-size ratchet
//! warn line) into a sibling `impl AppState` block, alongside the #215 admin split.
//! Remote metadata writes require an acquired editing session and fresh server
//! verification of permission and lock ownership. Server enforcement remains the
//! final fence.
//!
//! The create POST is the one non-idempotent call in the family: a retry would mint
//! a second project, so every deterministic failure has to be caught before it.
//! Lock release and file-access checks live in `speleodb_admin`.

use super::speleodb::{local_dto, validate_project_id, MANAGED_PROJECT_TYPE};
use super::speleodb_push::PushOutcome;
use super::AppState;
use crate::speleodb::client;
use crate::speleodb::contract::{dto_for_error, Endpoint};
use crate::speleodb::{
    SpeleoDbError, SpeleoErrorDto, SpeleoPublishParams, SpeleoPublishResult, Visibility,
};

/// [sdk#3] What the publish result reports about the first upload's undo history:
/// `Some(true)` only when that upload LANDED with the history left out to fit the
/// server's size limit. An upload that failed or was refused reports nothing - the
/// project stays dirty and the later Save Changes reports its own outcome.
fn publish_undo_history_omitted(upload: &Result<PushOutcome, SpeleoErrorDto>) -> Option<bool> {
    matches!(
        upload,
        Ok(PushOutcome::Confirmed {
            undo_history_omitted: true
        })
    )
    .then_some(true)
}

/// The canonical SpeleoDB wire label for a visibility ([#206]/[#207]). The server's
/// `CustomChoiceField` accepts the enum NAME case-insensitively on input; we send the
/// UPPERCASE label it returns so a round-trip is byte-identical.
fn visibility_label(visibility: Visibility) -> &'static str {
    match visibility {
        Visibility::Private => "PRIVATE",
        Visibility::Public => "PUBLIC",
    }
}

/// Build the `POST /projects/` body for a create-on-SDB publish ([#207]). `type` is
/// fixed to `stalagmight` ([`MANAGED_PROJECT_TYPE`]) and `exclude_geojson` to `false` (the repo-layout contract,
/// [#208]); `created_by` is injected server-side. lat/long are both-or-neither: sent
/// only when BOTH are present and finite, else omitted. Pure + unit-tested.
fn build_create_body(params: &SpeleoPublishParams) -> serde_json::Value {
    let mut body = serde_json::Map::new();
    body.insert(
        "name".to_owned(),
        serde_json::Value::from(params.name.clone()),
    );
    body.insert(
        "description".to_owned(),
        serde_json::Value::from(params.description.clone()),
    );
    body.insert(
        "country".to_owned(),
        serde_json::Value::from(params.country.clone()),
    );
    body.insert(
        "type".to_owned(),
        serde_json::Value::from(MANAGED_PROJECT_TYPE),
    );
    body.insert("exclude_geojson".to_owned(), serde_json::Value::Bool(false));
    body.insert(
        "visibility".to_owned(),
        serde_json::Value::from(visibility_label(params.visibility)),
    );
    if let (Some(lat), Some(lon)) = (params.latitude, params.longitude) {
        if let (Some(lat), Some(lon)) = (
            serde_json::Number::from_f64(lat),
            serde_json::Number::from_f64(lon),
        ) {
            body.insert("latitude".to_owned(), serde_json::Value::Number(lat));
            body.insert("longitude".to_owned(), serde_json::Value::Number(lon));
        }
    }
    serde_json::Value::Object(body)
}

#[derive(Clone)]
pub(super) struct PendingPublish {
    created_at: chrono::DateTime<chrono::Utc>,
    email: String,
    endpoint: String,
    project_id: String,
    project_name: String,
    created_base_sha: Option<String>,
    creation: SpeleoPublishParams,
}

impl PendingPublish {
    fn matches_creation(&self, params: &SpeleoPublishParams) -> bool {
        let original = &self.creation;
        original.name == params.name
            && original.country == params.country
            && original.description == params.description
            && original.visibility == params.visibility
            && original.latitude == params.latitude
            && original.longitude == params.longitude
    }
}

impl AppState {
    /// Fold an SDB-authoritative project name into the OPEN local `.stalx` WITHOUT
    /// setting the dirty bit ([#206]/[#216]): update the in-memory project, persist it
    /// with a targeted update that leaves the sections and their ignored
    /// warnings intact, and refresh the link's cached project name.
    /// Best-effort - a failure is logged, never surfaced (the server write already
    /// landed). Locks project → database in that order (mirrors `speleodb_render_tml`).
    pub(super) fn speleodb_fold_local_name(
        &self,
        name: &str,
        project_id: &str,
        expected_generation: u64,
    ) {
        // Keep project -> database locked across the identity check and both writes.
        // A late PATCH/GET response must never rename the replacement project.
        let Ok(mut project_guard) = self.project.lock() else {
            return;
        };
        if self.speleodb_session_generation() != expected_generation {
            return;
        }
        let Some(open) = project_guard.as_mut() else {
            return;
        };
        let Ok(mut database_guard) = self.database.lock() else {
            return;
        };
        let Some(db) = database_guard.as_mut() else {
            return;
        };
        let Ok(Some(mut link)) = db.load_speleo_link() else {
            return;
        };
        if link.project_id != project_id {
            return;
        }
        if open.name != name {
            open.name = name.to_owned();
            if let Err(error) = db.save_project_name(name) {
                tracing::warn!(%error, "could not persist the SpeleoDB project name");
            }
        }
        link.project_name = name.to_owned();
        if let Err(error) = db.save_speleo_link(Some(&link)) {
            tracing::warn!(%error, "could not persist the SpeleoDB link name");
        }
    }

    /// Called under the project guard before creating a server record. A
    /// disconnected file must prove it belongs to this project and is local.
    pub(super) fn verify_publish_source(
        &self,
        project: &crate::models::Project,
    ) -> Result<(), String> {
        use super::project_io::{probe_own_file, unreadable_link};
        let linked = "this project is already linked to SpeleoDB";
        if self.speleodb_open_gate() != super::speleodb_edit_gate::OpenProjectGate::Unmanaged {
            return Err(linked.to_owned());
        }
        let mut guard = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(db) = guard.as_ref() {
            if db.load_speleo_link().map_err(unreadable_link)?.is_some() {
                return Err(linked.to_owned());
            }
        }
        if !self.initial_save_deferred() {
            if let Some(path) = project.file_path.as_deref() {
                let found = probe_own_file(project, path, guard.as_mut(), |db| {
                    if db
                        .load_speleo_link()
                        .map_err(|error| anyhow::Error::msg(unreadable_link(error)))?
                        .is_some()
                    {
                        anyhow::bail!(linked);
                    }
                    Ok(())
                })
                .map_err(|error| error.to_string())?;
                if !found {
                    return Err("cannot verify the missing project file".to_owned());
                }
            }
        }
        Ok(())
    }

    fn verify_publish_base(
        &self,
        link: &crate::models::SpeleoLink,
        token: &str,
        insecure_http: bool,
        email: &str,
    ) -> Result<(), SpeleoDbError> {
        use crate::speleodb::sync::{plan_push, PushPlan};
        let (tip, commits) = self
            .speleodb_server_head(&link.endpoint, token, insecure_http, &link.project_id)
            .inspect_err(|error| {
                // Only a definitive deletion permits a fresh create on the next attempt.
                if matches!(error, SpeleoDbError::Status { status: 404, .. }) {
                    self.pending_publish
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .take_if(|record| {
                            record.project_id == link.project_id && record.endpoint == link.endpoint
                        });
                }
            })?;
        let plan = plan_push(
            link.base_commit_sha.as_deref(),
            tip.as_deref(),
            &commits,
            email,
            link.last_edit_at.as_deref(),
            None,
        );
        // No upload has run yet, so even another commit by this account
        // belongs to a different session and cannot be adopted.
        if (tip.is_none() && !commits.is_empty()) || !matches!(plan, PushPlan::Upload) {
            return Err(SpeleoDbError::Io(
                "The SpeleoDB project changed since it was created. Open the remote project and reconcile it with your local copy before uploading.".to_owned(),
            ));
        }
        Ok(())
    }

    /// Create a server record once, then relocate a linked working copy.
    /// On retry, verify the creation revision before committing the move.
    /// After relocation the webview needs the cache path even if upload fails.
    pub fn speleodb_publish(
        &self,
        params: SpeleoPublishParams,
    ) -> Result<SpeleoPublishResult, SpeleoErrorDto> {
        let _lock_ops = self.speleodb_lock_ops_guard();
        let (endpoint, token, email) = self.speleodb_active_account().map_err(local_dto)?;
        let insecure_http = self.speleodb_insecure_http();

        // Guard rails BEFORE the irreversible create POST. The create is
        // non-idempotent, so any deterministic failure AFTER it would leak an empty
        // server project that a user retry then DUPLICATES - catch those up front:
        //  - blank name: the server requires one, and a later name fold of "" would
        //    also wipe the embedded `.stalx` name;
        //  - already linked: the FE only offers Publish for a LOCAL project, but a stale
        //    menu / race must not POST a duplicate and overwrite the existing hand-off
        //    link (abandoning its lock);
        //  - unresolvable cross-references: the one DETERMINISTIC `save_project` failure,
        //    checked here so step 2's relocate cannot strand a freshly-created project.
        if params.name.trim().is_empty() {
            return Err(local_dto(SpeleoDbError::Io(
                "a project name is required to publish".to_owned(),
            )));
        }
        let (generation, created_at, pending) = {
            let proj_guard = self
                .project
                .lock()
                .map_err(|_| local_dto(SpeleoDbError::Io("project lock poisoned".to_owned())))?;
            let project = proj_guard.as_ref().ok_or_else(|| {
                local_dto(SpeleoDbError::Io(
                    "no project is open to publish".to_owned(),
                ))
            })?;
            self.verify_publish_source(project)
                .map_err(|why| local_dto(SpeleoDbError::Io(why)))?;
            if project.has_unresolvable_cross_references() {
                return Err(local_dto(SpeleoDbError::Io(
                    "can't publish: the project has unresolved cross-references (use Repair first)"
                        .to_owned(),
                )));
            }
            let pending = self
                .pending_publish
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .filter(|record| {
                    record.created_at == project.created_at
                        && record.endpoint == endpoint
                        && record.email.eq_ignore_ascii_case(&email)
                })
                .cloned();
            (
                self.speleodb_session_generation(),
                project.created_at,
                pending,
            )
        };

        // Remember the server's response before any local filesystem operation.
        let retry = pending.is_some();
        let record = if let Some(record) = pending {
            if !record.matches_creation(&params) {
                let original = &record.creation;
                let coordinate = |value: Option<f64>| {
                    value.map_or_else(|| "blank".to_owned(), |v| v.to_string())
                };
                return Err(local_dto(SpeleoDbError::Io(format!(
                    "SpeleoDB already created this project. Retry with the original project details, then edit them on SpeleoDB. Name \"{}\", country {}, description \"{}\", visibility {}, latitude {}, longitude {}.",
                    original.name, original.country, original.description, visibility_label(original.visibility),
                    coordinate(original.latitude), coordinate(original.longitude),
                ))));
            }
            record
        } else {
            let payload = build_create_body(&params).to_string();
            let created = self
                .speleodb_handle_auth(
                    Endpoint::CreateProject,
                    client::create_project_with(&endpoint, &token, insecure_http, &payload),
                )
                .map_err(|e| dto_for_error(Endpoint::CreateProject, &e))?;
            validate_project_id(&created.id).map_err(local_dto)?;
            let record = PendingPublish {
                created_at,
                email: email.clone(),
                endpoint: endpoint.clone(),
                project_id: created.id,
                project_name: created.name,
                created_base_sha: created.latest_commit.map(|commit| commit.id),
                creation: params.clone(),
            };
            let project = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.speleodb_session_generation() != generation
                || project.as_ref().map(|p| p.created_at) != Some(created_at)
            {
                return Err(local_dto(SpeleoDbError::SessionMoved));
            }
            *self
                .pending_publish
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(record.clone());
            record
        };
        let project_id = record.project_id;
        let link = crate::models::SpeleoLink {
            endpoint: endpoint.clone(),
            project_id: project_id.clone(),
            project_name: record.project_name,
            base_commit_sha: record.created_base_sha,
            has_unpushed_edits: true,
            last_edit_at: Some(chrono::Utc::now().to_rfc3339()),
            last_verify_at: None,
            undo_mode: Some(self.effective_undo_mode(None)),
        };
        let dest = self.speleodb_cache_path(&project_id).map_err(local_dto)?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| local_dto(SpeleoDbError::Io(e.to_string())))?;
        }

        let relocate = || {
            let save =
                self.save_project_at_generation(Some(dest.clone()), Some(generation), Some(&link));
            if !save.success {
                return Err(SpeleoDbError::Io(format!(
                    "failed to write project into the SpeleoDB cache: {}",
                    crate::core::loading::save_error_message(save.error.as_deref())
                )));
            }
            verify_relocation(&save, &dest)?;
            Ok(save.warnings)
        };
        // An idempotent acquire can resume another session's mutex. Only
        // release on retry when the pre-acquire holder proves it was fresh.
        let acquired_by_us = !retry
            || self
                .speleodb_lock_holder_checked(&endpoint, &token, insecure_http, &project_id)
                .is_ok_and(|holder| {
                    !super::speleodb::lock_held_by_me(holder.as_deref(), Some(&email))
                });
        let release = || {
            if !acquired_by_us {
                return;
            }
            self.speleodb_release_best_effort(&super::speleodb_lock_release::LockReleaseParams {
                endpoint: endpoint.clone(),
                token: token.clone(),
                email: email.clone(),
                insecure_http,
                project_id: project_id.clone(),
            });
        };

        // A retry can still leave the source local. A fresh publish has already
        // relocated, so a failed revision check must travel with the cache path.
        let relocated = (!retry).then(relocate).transpose().map_err(local_dto)?;
        let acquired = self.speleodb_handle_auth(
            Endpoint::Acquire,
            client::acquire_lock(&endpoint, &token, insecure_http, &project_id),
        );
        let checked = self.verify_publish_base(&link, &token, insecure_http, &email);
        let (warnings, ready) = if let Some(warnings) = relocated {
            (warnings, checked)
        } else {
            let warnings = checked.and_then(|()| relocate());
            if warnings.is_err() && acquired.is_ok() {
                release();
            }
            (
                warnings.map_err(|error| dto_for_error(Endpoint::GetProject, &error))?,
                Ok(()),
            )
        };
        self.speleodb_record_cache_owner(&dest, &endpoint, &email, &link.project_name);

        // Relocation committed. Keep a failed upload dirty for Start Editing.
        let undo_history_dropped = warnings
            .iter()
            .any(|w| w.code == "UNDO_HISTORY_DROPPED")
            .then_some(true);
        let unknown_tables_warning = warnings
            .into_iter()
            .find(|w| w.code == "UNKNOWN_TABLES_DROPPED")
            .map(|w| w.message);
        let upload = match (&acquired, ready) {
            (_, Err(error)) => Err(dto_for_error(Endpoint::GetProject, &error)),
            (Err(error), _) => Err(dto_for_error(Endpoint::Acquire, error)),
            (Ok(_), Ok(())) => self.speleodb_upload(
                &endpoint,
                &token,
                insecure_http,
                &link,
                params.message,
                false,
                generation,
            ),
        };
        if acquired.is_ok() {
            release();
        }
        let undo_history_omitted = publish_undo_history_omitted(&upload);
        let upload_error = upload.err();
        if let Some(error) = &upload_error {
            tracing::warn!(
                ?error,
                project_id = %project_id,
                purpose = "initial publish push",
                "The linked project still needs its first upload"
            );
        }

        // The upload can flush the cache a second time and lose its handle
        // even though relocation reopened it successfully.
        let database_open = self.database.lock().is_ok_and(|database| {
            database
                .as_ref()
                .is_some_and(|db| db.is_open_file(&dest).unwrap_or(false))
        });
        Ok(SpeleoPublishResult {
            project_id,
            endpoint,
            local_path: dest.to_string_lossy().into_owned(),
            database_open,
            undo_history_omitted,
            undo_history_dropped,
            upload_error,
            project_name: (link.project_name != params.name).then_some(link.project_name),
            unknown_tables_warning,
        })
    }
}

fn verify_relocation(
    save: &crate::core::CommandResult,
    dest: &std::path::Path,
) -> Result<(), SpeleoDbError> {
    if save.saved_path.as_deref().map(std::path::Path::new) != Some(dest) {
        return Err(SpeleoDbError::Io(
            "the open project did not move to the SpeleoDB cache".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(test)]
#[expect(clippy::expect_used, reason = "unit test fixtures")]
mod tests {
    use super::{build_create_body, publish_undo_history_omitted, visibility_label};
    use crate::core::state::speleodb_push::PushOutcome;
    use crate::speleodb::{SpeleoPublishParams, Visibility};

    #[test]
    fn visibility_label_matches_the_wire_contract() {
        // The server's CustomChoiceField returns the UPPERCASE label; we send exactly
        // that so a metadata round-trip is byte-identical (#206/#207).
        assert_eq!(visibility_label(Visibility::Private), "PRIVATE");
        assert_eq!(visibility_label(Visibility::Public), "PUBLIC");
    }

    #[test]
    fn publish_reports_an_omitted_undo_history_only_for_a_landed_upload() {
        // sdk#3: the publish result tells the webview the first revision went up
        // without its undo history, exactly when the upload landed that way.
        let landed = |undo_history_omitted| {
            publish_undo_history_omitted(&Ok(PushOutcome::Confirmed {
                undo_history_omitted,
            }))
        };
        assert_eq!(landed(true), Some(true));
        assert_eq!(landed(false), None);
        assert_eq!(
            publish_undo_history_omitted(&Ok(PushOutcome::Unconfirmed)),
            None
        );
        let refused = crate::speleodb::contract::dto_for_error(
            crate::speleodb::contract::Endpoint::UploadStalx,
            &crate::speleodb::SpeleoDbError::UploadTooLarge { size: 2, limit: 1 },
        );
        assert_eq!(publish_undo_history_omitted(&Err(refused)), None);
    }

    #[test]
    fn create_body_pins_the_repo_layout_contract() {
        // #208: every create fixes type=stalagmight + exclude_geojson=false; visibility label;
        // country as given; lat/long omitted when not both present (#207 both-or-neither).
        let params = SpeleoPublishParams {
            message: Some("Synthetic test publish".to_owned()),
            name: "Cave X".to_owned(),
            description: "desc".to_owned(),
            country: "US".to_owned(),
            visibility: Visibility::Private,
            latitude: None,
            longitude: None,
        };
        let body = build_create_body(&params);
        assert_eq!(
            body.get("type").and_then(|v| v.as_str()),
            Some("STALAGMIGHT"),
            "#208: the repo type is always `stalagmight`"
        );
        assert_eq!(
            body.get("exclude_geojson"),
            Some(&serde_json::Value::Bool(false))
        );
        assert_eq!(
            body.get("visibility").and_then(|v| v.as_str()),
            Some("PRIVATE")
        );
        assert_eq!(body.get("country").and_then(|v| v.as_str()), Some("US"));
        assert_eq!(body.get("name").and_then(|v| v.as_str()), Some("Cave X"));
        let obj = body.as_object().expect("create body is a JSON object");
        assert!(
            !obj.contains_key("latitude") && !obj.contains_key("longitude"),
            "no pin -> lat/long omitted (both-or-neither)"
        );
    }

    #[test]
    fn create_body_includes_both_coordinates_when_pinned() {
        let params = SpeleoPublishParams {
            message: Some("Synthetic test publish".to_owned()),
            name: "Cave Y".to_owned(),
            description: String::new(),
            country: "FR".to_owned(),
            visibility: Visibility::Public,
            latitude: Some(45.1),
            longitude: Some(-1.2),
        };
        let body = build_create_body(&params);
        assert_eq!(body.get("latitude"), Some(&serde_json::json!(45.1)));
        assert_eq!(body.get("longitude"), Some(&serde_json::json!(-1.2)));
        assert_eq!(
            body.get("visibility").and_then(|v| v.as_str()),
            Some("PUBLIC")
        );
    }

    #[test]
    fn publish_requires_a_real_relocation_to_the_requested_slot() {
        use crate::core::CommandResult;
        let dest = std::path::Path::new("cache/project.stalx");
        let path = dest.display().to_string();
        let copy = CommandResult::success().with_unlinked_copy_path(path.clone());
        let elsewhere = CommandResult::success().with_path("elsewhere.stalx".to_owned());
        assert!(super::verify_relocation(&copy, dest).is_err());
        assert!(super::verify_relocation(&elsewhere, dest).is_err());
        assert!(super::verify_relocation(&CommandResult::success().with_path(path), dest).is_ok());
    }

    use crate::core::state::{
        project_io::FAIL_NEXT_REOPEN, speleodb_cached_tests, speleodb_local_state::TestCacheRoot,
        tests_support::sdk_fixture, AppState,
    };
    use crate::persistence::{inject_into_next_staging, Database};

    const ID: &str = "11111111-1111-1111-1111-111111111111";

    fn publish_params() -> SpeleoPublishParams {
        SpeleoPublishParams {
            message: None,
            name: "Original".to_owned(),
            description: "Synthetic".to_owned(),
            country: "US".to_owned(),
            visibility: Visibility::Private,
            latitude: None,
            longitude: None,
        }
    }

    fn local_project(source: &std::path::Path, endpoint: &str) -> AppState {
        Database::open(source)
            .expect("database")
            .save_project(&crate::models::Project::new("Local".to_owned(), None))
            .expect("save");
        let state = AppState::new().expect("state");
        assert!(state.open_project(source.to_owned()).success);
        speleodb_cached_tests::sign_in(&state, endpoint, "editor@example.com");
        state.config.lock().expect("config").speleodb.insecure_http = true;
        state
    }

    fn create_reply() -> (u16, String) {
        (
            201,
            sdk_fixture(
                r#"{"id":"11111111-1111-1111-1111-111111111111","name":"Published","permission":"ADMIN"}"#,
            ),
        )
    }

    fn unchanged_project(line: &str) -> (u16, String) {
        if line.starts_with("POST /api/v2/projects/ ") {
            create_reply()
        } else if line.contains("/revisions/") {
            (200, sdk_fixture(r#"{"commits":[]}"#))
        } else {
            (400, r#"{"detail":"lock held"}"#.to_owned())
        }
    }

    #[test]
    fn denied_initial_acquire_reports_relocation_history_loss_and_refusal() {
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        let (endpoint, _) = speleodb_cached_tests::loopback(unchanged_project);
        let state = local_project(&source, &endpoint);
        assert!(
            state
                .execute(crate::core::Command::CreateSection {
                    name: Some("Survey".to_owned()),
                    surveyor: None,
                    date: None,
                    color: "#336699".to_owned(),
                    direction: None,
                    shots: Vec::new(),
                })
                .success
        );
        assert!(state.undo_stack.lock().expect("history").can_undo());
        rusqlite::Connection::open(&source)
            .expect("open source")
            .execute("INSERT INTO speleo_undo_chain VALUES (1, x'ff')", [])
            .expect("unreadable marker");
        let published = state.speleodb_publish(publish_params()).expect("relocate");
        assert!(published.database_open);
        assert_eq!(published.undo_history_dropped, Some(true));
        assert_eq!(published.undo_history_omitted, None);
        let error = published.upload_error.expect("initial lock refusal");
        assert_eq!(error.status, Some(400));
        assert!(error.message.contains("lock held"), "{error:?}");
        assert!(!state.undo_stack.lock().expect("history").can_undo());
        assert!(
            state
                .speleodb_open_link()
                .expect("linked cache")
                .has_unpushed_edits
        );
    }

    #[test]
    fn publish_reports_a_failed_reopen_during_the_upload_flush() {
        use crate::core::state::project_io::before_replace;
        fn fail_after_relocation(path: &std::path::Path) {
            if path.exists() {
                FAIL_NEXT_REOPEN.set(true);
            } else {
                before_replace::inject(fail_after_relocation);
            }
        }
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        let (endpoint, _) = speleodb_cached_tests::loopback(unchanged_locked_project(false));
        let state = local_project(&source, &endpoint);
        before_replace::inject(fail_after_relocation);
        let published = state.speleodb_publish(publish_params()).expect("relocate");
        assert!(state.database.lock().expect("database").is_none());
        assert!(!published.database_open);
    }

    #[test]
    fn missing_remote_on_retry_allows_a_fresh_publish() {
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        let (endpoint, seen) = speleodb_cached_tests::loopback(|line| {
            if line.contains("/revisions/") {
                return (404, r#"{"detail":"project deleted"}"#.to_owned());
            }
            unchanged_project(line)
        });
        let state = local_project(&source, &endpoint);
        FAIL_NEXT_REOPEN.set(true);
        state
            .speleodb_publish(publish_params())
            .expect_err("reopen failed");
        let error = state
            .speleodb_publish(publish_params())
            .expect_err("remote gone");
        assert_eq!(error.status, Some(404));
        assert!(state.pending_publish.lock().expect("pending").is_none());
        assert_eq!(state.open_project_path().as_ref(), Some(&source));
        state
            .speleodb_publish(publish_params())
            .expect("fresh publish");
        assert_eq!(
            seen.lock()
                .expect("requests")
                .iter()
                .filter(|line| line.starts_with("POST /api/v2/projects/ "))
                .count(),
            2
        );
    }

    #[test]
    fn retry_after_refused_publish_reuses_the_remote_and_preserves_the_source() {
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        let (endpoint, seen) = speleodb_cached_tests::loopback(unchanged_project);
        let state = local_project(&source, &endpoint);
        rusqlite::Connection::open(&source)
            .expect("open")
            .execute_batch("CREATE TABLE extra_survey_data (name TEXT);")
            .expect("extra table");
        let before = std::fs::read(&source).expect("source");
        inject_into_next_staging(
            "CREATE TRIGGER fault BEFORE INSERT ON project BEGIN SELECT RAISE(FAIL, 'relocation refused'); END;"
        );
        let mut params = publish_params();
        params.latitude = Some(12.125);
        params.longitude = Some(-87.25);
        let error = state
            .speleodb_publish(params.clone())
            .expect_err("relocation must fail");
        assert!(
            error.message.contains("relocation refused"),
            "{}",
            error.message
        );
        assert_eq!(seen.lock().expect("requests").len(), 1);
        assert_eq!(state.open_project_path().as_ref(), Some(&source));
        assert!(state.speleodb_open_link().is_err());
        assert!(Database::open_for_metadata(&source)
            .expect("read source")
            .load_speleo_link()
            .expect("link")
            .is_none());
        assert_eq!(std::fs::read(&source).expect("unchanged source"), before);
        for field in [
            "name",
            "country",
            "description",
            "visibility",
            "latitude",
            "longitude",
        ] {
            let mut changed = params.clone();
            match field {
                "name" => changed.name = "Changed".into(),
                "country" => changed.country = "FR".into(),
                "description" => changed.description = "Revised".into(),
                "visibility" => changed.visibility = Visibility::Public,
                "latitude" => changed.latitude = Some(42.0),
                _ => changed.longitude = Some(1.0),
            }
            let error = state
                .speleodb_publish(changed)
                .expect_err("changed creation details");
            assert!(
                [
                    "original project details",
                    "Original",
                    "US",
                    "Synthetic",
                    "PRIVATE",
                    "12.125",
                    "-87.25"
                ]
                .iter()
                .all(|detail| error.message.contains(detail)),
                "{field}: {error:?}"
            );
        }
        assert_eq!(seen.lock().expect("requests").len(), 1);
        params.message = Some("New upload message".to_owned());
        let published = state.speleodb_publish(params).expect("complete relocation");
        assert_eq!(published.project_id, "11111111-1111-1111-1111-111111111111");
        assert_eq!(published.endpoint, endpoint);
        assert_eq!(published.project_name.as_deref(), Some("Published"));
        assert!(published
            .unknown_tables_warning
            .expect("warning")
            .contains("extra_survey_data"));
        assert_eq!(
            state.speleodb_open_link().expect("link").project_name,
            "Published"
        );
        assert!(state.pending_publish.lock().expect("pending").is_none());
        assert_eq!(
            seen.lock()
                .expect("requests")
                .iter()
                .filter(|line| line.starts_with("POST /api/v2/projects/ "))
                .count(),
            1
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&published.local_path)
                .expect("published cache")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn a_failed_publish_reopen_leaves_edits_and_autosaves_on_the_source() {
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        let (endpoint, seen) = speleodb_cached_tests::loopback(unchanged_project);
        let state = local_project(&source, &endpoint);
        let cache = state.speleodb_cache_path(ID).expect("cache path");
        #[cfg(unix)]
        crate::persistence::fail_next_persist(std::io::Error::from_raw_os_error(libc::EOPNOTSUPP));
        FAIL_NEXT_REOPEN.set(true);
        let error = state
            .speleodb_publish(publish_params())
            .expect_err("reopen failed");
        assert!(error.message.contains("reopen"), "{error:?}");
        assert_eq!(state.open_project_path().as_ref(), Some(&source));
        assert!(state.speleodb_open_link().is_err());
        assert!(!cache.exists());
        assert!(
            state
                .create_section(crate::models::SectionData::default())
                .success
        );
        let saved = state.save_project(None);
        assert!(saved.success, "{saved:?}");
        assert_eq!(saved.saved_path.as_deref(), source.to_str());
        assert!(!cache.exists());
        assert_eq!(
            Database::open_existing(&source)
                .expect("source")
                .load_project()
                .expect("local")
                .sections
                .len(),
            1
        );

        state.speleodb_publish(publish_params()).expect("retry");
        assert_eq!(state.open_project_path().as_ref(), Some(&cache));
        let db = Database::open_existing(&cache).expect("cache");
        assert_eq!(
            db.load_speleo_link()
                .expect("link")
                .expect("linked")
                .project_id,
            ID
        );
        assert_eq!(db.load_project().expect("cached").sections.len(), 1);
        assert_eq!(
            seen.lock()
                .expect("requests")
                .iter()
                .filter(|line| line.starts_with("POST /api/v2/projects/ "))
                .count(),
            1
        );
    }

    fn advanced_project(locked: bool, inherited: bool) -> impl FnMut(&str) -> (u16, String) {
        let mut held = inherited;
        move |line| {
            if line.starts_with("POST /api/v2/projects/ ") {
                return create_reply();
            }
            if line.contains("/acquire/") {
                if !locked {
                    return (400, r#"{"detail":"lock held"}"#.to_owned());
                }
                held = true;
            }
            if line.contains("/revisions/") {
                return (
                    200,
                    sdk_fixture(
                        r#"{"commits":[{"id":"def4567","author_email":"other@example.com"}]}"#,
                    ),
                );
            }
            if !held || line.contains("/release/") {
                return (200, create_reply().1);
            }
            (
                200,
                sdk_fixture(
                    r#"{"id":"11111111-1111-1111-1111-111111111111","name":"Published","permission":"ADMIN","active_mutex":{"user":"editor@example.com"}}"#,
                ),
            )
        }
    }

    fn unchanged_locked_project(inherited: bool) -> impl FnMut(&str) -> (u16, String) {
        let mut reply = advanced_project(true, inherited);
        move |line| {
            if line.contains("/revisions/") {
                return (200, sdk_fixture(r#"{"commits":[]}"#));
            }
            reply(line)
        }
    }

    #[test]
    fn retry_keeps_an_inherited_lock_after_upload() {
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        let (endpoint, seen) = speleodb_cached_tests::loopback(unchanged_locked_project(true));
        let state = local_project(&source, &endpoint);
        inject_into_next_staging(
            "CREATE TRIGGER fault BEFORE INSERT ON speleo_link BEGIN SELECT RAISE(FAIL, 'link refused'); END;"
        );
        state
            .speleodb_publish(publish_params())
            .expect_err("failed staging");
        state.speleodb_publish(publish_params()).expect("retry");
        let requests = seen.lock().expect("requests");
        assert!(
            requests.iter().any(|line| line.contains("/upload/")),
            "{requests:?}"
        );
        assert!(
            !requests.iter().any(|line| line.contains("/release/")),
            "{requests:?}"
        );
    }

    #[test]
    fn initial_publish_never_adopts_an_intervening_revision_as_base() {
        let _config = crate::test_helpers::isolated_config();
        for locked in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let _root = TestCacheRoot::set(dir.path());
            let source = dir.path().join("source.stalx");
            let (endpoint, seen) = speleodb_cached_tests::loopback(advanced_project(locked, false));
            let state = local_project(&source, &endpoint);
            let published = state.speleodb_publish(publish_params()).expect("relocate");
            let error = published.upload_error.expect("advanced tip");
            assert!(
                error.message.contains("changed since it was created"),
                "{error:?}"
            );
            let link = state.speleodb_open_link().expect("linked cache");
            assert!(link.has_unpushed_edits);
            assert!(link.base_commit_sha.is_none());
            let requests = seen.lock().expect("requests");
            assert!(!requests.iter().any(|line| line.contains("/upload/")));
            assert_eq!(
                requests.iter().any(|line| line.contains("/release/")),
                locked
            );
        }
    }

    #[test]
    fn retry_refuses_an_intervening_revision_with_or_without_the_lock() {
        let _config = crate::test_helpers::isolated_config();
        for (locked, inherited) in [(true, true), (true, false), (false, false)] {
            let dir = tempfile::tempdir().expect("tempdir");
            let _root = TestCacheRoot::set(dir.path());
            let source = dir.path().join("source.stalx");
            let (endpoint, seen) =
                speleodb_cached_tests::loopback(advanced_project(locked, inherited));
            let state = local_project(&source, &endpoint);
            inject_into_next_staging(
                "CREATE TRIGGER fault BEFORE INSERT ON speleo_link BEGIN SELECT RAISE(FAIL, 'link refused'); END;"
            );
            let error = state
                .speleodb_publish(publish_params())
                .expect_err("failed staging");
            assert!(error.message.contains("link refused"), "{error:?}");
            let error = state
                .speleodb_publish(publish_params())
                .expect_err("advanced tip");
            assert!(
                error.message.contains("changed since it was created"),
                "{error:?}"
            );
            assert_eq!(state.open_project_path().as_ref(), Some(&source));
            assert!(state.speleodb_open_link().is_err());
            assert!(!state.speleodb_cache_path(ID).expect("cache").exists());
            let pending = state.pending_publish.lock().expect("pending");
            assert!(pending.as_ref().expect("record").created_base_sha.is_none());
            let requests = seen.lock().expect("requests");
            assert_eq!(
                requests
                    .iter()
                    .filter(|line| line.contains("/acquire/"))
                    .count(),
                1
            );
            assert_eq!(
                requests
                    .iter()
                    .filter(|line| line.contains("/revisions/"))
                    .count(),
                1
            );
            assert_eq!(
                requests
                    .iter()
                    .filter(|line| line.contains("/release/"))
                    .count(),
                usize::from(locked && !inherited)
            );
            assert_eq!(
                requests
                    .iter()
                    .filter(|line| line.starts_with("POST "))
                    .count(),
                2 + usize::from(locked && !inherited),
                "{requests:?}"
            );
        }
    }
}
