//! Shared XML 1.0 text safety for Stalagmight's XML-based exporters
//! (Ariane `.tml`/`.tmlu`, Subsurface dive-profile XML, and SVG/image export).
//!
//! XML 1.0 restricts document text to the `Char` production:
//! `#x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]`.
//! Characters outside this set are forbidden even as numeric character
//! references, and `quick_xml::events::BytesText::new` only escapes XML markup
//! metacharacters (`&`, `<`, `>`, `"`, `'`), writing illegal characters as raw
//! bytes that make strict XML readers reject the entire document.

use std::borrow::Cow;
use std::io::Write;

use anyhow::Result;
use quick_xml::events::{BytesEnd, BytesStart, BytesText, Event};
use quick_xml::Writer;

/// Returns `true` when `c` is forbidden by the XML 1.0 `Char` production and
/// cannot legally appear anywhere in an XML 1.0 document (not even as a
/// numeric character reference).
///
/// For a Rust `char` (which already excludes UTF-16 surrogates and values
/// above `U+10FFFF`), this is exactly:
/// - C0 control characters `0x00..=0x1F` other than tab (`\t`), LF (`\n`),
///   and CR (`\r`).
/// - Unicode noncharacters `U+FFFE` and `U+FFFF` (excluded from
///   `[#xE000-#xFFFD]`).
///
/// Unicode noncharacters `U+FDD0..=U+FDEF` are deliberately NOT dropped:
/// XML 1.0 permits them (they sit inside `[#xE000-#xFFFD]`).
pub(super) fn is_xml_illegal_char(c: char) -> bool {
    let u = c as u32;
    (u < 0x20 && c != '\t' && c != '\n' && c != '\r') || u == 0xFFFE || u == 0xFFFF
}

/// Strips XML 1.0 illegal characters from `s`, returning the sanitized text
/// together with the count of removed characters.
///
/// Fast-paths clean strings with zero allocation (`Cow::Borrowed`).
pub(super) fn sanitize_xml_text(s: &str) -> (Cow<'_, str>, usize) {
    if !s.chars().any(is_xml_illegal_char) {
        return (Cow::Borrowed(s), 0);
    }
    let mut out = String::with_capacity(s.len());
    let mut stripped = 0usize;
    for c in s.chars() {
        if is_xml_illegal_char(c) {
            stripped += 1;
        } else {
            out.push(c);
        }
    }
    (Cow::Owned(out), stripped)
}

/// Writes `<tag>text</tag>` after stripping XML 1.0 illegal characters and
/// letting `quick_xml` escape XML markup metacharacters.
///
/// Returns the number of stripped XML 1.0 illegal characters so callers can
/// report sanitization when anything was removed.
pub(super) fn write_sanitized_text_element<W: Write>(
    writer: &mut Writer<W>,
    tag: &str,
    text: &str,
) -> Result<usize> {
    let (clean, stripped) = sanitize_xml_text(text);
    writer.write_event(Event::Start(BytesStart::new(tag)))?;
    writer.write_event(Event::Text(BytesText::new(clean.as_ref())))?;
    writer.write_event(Event::End(BytesEnd::new(tag)))?;
    Ok(stripped)
}

/// Escapes the five XML metacharacters (`&`, `<`, `>`, `"`, `'`) and drops
/// XML 1.0 illegal characters so user free-text is safe inside hand-formatted
/// XML/SVG `<text>` elements.
pub(super) fn escape_xml_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if is_xml_illegal_char(c) => {}
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn illegal_char_predicate_matches_xml_1_0_char_production() {
        for code in 0x00u32..=0x1Fu32 {
            let c = char::from_u32(code).unwrap();
            let expected_illegal = !matches!(c, '\t' | '\n' | '\r');
            assert_eq!(is_xml_illegal_char(c), expected_illegal, "C0 U+{code:04X}");
        }
        assert!(!is_xml_illegal_char(' '));
        assert!(!is_xml_illegal_char('\u{200B}')); // ZWSP (station/shot comment marker)
        assert!(!is_xml_illegal_char('\u{D7FF}'));
        assert!(!is_xml_illegal_char('\u{E000}'));
        assert!(!is_xml_illegal_char('\u{FDD0}'));
        assert!(!is_xml_illegal_char('\u{FDEF}'));
        assert!(!is_xml_illegal_char('\u{FFFD}'));
        assert!(is_xml_illegal_char('\u{FFFE}'));
        assert!(is_xml_illegal_char('\u{FFFF}'));
        assert!(!is_xml_illegal_char('\u{10000}'));
        assert!(!is_xml_illegal_char('\u{10FFFF}'));
    }

    #[test]
    fn sanitize_xml_text_borrows_clean_input_and_counts_removed_chars() {
        let clean = "Alpha\tBeta\nGamma\rDelta & <tag> \u{200B}caf\u{00E9} \u{1F30A}";
        let (out, stripped) = sanitize_xml_text(clean);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, clean);
        assert_eq!(stripped, 0);

        let dirty = "Alpha\u{000B}Beta\u{000C}Gamma\u{0000}\u{FFFE}\u{FFFF}Delta";
        let (out, stripped) = sanitize_xml_text(dirty);
        assert!(matches!(out, Cow::Owned(_)));
        assert_eq!(out, "AlphaBetaGammaDelta");
        assert_eq!(stripped, 5);
    }

    #[test]
    fn write_sanitized_text_element_strips_illegal_chars_and_escapes_markup() {
        let mut buf = Vec::new();
        let mut writer = Writer::new(Cursor::new(&mut buf));
        let stripped = write_sanitized_text_element(
            &mut writer,
            "Comment",
            "Alpha\u{000B} & <Beta>\t\n]]>\u{FFFF}",
        )
        .unwrap();
        assert_eq!(stripped, 2);

        let xml = String::from_utf8(buf).unwrap();
        assert_eq!(xml, "<Comment>Alpha &amp; &lt;Beta&gt;\t\n]]&gt;</Comment>");
        assert!(!xml.as_bytes().contains(&0x0B));
        assert!(!xml.contains('\u{FFFF}'));
    }

    #[test]
    fn escape_xml_text_escapes_metacharacters_and_drops_illegal_chars() {
        assert_eq!(
            escape_xml_text("A\u{000B}&<B>\"'\t\n\u{FFFE}"),
            "A&amp;&lt;B&gt;&quot;&apos;\t\n"
        );
    }
}
