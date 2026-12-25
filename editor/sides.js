/** An input pane (Incoming, Base or Current): one read-only version of the whole file. Every
 *  conflict takes the same height in each pane, so equal scroll offsets line up. */
import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, lineNumbers } from "@codemirror/view";
import { editorBase } from "./setup.js";

const NAME = { incoming: "Incoming", current: "Current" };
const HEAD = 26; // px, .cm-merge-head in index.html
const LINE = 22; // px, --line in index.html

/** { states, base, flash }: the conflicts' states, whether Base shows, the conflict to flash. */
export const setSides = StateEffect.define();

const linesIn = (text) => (text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0);
const rows = (c, base) => Math.max(1, linesIn(c.incoming), linesIn(c.current), base ? linesIn(c.base) : 0);

const node = (tag, props, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

/** The controls above a conflict; an empty side's placeholder is part of it. */
class Head extends WidgetType {
  constructor(c, side, state, empty, choose) {
    super();
    Object.assign(this, { c, side, state, empty, choose });
    this.key = JSON.stringify([c.number, side, empty, state.order, state.ignored, state.edited]);
  }
  eq(other) { return other.key === this.key && other.c === this.c; }
  get estimatedHeight() { return HEAD + this.empty * LINE; }
  toDOM() {
    const { c, side, state } = this;
    const row = node("div", { className: "cm-merge-actions" });
    if (side !== "base") {
      const other = side === "incoming" ? "current" : "incoming";
      const box = node("input", { type: "checkbox", checked: state.order.includes(side) });
      box.onchange = () => this.choose(c, [...state.order.filter((s) => s !== side), ...(box.checked ? [side] : [])], state.ignored);
      row.append(node("label", {}, box, `Accept ${NAME[side]}`));
      if (c[side] !== "" && c[other] !== "") {
        row.append(node("button", {
          className: "link", type: "button", textContent: `Accept Combination (${NAME[side]} First)`,
          onclick: () => this.choose(c, [side, other], state.ignored),
        }));
      }
      row.append(node("button", {
        className: "link", type: "button", textContent: "Ignore",
        title: `Mark this conflict handled without taking the ${NAME[side].toLowerCase()} side`,
        onclick: () => this.choose(c, state.order.filter((s) => s !== side), true),
      }));
    }
    const head = node("div", { className: `cm-merge-head ${side}` }, row);
    const wrap = node("div", { className: state.handled ? "cm-merge-handled" : "" }, head);
    if (this.empty) {
      const text = c[side] === null ? "(no base for this conflict)" : "(nothing on this side)";
      const box = node("div", { className: `cm-merge-empty ${side}` }, node("span", { textContent: text }));
      box.style.height = `${this.empty * LINE}px`;
      wrap.append(box);
    }
    return wrap;
  }
}

/** Fills a shorter side up to the height of the longest one. */
class Spacer extends WidgetType {
  constructor(side, count) { super(); this.side = side; this.count = count; }
  eq(other) { return other.count === this.count && other.side === this.side; }
  get estimatedHeight() { return this.count * LINE; }
  toDOM() {
    const e = node("div", { className: `cm-merge-spacer ${this.side}` });
    e.style.height = `${this.estimatedHeight}px`;
    return e;
  }
}

/** The text of one version, and where each conflict is in it. */
export function versionOf(segments, side) {
  let doc = "";
  const at = [];
  for (const s of segments) {
    const from = doc.length;
    doc += s.kind === "text" ? s.text : s[side] ?? "";
    if (s.kind === "conflict") at.push({ from, to: doc.length });
  }
  return { doc, at };
}

function decorate(doc, at, conflicts, side, { states, base, flash }, choose) {
  const list = [];
  conflicts.forEach((c, i) => {
    const { from, to } = at[i];
    const state = states[i];
    const height = rows(c, base);
    const count = linesIn(c[side]);
    list.push(Decoration.widget({ widget: new Head(c, side, state, count ? 0 : height, choose), block: true, side: -1 }).range(from));
    if (!count) return;
    const ignored = state.ignored && !state.order.includes(side) && !state.edited;
    const line = Decoration.line({
      class: `cm-merge-line ${side}${state.handled ? " handled" : ""}${ignored ? " ignored" : ""}${flash === i ? " flash" : ""}`,
    });
    const last = doc.lineAt(to - 1);
    for (let n = doc.lineAt(from).number; n <= last.number; n++) list.push(line.range(doc.line(n).from));
    if (height > count) list.push(Decoration.widget({ widget: new Spacer(side, height - count), block: true, side: 1 }).range(last.to));
  });
  return Decoration.set(list, true);
}

export function sideView({ parent, side, file, conflicts, indent, now, choose, extra }) {
  const { doc, at } = versionOf(file.segments, side);
  const field = StateField.define({
    create: (state) => decorate(state.doc, at, conflicts, side, now, choose),
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setSides)) value = decorate(tr.state.doc, at, conflicts, side, e.value, choose);
      return value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        extra, editorBase(file.name, indent), lineNumbers(), EditorState.readOnly.of(true), field,
        EditorView.contentAttributes.of({ "aria-label": `${NAME[side] ?? "Base"} version of ${file.name}` }),
      ],
    }),
  });
  return { view, at };
}
