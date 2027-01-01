//! Streaming single-pass readers for secondary record arrays (`sections`,
//! `datums`, `placements`, `closures`, `ignored_warnings`).

use std::fmt;

use serde::de::{DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::models::survey::{ClosureEnd, ClosureStrategy, LoopClosure, Placement, ZeroDatum};
use crate::models::{GpsCoordinates, LineId, Section, SectionId, StationId};

use super::super::tokens;
use super::super::types::{IgnoredWarning, Limit};
use super::super::write::parse_time;
use super::super::MAX_INTEGER;
use super::{check_members, known, seen, skip_unknown, value, Ctx, Key, Loc, OtherKeys};

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

pub(in super::super) struct SectionsSeed<'c, 'l> {
    pub(in super::super) ctx: &'c mut Ctx<'l>,
    pub(in super::super) out: &'c mut Vec<Section>,
}

impl<'de> DeserializeSeed<'de> for SectionsSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for SectionsSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of section records")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let mut element = 0;
        loop {
            self.ctx.loc = Loc::Element("sections", element);
            self.ctx.field = "";
            let Some(section) = seq.next_element_seed(SectionSeed {
                ctx: &mut *self.ctx,
            })?
            else {
                return Ok(());
            };
            self.ctx.count(Limit::Sections, 1)?;
            self.out.push(section);
            element += 1;
        }
    }
}

struct SectionSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
}

impl<'de> DeserializeSeed<'de> for SectionSeed<'_, '_> {
    type Value = Section;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Section, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for SectionSeed<'_, '_> {
    type Value = Section;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a section object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Section, A::Error> {
        const KEYS: [&str; 3] = ["id", "name", "color"];
        let ctx = self.ctx;
        let mut mask = 0;
        let mut others = OtherKeys::new();
        let (mut id, mut name, mut color): (Option<SectionId>, Option<String>, Option<String>) =
            (None, None, None);
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            match index {
                0 => id = Some(value(&mut map, ctx, "id")?),
                1 => name = Some(value(&mut map, ctx, "name")?),
                _ => color = Some(value(&mut map, ctx, "color")?),
            }
        }
        Ok(Section {
            id: id.ok_or_else(|| ctx.missing("id"))?,
            name: name.ok_or_else(|| ctx.missing("name"))?,
            color: color.ok_or_else(|| ctx.missing("color"))?,
        })
    }
}

// ---------------------------------------------------------------------------
// Datums
// ---------------------------------------------------------------------------

pub(in super::super) struct DatumsSeed<'c, 'l> {
    pub(in super::super) ctx: &'c mut Ctx<'l>,
    pub(in super::super) out: &'c mut Vec<ZeroDatum>,
}

impl<'de> DeserializeSeed<'de> for DatumsSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for DatumsSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of datum records")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let mut element = 0;
        loop {
            self.ctx.loc = Loc::Element("datums", element);
            self.ctx.field = "";
            let Some(datum) = seq.next_element_seed(DatumSeed {
                ctx: &mut *self.ctx,
            })?
            else {
                return Ok(());
            };
            self.ctx.count(Limit::Datums, 1)?;
            self.out.push(datum);
            element += 1;
        }
    }
}

struct DatumSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
}

impl<'de> DeserializeSeed<'de> for DatumSeed<'_, '_> {
    type Value = ZeroDatum;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<ZeroDatum, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for DatumSeed<'_, '_> {
    type Value = ZeroDatum;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a datum object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<ZeroDatum, A::Error> {
        const KEYS: [&str; 8] = [
            "station",
            "via",
            "lat",
            "lon",
            "depth",
            "accuracy",
            "entrance",
            "correction",
        ];
        let ctx = self.ctx;
        let mut mask = 0;
        let mut others = OtherKeys::new();
        let mut station: Option<StationId> = None;
        let mut via: Option<LineId> = None;
        let mut lat: Option<f64> = None;
        let mut lon: Option<f64> = None;
        let mut depth: Option<f64> = None;
        let mut accuracy: Option<f64> = None;
        let mut entrance: Option<bool> = None;
        let mut correction: Option<[f64; 2]> = None;
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            match index {
                0 => station = Some(value(&mut map, ctx, "station")?),
                1 => via = Some(value(&mut map, ctx, "via")?),
                2 => lat = Some(value(&mut map, ctx, "lat")?),
                3 => lon = Some(value(&mut map, ctx, "lon")?),
                4 => depth = Some(value(&mut map, ctx, "depth")?),
                5 => accuracy = Some(value(&mut map, ctx, "accuracy")?),
                6 => entrance = Some(value(&mut map, ctx, "entrance")?),
                _ => correction = Some(value(&mut map, ctx, "correction")?),
            }
        }
        Ok(ZeroDatum {
            station: station.ok_or_else(|| ctx.missing("station"))?,
            via,
            gps: GpsCoordinates {
                latitude: lat.ok_or_else(|| ctx.missing("lat"))?,
                longitude: lon.ok_or_else(|| ctx.missing("lon"))?,
                depth_reference: depth.unwrap_or(0.0),
            },
            accuracy_m: accuracy,
            entrance,
            correction,
        })
    }
}

// ---------------------------------------------------------------------------
// Placements
// ---------------------------------------------------------------------------

pub(in super::super) struct PlacementsSeed<'c, 'l> {
    pub(in super::super) ctx: &'c mut Ctx<'l>,
    pub(in super::super) out: &'c mut Vec<Placement>,
}

impl<'de> DeserializeSeed<'de> for PlacementsSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for PlacementsSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of placement records")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let mut element = 0;
        loop {
            self.ctx.loc = Loc::Element("placements", element);
            self.ctx.field = "";
            let Some(placement) = seq.next_element_seed(PlacementSeed {
                ctx: &mut *self.ctx,
            })?
            else {
                return Ok(());
            };
            self.ctx.count(Limit::Placements, 1)?;
            self.out.push(placement);
            element += 1;
        }
    }
}

struct PlacementSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
}

impl<'de> DeserializeSeed<'de> for PlacementSeed<'_, '_> {
    type Value = Placement;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Placement, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for PlacementSeed<'_, '_> {
    type Value = Placement;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a placement object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Placement, A::Error> {
        const KEYS: [&str; 3] = ["station", "x", "y"];
        let ctx = self.ctx;
        let mut mask = 0;
        let mut others = OtherKeys::new();
        let (mut station, mut x, mut y): (Option<StationId>, Option<f64>, Option<f64>) =
            (None, None, None);
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            match index {
                0 => station = Some(value(&mut map, ctx, "station")?),
                1 => x = Some(value(&mut map, ctx, "x")?),
                _ => y = Some(value(&mut map, ctx, "y")?),
            }
        }
        Ok(Placement {
            station: station.ok_or_else(|| ctx.missing("station"))?,
            x: x.ok_or_else(|| ctx.missing("x"))?,
            y: y.ok_or_else(|| ctx.missing("y"))?,
        })
    }
}

// ---------------------------------------------------------------------------
// Closures
// ---------------------------------------------------------------------------

pub(in super::super) struct ClosuresSeed<'c, 'l> {
    pub(in super::super) ctx: &'c mut Ctx<'l>,
    pub(in super::super) out: &'c mut Vec<LoopClosure>,
}

impl<'de> DeserializeSeed<'de> for ClosuresSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for ClosuresSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of closure records")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let mut element = 0;
        loop {
            self.ctx.loc = Loc::Element("closures", element);
            self.ctx.field = "";
            let Some(closure) = seq.next_element_seed(ClosureSeed {
                ctx: &mut *self.ctx,
            })?
            else {
                return Ok(());
            };
            self.ctx.count(Limit::Closures, 1)?;
            self.out.push(closure);
            element += 1;
        }
    }
}

struct ClosureSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
}

impl<'de> DeserializeSeed<'de> for ClosureSeed<'_, '_> {
    type Value = LoopClosure;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<LoopClosure, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for ClosureSeed<'_, '_> {
    type Value = LoopClosure;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a closure object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<LoopClosure, A::Error> {
        const KEYS: [&str; 7] = ["id", "a", "a_via", "b", "b_via", "strategy", "archived"];
        let ctx = self.ctx;
        let mut mask = 0;
        let mut others = OtherKeys::new();
        let mut id: Option<u64> = None;
        let mut a: Option<StationId> = None;
        let mut a_via: Option<LineId> = None;
        let mut b: Option<StationId> = None;
        let mut b_via: Option<LineId> = None;
        let mut strategy = ClosureStrategy::Batch;
        let mut archived = None;
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            match index {
                0 => {
                    let v: u64 = value(&mut map, ctx, "id")?;
                    if v > MAX_INTEGER {
                        ctx.field = "id";
                        return Err(ctx.bad(format!("{v} is above {MAX_INTEGER}")));
                    }
                    id = Some(v);
                }
                1 => a = Some(value(&mut map, ctx, "a")?),
                2 => a_via = Some(value(&mut map, ctx, "a_via")?),
                3 => b = Some(value(&mut map, ctx, "b")?),
                4 => b_via = Some(value(&mut map, ctx, "b_via")?),
                5 => {
                    let token: Key<'de> = value(&mut map, ctx, "strategy")?;
                    strategy = tokens::parse_strategy(&token.0).unwrap_or_else(|| {
                        ctx.unknown_value("strategy", &token.0);
                        ClosureStrategy::Batch
                    });
                }
                _ => {
                    let token: Key<'de> = value(&mut map, ctx, "archived")?;
                    archived = match token.0.as_ref() {
                        "a" => Some(ClosureEnd::A),
                        "b" => Some(ClosureEnd::B),
                        other => {
                            ctx.unknown_value("archived", other);
                            None
                        }
                    };
                }
            }
        }
        Ok(LoopClosure {
            id: id.ok_or_else(|| ctx.missing("id"))?,
            a: a.ok_or_else(|| ctx.missing("a"))?,
            a_via,
            b: b.ok_or_else(|| ctx.missing("b"))?,
            b_via,
            strategy,
            archived,
        })
    }
}

// ---------------------------------------------------------------------------
// Ignored warnings
// ---------------------------------------------------------------------------

pub(in super::super) struct IgnoredWarningsSeed<'c, 'l> {
    pub(in super::super) ctx: &'c mut Ctx<'l>,
    pub(in super::super) out: &'c mut Vec<IgnoredWarning>,
    pub(in super::super) keep: bool,
}

impl<'de> DeserializeSeed<'de> for IgnoredWarningsSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for IgnoredWarningsSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of ignored warning records")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let mut element = 0;
        loop {
            self.ctx.loc = Loc::Element("ignored_warnings", element);
            self.ctx.field = "";
            let Some(warning) = seq.next_element_seed(IgnoreSeed {
                ctx: &mut *self.ctx,
                keep: self.keep,
            })?
            else {
                return Ok(());
            };
            self.ctx.count(Limit::IgnoredWarnings, 1)?;
            if let Some(w) = warning {
                self.out.push(w);
            }
            element += 1;
        }
    }
}

struct IgnoreSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
    keep: bool,
}

impl<'de> DeserializeSeed<'de> for IgnoreSeed<'_, '_> {
    type Value = Option<IgnoredWarning>;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for IgnoreSeed<'_, '_> {
    type Value = Option<IgnoredWarning>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an ignored warning object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        const KEYS: [&str; 4] = ["shot", "code", "at", "comment"];
        let ctx = self.ctx;
        let mut mask = 0;
        let mut others = OtherKeys::new();
        let mut shot: Option<Key<'de>> = None;
        let mut code: Option<Key<'de>> = None;
        let mut at = None;
        let mut comment: Option<Key<'de>> = None;
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            match index {
                0 => shot = Some(value(&mut map, ctx, "shot")?),
                1 => code = Some(value(&mut map, ctx, "code")?),
                2 => {
                    let text: Key<'de> = value(&mut map, ctx, "at")?;
                    ctx.field = "at";
                    let parsed = parse_time(&text.0).ok_or_else(|| {
                        ctx.bad(format!("{:?} is not an RFC 3339 time", text.0.as_ref()))
                    })?;
                    ctx.field = "";
                    at = Some(parsed);
                }
                _ => comment = Some(value(&mut map, ctx, "comment")?),
            }
        }
        let shot = shot.ok_or_else(|| ctx.missing("shot"))?;
        let code = code.ok_or_else(|| ctx.missing("code"))?;
        let at = at.ok_or_else(|| ctx.missing("at"))?;
        if !self.keep {
            return Ok(None);
        }
        Ok(Some(IgnoredWarning {
            shot: shot.0.into_owned(),
            code: code.0.into_owned(),
            at,
            comment: comment.map(|c| c.0.into_owned()),
        }))
    }
}
