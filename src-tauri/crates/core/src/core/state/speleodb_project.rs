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

pub(super) struct PendingPublish {
    created_at: chrono::DateTime<chrono::Utc>,
    email: String,
    link: crate::models::SpeleoLink,
    unknown_tables_warning: Option<String>,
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
        let guard = self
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
                let db = probe_own_file(project, path)
                    .map_err(|error| error.to_string())?
                    .ok_or("cannot verify the missing project file")?;
                if db.load_speleo_link().map_err(unreadable_link)?.is_some() {
                    return Err(linked.to_owned());
                }
            }
        }
        Ok(())
    }

    /// [#207] Create the OPEN local project on SpeleoDB and push its first revision.
    /// Requires an authenticated session but NOT an existing remote link (this is
    /// what mints one). Steps: `POST /projects/` → relocate the working copy into the
    /// SpeleoDB cache (remote projects live there, mirroring `speleodb_open_project`)
    /// → stamp a fresh `SpeleoLink` (dirty) → acquire → upload → release. No fence is
    /// taken: a project created a moment ago and locked by us cannot have diverged.
    /// Returns the new id + endpoint + the cache `local_path` the webview reloads.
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
                        && record.link.endpoint == endpoint
                        && record.email.eq_ignore_ascii_case(&email)
                })
                .map(|record| record.link.clone());
            (
                self.speleodb_session_generation(),
                project.created_at,
                pending,
            )
        };

        // Remember the server's response before any local filesystem operation.
        // A retry can complete this same publish even if the form has changed.
        let retry = pending.is_some();
        let mut link = if let Some(link) = pending {
            link
        } else {
            let payload = build_create_body(&params).to_string();
            let created = self
                .speleodb_handle_auth(
                    Endpoint::CreateProject,
                    client::create_project_with(&endpoint, &token, insecure_http, &payload),
                )
                .map_err(|e| dto_for_error(Endpoint::CreateProject, &e))?;
            validate_project_id(&created.id).map_err(local_dto)?;
            let link = crate::models::SpeleoLink {
                endpoint: endpoint.clone(),
                project_id: created.id,
                project_name: created.name,
                base_commit_sha: created.latest_commit.map(|commit| commit.id),
                has_unpushed_edits: true,
                last_edit_at: Some(chrono::Utc::now().to_rfc3339()),
                last_verify_at: None,
                undo_mode: None,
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
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(PendingPublish {
                created_at,
                email: email.clone(),
                link: link.clone(),
                unknown_tables_warning: None,
            });
            link
        };
        let project_id = link.project_id.clone();

        // 2. Relocate the open project's working copy into the SpeleoDB cache. A remote
        //    project's canonical file lives at `speleodb_cache_path` (open/fast-forward
        //    both extract there), and the push machinery reads exactly that path.
        //    `save_project(Some(dest))` writes a fresh `.stalx` there AND switches the
        //    active database + `project.file_path` to it.
        let dest = self.speleodb_cache_path(&project_id).map_err(local_dto)?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| local_dto(SpeleoDbError::Io(e.to_string())))?;
        }
        // The rename may have committed before reopening or stamping the link failed.
        let relocated = retry && self.open_project_path().as_ref() == Some(&dest);
        let save = if relocated {
            self.save_project_at_generation(None, Some(generation), false)
        } else {
            self.save_project_at_generation(Some(dest.clone()), Some(generation), true)
        };
        if !save.success {
            return Err(local_dto(SpeleoDbError::Io(format!(
                "failed to write project into the SpeleoDB cache: {}",
                crate::core::loading::save_error_message(save.error.as_deref())
            ))));
        }

        verify_relocation(&save, &dest).map_err(local_dto)?;

        // Stamp the new link only on the relocated file in this same session.
        let unknown_tables_warning;
        {
            let project = self
                .project
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.speleodb_session_generation() != generation
                || project.as_ref().and_then(|p| p.file_path.as_ref()) != Some(&dest)
            {
                return Err(local_dto(SpeleoDbError::SessionMoved));
            }
            // Only the first relocation sees the original file's extra tables.
            // Retain its warning through a retry that starts in the cache.
            {
                let mut pending = self
                    .pending_publish
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let record = pending
                    .as_mut()
                    .ok_or_else(|| local_dto(SpeleoDbError::SessionMoved))?;
                if let Some(warning) = save
                    .warnings
                    .into_iter()
                    .find(|warning| warning.code == "UNKNOWN_TABLES_DROPPED")
                {
                    record.unknown_tables_warning = Some(warning.message);
                }
                unknown_tables_warning = record.unknown_tables_warning.clone();
            }
            let db_guard = self
                .database
                .lock()
                .map_err(|_| local_dto(SpeleoDbError::Io("database lock poisoned".to_owned())))?;
            let db = db_guard.as_ref().ok_or_else(|| {
                local_dto(SpeleoDbError::Io(
                    "no open database after writing the cache file".to_owned(),
                ))
            })?;
            if db
                .load_speleo_link()
                .map_err(|e| local_dto(SpeleoDbError::Io(e.to_string())))?
                .is_some()
            {
                return Err(local_dto(SpeleoDbError::SessionMoved));
            }
            link.undo_mode =
                Some(self.effective_undo_mode(super::speleodb_cache::preserved_undo_mode(db)));
            db.save_speleo_link(Some(&link))
                .map_err(|e| local_dto(SpeleoDbError::Io(e.to_string())))?;
            // Conversion has crossed into a managed project. Initial upload is
            // internal; subsequent editing must acquire and reconcile the lock, so the
            // gate is now the managed one, with no claim bound to it (read-only).
            self.speleodb_set_open_gate(Some(&link));
        }
        // The new cached copy belongs to the account that created the project.
        if let Some(email) = self.speleodb_my_email() {
            self.speleodb_record_cache_owner(&dest, &endpoint, &email, &link.project_name);
        }

        // 4. Initial push (BEST-EFFORT): acquire the lock (we are the creator/ADMIN, so
        //    it is free), upload the snapshot + `.tml` render, then release. No fence -
        //    nothing can have raced a just-created project we hold the lock on.
        //
        //    CRUCIAL: the project now EXISTS on the server and is linked + dirty locally
        //    (steps 1-3 already committed, irreversibly). Publish has therefore SUCCEEDED
        //    as a create; the first push is a follow-on. A failure here must NOT return a
        //    bare Err, because the webview only reloads the now-remote project on Ok - a
        //    bare Err would strand it on a stale "local" view, where the Publish action
        //    stays enabled and a retry re-POSTs a DUPLICATE server project. So we log any
        //    acquire/upload failure and STILL return the cache path: the webview reloads a
        //    dirty remote project and the user completes the upload via the normal Start
        //    editing → Done (which surfaces a genuine push error, in context, if any).
        let mut undo_history_omitted = None;
        match self.speleodb_handle_auth(
            Endpoint::Acquire,
            client::acquire_lock(&endpoint, &token, insecure_http, &project_id),
        ) {
            Ok(_) => {
                let upload = self.speleodb_upload(
                    &endpoint,
                    &token,
                    insecure_http,
                    &link,
                    params.message,
                    // Skip the #216 name fold: the project was just created with this
                    // exact name, so the fold GET would be a guaranteed no-op.
                    false,
                    generation,
                );
                // Release the lock regardless of the push outcome (best-effort,
                // holder-checked like every automatic release).
                self.speleodb_release_best_effort(
                    &super::speleodb_lock_release::LockReleaseParams {
                        endpoint: endpoint.clone(),
                        token: token.clone(),
                        email,
                        insecure_http,
                        project_id: project_id.clone(),
                    },
                );
                undo_history_omitted = publish_undo_history_omitted(&upload);
                if let Err(e) = upload {
                    tracing::warn!(
                        error = ?e,
                        project_id = %project_id,
                        purpose = "initial publish push",
                        "speleodb_publish: project created + linked, but the initial push did not confirm; it stays dirty for a later Done"
                    );
                }
            }
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    project_id = %project_id,
                    purpose = "initial publish push",
                    "speleodb_publish: project created + linked, but could not acquire the lock for the initial push; it stays dirty for a later Done"
                );
            }
        }

        // 5. If the initial push did not confirm, BASE is still the empty-repo
        //    sentinel from step 3 while the copy is dirty - and that pair fences
        //    straight to Diverged, so the user's first Start editing on a project
        //    they JUST published would open the divergence prompt. Resolve the
        //    server tip and adopt it instead: we created this project moments ago
        //    and nobody else can have pushed to it, so the tip is exactly the state
        //    our local content sits on top of. The dirty bit stays set (our content
        //    genuinely is not on the server), which makes the next push a clean
        //    Upload rather than a reconcile. Best-effort and non-fatal: on failure
        //    we are no worse off than before. A confirmed push already advanced BASE
        //    in `speleodb_upload`, so this is a no-op on the happy path.
        if self
            .speleodb_open_link()
            .is_ok_and(|l| l.base_commit_sha.is_none())
        {
            match self.speleodb_server_head(&endpoint, &token, insecure_http, &project_id) {
                Ok((tip, _)) if tip.is_some() => {
                    let _project = self
                        .project
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if self.speleodb_session_generation() == generation {
                        let _ = self.speleodb_mutate_link(|l| l.base_commit_sha = tip.clone());
                    }
                }
                Ok(_) => {}
                Err(e) => tracing::warn!(
                    error = %e,
                    project_id = %project_id,
                    purpose = "publish BASE recovery",
                    "speleodb_publish: could not resolve the server tip to stamp BASE; the first Start editing may report a divergence"
                ),
            }
        }

        Ok(SpeleoPublishResult {
            project_id,
            endpoint,
            local_path: dest.to_string_lossy().into_owned(),
            undo_history_omitted,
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

    #[test]
    fn retry_after_refused_publish_reuses_the_remote_and_preserves_the_source() {
        use crate::core::state::{
            speleodb_cached_tests, speleodb_local_state::TestCacheRoot, tests_support::sdk_fixture,
            AppState,
        };
        use crate::persistence::{inject_into_next_staging, Database};
        let _config = crate::test_helpers::isolated_config();
        let dir = tempfile::tempdir().expect("tempdir");
        let _root = TestCacheRoot::set(dir.path());
        let source = dir.path().join("source.stalx");
        Database::open(&source)
            .expect("database")
            .save_project(&crate::models::Project::new("Local".to_owned(), None))
            .expect("save");
        rusqlite::Connection::open(&source)
            .expect("open")
            .execute_batch("CREATE TABLE extra_survey_data (name TEXT);")
            .expect("extra table");
        let state = AppState::new().expect("state");
        assert!(state.open_project(source.clone()).success);
        let before = std::fs::read(&source).expect("source");
        let (endpoint, seen) = speleodb_cached_tests::loopback(|line| {
            if !line.starts_with("POST /api/v2/projects/ ") {
                return (403, r#"{"detail":"unavailable"}"#.to_owned());
            }
            (
                201,
                sdk_fixture(
                    r#"{"id":"11111111-1111-1111-1111-111111111111","name":"Published","permission":"ADMIN"}"#,
                ),
            )
        });
        speleodb_cached_tests::sign_in(&state, &endpoint, "editor@example.com");
        state.config.lock().expect("config").speleodb.insecure_http = true;
        inject_into_next_staging(
            "CREATE TRIGGER fault BEFORE INSERT ON project BEGIN SELECT RAISE(FAIL, 'relocation refused'); END;"
        );
        let mut params = SpeleoPublishParams {
            message: None,
            name: "Published".to_owned(),
            description: "Synthetic".to_owned(),
            country: "US".to_owned(),
            visibility: Visibility::Private,
            latitude: None,
            longitude: None,
        };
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
        params.name = "Changed on retry".into();
        crate::core::state::project_io::FAIL_NEXT_REOPEN.set(true);
        let error = state
            .speleodb_publish(params.clone())
            .expect_err("reopen failed");
        assert!(
            error.message.contains("no open database"),
            "{}",
            error.message
        );
        assert_ne!(state.open_project_path().as_ref(), Some(&source));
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
}
