//! The map image on the station-graph model: one label, one comment and one
//! star per station, segments joined at junctions, the depth histogram
//! counting each station once, hidden lines, determinism, byte equality with
//! the legacy renderer where the models agree.

use super::super::test_helpers::{cave, dotted_twelve, gps_at, meta, project, run, Cave};
use super::{export_image, export_value_histogram, generate_svg_string};
use crate::export::color_scale::ExportValueKind;
use crate::export::{ColorMode, ExportImageOptions, ImageFormat};
use crate::models::survey::{StartAt, ZeroDatum};

fn labelled(ids: bool) -> ExportImageOptions {
    ExportImageOptions {
        format: ImageFormat::Svg,
        color_mode: ColorMode::Line,
        show_station_labels: ids,
        show_station_names: !ids,
        show_line_names: true,
        show_station_comments: true,
        show_shot_comments: true,
        ..ExportImageOptions::default()
    }
}

/// The text of every `<text>` inside the `<g class="{class}">` group.
fn texts(svg: &str, class: &str) -> Vec<String> {
    let Some(start) = svg.find(&format!("<g class=\"{class}\"")) else {
        return Vec::new();
    };
    let group = &svg[start..start + svg[start..].find("</g>").unwrap()];
    group
        .split("<text ")
        .skip(1)
        .map(|t| {
            let open = t.find('>').unwrap() + 1;
            t[open..t.find("</text>").unwrap()].to_string()
        })
        .collect()
}

/// A junction has one Station ID, so it gets one label (its representative
/// slot's name in names mode); every station on drawn passage is labelled
/// exactly once.
#[test]
fn a_junction_is_labelled_once() {
    let Cave { project, t, .. } = cave();
    let svg = generate_svg_string(&project, &labelled(true)).unwrap();
    let ids = texts(&svg, "station-labels");
    let hub = t[2].to_string();
    assert_eq!(ids.iter().filter(|t| **t == hub).count(), 1, "{ids:?}");
    let unique: std::collections::BTreeSet<&String> = ids.iter().collect();
    assert_eq!(unique.len(), ids.len(), "a station labelled twice: {ids:?}");
    let names = texts(
        &generate_svg_string(&project, &labelled(false)).unwrap(),
        "station-names",
    );
    assert_eq!(names.iter().filter(|n| *n == "Hub").count(), 1, "{names:?}");
}

/// In names mode a junction is labelled by its shown (kept) name on every
/// line (RS 4.1), as the map labels it: Main passes the junction mid-line
/// (so its slot represents the point) and its own station there, "M1", is
/// archived (a record naming Main), shown nowhere; the kept "S0" is what
/// both lines show. Injection: labelling a slot by its line's record name
/// fails it.
#[test]
fn a_junction_is_labelled_by_its_kept_name() {
    use crate::models::survey::ArchivedStation;
    let mut p = project("Alias");
    let main = p
        .add_line(
            meta("Main", "#336699"),
            StartAt::New,
            run(0, 3, 90.0, 10.0, 5.0, 1.0),
        )
        .unwrap();
    let j = p.line(main).unwrap().station(1).unwrap();
    p.add_line(
        meta("Side", "#aa5500"),
        StartAt::Station(j),
        run(10, 2, 0.0, 8.0, 7.0, 0.5),
    )
    .unwrap();
    let alias = p.mint_station_id().unwrap();
    let station = p.stations.get_mut(&j).unwrap();
    station.name = "S0".to_string();
    station.archived.push(ArchivedStation {
        id: alias,
        name: "M1".to_string(),
        comment: None,
        external: None,
        into: None,
        lines: vec![main],
    });
    assert_eq!(p.shown_name(j), Some("S0"));
    let names = texts(
        &generate_svg_string(&p, &labelled(false)).unwrap(),
        "station-names",
    );
    assert!(names.contains(&"S0".to_string()), "{names:?}");
    assert!(!names.contains(&"M1".to_string()), "{names:?}");
}

/// A loop end a closure archives is never labelled (RS 6), in either label
/// mode, in the measured and the computed geometry, whether the closure is
/// aligned (a snap whose ends are one point) or not (a soft closure, which
/// only the computed geometry closes): its own name "S2", its Station ID
/// and its comment are drawn nowhere, and the kept end "M3" labels itself
/// once. Injection: label the archived slot like any other, and "S2" (or
/// "M3" twice, or its id) shows.
#[test]
fn a_closure_archived_end_is_never_labelled() {
    use super::super::test_helpers::{flat, Survey};
    use crate::models::config::ClosureAdjustmentConfig;
    use crate::models::survey::ClosureStrategy;
    for aligned in [false, true] {
        let mut s = Survey::new("Loop");
        let main = s.named("Main", "#336699", vec![flat(10.0, 90.0); 3]);
        let side_shots = if aligned {
            vec![flat(10.0, 0.0), flat(30.0, 90.0), flat(10.0, 180.0)]
        } else {
            vec![flat(10.0, 0.0), flat(10.0, 90.0), flat(10.0, 90.0)]
        };
        let side = s.branch(meta("Side", "#aa5500"), (main, 0), side_shots);
        let end = if aligned { 3 } else { 2 };
        s.rename((main, 3), "M3");
        s.rename((side, end), "S2");
        s.comment((main, 3), "main comment");
        s.comment((side, end), "side comment");
        // A snap is aligned while its ends coincide; a soft one never is.
        let strategy = if aligned {
            ClosureStrategy::Move
        } else {
            ClosureStrategy::Batch
        };
        s.closure_keeping((main, 3), (side, end), strategy);
        let p = s.build();
        let kept = p.line(main).unwrap().station(3).unwrap();
        let archived = p.line(side).unwrap().station(end as usize).unwrap();
        assert_eq!(p.shown(archived), kept);
        let raw = p.raw_positions();
        assert_eq!(p.closure_alignment(&raw), vec![aligned]);
        let adjusted = p.adjusted_positions(&ClosureAdjustmentConfig::default());
        for computed in [false, true] {
            let svg = |options: &ExportImageOptions| {
                if computed {
                    super::generate_svg_string_with_positions(&p, options, &adjusted, &raw).unwrap()
                } else {
                    generate_svg_string(&p, options).unwrap()
                }
            };
            let case = format!("aligned={aligned} computed={computed}");
            let names = svg(&labelled(false));
            let shown = texts(&names, "station-names");
            assert_eq!(
                shown.iter().filter(|n| *n == "M3").count(),
                1,
                "{case}: {shown:?}"
            );
            assert!(!shown.contains(&"S2".to_string()), "{case}: {shown:?}");
            // Comments alone: a label at the same point would crowd one out.
            let comments = texts(
                &svg(&ExportImageOptions {
                    show_station_comments: true,
                    ..ExportImageOptions::default()
                }),
                "station-comments",
            );
            assert_eq!(comments, vec!["main comment".to_string()], "{case}");
            let ids = texts(&svg(&labelled(true)), "station-labels");
            assert_eq!(
                ids.iter().filter(|t| **t == kept.to_string()).count(),
                1,
                "{case}: {ids:?}"
            );
            assert!(!ids.contains(&archived.to_string()), "{case}: {ids:?}");
        }
    }
}

/// A station comment is drawn once, at a junction too; a datum station gets
/// one star.
#[test]
fn comments_and_stars_are_drawn_once_per_station() {
    let Cave { project, .. } = cave();
    let options = ExportImageOptions {
        show_station_comments: true,
        ..ExportImageOptions::default()
    };
    let svg = generate_svg_string(&project, &options).unwrap();
    let comments = texts(&svg, "station-comments");
    assert_eq!(
        comments.iter().filter(|c| *c == "junction comment").count(),
        1,
        "{comments:?}"
    );
    let start = svg.find("<g class=\"zero-datums\"").unwrap();
    let group = &svg[start..start + svg[start..].find("</g>").unwrap()];
    assert_eq!(group.matches("<polygon").count(), project.datums.len());
}

/// The depth histogram counts each station once (a junction is one value),
/// over the same extent the render normalises across.
#[test]
fn the_depth_histogram_counts_each_station_once() {
    let Cave { project, .. } = cave();
    let raw = project.raw_positions();
    let h = export_value_histogram(&project, &raw, &raw, ExportValueKind::Depth, 8, false, None);
    let total: u32 = h.counts.iter().sum();
    assert_eq!(total as usize, project.stations.len());
    assert!(h.min <= 2.0 && h.max >= 9.0, "{h:?}");
    let d = export_value_histogram(
        &project,
        &raw,
        &raw,
        ExportValueKind::Distance,
        8,
        false,
        None,
    );
    let reachable: u32 = d.counts.iter().sum();
    let field = project.distance_field(&raw, None, false);
    let expected = field.iter().filter(|(_, d)| d.is_finite()).count();
    assert_eq!(reachable as usize, expected);
}

/// The depth histogram excludes hidden lines (matching what the image
/// renderer draws and normalises across), preserves shared junctions on
/// visible lines, empties cleanly when every line is hidden, restores on
/// reveal, and keeps distance on the full graph so hiding an intermediate line
/// never shortens or breaks a route.
#[test]
fn depth_histogram_excludes_hidden_lines_while_distance_uses_full_graph() {
    use super::super::test_helpers::shot;
    use crate::export::color_scale::ExportColorScale;

    let mut p = project("Visibility");
    let shallow_shots = vec![
        shot(1, 90.0, 10.0, 5.0, 10.0),
        shot(2, 90.0, 10.0, 10.0, 15.0),
    ];
    let shallow = p
        .add_line(meta("Shallow", "#336699"), StartAt::New, shallow_shots)
        .unwrap();
    let entrance = p.line(shallow).unwrap().start;
    let junction = p.line(shallow).unwrap().station(2).unwrap();
    p.datums.push(ZeroDatum::new(entrance, gps_at(0.0, 0.0)));

    // Deep line shares `junction` (15 m) with Shallow and descends to 55 m.
    let deep_shots = vec![
        shot(3, 0.0, 25.0, 15.0, 35.0),
        shot(4, 0.0, 25.0, 35.0, 55.0),
    ];
    let deep = p
        .add_line(
            meta("Deep", "#aa5500"),
            StartAt::Station(junction),
            deep_shots,
        )
        .unwrap();

    // Downstream line beyond Deep, to prove hiding an intermediate line does
    // NOT disconnect or shorten distance routes.
    let deep_end = p.line(deep).unwrap().station(2).unwrap();
    let beyond_shots = vec![shot(5, 90.0, 15.0, 55.0, 55.0)];
    let beyond = p
        .add_line(
            meta("Beyond", "#558833"),
            StartAt::Station(deep_end),
            beyond_shots,
        )
        .unwrap();

    let raw = p.raw_positions();

    // 1. All visible: depth spans 5..55 m across all 6 unique stations.
    let all_depth = export_value_histogram(&p, &raw, &raw, ExportValueKind::Depth, 16, false, None);
    assert_eq!((all_depth.min, all_depth.max), (5.0, 55.0));
    assert_eq!(all_depth.counts.iter().sum::<u32>(), 6);

    // 2. Hide Deep and Beyond: depth narrows to 5..15 m, and the shared
    //    junction at 15 m is still counted once (3 stations on Shallow).
    let hidden_deep = [deep, beyond];
    let shallow_only = export_value_histogram(
        &p,
        &raw,
        &raw,
        ExportValueKind::Depth,
        16,
        false,
        Some(&hidden_deep),
    );
    assert_eq!((shallow_only.min, shallow_only.max), (5.0, 15.0));
    assert_eq!(shallow_only.counts.iter().sum::<u32>(), 3);

    // Confirm byte-exact parity with the rendered SVG under a linear palette:
    // rendering with Auto levels produces the exact same SVG as passing the
    // histogram's (min, max) explicitly (whereas the unfixed 5..55 m histogram
    // would produce much darker strokes for Shallow's 5..15 m passage).
    use crate::export::color_scale::ExportLevels;
    let render_with = |levels: Option<ExportLevels>| {
        generate_svg_string(
            &p,
            &ExportImageOptions {
                format: ImageFormat::Png,
                color_mode: ColorMode::Depth,
                depth_scale: Some(ExportColorScale {
                    palette: Some(vec!["#000000".into(), "#ffffff".into()]),
                    levels,
                }),
                hidden_line_ids: Some(hidden_deep.to_vec()),
                ..ExportImageOptions::default()
            },
        )
        .unwrap()
    };
    let svg_auto = render_with(None);
    let svg_from_histogram = render_with(Some(ExportLevels {
        min: shallow_only.min,
        max: shallow_only.max,
        gamma: 1.0,
    }));
    let svg_full_range = render_with(Some(ExportLevels {
        min: all_depth.min,
        max: all_depth.max,
        gamma: 1.0,
    }));
    assert_eq!(svg_auto, svg_from_histogram);
    assert_ne!(svg_auto, svg_full_range);

    // 3. All hidden: counts are all zero.
    let all_hidden = [shallow, deep, beyond];
    let empty_depth = export_value_histogram(
        &p,
        &raw,
        &raw,
        ExportValueKind::Depth,
        16,
        false,
        Some(&all_hidden),
    );
    assert_eq!(empty_depth.counts.len(), 16);
    assert_eq!(empty_depth.counts.iter().sum::<u32>(), 0);

    // 4. Reveal (empty slice): restores the full 5..55 m range and all 6 stations.
    let revealed =
        export_value_histogram(&p, &raw, &raw, ExportValueKind::Depth, 16, false, Some(&[]));
    assert_eq!(revealed, all_depth);

    // 5. Distance stays on the full graph even when intermediate line `deep` is hidden:
    //    `Beyond` remains reachable at 85 m (20 + 50 + 15) rather than disconnected.
    let dist_all =
        export_value_histogram(&p, &raw, &raw, ExportValueKind::Distance, 16, false, None);
    let dist_with_mid_hidden = export_value_histogram(
        &p,
        &raw,
        &raw,
        ExportValueKind::Distance,
        16,
        false,
        Some(&[deep]),
    );
    assert_eq!(dist_with_mid_hidden, dist_all);
    assert_eq!(dist_all.min, 0.0);
    assert!((dist_all.max - 85.0).abs() < 1e-6, "{dist_all:?}");
    assert_eq!(dist_all.counts.iter().sum::<u32>(), 6);
}

/// Unknown/duplicate hidden line ids, extreme bin counts, hidden-line hand Z
/// offsets, and unpositioned stations (`station_xy == None`) match `sketch()`
/// without panicking or leaking hidden offsets into the visible extent.
#[test]
fn depth_histogram_handles_adversarial_hidden_ids_hand_offsets_and_unpositioned_stations() {
    use super::super::test_helpers::shot;
    use crate::models::survey::StationPositions;
    use crate::models::StationId;

    let mut p = project("AdversarialDepth");
    let visible = p
        .add_line(
            meta("Visible", "#336699"),
            StartAt::New,
            vec![shot(1, 90.0, 10.0, 5.0, 15.0)],
        )
        .unwrap();
    let junction = p.line(visible).unwrap().station(1).unwrap();
    let hidden_line = p
        .add_line(
            meta("Hidden", "#aa5500"),
            StartAt::Station(junction),
            vec![shot(2, 0.0, 10.0, 15.0, 20.0)],
        )
        .unwrap();
    // Give the hidden line a large vertical hand offset on the shared junction
    // and its far end; hiding it must keep the visible extent at 5..15 m.
    let hidden_end = p.line(hidden_line).unwrap().station(1).unwrap();
    let hline = p.line_mut(hidden_line).unwrap();
    hline.hand_moves.insert(junction, [0.0, 0.0, 40.0]);
    hline.hand_moves.insert(hidden_end, [0.0, 0.0, 60.0]);

    let raw = p.raw_positions();

    // Unknown and duplicate ids alongside `hidden_line`, plus extreme bin counts.
    let noisy = [u32::MAX, 999_999, hidden_line, hidden_line, u32::MAX];
    let h_min_bins = export_value_histogram(
        &p,
        &raw,
        &raw,
        ExportValueKind::Depth,
        0,
        false,
        Some(&noisy),
    );
    assert_eq!((h_min_bins.min, h_min_bins.max), (5.0, 15.0));
    assert_eq!(h_min_bins.counts, vec![2]);

    let h_max_bins = export_value_histogram(
        &p,
        &raw,
        &raw,
        ExportValueKind::Depth,
        usize::MAX,
        false,
        Some(&noisy),
    );
    assert_eq!((h_max_bins.min, h_max_bins.max), (5.0, 15.0));
    assert_eq!(h_max_bins.counts.len(), 1024);
    assert_eq!(h_max_bins.counts.iter().sum::<u32>(), 2);

    // Custom StationPositions where one station on `visible` has `station_xy == None`
    // while `station_z == Some(100.0)` - must be skipped just like `sketch()`.
    struct MissingXy<'a, P: StationPositions> {
        inner: &'a P,
        missing: StationId,
    }
    impl<P: StationPositions> StationPositions for MissingXy<'_, P> {
        fn station_xy(&self, id: StationId) -> Option<[f64; 2]> {
            (id != self.missing)
                .then(|| self.inner.station_xy(id))
                .flatten()
        }
        fn station_z(&self, id: StationId) -> Option<f64> {
            if id == self.missing {
                Some(100.0)
            } else {
                self.inner.station_z(id)
            }
        }
    }
    let partial = MissingXy {
        inner: &raw,
        missing: junction,
    };
    let h_partial = export_value_histogram(
        &p,
        &partial,
        &raw,
        ExportValueKind::Depth,
        8,
        false,
        Some(&[hidden_line]),
    );
    // Station `junction` (z=100.0, xy=None) is skipped: extent stays 5..15 from
    // visible's shot readings and station 0, and only 1 positioned station is binned.
    assert_eq!((h_partial.min, h_partial.max), (5.0, 15.0));
    assert_eq!(h_partial.counts.iter().sum::<u32>(), 1);
}

/// Hiding a line leaves it out of the picture.
#[test]
fn a_hidden_line_is_not_drawn() {
    let Cave { project, north, .. } = cave();
    let mut options = labelled(false);
    options.hidden_line_ids = Some(vec![north]);
    let names = texts(
        &generate_svg_string(&project, &options).unwrap(),
        "line-names",
    );
    assert!(!names.contains(&"North".to_string()), "{names:?}");
    assert!(names.contains(&"Trunk".to_string()), "{names:?}");
}

/// Same project, same bytes; PNG and PDF write through the shared writers.
#[test]
fn rendering_is_deterministic_and_every_format_writes() {
    let Cave { project, .. } = cave();
    let options = labelled(true);
    assert_eq!(
        generate_svg_string(&project, &options).unwrap(),
        generate_svg_string(&project, &options).unwrap()
    );
    let dir = tempfile::TempDir::new().unwrap();
    for format in [ImageFormat::Svg, ImageFormat::Png, ImageFormat::Pdf] {
        let path = dir.path().join(format!("map.{format:?}"));
        let options = ExportImageOptions {
            format,
            color_mode: ColorMode::Depth,
            ..ExportImageOptions::default()
        };
        export_image(&project, &path, &options).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > 0);
    }
}

/// The adjusted positions draw the solved loop: the rendering changes when
/// the Computed View moves stations, and is the measured one otherwise.
#[test]
fn the_rendering_follows_the_positions_it_is_given() {
    let Cave { project, .. } = cave();
    let options = labelled(true);
    let adjusted =
        project.adjusted_positions(&crate::models::config::ClosureAdjustmentConfig::default());
    let measured = generate_svg_string(&project, &options).unwrap();
    let solved = super::generate_svg_string_with_positions(
        &project,
        &options,
        &adjusted,
        &project.raw_positions(),
    )
    .unwrap();
    assert_ne!(
        measured, solved,
        "the Batch loop is solved in the Computed View"
    );
}

/// A plain survey (one line, a datum at its start) renders exactly what the
/// 0.6.0 renderer drew for the same survey: the pinned bytes below are the
/// legacy renderer's output, captured before it was deleted (with station
/// IDs, then with station names; this survey's names are its ids).
#[test]
fn a_simple_survey_renders_the_legacy_bytes() {
    let mut p = project("Simple");
    let shots = run(0, 3, 60.0, 10.0, 2.0, 1.0);
    let main = p
        .add_line(meta("Main", "#336699"), StartAt::New, shots)
        .unwrap();
    let start = p.line(main).unwrap().start;
    p.datums.push(ZeroDatum::new(start, gps_at(0.0, 0.0)));
    assert!(p.validate().is_empty());

    assert_eq!(
        generate_svg_string(&p, &labelled(true)).unwrap(),
        LEGACY_SIMPLE_IDS_SVG
    );
    assert_eq!(
        generate_svg_string(&p, &labelled(false)).unwrap(),
        LEGACY_SIMPLE_IDS_SVG.replace("station-labels", "station-names")
    );
}

/// The 0.6.0 renderer's SVG of [`a_simple_survey_renders_the_legacy_bytes`]'s
/// survey with station IDs labelled.
const LEGACY_SIMPLE_IDS_SVG: &str = r##"<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="800.00" height="492.62" viewBox="-1.3 -16.2 28.4 17.5">
<rect x="-1.3" y="-16.2" width="28.4" height="17.5" fill="#ffffff"/>
<g class="shots" stroke="#000000" fill="none" stroke-linejoin="round" stroke-linecap="round">
<polyline points="0.00,-0.00 8.62,-4.97 17.23,-9.95 25.85,-14.92" stroke-width="0.03554448137545405"/>
</g>
<g class="zero-datums" fill="#000000">
<polygon points="0.00,-0.25 0.06,-0.09 0.24,-0.08 0.10,0.03 0.15,0.20 0.00,0.11 -0.15,0.20 -0.10,0.03 -0.24,-0.08 -0.06,-0.09"/>
</g>
<g class="station-labels" font-family="sans-serif" font-size="0.39" fill="#000000" stroke="#ffffff" stroke-width="0.11" paint-order="stroke fill" text-anchor="middle" dominant-baseline="central">
<text x="8.78" y="-4.70">1</text>
<text x="17.39" y="-9.67">2</text>
<text x="26.13" y="-15.08">3</text>
</g>
<g class="line-names" font-family="sans-serif" font-size="0.39" fill="#000000" stroke="#ffffff" stroke-width="0.11" paint-order="stroke fill" text-anchor="middle" dominant-baseline="central">
<text x="12.93" y="-7.46">Main</text>
</g>
</svg>
"##;

/// RS-FX5, the user's example ([`dotted_twelve`]): Branch shows Main's 12 at
/// its start (dotted) and its own 12 further on. The image labels each
/// station once by its shown name, so "12" is drawn twice, once at the
/// junction (Main's 12, one label for both lines) and once at Branch's own
/// station: two points, two labels, nothing joined. In Station ID mode the
/// two labels are the two Station IDs.
#[test]
fn a_lines_own_12_is_labelled_beside_the_dotted_junction() {
    let fixture = dotted_twelve();
    let names = texts(
        &generate_svg_string(&fixture.project, &labelled(false)).unwrap(),
        "station-names",
    );
    assert_eq!(names.iter().filter(|n| *n == "12").count(), 2, "{names:?}");
    let ids = texts(
        &generate_svg_string(&fixture.project, &labelled(true)).unwrap(),
        "station-labels",
    );
    for station in [fixture.junction, fixture.own_12] {
        assert_eq!(
            ids.iter().filter(|t| **t == station.to_string()).count(),
            1,
            "{ids:?}"
        );
    }
}
