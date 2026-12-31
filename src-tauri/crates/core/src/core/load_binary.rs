//! Binary IPC format for `load_project_full`.
//!
//! The default Tauri IPC serializes the response as JSON. For a project with
//! 14k lines + 75k shots + 89k stations that produces ~25 MB of JSON, and
//! both `serde_json::to_string` on the Rust side and `JSON.parse` on the JS
//! side run synchronously on threads the UI needs. We measured a 5.6 s
//! post-handler stall on the load path; ~5 s of it is the JSON
//! serialize/transport/parse round-trip.
//!
//! This module defines an alternative shape that:
//!   1. Keeps the small/sparse metadata (project header, line metadata,
//!      station_merges, zero_datums, loop_closures, …) as ordinary
//!      `serde`-encoded fields. They're small; msgpack handles them fine.
//!   2. Packs the bulk numeric data (shot fields, station coordinates) into
//!      typed-array byte buffers. Each buffer is a flat `Vec<u8>` whose layout
//!      is a multiple of the underlying scalar (Float32Array, Float64Array,
//!      Uint32Array). The JS side reconstructs `TypedArray` views over those
//!      bytes - no per-element parsing.
//!   3. Sends sparse extras (comments, GPS coordinates, merged_with relations,
//!      closures_with relations) as small `(global_index, value)` lists.
//!
//! The whole struct is encoded with `rmp-serde` (msgpack) and the resulting
//! `Vec<u8>` is returned via `tauri::ipc::Response::new(bytes)` - Tauri
//! passes raw bytes to JS as an `ArrayBuffer`, no JSON parse on either side.

use std::collections::HashMap;

use anyhow::Result;
use chrono::{DateTime, NaiveDate, Utc};
use serde::Serialize;
use serde_bytes::ByteBuf;

use crate::core::loading::{DisplaySettings, LoadProjectFullResult};
use crate::models::{
    ArchivedStationWire, AzimuthReference, ClosureRef, FrozenShotRef, GpsCoordinates, LineId,
    LoopClosureWire, Person, ProjectStats, ProjectWarning, Section, SectionId, ShotId, ShownSlot,
    StationMergeWire, StationRef, SurveyCredit, SurveyDirection, ZeroDatumWire,
};

/// f32 sentinel encoding `None` for nullable numeric fields. `f32::NAN`
/// would also work but `f32::from_bits(0x7FC0_0001)` is a signaling-like
/// quiet NaN that round-trips identically through DataView reads in JS.
/// We just use f32::NAN; both Rust's `f32::NAN` and JS's `NaN` compare
/// false to themselves so the JS side does `Number.isNaN(v) ? null : v`.
fn nan_or(value: Option<f64>) -> f32 {
    value.map(|v| v as f32).unwrap_or(f32::NAN)
}

/// Number of f32 fields per shot in `shots_floats`. Keep this in sync with
/// `pack_shots` and the JS decoder. Order matters: it's the wire format.
pub const SHOT_FLOAT_FIELDS: usize = 12;
/// Per-shot stride in `shots_floats` (in bytes).
pub const SHOT_FLOAT_STRIDE: usize = SHOT_FLOAT_FIELDS * 4;

/// Number of u32 fields per shot in `shots_uints`.
/// Layout: line_id, shot_id, marker_index_or_u32_max.
pub const SHOT_UINT_FIELDS: usize = 3;
pub const SHOT_UINT_STRIDE: usize = SHOT_UINT_FIELDS * 4;

/// Layout of `stations_floats`: x, y, z (Float64). 3 doubles per station.
pub const STATION_FLOAT_FIELDS: usize = 3;
pub const STATION_FLOAT_STRIDE: usize = STATION_FLOAT_FIELDS * 8;

/// Layout of `stations_uints`: line_id, station_index. 2 u32 per station.
pub const STATION_UINT_FIELDS: usize = 2;
pub const STATION_UINT_STRIDE: usize = STATION_UINT_FIELDS * 4;

/// Wire-format version. Bumped if the byte layout changes. The JS decoder
/// rejects mismatches so a stale frontend can't silently misread.
/// Bumped from 1 → 2 to include a `ProjectHeaderBinary.collab` field, which
/// v4 removed again (see below).
/// Bumped from 2 → 3 for two independent layout changes that landed in the
/// same unreleased version, so one bump covers both:
/// - #27: the per-shot flags byte now carries a 2-bit `ShotKind` in bits 0-1
///   instead of a single `is_reference` bit, so a stale frontend would read a
///   Reference (discriminant 2) as "not virtual".
/// - #270: the envelope includes `is_remote`, so the frontend's SpeleoDB
///   read-only gate resolves synchronously with the load instead of defaulting
///   open until `speleodb_link_status` answers.
/// Bumped from 3 → 4 when Ariane collaboration mode was removed: the header
/// no longer carries a `collab` field, so a stale frontend would misread the
/// envelope from that field onwards.
///
/// Bumped 4 → 5 for the #438 north references: the project header gained
/// `default_azimuth_reference` and every line header gained
/// `azimuth_reference`. Both are APPENDED, so a stale frontend reading a
/// msgpack map would simply ignore them - but the line field sits inside the
/// per-line struct that the decoder walks positionally, and a frontend that
/// does not know it exists would render every corrected line uncorrected
/// while believing it had the whole project.
///
/// Bumped 5 → 6 for station names: the envelope gained the sparse
/// `station_names` list. A map field a stale frontend would ignore, but it
/// would then show every imported MNemo station number as missing - the same
/// "believes it has the whole project" case as 4 → 5.
///
/// Bumped 6 → 7 for per-shot survey credit: the line header lost its
/// `surveyor`/`date` (a line keeps none - its shots do), the project header
/// gained one `credit_people` table, every line header its distinct
/// `credits`, and the envelope a `shots_credit` index per shot. A stale
/// frontend would read the line headers positionally wrong and show every
/// shot uncredited.
///
/// Bumped 7 → 8 for station identity: the envelope gained the dense
/// per-station `stations_ids` buffer (u32 LE, the project-unique Station ID)
/// and `station_names` now lists EVERY station (names are required and
/// unique per line). A stale frontend would show no Station ID and treat a
/// station as unnamed.
///
/// Bumped 8 -> 9 by the station-graph switch: `ProjectHeaderBinary` lost
/// `line_offsets` (a stale decoder would iterate a missing key), and
/// `stations_ids` and comments are shared by a junction's slots (names are
/// each slot's line's own). The same unreleased version gained the sparse
/// `station_aliases` list (a junction's retired ids and names, each with the
/// line that knew it by it), which kept and archived stations (plan
/// 2026-11-23, RS 6) replaced, still in that unreleased version, with the
/// sparse `station_archived` (a node's records) and `station_shown` (how a
/// foreign slot or a loop end shows its node) lists; `station_names` and
/// comments are the shown identity's, one per junction.
pub const BINARY_FORMAT_VERSION: u32 = 9;

#[derive(Serialize)]
pub struct LoadProjectFullBinaryResult {
    pub version: u32,
    pub loading_id: u64,
    /// Is this a SpeleoDB project? Mirrors `LoadProjectFullResult::is_remote`
    /// (the same value the backend edit gate was set from), so the frontend can
    /// settle its read-only gate before the project renders (#270).
    pub is_remote: bool,
    pub project_header: ProjectHeaderBinary,

    pub shot_count: u32,
    /// Per-shot f32 fields in fixed order - see SHOT_FLOAT_FIELDS comment.
    /// Order: azimuth_in, azimuth_out, length, depth_in, depth_out,
    ///        pitch_in, pitch_out, left, right, up, down, temperature.
    /// NaN means `None` for the nullable fields.
    pub shots_floats: ByteBuf,
    /// Per-shot u32 fields. Order: line_id, shot_id, marker_or_max
    /// where marker_or_max = u32::MAX when `marker_index` is None.
    pub shots_uints: ByteBuf,
    /// Per-shot flags: bits 0-1 = `ShotKind` discriminant (0 Normal, 1 Jump,
    /// 2 Reference). One byte per shot. Bits 2-7 are reserved.
    pub shots_flags: ByteBuf,
    /// Sparse map of (global_shot_index, comment). global_shot_index is the
    /// row index into the per-shot arrays above (NOT a Shot.id).
    pub shot_comments: Vec<(u32, String)>,
    /// Per-shot u32: the index of the shot's credit in its LINE's
    /// [`LineHeaderBinary::credits`], `u32::MAX` for a shot with none. EMPTY
    /// (zero bytes, not `shot_count * 4`) when no shot of the project carries a
    /// credit, so an uncredited project pays nothing.
    pub shots_credit: ByteBuf,

    pub station_count: u32,
    /// Per-station f64 coordinates: x, y, z (24 bytes per station).
    pub stations_floats: ByteBuf,
    /// Per-station u32 fields: line_id, station_index.
    pub stations_uints: ByteBuf,
    /// Per-station flags: bit 0 = is_zero_datum. One byte per station.
    pub stations_flags: ByteBuf,
    /// Sparse: stations with `gps_coordinates`.
    pub station_gps: Vec<(u32, GpsCoordinates)>,
    /// Sparse: stations with non-empty `merged_with`.
    pub station_merged_with: Vec<(u32, Vec<StationRef>)>,
    /// Sparse: stations with non-empty `closures_with`.
    pub station_closures_with: Vec<(u32, Vec<ClosureRef>)>,
    /// Sparse: stations with non-empty `comment`.
    pub station_comments: Vec<(u32, String)>,
    /// Every station's name, as `(global_station_index, name)`. Dense since
    /// v8 (every station of a normalized project has one); kept in the pair
    /// shape so a station the normalization could not key (no shot uuid)
    /// simply has no entry.
    pub station_names: Vec<(u32, String)>,
    /// Per-station u32 (LE): the project-unique Station ID, in station order
    /// (`station_count * 4` bytes).
    pub stations_ids: ByteBuf,
    /// Sparse: stations whose node keeps records (stations merges archived
    /// in it, RS 3), [`crate::models::Station::archived`]; every slot of
    /// such a junction.
    pub station_archived: Vec<(u32, Vec<ArchivedStationWire>)>,
    /// Sparse: foreign slots and loop ends (RS 6),
    /// [`crate::models::Station::shown`]: the Station ID shown, the home-line
    /// dot and the loop mark.
    pub station_shown: Vec<(u32, ShownSlot)>,

    pub stats: ProjectStats,
    pub warnings: Vec<ProjectWarning>,
    pub display_settings: DisplaySettings,
    pub frozen_shots: Vec<FrozenShotRef>,
}

/// Mirror of `Project` minus `lines[i].shots` and minus `station_offsets`/
/// `station_comments` HashMaps. The shots are in the binary blobs above;
/// the HashMaps are converted to `Vec<(StationRef, ...)>` for msgpack.
#[derive(Serialize)]
pub struct ProjectHeaderBinary {
    pub name: String,
    pub location: Option<String>,
    pub created_at: DateTime<Utc>,
    pub modified_at: DateTime<Utc>,
    pub file_path: Option<String>,
    pub next_line_id: LineId,
    pub next_closure_id: u64,
    /// Line metadata in declaration order. `shot_offset` and `shot_count`
    /// index into the per-shot binary arrays.
    pub lines: Vec<LineHeaderBinary>,
    pub station_merges: Vec<StationMergeWire>,
    pub zero_datums: Vec<ZeroDatumWire>,
    pub loop_closures: Vec<LoopClosureWire>,
    pub station_offsets: Vec<(StationRef, (f64, f64, f64))>,
    pub station_comments_map: Vec<(StationRef, String)>,
    pub imported_file_hashes: Vec<String>,
    pub imported_line_hashes: Vec<String>,
    /// Per-project validation thresholds (#57), so binary-loaded projects keep
    /// their own config instead of falling back to the global defaults.
    pub validation: crate::config::ValidationConfig,
    /// Entrance elevation (#431), so binary-loaded projects carry it too.
    pub surface_elevation: Option<f64>,
    /// The project-level north reference a line inherits when it declares
    /// none (#438). Without it a binary load resolved every inheriting line
    /// to "nothing recorded" and drew the survey uncorrected - the JSON path
    /// has carried it since the field existed.
    pub default_azimuth_reference: Option<AzimuthReference>,
    /// Every distinct person any shot credits, once: the table the lines'
    /// [`CreditBinary`] lists index into.
    pub credit_people: Vec<Person>,
    /// The Sections (#327), in panel order, and the next id, as the JSON
    /// path's `Project` carries them. Additive: absent reads as none.
    pub cave_sections: Vec<Section>,
    pub next_cave_section_id: SectionId,
}

/// One distinct survey credit of a line, its people as indices into
/// [`ProjectHeaderBinary::credit_people`].
#[derive(Serialize)]
pub struct CreditBinary {
    pub surveyors: Vec<u32>,
    pub explorers: Vec<u32>,
    pub date: Option<NaiveDate>,
}

#[derive(Serialize)]
pub struct LineHeaderBinary {
    pub id: LineId,
    pub name: Option<String>,
    pub color: String,
    pub direction: SurveyDirection,
    pub quality: f64,
    pub shot_offset: u32,
    pub shot_count: u32,
    pub next_shot_id: ShotId,
    /// This line's own north reference (#438); `None` inherits
    /// [`ProjectHeaderBinary::default_azimuth_reference`].
    pub azimuth_reference: Option<AzimuthReference>,
    /// The line's distinct shot credits, indexed by
    /// [`LoadProjectFullBinaryResult::shots_credit`].
    pub credits: Vec<CreditBinary>,
    /// The Section (#327) the line belongs to; `None` is ungrouped. Additive:
    /// a decoder that predates it reads every line ungrouped.
    pub cave_section_id: Option<SectionId>,
}

/// Interns people project-wide and credits per line for the envelope.
#[derive(Default)]
struct CreditTable {
    people: Vec<Person>,
    person_index: HashMap<Person, u32>,
}

impl CreditTable {
    fn person(&mut self, person: &Person) -> u32 {
        if let Some(index) = self.person_index.get(person) {
            return *index;
        }
        let index = u32::try_from(self.people.len()).unwrap_or(u32::MAX);
        self.people.push(person.clone());
        self.person_index.insert(person.clone(), index);
        index
    }

    fn credit(&mut self, credit: &SurveyCredit) -> CreditBinary {
        CreditBinary {
            surveyors: credit.surveyors.iter().map(|p| self.person(p)).collect(),
            explorers: credit.explorers.iter().map(|p| self.person(p)).collect(),
            date: credit.date,
        }
    }
}

/// A line keeps its shot credits alive during packing. Hash a shared team by
/// value only once, while still merging equal teams from separate allocations.
#[derive(Default)]
struct LineCredits<'a> {
    by_address: HashMap<*const SurveyCredit, u32>,
    by_value: HashMap<&'a SurveyCredit, u32>,
    entries: Vec<CreditBinary>,
}

impl<'a> LineCredits<'a> {
    fn index(&mut self, credit: &'a SurveyCredit, table: &mut CreditTable) -> u32 {
        *self
            .by_address
            .entry(std::ptr::from_ref(credit))
            .or_insert_with(|| {
                *self.by_value.entry(credit).or_insert_with(|| {
                    let index = u32::try_from(self.entries.len()).unwrap_or(u32::MAX);
                    self.entries.push(table.credit(credit));
                    index
                })
            })
    }
}

/// Accumulates packed per-shot binary columns in wire order.
struct ShotPacker {
    shot_count: usize,
    floats: Vec<u8>,
    uints: Vec<u8>,
    flags: Vec<u8>,
    comments: Vec<(u32, String)>,
    credit_table: CreditTable,
    credits: Vec<u8>,
    any_credit: bool,
    cursor: u32,
}

impl ShotPacker {
    fn with_capacity(shot_count: usize) -> Self {
        Self {
            shot_count,
            floats: Vec::with_capacity(shot_count * SHOT_FLOAT_STRIDE),
            uints: Vec::with_capacity(shot_count * SHOT_UINT_STRIDE),
            flags: Vec::with_capacity(shot_count),
            comments: Vec::new(),
            credit_table: CreditTable::default(),
            // Allocated lazily on the first credited shot so uncredited surveys
            // skip allocating and zeroing 4 bytes per shot.
            credits: Vec::new(),
            any_credit: false,
            cursor: 0,
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors the fixed binary wire shot columns without allocating an intermediate Shot"
    )]
    fn push_shot<'a>(
        &mut self,
        line_id: LineId,
        shot_id: ShotId,
        azimuth_in: f64,
        azimuth_out: f64,
        length: f64,
        depth_in: f64,
        depth_out: f64,
        pitch_in: Option<f64>,
        pitch_out: Option<f64>,
        left: Option<f64>,
        right: Option<f64>,
        up: Option<f64>,
        down: Option<f64>,
        temperature: Option<f64>,
        marker_index: Option<u32>,
        kind_u8: u8,
        comment: Option<&str>,
        credit: Option<&'a SurveyCredit>,
        line_credits: &mut LineCredits<'a>,
    ) {
        match credit.filter(|c| !c.is_empty()) {
            Some(credit) => {
                if !self.any_credit {
                    self.any_credit = true;
                    self.credits.reserve_exact(self.shot_count * 4);
                    let prior = self.cursor as usize;
                    self.credits.resize(prior * 4, 0xFF);
                }
                let index = line_credits.index(credit, &mut self.credit_table);
                self.credits.extend_from_slice(&index.to_le_bytes());
            }
            None => {
                if self.any_credit {
                    self.credits.extend_from_slice(&u32::MAX.to_le_bytes());
                }
            }
        }

        // PRECISION: shot fields are stored as f64 in memory and emitted as
        // f32 on the wire to halve the shot-floats buffer (48 vs 96 bytes/shot).
        let floats: [f32; SHOT_FLOAT_FIELDS] = [
            azimuth_in as f32,
            azimuth_out as f32,
            length as f32,
            depth_in as f32,
            depth_out as f32,
            nan_or(pitch_in),
            nan_or(pitch_out),
            nan_or(left),
            nan_or(right),
            nan_or(up),
            nan_or(down),
            nan_or(temperature),
        ];
        let mut float_bytes = [0u8; SHOT_FLOAT_STRIDE];
        for (i, v) in floats.iter().enumerate() {
            float_bytes[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        self.floats.extend_from_slice(&float_bytes);

        let marker = marker_index.unwrap_or(u32::MAX);
        let mut uint_bytes = [0u8; SHOT_UINT_STRIDE];
        uint_bytes[0..4].copy_from_slice(&line_id.to_le_bytes());
        uint_bytes[4..8].copy_from_slice(&shot_id.to_le_bytes());
        uint_bytes[8..12].copy_from_slice(&marker.to_le_bytes());
        self.uints.extend_from_slice(&uint_bytes);

        self.flags.push(kind_u8);
        if let Some(comment) = comment.filter(|c| !c.is_empty()) {
            self.comments.push((self.cursor, comment.to_owned()));
        }
        self.cursor += 1;
    }

    fn finish_credits(&mut self) {
        if !self.any_credit {
            self.credits.clear();
        }
    }
}

/// Accumulates packed per-station binary columns in wire order.
struct StationPacker {
    count: usize,
    floats: Vec<u8>,
    uints: Vec<u8>,
    flags: Vec<u8>,
    gps: Vec<(u32, GpsCoordinates)>,
    merged_with: Vec<(u32, Vec<StationRef>)>,
    closures_with: Vec<(u32, Vec<ClosureRef>)>,
    comments: Vec<(u32, String)>,
    names: Vec<(u32, String)>,
    ids: Vec<u8>,
    archived: Vec<(u32, Vec<ArchivedStationWire>)>,
    shown: Vec<(u32, ShownSlot)>,
}

impl StationPacker {
    fn with_capacity(station_count: usize) -> Self {
        Self {
            count: 0,
            floats: Vec::with_capacity(station_count * STATION_FLOAT_STRIDE),
            uints: Vec::with_capacity(station_count * STATION_UINT_STRIDE),
            flags: Vec::with_capacity(station_count),
            gps: Vec::new(),
            merged_with: Vec::new(),
            closures_with: Vec::new(),
            comments: Vec::new(),
            names: Vec::with_capacity(station_count),
            ids: Vec::with_capacity(station_count * 4),
            archived: Vec::new(),
            shown: Vec::new(),
        }
    }

    fn push(&mut self, idx: usize, station: crate::models::Station) {
        let idx_u32 = idx as u32;
        let mut float_bytes = [0u8; STATION_FLOAT_STRIDE];
        float_bytes[0..8].copy_from_slice(&station.coordinates.x.to_le_bytes());
        float_bytes[8..16].copy_from_slice(&station.coordinates.y.to_le_bytes());
        float_bytes[16..24].copy_from_slice(&station.coordinates.z.to_le_bytes());
        self.floats.extend_from_slice(&float_bytes);

        let mut uint_bytes = [0u8; STATION_UINT_STRIDE];
        uint_bytes[0..4].copy_from_slice(&station.station_ref.line_id.to_le_bytes());
        uint_bytes[4..8].copy_from_slice(&station.station_ref.station_index.to_le_bytes());
        self.uints.extend_from_slice(&uint_bytes);

        self.flags.push(u8::from(station.is_zero_datum));
        if let Some(gps) = station.gps_coordinates {
            self.gps.push((idx_u32, gps));
        }
        if !station.merged_with.is_empty() {
            self.merged_with.push((idx_u32, station.merged_with));
        }
        if let Some(closures) = station.closures_with.filter(|c| !c.is_empty()) {
            self.closures_with.push((idx_u32, closures));
        }
        if let Some(comment) = station.comment.filter(|c| !c.is_empty()) {
            self.comments.push((idx_u32, comment));
        }
        self.ids.extend_from_slice(&station.id.to_le_bytes());
        if !station.name.is_empty() {
            self.names.push((idx_u32, station.name));
        }
        if let Some(records) = station.archived.filter(|a| !a.is_empty()) {
            self.archived.push((idx_u32, records));
        }
        if let Some(shown) = station.shown {
            self.shown.push((idx_u32, shown));
        }
        self.count += 1;
    }
}

/// Msgpack-encode a packed binary envelope (runs outside the project mutex).
pub fn encode_envelope(result: &LoadProjectFullBinaryResult) -> Result<Vec<u8>> {
    let start = std::time::Instant::now();
    let bytes = rmp_serde::to_vec_named(result)
        .map_err(|e| anyhow::anyhow!("msgpack encode of binary state: {e}"))?;
    tracing::debug!(
        shots = result.shot_count,
        stations = result.station_count,
        bytes = bytes.len(),
        msgpack_ms = start.elapsed().as_millis() as u64,
        "binary state msgpack encode"
    );
    Ok(bytes)
}

/// Convenience/test wrapper over [`pack_from_project_precomputed`] that computes
/// alignment, frozen shots, and penetration on the fly and packs a live
/// [`crate::models::survey::Project`] into the binary refresh envelope.
pub fn pack_from_project(
    project: &crate::models::survey::Project,
    raw: &crate::models::survey::RawPositions,
    include_reference_legs: bool,
    warnings: Vec<ProjectWarning>,
) -> LoadProjectFullBinaryResult {
    pack_from_project_with_meta(
        project,
        raw,
        include_reference_legs,
        warnings,
        0,
        DisplaySettings::default(),
        false,
    )
}

/// Convenience/test wrapper over [`pack_from_project_precomputed`] that computes
/// alignment, frozen shots, and penetration on the fly with explicit load
/// metadata (`loading_id`, `display_settings`, `is_remote`). Production load and
/// refresh call [`pack_from_project_precomputed`] directly with cached views.
pub fn pack_from_project_with_meta(
    project: &crate::models::survey::Project,
    raw: &crate::models::survey::RawPositions,
    include_reference_legs: bool,
    warnings: Vec<ProjectWarning>,
    loading_id: u64,
    display_settings: DisplaySettings,
    is_remote: bool,
) -> LoadProjectFullBinaryResult {
    let aligned = project.closure_alignment(raw);
    let frozen_shots = project.frozen_shots(&aligned);
    let penetration_distance = project.penetration(include_reference_legs);
    pack_from_project_precomputed(
        project,
        raw,
        &aligned,
        frozen_shots,
        penetration_distance,
        warnings,
        loading_id,
        display_settings,
        is_remote,
    )
}

/// [`pack_from_project_with_meta`] reusing memoised closure alignment, frozen
/// shots and penetration distance so refreshes avoid recomputing geometry-only
/// graph walks.
#[expect(
    clippy::too_many_arguments,
    reason = "packs precomputed refresh artifacts alongside explicit load envelope metadata"
)]
pub fn pack_from_project_precomputed(
    project: &crate::models::survey::Project,
    raw: &crate::models::survey::RawPositions,
    aligned: &[bool],
    frozen_shots: Vec<FrozenShotRef>,
    penetration_distance: f64,
    warnings: Vec<ProjectWarning>,
    loading_id: u64,
    display_settings: DisplaySettings,
    is_remote: bool,
) -> LoadProjectFullBinaryResult {
    let shot_count: usize = project.lines().iter().map(|line| line.shots.len()).sum();
    let mut shot_packer = ShotPacker::with_capacity(shot_count);
    let mut lines_meta: Vec<LineHeaderBinary> = Vec::with_capacity(project.lines().len());

    for line in project.lines() {
        let shot_offset = shot_packer.cursor;
        let line_shot_count = line.shots.len() as u32;
        let mut credits = LineCredits::default();
        for shot in &line.shots {
            shot_packer.push_shot(
                line.id,
                shot.id,
                shot.azimuth_in,
                shot.azimuth_out,
                shot.length,
                shot.depth_in,
                shot.depth_out,
                shot.pitch_in,
                shot.pitch_out,
                shot.left,
                shot.right,
                shot.up,
                shot.down,
                shot.temperature,
                shot.marker_index,
                shot.kind.as_u8(),
                shot.comment.as_deref(),
                shot.credit.as_deref(),
                &mut credits,
            );
        }
        lines_meta.push(LineHeaderBinary {
            id: line.id,
            name: line.name.clone(),
            color: line.color.clone(),
            direction: line.direction,
            quality: line.quality,
            shot_offset,
            shot_count: line_shot_count,
            next_shot_id: line.next_shot_id,
            azimuth_reference: line.azimuth_reference,
            credits: credits.entries,
            cave_section_id: line.section_id,
        });
    }
    shot_packer.finish_credits();

    let mut station_packer = StationPacker::with_capacity(project.slot_count());
    project.visit_stations_wire(raw, |idx, station| station_packer.push(idx, station));

    let stats = project
        .survey_stats_with_penetration(raw, penetration_distance)
        .to_project_stats();

    let project_header = ProjectHeaderBinary {
        name: project.name.clone(),
        location: project.location.clone(),
        created_at: project.created_at,
        modified_at: project.modified_at,
        file_path: project
            .file_path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        next_line_id: project.next_line_id(),
        next_closure_id: project.counters.next_closure_id,
        lines: lines_meta,
        station_merges: project.station_merges_wire(),
        zero_datums: project.zero_datums_wire_with(raw),
        loop_closures: project.loop_closures_wire(raw, aligned),
        // Neither field is read by the frontend decoder (per-slot comments
        // ride `station_comments`), so binary load and refresh skip scanning for them.
        station_offsets: Vec::new(),
        station_comments_map: Vec::new(),
        imported_file_hashes: project.imported_file_hashes.clone(),
        imported_line_hashes: project.imported_line_hashes.clone(),
        validation: project.settings.validation.clone(),
        surface_elevation: project.settings.surface_elevation,
        default_azimuth_reference: project.settings.default_azimuth_reference,
        credit_people: shot_packer.credit_table.people,
        cave_sections: project.sections.clone(),
        next_cave_section_id: project.counters.next_section_id,
    };

    LoadProjectFullBinaryResult {
        version: BINARY_FORMAT_VERSION,
        loading_id,
        is_remote,
        project_header,
        shot_count: shot_count as u32,
        shots_floats: ByteBuf::from(shot_packer.floats),
        shots_uints: ByteBuf::from(shot_packer.uints),
        shots_flags: ByteBuf::from(shot_packer.flags),
        shot_comments: shot_packer.comments,
        shots_credit: ByteBuf::from(shot_packer.credits),
        station_count: station_packer.count as u32,
        stations_floats: ByteBuf::from(station_packer.floats),
        stations_uints: ByteBuf::from(station_packer.uints),
        stations_flags: ByteBuf::from(station_packer.flags),
        station_gps: station_packer.gps,
        station_merged_with: station_packer.merged_with,
        station_closures_with: station_packer.closures_with,
        station_comments: station_packer.comments,
        station_names: station_packer.names,
        stations_ids: ByteBuf::from(station_packer.ids),
        station_archived: station_packer.archived,
        station_shown: station_packer.shown,
        stats,
        warnings,
        display_settings,
        frozen_shots,
    }
}

/// Convert a `LoadProjectFullResult` into the binary-friendly layout.
/// All bulk fields are written as packed little-endian bytes; the rest is
/// passed through into the msgpack envelope.
pub fn encode(result: LoadProjectFullResult) -> Result<Vec<u8>> {
    let start = std::time::Instant::now();
    let LoadProjectFullResult {
        loading_id,
        project,
        stations,
        stats,
        warnings,
        display_settings,
        is_remote,
        envelope_extra,
    } = result;
    let crate::core::loading::EnvelopeExtra {
        frozen_shots,
        station_offsets,
        station_comments_map,
    } = envelope_extra;

    let shot_count: usize = project.lines.iter().map(|s| s.shots.len()).sum();
    let mut shot_packer = ShotPacker::with_capacity(shot_count);
    let mut lines_meta: Vec<LineHeaderBinary> = Vec::with_capacity(project.lines.len());

    for line in &project.lines {
        let shot_offset = shot_packer.cursor;
        let line_shot_count = line.shots.len() as u32;
        let mut credits = LineCredits::default();
        for shot in &line.shots {
            shot_packer.push_shot(
                line.id,
                shot.id,
                shot.azimuth_in,
                shot.azimuth_out,
                shot.length,
                shot.depth_in,
                shot.depth_out,
                shot.pitch_in,
                shot.pitch_out,
                shot.left,
                shot.right,
                shot.up,
                shot.down,
                shot.temperature,
                shot.marker_index,
                shot.kind.as_u8(),
                shot.comment.as_deref(),
                shot.credit.as_deref(),
                &mut credits,
            );
        }
        lines_meta.push(LineHeaderBinary {
            id: line.id,
            name: line.name.clone(),
            color: line.color.clone(),
            direction: line.direction,
            quality: line.quality,
            shot_offset,
            shot_count: line_shot_count,
            next_shot_id: line.next_shot_id,
            azimuth_reference: line.azimuth_reference,
            credits: credits.entries,
            cave_section_id: line.section_id,
        });
    }
    shot_packer.finish_credits();

    let mut station_packer = StationPacker::with_capacity(stations.len());
    for (idx, station) in stations.into_iter().enumerate() {
        station_packer.push(idx, station);
    }

    let project_header = ProjectHeaderBinary {
        name: project.name,
        location: project.location,
        created_at: project.created_at,
        modified_at: project.modified_at,
        file_path: project.file_path,
        next_line_id: project.next_line_id,
        next_closure_id: project.next_closure_id,
        lines: lines_meta,
        station_merges: project.station_merges,
        zero_datums: project.zero_datums,
        loop_closures: project.loop_closures,
        station_offsets,
        station_comments_map,
        imported_file_hashes: project.imported_file_hashes,
        imported_line_hashes: project.imported_line_hashes,
        validation: project.validation,
        surface_elevation: project.surface_elevation,
        default_azimuth_reference: project.default_azimuth_reference,
        credit_people: shot_packer.credit_table.people,
        cave_sections: project.cave_sections,
        next_cave_section_id: project.next_cave_section_id,
    };

    let result = LoadProjectFullBinaryResult {
        version: BINARY_FORMAT_VERSION,
        loading_id,
        is_remote,
        project_header,
        shot_count: shot_count as u32,
        shots_floats: ByteBuf::from(shot_packer.floats),
        shots_uints: ByteBuf::from(shot_packer.uints),
        shots_flags: ByteBuf::from(shot_packer.flags),
        shot_comments: shot_packer.comments,
        shots_credit: ByteBuf::from(shot_packer.credits),
        station_count: station_packer.count as u32,
        stations_floats: ByteBuf::from(station_packer.floats),
        stations_uints: ByteBuf::from(station_packer.uints),
        stations_flags: ByteBuf::from(station_packer.flags),
        station_gps: station_packer.gps,
        station_merged_with: station_packer.merged_with,
        station_closures_with: station_packer.closures_with,
        station_comments: station_packer.comments,
        station_names: station_packer.names,
        stations_ids: ByteBuf::from(station_packer.ids),
        station_archived: station_packer.archived,
        station_shown: station_packer.shown,
        stats,
        warnings,
        display_settings,
        frozen_shots,
    };

    let t_pack = start.elapsed();
    let bytes = encode_envelope(&result)?;
    let t_total = start.elapsed();
    tracing::debug!(
        shots = shot_count,
        stations = station_packer.count,
        bytes = bytes.len(),
        pack_ms = t_pack.as_millis() as u64,
        msgpack_ms = (t_total - t_pack).as_millis() as u64,
        total_ms = t_total.as_millis() as u64,
        "load_project_full_binary encode"
    );
    Ok(bytes)
}

#[cfg(test)]
#[expect(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::core::loading::DisplaySettings;
    use crate::models::survey::{LineMeta, Project, StartAt};
    use crate::models::{ShotData, ShotKind};
    use serde::Deserialize;

    /// Mirror of `LoadProjectFullBinaryResult` for decoding inside tests.
    /// Keeping it in this file (rather than exposing public `Deserialize`)
    /// matches the role: the encoder writes; the JS decoder reads. This
    /// shadow type lets us round-trip in Rust without changing the public
    /// API.
    #[derive(Deserialize)]
    struct DecodedResult {
        version: u32,
        loading_id: u64,
        project_header: DecodedHeader,
        shot_count: u32,
        shots_floats: ByteBuf,
        shots_uints: ByteBuf,
        shots_flags: ByteBuf,
        shot_comments: Vec<(u32, String)>,
        #[serde(default)]
        shots_credit: ByteBuf,
        station_count: u32,
        stations_floats: ByteBuf,
        stations_uints: ByteBuf,
        stations_flags: ByteBuf,
        station_merged_with: Vec<(u32, Vec<StationRef>)>,
        station_names: Vec<(u32, String)>,
        stations_ids: ByteBuf,
        station_archived: Vec<(u32, Vec<ArchivedStationWire>)>,
        station_shown: Vec<(u32, ShownSlot)>,
    }
    #[derive(Deserialize)]
    struct DecodedHeader {
        name: String,
        lines: Vec<DecodedLine>,
        default_azimuth_reference: Option<AzimuthReference>,
        #[serde(default)]
        credit_people: Vec<Person>,
    }
    #[derive(Deserialize)]
    struct DecodedLine {
        id: LineId,
        shot_offset: u32,
        shot_count: u32,
        azimuth_reference: Option<AzimuthReference>,
        #[serde(default)]
        credits: Vec<DecodedCredit>,
    }
    #[derive(Deserialize)]
    struct DecodedCredit {
        surveyors: Vec<u32>,
        explorers: Vec<u32>,
        date: Option<NaiveDate>,
    }

    fn shot(azimuth: f64, length: f64, depth_in: f64, depth_out: f64) -> ShotData {
        ShotData {
            azimuth_in: azimuth,
            azimuth_out: azimuth,
            length,
            depth_in,
            depth_out,
            ..ShotData::default()
        }
    }

    fn meta(name: &str, color: &str) -> LineMeta {
        LineMeta {
            name: Some(name.to_string()),
            color: color.to_string(),
            ..LineMeta::default()
        }
    }

    /// A line of `shots` on a fresh station, its piece placed at the origin.
    fn add_free_line(project: &mut Project, meta: LineMeta, shots: Vec<ShotData>) -> LineId {
        let line = project.add_line(meta, StartAt::New, shots).unwrap();
        let start = project.line(line).unwrap().start;
        project.set_placement(start, 0.0, 0.0).unwrap();
        line
    }

    /// The envelope of `project` as a load builds it (raw layout, wire
    /// stations), loading id `loading_id`.
    fn result_for(project: &Project, loading_id: u64) -> LoadProjectFullResult {
        assert!(project.validate().is_empty(), "{:?}", project.validate());
        let raw = project.raw_positions();
        LoadProjectFullResult::from_envelope(
            loading_id,
            project.load_envelope_input_with(&raw, false),
            Vec::new(),
            DisplaySettings::default(),
            false,
        )
    }

    fn decode(project: &Project) -> DecodedResult {
        rmp_serde::from_slice(&encode(result_for(project, 1)).unwrap()).unwrap()
    }

    fn u32s(bytes: &[u8]) -> Vec<u32> {
        bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()
    }

    #[test]
    fn round_trip_two_lines() {
        let mut project = Project::new("test", None);
        add_free_line(
            &mut project,
            meta("A", "#ff0000"),
            vec![shot(0.0, 10.0, 0.0, -1.0), shot(90.0, 5.0, -1.0, -2.0)],
        );
        add_free_line(
            &mut project,
            meta("B", "#00ff00"),
            vec![shot(45.0, 7.0, 0.0, -0.5)],
        );

        let bytes = encode(result_for(&project, 42)).unwrap();
        let decoded: DecodedResult = rmp_serde::from_slice(&bytes).unwrap();

        assert_eq!(decoded.version, BINARY_FORMAT_VERSION);
        assert_eq!(decoded.version, 9, "the station-graph envelope (W9)");
        assert_eq!(decoded.loading_id, 42);
        assert_eq!(decoded.project_header.name, "test");
        assert_eq!(decoded.project_header.lines.len(), 2);
        assert_eq!(decoded.shot_count, 3);
        assert_eq!(decoded.shots_floats.len(), 3 * SHOT_FLOAT_STRIDE);
        assert_eq!(decoded.shots_uints.len(), 3 * SHOT_UINT_STRIDE);
        assert_eq!(decoded.shots_flags.len(), 3);
        assert_eq!(decoded.station_count, 5, "one entry per slot");
        assert_eq!(decoded.stations_floats.len(), 5 * STATION_FLOAT_STRIDE);
        assert_eq!(decoded.stations_uints.len(), 5 * STATION_UINT_STRIDE);
        assert_eq!(decoded.stations_flags.len(), 5);
        assert!(decoded.shot_comments.is_empty());

        // Line offsets index into the flat shots array.
        let (a, b) = (project.lines()[0].id, project.lines()[1].id);
        assert_eq!(decoded.project_header.lines[0].id, a);
        assert_eq!(decoded.project_header.lines[0].shot_offset, 0);
        assert_eq!(decoded.project_header.lines[0].shot_count, 2);
        assert_eq!(decoded.project_header.lines[1].id, b);
        assert_eq!(decoded.project_header.lines[1].shot_offset, 2);
        assert_eq!(decoded.project_header.lines[1].shot_count, 1);

        // A known float at a known offset: line A, shot index 1 (azimuth 90,
        // length 5), at byte offset 1 * SHOT_FLOAT_STRIDE of shots_floats.
        let base = SHOT_FLOAT_STRIDE;
        let azimuth_in_bytes: [u8; 4] = decoded.shots_floats[base..base + 4].try_into().unwrap();
        assert!((f32::from_le_bytes(azimuth_in_bytes) - 90.0).abs() < 1e-3);

        // The second station of line A sits due north of the origin, at the
        // first shot's horizontal length (10 m slope, 1 m of depth change).
        let at = STATION_FLOAT_STRIDE;
        let y: [u8; 8] = decoded.stations_floats[at + 8..at + 16].try_into().unwrap();
        assert!((f64::from_le_bytes(y) - 99.0_f64.sqrt()).abs() < 1e-9);
    }

    /// The envelope drops `line_offsets` (W9): the station graph derives
    /// every position, so the header has no such member.
    #[test]
    fn the_header_carries_no_line_offsets() {
        let mut project = Project::new("w9", None);
        add_free_line(
            &mut project,
            meta("A", "#ff0000"),
            vec![shot(0.0, 1.0, 0.0, 0.0)],
        );

        #[derive(Deserialize)]
        struct HeaderOnly {
            project_header: serde_json::Value,
        }
        let decoded: HeaderOnly =
            rmp_serde::from_slice(&encode(result_for(&project, 1)).unwrap()).unwrap();

        assert!(decoded.project_header.get("line_offsets").is_none());
        assert!(decoded.project_header.get("lines").is_some());
    }

    /// A junction is one station on two lines: both of its slots carry the
    /// same Station ID and name, and each lists the other as merged with it.
    #[test]
    fn a_junction_sends_one_station_id_on_both_slots() {
        let mut project = Project::new("junction", None);
        let main = add_free_line(
            &mut project,
            meta("Main", "#ff0000"),
            vec![shot(0.0, 4.0, 0.0, 0.0), shot(0.0, 4.0, 0.0, 0.0)],
        );
        let junction = project.line(main).unwrap().station(1).unwrap();
        project
            .add_line(
                meta("Side", "#00ff00"),
                StartAt::Station(junction),
                vec![shot(90.0, 3.0, 0.0, 0.0)],
            )
            .unwrap();

        let decoded = decode(&project);

        assert_eq!(decoded.station_count, 5);
        let ids = u32s(&decoded.stations_ids);
        // Slots in line order: Main 0, 1 (junction), 2; Side 0 (junction), 1.
        assert_eq!(ids[1], junction);
        assert_eq!(ids[3], junction);
        assert_eq!(
            ids.iter().filter(|id| **id == junction).count(),
            2,
            "{ids:?}"
        );
        let names: std::collections::BTreeMap<u32, &str> = decoded
            .station_names
            .iter()
            .map(|(i, n)| (*i, n.as_str()))
            .collect();
        assert_eq!(names.get(&1), names.get(&3), "one name for the junction");
        let merged: Vec<u32> = decoded
            .station_merged_with
            .iter()
            .map(|(i, _)| *i)
            .collect();
        assert_eq!(merged, [1, 3]);
    }

    /// A merged station's archived records ride the envelope on every slot of
    /// it, so a binary load shows them like a JSON refresh does; every slot
    /// shows the kept name (RS 4.1), and the slot of the line whose own
    /// station was archived is foreign (RS 6): it shows the kept Station ID
    /// with the kept station's home-line dot.
    #[test]
    fn a_junctions_records_ride_every_slot() {
        let mut project = Project::new("aliases", None);
        let main = add_free_line(
            &mut project,
            meta("Main", "#ff0000"),
            vec![shot(0.0, 4.0, 0.0, 0.0), shot(0.0, 4.0, 0.0, 0.0)],
        );
        let side = add_free_line(
            &mut project,
            meta("Side", "#00ff00"),
            vec![shot(90.0, 3.0, 0.0, 0.0)],
        );
        let junction = project.line(main).unwrap().station(1).unwrap();
        let side_start = project.line(side).unwrap().start;
        let merged = project
            .merge_keeping_stationary(junction, side_start)
            .unwrap()
            .value;
        let retired_on_main = merged.archived == junction;
        let retired_name = if retired_on_main { "1" } else { "0" }.to_string();
        let retired_line = if retired_on_main { main } else { side };
        let kept_line = if retired_on_main { side } else { main };

        let decoded = decode(&project);

        let expected = vec![ArchivedStationWire {
            id: merged.archived,
            name: retired_name,
            comment: None,
            into: None,
            lines: vec![retired_line],
        }];
        // Slots in line order: Main 0, 1 (junction), 2; Side 0 (junction), 1.
        assert_eq!(
            decoded.station_archived,
            vec![(1, expected.clone()), (3, expected)]
        );
        let foreign_slot = if retired_on_main { 1 } else { 3 };
        assert_eq!(
            decoded.station_shown,
            vec![(
                foreign_slot,
                ShownSlot {
                    id: merged.kept,
                    home_line: Some(kept_line),
                    foreign: true,
                    loop_end: false,
                    loop_closure: None,
                }
            )]
        );
        // Every slot shows the kept station's name.
        let kept_name = if retired_on_main { "0" } else { "1" };
        let names: std::collections::BTreeMap<u32, String> =
            decoded.station_names.into_iter().collect();
        assert_eq!(
            (names[&1].as_str(), names[&3].as_str()),
            (kept_name, kept_name)
        );
    }

    #[test]
    fn packing_caches_shared_team_addresses_and_merges_equal_values() {
        let team = SurveyCredit {
            surveyors: (0..512)
                .map(|i| Person::named(&format!("Diver {i}")).unwrap())
                .collect(),
            ..Default::default()
        };
        let copy = team.clone();
        let mut table = CreditTable::default();
        let mut line = LineCredits::default();
        for _ in 0..99_998 {
            assert_eq!(line.index(&team, &mut table), 0);
        }
        assert_eq!(line.index(&copy, &mut table), 0);
        assert_eq!(line.by_address.len(), 2);
        assert_eq!(line.entries.len(), 1);
        assert_eq!(table.people.len(), 512);
    }

    #[test]
    fn credit_rides_as_one_people_table_and_per_line_indices() {
        let person = |n: &str| Person::named(n).unwrap();
        let day = NaiveDate::from_ymd_opt(2024, 2, 3);
        let ann_bo = std::sync::Arc::new(SurveyCredit {
            surveyors: vec![person("Ann"), person("Bo")],
            explorers: vec![person("Ex")],
            date: day,
        });
        let bo = std::sync::Arc::new(SurveyCredit {
            surveyors: vec![person("Bo")],
            explorers: Vec::new(),
            date: None,
        });
        let credited = |credit: Option<&std::sync::Arc<SurveyCredit>>| ShotData {
            length: 1.0,
            credit: credit.cloned(),
            ..ShotData::default()
        };
        let mut project = Project::new("credit", None);
        add_free_line(
            &mut project,
            meta("A", "#ff0000"),
            vec![
                credited(Some(&ann_bo)),
                credited(None),
                credited(Some(&ann_bo)),
                credited(Some(&bo)),
            ],
        );
        add_free_line(
            &mut project,
            meta("B", "#00ff00"),
            vec![credited(Some(&bo))],
        );

        let decoded = decode(&project);

        let names: Vec<&str> = decoded
            .project_header
            .credit_people
            .iter()
            .map(|p| p.name.as_str())
            .collect();
        // Each person once, project-wide, in first-appearance order.
        assert_eq!(names, ["Ann", "Bo", "Ex"]);
        // Line A: two distinct credits; line B its own list.
        assert_eq!(u32s(&decoded.shots_credit), [0, u32::MAX, 0, 1, 0]);
        let a = &decoded.project_header.lines[0].credits;
        assert_eq!(a.len(), 2);
        assert_eq!(
            (a[0].surveyors.as_slice(), a[0].explorers.as_slice()),
            (&[0, 1][..], &[2][..])
        );
        assert_eq!(a[0].date, day);
        assert_eq!(a[1].surveyors, [1]);
        let b = &decoded.project_header.lines[1].credits;
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].surveyors, [1]);
    }

    #[test]
    fn an_uncredited_project_sends_no_credit_bytes() {
        let mut project = Project::new("bare", None);
        add_free_line(
            &mut project,
            meta("A", "#ff0000"),
            vec![shot(0.0, 1.0, 0.0, 0.0), shot(0.0, 1.0, 0.0, 0.0)],
        );

        let decoded = decode(&project);

        assert!(decoded.shots_credit.is_empty());
        assert!(decoded.project_header.credit_people.is_empty());
        assert!(decoded.project_header.lines[0].credits.is_empty());
    }

    #[test]
    fn nan_round_trips_for_optional_fields() {
        let mut project = Project::new("t", None);
        add_free_line(
            &mut project,
            meta("S", "#abcdef"),
            vec![ShotData {
                length: 1.0,
                pitch_in: Some(10.0),
                left: Some(0.5),
                comment: Some("hello".to_string()),
                kind: ShotKind::Reference,
                marker_index: Some(7),
                ..ShotData::default()
            }],
        );

        let decoded = decode(&project);

        assert_eq!(decoded.shot_count, 1);
        let bytes_at =
            |i: usize| -> [u8; 4] { decoded.shots_floats[i * 4..i * 4 + 4].try_into().unwrap() };
        let pitch_in = f32::from_le_bytes(bytes_at(5));
        let pitch_out = f32::from_le_bytes(bytes_at(6));
        assert!((pitch_in - 10.0).abs() < 1e-3);
        assert!(pitch_out.is_nan(), "pitch_out should be NaN for None");
        assert!((f32::from_le_bytes(bytes_at(7)) - 0.5).abs() < 1e-6, "left");
        assert!(f32::from_le_bytes(bytes_at(8)).is_nan(), "right");

        // Shot kind occupies bits 0-1 of the flags byte (#27).
        assert_eq!(
            ShotKind::from_u8(decoded.shots_flags[0] & 0b11),
            ShotKind::Reference
        );

        // Comment carried over.
        assert_eq!(decoded.shot_comments, [(0u32, "hello".to_string())]);

        // marker_index encoded as u32 (third uint slot).
        assert_eq!(u32s(&decoded.shots_uints)[2], 7);
    }

    /// #438: the binary envelope carries BOTH halves of the north reference.
    ///
    /// It used to stop at `surface_elevation`, so a binary load - the fast path
    /// every real open takes - silently dropped the project default and every
    /// line's own, and the survey rendered uncorrected while the JSON path
    /// showed it right. Nothing failed; the map was just rotated.
    #[test]
    fn azimuth_references_survive_the_binary_envelope() {
        use crate::models::{AzimuthReference as Ref, CorrectionSource};

        let mut project = Project::new("declination", None);
        project.settings.default_azimuth_reference =
            Some(Ref::magnetic(-4.25, CorrectionSource::FileDeclared));
        add_free_line(
            &mut project,
            LineMeta {
                azimuth_reference: Some(Ref::magnetic(
                    10.5,
                    CorrectionSource::IgrfAuto { epoch_year: 2024 },
                )),
                ..meta("Declared", "#ff0000")
            },
            vec![shot(0.0, 10.0, 0.0, 0.0)],
        );
        // Declares nothing of its own: it inherits, and the INHERITANCE is what
        // the project-level field has to preserve.
        add_free_line(
            &mut project,
            meta("Inheriting", "#00ff00"),
            vec![shot(0.0, 10.0, 0.0, 0.0)],
        );

        let decoded = decode(&project);

        assert_eq!(
            decoded.version, BINARY_FORMAT_VERSION,
            "adding header fields has to move the version the decoder pins"
        );
        assert_eq!(
            decoded.project_header.default_azimuth_reference,
            Some(Ref::magnetic(-4.25, CorrectionSource::FileDeclared)),
            "the project default is what an inheriting line resolves to"
        );
        assert_eq!(
            decoded.project_header.lines[0].azimuth_reference,
            Some(Ref::magnetic(
                10.5,
                CorrectionSource::IgrfAuto { epoch_year: 2024 }
            )),
            "a line's own reference, provenance and all"
        );
        assert_eq!(
            decoded.project_header.lines[1].azimuth_reference, None,
            "a line that declares nothing must not be given a value here"
        );
    }

    #[test]
    fn empty_project_round_trips() {
        let project = Project::new("empty", None);
        let bytes = encode(result_for(&project, 0)).unwrap();
        let decoded: DecodedResult = rmp_serde::from_slice(&bytes).unwrap();
        assert_eq!(decoded.shot_count, 0);
        assert_eq!(decoded.station_count, 0);
        assert!(decoded.shots_floats.is_empty());
        assert!(decoded.stations_floats.is_empty());
        assert!(decoded.stations_uints.is_empty());
        assert!(decoded.stations_flags.is_empty());
        assert!(decoded.project_header.lines.is_empty());
    }

    #[test]
    fn pack_from_project_matches_load_envelope_on_rich_branching_survey() {
        use crate::models::survey::ClosureStrategy as SurveyClosureStrategy;
        use crate::models::{GpsCoordinates, Person, SurveyCredit};
        use std::sync::Arc;

        let mut project = Project::new("branching", Some("Mexico".to_string()));
        let credit = Arc::new(SurveyCredit {
            surveyors: vec![Person {
                name: "Diver A".to_string(),
                email: Some("a@example.com".to_string()),
            }],
            explorers: vec![Person {
                name: "Diver B".to_string(),
                email: None,
            }],
            date: Some(NaiveDate::from_ymd_opt(2026, 3, 15).unwrap()),
        });
        let mut s0 = shot(45.0, 10.0, 2.0, 5.0);
        s0.comment = Some("entrance".to_string());
        s0.credit = Some(Arc::clone(&credit));
        let mut s1 = shot(90.0, 8.0, 5.0, 7.5);
        s1.kind = ShotKind::Jump;
        let main = add_free_line(&mut project, meta("Main", "#ff0000"), vec![s0, s1]);
        let junc = project.line(main).unwrap().station(1).unwrap();
        let side = project
            .add_line(
                meta("Side", "#00ff00"),
                StartAt::Station(junc),
                vec![shot(180.0, 6.0, 5.0, 6.0)],
            )
            .unwrap();
        let main_start = project.line(main).unwrap().start;
        let main_end = project.line(main).unwrap().station(2).unwrap();
        let side_end = project.line(side).unwrap().station(1).unwrap();
        project.set_shown_comment(junc, Some("junction note".to_string()));
        project
            .set_datum(
                main_start,
                None,
                GpsCoordinates::new(20.1, -87.4, 0.0).unwrap(),
                None,
            )
            .unwrap();
        project.push_closure(main_end, None, side_end, None, SurveyClosureStrategy::Tie);
        assert!(project.validate().is_empty(), "{:?}", project.validate());

        let raw = project.raw_positions();
        let load_bytes = encode(LoadProjectFullResult::from_envelope(
            0,
            project.load_envelope_input_with(&raw, false),
            Vec::new(),
            DisplaySettings::default(),
            false,
        ))
        .unwrap();
        let direct_bytes =
            encode_envelope(&pack_from_project(&project, &raw, false, Vec::new())).unwrap();

        // Full-envelope parity across every wire field (including station_gps,
        // station_closures_with, station_comments, zero_datums, loop_closures,
        // station_merges, cave_sections, validation, stats, and frozen_shots).
        #[derive(Debug, PartialEq, Deserialize)]
        struct DecodedHeaderExtra {
            station_merges: serde_json::Value,
            zero_datums: serde_json::Value,
            loop_closures: serde_json::Value,
            cave_sections: serde_json::Value,
            validation: serde_json::Value,
        }
        #[derive(Debug, PartialEq, Deserialize)]
        struct DecodedExtras {
            project_header: DecodedHeaderExtra,
            station_gps: Vec<(u32, serde_json::Value)>,
            station_closures_with: Vec<(u32, serde_json::Value)>,
            station_comments: Vec<(u32, String)>,
            stats: serde_json::Value,
            frozen_shots: serde_json::Value,
        }
        let load_extras: DecodedExtras = rmp_serde::from_slice(&load_bytes).unwrap();
        let direct_extras: DecodedExtras = rmp_serde::from_slice(&direct_bytes).unwrap();
        assert_eq!(direct_extras, load_extras);
        assert!(!direct_extras.station_gps.is_empty());
        assert!(!direct_extras.station_closures_with.is_empty());
        assert!(!direct_extras.station_comments.is_empty());

        let via_load: DecodedResult = rmp_serde::from_slice(&load_bytes).unwrap();
        let via_direct: DecodedResult = rmp_serde::from_slice(&direct_bytes).unwrap();

        assert_eq!(via_direct.version, via_load.version);
        assert_eq!(via_direct.shot_count, via_load.shot_count);
        assert_eq!(via_direct.shots_floats, via_load.shots_floats);
        assert_eq!(via_direct.shots_uints, via_load.shots_uints);
        assert_eq!(via_direct.shots_flags, via_load.shots_flags);
        assert_eq!(via_direct.shot_comments, via_load.shot_comments);
        assert_eq!(via_direct.shots_credit, via_load.shots_credit);
        assert_eq!(via_direct.station_count, via_load.station_count);
        assert_eq!(via_direct.stations_floats, via_load.stations_floats);
        assert_eq!(via_direct.stations_uints, via_load.stations_uints);
        assert_eq!(via_direct.stations_flags, via_load.stations_flags);
        assert_eq!(via_direct.station_merged_with, via_load.station_merged_with);
        assert_eq!(via_direct.station_names, via_load.station_names);
        assert_eq!(via_direct.stations_ids, via_load.stations_ids);
        assert_eq!(via_direct.station_archived, via_load.station_archived);
        assert_eq!(via_direct.station_shown, via_load.station_shown);
        assert_eq!(
            via_direct.project_header.credit_people,
            via_load.project_header.credit_people
        );
    }

    #[test]
    fn app_state_binary_refresh_and_adjusted_coords_match_json_and_warnings() {
        use crate::core::{AppState, Command};
        use crate::models::{ClosureStrategy, StationRef};

        let state = AppState::new().unwrap();
        assert!(state.project_state_binary().unwrap().is_none());
        assert!(state.get_adjusted_stations_binary().is_none());

        assert!(
            state
                .execute(Command::CreateProject {
                    name: "BinRefresh".to_string(),
                    location: None,
                })
                .success
        );

        // Add two lines with a short-shot warning (0.1 m) and a loop closure.
        let r1 = state.execute(Command::CreateLine {
            name: Some("L1".to_string()),
            surveyor: None,
            date: None,
            color: "#ff0000".to_string(),
            direction: Some(SurveyDirection::In),
            shots: vec![shot(0.0, 0.1, 1.0, 1.0), shot(90.0, 10.0, 1.0, 2.0)],
            cave_section_id: None,
            placement: None,
        });
        assert!(r1.success, "{:?}", r1.error);
        let r2 = state.execute(Command::CreateLine {
            name: Some("L2".to_string()),
            surveyor: None,
            date: None,
            color: "#00ff00".to_string(),
            direction: Some(SurveyDirection::In),
            shots: vec![shot(180.0, 10.0, 2.0, 1.0)],
            cave_section_id: None,
            placement: None,
        });
        assert!(r2.success, "{:?}", r2.error);
        let open_proj = state.get_project_state().unwrap();
        let l1 = open_proj.lines()[0].id;
        let l2 = open_proj.lines()[1].id;
        // Join L1:0 and L2:0 so they share a component, then close L1:2 to L2:1.
        let m = state.execute(Command::MergeStations {
            station_a: StationRef::new(l1, 0),
            station_b: StationRef::new(l2, 0),
            keep: None,
            renames: None,
        });
        assert!(m.success, "{:?}", m.error);
        let c = state.execute(Command::CreateLoopClosure {
            station_a: StationRef::new(l1, 2),
            station_b: StationRef::new(l2, 1),
            closure_strategy: ClosureStrategy::LeastSquaresWeighted,
            keep: None,
            renames: None,
        });
        assert!(c.success, "{:?}", c.error);

        let bin = state.project_state_binary().unwrap().unwrap();
        #[derive(Deserialize)]
        struct DecodedWithMeta {
            version: u32,
            shot_count: u32,
            station_count: u32,
            warnings: Vec<ProjectWarning>,
            stats: ProjectStats,
        }
        let decoded: DecodedWithMeta = rmp_serde::from_slice(&bin).unwrap();
        let json_state = state.project_state_wire().unwrap();
        let json_warnings = state.open_project_warnings();
        assert_eq!(decoded.version, BINARY_FORMAT_VERSION);
        assert_eq!(decoded.shot_count, 3);
        assert_eq!(decoded.station_count as usize, json_state.stations.len());
        assert_eq!(
            serde_json::to_value(&decoded.stats).unwrap(),
            serde_json::to_value(&json_state.stats).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&decoded.warnings).unwrap(),
            serde_json::to_value(&json_warnings).unwrap()
        );
        assert!(!decoded.warnings.is_empty(), "expected short-shot warning");

        let adj_bytes = state.get_adjusted_stations_binary().unwrap();
        let adj_wire = state.get_adjusted_stations().unwrap();
        assert_eq!(adj_bytes.len(), adj_wire.len() * 24);
        for (i, st) in adj_wire.iter().enumerate() {
            let base = i * 24;
            let x = f64::from_le_bytes(adj_bytes[base..base + 8].try_into().unwrap());
            let y = f64::from_le_bytes(adj_bytes[base + 8..base + 16].try_into().unwrap());
            let z = f64::from_le_bytes(adj_bytes[base + 16..base + 24].try_into().unwrap());
            assert_eq!(x.to_bits(), st.coordinates.x.to_bits());
            assert_eq!(y.to_bits(), st.coordinates.y.to_bits());
            assert_eq!(z.to_bits(), st.coordinates.z.to_bits());
        }
    }

    #[test]
    fn do_load_and_reload_project_full_binary_match_json_encode_and_lazy_credits() {
        use crate::core::events::EventSink;
        use crate::core::{AppState, Command};
        use crate::models::{Person, ShotUpdates, SurveyCredit};
        use std::sync::Arc;

        struct NullSink;
        impl EventSink for NullSink {
            fn emit(&self, _event: &str, _payload: serde_json::Value) {}
            fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
                false
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("binary_open_reload.stalx");

        // Build a project with uncredited leading shots + a later credited shot
        // so ShotPacker's lazy-credit backfill is exercised on the real load path.
        let writer = AppState::new().unwrap();
        writer.set_event_sink(Arc::new(NullSink));
        assert!(
            writer
                .execute(Command::CreateProject {
                    name: "OpenReloadBin".to_string(),
                    location: None,
                })
                .success
        );
        let mut s2 = shot(180.0, 8.0, 3.0, 4.0);
        s2.credit = Some(Arc::new(SurveyCredit {
            surveyors: vec![Person::new("Alice", None).unwrap()],
            explorers: vec![],
            date: None,
        }));
        assert!(
            writer
                .execute(Command::CreateLine {
                    name: Some("L1".to_string()),
                    surveyor: None,
                    date: None,
                    color: "#ff0000".to_string(),
                    direction: Some(SurveyDirection::In),
                    shots: vec![shot(0.0, 10.0, 1.0, 2.0), shot(90.0, 12.0, 2.0, 3.0), s2],
                    cave_section_id: None,
                    placement: None,
                })
                .success
        );
        let p0 = writer.get_project_state().unwrap();
        let l1 = p0.lines()[0].id;
        let last_shot_id = p0.lines()[0].shots[2].id;
        assert!(
            writer
                .execute(Command::SaveProject {
                    path: Some(path.clone()),
                })
                .success
        );

        // Compare `do_load_project_full_binary` against `do_load_project_full` + `encode`.
        let bin_reader = AppState::new().unwrap();
        bin_reader.set_event_sink(Arc::new(NullSink));
        let bin_bytes = bin_reader
            .do_load_project_full_binary(path.clone())
            .unwrap();

        let json_reader = AppState::new().unwrap();
        json_reader.set_event_sink(Arc::new(NullSink));
        let json_res = json_reader.do_load_project_full(path).unwrap();
        let ref_bytes = encode(json_res).unwrap();

        let decoded_bin: DecodedResult = rmp_serde::from_slice(&bin_bytes).unwrap();
        let decoded_ref: DecodedResult = rmp_serde::from_slice(&ref_bytes).unwrap();
        assert_eq!(decoded_bin.version, BINARY_FORMAT_VERSION);
        assert_eq!(decoded_bin.shot_count, decoded_ref.shot_count);
        assert_eq!(decoded_bin.station_count, decoded_ref.station_count);
        assert_eq!(decoded_bin.shots_floats, decoded_ref.shots_floats);
        assert_eq!(decoded_bin.shots_uints, decoded_ref.shots_uints);
        assert_eq!(decoded_bin.shots_flags, decoded_ref.shots_flags);
        assert_eq!(decoded_bin.shots_credit, decoded_ref.shots_credit);
        assert_eq!(decoded_bin.stations_floats, decoded_ref.stations_floats);
        assert_eq!(decoded_bin.stations_uints, decoded_ref.stations_uints);
        assert_eq!(decoded_bin.stations_flags, decoded_ref.stations_flags);
        assert_eq!(decoded_bin.stations_ids, decoded_ref.stations_ids);
        assert_eq!(decoded_bin.station_names, decoded_ref.station_names);
        assert_eq!(
            decoded_bin.project_header.credit_people,
            decoded_ref.project_header.credit_people
        );

        // Verify `shots_credit` backfilled the two leading uncredited shots with u32::MAX
        // and assigned credit index 0 to the third shot.
        assert_eq!(decoded_bin.shots_credit.len(), 3 * 4);
        assert_eq!(
            u32::from_le_bytes(decoded_bin.shots_credit[0..4].try_into().unwrap()),
            u32::MAX
        );
        assert_eq!(
            u32::from_le_bytes(decoded_bin.shots_credit[4..8].try_into().unwrap()),
            u32::MAX
        );
        assert_eq!(
            u32::from_le_bytes(decoded_bin.shots_credit[8..12].try_into().unwrap()),
            0
        );

        // Exercise `do_reload_project_full_binary` after an in-memory edit and confirm
        // it restores the on-disk payload.
        assert!(
            bin_reader
                .execute(Command::UpdateShot {
                    line_id: l1,
                    shot_id: last_shot_id,
                    updates: ShotUpdates {
                        comment: Some(Some("unsaved".to_string())),
                        ..Default::default()
                    },
                })
                .success
        );
        let reloaded_bytes = bin_reader.do_reload_project_full_binary().unwrap();
        let decoded_reloaded: DecodedResult = rmp_serde::from_slice(&reloaded_bytes).unwrap();
        assert_eq!(decoded_reloaded.shots_floats, decoded_ref.shots_floats);
        assert_eq!(decoded_reloaded.shots_credit, decoded_ref.shots_credit);
        assert_eq!(decoded_reloaded.shot_comments, decoded_ref.shot_comments);
    }
}
