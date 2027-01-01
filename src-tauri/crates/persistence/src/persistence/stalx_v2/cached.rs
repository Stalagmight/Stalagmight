//! Pre-indexed slices of a canonical `.stalx` version 2 file for zero-copy
//! local rewrites (`rewrite_local`, display toggles, SpeleoDB state updates)
//! and project renames without re-validating UTF-8, re-tokenizing JSON, or
//! copying the survey body in memory.

use std::borrow::Cow;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;

use serde_json::value::RawValue;

use crate::models::survey::Project;

use super::atomic::{write_atomic_slices, Fingerprint, Guard, WriteError};
use super::digest::{hash_member_slices, NOT_SURVEY};
use super::encode::{
    check_file_size, check_history_count, check_rewrite_counts, checked_requires, fit_newest,
    fit_undo_with_ignores, history_for, write_body_tail, write_history, write_local,
    write_speleodb, Display, EncodeReport, EncodedLayout, PushFitBounds,
};
use super::error::{DecodeError, EncodeError};
use super::local::{body_members, complete_v2, replace_keys, top_members, write_part, END};
use super::scan::Member;
use super::summary::SUMMARY_KEYS;
use super::types::{DecodeOptions, Extras, Mode, PushOptions};
use super::write::{string, Output};
use super::{KNOWN_FEATURES, PREFIX, VERSION};

/// Drop threshold above which detaching a discarded `history` section compacts
/// surviving slices into a fresh `Arc<Vec<u8>>` so the old history buffer is freed.
const DETACH_HISTORY_THRESHOLD: usize = 64 * 1024;

/// A shared byte slice backed by an immutable `Arc<Vec<u8>>`.
#[derive(Debug, Clone)]
struct SliceRef {
    backing: Arc<Vec<u8>>,
    range: Range<usize>,
}

impl SliceRef {
    fn new(backing: Arc<Vec<u8>>, range: Range<usize>) -> Self {
        Self { backing, range }
    }

    fn from_vec(bytes: Vec<u8>) -> Self {
        let len = bytes.len();
        Self {
            backing: Arc::new(bytes),
            range: 0..len,
        }
    }

    fn as_slice(&self) -> &[u8] {
        &self.backing[self.range.clone()]
    }

    fn is_empty(&self) -> bool {
        self.range.is_empty()
    }
}

/// Outcome of checking a file's `requires` member (for [`CachedV2::rename_atomic`]).
#[derive(Debug, Clone)]
enum RequiresStatus {
    Known,
    UnknownFeature(String),
    Malformed(String),
}

/// Failure from a cached local rewrite or rename write.
#[derive(Debug)]
pub enum CachedWriteError {
    Encode(EncodeError),
    Write(WriteError),
}

/// Canonical body slice before `ignored_warnings`, `imports`, and `top_body`.
#[derive(Debug, Clone)]
struct BodyPrefix {
    slice: SliceRef,
    records_offset: usize,
}

/// Pre-indexed view of a version 2 file on disk.
///
/// Cloning is O(1) (shared `Arc<Vec<u8>>` slices). Rewriting `local`, `speleodb`,
/// `history`, or renaming `project.name` touches only the small header/metadata
/// slices and streams the immutable survey body directly to the temp file.
#[derive(Debug, Clone)]
pub struct CachedV2 {
    header: SliceRef,
    summary_value: Option<Range<usize>>,
    project_value: Option<Range<usize>>,
    requires: RequiresStatus,
    speleodb_local: SliceRef,
    legacy_display: Option<SliceRef>,
    body: Vec<SliceRef>,
    body_prefix: Option<BodyPrefix>,
    has_ignores: bool,
    history: Option<SliceRef>,
    digest_members: Vec<(Cow<'static, str>, SliceRef)>,
}

impl CachedV2 {
    /// Construct directly from bytes just emitted by [`super::encode_validated_with_layout`]
    /// in O(1), with zero JSON scanning and zero copies.
    pub fn from_encoded(bytes: Arc<Vec<u8>>, layout: EncodedLayout) -> Self {
        let len = bytes.len();
        assert!(
            layout.header_end <= len
                && layout.summary_value.start <= layout.summary_value.end
                && layout.summary_value.end <= layout.header_end
                && layout.project_value.start <= layout.project_value.end
                && layout.project_value.end <= layout.header_end
                && layout.speleodb_local.start <= layout.speleodb_local.end
                && layout.speleodb_local.end <= len
                && layout.body.start <= layout.body_records_start
                && layout.body_records_start <= layout.body_tail_start
                && layout.body_tail_start <= layout.body.end
                && layout.body.end <= len
                && layout
                    .history
                    .as_ref()
                    .is_none_or(|r| r.start <= r.end && r.end <= len)
                && layout
                    .digest_members
                    .iter()
                    .all(|(_, r)| r.start <= r.end && r.end <= len),
            "EncodedLayout span exceeds encoded byte buffer length ({len})"
        );
        let header = SliceRef::new(Arc::clone(&bytes), 0..layout.header_end);
        let speleodb_local = SliceRef::new(Arc::clone(&bytes), layout.speleodb_local);
        let body = if layout.body.is_empty() {
            Vec::new()
        } else {
            vec![SliceRef::new(Arc::clone(&bytes), layout.body.clone())]
        };
        let body_prefix = Some(BodyPrefix {
            slice: SliceRef::new(
                Arc::clone(&bytes),
                layout.body.start..layout.body_tail_start,
            ),
            records_offset: layout.body_records_start - layout.body.start,
        });
        let legacy_display = layout
            .legacy_display
            .map(|r| SliceRef::new(Arc::clone(&bytes), r));
        let digest_members = layout
            .digest_members
            .into_iter()
            .map(|(k, r)| (k, SliceRef::new(Arc::clone(&bytes), r)))
            .collect();
        let history = layout.history.map(|r| SliceRef::new(bytes, r));
        Self {
            header,
            summary_value: Some(layout.summary_value),
            project_value: Some(layout.project_value),
            requires: RequiresStatus::Known,
            legacy_display,
            speleodb_local,
            body,
            body_prefix,
            has_ignores: layout.has_ignores,
            history,
            digest_members,
        }
    }

    /// Parse a version 2 file once into reusable canonical slices. For a
    /// canonical file, the entire survey body is referenced in place (zero
    /// body bytes copied).
    pub fn parse(bytes: Arc<Vec<u8>>) -> Result<Self, EncodeError> {
        let text = complete_v2(&bytes)?;
        let top = top_members(text)?;

        let requires = check_requires(&top);
        let (header_bytes, summary_value, project_value) = build_canonical_header(&top)?;

        let sl_cap: usize = ["speleodb", "local"]
            .into_iter()
            .filter_map(|k| find(&top, k).map(|r| k.len() + r.get().len() + 5))
            .sum();
        let mut sl_buf = Vec::with_capacity(sl_cap);
        for key in ["speleodb", "local"] {
            if let Some(raw) = find(&top, key) {
                string(&mut sl_buf, key);
                sl_buf.push(b':');
                sl_buf.extend_from_slice(raw.get().as_bytes());
                sl_buf.extend_from_slice(b",\n");
            }
        }
        let speleodb_local = SliceRef::from_vec(sl_buf);

        let legacy_display = super::local::legacy_display(&top).map(|raw| {
            let start = raw.as_ptr() as usize - text.as_ptr() as usize;
            SliceRef::new(Arc::clone(&bytes), start..start + raw.len())
        });
        let mut body = Vec::new();
        let mut inserted_empty_stations = false;
        for member in body_members(&top) {
            if let Some((key, raw)) = member {
                push_member_slice(&mut body, &bytes, text, key, raw);
            } else {
                body.push(SliceRef::from_vec(super::local::EMPTY_STATIONS.to_vec()));
                inserted_empty_stations = true;
            }
        }

        let mut digest_members =
            Vec::with_capacity(top.len() + usize::from(inserted_empty_stations));
        for (key, raw) in &top {
            let k = key.as_ref();
            if NOT_SURVEY.contains(&k) {
                continue;
            }
            let raw_bytes = raw.get().as_bytes();
            let start = raw_bytes.as_ptr() as usize - text.as_ptr() as usize;
            digest_members.push((
                Cow::Owned(k.to_owned()),
                SliceRef::new(Arc::clone(&bytes), start..start + raw_bytes.len()),
            ));
        }
        if inserted_empty_stations {
            digest_members.push((
                Cow::Borrowed("stations"),
                SliceRef::from_vec(b"[\n]".to_vec()),
            ));
        }

        let history = find(&top, "history").map(|raw| {
            let mut one = Vec::with_capacity(1);
            push_member_slice(&mut one, &bytes, text, "history", raw);
            one.pop().unwrap_or_else(|| SliceRef::from_vec(Vec::new()))
        });

        Ok(Self {
            header: SliceRef::from_vec(header_bytes),
            summary_value,
            project_value,
            requires,
            legacy_display,
            speleodb_local,
            body,
            body_prefix: None,
            has_ignores: find(&top, "ignored_warnings").is_some(),
            history,
            digest_members,
        })
    }

    /// Compute [`super::survey_digest`] directly from pre-indexed member slices
    /// without re-validating UTF-8 or re-lexing the file.
    pub fn survey_digest(&self, base: &str) -> Result<String, EncodeError> {
        hash_member_slices(
            self.digest_members
                .iter()
                .map(|(k, s)| (k.as_ref(), s.as_slice())),
            base,
        )
    }

    /// Total byte length of this cached file.
    pub fn byte_len(&self) -> usize {
        self.header.range.len()
            + self.speleodb_local.range.len()
            + self.body.iter().map(|s| s.range.len()).sum::<usize>()
            + self.history.as_ref().map_or(0, |h| h.range.len())
            + END.len()
    }

    /// Materialize the full file bytes (for tests and inspection).
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.byte_len());
        out.extend_from_slice(self.header.as_slice());
        out.extend_from_slice(self.speleodb_local.as_slice());
        for slice in &self.body {
            out.extend_from_slice(slice.as_slice());
        }
        if let Some(history) = &self.history {
            out.extend_from_slice(history.as_slice());
        }
        out.extend_from_slice(END);
        out
    }

    /// Prepare the updated [`CachedV2`] for a local-only rewrite without
    /// copying the body unless a history change could make ignores unreachable.
    pub fn with_local(&self, extras: &Extras, keep_history: bool) -> Result<Self, EncodeError> {
        self.local_with_cap(
            extras,
            keep_history,
            true,
            super::MAX_V2_FILE_BYTES as usize,
        )
    }

    /// Prepare the updated [`CachedV2`] for a downloaded copy without
    /// inheriting the uploader's `local.display` preferences.
    pub fn with_download(&self, extras: &Extras, keep_history: bool) -> Result<Self, EncodeError> {
        self.local_with_cap(
            extras,
            keep_history,
            false,
            super::MAX_V2_FILE_BYTES as usize,
        )
    }

    pub(super) fn local_with_cap(
        &self,
        extras: &Extras,
        keep_history: bool,
        keep_display: bool,
        byte_cap: usize,
    ) -> Result<Self, EncodeError> {
        check_rewrite_counts(extras, keep_history)?;
        let (header, summary_value, project_value) =
            self.header_with_speleodb(extras.speleodb.as_ref().map(|l| l.project_id.as_str()))?;

        let kept = self.history.as_ref().filter(|_| keep_history);
        let may_prune = self.has_ignores
            && !keep_history
            && extras.read_only.is_none()
            && self.history.is_some();
        // When pruning is possible the body can shrink. Charge its final
        // length once we know which history entries survive.
        let body_len = if may_prune {
            0
        } else {
            self.body.iter().map(|s| s.range.len()).sum::<usize>()
        };
        let fixed_len =
            header.range.len() + body_len + kept.map_or(0, |h| h.range.len()) + END.len();
        let sl_cap = self
            .speleodb_local
            .range
            .len()
            .saturating_add(128)
            .min(byte_cap.saturating_sub(fixed_len));
        let mut sl = Vec::with_capacity(sl_cap);
        let kept_raw_display = if keep_display {
            self.legacy_display
                .as_ref()
                .filter(|_| extras.read_only.is_some() || extras.local.keep_legacy_display)
        } else {
            None
        };
        let display_arg = if keep_display {
            kept_raw_display.map(|s| Display::Raw(s.as_slice()))
        } else {
            extras
                .local
                .keep_legacy_display
                .then_some(Display::Settings)
        };
        let mut speleodb_span = None;
        let mut written_display_span = None;
        write_part(&mut sl, fixed_len, byte_cap, |writer| {
            if let Some(link) = &extras.speleodb {
                speleodb_span = Some(write_speleodb(writer, link, &extras.preserved.speleodb)?);
            }
            written_display_span = write_local(writer, &extras.local, display_arg)?;
            Ok(())
        })?;
        let sl_unchanged = sl.as_slice() == self.speleodb_local.as_slice();
        let speleodb_local = if sl_unchanged {
            self.speleodb_local.clone()
        } else {
            SliceRef::from_vec(sl)
        };
        let legacy_display = if keep_display {
            kept_raw_display.cloned()
        } else {
            written_display_span.map(|r| {
                let base = if sl_unchanged {
                    self.speleodb_local.range.start
                } else {
                    0
                };
                SliceRef::new(
                    Arc::clone(&speleodb_local.backing),
                    (base + r.start)..(base + r.end),
                )
            })
        };

        let history = if keep_history {
            self.history.clone()
        } else {
            let hist_est: usize = extras
                .history
                .undo
                .iter()
                .chain(&extras.history.redo)
                .fold(0usize, |acc, e| acc.saturating_add(e.as_str().len() + 2));
            let hist_cap = if hist_est == 0 {
                0
            } else {
                hist_est
                    .saturating_add(64)
                    .min(byte_cap.saturating_sub(fixed_len + speleodb_local.range.len()))
            };
            let mut h = Vec::with_capacity(hist_cap);
            write_part(
                &mut h,
                fixed_len + speleodb_local.range.len(),
                byte_cap,
                |writer| write_history(writer, &extras.history.undo, &extras.history.redo),
            )?;
            if h.is_empty() {
                None
            } else {
                Some(SliceRef::from_vec(h))
            }
        };

        if may_prune
            && self.history.as_ref().map(SliceRef::as_slice)
                != history.as_ref().map(SliceRef::as_slice)
        {
            // Dropping history can also remove warnings from the survey body.
            let bytes = super::local::rewrite_local_with_cap(
                &self.to_bytes(),
                extras,
                false,
                keep_display && extras.local.keep_legacy_display,
                byte_cap,
            )?;
            return Self::parse(Arc::new(bytes));
        }

        let mut digest_members = self.digest_members.clone();
        let new_speleodb_slice = speleodb_span.map(|r| {
            let base = if sl_unchanged {
                self.speleodb_local.range.start
            } else {
                0
            };
            SliceRef::new(
                Arc::clone(&speleodb_local.backing),
                (base + r.start)..(base + r.end),
            )
        });
        update_digest_member(&mut digest_members, "speleodb", new_speleodb_slice);

        let mut next = Self {
            header,
            summary_value,
            project_value,
            requires: self.requires.clone(),
            legacy_display,
            speleodb_local,
            body: self.body.clone(),
            body_prefix: self.body_prefix.clone(),
            has_ignores: self.has_ignores,
            history,
            digest_members,
        };
        if !keep_history {
            if let Some(old_hist) = &self.history {
                if old_hist.range.len() > DETACH_HISTORY_THRESHOLD {
                    next.detach_backing(&old_hist.backing);
                }
            }
        }
        check_file_size(next.byte_len(), byte_cap)?;
        Ok(next)
    }

    /// Compact any surviving slices that still reference `dead_backing` into a
    /// fresh `Arc<Vec<u8>>` so the old oversized buffer (e.g. dropped history)
    /// can be freed immediately.
    fn detach_backing(&mut self, dead_backing: &Arc<Vec<u8>>) {
        let shares = |s: &SliceRef| Arc::ptr_eq(&s.backing, dead_backing);
        let pinned = shares(&self.header)
            || shares(&self.speleodb_local)
            || self.legacy_display.as_ref().is_some_and(shares)
            || self.body.iter().any(shares)
            || self
                .body_prefix
                .as_ref()
                .is_some_and(|bp| shares(&bp.slice))
            || self.history.as_ref().is_some_and(shares)
            || self.digest_members.iter().any(|(_, s)| shares(s));
        if !pinned {
            return;
        }
        let approx = usize::from(shares(&self.header)) * self.header.range.len()
            + usize::from(shares(&self.speleodb_local)) * self.speleodb_local.range.len()
            + self
                .body
                .iter()
                .filter(|s| shares(s))
                .map(|s| s.range.len())
                .sum::<usize>()
            + self
                .history
                .as_ref()
                .filter(|s| shares(s))
                .map_or(0, |s| s.range.len());
        let mut compact = Vec::with_capacity(approx);
        let mut remaps: Vec<(Range<usize>, usize)> = Vec::new();
        let copy_or_remap = |slice: &SliceRef,
                             compact: &mut Vec<u8>,
                             remaps: &mut Vec<(Range<usize>, usize)>|
         -> Range<usize> {
            for (old_r, new_base) in remaps.iter() {
                if slice.range.start >= old_r.start && slice.range.end <= old_r.end {
                    let s = new_base + (slice.range.start - old_r.start);
                    return s..(s + slice.range.len());
                }
            }
            let new_start = compact.len();
            compact.extend_from_slice(slice.as_slice());
            remaps.push((slice.range.clone(), new_start));
            new_start..compact.len()
        };

        let new_header =
            shares(&self.header).then(|| copy_or_remap(&self.header, &mut compact, &mut remaps));
        let new_sl = shares(&self.speleodb_local)
            .then(|| copy_or_remap(&self.speleodb_local, &mut compact, &mut remaps));
        let new_body: Vec<Option<Range<usize>>> = self
            .body
            .iter()
            .map(|s| shares(s).then(|| copy_or_remap(s, &mut compact, &mut remaps)))
            .collect();
        let new_body_prefix = self
            .body_prefix
            .as_ref()
            .filter(|bp| shares(&bp.slice))
            .map(|bp| copy_or_remap(&bp.slice, &mut compact, &mut remaps));
        let new_display = self
            .legacy_display
            .as_ref()
            .filter(|s| shares(s))
            .map(|s| copy_or_remap(s, &mut compact, &mut remaps));
        let new_history = self
            .history
            .as_ref()
            .filter(|s| shares(s))
            .map(|s| copy_or_remap(s, &mut compact, &mut remaps));
        let new_digest: Vec<Option<Range<usize>>> = self
            .digest_members
            .iter()
            .map(|(_, s)| shares(s).then(|| copy_or_remap(s, &mut compact, &mut remaps)))
            .collect();

        let compact = Arc::new(compact);
        if let Some(r) = new_header {
            self.header = SliceRef::new(Arc::clone(&compact), r);
        }
        if let Some(r) = new_sl {
            self.speleodb_local = SliceRef::new(Arc::clone(&compact), r);
        }
        for (slot, maybe_r) in self.body.iter_mut().zip(new_body) {
            if let Some(r) = maybe_r {
                *slot = SliceRef::new(Arc::clone(&compact), r);
            }
        }
        if let (Some(bp), Some(r)) = (self.body_prefix.as_mut(), new_body_prefix) {
            bp.slice = SliceRef::new(Arc::clone(&compact), r);
        }
        if let Some(r) = new_display {
            self.legacy_display = Some(SliceRef::new(Arc::clone(&compact), r));
        }
        if let Some(r) = new_history {
            self.history = Some(SliceRef::new(Arc::clone(&compact), r));
        }
        for ((_, slot), maybe_r) in self.digest_members.iter_mut().zip(new_digest) {
            if let Some(r) = maybe_r {
                *slot = SliceRef::new(Arc::clone(&compact), r);
            }
        }
    }

    /// Prepare the updated [`CachedV2`] for a project rename without touching
    /// or copying the survey body.
    pub fn with_renamed_project(&self, name: &str) -> Result<Self, EncodeError> {
        self.rename_with_cap(name, super::MAX_V2_FILE_BYTES as usize)
    }

    fn rename_with_cap(&self, name: &str, byte_cap: usize) -> Result<Self, EncodeError> {
        match &self.requires {
            RequiresStatus::Known => {}
            RequiresStatus::UnknownFeature(unknown) => {
                return Err(EncodeError::UnknownFeature {
                    name: unknown.clone(),
                });
            }
            RequiresStatus::Malformed(message) => {
                return Err(EncodeError::Original(DecodeError::BadValue {
                    at: "the requires member".to_string(),
                    message: message.clone(),
                }));
            }
        }
        if self.project_value.is_none() {
            return Err(EncodeError::Original(DecodeError::Missing {
                at: "the file".to_owned(),
                field: "project".to_owned(),
            }));
        }
        let (header, summary_value, project_value) = self.header_with_name(name)?;
        let mut digest_members = self.digest_members.clone();
        if let Some(ref proj_range) = project_value {
            update_digest_member(
                &mut digest_members,
                "project",
                Some(SliceRef::new(
                    Arc::clone(&header.backing),
                    proj_range.clone(),
                )),
            );
        }
        let next = Self {
            header,
            summary_value,
            project_value,
            requires: self.requires.clone(),
            speleodb_local: self.speleodb_local.clone(),
            legacy_display: self.legacy_display.clone(),
            body: self.body.clone(),
            body_prefix: self.body_prefix.clone(),
            has_ignores: self.has_ignores,
            history: self.history.clone(),
            digest_members,
        };
        check_file_size(next.byte_len(), byte_cap)?;
        Ok(next)
    }

    /// Encode a push snapshot reusing the validated canonical header and survey
    /// body slices, skipping a second validation and body serialization pass.
    ///
    /// Produces byte-identical output, reports, and size errors to
    /// `encode_with_report(project, extras, Mode::ForPush(options))` when
    /// `self` was produced from the same `project` and non-local metadata.
    pub fn encode_for_push(
        &self,
        project: &Project,
        extras: &Extras,
        options: PushOptions,
    ) -> Result<(Vec<u8>, EncodeReport), EncodeError> {
        if let Some(reason) = &extras.read_only {
            return Err(EncodeError::ReadOnly(reason.clone()));
        }
        if let Some(name) = extras
            .requires
            .iter()
            .find(|name| !KNOWN_FEATURES.contains(&name.as_str()))
        {
            return Err(EncodeError::UnknownFeature { name: name.clone() });
        }
        let Some(body_prefix) = &self.body_prefix else {
            return super::encode::encode_with_report(project, extras, Mode::ForPush(options));
        };
        let decode_opts = DecodeOptions::default();
        checked_requires(extras, extras.speleodb.as_ref(), &decode_opts)?;
        let cap = options.byte_cap.min(super::MAX_V2_FILE_BYTES as usize);
        let (header, _, _) =
            self.header_with_speleodb(extras.speleodb.as_ref().map(|l| l.project_id.as_str()))?;
        match encode_push_from_slices(
            header.as_slice(),
            body_prefix,
            project,
            extras,
            options,
            cap,
            &decode_opts,
        ) {
            Err(EncodeError::TooLarge { .. }) => {
                // Report the bare upload size without history, reusing the
                // cached header and survey records instead of re-encoding them.
                let mut out = Output::counting(usize::MAX);
                out.extend_from_slice(header.as_slice())?;
                if let Some(link) = &extras.speleodb {
                    write_speleodb(&mut out, link, &extras.preserved.speleodb)?;
                }
                let body_start = out.len();
                out.extend_from_slice(body_prefix.slice.as_slice())?;
                let records_start = body_start + body_prefix.records_offset;
                write_body_tail(
                    &mut out,
                    records_start,
                    project,
                    extras,
                    &decode_opts,
                    &[&[], &[]],
                    &mut Vec::new(),
                )?;
                out.extend_from_slice(END)?;
                Err(EncodeError::TooLarge {
                    size: out.len(),
                    cap,
                })
            }
            result => result,
        }
    }

    /// Write this cached file atomically via [`write_atomic_slices`] in a single
    /// streaming pass without concatenating the body in memory.
    pub fn write_atomic(&self, dest: &Path, guard: Guard<'_>) -> Result<Fingerprint, WriteError> {
        self.write_atomic_with_mode(dest, guard, false)
    }

    /// [`Self::write_atomic`] keeping the written file private (`0o600` on Unix).
    pub fn write_atomic_private(
        &self,
        dest: &Path,
        guard: Guard<'_>,
    ) -> Result<Fingerprint, WriteError> {
        self.write_atomic_with_mode(dest, guard, true)
    }

    fn write_atomic_with_mode(
        &self,
        dest: &Path,
        guard: Guard<'_>,
        private: bool,
    ) -> Result<Fingerprint, WriteError> {
        let mut parts: Vec<&[u8]> = Vec::with_capacity(self.body.len() + 4);
        if !self.header.is_empty() {
            parts.push(self.header.as_slice());
        }
        if !self.speleodb_local.is_empty() {
            parts.push(self.speleodb_local.as_slice());
        }
        for slice in &self.body {
            if !slice.is_empty() {
                parts.push(slice.as_slice());
            }
        }
        if let Some(history) = &self.history {
            if !history.is_empty() {
                parts.push(history.as_slice());
            }
        }
        parts.push(END);
        if private {
            super::write_atomic_slices_private(dest, &parts, guard)
        } else {
            write_atomic_slices(dest, &parts, guard)
        }
    }

    /// Rewrite `speleodb`, `local`, and (optionally) `history` and write
    /// atomically to `dest`, returning the new [`Fingerprint`] and updated
    /// [`CachedV2`] with zero body bytes copied.
    pub fn write_local_atomic(
        &self,
        dest: &Path,
        extras: &Extras,
        keep_history: bool,
        guard: Guard<'_>,
    ) -> Result<(Fingerprint, Self), CachedWriteError> {
        Self::write_update(self.with_local(extras, keep_history), dest, guard, false)
    }

    /// [`Self::write_local_atomic`] keeping the written file private (`0o600` on Unix).
    pub fn write_local_atomic_private(
        &self,
        dest: &Path,
        extras: &Extras,
        keep_history: bool,
        guard: Guard<'_>,
    ) -> Result<(Fingerprint, Self), CachedWriteError> {
        Self::write_update(self.with_local(extras, keep_history), dest, guard, true)
    }

    /// Rename `project.name` and `summary.name` and write atomically to `dest`,
    /// returning the new [`Fingerprint`] and updated [`CachedV2`] with zero
    /// body bytes copied.
    pub fn rename_atomic(
        &self,
        dest: &Path,
        name: &str,
        guard: Guard<'_>,
    ) -> Result<(Fingerprint, Self), CachedWriteError> {
        Self::write_update(self.with_renamed_project(name), dest, guard, false)
    }

    /// [`Self::rename_atomic`] keeping the written file private (`0o600` on Unix).
    pub fn rename_atomic_private(
        &self,
        dest: &Path,
        name: &str,
        guard: Guard<'_>,
    ) -> Result<(Fingerprint, Self), CachedWriteError> {
        Self::write_update(self.with_renamed_project(name), dest, guard, true)
    }

    fn write_update(
        updated: Result<Self, EncodeError>,
        dest: &Path,
        guard: Guard<'_>,
        private: bool,
    ) -> Result<(Fingerprint, Self), CachedWriteError> {
        let next = updated.map_err(CachedWriteError::Encode)?;
        let fp = next
            .write_atomic_with_mode(dest, guard, private)
            .map_err(CachedWriteError::Write)?;
        Ok((fp, next))
    }

    fn header_with_speleodb(
        &self,
        speleodb_id: Option<&'_ str>,
    ) -> Result<(SliceRef, Option<Range<usize>>, Option<Range<usize>>), EncodeError> {
        let Some(range) = self.summary_value.clone() else {
            return Ok((self.header.clone(), None, self.project_value.clone()));
        };
        let header_bytes = self.header.as_slice();
        let raw_str = std::str::from_utf8(&header_bytes[range.clone()]).map_err(|_| {
            EncodeError::Original(DecodeError::BadValue {
                at: "the summary member".to_string(),
                message: "not UTF-8 text".to_string(),
            })
        })?;
        let raw = RawValue::from_string(raw_str.to_string()).map_err(|e| {
            EncodeError::Original(DecodeError::BadValue {
                at: "the summary member".to_string(),
                message: e.to_string(),
            })
        })?;
        let mut replaced = Vec::with_capacity(range.len() + 64);
        replace_keys(
            &mut replaced,
            raw.as_ref(),
            Some(&SUMMARY_KEYS),
            &[("speleodb", speleodb_id)],
        )?;
        if replaced.as_slice() == &header_bytes[range.clone()] {
            return Ok((self.header.clone(), Some(range), self.project_value.clone()));
        }
        let mut new_header = Vec::with_capacity(header_bytes.len() - range.len() + replaced.len());
        new_header.extend_from_slice(&header_bytes[..range.start]);
        let new_summary_start = new_header.len();
        new_header.extend_from_slice(&replaced);
        let new_summary_end = new_header.len();
        new_header.extend_from_slice(&header_bytes[range.end..]);
        let delta_isize = new_summary_end.cast_signed() - range.end.cast_signed();
        let new_project = self.project_value.clone().map(|p| {
            if p.start >= range.end {
                shift_range(p, delta_isize)
            } else {
                p
            }
        });
        Ok((
            SliceRef::from_vec(new_header),
            Some(new_summary_start..new_summary_end),
            new_project,
        ))
    }

    fn header_with_name(
        &self,
        name: &str,
    ) -> Result<(SliceRef, Option<Range<usize>>, Option<Range<usize>>), EncodeError> {
        let header_bytes = self.header.as_slice();
        // Replace summary (if present) and project (if present) in order.
        // In canonical header order, `summary` always precedes `project`.
        let mut out = Vec::with_capacity(header_bytes.len() + name.len() * 2 + 32);
        let mut cursor = 0usize;
        let mut new_summary = None;
        let mut new_project = None;

        if let Some(range) = self.summary_value.clone() {
            out.extend_from_slice(&header_bytes[cursor..range.start]);
            let start = out.len();
            replace_range_key(
                &mut out,
                &header_bytes[range.clone()],
                Some(&SUMMARY_KEYS),
                "name",
                Some(name),
            )?;
            new_summary = Some(start..out.len());
            cursor = range.end;
        }
        if let Some(range) = self.project_value.clone() {
            out.extend_from_slice(&header_bytes[cursor..range.start]);
            let start = out.len();
            replace_range_key(
                &mut out,
                &header_bytes[range.clone()],
                None,
                "name",
                Some(name),
            )?;
            new_project = Some(start..out.len());
            cursor = range.end;
        }
        out.extend_from_slice(&header_bytes[cursor..]);
        Ok((SliceRef::from_vec(out), new_summary, new_project))
    }
}

fn encode_push_from_slices(
    header: &[u8],
    body_prefix: &BodyPrefix,
    project: &Project,
    extras: &Extras,
    options: PushOptions,
    cap: usize,
    decode_opts: &DecodeOptions,
) -> Result<(Vec<u8>, EncodeReport), EncodeError> {
    let mut report = EncodeReport::default();
    let (undo, redo) = history_for(Mode::ForPush(options), extras, &mut report.history);
    let hist_est: usize = undo
        .iter()
        .fold(0usize, |acc, e| acc.saturating_add(e.as_str().len() + 2))
        .min(cap);
    let est = header
        .len()
        .saturating_add(256)
        .saturating_add(body_prefix.slice.range.len())
        .saturating_add(extras.ignored_warnings.len().saturating_mul(96))
        .saturating_add(hist_est)
        .saturating_add(END.len())
        .min(cap);
    let mut bytes = Vec::with_capacity(est);
    let mut out = Output::new(&mut bytes, cap);
    out.extend_from_slice(header)?;
    if let Some(link) = &extras.speleodb {
        write_speleodb(&mut out, link, &extras.preserved.speleodb)?;
    }
    let body_start = out.len();
    out.extend_from_slice(body_prefix.slice.as_slice())?;
    let records_start = body_start + body_prefix.records_offset;
    let tail_start = out.len();
    let mut spans = Vec::new();
    let kept = if !extras.ignored_warnings.is_empty() && !undo.is_empty() {
        let kept = fit_undo_with_ignores(
            project,
            extras,
            undo,
            PushFitBounds {
                records_start,
                tail_start,
                cap,
                end_len: END.len(),
            },
            decode_opts,
        )?;
        report.history.size_cut = undo.len() - kept.len();
        report.ignores_dropped = write_body_tail(
            &mut out,
            records_start,
            project,
            extras,
            decode_opts,
            &[kept, &[]],
            &mut spans,
        )?;
        out.check_additional(END.len())?;
        kept
    } else {
        report.ignores_dropped = write_body_tail(
            &mut out,
            records_start,
            project,
            extras,
            decode_opts,
            &[undo, redo],
            &mut spans,
        )?;
        out.check_additional(END.len())?;
        let base = out.len() + END.len();
        let kept = fit_newest(undo, cap - base);
        report.history.size_cut = undo.len() - kept.len();
        if report.history.size_cut > 0
            && (!project.imported_file_hashes.is_sorted()
                || !project.imported_line_hashes.is_sorted())
        {
            out.truncate(tail_start);
            spans.clear();
            report.ignores_dropped = write_body_tail(
                &mut out,
                records_start,
                project,
                extras,
                decode_opts,
                &[kept, &[]],
                &mut spans,
            )?;
        }
        kept
    };
    report.history.undo_kept = kept.len();
    check_history_count(kept, &[], decode_opts)?;
    write_history(&mut out, kept, &[])?;
    out.extend_from_slice(END)?;
    report.size = out.len();
    Ok((bytes, report))
}

fn shift_range(range: Range<usize>, delta: isize) -> Range<usize> {
    let start = range.start.saturating_add_signed(delta);
    let end = range.end.saturating_add_signed(delta);
    start..end
}

fn replace_range_key(
    out: &mut Vec<u8>,
    slice: &[u8],
    order: Option<&[&str]>,
    key: &str,
    value: Option<&'_ str>,
) -> Result<(), EncodeError> {
    let text = std::str::from_utf8(slice).map_err(|_| {
        EncodeError::Original(DecodeError::BadValue {
            at: "a header member".to_string(),
            message: "not UTF-8 text".to_string(),
        })
    })?;
    let raw = RawValue::from_string(text.to_string()).map_err(|e| {
        EncodeError::Original(DecodeError::BadValue {
            at: "a header member".to_string(),
            message: e.to_string(),
        })
    })?;
    replace_keys(out, raw.as_ref(), order, &[(key, value)])
}

fn find<'a>(top: &'a [Member<'a>], key: &str) -> Option<&'a RawValue> {
    top.iter().find(|(k, _)| k == key).map(|(_, v)| *v)
}

fn check_requires(top: &[Member<'_>]) -> RequiresStatus {
    let Some(raw) = find(top, "requires") else {
        return RequiresStatus::Known;
    };
    let requires = match super::probe::capped_feature_names(
        raw.get(),
        super::CountLimits::default().preserved,
    ) {
        Ok(list) => list,
        Err(message) => return RequiresStatus::Malformed(message),
    };
    if let Some(unknown) = requires
        .into_iter()
        .find(|f| !KNOWN_FEATURES.contains(&f.as_str()))
    {
        RequiresStatus::UnknownFeature(unknown)
    } else {
        RequiresStatus::Known
    }
}

fn update_digest_member(
    members: &mut Vec<(Cow<'static, str>, SliceRef)>,
    key: &'static str,
    replacement: Option<SliceRef>,
) {
    if let Some(pos) = members.iter().position(|(k, _)| k.as_ref() == key) {
        match replacement {
            Some(slice) => members[pos].1 = slice,
            None => {
                members.swap_remove(pos);
            }
        }
    } else if let Some(slice) = replacement {
        members.push((Cow::Borrowed(key), slice));
    }
}

fn build_canonical_header(
    top: &[Member<'_>],
) -> Result<(Vec<u8>, Option<Range<usize>>, Option<Range<usize>>), EncodeError> {
    let solver = find(top, "solver").ok_or_else(|| {
        EncodeError::Original(DecodeError::Missing {
            at: "the file".to_string(),
            field: "solver".to_string(),
        })
    })?;
    let mut cap = PREFIX.len() + 32 + solver.get().len();
    if let Some(raw) = find(top, "requires") {
        cap = cap.saturating_add(16 + raw.get().len());
    }
    for key in [
        "conventions",
        "generator",
        "summary",
        "project",
        "settings",
        "counters",
    ] {
        if let Some(raw) = find(top, key) {
            cap = cap.saturating_add(key.len() + raw.get().len() + 5);
        }
    }
    let mut out = Vec::with_capacity(cap.min(super::MAX_V2_FILE_BYTES as usize));
    out.extend_from_slice(PREFIX.as_bytes());
    super::write::small(&mut Output::new(&mut out, usize::MAX), VERSION)?;
    out.extend_from_slice(b",\"solver\":");
    out.extend_from_slice(solver.get().as_bytes());
    if let Some(raw) = find(top, "requires") {
        out.extend_from_slice(b",\"requires\":");
        out.extend_from_slice(raw.get().as_bytes());
    }
    out.extend_from_slice(b",\n");

    let mut summary_value = None;
    let mut project_value = None;
    for key in [
        "conventions",
        "generator",
        "summary",
        "project",
        "settings",
        "counters",
    ] {
        if let Some(raw) = find(top, key) {
            if key == "summary" && !raw.get().starts_with('{') {
                continue;
            }
            string(&mut out, key);
            out.push(b':');
            let start = out.len();
            out.extend_from_slice(raw.get().as_bytes());
            let end = out.len();
            if key == "summary" {
                summary_value = Some(start..end);
            } else if key == "project" {
                project_value = Some(start..end);
            }
            out.extend_from_slice(b",\n");
        }
    }
    Ok((out, summary_value, project_value))
}

/// Push the canonical `"<key>":<raw>,\n` slice for one top-level member.
/// When `bytes` already holds the exact framing around `raw` (true for every
/// canonical file), references `bytes` directly and merges adjacent ranges.
fn push_member_slice(
    out: &mut Vec<SliceRef>,
    bytes: &Arc<Vec<u8>>,
    text: &str,
    key: &str,
    raw: &RawValue,
) {
    let mut key_prefix = Vec::with_capacity(key.len() + 3);
    string(&mut key_prefix, key);
    key_prefix.push(b':');

    let raw_bytes = raw.get().as_bytes();
    let val_start = (raw_bytes.as_ptr() as usize).saturating_sub(text.as_ptr() as usize);
    let val_end = val_start + raw_bytes.len();
    let framed_in_place = val_start >= key_prefix.len()
        && val_end + 2 <= bytes.len()
        && &bytes[val_start - key_prefix.len()..val_start] == key_prefix.as_slice()
        && &bytes[val_end..val_end + 2] == b",\n";

    if framed_in_place {
        let range = (val_start - key_prefix.len())..(val_end + 2);
        if let Some(last) = out.last_mut() {
            if Arc::ptr_eq(&last.backing, bytes) && last.range.end == range.start {
                last.range.end = range.end;
                return;
            }
        }
        out.push(SliceRef::new(Arc::clone(bytes), range));
    } else {
        let mut owned = Vec::with_capacity(key_prefix.len() + raw_bytes.len() + 2);
        owned.extend_from_slice(&key_prefix);
        owned.extend_from_slice(raw_bytes);
        owned.extend_from_slice(b",\n");
        out.push(SliceRef::from_vec(owned));
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "unit tests assert exact format invariants"
)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::persistence::stalx_v2::encode::{
        encode, encode_validated_with_layout, ValidatedProject,
    };
    use crate::persistence::stalx_v2::local::{
        rename_project, rewrite_local, rewrite_local_keeping_history,
    };
    use crate::persistence::stalx_v2::test_helpers::{generate, SMALL};
    use crate::persistence::stalx_v2::{Mode, SpeleoDbLink};

    #[test]
    fn growing_a_file_at_the_byte_cap_refuses_rewrites_before_replacement() {
        use super::super::local::{rename_project_with_cap, rewrite_local_with_cap};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("at-cap.stalx");
        let (project, mut extras) = generate(1, SMALL);
        let original = encode(&project, &extras, Mode::Normal).unwrap();
        let cap = original.len();
        std::fs::write(&path, &original).unwrap();
        let cached = CachedV2::parse(Arc::new(original.clone())).unwrap();
        let name = format!("{} extended", project.name);
        extras.local.speleodb.unwound_from = Some("x".repeat(128));

        let local = |limit| rewrite_local_with_cap(&original, &extras, true, false, limit);
        let rename = |limit| rename_project_with_cap(&original, &name, limit);
        let cached_local = |limit| cached.local_with_cap(&extras, true, true, limit);
        let cached_rename = |limit| cached.rename_with_cap(&name, limit);
        for (raw, indexed) in [
            (local(cap), cached_local(cap)),
            (rename(cap), cached_rename(cap)),
        ] {
            let error =
                CachedV2::write_update(indexed, &path, Guard::Overwrite, false).unwrap_err();
            assert!(matches!(
                (raw, error),
                (Err(EncodeError::TooLarge { size, cap: a }),
                 CachedWriteError::Encode(EncodeError::TooLarge { size: cached_size, cap: b }))
                    if size > cap && size == cached_size && a == cap && b == cap
            ));
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert!(!super::super::temp_path(&path).exists());
        }

        // A control character expands to six bytes. Stop in the first name.
        let oversized = "\0".repeat(cap);
        let error = rename_project_with_cap(&original, &oversized, cap).unwrap_err();
        assert!(matches!(error, EncodeError::TooLarge { size, cap: limit }
            if limit == cap && size > cap && size <= cap + 6));

        let local_size = rewrite_local_keeping_history(&original, &extras)
            .unwrap()
            .len();
        let rename_size = rename_project(&original, &name).unwrap().len();
        assert_eq!(
            local(local_size).unwrap(),
            cached_local(local_size).unwrap().to_bytes()
        );
        assert_eq!(
            rename(rename_size).unwrap(),
            cached_rename(rename_size).unwrap().to_bytes()
        );
    }

    #[test]
    fn absent_header_keys_stay_absent_and_a_rename_requires_a_project() {
        let (project, extras) = generate(1, SMALL);
        let bytes = encode(&project, &extras, Mode::Normal).unwrap();
        let text = String::from_utf8(bytes)
            .unwrap()
            .replacen(",\"requires\":[]", "", 1);
        assert!(!text.contains("\"requires\""));
        let original = text.as_bytes();
        let cached = CachedV2::parse(Arc::new(original.to_vec())).unwrap();
        let rewritten = rewrite_local(original, &extras).unwrap();
        assert_eq!(
            cached.with_local(&extras, false).unwrap().to_bytes(),
            rewritten
        );
        assert_eq!(
            super::super::survey_digest(original, "base").unwrap(),
            super::super::survey_digest(&rewritten, "base").unwrap()
        );
        let missing = text.replacen("\"project\":", "\"unrelated\":", 1);
        let cached = CachedV2::parse(Arc::new(missing.into_bytes())).unwrap();
        assert!(cached.with_renamed_project("Renamed").is_err());
    }

    #[test]
    fn cached_v2_matches_rewrite_local_and_rename_byte_for_byte() {
        for seed in 1..=5 {
            let (project, mut extras) = generate(seed, SMALL);
            let validated = ValidatedProject::validate(&project).unwrap();
            let (bytes, _, layout) =
                encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap();
            let arc: Arc<Vec<u8>> = Arc::new(bytes.clone());

            let from_encoded = CachedV2::from_encoded(Arc::clone(&arc), layout);
            let from_parsed = CachedV2::parse(Arc::clone(&arc)).unwrap();
            assert_eq!(from_encoded.to_bytes(), bytes);
            assert_eq!(from_parsed.to_bytes(), bytes);
            assert_eq!(
                from_encoded.survey_digest("rev-1").unwrap(),
                super::super::survey_digest(&bytes, "rev-1").unwrap()
            );
            assert_eq!(
                from_parsed.survey_digest("rev-1").unwrap(),
                super::super::survey_digest(&bytes, "rev-1").unwrap()
            );

            // Toggle display settings + add SpeleoDB link + toggle keep_history
            extras
                .local
                .display
                .insert("showGrid".to_string(), "true".to_string());
            extras
                .local
                .display
                .insert("gridSpacing".to_string(), "25".to_string());
            extras.speleodb = Some(SpeleoDbLink {
                undo_mode_raw: None,
                endpoint: "https://example.invalid".to_string(),
                project_id: "11111111-2222-4333-8444-555555555555".to_string(),
                project_name: "Demo".to_string(),
                undo_mode: None,
            });

            let expected_rewrite = rewrite_local(&bytes, &extras).unwrap();
            let expected_keep = rewrite_local_keeping_history(&bytes, &extras).unwrap();
            let expected_rename = rename_project(&bytes, "Renamed Cave").unwrap();

            assert_eq!(
                from_encoded.with_local(&extras, false).unwrap().to_bytes(),
                expected_rewrite
            );
            assert_eq!(
                from_parsed.with_local(&extras, false).unwrap().to_bytes(),
                expected_rewrite
            );
            assert_eq!(
                from_encoded.with_local(&extras, true).unwrap().to_bytes(),
                expected_keep
            );
            assert_eq!(
                from_parsed.with_local(&extras, true).unwrap().to_bytes(),
                expected_keep
            );
            assert_eq!(
                from_encoded
                    .with_renamed_project("Renamed Cave")
                    .unwrap()
                    .to_bytes(),
                expected_rename
            );
            assert_eq!(
                from_parsed
                    .with_renamed_project("Renamed Cave")
                    .unwrap()
                    .to_bytes(),
                expected_rename
            );

            // Chained rewrites stay byte-exact.
            let step1 = from_encoded.with_local(&extras, true).unwrap();
            extras
                .local
                .display
                .insert("showGrid".to_string(), "false".to_string());
            extras.speleodb = None;
            let step2 = step1.with_local(&extras, false).unwrap();
            assert_eq!(
                step2.to_bytes(),
                rewrite_local(&expected_keep, &extras).unwrap()
            );
        }
    }

    #[test]
    fn cached_v2_handles_non_canonical_whitespace_and_unknown_members() {
        let (project, mut extras) = generate(42, SMALL);
        let bytes = encode(&project, &extras, Mode::Normal).unwrap();
        let text = String::from_utf8(bytes).unwrap();
        // Inject whitespace around colons and an unknown top-level member.
        let edited = text
            .replacen("\"stations\":", "\"stations\" : ", 1)
            .replacen("\"end\":true}", "\"x_future\":{\"a\":1},\n\"end\":true}", 1);
        let original = edited.into_bytes();
        extras
            .local
            .display
            .insert("showGrid".to_string(), "true".to_string());

        let parsed = CachedV2::parse(Arc::new(original.clone())).unwrap();
        assert_eq!(
            parsed.with_local(&extras, false).unwrap().to_bytes(),
            rewrite_local(&original, &extras).unwrap()
        );
        assert_eq!(
            parsed.with_local(&extras, true).unwrap().to_bytes(),
            rewrite_local_keeping_history(&original, &extras).unwrap()
        );
        assert_eq!(
            parsed.with_renamed_project("New Name").unwrap().to_bytes(),
            rename_project(&original, "New Name").unwrap()
        );
        assert_eq!(
            parsed.survey_digest("rev-x").unwrap(),
            super::super::survey_digest(&original, "rev-x").unwrap()
        );
    }

    #[test]
    fn cached_v2_refuses_rename_with_unknown_required_feature() {
        let (project, extras) = generate(7, SMALL);
        let text = String::from_utf8(encode(&project, &extras, Mode::Normal).unwrap()).unwrap();
        let future = text.replacen("\"requires\":[]", "\"requires\":[\"x-future-feature\"]", 1);
        let parsed = CachedV2::parse(Arc::new(future.into_bytes())).unwrap();
        assert!(matches!(
            parsed.with_renamed_project("Nope"),
            Err(EncodeError::UnknownFeature { ref name }) if name == "x-future-feature"
        ));
        // Local-only rewrite still succeeds on unknown requires.
        assert!(parsed.with_local(&extras, true).is_ok());
    }

    #[test]
    fn cached_v2_shares_arc_vec_zero_copy_and_detaches_dropped_history() {
        use crate::persistence::stalx_v2::{rewrite_download, RawJson};

        let (project, mut extras) = generate(11, SMALL);
        // Add >64 KiB of history so dropping it must compact surviving slices.
        let big_entry = RawJson::parse(&format!(
            r#"{{"t":"2026-01-01T00:00:00Z","k":"pad","payload":"{}"}}"#,
            "z".repeat(96 * 1024)
        ))
        .unwrap();
        extras.history.undo.push(big_entry);

        let validated = ValidatedProject::validate(&project).unwrap();
        let (bytes, _, layout) =
            encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap();
        let buf_ptr = bytes.as_ptr();
        let arc = Arc::new(bytes);

        let from_encoded = CachedV2::from_encoded(Arc::clone(&arc), layout);
        // Zero-copy: body slice points straight into the original Vec allocation.
        assert!(Arc::ptr_eq(&from_encoded.body[0].backing, &arc));
        assert_eq!(from_encoded.body[0].backing.as_ptr(), buf_ptr);

        let from_parsed = CachedV2::parse(Arc::clone(&arc)).unwrap();
        assert!(Arc::ptr_eq(&from_parsed.body[0].backing, &arc));
        assert_eq!(from_parsed.body[0].backing.as_ptr(), buf_ptr);

        // Drop the large history: surviving slices must detach from `arc` so it
        // can be freed once `from_encoded` and `arc` are dropped.
        extras.history.undo.clear();
        let weak = Arc::downgrade(&arc);
        let next = from_encoded.with_local(&extras, false).unwrap();
        assert_eq!(next.to_bytes(), rewrite_local(&arc, &extras).unwrap());
        assert_eq!(
            next.survey_digest("base-1").unwrap(),
            super::super::survey_digest(&next.to_bytes(), "base-1").unwrap()
        );
        // Verify with_download parity too.
        let dl = from_parsed.with_download(&extras, false).unwrap();
        assert_eq!(
            dl.to_bytes(),
            rewrite_download(&arc, &extras, false).unwrap()
        );
        assert!(!Arc::ptr_eq(&next.body[0].backing, &arc));
        assert!(next.body[0].backing.len() < 32 * 1024);

        drop(from_encoded);
        drop(from_parsed);
        drop(arc);
        assert!(
            weak.upgrade().is_none(),
            "old history buffer must be freed once detached"
        );
    }

    #[test]
    fn hash_file_matches_read_across_chunk_boundaries_and_enforces_cap() {
        let dir = tempfile::tempdir().unwrap();
        for size in [
            0usize,
            17,
            16 * 1024 - 1,
            16 * 1024,
            16 * 1024 + 1,
            100 * 1024,
        ] {
            let path = dir.path().join(format!("blob-{size}.bin"));
            let data: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            std::fs::write(&path, &data).unwrap();
            let (_, read_fp) = Fingerprint::read(&path, size as u64).unwrap();
            let stream_fp = Fingerprint::hash_file(&path, size as u64).unwrap();
            assert!(stream_fp.same_content(&read_fp), "size {size}");
            if size > 0 {
                let err = Fingerprint::hash_file(&path, (size - 1) as u64).unwrap_err();
                assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
            }
        }
    }

    #[test]
    fn concurrent_write_atomic_on_same_path_never_corrupts() {
        let dir = tempfile::tempdir().unwrap();
        let path = Arc::new(dir.path().join("race.stalx"));
        let (project_a, extras_a) = generate(1, SMALL);
        let bytes_a = Arc::new(encode(&project_a, &extras_a, Mode::Normal).unwrap());
        let (mut p_b, extras_b) = generate(2, SMALL);
        p_b.name = "Concurrent B".to_string();
        let bytes_b = Arc::new(encode(&p_b, &extras_b, Mode::Normal).unwrap());

        let handles: Vec<_> = (0..4)
            .map(|t| {
                let path = Arc::clone(&path);
                let payload = if t % 2 == 0 {
                    Arc::clone(&bytes_a)
                } else {
                    Arc::clone(&bytes_b)
                };
                std::thread::spawn(move || {
                    for _ in 0..15 {
                        super::super::atomic::write_atomic(&path, &payload, Guard::Overwrite)
                            .unwrap();
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert!(!super::super::atomic::temp_path(&path).exists());
        let final_bytes = std::fs::read(&*path).unwrap();
        assert!(final_bytes == *bytes_a || final_bytes == *bytes_b);
    }

    #[test]
    fn encode_for_push_matches_full_encode_across_normal_trimmed_and_pruned_cases() {
        use chrono::TimeZone as _;

        use crate::persistence::stalx_v2::{
            encode_with_report, IgnoredWarning, LocalSync, RawJson,
        };

        let raw = |s: &str| RawJson::parse(s).unwrap();
        let ts = |secs: i64| chrono::Utc.timestamp_opt(secs, 0).single().unwrap();
        let (mut project, mut extras) = generate(13, SMALL);
        extras.speleodb = Some(SpeleoDbLink {
            undo_mode_raw: None,
            endpoint: "https://example.invalid".to_string(),
            project_id: "11111111-2222-4333-8444-555555555555".to_string(),
            project_name: "Demo".to_string(),
            undo_mode: Some(crate::models::UndoMode::Full),
        });
        extras.local.speleodb = LocalSync {
            base_commit: Some("abc1234".to_string()),
            unpushed_edits: true,
            ..LocalSync::default()
        };
        // Unsorted import hashes to test import-order preservation when history
        // references or drops import ops.
        project.imported_file_hashes = vec!["zzz".to_string(), "aaa".to_string()];
        let live_shot = project
            .lines()
            .iter()
            .flat_map(|l| &l.shots)
            .next()
            .unwrap()
            .uuid
            .clone();
        let e0 = raw(
            r#"{"t":"2026-01-01T00:00:00Z","k":"delete","c":{"u":"old-dead-shot","ops":{"file_hashes":[1]}}}"#,
        );
        let e1 = raw(r#"{"t":"2026-01-01T00:01:00Z","k":"edit","label":"step-1"}"#);
        let e2 = raw(r#"{"t":"2026-01-01T00:02:00Z","k":"edit","label":"step-2"}"#);
        let r0 = raw(r#"{"t":"2026-01-01T00:03:00Z","k":"redo","c":{"u":"redo-only-shot"}}"#);
        extras.history.undo = vec![e0, e1, e2];
        extras.history.redo = vec![r0];
        extras.ignored_warnings = vec![
            IgnoredWarning {
                shot: live_shot,
                code: "LIVE".to_string(),
                at: ts(1_750_000_001),
                comment: None,
            },
            IgnoredWarning {
                shot: "old-dead-shot".to_string(),
                code: "OLD_1".to_string(),
                at: ts(1_750_000_002),
                comment: Some("x".repeat(160)),
            },
            IgnoredWarning {
                shot: "old-dead-shot".to_string(),
                code: "OLD_2".to_string(),
                at: ts(1_750_000_003),
                comment: Some("y".repeat(160)),
            },
            IgnoredWarning {
                shot: "redo-only-shot".to_string(),
                code: "REDO".to_string(),
                at: ts(1_750_000_004),
                comment: None,
            },
            IgnoredWarning {
                shot: "never-existed".to_string(),
                code: "DEAD".to_string(),
                at: ts(1_750_000_005),
                comment: None,
            },
        ];

        let validated = ValidatedProject::validate(&project).unwrap();
        let (normal_bytes, _, layout) =
            encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap();
        let cached = CachedV2::from_encoded(Arc::new(normal_bytes), layout);
        // Also test a CachedV2 that went through `with_local(..., true)` (as
        // happens when `clear_stale_mark_with_layout` clears a stale mark).
        let mut cleared_extras = extras.clone();
        cleared_extras.local.speleodb.unpushed_edits = false;
        let cached_after_local = cached.with_local(&cleared_extras, true).unwrap();

        let full_all = encode_with_report(
            &project,
            &extras,
            Mode::ForPush(PushOptions {
                keep_undo: true,
                ..PushOptions::default()
            }),
        )
        .unwrap();
        let full_no_undo = encode_with_report(
            &project,
            &extras,
            Mode::ForPush(PushOptions {
                keep_undo: false,
                ..PushOptions::default()
            }),
        )
        .unwrap();

        let cases = [
            // Normal push with full undo history
            PushOptions {
                keep_undo: true,
                watermark: None,
                byte_cap: usize::MAX,
            },
            // Disabled undo mode
            PushOptions {
                keep_undo: false,
                watermark: None,
                byte_cap: usize::MAX,
            },
            // Inherited watermark drops oldest entry and prunes its ignores
            PushOptions {
                keep_undo: true,
                watermark: Some(
                    chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:30Z")
                        .unwrap()
                        .with_timezone(&chrono::Utc),
                ),
                byte_cap: usize::MAX,
            },
            // Tight cap trims oldest undo entry and frees its dead ignores
            PushOptions {
                keep_undo: true,
                watermark: None,
                byte_cap: full_all.0.len() - 50,
            },
            // Cap right above bare size drops all undo entries
            PushOptions {
                keep_undo: true,
                watermark: None,
                byte_cap: full_no_undo.0.len() + 10,
            },
            // TooLarge: cap below bare size must report exact bare size
            PushOptions {
                keep_undo: true,
                watermark: None,
                byte_cap: full_no_undo.0.len() - 1,
            },
        ];

        for opts in cases {
            let expected = encode_with_report(&project, &extras, Mode::ForPush(opts));
            for candidate in [&cached, &cached_after_local] {
                let actual = candidate.encode_for_push(&project, &extras, opts);
                match (&expected, &actual) {
                    (Ok((exp_b, exp_r)), Ok((act_b, act_r))) => {
                        assert_eq!(act_b, exp_b, "bytes mismatch for {opts:?}");
                        assert_eq!(act_r, exp_r, "report mismatch for {opts:?}");
                    }
                    (
                        Err(EncodeError::TooLarge { size: es, cap: ec }),
                        Err(EncodeError::TooLarge { size: as_, cap: ac }),
                    ) => {
                        assert_eq!((as_, ac), (es, ec), "TooLarge mismatch for {opts:?}");
                    }
                    _ => {
                        assert_eq!(
                            actual.is_ok(),
                            expected.is_ok(),
                            "result mismatch for {opts:?}: expected {expected:?}, got {actual:?}"
                        );
                        assert!(
                            actual.is_ok(),
                            "unexpected error variant for {opts:?}: expected {expected:?}, got {actual:?}"
                        );
                    }
                }
            }
        }

        // Ambiguous inheritance: unwound_from set with no watermark must omit
        // history identically.
        let mut ambiguous = extras;
        ambiguous.local.speleodb.unwound_from = Some("earlier-sha".to_string());
        let opts = PushOptions {
            keep_undo: true,
            watermark: None,
            byte_cap: usize::MAX,
        };
        let (exp_b, exp_r) = encode_with_report(&project, &ambiguous, Mode::ForPush(opts)).unwrap();
        let (act_b, act_r) = cached.encode_for_push(&project, &ambiguous, opts).unwrap();
        assert!(exp_r.history.ambiguous_inheritance);
        assert_eq!(act_b, exp_b);
        assert_eq!(act_r, exp_r);

        // Empty survey with preserved `top_body` (exercises EMPTY_STATIONS separator).
        let empty = Project::new_at(
            "Empty",
            None,
            chrono::DateTime::from_timestamp(1_763_640_000, 0).unwrap(),
        );
        let mut empty_extras = Extras::default();
        empty_extras
            .preserved
            .top_body
            .push(("x_ext".to_string(), raw("123")));
        let validated_empty = ValidatedProject::validate(&empty).unwrap();
        let (empty_bytes, _, empty_layout) =
            encode_validated_with_layout(validated_empty, &empty_extras, Mode::Normal).unwrap();
        let empty_cached = CachedV2::from_encoded(Arc::new(empty_bytes), empty_layout);
        let (exp_b, exp_r) =
            encode_with_report(&empty, &empty_extras, Mode::ForPush(opts)).unwrap();
        let (act_b, act_r) = empty_cached
            .encode_for_push(&empty, &empty_extras, opts)
            .unwrap();
        assert_eq!(act_b, exp_b);
        assert_eq!(act_r, exp_r);
    }

    #[test]
    fn cached_v2_empty_stations_separator_digest_matches_materialized_bytes() {
        use crate::persistence::stalx_v2::{rewrite_download, RawJson};

        let empty = Project::new_at(
            "Empty Extension",
            None,
            chrono::DateTime::from_timestamp(1_763_640_000, 0).unwrap(),
        );
        let mut base_extras = Extras::default();
        base_extras
            .history
            .undo
            .push(RawJson::parse(r#"{"t":"2026-01-01T00:00:00Z","k":"edit"}"#).unwrap());
        let encoded = encode(&empty, &base_extras, Mode::Normal).unwrap();
        let text = String::from_utf8(encoded).unwrap();
        assert!(!text.contains("\"stations\":["));
        // Place an unknown extension member after `history` so `body_members`
        // inserts `EMPTY_STATIONS` as the body boundary separator.
        let with_body_ext = text.replacen(
            "\"end\":true}",
            "\"x_body_ext\":{\"v\":1},\n\"end\":true}",
            1,
        );
        let original = with_body_ext.into_bytes();

        let parsed = CachedV2::parse(Arc::new(original.clone())).unwrap();
        assert!(
            String::from_utf8_lossy(&parsed.to_bytes()).contains("\"stations\":[\n],\n"),
            "EMPTY_STATIONS separator should be inserted"
        );
        assert_eq!(
            parsed.survey_digest("base-sha").unwrap(),
            super::super::survey_digest(&parsed.to_bytes(), "base-sha").unwrap()
        );

        let mut download_extras = Extras::default();
        download_extras.speleodb = Some(SpeleoDbLink {
            undo_mode_raw: None,
            endpoint: "https://example.invalid".to_string(),
            project_id: "11111111-2222-4333-8444-555555555555".to_string(),
            project_name: "Empty Extension".to_string(),
            undo_mode: Some(crate::models::UndoMode::Full),
        });
        for keep_history in [false, true] {
            let dl = parsed
                .with_download(&download_extras, keep_history)
                .unwrap();
            let materialized = dl.to_bytes();
            assert_eq!(
                materialized,
                rewrite_download(&original, &download_extras, keep_history).unwrap(),
                "keep_history={keep_history}"
            );
            assert_eq!(
                dl.survey_digest("base-sha").unwrap(),
                super::super::survey_digest(&materialized, "base-sha").unwrap(),
                "cached vs materialized digest mismatch for keep_history={keep_history}"
            );
        }
    }

    #[test]
    fn cached_v2_with_local_matches_rewrite_local_on_history_prune_with_migrated_display() {
        use chrono::TimeZone as _;

        use crate::persistence::stalx_v2::{IgnoredWarning, RawJson};

        let (project, mut extras) = generate(23, SMALL);
        let live_shot = project
            .lines()
            .iter()
            .flat_map(|l| &l.shots)
            .next()
            .unwrap()
            .uuid
            .clone();
        extras.local.keep_legacy_display = true;
        extras
            .local
            .display
            .insert("showGrid".to_string(), "true".to_string());
        extras.ignored_warnings = vec![IgnoredWarning {
            shot: live_shot.clone(),
            code: "LIVE_WARNING".to_string(),
            at: chrono::Utc
                .timestamp_opt(1_750_000_001, 0)
                .single()
                .unwrap(),
            comment: Some("keep".to_string()),
        }];
        extras
            .history
            .undo
            .push(RawJson::parse(r#"{"t":"2026-01-01T00:00:00Z","k":"edit"}"#).unwrap());

        let validated = ValidatedProject::validate(&project).unwrap();
        let (original, _, layout) =
            encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap();
        assert!(String::from_utf8_lossy(&original).contains("\"display\":"));

        let arc = Arc::new(original.clone());
        let from_encoded = CachedV2::from_encoded(Arc::clone(&arc), layout);
        let from_parsed = CachedV2::parse(arc).unwrap();

        // Display has migrated to DisplayStore (`keep_legacy_display = false`),
        // history changed (cleared), and the retained live-shot warning remains.
        let mut next_extras = extras.clone();
        next_extras.local.keep_legacy_display = false;
        next_extras.local.display.clear();
        next_extras.history.undo.clear();

        let expected = rewrite_local(&original, &next_extras).unwrap();
        let expected_text = String::from_utf8_lossy(&expected);
        assert!(!expected_text.contains("\"display\":"));
        assert!(expected_text.contains(&live_shot));

        for candidate in [&from_encoded, &from_parsed] {
            let actual = candidate
                .with_local(&next_extras, false)
                .unwrap()
                .to_bytes();
            assert_eq!(actual, expected);
        }

        // When `keep_legacy_display` remains true, legacy display stays intact.
        let mut kept_extras = next_extras;
        kept_extras.local.keep_legacy_display = true;
        let expected_kept = rewrite_local(&original, &kept_extras).unwrap();
        assert!(String::from_utf8_lossy(&expected_kept).contains("\"display\":"));
        for candidate in [&from_encoded, &from_parsed] {
            let actual = candidate
                .with_local(&kept_extras, false)
                .unwrap()
                .to_bytes();
            assert_eq!(actual, expected_kept);
        }
    }
}
