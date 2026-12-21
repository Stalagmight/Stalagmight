//! Targeted, span-aware preview queries on [`Changeset`].
//!
//! History previews read only the slice of a changeset their command kind
//! shows (`history_item.rs`). Reading those slices directly avoids allocating
//! a full [`super::Digest`] (cloning stations, lists, and expanding repeat
//! spans over thousands of shots). Every method here agrees with
//! [`Changeset::digest`] on order, counts, and values.

use std::sync::Arc;

use crate::{LineId, SurveyCredit};

use super::digest::{meta_fields, value_at, LineFieldChange, LineSummary, ShotCellChange};
use super::lines::LineImage;
use super::shots::{CopyRun, Seg, ShotSide};
use super::values::{ShotField, Span, Val};
use super::Changeset;

/// Summary of `ShotField::Credit` edits across a changeset without expanding
/// per-shot repeat spans or cloning credits.
#[derive(Debug, Default)]
pub struct CreditChangeSummary<'a> {
    /// Distinct credits held before the step on changed credit cells, in
    /// first-seen `(line, shot_index)` order.
    pub before: Vec<&'a SurveyCredit>,
    /// Distinct credits held after the step on changed credit cells, in
    /// first-seen `(line, shot_index)` order.
    pub after: Vec<&'a SurveyCredit>,
    /// Total number of shot credit cells changed across all lines.
    pub changed_shots: usize,
}

struct ColCursor<'a> {
    field: ShotField,
    spans: &'a [Span],
    span_idx: usize,
    in_span: u32,
}

impl<'a> ColCursor<'a> {
    fn new(field: ShotField, spans: &'a [Span]) -> Option<Self> {
        let mut cursor = Self {
            field,
            spans,
            span_idx: 0,
            in_span: 0,
        };
        cursor.skip_empty();
        (cursor.span_idx < cursor.spans.len()).then_some(cursor)
    }

    fn skip_empty(&mut self) {
        while self.span_idx < self.spans.len() && self.spans[self.span_idx].len() == 0 {
            self.span_idx += 1;
        }
    }

    fn offset(&self) -> u32 {
        self.spans[self.span_idx].start() + self.in_span
    }

    fn value(&self) -> &'a Val {
        match &self.spans[self.span_idx] {
            Span::Values(_, vals) => &vals[self.in_span as usize],
            Span::Repeat(_, _, val) => val,
        }
    }

    fn advance(&mut self) -> bool {
        self.in_span += 1;
        if self.in_span >= self.spans[self.span_idx].len() {
            self.span_idx += 1;
            self.in_span = 0;
            self.skip_empty();
        }
        self.span_idx < self.spans.len()
    }
}

impl Changeset {
    fn before_side(&self, line: LineId) -> Option<&ShotSide> {
        self.lines
            .binary_search_by_key(&line, |l| l.id)
            .ok()
            .and_then(|i| self.lines[i].before.as_ref())
    }

    /// The first `limit` changed shot cells in `(line, index, field)` order,
    /// paired with the count of remaining changed cells beyond `limit`.
    pub fn shot_cell_preview(&self, limit: usize) -> (Vec<ShotCellChange>, usize) {
        let mut out = Vec::with_capacity(limit);
        let mut total = 0usize;
        for change in &self.lines {
            let Some(after) = &change.after else {
                continue;
            };
            let mut offset = 0u32;
            for seg in &after.s {
                if let Seg::Copy(run) = seg {
                    let run_cells: usize = run
                        .edits
                        .0
                        .iter()
                        .flat_map(|(_, spans)| spans)
                        .map(|s| s.len() as usize)
                        .sum();
                    total += run_cells;
                    if out.len() < limit && run_cells > 0 {
                        let back = self.before_side(run.line);
                        collect_run_cells(change.id, offset, run, back, limit, &mut out);
                    }
                }
                offset += seg.len();
            }
        }
        (out, total.saturating_sub(limit))
    }

    /// The first changed cell of `target_field` in `(line, index)` order.
    pub fn first_shot_cell(&self, target_field: ShotField) -> Option<ShotCellChange> {
        for change in &self.lines {
            let Some(after) = &change.after else {
                continue;
            };
            let mut offset = 0u32;
            for seg in &after.s {
                if let Seg::Copy(run) = seg {
                    if let Some((_, spans)) = run.edits.0.iter().find(|(f, _)| *f == target_field) {
                        if let Some(cursor) = ColCursor::new(target_field, spans) {
                            let t = cursor.offset();
                            let back = self.before_side(run.line);
                            let old = (!run.mode.reversed())
                                .then(|| {
                                    back.and_then(|b| {
                                        value_at(b, change.id, offset + t, run.at + t, target_field)
                                    })
                                })
                                .flatten();
                            return Some(ShotCellChange {
                                line: change.id,
                                index: offset + t,
                                field: target_field,
                                old,
                                new: cursor.value().clone(),
                            });
                        }
                    }
                }
                offset += seg.len();
            }
        }
        None
    }

    /// `(length, azimuth_in)` of the first literal shot created by this step.
    pub fn first_created_shot_summary(&self) -> Option<(f64, f64)> {
        for change in &self.lines {
            let Some(after) = &change.after else {
                continue;
            };
            for seg in &after.s {
                if let Seg::Rows(rows) = seg {
                    if !rows.uuids.is_empty() {
                        let length = rows
                            .cols
                            .value(ShotField::Length, 0)
                            .and_then(Val::as_f64)
                            .unwrap_or(0.0);
                        let azimuth_in = rows
                            .cols
                            .value(ShotField::AzimuthIn, 0)
                            .and_then(Val::as_f64)
                            .unwrap_or(0.0);
                        return Some((length, azimuth_in));
                    }
                }
            }
        }
        None
    }

    /// The first line created by this step, in ascending line-id order.
    pub fn first_created_line(&self) -> Option<LineSummary> {
        self.lines
            .iter()
            .find_map(|change| match (&change.before, &change.after) {
                (None, Some(side)) => side
                    .line
                    .as_deref()
                    .map(|img| line_summary(change.id, side, img)),
                _ => None,
            })
    }

    /// The first line deleted by this step, in ascending line-id order.
    pub fn first_deleted_line(&self) -> Option<LineSummary> {
        self.lines
            .iter()
            .find_map(|change| match (&change.before, &change.after) {
                (Some(side), None) => side
                    .line
                    .as_deref()
                    .map(|img| line_summary(change.id, side, img)),
                _ => None,
            })
    }

    /// `(created_line_count, total_created_shots)` across all lines created by
    /// this step.
    pub fn created_lines_totals(&self) -> (usize, u64) {
        let mut lines = 0usize;
        let mut shots = 0u64;
        for change in &self.lines {
            if let (None, Some(side)) = (&change.before, &change.after) {
                if side.line.is_some() {
                    lines += 1;
                    shots += u64::from(side.n);
                }
            }
        }
        (lines, shots)
    }

    /// `(old, new)` of the first station comment change, in ascending
    /// station-id order.
    pub fn first_station_comment_change(&self) -> Option<(&Option<String>, &Option<String>)> {
        self.stations
            .comment
            .as_ref()?
            .rows()
            .next()
            .map(|(_, old, new)| (old, new))
    }

    /// All changed line metadata fields across touched lines, in ascending
    /// line-id order.
    pub fn line_meta_fields(&self) -> Vec<LineFieldChange> {
        let mut out = Vec::new();
        for change in &self.lines {
            meta_fields(change.id, &change.meta, &mut out);
        }
        out
    }

    /// Distinct before/after credits and total changed shot count across all
    /// `ShotField::Credit` edits, computed span-by-span in O(#spans).
    pub fn credit_change_summary(&self) -> CreditChangeSummary<'_> {
        let mut seen_before = vec![false; self.credits.len()];
        let mut seen_after = vec![false; self.credits.len()];
        let mut summary = CreditChangeSummary::default();

        for change in &self.lines {
            let Some(after) = &change.after else {
                continue;
            };
            let mut offset = 0u32;
            for seg in &after.s {
                if let Seg::Copy(run) = seg {
                    if let Some((_, after_spans)) =
                        run.edits.0.iter().find(|(f, _)| *f == ShotField::Credit)
                    {
                        for span in after_spans {
                            summary.changed_shots += span.len() as usize;
                            match span {
                                Span::Repeat(_, _, val) => record_credit(
                                    val,
                                    &mut seen_after,
                                    &mut summary.after,
                                    &self.credits,
                                ),
                                Span::Values(_, vals) => {
                                    for val in vals {
                                        record_credit(
                                            val,
                                            &mut seen_after,
                                            &mut summary.after,
                                            &self.credits,
                                        );
                                    }
                                }
                            }
                        }
                        if !run.mode.reversed() {
                            if let Some(back) = self.before_side(run.line) {
                                collect_before_credits(
                                    change.id,
                                    offset,
                                    run,
                                    after_spans,
                                    back,
                                    &self.credits,
                                    &mut seen_before,
                                    &mut summary.before,
                                );
                            }
                        }
                    }
                }
                offset += seg.len();
            }
        }
        summary
    }
}

fn line_summary(id: LineId, side: &ShotSide, image: &LineImage) -> LineSummary {
    LineSummary {
        id,
        name: image.name.clone(),
        shots: side.n,
        start: image.start,
    }
}

fn record_credit<'a>(
    val: &Val,
    seen: &mut [bool],
    out: &mut Vec<&'a SurveyCredit>,
    credits: &'a [Arc<SurveyCredit>],
) {
    if let Val::Int(idx) = val {
        if let Ok(i) = usize::try_from(*idx) {
            if let (Some(slot), Some(credit)) = (seen.get_mut(i), credits.get(i)) {
                if !*slot {
                    *slot = true;
                    out.push(credit);
                }
            }
        }
    }
}

fn collect_run_cells(
    line: LineId,
    offset: u32,
    run: &CopyRun,
    back: Option<&ShotSide>,
    limit: usize,
    out: &mut Vec<ShotCellChange>,
) {
    let mut cursors: Vec<ColCursor<'_>> = run
        .edits
        .0
        .iter()
        .filter_map(|(field, spans)| ColCursor::new(*field, spans))
        .collect();
    while out.len() < limit && !cursors.is_empty() {
        let mut best = 0usize;
        for i in 1..cursors.len() {
            if (cursors[i].offset(), cursors[i].field)
                < (cursors[best].offset(), cursors[best].field)
            {
                best = i;
            }
        }
        let field = cursors[best].field;
        let t = cursors[best].offset();
        let new = cursors[best].value().clone();
        let old = (!run.mode.reversed())
            .then(|| back.and_then(|b| value_at(b, line, offset + t, run.at + t, field)))
            .flatten();
        out.push(ShotCellChange {
            line,
            index: offset + t,
            field,
            old,
            new,
        });
        if !cursors[best].advance() {
            cursors.remove(best);
        }
    }
}

fn collect_before_credits<'a>(
    line: LineId,
    offset: u32,
    run: &CopyRun,
    after_spans: &[Span],
    back: &ShotSide,
    credits: &'a [Arc<SurveyCredit>],
    seen: &mut [bool],
    out: &mut Vec<&'a SurveyCredit>,
) {
    let run_start = run.at;
    let run_end = run.at.saturating_add(run.n);
    let mut back_off = 0u32;
    for seg in &back.s {
        let back_end = back_off.saturating_add(seg.len());
        if back_end <= run_start {
            back_off = back_end;
            continue;
        }
        if back_off >= run_end {
            break;
        }
        if let Seg::Copy(back_run) = seg {
            let aligned = back_run.line == line
                && !back_run.mode.reversed()
                && u64::from(back_run.at) + u64::from(run.at)
                    == u64::from(offset) + u64::from(back_off);
            if aligned {
                if let Some((_, back_spans)) = back_run
                    .edits
                    .0
                    .iter()
                    .find(|(f, _)| *f == ShotField::Credit)
                {
                    let src_lo = run_start.max(back_off);
                    let src_hi = run_end.min(back_end);
                    intersect_credit_spans(
                        run.at,
                        back_off,
                        src_lo,
                        src_hi,
                        after_spans,
                        back_spans,
                        credits,
                        seen,
                        out,
                    );
                }
            }
        }
        back_off = back_end;
    }
}

fn intersect_credit_spans<'a>(
    run_at: u32,
    back_off: u32,
    src_lo: u32,
    src_hi: u32,
    after_spans: &[Span],
    back_spans: &[Span],
    credits: &'a [Arc<SurveyCredit>],
    seen: &mut [bool],
    out: &mut Vec<&'a SurveyCredit>,
) {
    let (mut ai, mut bi) = (0usize, 0usize);
    while ai < after_spans.len() && bi < back_spans.len() {
        let a = &after_spans[ai];
        let a_raw_start = run_at.saturating_add(a.start());
        let a_raw_end = a_raw_start.saturating_add(a.len());
        if a_raw_end <= src_lo {
            ai += 1;
            continue;
        }
        if a_raw_start >= src_hi {
            break;
        }
        let b = &back_spans[bi];
        let b_raw_start = back_off.saturating_add(b.start());
        let b_raw_end = b_raw_start.saturating_add(b.len());
        if b_raw_end <= src_lo {
            bi += 1;
            continue;
        }
        if b_raw_start >= src_hi {
            break;
        }
        let a_lo = a_raw_start.max(src_lo);
        let a_hi = a_raw_end.min(src_hi);
        let b_lo = b_raw_start.max(src_lo);
        let b_hi = b_raw_end.min(src_hi);
        let ov_lo = a_lo.max(b_lo);
        let ov_hi = a_hi.min(b_hi);
        if ov_lo < ov_hi {
            match b {
                Span::Repeat(_, _, val) => record_credit(val, seen, out, credits),
                Span::Values(_, vals) => {
                    let start_idx = (ov_lo - b_raw_start) as usize;
                    let end_idx = (ov_hi - b_raw_start) as usize;
                    for val in &vals[start_idx..end_idx] {
                        record_credit(val, seen, out, credits);
                    }
                }
            }
        }
        match a_hi.cmp(&b_hi) {
            std::cmp::Ordering::Less => ai += 1,
            std::cmp::Ordering::Greater => bi += 1,
            std::cmp::Ordering::Equal => {
                ai += 1;
                bi += 1;
            }
        }
    }
}
