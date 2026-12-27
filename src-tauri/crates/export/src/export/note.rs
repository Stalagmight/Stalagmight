//! What an export has to tell the user about the file it wrote.

use serde::Serialize;
use ts_rs::TS;

/// One export note: a fact the FILE carries and the project does not, or the
/// other way round. Not a warning that something failed: the export succeeded,
/// and this is the only moment the user is looking at it.
///
/// `code` is stable and never prose: the copy is the frontend's
/// (`dialogs.export.notes.<code>`), so it can be translated and pluralised.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "../../bindings/")]
pub struct ExportNote {
    pub code: &'static str,
    /// How many things the note is about (it picks the singular or the plural
    /// copy); `None` for a note about the whole file.
    pub count: Option<usize>,
}

impl ExportNote {
    /// A note about the whole file.
    pub(super) fn about_the_file(code: &'static str) -> Self {
        Self { code, count: None }
    }

    /// A note about `count` things, or `None` when there are none to tell of.
    pub(super) fn counted(code: &'static str, count: usize) -> Option<Self> {
        (count > 0).then_some(Self {
            code,
            count: Some(count),
        })
    }
}
