//! Streaming credit dictionary and deferred references from lines and shots.

use std::fmt;
use std::sync::Arc;

use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::models::{Person, SurveyCredit, MAX_PERSON_EMAIL_BYTES, MAX_PERSON_NAME_BYTES};

use super::super::{types::MAX_PEOPLE_PER_CREDIT, DecodeError, Limit, MAX_INTEGER};
use super::{
    check_members, known, parse_date, seen, skip_unknown, value, Ctx, Key, Loc, OtherKeys,
};

pub(in super::super) struct CreditsSeed<'c, 'l> {
    pub(in super::super) ctx: &'c mut Ctx<'l>,
    pub(in super::super) out: &'c mut Vec<Arc<SurveyCredit>>,
}

impl<'de> DeserializeSeed<'de> for CreditsSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for CreditsSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of credit objects")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        loop {
            self.ctx.loc = Loc::Element("credits", self.out.len());
            let Some(entry) = seq.next_element_seed(CreditSeed { ctx: self.ctx })? else {
                return Ok(());
            };
            let Credit::Inline(credit) = entry else {
                return Err(self.ctx.bad("expected a credit object"));
            };
            // Empty teams still occupy slots. Bound slots separately from people.
            let max = self.ctx.limits.credit_people;
            if self.out.len() >= max {
                return Err(self.ctx.fail(DecodeError::TooComplex {
                    limit: Limit::CreditPeople,
                    max,
                }));
            }
            self.out.push(credit);
        }
    }
}

pub(super) enum Credit {
    Nobody,
    Inline(Arc<SurveyCredit>),
    Index(u64),
}

impl Credit {
    pub(super) fn resolve(
        self,
        credits: &[Arc<SurveyCredit>],
        at: impl FnOnce() -> String,
    ) -> Result<Option<Arc<SurveyCredit>>, DecodeError> {
        match self {
            Self::Nobody => Ok(None),
            Self::Inline(credit) => Ok(Some(credit)),
            Self::Index(i) => {
                let credit = usize::try_from(i)
                    .ok()
                    .and_then(|i| credits.get(i))
                    .ok_or_else(|| DecodeError::BadValue {
                        at: at(),
                        message: format!("credit index {i} is outside the credits array"),
                    })?;
                Ok(Some(Arc::clone(credit)))
            }
        }
    }
}

pub(super) struct CreditSeed<'c, 'l> {
    pub(super) ctx: &'c mut Ctx<'l>,
}

impl<'de> DeserializeSeed<'de> for CreditSeed<'_, '_> {
    type Value = Credit;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for CreditSeed<'_, '_> {
    type Value = Credit;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a credit index, credit object or null")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(Credit::Nobody)
    }

    fn visit_u64<E: de::Error>(self, i: u64) -> Result<Self::Value, E> {
        if i > MAX_INTEGER {
            return Err(self.ctx.bad(format!("credit index exceeds {MAX_INTEGER}")));
        }
        Ok(Credit::Index(i))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        const KEYS: [&str; 3] = ["surveyors", "explorers", "date"];
        let ctx = self.ctx;
        let mut credit = SurveyCredit::default();
        let mut mask = 0;
        let mut others = OtherKeys::new();
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            match index {
                0 | 1 => {
                    let (out, other_role) = if index == 0 {
                        (&mut credit.surveyors, credit.explorers.len())
                    } else {
                        (&mut credit.explorers, credit.surveyors.len())
                    };
                    ctx.field = KEYS[index];
                    map.next_value_seed(PeopleSeed {
                        ctx: &mut *ctx,
                        out,
                        other_role,
                    })?;
                    ctx.field = "";
                }
                _ => {
                    let text: String = value(&mut map, ctx, "date")?;
                    ctx.field = "date";
                    credit.date = Some(
                        parse_date(&text)
                            .ok_or_else(|| ctx.bad(format!("{text:?} is not a date")))?,
                    );
                    ctx.field = "";
                }
            }
        }
        Ok(Credit::Inline(ctx.intern(credit)))
    }
}

struct PeopleSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
    out: &'c mut Vec<Person>,
    other_role: usize,
}

impl<'de> DeserializeSeed<'de> for PeopleSeed<'_, '_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for PeopleSeed<'_, '_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of people")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while let Some(person) = seq.next_element_seed(PersonSeed {
            ctx: &mut *self.ctx,
        })? {
            if self.other_role + self.out.len() >= MAX_PEOPLE_PER_CREDIT {
                return Err(self.ctx.fail(DecodeError::TooComplex {
                    limit: Limit::CreditPeople,
                    max: MAX_PEOPLE_PER_CREDIT,
                }));
            }
            self.ctx.count(Limit::CreditPeople, 1)?;
            self.out.push(person);
        }
        Ok(())
    }
}

struct PersonSeed<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
}

impl<'de> DeserializeSeed<'de> for PersonSeed<'_, '_> {
    type Value = Person;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Person, D::Error> {
        d.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for PersonSeed<'_, '_> {
    type Value = Person;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a person {name, email?}")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Person, A::Error> {
        const KEYS: [&str; 2] = ["name", "email"];
        let ctx = self.ctx;
        let mut mask = 0;
        let mut others = OtherKeys::new();
        let mut name = None;
        let mut email = None;
        while let Some(key) = map.next_key::<Key<'de>>()? {
            let key = key.0;
            check_members(ctx, mask, &others)?;
            let Some(index) = known(&KEYS, &key) else {
                skip_unknown(&mut map, ctx, &mut others, &key)?;
                continue;
            };
            seen(ctx, &mut mask, index, &key)?;
            let (field, max) = if index == 0 {
                (&mut name, MAX_PERSON_NAME_BYTES)
            } else {
                (&mut email, MAX_PERSON_EMAIL_BYTES)
            };
            ctx.field = KEYS[index];
            *field = Some(map.next_value_seed(PersonText { ctx, max })?);
            ctx.field = "";
        }
        let name = name.ok_or_else(|| ctx.missing("name"))?;
        Ok(Person { name, email })
    }
}

/// Check decoded UTF-8 length before copying an input string into the model.
struct PersonText<'c, 'l> {
    ctx: &'c mut Ctx<'l>,
    max: usize,
}

impl<'de> DeserializeSeed<'de> for PersonText<'_, '_> {
    type Value = String;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<String, D::Error> {
        d.deserialize_str(self)
    }
}

impl Visitor<'_> for PersonText<'_, '_> {
    type Value = String;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a credit name or email")
    }
    fn visit_str<E: de::Error>(self, text: &str) -> Result<String, E> {
        if text.len() > self.max {
            return Err(self
                .ctx
                .bad(format!("credit field exceeds {} UTF-8 bytes", self.max)));
        }
        Ok(text.to_owned())
    }
}
