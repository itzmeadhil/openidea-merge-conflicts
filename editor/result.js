/** The Result document: one editable text in which each conflict owns a range of lines. The
 *  ranges and the choices made for them live in the editor state, so Undo covers both. */
import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { invertedEffects, isolateHistory } from "@codemirror/commands";

/** Replaces one conflict's choice: { number, order, ignored, length } (`length`: of its new text). */
const choose = StateEffect.define();
/** Puts back a whole earlier field value; Undo and Redo. */
const restore = StateEffect.define();

/** What a conflict's choice gives. Undecided and ignored ones keep the common ancestor. */
export const resultOf = (c, choice) =>
  choice.order.length ? choice.order.map((side) => c[side]).join("") : (c.base ?? "");
/** The same as shown: a conflict that leaves no text keeps an empty line to type into. */
const shown = (c, choice) => resultOf(c, choice) || "\n";

/** Per conflict: { from, to, order (accepted sides, in result order), ignored }. */
export const ranges = StateField.define({
  create: () => [],
  update(value, tr) {
    let restored = null;
    const chosen = new Map();
    for (const e of tr.effects) {
      if (e.is(restore)) restored = e.value;
      else if (e.is(choose)) chosen.set(e.value.number, e.value);
    }
    if (restored) return restored;
    if (!tr.docChanged && chosen.size === 0) return value;
    let end = 0;
    return value.map((r, number) => {
      const choice = chosen.get(number);
      const from = Math.max(end, tr.changes.mapPos(r.from, -1));
      const to = choice ? from + choice.length : Math.max(from, tr.changes.mapPos(r.to, -1));
      end = to;
      return { from, to, order: choice?.order ?? r.order, ignored: choice?.ignored ?? r.ignored };
    });
  },
});

export const rangeHistory = invertedEffects.of((tr) =>
  tr.docChanged || tr.effects.some((e) => e.is(choose) || e.is(restore)) ? [restore.of(tr.startState.field(ranges))] : []);

/** The starting text and ranges of a file, with every conflict undecided. */
export function initial(segments) {
  let doc = "";
  const value = [];
  for (const s of segments) {
    const from = doc.length;
    doc += s.kind === "text" ? s.text : shown(s, { order: [] });
    if (s.kind === "conflict") value.push({ from, to: doc.length, order: [], ignored: false });
  }
  return { doc, field: ranges.init(() => value) };
}

/** Each conflict's state: its choice, whether its text was typed into, and whether it is done. */
export function states(state, conflicts) {
  return state.field(ranges).map((r, i) => {
    const edited = state.sliceDoc(r.from, r.to) !== shown(conflicts[i], r);
    return {
      order: r.order, ignored: r.ignored, edited,
      handled: edited || r.ignored || r.order.length > 0,
      /** The empty line that only stands for "no text"; it isn't part of the file. */
      phantom: !edited && resultOf(conflicts[i], r) === "",
    };
  });
}

/** The transaction that gives conflicts new choices ([{ number, order, ignored }]) and their text. */
export function choices(state, conflicts, list) {
  const at = state.field(ranges);
  const changes = [];
  const effects = [];
  for (const { number, order, ignored } of list) {
    const insert = shown(conflicts[number], { order });
    const { from, to } = at[number];
    if (state.sliceDoc(from, to) !== insert) changes.push({ from, to, insert });
    effects.push(choose.of({ number, order, ignored, length: insert.length }));
  }
  return { changes, effects, annotations: isolateHistory.of("full"), userEvent: "input.merge" };
}

/** The merged file: the text as shown, without the lines that stand for "no text". */
export function merged(state, conflicts) {
  const info = states(state, conflicts);
  let text = "";
  let at = 0;
  state.field(ranges).forEach((r, i) => {
    if (!info[i].phantom) return;
    text += state.sliceDoc(at, r.from);
    at = r.to;
  });
  return text + state.sliceDoc(at);
}

/** Line numbers as they will be in the merged file. */
export function lineNumbering(conflicts) {
  const cache = new WeakMap();
  return (n, state) => {
    if (!(state instanceof EditorState) || !state.field(ranges, false)) return String(n);
    let phantoms = cache.get(state);
    if (!phantoms) {
      const info = states(state, conflicts);
      phantoms = state.field(ranges).filter((_, i) => info[i].phantom).map((r) => state.doc.lineAt(r.from).number);
      cache.set(state, phantoms);
    }
    if (phantoms.includes(n)) return "";
    return String(n - phantoms.filter((p) => p < n).length);
  };
}
