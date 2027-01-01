/** Who last changed the line the cursor is on: a grey note at its end, "Priya, 3 days ago • fix: …". */
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { linesIn } from "./sides.js";

const TITLE = 50; // characters of the commit's title

/** The commit of every line in the Incoming and the Current pane (an index, or null), from the commits
 *  of the file's lines as it is on disk, conflict markers included. Git gives those for HEAD only:
 *  Incoming's lines in a conflict have none, and a match there would be a like line of Current's. */
export function byPane(segments, lines) {
  const panes = { incoming: [], current: [] };
  let at = 0;
  /** Passes over a text's lines, adding each one's commit to the panes (or nothing for it). */
  const take = (text, to, nothing = []) => {
    for (const end = at + linesIn(text); at < end; at++) {
      for (const pane of to) pane.push(lines[at]);
      for (const pane of nothing) pane.push(null);
    }
  };
  for (const s of segments) {
    if (s.kind === "text") {
      take(s.text, [panes.incoming, panes.current]);
      continue;
    }
    at++; // <<<<<<<
    take(s.current, [panes.current]);
    if (s.base !== null) { at++; take(s.base, []); } // |||||||
    at++; // =======
    take(s.incoming, [], [panes.incoming]);
    at++; // >>>>>>>
  }
  return panes;
}

const UNITS = [["year", 365 * 86_400], ["month", 30 * 86_400], ["day", 86_400], ["hour", 3600], ["minute", 60]];
const relative = new Intl.RelativeTimeFormat("en");

/** `now` and the commit's date are in seconds. */
export function describe({ author, date, title }, now = Date.now() / 1000) {
  const age = now - date;
  const unit = UNITS.find(([, seconds]) => age >= seconds);
  const when = unit ? relative.format(-Math.floor(age / unit[1]), unit[0]) : "just now";
  const short = [...title].length > TITLE ? `${[...title].slice(0, TITLE - 1).join("").trimEnd()}…` : title;
  return `${author}, ${when}${short ? ` • ${short}` : ""}`;
}

class Note extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(other) { return other.text === this.text; }
  toDOM() {
    const e = document.createElement("span");
    e.className = "cm-merge-blame";
    e.textContent = this.text;
    return e;
  }
}

/** Shows a note ({ at: the end of its line, text }), or none (null). */
export const setNote = StateEffect.define();
export const note = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setNote)) value = e.value ? Decoration.set(Decoration.widget({ widget: new Note(e.value.text), side: 1 }).range(e.value.at)) : Decoration.none;
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});
