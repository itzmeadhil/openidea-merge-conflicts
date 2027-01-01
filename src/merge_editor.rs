//! The merge editor: a web tab per conflicted file, keyed by its absolute path (see [`key`]), with
//! Incoming on the left, Current on the right and the editable Result below.
//!
//! The page (`web/index.html`) asks for the file with `ready`, gets it as segments
//! (common text and conflict blocks) and sends the merged text back with `complete`.
//! The plugin keeps no state: everything is derived from the path and the file's current text.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

use openidea_plugin::views::WebTab;
use openidea_plugin::{BlameLine, ContentDiff, Error, LogLevel, NotificationLevel, Project, TextEdit, host};
use serde::{Deserialize, Serialize};

use crate::conflict::{self, Text};

/// The `[[contributes.webTabs]]` id.
pub const TAB: &str = "merge-editor";

/// A run of the file: text both sides agree on, or a conflict block.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Segment {
    Text {
        text: String,
    },
    Conflict {
        current: String,
        incoming: String,
        base: Option<String>,
        current_label: String,
        incoming_label: String,
    },
}

/// The host's limits for a tab's key and for a message to its page, in bytes.
const MAX_KEY: usize = 128;
const MAX_MESSAGE: usize = 8 << 20;

/// What the page sends: a request, and the path from the tab's `params`.
#[derive(Debug, Deserialize)]
struct Message {
    path: Option<String>,
    #[serde(flatten)]
    request: Request,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Ready,
    Complete { version: String, text: String },
    /// Two texts in the IDE's diff viewer (Compare With Base, Incoming ↔ Current).
    #[serde(rename_all = "camelCase")]
    Compare { left: String, right: String, left_label: String, right_label: String, title: String },
    /// Who last changed each line.
    Blame,
    /// The user changed how the page is laid out.
    Layout(Layout),
    /// Leave the merge editor for the file's text editor (VS Code's Open File).
    OpenText,
}

/// How the page is laid out, for every file: the inputs beside the result, and the Base pane.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
struct Layout {
    columns: bool,
    base: bool,
}

impl Layout {
    /// In the plugin's private directory, which needs no permission.
    fn file() -> Result<String, Error> {
        Ok(format!("{}/layout.json", host::fs::plugin_dir()?))
    }

    /// The layout last used, or the default one when there is none.
    fn load() -> Self {
        let text = Self::file().and_then(|file| host::fs::read_file(&file));
        text.ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    fn save(&self) -> Result<(), Error> {
        host::fs::write_file(&Self::file()?, &serde_json::to_string(self).expect("a layout serializes"))
    }
}

/// What the plugin sends to the page. `version` is the [`fingerprint`] of the text the segments
/// are from: a document's own version starts again when the file is closed and reopened.
#[derive(Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Reply<'a> {
    Load { name: &'a str, version: String, layout: Layout, segments: Vec<Segment> },
    /// The commit of each line of the file (markers included), as an index into `commits`.
    Blame { version: String, commits: Vec<Commit>, lines: Vec<Option<usize>> },
    Error { message: String },
}

/// A commit as the page shows it. `date` is in Unix seconds.
#[derive(Serialize)]
struct Commit {
    author: String,
    date: i64,
    title: String,
}

/// Splits a text into common runs and conflict blocks. Marker lines are dropped, so
/// joining the runs with a choice per block gives the same text as resolving in place.
pub fn segments(text: &Text) -> Vec<Segment> {
    let mut out = Vec::new();
    let common = |out: &mut Vec<Segment>, s: &str| {
        if !s.is_empty() {
            out.push(Segment::Text { text: s.to_owned() });
        }
    };
    let mut next = 0;
    for c in conflict::parse(text) {
        common(&mut out, text.lines(next, c.start));
        out.push(Segment::Conflict {
            current: c.current(text).to_owned(),
            incoming: c.incoming(text).to_owned(),
            base: c.base.map(|b| text.lines(b + 1, c.separator).to_owned()),
            current_label: c.current_label.clone(),
            incoming_label: c.incoming_label.clone(),
        });
        next = c.end + 1;
    }
    common(&mut out, text.rest(next));
    out
}

pub fn file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// The tab key of `path`: the path itself, or its fingerprint when the host wouldn't take it.
fn key(path: &str) -> String {
    if path.len() <= MAX_KEY && !path.contains(char::is_control) { path.to_owned() } else { fingerprint(path) }
}

fn fingerprint(text: &str) -> String {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Opens (or focuses) the merge editor of `path`, an absolute path, and sends it the file.
/// A file without conflict markers (unsaved editor text included) gets no tab.
pub fn open(path: &str) -> Result<(), Error> {
    let (project, relative) = project_file(path)?;
    let name = file_name(path);
    let text = read(&project, &relative).map_err(|e| {
        format!("Could not read {name} as text: {e}. If it isn't UTF-8, open it in the text editor first. If it is deleted on one side or binary, {ACCEPT_A_SIDE}")
    })?;
    if conflict::parse(&Text::new(text.clone())).is_empty() {
        return Err(format!(
            "No merge conflicts in {name}: it has no conflict markers. If Git lists it as conflicted, {ACCEPT_A_SIDE}"
        )
        .into());
    }
    let load = load_message(path, text)?;
    let mut tab = WebTab::new(TAB, key(path), format!("Merging: {name}"));
    tab.icon = Some("web/merge.svg".into());
    tab.params = Some(serde_json::json!({ "path": path }).to_string());
    host::open_web_tab(&tab)?;
    // An already open page doesn't ask again; it takes this unless it holds work. A new one asks.
    post(path, &load);
    Ok(())
}

/// The way out for conflicts this editor can't show. Plugins can't open the built-in one.
const ACCEPT_A_SIDE: &str = "choose Accept Yours or Accept Theirs in the Conflicts dialog.";

/// Handles a message from the page of the tab `tab_key`. Failures are shown in the page.
pub fn handle(tab_key: &str, message: &str) -> Result<(), Error> {
    let (path, result) = match serde_json::from_str::<Message>(message) {
        Ok(Message { path, request }) => {
            let path = path.unwrap_or_else(|| tab_key.to_owned());
            let result = if key(&path) == tab_key {
                run(&path, request)
            } else {
                Err(Error::Invalid("the message is not about this tab's file".into()))
            };
            (path, result)
        }
        Err(e) => (tab_key.to_owned(), Err(Error::Invalid(format!("bad message from the merge editor: {e}")))),
    };
    if let Err(e) = &result {
        let reply = serde_json::to_string(&Reply::Error { message: message_of(e) }).expect("replies serialize");
        post_to(tab_key, &path, &reply);
    }
    result
}

fn run(path: &str, request: Request) -> Result<(), Error> {
    match request {
        Request::Ready => {
            let (project, relative) = project_file(path)?;
            post(path, &load_message(path, read(&project, &relative)?)?);
            Ok(())
        }
        Request::Blame => {
            let (project, relative) = project_file(path)?;
            let version = fingerprint(&read(&project, &relative)?);
            // Without the grant, or outside Git, there is nothing to show; no reason for a banner.
            let lines = project.vcs_blame(&relative).unwrap_or_else(|e| {
                host::log(LogLevel::Debug, &format!("no blame for {relative}: {e:?}"));
                Vec::new()
            });
            post(path, &serde_json::to_string(&blame(version, lines)).expect("replies serialize"));
            Ok(())
        }
        Request::Complete { version, text } => complete(path, &version, &text),
        Request::Compare { left, right, left_label, right_label, title } => {
            let diff = ContentDiff { left, right, left_label: Some(left_label), right_label: Some(right_label), title: Some(title) };
            host::open_diff(&diff, Some(file_name(path)))
        }
        Request::Layout(layout) => {
            // Not worth interrupting a merge for.
            if let Err(e) = layout.save() {
                host::log(LogLevel::Warn, &format!("could not remember the layout: {e:?}"));
            }
            Ok(())
        }
        Request::OpenText => host::open_editor(path, None).and_then(|()| host::close_web_tab(TAB, &key(path))),
    }
}

/// The `blame` message. Lines that aren't committed have a commit id of zeros, and get none.
fn blame(version: String, blamed: Vec<BlameLine>) -> Reply<'static> {
    let mut commits = Vec::new();
    let mut known = HashMap::new();
    let lines = blamed.into_iter().map(|line| {
        if line.commit.bytes().all(|b| b == b'0') {
            return None;
        }
        Some(*known.entry(line.commit).or_insert_with(|| {
            commits.push(Commit { author: line.author, date: line.date, title: line.summary });
            commits.len() - 1
        }))
    });
    let lines = lines.collect();
    Reply::Blame { version, commits, lines }
}

/// The `load` message for a file's text, unless the host would refuse it for its size.
fn load_message(path: &str, text: String) -> Result<String, Error> {
    let name = file_name(path);
    let version = fingerprint(&text);
    let message = serde_json::to_string(&Reply::Load { name, version, layout: Layout::load(), segments: segments(&Text::new(text)) })
        .expect("replies serialize");
    if message.len() > MAX_MESSAGE {
        return Err(format!(
            "{name} is too large for the merge editor (over 8 MB). Use the actions above each conflict in the text editor."
        )
        .into());
    }
    Ok(message)
}

fn post(path: &str, message: &str) {
    post_to(&key(path), path, message);
}

fn post_to(tab_key: &str, path: &str, message: &str) {
    if let Err(e) = host::post_tab_message(TAB, tab_key, message) {
        host::log(LogLevel::Warn, &format!("merge editor {path}: {e:?}"));
    }
}

fn message_of(e: &Error) -> String {
    match e {
        Error::Stale => "The file changed since the merge editor loaded it. Reload to merge the current text; that discards your choices and edits here.".into(),
        other => other.to_string(),
    }
}

/// The project holding `path` and the path relative to its root.
fn project_file(path: &str) -> Result<(Project, String), Error> {
    let project = host::project_of(path).ok_or("The file is not in an open project")?;
    let root = project.root()?;
    let relative = path
        .strip_prefix(root.trim_end_matches(['/', '\\']))
        .and_then(|rest| rest.strip_prefix(['/', '\\']))
        .ok_or("The file is not in an open project")?
        .to_owned();
    Ok((project, relative))
}

/// The file's current text (unsaved editor text included) as an editor holds it: `\n` line
/// endings and no BOM, whether or not the file is open.
fn read(project: &Project, relative: &str) -> Result<String, Error> {
    let text = project.read_file(relative)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    Ok(text.replace("\r\n", "\n").replace('\r', "\n"))
}

/// Writes the merged text, if the file still has the text the page merged: saved and marked
/// resolved when the grants allow it, otherwise into the open document.
fn complete(path: &str, version: &str, merged: &str) -> Result<(), Error> {
    let (project, relative) = project_file(path)?;
    if fingerprint(&read(&project, &relative)?) != version {
        return Err(Error::Stale);
    }
    let message = match save_and_mark_resolved(&project, &relative, merged, file_name(path)) {
        Some(message) => message,
        None => {
            let Ok(doc) = project.document(&relative) else {
                host::open_editor(path, None)?;
                return Err(format!("{} was opened in the text editor to take the merge. Complete Merge again.", file_name(path)).into());
            };
            let range = Text::new(doc.text).full_range();
            project.apply_document_edits(&relative, doc.version, &[TextEdit { range, text: merged.to_owned() }])?;
            format!("Merged {}. Save it, then mark it resolved in the Commit window.", file_name(path))
        }
    };
    host::notify(NotificationLevel::Info, "Merge Conflicts", &message);
    host::close_web_tab(TAB, &key(path))
}

/// The built-in editor's Apply, with the optional `project.write` and `vcs.write` grants (API
/// 1.26): saves `merged` and marks the file resolved, so Git stages it. `None` when the file
/// can't be saved (no grant, or unsaved changes in its editor): edit the document instead.
fn save_and_mark_resolved(project: &Project, relative: &str, merged: &str, name: &str) -> Option<String> {
    let raw = project.read_bytes(relative).ok()?;
    project.write_file(relative, &merged.replace('\n', line_ending(&raw))).ok()?;
    Some(match project.vcs_mark_resolved(relative) {
        Ok(()) => format!("Merged {name} and marked it resolved."),
        Err(e) => {
            if !matches!(e, Error::Denied(_)) {
                host::log(LogLevel::Warn, &format!("could not mark {relative} resolved: {e:?}"));
            }
            format!("Merged and saved {name}. Mark it resolved in the Commit window.")
        }
    })
}

/// The line ending most lines of a file use, which `write_file` leaves to its caller.
fn line_ending(raw: &[u8]) -> &'static str {
    // Without the zero bytes, UTF-16 text reads the same.
    let bytes: Vec<u8> = raw.iter().copied().filter(|&b| b != 0).collect();
    let crlf = bytes.windows(2).filter(|w| w == b"\r\n").count();
    let lf = bytes.iter().filter(|&&b| b == b'\n').count();
    if crlf * 2 > lf { "\r\n" } else { "\n" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;

    const FILE: &str = "/project/src/a.ts";
    const TEXT: &str = "a\n<<<<<<< HEAD\nmine\n||||||| base\nold\n=======\ntheirs\n>>>>>>> feature\nz\n";

    fn conflict(current: &str, incoming: &str, base: Option<&str>) -> Segment {
        Segment::Conflict {
            current: current.into(),
            incoming: incoming.into(),
            base: base.map(Into::into),
            current_label: "HEAD".into(),
            incoming_label: "feature".into(),
        }
    }

    fn last_reply(host: &MockHost) -> serde_json::Value {
        let (tab, key, text) = host.tab_messages().pop().expect("a reply");
        assert_eq!((tab.as_str(), key.as_str()), (TAB, FILE));
        serde_json::from_str(&text).unwrap()
    }

    fn complete_message(of: &str, text: &str) -> String {
        serde_json::json!({ "op": "complete", "version": fingerprint(of), "text": text }).to_string()
    }

    #[test]
    fn splits_a_file_into_common_runs_and_blocks() {
        let s = segments(&Text::new(TEXT.into()));
        assert_eq!(
            s,
            vec![
                Segment::Text { text: "a\n".into() },
                conflict("mine\n", "theirs\n", Some("old\n")),
                Segment::Text { text: "z\n".into() },
            ]
        );
    }

    #[test]
    fn leaves_out_empty_runs_at_the_edges() {
        let s = segments(&Text::new("<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature".into()));
        assert_eq!(s, vec![conflict("mine\n", "theirs\n", None)]);
        assert_eq!(segments(&Text::new("plain\n".into())), vec![Segment::Text { text: "plain\n".into() }]);
    }

    #[test]
    fn serializes_segments_for_the_page() {
        let json = serde_json::to_value(conflict("m\n", "t\n", None)).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "conflict", "current": "m\n", "incoming": "t\n", "base": null,
                "currentLabel": "HEAD", "incomingLabel": "feature"
            })
        );
    }

    #[test]
    fn opens_one_tab_per_file_and_sends_it_the_file() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        host.add_file("src/a.ts", TEXT);
        open(FILE).unwrap();
        let tab = &host.web_tabs()[&(TAB.to_owned(), FILE.to_owned())];
        assert_eq!(tab.title, "Merging: a.ts");
        let reply = last_reply(&host);
        assert_eq!(reply["op"], "load");
        assert_eq!(reply["name"], "a.ts");
        assert_eq!(reply["version"], fingerprint(TEXT));
        assert_eq!(reply["segments"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn answers_ready_with_the_current_text() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        handle(FILE, r#"{"op":"ready"}"#).unwrap();
        assert_eq!(last_reply(&host)["op"], "load");
    }

    #[test]
    fn complete_writes_the_merge_and_closes_the_tab() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        host.add_file("src/a.ts", TEXT);
        open(FILE).unwrap();
        handle(FILE, &complete_message(TEXT, "a\ntheirs\nmine\nz\n")).unwrap();
        assert_eq!(host.editor_text(), "a\ntheirs\nmine\nz\n");
        assert!(host.web_tabs().is_empty());
        assert!(host.notifications().last().unwrap().body.starts_with("Merged a.ts."));
    }

    fn save(host: &MockHost) -> Option<String> {
        host.add_file("src/a.ts", TEXT);
        let project = host::project_of(FILE).unwrap();
        save_and_mark_resolved(&project, "src/a.ts", "a\ntheirs\nz\n", "a.ts")
    }

    #[test]
    fn saves_and_marks_the_file_resolved_like_apply() {
        let host = MockHost::install();
        host.set_conflicts(&["src/a.ts"]);
        assert_eq!(save(&host).as_deref(), Some("Merged a.ts and marked it resolved."));
        assert_eq!(host.resolved_conflicts(), ["src/a.ts"]);
        let saved = host::project_of(FILE).unwrap().read_file("src/a.ts").unwrap();
        assert_eq!(saved, "a\ntheirs\nz\n");
    }

    #[test]
    fn without_vcs_write_saves_and_leaves_marking_resolved_to_the_user() {
        let host = MockHost::install().with_capabilities(&["project.read", "project.write"]);
        host.set_conflicts(&["src/a.ts"]);
        assert!(save(&host).unwrap().starts_with("Merged and saved a.ts. Mark it resolved"));
        assert!(host.resolved_conflicts().is_empty());
    }

    #[test]
    fn without_project_write_edits_the_document_instead() {
        let host = MockHost::install().with_capabilities(&["project.read", "vcs.write"]);
        assert_eq!(save(&host), None);
        assert!(host.resolved_conflicts().is_empty());
    }

    #[test]
    fn complete_refuses_a_text_that_changed_meanwhile() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        host.type_in_editor("x");
        let err = handle(FILE, &complete_message(TEXT, "merged\n")).unwrap_err();
        assert_eq!(err, Error::Stale);
        assert!(host.editor_text().contains("<<<<<<<"));
        let reply = last_reply(&host);
        assert_eq!(reply["op"], "error");
        assert!(reply["message"].as_str().unwrap().contains("Reload"));
    }

    #[test]
    fn compares_two_texts_in_the_diff_viewer() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        let message = serde_json::json!({
            "op": "compare", "left": "old\n", "right": "theirs\n",
            "leftLabel": "Base", "rightLabel": "Incoming", "title": "a.ts: Base ↔ Incoming"
        });
        handle(FILE, &message.to_string()).unwrap();
        let (diff, name) = host.opened_diffs().pop().unwrap();
        assert_eq!((diff.left.as_deref(), diff.right.as_deref()), (Some("old\n"), Some("theirs\n")));
        assert_eq!(diff.left_label.as_deref(), Some("Base"));
        assert_eq!(name.as_deref(), Some("a.ts"));
    }

    #[test]
    fn remembers_the_layout_for_the_next_file() {
        // Without any grant for files outside the project.
        let host = MockHost::install().with_capabilities(&["project.read", "editor.read", "editor.write"]);
        host.add_file("src/a.ts", TEXT);
        handle(FILE, r#"{"op":"ready"}"#).unwrap();
        assert_eq!(last_reply(&host)["layout"], serde_json::json!({ "columns": false, "base": false }));
        handle(FILE, r#"{"path":"/project/src/a.ts","op":"layout","columns":true,"base":true}"#).unwrap();
        handle(FILE, r#"{"op":"ready"}"#).unwrap();
        assert_eq!(last_reply(&host)["layout"], serde_json::json!({ "columns": true, "base": true }));
        host::fs::write_file(&Layout::file().unwrap(), "broken").unwrap();
        assert_eq!(Layout::load(), Layout::default());
    }

    #[test]
    fn says_who_last_changed_each_line() {
        let line = |line, commit: &str, author: &str| BlameLine {
            line,
            commit: commit.into(),
            author: author.into(),
            date: 1_700_000_000,
            summary: format!("{author}'s change"),
        };
        let none = "0".repeat(40);
        let blamed = vec![line(0, "a1", "Sam"), line(1, &none, "Not Committed Yet"), line(2, "b2", "Priya"), line(3, "a1", "Sam")];
        let host = MockHost::install().with_capabilities(&["project.read", "vcs.read"]);
        host.add_file("src/a.ts", TEXT);
        host.set_vcs_reads(Vec::new(), "src/a.ts", blamed, None);
        handle(FILE, r#"{"op":"blame"}"#).unwrap();
        let reply = last_reply(&host);
        assert_eq!((&reply["op"], &reply["version"]), (&"blame".into(), &fingerprint(TEXT).into()));
        assert_eq!(reply["lines"], serde_json::json!([0, null, 1, 0]));
        assert_eq!(reply["commits"][1], serde_json::json!({ "author": "Priya", "date": 1_700_000_000, "title": "Priya's change" }));
    }

    #[test]
    fn without_vcs_read_there_is_no_blame_and_no_error() {
        let host = MockHost::install().with_capabilities(&["project.read"]);
        host.add_file("src/a.ts", TEXT);
        handle(FILE, r#"{"op":"blame"}"#).unwrap();
        assert_eq!(last_reply(&host)["lines"], serde_json::json!([]));
    }

    #[test]
    fn open_text_switches_to_the_text_editor() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        host.add_file("src/a.ts", TEXT);
        open(FILE).unwrap();
        handle(FILE, r#"{"op":"openText"}"#).unwrap();
        assert!(host.web_tabs().is_empty());
    }

    #[test]
    fn reports_bad_messages_and_files_outside_the_project() {
        let host = MockHost::install();
        host.open_editor(FILE, "typescript", TEXT, &[]);
        assert!(handle(FILE, "nonsense").is_err());
        assert_eq!(last_reply(&host)["op"], "error");
        assert!(handle("/elsewhere/b.ts", r#"{"op":"ready"}"#).is_err());
        assert!(project_file("/project2/a.ts").is_err());
    }

    #[test]
    fn opens_no_tab_for_a_file_without_conflicts() {
        let host = MockHost::install();
        host.add_file("src/a.ts", "clean\n");
        let err = open(FILE).unwrap_err();
        assert!(err.to_string().contains("No merge conflicts in a.ts"));
        assert!(host.web_tabs().is_empty());
    }

    #[test]
    fn conflicts_it_cannot_show_say_how_to_resolve_them() {
        let host = MockHost::install();
        host.add_file("src/a.ts", "clean\n");
        // Without markers (deleted on one side), and gone from the working tree.
        for path in [FILE, "/project/src/gone.ts"] {
            let err = open(path).unwrap_err().to_string();
            assert!(err.contains("Accept Yours or Accept Theirs"), "{err}");
        }
    }

    #[test]
    fn keeps_the_line_endings_of_the_file() {
        let crlf = TEXT.replace('\n', "\r\n");
        let host = MockHost::install();
        host.set_conflicts(&["src/a.ts"]);
        host.add_file("src/a.ts", &crlf);
        open(FILE).unwrap();
        let reply = last_reply(&host);
        // The page works on \n, as the editor does.
        assert_eq!(reply["segments"][0]["text"], "a\n");
        let message = serde_json::json!({ "op": "complete", "version": reply["version"], "text": "a\ntheirs\nz\n" });
        handle(FILE, &message.to_string()).unwrap();
        assert_eq!(host::project_of(FILE).unwrap().read_file("src/a.ts").unwrap(), "a\r\ntheirs\r\nz\r\n");
    }

    #[test]
    fn finds_the_line_ending_most_lines_use() {
        assert_eq!(line_ending(b"a\r\nb\r\nc\n"), "\r\n");
        assert_eq!(line_ending(b"a\r\nb\nc\n"), "\n");
        assert_eq!(line_ending(b"no line ending"), "\n");
        assert_eq!(line_ending(b"\xff\xfea\0\r\0\n\0"), "\r\n");
    }

    #[test]
    fn a_closed_file_reads_as_it_does_in_an_editor() {
        let host = MockHost::install();
        host.add_file("src/a.ts", &format!("\u{feff}{}", TEXT.replace('\n', "\r\n")));
        handle(FILE, r#"{"op":"ready"}"#).unwrap();
        assert_eq!(last_reply(&host)["version"], fingerprint(TEXT));
    }

    #[test]
    fn complete_refuses_a_file_that_was_closed_changed_and_reopened() {
        let host = MockHost::install();
        host.add_file("src/a.ts", TEXT);
        host.open_editor(FILE, "typescript", TEXT, &[]);
        let version = host.editor_version();
        host.open_editor(FILE, "typescript", "newer\n", &[]);
        assert_eq!(host.editor_version(), version, "the document's own version can't tell");
        assert_eq!(handle(FILE, &complete_message(TEXT, "merged\n")).unwrap_err(), Error::Stale);
        assert_eq!(host.editor_text(), "newer\n");
    }

    #[test]
    fn a_path_too_long_for_a_tab_key_gets_a_short_one() {
        let relative = format!("{}a.ts", "nested-folder/".repeat(12));
        let path = format!("/project/{relative}");
        let host = MockHost::install();
        host.set_conflicts(&[&relative]);
        host.add_file(&relative, TEXT);
        open(&path).unwrap();
        let ((_, tab_key), tab) = host.web_tabs().into_iter().next().unwrap();
        assert!(tab_key.len() <= MAX_KEY, "{tab_key}");
        // The page takes the path from the params and sends it with every message.
        let params: serde_json::Value = serde_json::from_str(tab.params.as_deref().unwrap()).unwrap();
        assert_eq!(params["path"], path.as_str());
        let message = |path: &str| {
            serde_json::json!({ "path": path, "op": "complete", "version": fingerprint(TEXT), "text": "a\nz\n" }).to_string()
        };
        assert!(handle(&tab_key, &message("/project/other.ts")).is_err(), "another file's path");
        handle(&tab_key, &message(&path)).unwrap();
        assert_eq!(host::project_of(&path).unwrap().read_file(&relative).unwrap(), "a\nz\n");
        assert!(host.web_tabs().is_empty());
    }

    #[test]
    fn a_file_too_large_for_a_message_is_reported() {
        let host = MockHost::install();
        host.add_file("src/a.ts", &format!("{TEXT}{}", "x".repeat(MAX_MESSAGE)));
        assert!(open(FILE).unwrap_err().to_string().contains("too large"));
        assert!(host.web_tabs().is_empty());
        assert!(handle(FILE, r#"{"op":"ready"}"#).is_err());
        assert_eq!(last_reply(&host)["op"], "error");
    }

    #[test]
    fn without_project_write_a_closed_file_is_opened_first() {
        let host = MockHost::install().with_capabilities(&["project.read", "editor.read", "editor.write"]);
        host.add_file("src/a.ts", TEXT);
        host.open_editor("/project/other.ts", "typescript", "", &[]);
        let err = handle(FILE, &complete_message(TEXT, "merged\n")).unwrap_err().to_string();
        assert!(err.contains("Complete Merge again"), "{err}");
        assert_eq!(host::project_of(FILE).unwrap().read_file("src/a.ts").unwrap(), TEXT);
    }
}
