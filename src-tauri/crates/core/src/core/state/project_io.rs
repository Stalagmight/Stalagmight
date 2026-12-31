use super::AppState;
use crate::core::{CommandResult, PersistStack, UndoStack};
use crate::models::{Project, SectionId};
use crate::persistence::Database;
use std::path::{Path, PathBuf};

/// `CommandResult` warning code of a save whose file holds GPS fixes or stored
/// accuracies, which an older build drops when it saves the file (#741).
pub(crate) const OLDER_BUILDS_DROP_GPS_FIXES: &str = "OLDER_BUILDS_DROP_GPS_FIXES";

/// What a failed save actually was, once the error chain and the destination
/// have both been consulted. Each variant except `Other` carries a marker the
/// frontend keys on to pick the remediation it shows.
#[derive(Clone, Copy)]
enum SaveFailureKind {
    /// The OS refuses a destination that IS there (macOS forgetting a granted
    /// folder, a read-only mount).
    PermissionDenied,
    /// The destination is not reachable: the folder was deleted or renamed, or
    /// its drive is not connected.
    PathNotFound,
    /// The destination path is longer than the OS will open.
    PathTooLong,
    /// Anything else - disk full, corruption, a SQLite error of its own. The
    /// backend message is the best thing to show.
    Other,
}

impl SaveFailureKind {
    /// The marker prefixed onto the `CommandResult` error, or `None` when the
    /// message stands on its own.
    fn code(self) -> Option<&'static str> {
        match self {
            Self::PermissionDenied => Some(crate::core::loading::PERMISSION_DENIED_CODE),
            Self::PathNotFound => Some(crate::core::loading::PATH_NOT_FOUND_CODE),
            Self::PathTooLong => Some(crate::core::loading::PATH_TOO_LONG_CODE),
            Self::Other => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::PermissionDenied => "permission_denied",
            Self::PathNotFound => "path_not_found",
            Self::PathTooLong => "path_too_long",
            Self::Other => "other",
        }
    }
}

/// What the destination directory has to say for itself.
enum DirProbe {
    /// It accepted a file, so it is denying us nothing.
    Writable,
    /// It refused - the corroboration a permission denial needs.
    Denied,
    /// It is not there, or cannot be reached at all.
    Unreachable,
    /// It is there and the probe failed for some other reason (a full disk).
    Other,
}

/// Create the probe file, refusing to write through anything already at that
/// name.
///
/// `create_new` is what makes the probe safe to run in a directory other
/// people can write to: a plain `File::create` FOLLOWS a symlink planted at the
/// name and truncates whatever it points at, and the name is guessable (it
/// carries our pid). `create_new` fails with `AlreadyExists` instead - not a
/// permission denial and not a missing directory, so the caller reads it as the
/// non-committal outcome, which is the honest answer: something else owns that
/// name and this probe learned nothing about the directory.
pub(super) fn create_write_probe(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
}

/// Ask the destination directory directly, because the error chain would not
/// say: create a file in it and delete it again.
///
/// Only ever called on a save that has ALREADY failed, so the transient probe
/// file costs nothing on the happy path.
fn probe_destination_dir(dir: &Path) -> DirProbe {
    match dir.try_exists() {
        Ok(true) => {}
        Ok(false) => return DirProbe::Unreachable,
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return DirProbe::Denied,
        // A directory whose metadata cannot be read for any other reason (a
        // removed stick, a dropped share, a name the OS will not resolve) is
        // not somewhere a file can be written either.
        Err(_) => return DirProbe::Unreachable,
    }
    let probe = dir.join(format!(
        ".stalagmight-write-probe-{}-{}",
        std::process::id(),
        PROBE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    match create_write_probe(&probe) {
        Ok(file) => {
            drop(file);
            if let Err(e) = std::fs::remove_file(&probe) {
                tracing::debug!(
                    path = ?probe,
                    error = %e,
                    "Could not remove the write probe; it is left behind"
                );
            }
            DirProbe::Writable
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => DirProbe::Denied,
        Err(_) => DirProbe::Other,
    }
}

/// Distinguishes concurrent probes in the same process.
static PROBE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(super) fn save_exceeds_path_limit(target: &Path) -> bool {
    use crate::core::loading::over_legacy_path_limit;
    over_legacy_path_limit(target)
        || over_legacy_path_limit(&target.with_file_name(".stalagmight-XXXXXX.tmp"))
}

/// Classify a failed save of `target`.
///
/// Three signals, in order:
///
/// 1. the error chain itself, when it is explicit (a typed `PermissionDenied`
///    or `NotFound`, or a message that names one);
/// 2. the destination being longer than SQLite's win32 VFS can open - which its
///    parent directory stat-ing perfectly fine does NOT rule out, because Rust's
///    own std calls go through `\\?\` verbatim paths and SQLite's do not;
/// 3. SQLite's ambiguous `SQLITE_CANTOPEN` message, resolved by probing the
///    destination directory. A directory that accepts a file is denying us
///    nothing, so ONLY a probe that is itself refused makes this a permission
///    denial - the corroboration that stops an over-`MAX_PATH` Windows path
///    being answered with macOS Privacy & Security steps (#429).
fn classify_save_failure(target: &Path, err: &anyhow::Error) -> SaveFailureKind {
    if crate::core::loading::is_permission_denied(err) {
        return SaveFailureKind::PermissionDenied;
    }
    if crate::core::loading::is_path_not_found(err) {
        return SaveFailureKind::PathNotFound;
    }
    if !crate::core::loading::mentions_unopenable_database(err) {
        return SaveFailureKind::Other;
    }
    if cfg!(windows) && save_exceeds_path_limit(target) {
        return SaveFailureKind::PathTooLong;
    }
    let Some(dir) = target.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return SaveFailureKind::Other;
    };
    match probe_destination_dir(dir) {
        DirProbe::Denied => SaveFailureKind::PermissionDenied,
        DirProbe::Unreachable => SaveFailureKind::PathNotFound,
        DirProbe::Writable | DirProbe::Other => SaveFailureKind::Other,
    }
}

/// Build a save-failure `CommandResult`, tagging it with the marker that tells
/// the frontend which remediation to show, and logging the full error chain -
/// the one place every failing save passes through, so a failure that only ever
/// happens on a user's machine is still diagnosable from their log (#429).
pub(super) fn save_failure(context: &str, target: &Path, err: &anyhow::Error) -> CommandResult {
    let detail = format!("{context}: {err}");
    let kind = classify_save_failure(target, err);
    tracing::warn!(
        path = ?target,
        stage = context,
        classification = kind.as_str(),
        chain = %crate::core::loading::error_chain(err),
        purpose = "persist edits safely",
        "Save failed"
    );
    match kind.code() {
        Some(code) => CommandResult::failure(format!("{code}: {detail}")),
        None => CommandResult::failure(detail),
    }
}

/// The undo-less heals a save applies to the LIVE project, in one place.
///
/// Every one of them mutates the open project with **no undo entry of its own**,
/// which is what makes them interesting: a `ProjectSnapshotPair` captured before
/// a save holds the pre-heal project in both halves, so undoing (or redoing) an
/// unrelated entry recorded before the save would otherwise revert the heal and
/// make the project at a given undo depth depend on the route taken to reach it
/// (issue #413, finding 11). [`reapply_heals_after_restore`] is the other half
/// of that fix and documents, heal by heal, which of these a restore re-applies.
///
/// Called AFTER the unresolvable-cross-reference gate in [`AppState::save_project`],
/// deliberately: two of these (the non-finite sanitize above all) are destructive,
/// and a REFUSED save must leave the open project byte-for-byte unchanged.
fn apply_save_heals(project: &mut Project) {
    // Mint UUIDs for any shot still missing one (pre-v6 .stalx
    // files loaded today come back with NULL uuid columns). The UUID
    // is the station identity every cross-reference anchors to
    // (`StationKey::AfterShot`), and it is what keeps the `.tml`
    // SpeleoDB renders byte-stable across re-exports, so it has to be
    // settled BEFORE the SQLite write rather than minted per-consumer.
    project.ensure_shot_uuids();
    // Re-mint any within-section duplicate shot UUID before refs are resolved
    // to positional form for persistence. resolve_key snaps AfterShot(uuid) to
    // the FIRST matching shot, so a ref anchored on a later duplicate would be
    // written to the wrong station - duplicate_shot_uuid is a Critical violation
    // that the unresolvable-cross-reference save gate does NOT catch (the
    // ref still resolves, just to the wrong shot). Re-minting is lossless and
    // non-destructive: the kept (first) occurrence keeps its UUID so refs
    // anchored on it stay faithful, and it clears the Critical so the heal isn't
    // re-detected on the next load. (Mirrors the load-path dedup in
    // redrive_offsets_after_load; non-destructive, unlike dropping a dangling
    // ref, so unlike those it is safe to auto-heal on save rather than block.)
    project.ensure_unique_shot_uuids();

    // Capture the least-squares gauge pair for any section that lacks one (#24), now that
    // every shot is guaranteed a UUID. Recording the station the section is ALREADY using
    // means capturing never moves anybody's coordinates; from here on the gauge is named by
    // a pair of shots rather than re-derived from an index that a later append can shift.
    project.capture_missing_gauge_anchors();

    // Drop section_offsets for sections that no longer exist. An orphan entry
    // (a section removed via a path that bypassed cleanup) is dead data, and the
    // SQLite section_offsets row carries a FOREIGN KEY to sections(id) - writing
    // it aborts the ENTIRE save with a generic FK error rather than routing the
    // user to Repair. Lossless (matches repair_structural_integrity), so heal on
    // save. (orphan_section_offset is Critical but the save gate only sees
    // station cross-refs, not section_offsets.)
    let existing_sections: std::collections::HashSet<SectionId> =
        project.sections.iter().map(|s| s.id).collect();
    project
        .section_offsets
        .retain(|sid, _| existing_sections.contains(sid));

    // Sanitize non-finite (NaN/inf) section offsets before persisting, mirroring
    // the load-boundary guard and the shot sanitize below. section_offsets has no
    // other finite guard, and a non-finite offset would either be coerced to NULL
    // by SQLite (a NaN, aborting the save) or persist (an inf) and poison every
    // world coordinate for that component on the next load.
    //
    // Through `write_section_offset`, not by rewriting the tuple in place: a
    // fully-sanitized offset is (0, 0), which means "not displaced", and this
    // map spells that as an ABSENT key. Writing the zero row instead persisted
    // an inert entry the same project reached by any other route would not have
    // - the exact shape `write_section_offset` exists to prevent (#413 finding
    // 2) - and the row then had to be loaded, cascaded over and re-saved.
    let non_finite: Vec<SectionId> = project
        .section_offsets
        .iter()
        .filter(|(_, offset)| !offset.0.is_finite() || !offset.1.is_finite())
        .map(|(id, _)| *id)
        .collect();
    for id in non_finite {
        let offset = project.section_offset(id);
        let finite = (
            if offset.0.is_finite() { offset.0 } else { 0.0 },
            if offset.1.is_finite() { offset.1 } else { 0.0 },
        );
        Project::write_section_offset(&mut project.section_offsets, id, finite);
    }

    // Sanitize non-finite (NaN/inf) shot geometry before binding. A NaN cannot
    // be stored in a `REAL NOT NULL` column (SQLite coerces it to NULL → the
    // INSERT aborts the whole save), and an inf would persist and only be
    // neutralized on the next load. The load path already sanitizes, so mirror
    // it here so a save can neither abort nor write unusable geometry.
    // (non_finite_geometry is a detect-only Critical that Repair can't auto-fix,
    // so blocking the save would strand the user; neutralizing matches the load
    // round-trip - the value was already unusable.)
    for section in &mut project.sections {
        for shot in &mut section.shots {
            shot.sanitize_non_finite();
        }
    }
}

/// The gauge pairs a recorded snapshot holds, by section id (sections with a
/// pair only): what the EDIT on the other side of a snapshot pair wrote, as
/// opposed to a pair a save captured after the entry was recorded.
pub(crate) type RecordedGauges = std::collections::HashMap<SectionId, (String, Option<String>)>;

/// Read just the gauge pairs out of a project snapshot. serde skips every
/// other field, so this costs one scan of the text, not a project. `None` when
/// the snapshot does not parse.
pub(super) fn recorded_gauge_pairs(snapshot: &str) -> Option<RecordedGauges> {
    #[derive(serde::Deserialize)]
    struct GaugeOf {
        id: SectionId,
        #[serde(default)]
        gauge_shot_uuid: Option<String>,
        #[serde(default)]
        gauge_neighbour_uuid: Option<String>,
    }
    #[derive(serde::Deserialize)]
    struct Gauges {
        #[serde(default)]
        sections: Vec<GaugeOf>,
    }
    let gauges: Gauges = serde_json::from_str(snapshot).ok()?;
    Some(
        gauges
            .sections
            .into_iter()
            .filter_map(|s| Some((s.id, (s.gauge_shot_uuid?, s.gauge_neighbour_uuid))))
            .collect(),
    )
}

/// Bring a project restored from an undo/redo snapshot up to the standard a
/// saved project is held to, so a history move cannot revert a save's heal
/// (issue #413, finding 11).
///
/// `live` is the project being replaced - what the heals have already been
/// applied to.
///
/// The full save-time set is [`apply_save_heals`]; this is the subset a RESTORE
/// may re-apply, decided per heal rather than wholesale, because a restore that
/// changes more than the save changed is a new route-dependence rather than a
/// fix:
///
/// * `ensure_shot_uuids` - RE-APPLIED. Pure fill-in: it only touches a shot with
///   no uuid, and it cannot alter one that has it. (A no-op in practice today -
///   `Section::new` mints, and the load path mints - which is exactly why it is
///   safe to keep as a guarantee.)
/// * `capture_missing_gauge_anchors` - RE-APPLIED AS A CARRY-FORWARD, not as a
///   fresh capture. The anchors `live` holds are copied onto any restored
///   section that has none AND CAN RESOLVE THEM, so the pair a save recorded
///   survives the undo. It is deliberately NOT the unconditional capture:
///   minting anchors for a project that has never been saved would have a
///   restore invent state no save authorised, and the restored project would
///   then differ from the state it is supposed to be restoring. Neither
///   direction can OVERWRITE an anchor - both the app's capture and this
///   carry-forward skip a section that already has one - so the pair a section
///   is pinned to never moves.
///
/// # The half of finding 11 this does NOT cover, and what does
///
/// KEPT, not superseded, by `AppState::refresh_snapshot_pair_counterpart`
/// (`undo.rs`) - the two cover different halves of a history move and the split
/// is exact:
///
/// * THIS covers the half being RESTORED. It reaches into a payload recorded
///   before a heal and brings it up to date, which nothing else can do: the
///   payload is the only record of that state, so if the restore did not repair
///   it the heal would simply be reverted.
/// * THE REFRESH covers the half being LEFT BEHIND, by re-recording it from the
///   live project. That is what makes the reverse move exact - and it is the only
///   thing that can, because this carry-forward is a LIVE-SECTION LOOKUP and a
///   snapshot pair whose halves disagree about whether a section EXISTS (a
///   `Batch` holding a `CreateSection`, `execute_delete_shot_range_split`'s
///   re-created tail) has no live counterpart at the moment the section comes
///   back (#413, finding 11's re-creation residue).
///
/// Neither subsumes the other, and this one is also on the path of every
/// `ProjectSnapshot`, rollback and load-time restore, where there is no pair to
/// refresh at all.
/// * `ensure_unique_shot_uuids` - NOT re-applied. It RE-MINTS an existing uuid,
///   which is not fill-in, and the pre-repair state of a `duplicate_shot_uuid`
///   Repair is a snapshot that intentionally holds duplicates: undoing that
///   Repair has to restore them exactly (`restore_snapshot_into` says the same
///   thing about its legacy-canonicalization block, and
///   `undo_of_duplicate_uuid_repair_restores_the_duplicates` pins it).
/// * the orphan `section_offsets` retain - NOT re-applied. It DROPS state rather
///   than filling it in, and an orphan key is inert until the next save: every
///   consumer looks offsets up by an id in `sections`, and the save runs its own
///   retain before the FK-bearing write. Restoring it faithfully keeps undo an
///   exact inverse.
/// * the non-finite sanitize - NOT re-applied. It is destructive, which is why
///   the save runs it only after the save gate and why a refused save
///   deliberately leaves it undone. An undo must not rewrite the user's values;
///   the load and save boundaries neutralize them where it matters.
///
/// `edited`: for a step through a snapshot pair, the gauge pairs the half
/// being LEFT BEHIND held when it was recorded. A live pair equal to one of
/// them is the edit's own (a combine that pins its kept section's gauge on the
/// station it was on), not a save's capture, so it is not carried across: the
/// restored half did not have it, and the step is an exact inverse.
pub(super) fn reapply_heals_after_restore(
    restored: &mut Project,
    live: Option<&Project>,
    edited: Option<&RecordedGauges>,
) {
    restored.ensure_shot_uuids();
    let Some(live) = live else {
        return;
    };
    for section in &mut restored.sections {
        if section.gauge_shot_uuid.is_some() {
            continue;
        }
        let Some(healed) = live
            .sections
            .iter()
            .find(|candidate| candidate.id == section.id)
        else {
            continue;
        };
        let Some(gauge_shot) = healed.gauge_shot_uuid.as_deref() else {
            continue;
        };
        let edits_own =
            edited
                .and_then(|pairs| pairs.get(&section.id))
                .is_some_and(|(shot, neighbour)| {
                    shot == gauge_shot
                        && neighbour.as_deref() == healed.gauge_neighbour_uuid.as_deref()
                });
        if edits_own {
            continue;
        }
        // Matched by id, but the pair names shots BY UUID - and the section this
        // is being copied onto is a DIFFERENT state of that id, which need not
        // hold them. `DeleteShot` records a snapshot pair; save while the undo
        // has the deleted shot back, and the pair a save captures names a shot
        // the `after` half never had.
        //
        // A pair that does not resolve is not a weaker pin, it is no pin at all,
        // and it is worse than none: `Project::gauge_index` silently falls back
        // to the index rule, and `capture_missing_gauge_anchors` skips every
        // section whose `gauge_shot_uuid.is_some()` - so the section stays on the
        // fallback, and the gauge walks onto a new far station the next time the
        // section is extended, which is the whole defect the pair exists to
        // prevent (#24). Leaving the anchors as the snapshot had them (unset) is
        // what lets the next save capture a pair the section can actually
        // resolve.
        let holds = |uuid: &str| {
            section
                .shots
                .iter()
                .any(|s| s.uuid.as_deref() == Some(uuid))
        };
        // The neighbour is legitimately absent for a single-shot section, so
        // "unset" passes and only a RECORDED one has to resolve.
        if !holds(gauge_shot) || !healed.gauge_neighbour_uuid.as_deref().is_none_or(holds) {
            continue;
        }
        section.gauge_shot_uuid = healed.gauge_shot_uuid.clone();
        section.gauge_neighbour_uuid = healed.gauge_neighbour_uuid.clone();
    }
}

impl AppState {
    /// True when the open project's initial save is still deferred - it was created
    /// with no save path and has never been written to disk, so it has no `.stalx`
    /// file and no Recent Projects entry yet. Used to durably persist a brand-new
    /// project on its first import (#92), at the command every import path funnels
    /// through, so the fix survives changes to the import UI. Backed by an explicit
    /// flag (set at deferred creation, cleared on save/open/load) rather than
    /// inferred from the DB handle or file existence, both of which are ambiguous.
    pub fn initial_save_deferred(&self) -> bool {
        self.initial_save_deferred
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub(super) fn save_project(&self, path: Option<PathBuf>) -> CommandResult {
        self.save_project_at_generation(path, None, None)
    }

    pub(super) fn save_project_at_generation(
        &self,
        path: Option<PathBuf>,
        expected_generation: Option<u64>,
        publish_link: Option<&crate::models::SpeleoLink>,
    ) -> CommandResult {
        let allow_cache_slot = publish_link.is_some();
        let Ok(mut proj_guard) = self.project.lock() else {
            return CommandResult::failure("Failed to lock project".to_string());
        };

        if expected_generation
            .is_some_and(|generation| self.speleodb_session_generation() != generation)
        {
            return CommandResult::failure("The project session changed before saving".to_string());
        }
        let Some(project) = proj_guard.as_mut() else {
            return CommandResult::failure("No project open".to_string());
        };

        // Refuse to persist a project with unresolvable cross-references (a station an
        // endpoint anchors on was deleted) BEFORE the heals below mutate the live
        // project. The heals (UUID mint/dedup, orphan-offset drop, and the DESTRUCTIVE
        // non-finite sanitize) do NOT affect this predicate - it depends only on
        // section existence and anchor resolution - so checking first is equivalent
        // for the block decision but guarantees a REFUSED save leaves the open project
        // byte-for-byte unchanged (the non-finite sanitize rewrites shot values to
        // finite defaults with no undo entry, so mutating on a refused save would
        // silently lose the user's data).
        //
        // This applies to AUTO-SAVE as well as manual saves: AUTO-SAVE MUST NEVER
        // PERSIST A BROKEN PROJECT. When the project is broken the save is refused (no
        // file written) and the caller surfaces that auto-save did not run (the
        // auto-save indicator + the integrity banner); the user restores integrity via
        // Repair, after which saves resume. This is the single chokepoint that
        // guarantees only sound projects reach disk.
        if project.has_unresolvable_cross_references() {
            let count = project
                .check_structural_integrity()
                .iter()
                .filter(|v| {
                    matches!(
                        v.category.as_str(),
                        "dangling_merge_ref"
                            | "dangling_closure_ref"
                            | "dangling_zero_datum_ref"
                            | "orphan_station_offset"
                            | "orphan_station_comment"
                    )
                })
                .count();
            tracing::error!(
                count,
                purpose = "block persisting unresolvable cross-references",
                "Refused to save project with dangling cross-references"
            );
            return CommandResult::failure(format!(
                "Can't save: the project has {count} unresolved cross-reference{} \
                 (a station they point to was deleted). Use \"Repair\" in the \
                 integrity banner, then save.",
                if count == 1 { "" } else { "s" }
            ));
        }

        // The undo-less heals, all of them, in `apply_save_heals` - which is
        // also what a snapshot restore consults so an undo of an entry recorded
        // BEFORE this save cannot revert them (#413, finding 11).
        apply_save_heals(project);
        // [#741] Decided on the healed project the file is written from.
        let older_builds_drop_fixes = crate::persistence::holds_datum_extras(project);

        // Don't let geometric corruption persist silently: a release-mode warning
        // when drifted merges are about to be written. (The frontend re-checks
        // after save and offers a repair via the integrity banner.)
        let misaligned = project.check_merge_alignment();
        if !misaligned.is_empty() {
            tracing::warn!(
                count = misaligned.len(),
                purpose = "flag misaligned merges before persisting",
                "Saving a project with drifted station merges"
            );
            for violation in &misaligned {
                tracing::warn!(category = %violation.category, "{}", violation.message);
            }
        }

        // Determine save path and ensure .stalx extension
        let is_implicit_save = path.is_none();
        let save_path = path.or_else(|| project.file_path.clone());
        let mut save_path = match save_path {
            Some(p) => {
                // Ensure .stalx extension
                if p.extension().is_none_or(|ext| ext != "stalx") {
                    p.with_extension("stalx")
                } else {
                    p
                }
            }
            None => return CommandResult::failure("No save path specified".to_string()),
        };

        // On the first implicit save (path omitted), avoid overwriting an existing file.
        // A deferred new project only reserved its path; if a file is there now, it is
        // someone else's, so auto-rename. Any other project owns the file at its path,
        // whether or not a connection to it is open.
        if is_implicit_save && self.initial_save_deferred() {
            let candidate_path = Self::next_available_project_path(&save_path);
            if candidate_path != save_path {
                tracing::warn!(
                    requested_path = ?save_path,
                    selected_path = ?candidate_path,
                    purpose = "avoid overwriting existing project on first implicit save",
                    "Implicit first save path already exists; using auto-renamed path"
                );
                save_path = candidate_path;
            }
        }

        let cache_slot = is_cache_slot(&save_path);
        if cache_slot
            && is_implicit_save
            && matches!(save_path.try_exists(), Ok(false))
            && self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_none()
        {
            return would_lose_data(
                &save_path,
                "the managed SpeleoDB file is missing",
                SAVE_AS_REMEDY,
            );
        }

        // The destination folder has to be there before anything is opened.
        // SQLite answers a deleted folder or an unmapped drive with the same
        // errno-free "unable to open database file" as a genuine denial, so
        // asking first is what lets the user be told which one it is instead of
        // being handed a raw database error (#429).
        if let Some(parent) = save_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            let reachable = match parent.try_exists() {
                Ok(present) => present,
                // A folder whose metadata cannot be read at all - a removed
                // stick, a dropped share - cannot host the save either. A
                // permission error is the one exception: the folder IS there,
                // and the pipeline below classifies that denial with its own
                // guidance.
                Err(e) => e.kind() == std::io::ErrorKind::PermissionDenied,
            };
            if !reachable {
                tracing::warn!(
                    path = ?save_path,
                    parent = ?parent,
                    purpose = "persist edits safely",
                    "Save refused: the destination folder is not reachable"
                );
                return CommandResult::failure(format!(
                    "{}: Cannot save to {}: the folder no longer exists or the drive is not \
                     connected",
                    crate::core::loading::PATH_NOT_FOUND_CODE,
                    save_path.display()
                ));
            }
        }

        // Whether this save replaces the project's own file, the only copy of what
        // the reads below carry over.
        let replaces_own_file = is_implicit_save
            || project
                .file_path
                .as_ref()
                .is_some_and(|own| same_file(own, &save_path));
        // A deferred project has no file yet. Report access errors with the
        // destination's filesystem code so an import can explain the remedy.
        let deferred = self.initial_save_deferred();
        if deferred {
            if let Err(error) = save_path.try_exists() {
                return save_failure(
                    "Failed to access save destination",
                    &save_path,
                    &error.into(),
                );
            }
        }
        // A live handle may still point at an inode another program replaced.
        if replaces_own_file {
            let mut database = self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(error) =
                verify_overwrite(project, &save_path, deferred, database.as_mut(), |_| Ok(()))
            {
                return overwrite_failure(&save_path, &error);
            }
        }
        if cache_slot && !allow_cache_slot && !replaces_own_file {
            return would_lose_data(
                &save_path,
                "this destination is reserved for a project linked to SpeleoDB",
                SAVE_AS_REMEDY,
            );
        }
        if allow_cache_slot && !matches!(save_path.try_exists(), Ok(false)) {
            return would_lose_data(
                &save_path,
                "the new SpeleoDB cache destination is already occupied",
                "",
            );
        }
        let can_rescue = !replaces_own_file && !cache_slot;
        let mut rescue_reason = None;
        if let Err(reason) = self.reconnect_to_own_file(project) {
            if !can_rescue {
                return overwrite_failure(&save_path, &reason);
            }
            rescue_reason = Some(reason.to_string());
        }

        tracing::info!(final_path = ?save_path, "Starting safe save operation");

        let (source_link, unknown_tables) = match self.link_and_unknown_tables() {
            Ok(read) => read,
            Err(reason) if can_rescue => {
                rescue_reason = Some(reason);
                (None, Vec::new())
            }
            Err(reason) => return would_lose_data(&save_path, &reason, SAVE_AS_REMEDY),
        };
        if allow_cache_slot
            && (source_link.is_some() || rescue_reason.is_some() || replaces_own_file)
        {
            return CommandResult::failure(
                "The publish source is no longer a local project".to_owned(),
            );
        }
        if replaces_own_file && !unknown_tables.is_empty() {
            return would_lose_data(
                &save_path,
                &describe_unknown_tables(&unknown_tables),
                SAVE_AS_REMEDY,
            );
        }

        let warn_if_tables_dropped = |result: &mut CommandResult| {
            if !unknown_tables.is_empty() {
                result.warnings.push(crate::core::ValidationWarning {
                    code: "UNKNOWN_TABLES_DROPPED".to_owned(),
                    message: format!(
                        "The saved copy excludes tables this version cannot read ({}). Keep the original file to retain that data.",
                        unknown_table_names(&unknown_tables)
                    ),
                    severity: crate::core::WarningSeverity::Warning,
                });
            }
        };

        let display_generation = self
            .display_settings_gen
            .load(std::sync::atomic::Ordering::Relaxed);
        let display_settings = self.load_display_settings().unwrap_or_else(|_| {
            self.display_settings_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        });

        // The project model has no ignored warnings. Read the file's rows
        // with legacy column support and retain them through the final check.
        let fallback = chrono::Utc::now();
        let carried_ignores = {
            // Recover a poisoned lock rather than silently dropping every ignore.
            let db_guard = self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match db_guard.as_ref() {
                Some(db) if rescue_reason.is_some() => {
                    Ok(db.load_resolved_warnings_verbatim().unwrap_or_default())
                }
                Some(db) => db.load_resolved_warnings_for_save(fallback),
                None => Ok(Vec::new()),
            }
        };
        let source_warnings;
        let resolved_warnings: Vec<_> = match carried_ignores {
            Ok(rows) => {
                // Compare the source before remapping shots or adding pending ignores.
                source_warnings = rows;
                // Drop rows whose section no longer exists. resolved_warnings has
                // a FOREIGN KEY on section_id and the carry-over re-inserts in a
                // single transaction - one orphaned row (e.g. a section deleted
                // after a warning on it was ignored; delete_section is in-memory
                // only and never prunes this table) would abort the whole
                // transaction and silently drop EVERY still-valid ignore.
                let section_ids: std::collections::HashSet<_> =
                    project.sections.iter().map(|s| s.id).collect();
                // Re-derive each UUID-keyed row's stored (section_id, shot_id)
                // from the live shot's CURRENT position so two distinct live
                // shots never share a (section_id, shot_id) in the fresh save
                // file (issue #57). save_project writes shot_id =
                // section_id*FEATURE_ID_STRIDE + sequence_order, so we derive
                // the same value from the in-memory project; load regenerates
                // ids with this identical formula. Without this, a renumber that
                // lands a different shot on a stale UUID-keyed row's old position
                // would let INSERT OR REPLACE (against UNIQUE(section_id, shot_id,
                // warning_code)) silently delete the older shot's still-valid
                // ignore.
                // Key by (section_id, uuid), not uuid alone: shot UUIDs are unique
                // across the live project, but a STORED row may name an id that
                // two sections held before the load renamed one copy, and only
                // its section says which shot it meant (issue #57 / Codex).
                let live_positions: std::collections::HashMap<(SectionId, &str), (SectionId, u32)> =
                    project
                        .sections
                        .iter()
                        .flat_map(|s| {
                            s.shots.iter().enumerate().filter_map(move |(seq, sh)| {
                                sh.uuid.as_deref().map(|u| {
                                    (
                                        (s.id, u),
                                        (
                                            s.id,
                                            s.id * crate::models::FEATURE_ID_STRIDE + seq as u32,
                                        ),
                                    )
                                })
                            })
                        })
                        .collect();
                // Index live shots by their CURRENT (section_id, shot_id) → (uuid,
                // saved position). A position-keyed (NULL-uuid) row written before
                // its shot's UUID was persisted (resolve_warning on a pre-v6 or
                // not-yet-saved shot) is upgraded here: THIS save persists every
                // shot's UUID, so we re-key such a row to the shot's saved position
                // AND its now-persisted UUID. Without this, its stale in-memory
                // shot_id could point at a different shot (or none) after an
                // insert/delete on the next load (issue #57 / Codex).
                let live_by_id: std::collections::HashMap<
                    (SectionId, u32),
                    (&str, (SectionId, u32)),
                > = project
                    .sections
                    .iter()
                    .flat_map(|s| {
                        s.shots.iter().enumerate().filter_map(move |(seq, sh)| {
                            sh.uuid.as_deref().map(|u| {
                                (
                                    (s.id, sh.id),
                                    (
                                        u,
                                        (
                                            s.id,
                                            s.id * crate::models::FEATURE_ID_STRIDE + seq as u32,
                                        ),
                                    ),
                                )
                            })
                        })
                    })
                    .collect();
                let homes = super::warnings::ShotHomes::of(project);
                // Remap each UUID-keyed row to its shot's live position; DROP a
                // UUID-keyed row whose shot was deleted (UUID no longer live) - it
                // can never match a live shot by UUID on reload, so it is dead.
                // Keeping it with its stale id would let it collide (under
                // UNIQUE(section_id, shot_id, warning_code) + INSERT OR REPLACE)
                // with a live shot that a renumber moved onto that position, and
                // REPLACE could drop either row depending on insert order - i.e.
                // silently lose the live shot's still-valid ignore. Dropping dead
                // rows here also stops them accumulating across saves. NULL-uuid
                // (legacy, position-keyed) rows are kept and matched by position
                // (the load-time backfill upgrades the ones that map to a shot).
                source_warnings
                    .iter()
                    .cloned()
                    .chain(self.pending_ignores())
                    .filter_map(|mut r| {
                        match r.shot_uuid.as_deref() {
                            Some(uuid) => {
                                // Look up by (section_id, uuid). A row stored against
                                // an id the load renamed (a cross-section repeat in a
                                // file saved before shot UUIDs were project-wide
                                // unique) names its shot through the derived id, and
                                // is re-keyed to it here: this save persists it.
                                let live = crate::models::live_shot_uuid_for_stored(
                                    r.section_id,
                                    uuid,
                                    |id| live_positions.contains_key(&(r.section_id, id)),
                                );
                                // A shot a split or combine moved to another
                                // section keeps its uuid: re-key the row to its
                                // new section rather than drop it.
                                let (home, live_uuid) = match live {
                                    Some(live) => (r.section_id, live),
                                    None => (homes.moved_to(r.section_id, uuid)?, uuid.to_string()),
                                };
                                let &(sec, shot) =
                                    live_positions.get(&(home, live_uuid.as_str()))?;
                                r.shot_uuid = Some(live_uuid);
                                r.section_id = sec;
                                r.shot_id = shot;
                                Some(r)
                            }
                            None => {
                                // Upgrade a position-keyed row to its shot's saved
                                // position + now-persisted UUID when its (section_id,
                                // shot_id) still maps to a live shot. A row that maps
                                // to NO live shot is DEAD (its shot was deleted) - DROP
                                // it: carrying it forward would let the load-time
                                // position backfill re-attach it to whatever shot now
                                // occupies that saved position, suppressing an
                                // unrelated shot's warning (issue #57 / Codex).
                                let &(uuid, (sec, shot)) =
                                    live_by_id.get(&(r.section_id, r.shot_id))?;
                                r.shot_uuid = Some(uuid.to_string());
                                r.section_id = sec;
                                r.shot_id = shot;
                                Some(r)
                            }
                        }
                    })
                    // Then drop any (legacy) row whose section no longer exists so
                    // the FK on section_id holds for every carried-over row.
                    .filter(|r| section_ids.contains(&r.section_id))
                    .collect()
            }
            // These rows are the only copy of the user's ignores. A failed
            // read must stop replacement before an empty list becomes permanent.
            // Clamp the cause because SQLite can quote identifiers from the file.
            Err(e) => {
                tracing::error!(
                    error = %e,
                    purpose = "carry resolved warnings across save",
                    "Refused to save: the resolved-warnings table could not be read, and the \
                     save would rebuild the file without the user's ignores"
                );
                return CommandResult::failure(format!(
                    "{}: Can't save: this project's list of ignored warnings could not be read \
                     ({}). Saving would rewrite the file without them, so nothing was written - \
                     the file on disk is unchanged.",
                    crate::core::loading::IGNORES_UNREADABLE_CODE,
                    crate::core::loading::clamp_quoted_error(&e.to_string()),
                ));
            }
        };

        // Keep this pending until the session's own save commits. A failed
        // stage or a detached copy must not consume the edit.
        let disconnected_edit = self.disconnected_edit_at();
        let mut speleo_link = source_link.clone();
        if let (Some(edited_at), Some(link)) = (&disconnected_edit, &mut speleo_link) {
            super::speleodb_session::apply_pending_edit(link, edited_at);
        }

        // Explicit saves of a managed project write a detached copy. Only
        // publish may relocate a local file into a newly created cache slot.
        let copy_only = rescue_reason.is_some() || (speleo_link.is_some() && !is_implicit_save);
        if copy_only {
            // Refuse the managed file itself as the copy's destination: writing an
            // unlinked copy over it would strip the managed project's link in
            // place - the one outcome this whole arrangement exists to prevent.
            // Both spellings of "itself" are checked: the open file, and the
            // project's canonical cache slot (they are normally the same file, but
            // `same_file` cannot bridge them when one side does not resolve).
            let names_the_managed_file = project
                .file_path
                .as_ref()
                .is_some_and(|open| same_file(open, &save_path))
                || speleo_link.as_ref().is_some_and(|link| {
                    super::speleodb::validate_project_id(&link.project_id).is_ok()
                        && super::speleodb_local_state::cache_root().is_some_and(|root| {
                            super::speleodb_local_state::is_the_cached_copy(
                                &root,
                                &link.project_id,
                                &save_path,
                            )
                        })
                });
            if names_the_managed_file || cache_slot {
                return CommandResult::failure(format!(
                    "\"{}\" is the managed copy of \"{}\" - Save a Copy needs a \
                     different destination. Use Save to save the project itself.",
                    save_path.display(),
                    project.name
                ));
            }
        }
        // [#303] The Unwind chain pointer needs the same treatment, and for a sharper
        // reason than "it would be lost". Losing it is documented as benign - the next
        // Unwind restarts from BASE - but the pointer is also what EXCUSES the dirty bit
        // a walk leaves behind. Dropped here, a copy the user only unwound reads as
        // holding un-pushed work nobody warned them about, so the confirmation and the
        // backend guard disagree: the dialog resolved the flag before an autosave, the
        // guard re-derived it after, and the Unwind failed on press with "this copy holds
        // un-pushed edits that the undo history no longer covers". A scripted run never
        // sees it because nothing saves in between; a person pausing between two Unwinds
        // hits it every time.
        // A detached copy deliberately sheds both markers, so it does not need to read
        // them. For a managed save, keep absence distinct from a read error: if either
        // marker cannot be preserved, the selected fail-closed policy is to save the
        // survey with no undo history rather than publish unclassified inherited rows.
        let marker_snapshot = if copy_only {
            Ok((None, None))
        } else {
            let db_guard = self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match db_guard.as_ref() {
                Some(db) => db.load_speleo_undo_chain().and_then(|chain| {
                    self.cache_unwound_from(chain.clone());
                    db.load_speleo_undo_watermark()
                        .map(|watermark| (chain, watermark))
                }),
                None => Ok((None, None)),
            }
        };
        let (speleo_undo_chain, speleo_undo_watermark, mut marker_preservation_failed) =
            match marker_snapshot {
                Ok((chain, watermark)) => (chain, watermark, false),
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        purpose = "save without unclassified inherited undo history (#303)",
                        "Could not read the undo-chain metadata; the saved file will drop Undo and Redo history"
                    );
                    (None, None, true)
                }
            };

        // Build the new file beside the destination, whole and synced to disk. A
        // detached copy sheds everything that ties this machine to the server: the
        // link, the Unwind chain position and the inherited-history watermark. A copy
        // that kept the watermark and was later linked would have its own first push
        // cut the user's history as "inherited".
        let mut carried = CarriedRows {
            display_settings: &display_settings,
            resolved_warnings: &resolved_warnings,
            speleo_link: publish_link.or(speleo_link.as_ref().filter(|_| !copy_only)),
            speleo_undo_chain: speleo_undo_chain
                .as_deref()
                .filter(|_| !self.disconnected_forward_edit()),
            speleo_undo_watermark: speleo_undo_watermark.as_deref(),
            history: !marker_preservation_failed,
        };
        let mut history_dropped = marker_preservation_failed;
        let mut staged = self.stage_save(&save_path, project, &carried);
        // The survey is worth saving without its history. A staging file cannot
        // roll a failed write back, so the save starts a new one without it.
        if let Err(StagingError::History { markers, error }) = &staged {
            tracing::warn!(
                %error,
                markers,
                purpose = "save the project without partial undo history",
                "Could not write the complete Undo and Redo history; saving with both stacks empty"
            );
            history_dropped = true;
            carried.history = false;
            if *markers {
                marker_preservation_failed = true;
                carried.speleo_undo_chain = None;
                carried.speleo_undo_watermark = None;
            }
            staged = self.stage_save(&save_path, project, &carried);
        }
        let (temp_path, truncated) = match staged {
            Ok(ready) => ready,
            Err(failure) => {
                let (what, error) = failure.into_parts();
                tracing::error!(
                    %error,
                    what,
                    purpose = "persist edits safely",
                    "Save failed; temp file cleaned up"
                );
                return save_failure(what, &save_path, &error);
            }
        };
        history_dropped |= truncated;

        if copy_only {
            // The destination is provably NOT the live file (refused above), so
            // the live connection stays open, the session keeps its file_path and
            // database handle, and no cache is invalidated. Rename the temp into
            // place, list the copy, and report it via `unlinked_copy_path` -
            // deliberately NOT `saved_path`, which the frontend treats as "the
            // open project now lives here".
            if let Err(e) = install_save(temp_path, &save_path, false) {
                tracing::error!(
                    error = %e,
                    purpose = "write a detached unlinked copy",
                    "Failed to rename temp file to the copy destination"
                );
                return save_failure("Failed to finalize save", &save_path, &e);
            }
            let mut result =
                CommandResult::success().with_unlinked_copy_path(save_path.display().to_string());
            if let Some(reason) = rescue_reason {
                if let Some(source) = project.file_path.as_deref() {
                    self.record_rescue(source);
                }
                result.warnings.push(crate::core::ValidationWarning {
                    code: "DETACHED_COPY".to_owned(),
                    message: format!("Saved an unlinked copy to {} because {reason}. Ignored warnings may be missing. The original project is still open.", save_path.display()),
                    severity: crate::core::WarningSeverity::Warning,
                });
            }
            drop(proj_guard);
            self.note_recent_project(&save_path);
            tracing::info!(
                path = ?save_path,
                purpose = "write a detached unlinked copy",
                "Saved an unlinked copy of a SpeleoDB-managed project"
            );
            Self::warn_history_dropped(&mut result, history_dropped);
            Self::warn_older_builds_drop_fixes(&mut result, older_builds_drop_fixes);
            warn_if_tables_dropped(&mut result);
            return result;
        }

        #[cfg(test)]
        before_replace::run(&save_path);
        // Keep database-backed edits out of the interval between checking
        // the staged snapshot and retiring the live handle for the rename.
        let reopened = {
            let mut database = self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(error) = self.preserve_display_changes(database.as_ref(), display_generation)
            {
                return save_failure(
                    "Failed to preserve changed display settings",
                    &save_path,
                    &error,
                );
            }
            if replaces_own_file {
                if let Err(error) =
                    verify_overwrite(project, &save_path, deferred, database.as_mut(), |db| {
                        verify_before_replace(
                            db,
                            &source_warnings,
                            source_link.as_ref(),
                            fallback,
                            self.disk_modified_at(),
                        )
                    })
                {
                    return overwrite_failure(&save_path, &error);
                }
            } else if let Some(db) = database.as_ref() {
                if let Err(error) = verify_ignored_warnings(db, &source_warnings, fallback) {
                    return would_lose_data(&save_path, &error.to_string(), "");
                }
            }

            // Close and quit still need the latest dirty bit if the reopen fails.
            if let Some(link) = &speleo_link {
                let mut bound = self
                    .bound_speleo_link
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if bound
                    .as_ref()
                    .is_some_and(|old| old.project_id == link.project_id)
                {
                    *bound = Some(link.clone());
                }
            }
            if let Some(link) = publish_link {
                // Keep the source handle and session intact until the linked
                // cache is open. Display writes wait for this decision too.
                let db = match install_publish(temp_path, &save_path, link) {
                    Ok(db) => db,
                    Err(error) => {
                        return save_failure("Failed to relocate project", &save_path, &error)
                    }
                };
                self.speleodb_set_open_gate(Some(link));
                database.take();
                Some(db)
            } else {
                // Windows requires closing the destination handle before rename.
                let closed = database.take().is_some();
                drop(database);
                if let Err(error) = install_save(temp_path, &save_path, false) {
                    return self.failed_install(project, &save_path, closed, &error);
                }
                None
            }
        };

        // The `.stalx` is now written, so the initial save is no longer deferred.
        // Set this BEFORE the reopen below: that path returns early on failure, and
        // the project is persisted regardless of whether the handle reopens.
        self.initial_save_deferred
            .store(false, std::sync::atomic::Ordering::Relaxed);
        // The file now holds every pending ignore (#674) - still under the
        // project guard the carry-over read them under, so none can slip in
        // between. The detached-copy branch above returns before this: the
        // session's own file did not receive them.
        self.clear_pending_ignores();
        self.cache_unwound_from(carried.speleo_undo_chain.map(str::to_owned));
        self.clear_disconnected_edits();
        self.record_disk_modified_at(Some(project.modified_at));
        project.file_path = Some(save_path.clone());

        // The installed file deliberately has no history because its chain metadata
        // could not be classified safely. Drop the live mirror at the same commit point:
        // otherwise a later save can write these same unclassified rows straight back
        // into the now-valid database and undo the fail-closed fallback.
        if marker_preservation_failed {
            let mut undo_stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            undo_stack.clear();
            undo_stack.set_inherited_through(None);
        }

        let mut result = CommandResult::success().with_path(save_path.display().to_string());
        Self::warn_history_dropped(&mut result, history_dropped);
        Self::warn_older_builds_drop_fixes(&mut result, older_builds_drop_fixes);
        warn_if_tables_dropped(&mut result);
        match reopened.map_or_else(|| reopen_saved_file(&save_path, Database::open), Ok) {
            Ok(db) => self.reopen_after_save(db, &display_settings),
            Err(error) => {
                tracing::error!(%error, "Could not reopen the saved project");
                result.warnings.push(crate::core::ValidationWarning {
                    code: "DATABASE_NOT_REOPENED".to_owned(),
                    message: "File saved, but database could not be reopened. Some features may not work until the project is reopened.".to_owned(),
                    severity: crate::core::WarningSeverity::Warning,
                });
            }
        }
        drop(proj_guard);
        self.invalidate_adjusted_cache();
        self.note_recent_project(&save_path);
        tracing::info!(path = ?save_path, "Project saved successfully");
        result
    }

    fn failed_install(
        &self,
        project: &Project,
        path: &Path,
        closed: bool,
        error: &anyhow::Error,
    ) -> CommandResult {
        let mut result = save_failure("Failed to finalize save", path, error);
        // An unsuccessful rename leaves the original in place. Restore the
        // live handle so undo persistence and display writes can continue.
        if closed {
            if let Err(reason) = self.reconnect_to_own_file(project) {
                tracing::warn!(%reason, "Could not reconnect after a failed save");
            }
            if self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_none()
            {
                result.warnings.push(crate::core::ValidationWarning {
                    code: "DATABASE_NOT_REOPENED".to_owned(),
                    message: "The project database could not be reopened after the failed save."
                        .to_owned(),
                    severity: crate::core::WarningSeverity::Warning,
                });
            }
        }
        result
    }

    /// [#741] The saved file holds GPS fixes or stored accuracies, in the side
    /// table `zero_datum_extras`. A build from before it writes a fresh file
    /// without that table on its next save, so it drops them, and neither
    /// build can tell afterwards. Reported on every such save; the frontend
    /// shows it once per project per session. Not the `"SYSTEM"` code, which
    /// belongs to the deferred-save contract.
    fn warn_older_builds_drop_fixes(result: &mut CommandResult, holds: bool) {
        if holds {
            result.warnings.push(crate::core::ValidationWarning {
                code: OLDER_BUILDS_DROP_GPS_FIXES.to_owned(),
                message: "Older versions of the app drop this project's GPS fixes and accuracies when they save it.".to_owned(),
                severity: crate::core::WarningSeverity::Warning,
            });
        }
    }

    fn warn_history_dropped(result: &mut CommandResult, dropped: bool) {
        if dropped {
            result.warnings.push(crate::core::ValidationWarning {
                code: "UNDO_HISTORY_DROPPED".to_owned(),
                message: "The project was saved, but some or all of its Undo and Redo history could not be preserved.".to_owned(),
                severity: crate::core::WarningSeverity::Warning,
            });
        }
    }

    /// A disconnected session must verify ownership before a writable open
    /// can run any migration on the file now occupying its path.
    pub(super) fn reconnect_to_own_file(&self, project: &Project) -> anyhow::Result<()> {
        let mut database = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if database.is_some() || self.initial_save_deferred() {
            return Ok(());
        }
        let Some(own) = project.file_path.as_deref() else {
            return Ok(());
        };
        let found = probe_own_file(project, own, None, |probe| {
            verify_modification_time(probe, self.disk_modified_at())?;
            self.verify_bound_link(
                probe
                    .load_speleo_link()
                    .map_err(unreadable_project)?
                    .as_ref(),
            )
        })?;
        if !found {
            anyhow::ensure!(
                self.bound_link_matches(None) && !is_cache_slot(own),
                "the managed SpeleoDB file is missing"
            );
            return Ok(());
        }
        let db = Database::open_existing(own).map_err(unreadable_project)?;
        if db.load_project_created_at().map_err(unreadable_project)? != project.created_at {
            anyhow::bail!("a different project is stored there now");
        }
        if let Ok(chain) = db.load_speleo_undo_chain() {
            self.cache_unwound_from(chain);
        }
        *database = Some(db);
        Ok(())
    }

    // A reconnect can leave a handle open across a failed staging attempt.
    // Recheck the binding on retries before committing the pending edit.
    fn verify_bound_link(&self, current: Option<&crate::models::SpeleoLink>) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.bound_link_matches(current),
            "the managed SpeleoDB link changed since this project was opened"
        );
        Ok(())
    }

    fn link_and_unknown_tables(
        &self,
    ) -> Result<(Option<crate::models::SpeleoLink>, Vec<String>), String> {
        let database = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(db) = database.as_ref() else {
            return Ok((None, Vec::new()));
        };
        let link = db.load_speleo_link().map_err(unreadable_link)?;
        self.verify_bound_link(link.as_ref())
            .map_err(|error| error.to_string())?;
        Ok((link, read_unknown_tables(db)?))
    }

    /// Build a complete file and report whether serialization cut history short.
    /// Dropping the private path discards a failed, unjournaled transaction.
    fn stage_save(
        &self,
        destination: &Path,
        project: &Project,
        carried: &CarriedRows<'_>,
    ) -> Result<(tempfile::TempPath, bool), StagingError> {
        let fatal = |what: &'static str| move |error| StagingError::Fatal { what, error };
        let (temp_path, mut db) =
            Database::open_staging(destination).map_err(fatal("Failed to create save file"))?;
        db.save_project(project)
            .map_err(fatal("Failed to save project"))?;
        for (key, value) in carried.display_settings {
            db.save_display_setting(key, value)
                .map_err(fatal("Failed to save the display settings"))?;
        }
        // The user's "Ignore" acknowledgements and the hand-off link exist nowhere
        // but in the file this one replaces, so a save that cannot write them fails.
        db.save_resolved_warnings_bulk(carried.resolved_warnings)
            .map_err(fatal("Failed to save the ignored warnings"))?;
        if let Some(link) = carried.speleo_link {
            db.save_speleo_link(Some(link))
                .map_err(fatal("Failed to save the SpeleoDB link"))?;
        }
        // Only written when there is one: `None` is already the new file's state.
        let markers = |error| StagingError::History {
            markers: true,
            error,
        };
        if let Some(sha) = carried.speleo_undo_chain {
            db.save_speleo_undo_chain(Some(sha)).map_err(markers)?;
        }
        if let Some(stamp) = carried.speleo_undo_watermark {
            db.save_speleo_undo_watermark(Some(stamp))
                .map_err(markers)?;
        }
        let mut truncated = false;
        if carried.history {
            let undo_stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let (undo_rows, redo_rows, cut_short) =
                self.history_rows_to_persist(carried.speleo_link, &undo_stack);
            truncated = cut_short;
            db.replace_history_stacks_with_timestamps(undo_rows, redo_rows)
                .map_err(|error| StagingError::History {
                    markers: false,
                    error,
                })?;
        }
        // Close the temp database before renaming, its data on disk.
        db.finish_staging(&temp_path)
            .map_err(fatal("Failed to write the save to disk"))?;
        Ok((temp_path, truncated))
    }

    /// Persist an already-locked stack. The confirmed-push path uses this while it
    /// holds the live database and undo guards, so no late edit can land between
    /// pruning memory and rewriting SQLite.
    pub(super) fn persist_locked_undo_stacks_into(
        &self,
        db: &Database,
        undo_stack: &UndoStack,
    ) -> bool {
        // [#303] A Full-mode SpeleoDB-linked project persists its WHOLE history (bounded
        // by the byte budget, not by a count) because that history is what rides in the
        // next commit and gives undo its cross-commit reach. Everything else - local
        // projects, Disabled mode - keeps the `undo_persist_limit` window unchanged.
        //
        // The link is read from the `db` handle the caller already holds rather than
        // through `undo_policy()`, which would lock the same database again.
        let link = db.load_speleo_link().ok().flatten();
        let (undo_rows, redo_rows, truncated) =
            self.history_rows_to_persist(link.as_ref(), undo_stack);
        match db.replace_history_stacks_with_timestamps(undo_rows, redo_rows) {
            Ok(()) => !truncated,
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    purpose = "preserve undo and redo history atomically",
                    "Failed to persist undo and redo stacks"
                );
                false
            }
        }
    }

    /// Both stacks as the rows a save writes, for a project linked by `link`.
    fn history_rows_to_persist(
        &self,
        link: Option<&crate::models::SpeleoLink>,
        undo_stack: &UndoStack,
    ) -> (
        Vec<(String, String, Option<String>)>,
        Vec<(String, String, Option<String>)>,
        bool,
    ) {
        let count_limit = {
            let policy = self.undo_policy_for(link);
            if policy.unlimited_depth() {
                None
            } else {
                Some(
                    self.config
                        .lock()
                        .map(|c| c.general.undo_persist_limit)
                        .unwrap_or(20),
                )
            }
        };

        // Every save writes the WHOLE (windowed) stack, because the pipeline above
        // built a fresh temp file and renamed it over the target: the reopened `db`
        // has no undo tables to add to. See `UndoStack::rows_to_persist`.
        let (undo_rows, undo_cut) = undo_stack.rows_with_status(PersistStack::Undo, count_limit);

        // [#303] Redo is persisted in EVERY mode, including Full, where that means a
        // save can write up to 2x `UNDO_BYTE_BUDGET_BYTES` - the budget is applied to
        // the two stacks independently.
        //
        // That doubling is deliberate and was re-decided after review, so do not
        // "fix" it by skipping redo in Full mode: that change was made and reversed.
        // The reasoning is that 64 MiB is a CEILING, not growth - each stack is
        // bounded by the budget, and a confirmed push clears the undo history - and
        // that persisting redo is what keeps a redo branch alive across a close and
        // reopen. Dropping it bought a smaller save on exactly the projects whose
        // saves are largest, and cost redo-after-reopen on all of them, which is the
        // worse end of the trade.
        //
        // None of the redo half reaches the server either way: `redo_stack` is
        // unconditionally in `PUSH_SNAPSHOT_LOCAL_TABLES`, so this is local-only cost
        // for a local-only feature.
        let (redo_rows, redo_cut) = undo_stack.rows_with_status(PersistStack::Redo, count_limit);
        (undo_rows, redo_rows, undo_cut || redo_cut)
    }

    /// Put `path` at the head of the recent-projects list and persist it to
    /// config. Takes no state locks other than `recent_projects` + `config`;
    /// callers must NOT hold `project` (the save paths drop it first).
    fn note_recent_project(&self, path: &Path) {
        if let Ok(mut recent) = self.recent_projects.lock() {
            recent.retain(|p| p != path);
            recent.insert(0, path.to_path_buf());
            if let Ok(mut config) = self.config.lock() {
                recent.truncate(config.general.recent_projects_max);
                config.general.recent_projects.clone_from(&recent);
                if let Err(e) = config.save() {
                    tracing::warn!(
                        error = %e,
                        purpose = "persist recent projects list",
                        "Failed to save config with recent projects"
                    );
                }
            }
        }
    }

    /// Drop the open project's resources.
    ///
    /// Every lock here is RECOVERED from poisoning rather than skipped. A poisoned
    /// mutex means some earlier call panicked while holding it; the guarded values
    /// are `Option<Project>` / `Option<Database>` / the undo stack, and setting
    /// them to `None`/empty is precisely the recovery - there is no half-written
    /// state to protect. Skipping the drop, by contrast, is never safe: a caller
    /// that renames a new file over the project (a cache replace, a delete) relies
    /// on the live SQLite handle and its 256 MB mmap being gone, and a skipped drop
    /// is the exact SIGBUS / `MoveFileEx`-denied hazard that close exists to prevent.
    pub(super) fn close_project(&self) -> CommandResult {
        tracing::debug!("close_project: acquiring project lock");
        let mut proj = self.project.lock().unwrap_or_else(|e| e.into_inner());
        self.close_open_project_locked(&mut proj)
    }

    /// [`close_project`](Self::close_project)'s teardown, with the `project` guard
    /// supplied by the caller so that a caller which must first DECIDE whether to
    /// close can decide and close under ONE acquisition.
    ///
    /// `delete_project` is that caller: it closes only when the `.stalx` it is
    /// about to hand to the OS delete is the file backing the open project, and
    /// doing the check through `open_project_path` (which releases the lock) and
    /// only then calling `close_project` (which re-acquires it) is a TOCTOU - a
    /// load that finished installing a DIFFERENT project in that gap had ITS
    /// database handle and undo stack torn down while the delete went on to remove
    /// the original file.
    ///
    /// Holding `project` across the `database` and `undo_stack` acquisitions below
    /// is the ordering the rest of the state layer already uses - `save_project`
    /// holds its `project` guard while it takes both - and no path acquires either
    /// of those BEFORE `project`, so it cannot deadlock. Calling
    /// [`close_project`](Self::close_project) with the guard held, by contrast,
    /// would self-deadlock on its own first acquisition.
    ///
    /// The caller owns the poison recovery for the `project` lock (both of this
    /// function's callers use `PoisonError::into_inner`, for the reason spelled out
    /// on `close_project`); the locks taken here recover it themselves.
    pub(super) fn close_open_project_locked(&self, project: &mut Option<Project>) -> CommandResult {
        tracing::debug!("close_project: dropping project");
        *project = None;
        self.record_disk_modified_at(None);
        // A session boundary: the caller holds the `project` guard (it passed it
        // in), which is the bump rule (`speleodb_session`). Covers close, delete
        // and the project switch, which all route through here.
        self.bump_speleodb_session();
        // An add's pending ignores (#674) die with the project they belong to.
        self.clear_pending_ignores();
        self.clear_disconnected_edits();
        // So does the record of renamed shot ids: it describes this project only.
        self.load_renamed_shots
            .store(false, std::sync::atomic::Ordering::Relaxed);
        // [#473] The discarded-history banner describes the OPEN project; with none
        // open there is nothing for it to describe. Cleared here as well as on every
        // load commit, so closing a project takes its banner with it rather than
        // leaving it up over the welcome screen.
        self.set_history_discarded(false);
        tracing::debug!("close_project: project dropped");

        tracing::debug!("close_project: acquiring database lock");
        {
            let mut db = self
                .database
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            tracing::debug!("close_project: dropping database");
            *db = None;
            tracing::debug!("close_project: database dropped");
        }

        tracing::debug!("close_project: acquiring undo_stack lock");
        {
            let mut undo_stack = self.undo_stack.lock().unwrap_or_else(|e| e.into_inner());
            tracing::debug!("close_project: clearing undo stack");
            undo_stack.clear();
            // [#303] Back onto the configured entry window: the next project to open is
            // local until a link says otherwise.
            undo_stack.use_count_limit();
            tracing::debug!("close_project: undo stack cleared");
        }

        // Clear display settings cache
        self.clear_display_settings_cache();
        self.invalidate_adjusted_cache();
        // [Track B] (#191) Nothing is open: back to unmanaged (see
        // `speleodb_edit_gate`); the closed session's claim stays a pointer only.
        self.speleodb_set_open_gate(None);

        tracing::info!(purpose = "release project resources", "Project closed");
        tracing::debug!("close_project: returning success");
        CommandResult::success()
    }

    /// The path of the `.stalx` currently open, when one is open and it has been
    /// saved somewhere (a never-saved project has no `file_path`).
    ///
    /// Recovers a poisoned lock rather than reporting "nothing open": every caller
    /// uses this to decide whether the live handle / live link belongs to a file it
    /// is about to touch, and answering "no" on a poisoned mutex is the unsafe
    /// direction in both.
    pub(super) fn open_project_path(&self) -> Option<PathBuf> {
        let guard = self.project.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().and_then(|p| p.file_path.clone())
    }
}

/// What a save carries from the open project's file into the new one, beside the
/// survey itself.
struct CarriedRows<'a> {
    display_settings: &'a std::collections::HashMap<String, String>,
    resolved_warnings: &'a [crate::persistence::ResolvedWarning],
    /// `None` for a local project, and for a detached copy of a linked one.
    speleo_link: Option<&'a crate::models::SpeleoLink>,
    /// Which revision the copy was unwound to.
    speleo_undo_chain: Option<&'a str>,
    /// How far the undo history was inherited from loaded revisions.
    speleo_undo_watermark: Option<&'a str>,
    /// Whether to write the undo and redo stacks.
    history: bool,
}

/// Why a staging file could not be built.
enum StagingError {
    /// The save cannot go on; `what` opens the message it fails with.
    Fatal {
        what: &'static str,
        error: anyhow::Error,
    },
    /// The undo history, or (`markers`) the rows that say which of it was
    /// inherited, could not be written. The survey can be saved without them.
    History { markers: bool, error: anyhow::Error },
}

impl StagingError {
    fn into_parts(self) -> (&'static str, anyhow::Error) {
        match self {
            Self::Fatal { what, error } => (what, error),
            Self::History { error, .. } => ("Failed to finalize undo history", error),
        }
    }
}

/// The way out of a refusal to replace the project's own file.
const SAVE_AS_REMEDY: &str = " Use Save As to save this project as a new file.";

/// Refuse a save that would drop something the project's file holds. `reason`
/// completes "Can't save <file>: ".
fn would_lose_data(save_path: &Path, reason: &str, remedy: &str) -> CommandResult {
    tracing::error!(
        path = ?save_path,
        reason,
        purpose = "never replace a file with one that holds less",
        "Refused to save"
    );
    let file = crate::persistence::display_file_name(save_path);
    CommandResult::failure(format!(
        "{}: Can't save \"{file}\": {reason}. Nothing was written.{remedy}",
        crate::core::loading::SAVE_WOULD_LOSE_DATA_CODE,
    ))
}

/// How many unknown tables a refusal names, and how much of each name. They are
/// the file's own text.
const NAMED_UNKNOWN_TABLES: usize = 3;
const UNKNOWN_TABLE_NAME_CHARS: usize = 40;

fn unknown_table_names(tables: &[String]) -> String {
    let mut names: Vec<String> = tables
        .iter()
        .take(NAMED_UNKNOWN_TABLES)
        .map(|name| crate::core::command::sanitize_display_text(name, UNKNOWN_TABLE_NAME_CHARS))
        .collect();
    if tables.len() > NAMED_UNKNOWN_TABLES {
        names.push(format!("{} more", tables.len() - NAMED_UNKNOWN_TABLES));
    }
    names.join(", ")
}

fn describe_unknown_tables(tables: &[String]) -> String {
    format!(
        "it holds data this version of Stalagmight does not know ({}), which saving would delete",
        unknown_table_names(tables)
    )
}

/// Whether two paths denote the same file on disk.
///
/// Canonicalization resolves `.`/`..`, symlinks, and (on Windows) case/short-name
/// differences, so two spellings of the open project's path still compare equal.
/// When either side cannot be canonicalized - most commonly because `dest` does
/// not exist yet (a first pull into an empty cache) - it cannot be the file a live
/// connection is holding unless it is LITERALLY the same path, so fall back to a
/// plain comparison instead of guessing.
///
/// Shared with `speleodb_local_state`, where the same question ("is the open
/// project THIS file?") decides whether the live in-memory link may vouch for a
/// copy that could not be read.
pub(super) fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// No connection may still be open on the destination. A journal belongs
/// to the outgoing file, even though SQLite locates it solely by name.
pub(super) fn install_save(
    staged: tempfile::TempPath,
    dest: &Path,
    new_only: bool,
) -> anyhow::Result<Option<std::fs::Metadata>> {
    #[cfg(unix)]
    if !is_cache_slot(dest) {
        Database::apply_save_permissions(&staged, dest)?;
    }
    let installed = if new_only {
        // Even an orphaned journal could be replayed into the new file.
        for suffix in ["-wal", "-journal", "-shm"] {
            let path = super::speleodb_sidecars::sidecar_path(dest, suffix);
            match path.symlink_metadata() {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
                Ok(_) => anyhow::bail!("the destination already has SQLite sidecars"),
            }
        }
        #[cfg(test)]
        before_replace::run(dest);
        Some(Database::install_new_file(staged, dest)?)
    } else {
        let sidecars = super::speleodb_sidecars::SetAsideSidecars::take(dest)?;
        if let Err(error) = staged.persist(dest) {
            sidecars.restore();
            return Err(error.error.into());
        }
        sidecars.discard();
        None
    };
    super::speleodb_cache_install::sync_cache_directory(dest);
    Database::sweep_stale_staging(dest);
    Ok(installed)
}

fn overwrite_failure(path: &Path, error: &anyhow::Error) -> CommandResult {
    if error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied)
    {
        return save_failure("Failed to access save destination", path, error);
    }
    let remedy = if error.is::<LinkRefreshed>() {
        ""
    } else {
        SAVE_AS_REMEDY
    };
    would_lose_data(path, &error.to_string(), remedy)
}

fn unreadable_project(error: anyhow::Error) -> anyhow::Error {
    let reason = format!("the project's file could not be opened again to keep its ignored warnings and SpeleoDB link ({})",
        crate::core::loading::clamp_quoted_error(&format!("{error:#}")));
    error.context(reason)
}

pub(super) fn unreadable_link(error: anyhow::Error) -> String {
    format!(
        "whether its file is linked to SpeleoDB could not be read ({})",
        crate::core::loading::clamp_quoted_error(&error.to_string())
    )
}

fn read_unknown_tables(db: &Database) -> Result<Vec<String>, String> {
    db.unknown_tables().map_err(|error| {
        format!(
            "the list of tables in the file could not be read ({})",
            crate::core::loading::clamp_quoted_error(&error.to_string())
        )
    })
}

/// Run the check on the live connection if it owns this inode. Only a
/// missing file is safe to recreate without verifying its identity.
pub(super) fn probe_own_file(
    project: &Project,
    path: &Path,
    live: Option<&mut Database>,
    verify: impl FnOnce(&Database) -> anyhow::Result<()>,
) -> anyhow::Result<bool> {
    match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(unreadable_project(e.into())),
        Ok(meta) if !meta.is_file() => {
            anyhow::bail!("the destination is not a regular file")
        }
        Ok(_) => {}
    }
    let probe;
    let db = match live {
        Some(db) if db.is_open_file(path)? => {
            db.check_live_for_save().map_err(unreadable_project)?;
            db
        }
        _ => {
            probe = Database::open_for_save_check(path).map_err(unreadable_project)?;
            &probe
        }
    };
    if db.load_project_created_at().map_err(unreadable_project)? != project.created_at {
        anyhow::bail!("a different project is stored there now");
    }
    verify(db)?;
    Ok(true)
}

fn verify_overwrite(
    project: &Project,
    path: &Path,
    deferred: bool,
    live: Option<&mut Database>,
    verify: impl FnOnce(&Database) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    // The Android file picker reserves a new document with an empty file.
    if deferred
        && path
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() == 0)
    {
        return Ok(());
    }
    probe_own_file(project, path, live, |db| {
        let unknown = read_unknown_tables(db).map_err(anyhow::Error::msg)?;
        anyhow::ensure!(unknown.is_empty(), "{}", describe_unknown_tables(&unknown));
        verify(db)
    })?;
    Ok(())
}

/// A rescue copy cannot be placed in a managed slot, even when the source
/// link that would normally identify the slot is unreadable.
fn is_cache_slot(path: &Path) -> bool {
    use super::speleodb_local_state::{cache_root, CACHE_STALX};
    let Some(root) = cache_root() else {
        return false;
    };
    let in_cache = |candidate: &Path| {
        candidate
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(CACHE_STALX))
            && candidate
                .parent()
                .and_then(Path::parent)
                .is_some_and(|dir| same_file(dir, &root))
    };
    // The slot file may not exist yet, even if a directory symlink leads to it.
    in_cache(path)
        || path
            .canonicalize()
            .is_ok_and(|resolved| in_cache(&resolved))
        || path
            .parent()
            .zip(path.file_name())
            .is_some_and(|(dir, name)| {
                dir.canonicalize()
                    .is_ok_and(|parent| in_cache(&parent.join(name)))
            })
}

#[derive(Debug)]
struct LinkRefreshed;

impl std::fmt::Display for LinkRefreshed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the SpeleoDB link changed while saving. Try saving again")
    }
}

impl std::error::Error for LinkRefreshed {}

fn verify_modification_time(
    db: &Database,
    disk_modified_at: Option<chrono::DateTime<chrono::Utc>>,
) -> anyhow::Result<()> {
    if let Some(stamp) = disk_modified_at {
        anyhow::ensure!(
            db.load_project_modified_at().map_err(unreadable_project)? == stamp,
            "another save changed the project on disk since it was opened"
        );
    }
    Ok(())
}

fn verify_ignored_warnings(
    db: &Database,
    warnings: &[crate::persistence::ResolvedWarning],
    fallback: chrono::DateTime<chrono::Utc>,
) -> anyhow::Result<()> {
    let current = db
        .load_resolved_warnings_for_save(fallback)
        .map_err(unreadable_project)?;
    anyhow::ensure!(
        current == warnings,
        "the ignored warnings changed while saving. Try saving again"
    );
    Ok(())
}

fn verify_before_replace(
    db: &Database,
    warnings: &[crate::persistence::ResolvedWarning],
    link: Option<&crate::models::SpeleoLink>,
    fallback: chrono::DateTime<chrono::Utc>,
    disk_modified_at: Option<chrono::DateTime<chrono::Utc>>,
) -> anyhow::Result<()> {
    verify_modification_time(db, disk_modified_at)?;
    verify_ignored_warnings(db, warnings, fallback)?;
    let current = db.load_speleo_link().map_err(unreadable_project)?;
    if current.as_ref() != link {
        if current.as_ref().zip(link).is_some_and(|(new, old)| {
            new.endpoint == old.endpoint
                && new.project_id == old.project_id
                && new.base_commit_sha == old.base_commit_sha
        }) {
            return Err(LinkRefreshed.into());
        }
        anyhow::bail!("the SpeleoDB link changed while saving");
    }
    Ok(())
}

fn install_publish(
    staged: tempfile::TempPath,
    dest: &Path,
    link: &crate::models::SpeleoLink,
) -> anyhow::Result<Database> {
    let installed = install_save(staged, dest, true)?;
    let db = match reopen_saved_file(dest, Database::open_existing) {
        Ok(db) => db,
        Err(error) => {
            // Leave a competing file alone. Only our own unchanged install
            // can be removed to free the new slot for another attempt.
            if installed.is_some_and(|original| {
                dest.symlink_metadata()
                    .is_ok_and(|current| same_install(&original, &current))
            }) {
                std::fs::remove_file(dest)?;
                super::speleodb_cache_install::sync_cache_directory(dest);
            }
            return Err(error.context("could not reopen the published cache"));
        }
    };
    anyhow::ensure!(
        db.load_speleo_link()?.as_ref() == Some(link),
        "the published cache link changed"
    );
    Ok(db)
}

fn same_install(installed: &std::fs::Metadata, current: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if installed.dev() != current.dev() || installed.ino() != current.ino() {
            return false;
        }
    }
    #[cfg(not(unix))]
    if installed.created().ok() != current.created().ok() {
        return false;
    }
    current.is_file()
        && installed.len() == current.len()
        && installed
            .modified()
            .is_ok_and(|time| current.modified().ok() == Some(time))
}

fn reopen_saved_file(
    path: &Path,
    open: fn(&Path) -> anyhow::Result<Database>,
) -> anyhow::Result<Database> {
    #[cfg(test)]
    if FAIL_NEXT_REOPEN.take() {
        anyhow::bail!("injected reopen failure");
    }
    open(path)
}

#[cfg(test)]
thread_local! {
    pub(super) static FAIL_NEXT_REOPEN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(super) mod before_replace {
    use std::{cell::Cell, path::Path};
    type Hook = Box<dyn FnOnce(&Path)>;
    thread_local! {
        static NEXT: Cell<Option<Hook>> = const { Cell::new(None) };
    }
    pub(in crate::core::state) fn run(path: &Path) {
        if let Some(change) = NEXT.take() {
            change(path);
        }
    }
    pub(in crate::core::state) fn inject(change: fn(&Path)) {
        inject_once(change);
    }
    pub(in crate::core::state) fn inject_once(change: impl FnOnce(&Path) + 'static) {
        NEXT.set(Some(Box::new(change)));
    }
}
