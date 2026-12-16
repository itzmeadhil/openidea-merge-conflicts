//! Finding Git conflict blocks in a text and computing their resolutions.
//!
//! A block is `<<<<<<<` (current), an optional `|||||||` (common ancestor, diff3 style),
//! `=======`, then `>>>>>>>` (incoming). Marker lines are whole lines; columns are UTF-16
//! as the editor API expects.

use openidea_plugin::{Position, Range, TextEdit};

/// A document's text with the byte offset of every line start.
pub struct Text {
    text: String,
    starts: Vec<usize>,
}

impl Text {
    pub fn new(text: String) -> Self {
        let starts = std::iter::once(0).chain(text.match_indices('\n').map(|(i, _)| i + 1)).collect();
        Self { text, starts }
    }

    pub fn line_count(&self) -> u32 {
        self.starts.len() as u32
    }

    /// Line `i` without its line ending.
    pub fn line(&self, i: u32) -> &str {
        let i = i as usize;
        let end = self.starts.get(i + 1).map_or(self.text.len(), |next| next - 1);
        let line = &self.text[self.starts[i]..end];
        line.strip_suffix('\r').unwrap_or(line)
    }

    /// Lines `from..to` (exclusive), line endings included.
    pub fn lines(&self, from: u32, to: u32) -> &str {
        &self.text[self.starts[from as usize]..self.starts[to as usize]]
    }

    /// Lines `from..` to the end of the text; empty past the last line.
    pub fn rest(&self, from: u32) -> &str {
        self.starts.get(from as usize).map_or("", |&start| &self.text[start..])
    }

    /// The whole text, for replacing it in one edit.
    pub fn full_range(&self) -> Range {
        let last = self.line_count() - 1;
        Range { start: Position { line: 0, character: 0 }, end: self.line_range(last).end }
    }

    /// Line `i`, without its line ending.
    pub fn line_range(&self, i: u32) -> Range {
        self.block_range(i, i + 1)
    }

    /// Lines `from..to` (exclusive, non-empty), without the last line ending.
    pub fn block_range(&self, from: u32, to: u32) -> Range {
        let last = to - 1;
        let width = self.line(last).encode_utf16().count() as u32;
        Range { start: Position { line: from, character: 0 }, end: Position { line: last, character: width } }
    }
}

/// One conflict block, by the line numbers of its markers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conflict {
    pub start: u32,
    pub base: Option<u32>,
    pub separator: u32,
    pub end: u32,
    /// The text after `<<<<<<<`, usually `HEAD`.
    pub current_label: String,
    /// The text after `>>>>>>>`, usually the merged branch or commit.
    pub incoming_label: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    Current,
    Incoming,
    Both,
}

impl Conflict {
    /// Whether `line` lies inside the block, markers included.
    pub fn contains(&self, line: u32) -> bool {
        (self.start..=self.end).contains(&line)
    }

    pub fn current<'a>(&self, text: &'a Text) -> &'a str {
        text.lines(self.start + 1, self.base.unwrap_or(self.separator))
    }

    pub fn incoming<'a>(&self, text: &'a Text) -> &'a str {
        text.lines(self.separator + 1, self.end)
    }

    /// Replaces the whole block, markers included, with the chosen side(s).
    pub fn resolve(&self, text: &Text, choice: Choice) -> TextEdit {
        let resolved = match choice {
            Choice::Current => self.current(text).to_owned(),
            Choice::Incoming => self.incoming(text).to_owned(),
            Choice::Both => format!("{}{}", self.current(text), self.incoming(text)),
        };
        let end = if self.end + 1 < text.line_count() {
            Position { line: self.end + 1, character: 0 }
        } else {
            text.line_range(self.end).end
        };
        TextEdit { range: Range { start: Position { line: self.start, character: 0 }, end }, text: resolved }
    }
}

/// The text after a 7-character marker, if `line` starts with one (followed by a space or nothing).
fn marker<'a>(line: &'a str, marker: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(marker)?;
    (rest.is_empty() || rest.starts_with(' ')).then(|| rest.trim())
}

/// Every complete conflict block, in order. Malformed blocks are skipped; a `<<<<<<<`
/// inside an unfinished block starts over from there.
pub fn parse(text: &Text) -> Vec<Conflict> {
    let mut found = Vec::new();
    if !text.text.contains("<<<<<<<") {
        return found;
    }
    let mut open: Option<Conflict> = None;
    for i in 0..text.line_count() {
        let line = text.line(i);
        if let Some(label) = marker(line, "<<<<<<<") {
            open = Some(Conflict {
                start: i,
                base: None,
                separator: u32::MAX,
                end: u32::MAX,
                current_label: label.to_owned(),
                incoming_label: String::new(),
            });
            continue;
        }
        let Some(c) = open.as_mut() else { continue };
        let before_separator = c.separator == u32::MAX;
        if before_separator && c.base.is_none() && marker(line, "|||||||").is_some() {
            c.base = Some(i);
        } else if before_separator && marker(line, "=======").is_some() {
            c.separator = i;
        } else if !before_separator && let Some(label) = marker(line, ">>>>>>>") {
            let mut done = open.take().expect("an open block");
            done.end = i;
            done.incoming_label = label.to_owned();
            found.push(done);
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(s: &str) -> Text {
        Text::new(s.to_owned())
    }

    const TWO_WAY: &str = "a\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature\nz\n";

    #[test]
    fn parses_a_two_way_block() {
        let t = text(TWO_WAY);
        let c = parse(&t);
        assert_eq!(
            c,
            vec![Conflict {
                start: 1,
                base: None,
                separator: 3,
                end: 5,
                current_label: "HEAD".into(),
                incoming_label: "feature".into()
            }]
        );
        assert_eq!(c[0].current(&t), "mine\n");
        assert_eq!(c[0].incoming(&t), "theirs\n");
    }

    #[test]
    fn parses_diff3_blocks_and_keeps_the_base_out_of_current() {
        let t = text("<<<<<<< HEAD\nmine\n||||||| base\nold\n=======\ntheirs\n>>>>>>> b\n");
        let c = &parse(&t)[0];
        assert_eq!(c.base, Some(2));
        assert_eq!(c.current(&t), "mine\n");
        assert_eq!(c.incoming(&t), "theirs\n");
    }

    #[test]
    fn resolves_each_choice() {
        let t = text(TWO_WAY);
        let c = &parse(&t)[0];
        let edit = c.resolve(&t, Choice::Current);
        assert_eq!(edit.range.start, Position { line: 1, character: 0 });
        assert_eq!(edit.range.end, Position { line: 6, character: 0 });
        assert_eq!(edit.text, "mine\n");
        assert_eq!(c.resolve(&t, Choice::Incoming).text, "theirs\n");
        assert_eq!(c.resolve(&t, Choice::Both).text, "mine\ntheirs\n");
    }

    #[test]
    fn resolves_a_block_ending_the_file_without_a_newline() {
        let t = text("<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> b");
        let edit = parse(&t)[0].resolve(&t, Choice::Incoming);
        assert_eq!(edit.range.end, Position { line: 4, character: 9 });
        assert_eq!(edit.text, "theirs\n");
    }

    #[test]
    fn handles_crlf_and_empty_sides() {
        let t = text("<<<<<<< HEAD\r\n=======\r\ntheirs\r\n>>>>>>> b\r\n");
        let c = &parse(&t)[0];
        assert_eq!(c.current(&t), "");
        assert_eq!(c.incoming(&t), "theirs\r\n");
        assert_eq!(c.incoming_label, "b");
    }

    #[test]
    fn skips_malformed_blocks_and_restarts_on_a_new_start_marker() {
        let t = text("<<<<<<< a\nx\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> b\n=======\n>>>>>>> stray\n");
        let c = parse(&t);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].start, 2);
    }

    #[test]
    fn ignores_longer_runs_and_markers_glued_to_text() {
        let t = text("<<<<<<<< HEAD\n<<<<<<<x\n=======\n>>>>>>>\n");
        assert!(parse(&t).is_empty());
    }

    #[test]
    fn keeps_a_separator_like_line_inside_incoming() {
        let t = text("<<<<<<< HEAD\nmine\n=======\ntheirs\n=======\nmore\n>>>>>>> b\n");
        let c = &parse(&t)[0];
        assert_eq!(c.separator, 2);
        assert_eq!(c.incoming(&t), "theirs\n=======\nmore\n");
    }

    #[test]
    fn measures_ranges_in_utf16() {
        let t = text("<<<<<<< HEAD\n😀é\n=======\n>>>>>>> b\n");
        assert_eq!(t.line_range(1).end, Position { line: 1, character: 3 });
        assert_eq!(t.block_range(1, 2), t.line_range(1));
    }

    #[test]
    fn finds_several_blocks() {
        let t = text(&format!("{TWO_WAY}{TWO_WAY}"));
        let c = parse(&t);
        assert_eq!(c.iter().map(|c| c.start).collect::<Vec<_>>(), vec![1, 8]);
        assert!(c[0].contains(5) && !c[0].contains(6));
    }
}
