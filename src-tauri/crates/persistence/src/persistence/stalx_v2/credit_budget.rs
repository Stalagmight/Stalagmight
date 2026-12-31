//! Limits on the teams expanded into line summaries and IPC responses.

use super::types::{DecodeOptions, Limit, MAX_PEOPLE_PER_CREDIT};
use crate::models::SurveyCredit;

pub(super) struct CreditBudget {
    people: usize,
    bytes: usize,
    max_people: usize,
    max_bytes: usize,
}

impl CreditBudget {
    pub(super) fn new(options: &DecodeOptions) -> Self {
        Self {
            people: 0,
            bytes: 0,
            max_people: options.limits.credit_people,
            max_bytes: Limit::CreditBytes.cap(&options.limits, options.max_file_bytes),
        }
    }

    /// Charge each distinct team once per line, including separator space
    /// and emails used for identity even when only names are displayed.
    pub(super) fn charge(&mut self, team: &SurveyCredit) -> Result<(), (Limit, usize)> {
        let count = team.people_count();
        if count > MAX_PEOPLE_PER_CREDIT {
            return Err((Limit::CreditPeople, MAX_PEOPLE_PER_CREDIT));
        }
        self.people = self.people.saturating_add(count);
        if self.people > self.max_people {
            return Err((Limit::CreditPeople, self.max_people));
        }
        for person in team.surveyors.iter().chain(&team.explorers) {
            let bytes = person.name.len() + person.email.as_ref().map_or(0, String::len) + 2;
            self.bytes = self.bytes.saturating_add(bytes);
            if self.bytes > self.max_bytes {
                return Err((Limit::CreditBytes, self.max_bytes));
            }
        }
        Ok(())
    }
}
