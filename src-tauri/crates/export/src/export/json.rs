//! Versioned survey export. Borrow the survey so shots and station records can
//! be serialized straight to the atomic writer, without a second survey tree.

use std::collections::BTreeMap;

use chrono::{DateTime, NaiveDate, Utc};
use serde::ser::{Error as _, SerializeSeq as _, SerializeStruct as _};
use serde::{Serialize, Serializer};

use crate::models::survey::{Line, Project, ShownIndex, Station};
use crate::models::{AzimuthReference, LineCreditSummary, Person, ShotKind, SurveyDirection};

use super::survey::shot_credit;

#[derive(Debug)]
pub struct JsonExport<'a> {
    pub(crate) project: &'a Project,
    pub(crate) exported_at: DateTime<Utc>,
}

impl Serialize for JsonExport<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let project = self.project;
        // serde_json encodes non-finite floats as null. Reserve null for
        // genuinely missing readings by checking all stored numbers first.
        if let Some(error) = project.validate().first() {
            return Err(S::Error::custom(error));
        }
        let mut doc = serializer.serialize_struct("Survey", 9)?;
        doc.serialize_field("schema_version", &2)?;
        doc.serialize_field(
            "conventions",
            &serde_json::json!({
                "length":"m", "angles":"deg", "azimuth":"cw-from-north",
                "inclination":"+down", "depth":"+down", "gps":"wgs84-deg",
                "temperature":"degC", "coordinates":["east","north","depth"]
            }),
        )?;
        doc.serialize_field(
            "project",
            &JsonProjectMeta {
                id: project.id.as_deref(),
                name: &project.name,
                location: project.location.as_deref(),
                created_at: project.created_at,
                modified_at: project.modified_at,
                exported_at: self.exported_at.to_rfc3339(),
                surface_elevation: project.settings.surface_elevation,
                default_azimuth_reference: project.settings.default_azimuth_reference,
            },
        )?;
        doc.serialize_field("sections", &project.sections)?;
        doc.serialize_field("stations", &Stations(project))?;
        doc.serialize_field("datums", &project.datums)?;
        doc.serialize_field("placements", &project.placements)?;
        doc.serialize_field("closures", &project.closures)?;
        doc.serialize_field("lines", &Lines(project))?;
        doc.end()
    }
}

#[derive(Serialize)]
struct JsonProjectMeta<'a> {
    id: Option<&'a str>,
    name: &'a str,
    location: Option<&'a str>,
    created_at: DateTime<Utc>,
    modified_at: DateTime<Utc>,
    exported_at: String,
    surface_elevation: Option<f64>,
    default_azimuth_reference: Option<AzimuthReference>,
}

#[derive(Serialize)]
struct JsonStation<'a> {
    #[serde(flatten)]
    station: &'a Station,
    coordinates: [f64; 3],
}

struct Stations<'a>(&'a Project);

impl Serialize for Stations<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let positions = self.0.raw_positions();
        let mut seq = serializer.serialize_seq(Some(self.0.stations.len()))?;
        for station in self.0.stations.values() {
            let coordinates = positions
                .xyz(station.id)
                .filter(|xyz| xyz.iter().all(|v| v.is_finite()))
                .ok_or_else(|| {
                    S::Error::custom(format!("invalid coordinates for station {}", station.id))
                })?;
            seq.serialize_element(&JsonStation {
                station,
                coordinates,
            })?;
        }
        seq.end()
    }
}

#[derive(Serialize)]
struct JsonLine<'a> {
    id: u32,
    name: Option<&'a str>,
    surveyor: Option<String>,
    date: Option<NaiveDate>,
    surveyors: Vec<String>,
    explorers: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date_last: Option<NaiveDate>,
    color: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<&'a str>,
    section_id: Option<u32>,
    direction: SurveyDirection,
    quality: f64,
    azimuth_reference: AzimuthReference,
    inherits_azimuth: bool,
    start: u32,
    hand_moves: &'a BTreeMap<u32, [f64; 3]>,
    shots: Shots<'a>,
}

struct Lines<'a>(&'a Project);

impl Serialize for Lines<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let project = self.0;
        let shown = project.shown_index();
        let sections: BTreeMap<_, _> = project
            .sections
            .iter()
            .map(|s| (s.id, s.name.as_str()))
            .collect();
        let mut seq = serializer.serialize_seq(Some(project.lines().len()))?;
        for line in project.lines() {
            let summary = LineCreditSummary::from_credits(line.shots.iter().map(shot_credit));
            let surveyors = summary.surveyor_people();
            let empty = line.shots.is_empty();
            seq.serialize_element(&JsonLine {
                id: line.id,
                name: line.name.as_deref(),
                surveyor: if empty {
                    line.legacy_surveyor.clone()
                } else {
                    crate::models::join_names(&surveyors)
                },
                date: if empty {
                    line.legacy_date
                } else {
                    summary.date_min
                },
                surveyors: names(&surveyors),
                explorers: names(&summary.explorer_people()),
                date_last: summary
                    .date_max
                    .filter(|last| Some(*last) != summary.date_min),
                color: &line.color,
                section: line.section_id.and_then(|id| sections.get(&id).copied()),
                section_id: line.section_id,
                direction: line.direction,
                quality: line.quality,
                azimuth_reference: project.azimuth_reference_for(line),
                inherits_azimuth: line.azimuth_reference.is_none(),
                start: line.start,
                hand_moves: &line.hand_moves,
                shots: Shots {
                    project,
                    shown: &shown,
                    line,
                },
            })?;
        }
        seq.end()
    }
}

/// Shot categories in version 2 of the export schema.
#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JsonShotKind {
    Normal,
    Jump,
    Traverse,
    Reference,
}

impl From<ShotKind> for JsonShotKind {
    fn from(kind: ShotKind) -> Self {
        match kind {
            ShotKind::Normal => Self::Normal,
            ShotKind::Jump => Self::Jump,
            ShotKind::Reference => Self::Reference,
        }
    }
}

#[derive(Serialize)]
struct JsonShot<'a> {
    uuid: &'a str,
    from: &'a str,
    to: &'a str,
    from_id: u32,
    to_id: u32,
    // Preserve the nodes behind the displayed identities of archived loop ends.
    from_station: u32,
    to_station: u32,
    length: f64,
    azimuth_in: f64,
    azimuth_out: f64,
    depth_in: f64,
    depth_out: f64,
    pitch_in: Option<f64>,
    pitch_out: Option<f64>,
    temperature: Option<f64>,
    marker_index: Option<u32>,
    lrud: [Option<f64>; 4],
    kind: JsonShotKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    comment: Option<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    surveyors: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    explorers: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date: Option<NaiveDate>,
}

struct Shots<'a> {
    project: &'a Project,
    shown: &'a ShownIndex,
    line: &'a Line,
}

impl Serialize for Shots<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let name = |id| {
            self.project
                .station(id)
                .map(|s| s.name.as_str())
                .ok_or_else(|| S::Error::custom(format!("missing station {id}")))
        };
        let mut seq = serializer.serialize_seq(Some(self.line.shots.len()))?;
        for (from_station, shot) in self.line.stations().zip(&self.line.shots) {
            let from_id = self.shown.shown(from_station);
            let to_id = self.shown.shown(shot.to);
            let credit = shot_credit(shot);
            seq.serialize_element(&JsonShot {
                uuid: &shot.uuid,
                from: name(from_id)?,
                to: name(to_id)?,
                from_id,
                to_id,
                from_station,
                to_station: shot.to,
                length: shot.length,
                azimuth_in: shot.azimuth_in,
                azimuth_out: shot.azimuth_out,
                depth_in: shot.depth_in,
                depth_out: shot.depth_out,
                pitch_in: shot.pitch_in,
                pitch_out: shot.pitch_out,
                temperature: shot.temperature,
                marker_index: shot.marker_index,
                lrud: [shot.left, shot.right, shot.up, shot.down],
                kind: shot.kind.into(),
                comment: shot.comment.as_deref(),
                surveyors: names(&credit.surveyors),
                explorers: names(&credit.explorers),
                date: credit.date,
            })?;
        }
        seq.end()
    }
}

// Survey credits leave the application by name only.
fn names(people: &[Person]) -> Vec<String> {
    people.iter().map(|p| p.name.clone()).collect()
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test setup and assertions")]
mod tests {
    use crate::export::survey::test_helpers::Survey;
    use crate::export::survey::{export_json, json_export};
    use crate::models::{Person, ShotData, ShotKind, SurveyCredit};
    use tempfile::NamedTempFile;

    /// A shot credited to `surveyor` (the per-shot form of a 0.6.0 line's
    /// surveyor text).
    fn credited(shot: ShotData, surveyor: &str) -> ShotData {
        ShotData {
            credit: SurveyCredit::from_legacy(Some(surveyor), None)
                .stored()
                .map(Into::into),
            ..shot
        }
    }

    #[test]
    fn test_export_json() {
        let mut survey = Survey::new("Test");
        survey.named(
            "Main",
            "#4ecdc4",
            vec![credited(
                ShotData {
                    azimuth_in: 45.0,
                    azimuth_out: 225.0,
                    length: 10.0,
                    depth_in: 5.0,
                    depth_out: 6.0,
                    left: Some(1.0),
                    right: Some(2.0),
                    up: Some(3.0),
                    down: Some(4.0),
                    ..Default::default()
                },
                "Tester",
            )],
        );
        let project = survey.build();

        let file = NamedTempFile::new().unwrap();
        let result = export_json(&project, file.path());
        assert!(result.is_ok());

        let contents = std::fs::read_to_string(file.path()).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(parsed["project"]["name"], "Test");
        assert_eq!(parsed["lines"][0]["name"], "Main");
        assert_eq!(parsed["lines"][0]["surveyor"], "Tester");
        assert_eq!(parsed["lines"][0]["surveyors"][0], "Tester");
        assert_eq!(parsed["lines"][0]["shots"][0]["surveyors"][0], "Tester");
    }

    #[test]
    fn a_line_in_a_section_carries_the_section_name() {
        let mut survey = Survey::new("Test");
        let shots = || {
            vec![ShotData {
                length: 10.0,
                ..Default::default()
            }]
        };
        let grouped = survey.named("Main", "#4ecdc4", shots());
        survey.named("Side", "#4ecdc4", shots());
        let mut project = survey.build();
        let upper = project.mint_section_id().unwrap();
        project.sections.push(crate::models::Section {
            id: upper,
            name: "Upper series".to_string(),
            color: "#ff6b6b".to_string(),
        });
        project.line_mut(grouped).unwrap().section_id = Some(upper);

        let file = NamedTempFile::new().unwrap();
        export_json(&project, file.path()).unwrap();
        let parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(file.path()).unwrap()).unwrap();
        assert_eq!(parsed["lines"][0]["section"], "Upper series");
        assert!(parsed["lines"][1].get("section").is_none());
    }

    #[test]
    fn credit_is_per_shot_with_line_aggregates_and_never_emails() {
        let mut survey = Survey::new("Credit");
        let shot = |credit: SurveyCredit| ShotData {
            length: 3.0,
            credit: credit.stored().map(Into::into),
            ..Default::default()
        };
        let ann = Person::new("Ann", Some("ann@example.org")).unwrap();
        let bo = Person::named("Bo").unwrap();
        survey.line(
            crate::models::survey::LineMeta::default(),
            vec![
                shot(SurveyCredit {
                    surveyors: vec![ann],
                    explorers: vec![bo.clone()],
                    date: chrono::NaiveDate::from_ymd_opt(2024, 5, 2),
                }),
                shot(SurveyCredit {
                    surveyors: vec![bo],
                    explorers: Vec::new(),
                    date: chrono::NaiveDate::from_ymd_opt(2024, 5, 9),
                }),
                shot(SurveyCredit::default()),
            ],
        );
        let project = survey.build();
        let file = NamedTempFile::new().unwrap();
        export_json(&project, file.path()).unwrap();
        let contents = std::fs::read_to_string(file.path()).unwrap();
        assert!(
            !contents.contains("example.org"),
            "no email leaves: {contents}"
        );
        let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap();
        let line = &parsed["lines"][0];
        assert_eq!(line["surveyors"], serde_json::json!(["Ann", "Bo"]));
        assert_eq!(line["explorers"], serde_json::json!(["Bo"]));
        assert_eq!(line["surveyor"], "Ann, Bo");
        assert_eq!(line["date"], "2024-05-02");
        assert_eq!(line["date_last"], "2024-05-09");
        assert_eq!(line["shots"][0]["surveyors"], serde_json::json!(["Ann"]));
        assert_eq!(line["shots"][1]["date"], "2024-05-09");
        let bare = line["shots"][2].as_object().unwrap();
        assert!(!bare.contains_key("surveyors") && !bare.contains_key("date"));
    }

    #[test]
    fn test_export_json_empty_project() {
        let project = Survey::new("Empty").build();
        let file = NamedTempFile::new().unwrap();
        let result = export_json(&project, file.path());
        assert!(result.is_ok(), "empty project JSON export should succeed");

        let contents = std::fs::read_to_string(file.path()).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(parsed["project"]["name"], "Empty");
        assert!(parsed["lines"].as_array().unwrap().is_empty());
    }

    #[test]
    fn test_export_json_unicode_names() {
        let mut survey = Survey::new("日本語テスト");
        survey.named(
            "Grotte de l'Ours",
            "#ff0000",
            vec![credited(
                ShotData {
                    azimuth_in: 45.0,
                    azimuth_out: 225.0,
                    length: 5.0,
                    depth_in: 0.0,
                    depth_out: 1.0,
                    comment: Some("特殊なコメント".to_string()),
                    ..Default::default()
                },
                "Ñoño",
            )],
        );
        let project = survey.build();

        let file = NamedTempFile::new().unwrap();
        let result = export_json(&project, file.path());
        assert!(result.is_ok());

        let contents = std::fs::read_to_string(file.path()).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(parsed["project"]["name"], "日本語テスト");
        assert_eq!(parsed["lines"][0]["name"], "Grotte de l'Ours");
    }

    #[test]
    fn test_export_json_reference_shots_and_optional_fields() {
        let mut survey = Survey::new("Reference");
        survey.line(
            crate::models::survey::LineMeta {
                color: "#000000".to_string(),
                ..Default::default()
            },
            vec![ShotData {
                azimuth_in: 0.0,
                azimuth_out: 0.0,
                length: 1.0,
                depth_in: 0.0,
                depth_out: 0.0,
                kind: ShotKind::Reference,
                ..Default::default()
            }],
        );
        let project = survey.build();

        let file = NamedTempFile::new().unwrap();
        let result = export_json(&project, file.path());
        assert!(result.is_ok());

        let contents = std::fs::read_to_string(file.path()).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&contents).unwrap();
        let shot = &parsed["lines"][0]["shots"][0];
        assert_eq!(shot["kind"], "reference");
    }

    /// A shot is written as `from` -> `to` by station name, with the two
    /// Station IDs. The line ID links cave sections and closure attachments.
    #[test]
    fn shots_carry_station_names_and_ids() {
        let mut survey = Survey::new("Ids");
        let line = survey.named("Main", "#ff0000", vec![ShotData::default(); 2]);
        survey.rename((line, 1), "sump");
        let project = survey.build();

        let value = serde_json::to_value(json_export(&project, chrono::Utc::now())).unwrap();
        let line = &value["lines"][0];
        assert_eq!(line["id"], project.lines()[0].id);
        let shots = line["shots"].as_array().unwrap();
        assert_eq!(shots[0]["from"], "0");
        assert_eq!(shots[0]["to"], "sump");
        assert_eq!(shots[0]["from_id"], 0);
        assert_eq!(shots[0]["to_id"], 1);
        assert_eq!(shots[1]["from"], "sump");
        assert_eq!(shots[1]["to"], "2");
        assert_eq!(shots[1]["to_id"], 2);
        assert!(shots[0].get("id").is_none(), "{}", shots[0]);
    }
    #[test]
    fn versioned_document_preserves_the_graph_and_partial_readings() {
        let cave = crate::export::survey::test_helpers::cave();
        let mut project = cave.project;
        project.ensure_id();
        project.settings.surface_elevation = Some(12.5);
        project.datums[0].accuracy_m = Some(2.);
        project.datums[0].correction = Some([1.5, 2.]);
        let section = project.mint_section_id().unwrap();
        project.sections.push(crate::models::Section {
            id: section,
            name: "Upper".to_string(),
            color: "#aa3300".to_string(),
        });
        let trunk = project.line_mut(cave.trunk).unwrap();
        trunk.section_id = Some(section);
        let first = &mut trunk.shots[0];
        first.left = None;
        first.up = Some(0.);
        first.pitch_in = Some(1.25);
        first.pitch_out = Some(-2.75);
        first.temperature = Some(23.5);
        let uuid = first.uuid.clone();
        trunk.shots[1].kind = ShotKind::Jump;
        let doc = serde_json::to_value(json_export(&project, chrono::Utc::now())).unwrap();
        assert_eq!(doc["schema_version"], 2);
        assert_eq!(doc["conventions"]["azimuth"], "cw-from-north");
        assert_eq!(doc["conventions"]["inclination"], "+down");
        assert_eq!(doc["project"]["id"], project.id.unwrap());
        assert_eq!(doc["project"]["surface_elevation"], 12.5);
        assert_eq!(doc["sections"][0]["name"], "Upper");
        assert_eq!(doc["lines"][0]["section_id"], section);
        assert!(doc["lines"][0]["azimuth_reference"]["north"].is_string());
        let shots = &doc["lines"][0]["shots"];
        assert_eq!(shots[0]["kind"], "normal");
        assert_eq!(shots[1]["kind"], "jump");
        assert_eq!(shots[0]["lrud"], serde_json::json!([null, 2.0, 0.0, 1.5]));
        assert_eq!(shots[0]["uuid"], uuid);
        assert_eq!(shots[0]["pitch_in"], 1.25);
        assert_eq!(shots[0]["pitch_out"], -2.75);
        assert_eq!(shots[0]["temperature"], 23.5);
        assert_eq!(doc["datums"][0]["gps"]["latitude"], 20.5);
        assert_eq!(doc["datums"][0]["accuracy_m"], 2.);
        assert_eq!(doc["datums"][0]["entrance"], true);
        assert_eq!(
            doc["datums"][0]["correction"],
            serde_json::json!([1.5, 2.0])
        );
        assert_eq!(doc["placements"][0]["x"], 10.);
        assert_eq!(doc["closures"][0]["strategy"], "Batch");
        let hub = doc["stations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "Hub")
            .unwrap();
        assert_eq!(hub["id"], shots[1]["to_station"]);
        assert_eq!(hub["comment"], "junction comment");
        assert_eq!(hub["coordinates"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn non_finite_values_refuse_export_and_keep_the_previous_file() {
        let file = NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"previous").unwrap();
        for field in 0..4 {
            let mut project = crate::export::survey::test_helpers::cave().project;
            match field {
                0 => project.lines_mut()[0].shots[0].left = Some(f64::NAN),
                1 => project.settings.surface_elevation = Some(f64::INFINITY),
                2 => project.datums[0].accuracy_m = Some(f64::NEG_INFINITY),
                _ => project.placements[0].x = f64::NAN,
            }
            assert!(export_json(&project, file.path()).is_err());
            assert_eq!(std::fs::read(file.path()).unwrap(), b"previous");
        }
    }

    #[test]
    fn writer_streams_records_in_bounded_chunks() {
        #[derive(Default)]
        struct Sink {
            bytes: usize,
            calls: usize,
        }
        impl std::io::Write for Sink {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                assert!(buf.len() <= 8192);
                self.bytes += buf.len();
                self.calls += 1;
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut survey = Survey::new("Streaming");
        survey.named("Main", "#4ecdc4", vec![ShotData::default(); 256]);
        let mut sink = Sink::default();
        crate::export::survey::write_json(&survey.build(), chrono::Utc::now(), &mut sink).unwrap();
        assert!(sink.calls > 256 && sink.bytes > 8192);
    }
}
