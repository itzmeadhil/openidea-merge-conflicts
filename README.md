# Merge Conflicts for OpenIDEA

VS Code-style merge conflict resolution.

- **Merge editor** (VS Code's *Resolve in Merge Editor*): the link above the first conflict,
  right-clicking the file in the Project view or its editor tab, or Find Action opens the file
  with **Incoming** on the left, **Current** on the right and the editable **Result** below,
  scrolled together. The panes are code editors like the IDE's own (CodeMirror): syntax
  highlighting, line numbers, find (⌘F / Ctrl+F), multiple carets, bracket matching.
  - Per conflict: *Accept Incoming* / *Accept Current* checkboxes, *Accept Combination
    (Incoming First)* / *(Current First)*, *Ignore* (handled, keeping the base), or type into
    the result; *Reset* in the result undoes one conflict, and Undo covers choices as well as typing.
  - *Show Base* adds the common ancestor pane (diff3 / zdiff3 markers); *Compare With Base* and
    *Compare Incoming ↔ Current* open the IDE's diff viewer.
  - The words that differ between Incoming and Current are marked.
  - Click a line in Incoming or Current to see who last changed it: *Priya, 3 days ago • feature:
    raise limit*. Git's blame is for the current branch, so lines that only the incoming one has
    get no note.
  - *N conflicts remaining* (click it, or Alt+↓ / Alt+↑) goes to the next unhandled conflict;
    Accept All Incoming / Current; Mixed or Column layout (remembered, like the Base pane); Reset Result; Reload; Open File.
  - *Complete Merge* writes the result into the file; save it, then mark it resolved in the
    Commit window (plugins can't stage files without a high-risk permission, so the plugin
    doesn't ask for one).
  - Not for conflicts without markers (a file deleted on one side, or a binary one): choose Accept
    Yours / Accept Theirs in the Conflicts dialog. Files over 8 MB: use the code lenses.
- **Code lenses** above every `<<<<<<<` line: *Accept Current Change*, *Accept Incoming Change*,
  *Accept Both Changes*, *Compare Changes*.
- **Tinted blocks**: current side green, incoming side blue, common ancestor (diff3) grey, with
  `(Current Change)` / `(Incoming Change)` labels on the marker lines.
- **Commands** (Find Action, bindable in the keymap), acting on the conflict at the caret:
  Accept Current / Incoming / Both, Compare, Accept All Current / Incoming / Both,
  Next / Previous Conflict, Resolve in Merge Editor.

Works in any language and any file with Git conflict markers, two-way or diff3
(`merge.conflictStyle = diff3` / `zdiff3`).

**Use it for Resolve Conflicts** (OpenIDEA with plugin API 1.26): choose *Merge Conflicts* as
the **Merge editor** in Settings › Version Control › Confirmation. Merge… in the Conflicts dialog and
*Resolve conflicts…* above a conflicted file then open this merge editor instead of the built-in
one, which stays the default and comes back when the plugin is disabled or uninstalled.

## Capabilities

| Capability     | Why                                                                 |
| -------------- | ------------------------------------------------------------------- |
| `project.read` | Paint the current / incoming tints (editor decorations).            |
| `editor.read`  | Read the focused editor's text and caret to find the conflict.      |
| `editor.write` | Replace a conflict block with the side(s) you accept, and write the merge editor's result. |
| `project.write` | Optional. *Complete Merge* saves the file, as the built-in editor's Apply does. |
| `vcs.write`    | Optional. *Complete Merge* marks the saved file resolved (Git stages it). |
| `vcs.read`     | Optional. Note who last changed the line you click in the merge editor. |

Without `project.write` and `vcs.write`, *Complete Merge* writes the result into the open editor; you save it
and mark it resolved in the Commit window. No network or process access.

## Develop

The page's script `web/editor.js` is built from `editor/` and committed; rebuild it after a change
there:

```sh
cd editor && pnpm install && pnpm build
npx playwright-core install webkit && pnpm test   # drives the page in WebKit
```

The rest is Rust with the `wasm32-wasip2` target. The SDK is pinned to the IDE release in `Cargo.toml`.

```sh
cargo test                     # parser and commands, against the SDK's mock host
openidea-plugin build          # → dist/plugin.wasm, validated like an install
openidea-plugin link           # load this folder in the IDE, then Settings › Plugins › Reload
```

Install the tool with
`cargo install --locked --git https://github.com/l0ng-ai/openidea --tag v0.1.63 ide-host --bin openidea-plugin`.

## Layout

- `src/conflict.rs`: finds conflict blocks and computes each resolution's edit (pure, no host calls).
- `src/lib.rs`: the code-lens provider (which also repaints the tints) and the commands.
- `src/merge_editor.rs` + `web/index.html` + `editor/`: the merge editor web tab. The plugin sends the file
  as segments (common text and conflict blocks); the page sends back the merged text.
- `plugin.toml`: commands, the `code-lenses` provider for all languages, capabilities
  (`project.read` for decorations, `editor.read`/`editor.write` for the edits).
