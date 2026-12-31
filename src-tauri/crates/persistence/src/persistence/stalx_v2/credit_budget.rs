//! Translate between model credit budgets and file limits.

use super::types::{DecodeOptions, Limit};
use crate::models::{CreditBudget, CreditLimit};

pub(super) fn for_decode(options: &DecodeOptions) -> CreditBudget {
    CreditBudget::new(
        options.limits.credit_people,
        Limit::CreditBytes.cap(&options.limits, options.max_file_bytes),
    )
}

pub(super) fn file_limit(limit: CreditLimit) -> (Limit, usize) {
    match limit {
        CreditLimit::People { max, .. } => (Limit::CreditPeople, max),
        CreditLimit::Bytes { max, .. } => (Limit::CreditBytes, max),
    }
}
