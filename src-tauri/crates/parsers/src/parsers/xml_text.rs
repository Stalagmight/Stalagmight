//! The text of one XML element, put together from the reader's events (GPX,
//! TML and TMLU).
//!
//! quick-xml reports `a &amp; <![CDATA[b]]>` as Text, `GeneralRef`, Text and
//! `CData`, so one event is not one value. Each piece is decoded on its own as
//! it arrives. Decoding the joined pieces instead would read things the file
//! does not say: a comment inside `&am<!-- -->p;` would complete the reference,
//! and a CDATA section, whose text is literal, would have its `&amp;` decoded.

use quick_xml::escape::{unescape, EscapeError};

/// The decoded text of the element being read.
#[derive(Debug, Default)]
pub(super) struct ElementText {
    value: String,
    /// The first piece that could not be decoded. The rest of the text is then
    /// not what the file meant, so none of it is handed out.
    malformed: Option<EscapeError>,
}

impl ElementText {
    /// Add the text between two pieces of markup, as the file writes it.
    pub(super) fn push_text(&mut self, escaped: &str) {
        match unescape(escaped) {
            Ok(text) => self.value.push_str(&text),
            Err(e) => self.malformed = self.malformed.take().or(Some(e)),
        }
    }

    /// Add the reference `&name;`.
    pub(super) fn push_reference(&mut self, name: &str) {
        self.push_text(&format!("&{name};"));
    }

    /// Add the content of a CDATA section, which is literal.
    pub(super) fn push_cdata(&mut self, literal: &str) {
        self.value.push_str(literal);
    }

    /// Hand out the text and start over for the next element.
    pub(super) fn take(&mut self) -> Result<String, EscapeError> {
        let value = std::mem::take(&mut self.value);
        match self.malformed.take() {
            Some(e) => Err(e),
            None => Ok(value),
        }
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod tests {
    use super::ElementText;

    #[test]
    fn each_piece_is_decoded_on_its_own() {
        let mut text = ElementText::default();
        text.push_text("a ");
        text.push_reference("amp");
        text.push_cdata("&amp;");
        text.push_reference("#233");
        assert_eq!(text.take().unwrap(), "a &&amp;\u{e9}");
        assert_eq!(text.take().unwrap(), "", "taking starts over");
    }

    #[test]
    fn one_malformed_piece_spoils_the_text_and_not_the_next_one() {
        for (first, second) in [("&am", "p;"), ("ok", "& b"), ("&nosuch;", "ok")] {
            let mut text = ElementText::default();
            text.push_text(first);
            text.push_text(second);
            assert!(text.take().is_err(), "{first} {second}");
            text.push_text("next");
            assert_eq!(text.take().unwrap(), "next");
        }
    }
}
