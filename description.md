Resolve Git merge conflicts the way VS Code does: a merge editor with **Incoming**, **Current** and the editable **Result**, plus Accept and Compare actions above every conflict in the text editor.

### Make it your default merge editor

OpenIDEA keeps using its built-in merge editor until you choose this one:

1. Open **Settings › Version Control › Confirmation**.
2. Under **Changes**, set **Merge editor** to **Merge Conflicts**.
3. Click **OK**.

*Merge…* in the Conflicts dialog and *Resolve conflicts…* above a conflicted file now open this merge editor. To go back, set **Merge editor** to **Built-in**.

To let **Complete Merge** save the file and mark it resolved, allow the optional permissions `project.write` and `vcs.write`. Without them, it puts the result in the text editor for you to save and mark resolved.

### Without changing the default

Click **Resolve in Merge Editor** above the first conflict in a file, or right-click the file in the Project view or its editor tab.

### What you get

- Accept either side, both in the order you choose, or type the result yourself. Undo covers all of it.
- The words that differ between the two sides are marked.
- Click a line to see who last changed it, when and in which commit (with the optional permission `vcs.read`; not yet for lines that only the incoming branch has).
- Syntax highlighting, find, and quick steps between conflicts (Alt+↓ / Alt+↑).
- The common ancestor in its own pane, when Git writes it (`merge.conflictStyle` set to `diff3` or `zdiff3`).
- Accept Current, Incoming or Both, and Compare, above every conflict in the text editor.
