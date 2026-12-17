//! Merge Conflicts: VS Code-style inline merge conflict resolution for OpenIDEA.
//!
//! The code-lens provider is asked for every document version and gets its full text, so
//! the same call returns the Accept / Compare lenses and repaints the conflict tints.

mod conflict;
mod merge_editor;

use std::collections::HashMap;

use conflict::{Choice, Conflict, Text};
use openidea_plugin::language_features::{CodeLens, Document, LanguageFeatures};
use openidea_plugin::views::{View, ViewEvent, Viewport, Views};
use openidea_plugin::{
    ContentDiff, DecorationColors, Error, Invocation, LogLevel, Plugin, Position, Range, StyledDecoration, TextEditor,
    host, register_plugin,
};

const DECORATIONS: &str = "merge-conflicts";

/// VS Code's merge colors, translucent so they read on light and dark themes.
const CURRENT_HEADER: &str = "#40c8ae80";
const CURRENT_CONTENT: &str = "#40c8ae33";
const BASE_HEADER: &str = "#80808066";
const BASE_CONTENT: &str = "#80808029";
const INCOMING_HEADER: &str = "#40a6ff80";
const INCOMING_CONTENT: &str = "#40a6ff33";

#[derive(Default)]
pub struct Main {
    /// The blocks last painted per path, so unchanged documents cost no host call.
    painted: HashMap<String, Vec<Conflict>>,
}

impl Main {
    /// Repaints `path` when its blocks changed since the last paint by this instance.
    fn paint(&mut self, path: &str, text: &Text, conflicts: &[Conflict]) {
        if self.painted.get(path).is_some_and(|last| last == conflicts) {
            return;
        }
        let items: Vec<StyledDecoration> = conflicts.iter().flat_map(|c| decorations(text, c)).collect();
        match host::set_styled_decorations(path, DECORATIONS, &items) {
            Ok(()) => {
                self.painted.insert(path.to_owned(), conflicts.to_vec());
            }
            Err(e) => host::log(LogLevel::Warn, &format!("could not paint conflicts in {path}: {e:?}")),
        }
    }

    /// Applies `edits` to the focused editor's current version and repaints it.
    fn apply(&mut self, editor: &TextEditor, version: u64, edits: &[openidea_plugin::TextEdit]) -> Result<(), Error> {
        editor.apply_edits(version, edits)?;
        let text = Text::new(editor.document()?.text);
        let conflicts = conflict::parse(&text);
        self.paint(&editor.path(), &text, &conflicts);
        Ok(())
    }
}

impl Plugin for Main {
    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id == "open-merge-editor" {
            // A Project view or editor tab menu names the file; elsewhere it is the focused editor's.
            let path = match ctx.selected_paths().into_iter().next() {
                Some(path) => path,
                None => ctx.editor().ok_or("No file is selected")?.path(),
            };
            return merge_editor::open(&path).map(|()| None);
        }
        let editor = ctx.editor().ok_or("No editor is focused")?;
        let doc = editor.document()?;
        let text = Text::new(doc.text);
        let conflicts = conflict::parse(&text);
        if conflicts.is_empty() {
            return Err("No merge conflicts in this file".into());
        }
        let caret = editor.selections()?.first().map_or(0, |r| r.start.line);

        let all = |choice| conflicts.iter().map(|c| c.resolve(&text, choice)).collect::<Vec<_>>();
        match id {
            "accept-current" | "accept-incoming" | "accept-both" => {
                let c = target(&conflicts, arg, caret)?;
                self.apply(&editor, doc.version, &[c.resolve(&text, choice_of(id))])?;
            }
            "accept-all-current" => self.apply(&editor, doc.version, &all(Choice::Current))?,
            "accept-all-incoming" => self.apply(&editor, doc.version, &all(Choice::Incoming))?,
            "accept-all-both" => self.apply(&editor, doc.version, &all(Choice::Both))?,
            "compare" => {
                let c = target(&conflicts, arg, caret)?;
                let path = editor.path();
                let name = merge_editor::file_name(&path);
                let diff = ContentDiff {
                    left: c.current(&text).to_owned(),
                    right: c.incoming(&text).to_owned(),
                    left_label: Some(side_label("Current", &c.current_label)),
                    right_label: Some(side_label("Incoming", &c.incoming_label)),
                    title: Some(format!("{name}: Current ↔ Incoming")),
                };
                host::open_diff(&diff, Some(name))?;
            }
            "next-conflict" | "previous-conflict" => {
                let next = id == "next-conflict";
                let c = if next {
                    conflicts.iter().find(|c| c.start > caret).or(conflicts.first())
                } else {
                    conflicts.iter().rev().find(|c| c.start < caret).or(conflicts.last())
                }
                .expect("conflicts is not empty");
                let at = Position { line: c.start, character: 0 };
                editor.set_selections(&[Range { start: at, end: at }])?;
                editor.reveal(text.block_range(c.start, c.end + 1))?;
            }
            _ => return Err(format!("unknown command {id}").into()),
        }
        Ok(None)
    }
}

impl LanguageFeatures for Main {
    fn code_lenses(&mut self, doc: &Document) -> Vec<CodeLens> {
        let text = Text::new(doc.text.clone());
        let conflicts = conflict::parse(&text);
        self.paint(&doc.path, &text, &conflicts);
        let merge_editor_lens = conflicts.first().map(|c| CodeLens {
            range: text.line_range(c.start),
            title: "Resolve in Merge Editor".into(),
            command: "open-merge-editor".into(),
            argument: None,
        });
        conflicts
            .iter()
            .flat_map(|c| {
                let range = text.line_range(c.start);
                let argument = Some(c.start.to_string());
                [
                    ("Accept Current Change", "accept-current"),
                    ("Accept Incoming Change", "accept-incoming"),
                    ("Accept Both Changes", "accept-both"),
                    ("Compare Changes", "compare"),
                ]
                .map(|(title, command)| CodeLens {
                    range,
                    title: title.into(),
                    command: command.into(),
                    argument: argument.clone(),
                })
            })
            .chain(merge_editor_lens)
            .collect()
    }
}

/// The merge editor's web tabs: their pages talk to the plugin through tab messages.
impl Views for Main {
    fn render(&mut self, _view: &str, _viewport: Option<Viewport>, _ctx: &Invocation) -> Result<View, Error> {
        Ok(View::message(""))
    }

    fn handle(&mut self, view: &str, event: ViewEvent, _ctx: &Invocation) -> Result<(), Error> {
        match event.tab_message() {
            Some(message) if view == merge_editor::TAB => merge_editor::handle(&message.key, &message.text),
            _ => Ok(()),
        }
    }
}

register_plugin!(Main, language_features, views);

fn choice_of(id: &str) -> Choice {
    match id {
        "accept-current" => Choice::Current,
        "accept-incoming" => Choice::Incoming,
        _ => Choice::Both,
    }
}

/// The block a lens names by its start line, or else the one around the caret.
fn target<'a>(conflicts: &'a [Conflict], arg: Option<&str>, caret: u32) -> Result<&'a Conflict, Error> {
    let found = match arg.and_then(|a| a.parse::<u32>().ok()) {
        Some(start) => conflicts.iter().find(|c| c.start == start),
        None => conflicts.iter().find(|c| c.contains(caret)),
    };
    found.ok_or_else(|| "No merge conflict at the caret".into())
}

fn side_label(side: &str, label: &str) -> String {
    if label.is_empty() { side.to_owned() } else { format!("{side} ({label})") }
}

fn decorations(text: &Text, c: &Conflict) -> Vec<StyledDecoration> {
    let item = |range: Range, background: &str, after: Option<&str>| StyledDecoration {
        range,
        style: String::new(),
        hover: None,
        after: after.map(str::to_owned),
        markdown_hover: None,
        colors: Some(DecorationColors { foreground: None, background: Some(background.to_owned()) }),
    };
    let block = |from: u32, to: u32, background: &str| (from < to).then(|| item(text.block_range(from, to), background, None));

    let current_end = c.base.unwrap_or(c.separator);
    let mut items = vec![item(text.line_range(c.start), CURRENT_HEADER, Some("(Current Change)"))];
    items.extend(block(c.start + 1, current_end, CURRENT_CONTENT));
    if let Some(base) = c.base {
        items.push(item(text.line_range(base), BASE_HEADER, Some("(Common Ancestor)")));
        items.extend(block(base + 1, c.separator, BASE_CONTENT));
    }
    items.extend(block(c.separator + 1, c.end, INCOMING_CONTENT));
    items.push(item(text.line_range(c.end), INCOMING_HEADER, Some("(Incoming Change)")));
    items
}

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;

    const FILE: &str = "/project/src/a.ts";
    const TWO: &str = "a\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature\nb\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feature\n";

    fn doc(text: &str) -> Document {
        Document { path: FILE.into(), language: "typescript".into(), version: 1, text: text.into() }
    }

    fn open(text: &str, caret_line: u32) -> MockHost {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", text, &[(caret_line, 0, caret_line, 0)]);
        host
    }

    fn run(host: &MockHost, plugin: &mut Main, id: &str, arg: Option<&str>) -> Result<Option<String>, Error> {
        plugin.run_command(id, &host.invocation(), arg)
    }

    #[test]
    fn offers_four_lenses_per_conflict_on_its_start_line() {
        let _host = MockHost::install();
        let lenses = Main::default().code_lenses(&doc(TWO));
        assert_eq!(lenses.len(), 9);
        assert_eq!(lenses[8].command, "open-merge-editor");
        assert_eq!(lenses[8].range.start.line, 1);
        assert_eq!(lenses[0].title, "Accept Current Change");
        assert_eq!(lenses[3].command, "compare");
        assert_eq!(lenses[0].range.start.line, 1);
        assert_eq!(lenses[4].argument.as_deref(), Some("7"));
    }

    #[test]
    fn paints_headers_and_sides_once_per_change() {
        let host = MockHost::install();
        let mut plugin = Main::default();
        plugin.code_lenses(&doc(TWO));
        let painted = host.styled_decorations();
        let items = painted.values().next().expect("one painted file");
        assert_eq!(items.len(), 8);
        assert_eq!(items[0].after.as_deref(), Some("(Current Change)"));
        assert_eq!(items[0].colors.as_ref().unwrap().background.as_deref(), Some(CURRENT_HEADER));
        assert_eq!(items[3].after.as_deref(), Some("(Incoming Change)"));

        // Same blocks: no repaint; resolved: the tints are cleared.
        assert!(plugin.painted.contains_key(FILE));
        plugin.code_lenses(&doc(TWO));
        plugin.code_lenses(&doc("a\nb\n"));
        assert!(host.styled_decorations().values().next().unwrap().is_empty());
    }

    #[test]
    fn paints_the_common_ancestor_of_diff3_blocks() {
        let _host = MockHost::install();
        let text = Text::new("<<<<<<< HEAD\nm\n||||||| base\no\n=======\nt\n>>>>>>> b\n".into());
        let items = decorations(&text, &conflict::parse(&text)[0]);
        let backgrounds: Vec<_> = items.iter().map(|i| i.colors.clone().unwrap().background.unwrap()).collect();
        assert_eq!(
            backgrounds,
            [CURRENT_HEADER, CURRENT_CONTENT, BASE_HEADER, BASE_CONTENT, INCOMING_CONTENT, INCOMING_HEADER]
        );
    }

    #[test]
    fn a_lens_resolves_the_block_it_sits_on() {
        let host = open(TWO, 0);
        let mut plugin = Main::default();
        run(&host, &mut plugin, "accept-incoming", Some("7")).unwrap();
        assert_eq!(
            host.editor_text(),
            "a\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature\nb\ny\n"
        );
        run(&host, &mut plugin, "accept-both", Some("1")).unwrap();
        assert_eq!(host.editor_text(), "a\nmine\ntheirs\nb\ny\n");
    }

    #[test]
    fn without_a_lens_the_block_at_the_caret_is_resolved() {
        let host = open(TWO, 2);
        run(&host, &mut Main::default(), "accept-current", None).unwrap();
        assert!(host.editor_text().starts_with("a\nmine\nb\n<<<<<<<"));

        let host = open(TWO, 6);
        let err = run(&host, &mut Main::default(), "accept-current", None).unwrap_err();
        assert!(format!("{err:?}").contains("No merge conflict at the caret"));
    }

    #[test]
    fn accepts_all_blocks_in_one_edit() {
        let host = open(TWO, 0);
        let mut plugin = Main::default();
        run(&host, &mut plugin, "accept-all-incoming", None).unwrap();
        assert_eq!(host.editor_text(), "a\ntheirs\nb\ny\n");
        assert_eq!(host.editor_version(), 2);
        // The edit repainted the editor without its blocks.
        assert!(plugin.painted.get(FILE).is_some_and(Vec::is_empty));

        let host = open(TWO, 0);
        run(&host, &mut Main::default(), "accept-all-current", None).unwrap();
        assert_eq!(host.editor_text(), "a\nmine\nb\nx\n");
        let host = open(TWO, 0);
        run(&host, &mut Main::default(), "accept-all-both", None).unwrap();
        assert_eq!(host.editor_text(), "a\nmine\ntheirs\nb\nx\ny\n");
    }

    #[test]
    fn compares_the_two_sides_in_the_diff_viewer() {
        let host = open(TWO, 0);
        run(&host, &mut Main::default(), "compare", Some("1")).unwrap();
        let (diff, name) = host.opened_diffs().pop().unwrap();
        assert_eq!(diff.left.as_deref(), Some("mine\n"));
        assert_eq!(diff.right.as_deref(), Some("theirs\n"));
        assert_eq!(diff.left_label.as_deref(), Some("Current (HEAD)"));
        assert_eq!(diff.right_label.as_deref(), Some("Incoming (feature)"));
        assert_eq!(name.as_deref(), Some("a.ts"));
    }

    #[test]
    fn navigates_between_blocks_and_wraps_around() {
        let host = open(TWO, 2);
        let mut plugin = Main::default();
        let caret = |host: &MockHost| host.invocation().editor().unwrap().selections().unwrap()[0].start.line;
        run(&host, &mut plugin, "next-conflict", None).unwrap();
        assert_eq!(caret(&host), 7);
        run(&host, &mut plugin, "next-conflict", None).unwrap();
        assert_eq!(caret(&host), 1);
        run(&host, &mut plugin, "previous-conflict", None).unwrap();
        assert_eq!(caret(&host), 7);
    }

    #[test]
    fn reports_files_without_conflicts_and_unknown_commands() {
        let host = open("clean\n", 0);
        let err = run(&host, &mut Main::default(), "next-conflict", None).unwrap_err();
        assert!(format!("{err:?}").contains("No merge conflicts"));
        let host = open(TWO, 0);
        assert!(run(&host, &mut Main::default(), "nope", None).is_err());
    }

    #[test]
    fn opens_the_merge_editor_for_the_file_a_menu_ran_on() {
        let host = open(TWO, 0);
        host.add_file("src/a.ts", TWO);
        host.select_paths(&[FILE]);
        run(&host, &mut Main::default(), "open-merge-editor", Some(FILE)).unwrap();
        assert!(host.web_tabs().contains_key(&(merge_editor::TAB.to_owned(), FILE.to_owned())));
        host.select_paths(&["/project/src/clean.ts"]);
        host.add_file("src/clean.ts", "clean\n");
        let err = run(&host, &mut Main::default(), "open-merge-editor", None).unwrap_err();
        assert!(err.to_string().contains("No merge conflicts in clean.ts"));

        // Without a selection: the focused editor's file.
        let host = open(TWO, 0);
        host.add_file("src/a.ts", TWO);
        run(&host, &mut Main::default(), "open-merge-editor", None).unwrap();
        assert_eq!(host.web_tabs().len(), 1);
    }

    #[test]
    fn labels_sides_without_a_marker_label() {
        assert_eq!(side_label("Current", ""), "Current");
        assert_eq!(side_label("Incoming", "abc123"), "Incoming (abc123)");
    }
}
